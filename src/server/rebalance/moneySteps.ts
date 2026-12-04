import { CrossexOrderRequest, type CrossexOrder, type CrossexTransferRecord } from 'gate-api';
import { classifyGateError, refusalReason, type ClassifiedError } from '../../core/errors';
import { floorDecimalString, floorToStep, roundToStep, stripZeros } from '../../core/numbers';
import {
  arrivesFor,
  bookLevels,
  buyableUsdc,
  buyCostUsdt,
  ceilCents,
  CONVERT_MAX,
  CONVERT_RATE,
  CONVERT_TO,
  DUST_USDC,
  fit,
  floorCents,
  GATE_WALLET,
  type GateAccount,
  HYPERLIQUID_MIN_USDC,
  nearestCents,
  pathRule,
  type Pool,
  poolWallet,
  priceOrOne,
  roundMinimum,
  type SpotDepth,
  spotArrivalFor,
  SPOT_MIN_QUOTE_USDT,
  SPOT_PAIR,
  SPOT_SYMBOL,
  spotOrderMax,
  type TransferCoin,
  USDT_WALLET,
} from '../../core/rebalance/plan';
import { convertMinOf, positiveOf, USDT_CONVERT_MIN } from '../../core/rebalance/realize';
import type { Clients } from '../../core/clients';
import { decodeStatus } from '../../engine/loop';
import { TTL } from '../cache';
import {
  asRealize,
  BOROS_STEP,
  CONVERT_QUOTES_PER_DAY,
  convertSteps,
  DAY_MS,
  type FundsAt,
  HALT_TEXT,
  haltReasonFor,
  MARGIN_OUT_STEPS,
  pendingStep,
  type RealizeJobLeg,
  REOPEN_HALT,
  SLICE_STEP,
  spotShortfallFailText,
  type Step,
  type StepName,
  type StepRetry,
  TO_VENUE_STEP,
  transferFailText,
} from '../rebalanceJob';
import { POLL_MS } from '../slices/schedule';
import { type CrossEx, convertCapOf, isRatioLow, type Margins, readAccount, type AccountRead, type RunCtx, TRANSFER_STEP } from './runCtx';

/** The money steps of a rebalance run: Buy and Sell USDC, the transfers and
 * the Converts, with the Convert quote budget the Realize slices share. */

export const STEP_TIMEOUT_MS = 600_000;

/** Why a step that takes cash out of CrossEx margin stopped on the money
 * gate: a halted TWAP holds it, or a running one held it past the step's
 * timeout. Nothing of the step was sent. */
export const GATE_TEXT = {
  halted: (market: string): string => `A TWAP on ${market} is paused or stopped. Fix or stop it, then resume.`,
  waited: (market: string): string => `Waiting for the TWAP on ${market} to finish. Resume once it ends.`,
} as const;
export const HL_TRANSFER_TIMEOUT_MS = 1_800_000;
export const CHECK_QUOTE_TRIES = 3;
export const BALANCE_LAG_MS = 120_000;
export const LOOKUP_RETRY_MS = 10_000;
export const LOOKUP_WINDOW_MS = 120_000;
export const QUOTE_FLOOR = 0.997;
/** Gate's CrossEx API doc caps Convert orders at 10 requests per 10 s, and run 26 saw
 * the 11th Convert order refused within about 6 s. 2 s between Convert quotes keeps a
 * run at 5 orders per 10 s. The same doc caps Convert quotes at 100 per day. */
export const CONVERT_GAP_MS = 2_000;
export const QUOTE_RECHECK_MS = 60_000;
export { TRANSFER_STEP };
const CENT_STEP = '0.01';
const SWEEP_PAGE_SIZE = 100;
const SWEEP_MAX_PAGES = 50;
const SWEEP_SKEW_MS = 600_000;
const HYPERLIQUID_ACCOUNT: GateAccount = 'CROSSEX_HYPERLIQUID';
const LIGHTER_ACCOUNT: GateAccount = 'CROSSEX_LIGHTER';
const MOVES_OUT: readonly string[] = ['To spot', 'From Hyperliquid', 'From Lighter'];
const ROUND_ARRIVALS: readonly string[] = ['To Gate', 'Sell USDC'];
const INTO_VENUE: readonly string[] = Object.values(TO_VENUE_STEP);
export const GAP_QUOTE_RETRIES = 2;
export const GAP_NET_WAITS_SEC = [2, 4, 8, 16];
export const GAP_NET_MS = 120_000;

export const NOT_FOUND = /NOT_FOUND/i;
export const TRANSFER_DEAD = /FAIL|CANCEL|REJECT|EXPIRE/i;

type Sending = { cash: number; equity: number };
type AskDepth = Pick<SpotDepth, 'ask' | 'asks'>;

export type StepSpec =
  | { kind: 'order'; side: CrossexOrderRequest.Side; dest: FundsAt }
  | { kind: 'transfer'; coin: TransferCoin; from: GateAccount; to: GateAccount; dest: FundsAt }
  | { kind: 'convert'; dest: FundsAt }
  | { kind: 'perp' }
  | { kind: 'boros' };

export type MoneySpec = Exclude<StepSpec, { kind: 'perp' } | { kind: 'boros' }>;

export interface SpotTicker {
  ask: number;
  bid: number;
}

export async function readSpotTicker(clients: Pick<Clients, 'spot'>): Promise<SpotTicker> {
  const { body } = await clients.spot.listTickers({ currencyPair: SPOT_PAIR });
  return { ask: Number(body?.[0]?.lowestAsk), bid: Number(body?.[0]?.highestBid) };
}

export const quoteFloor = (amount: number, gives: TransferCoin, ticker: SpotTicker | null): number =>
  (gives === 'USDC' ? amount / priceOrOne(ticker?.ask) : amount * priceOrOne(ticker?.bid)) * QUOTE_FLOOR;

export const STEPS: Record<StepName, StepSpec> = {
  'Buy USDC': { kind: 'order', side: CrossexOrderRequest.Side.BUY, dest: 'GATE' },
  'To spot': { kind: 'transfer', coin: 'USDC', from: 'CROSSEX_GATE', to: 'SPOT', dest: 'SPOT' },
  'To Hyperliquid': { kind: 'transfer', coin: 'USDC', from: 'SPOT', to: HYPERLIQUID_ACCOUNT, dest: 'HYPERLIQUID' },
  'To Lighter': { kind: 'transfer', coin: 'USDC', from: 'SPOT', to: LIGHTER_ACCOUNT, dest: 'LIGHTER' },
  Convert: { kind: 'convert', dest: 'HYPERLIQUID' },
  'Convert to USDT': { kind: 'convert', dest: 'CROSSEX' },
  'Convert to USDC': { kind: 'convert', dest: 'HYPERLIQUID' },
  'From Hyperliquid': { kind: 'transfer', coin: 'USDC', from: HYPERLIQUID_ACCOUNT, to: 'SPOT', dest: 'SPOT' },
  'From Lighter': { kind: 'transfer', coin: 'USDC', from: LIGHTER_ACCOUNT, to: 'SPOT', dest: 'SPOT' },
  'To Gate': { kind: 'transfer', coin: 'USDC', from: 'SPOT', to: 'CROSSEX_GATE', dest: 'GATE' },
  'Sell USDC': { kind: 'order', side: CrossexOrderRequest.Side.SELL, dest: 'CROSSEX' },
  [SLICE_STEP]: { kind: 'perp' },
  [BOROS_STEP]: { kind: 'boros' },
};

const SLOW_ACCOUNTS: readonly GateAccount[] = [HYPERLIQUID_ACCOUNT, LIGHTER_ACCOUNT];

export const timeoutFor = (spec: StepSpec): number =>
  spec.kind === 'transfer' && (SLOW_ACCOUNTS.includes(spec.from) || SLOW_ACCOUNTS.includes(spec.to))
    ? HL_TRANSFER_TIMEOUT_MS
    : STEP_TIMEOUT_MS;

export function tagFor(jobId: string, n: number, attempt = 0): string {
  return attempt > 0 ? `t-rb${jobId}${n}x${attempt}` : `t-rb${jobId}${n}`;
}

const transferAmount = (amount: number): string => stripZeros(floorToStep(amount, TRANSFER_STEP));

export const isSendable = (amount: number): boolean => Number(transferAmount(amount)) > 0;

const capToBalance = (wanted: number, balance: number): number =>
  Math.min(floorCents(Math.max(0, wanted)), Number(floorToStep(Math.max(0, balance), CENT_STEP)));

export const isRefusal = (c: ClassifiedError): boolean =>
  Boolean(c.label) && c.httpStatus !== undefined && c.httpStatus >= 400 && c.httpStatus < 500;

const NEVER_SENT = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN/;

const quoteMayExist = (err: unknown, c: ClassifiedError): boolean =>
  c.httpStatus !== undefined ? c.httpStatus >= 500 : !NEVER_SENT.test(`${(err as { code?: string }).code ?? ''} ${c.message}`);

export const isSpotShortfall = (from: string, c: ClassifiedError): boolean =>
  from === 'SPOT' && c.label === 'TRANSFER_AMOUNT_INSUFFICIENT';

export async function transferRow(
  crossEx: CrossEx,
  coin: string,
  match: (row: CrossexTransferRecord) => boolean,
): Promise<CrossexTransferRecord | null> {
  const { body } = await crossEx.listCrossexTransfers({ coin, limit: 100 });
  return (body ?? []).find(match) ?? null;
}

export async function sendTransfer(
  crossEx: CrossEx,
  request: { coin: string; amount: number; from: string; to: string; text: string },
): Promise<string> {
  const { body } = await crossEx.createCrossexTransfer({
    crossexTransferRequest: { ...request, amount: transferAmount(request.amount) },
  });
  if (!body.txId) throw new Error('transfer response has no txId');
  return String(body.txId);
}

export function receivedOf(row: CrossexTransferRecord, path: { coin: string; from: string; to: string }): number {
  const actual = Number(floorDecimalString(String(row.actualReceive ?? ''), TRANSFER_STEP));
  if (actual > 0) return actual;
  const fee = pathRule(path.coin, path.from, path.to)?.feeUsd ?? 0;
  return Number(floorToStep(Number(row.amount) - fee, TRANSFER_STEP));
}

export async function lookUpInWindow(
  clock: { now: () => number; sleep: (ms: number) => Promise<void> },
  find: () => Promise<string | null | undefined>,
): Promise<string | null> {
  const start = clock.now();
  for (;;) {
    const found = await find();
    if (typeof found === 'string') return found;
    if (found === null && clock.now() - start >= LOOKUP_WINDOW_MS) return null;
    await clock.sleep(LOOKUP_RETRY_MS);
  }
}

export type MoneySteps = ReturnType<typeof moneySteps>;

export function moneySteps(ctx: RunCtx) {
  const { job, deps, crossEx, halt, haltDead, finish, reopenOf, isSent, reopenAhead } = ctx;

  const previousQty = (): number => job.steps[job.stepIndex - 1]?.qty ?? 0;

  const convertSpec = (step: Step) => {
    const toUsdc = step.name === 'Convert to USDC' || (step.name === 'Convert' && step.from === 'CROSSEX');
    const venue = toUsdc ? step.to : step.from;
    return toUsdc
      ? { venue, fromCoin: 'USDT', toCoin: 'USDC', dest: venue as FundsAt, symbol: `${venue}_CONVERT_USDT_USDC` }
      : { venue, fromCoin: 'USDC', toCoin: 'USDT', dest: 'CROSSEX' as FundsAt, symbol: `${venue}_CONVERT_USDC_USDT` };
  };

  const sellMinOf = (convert: Step): number => (convertSpec(convert).fromCoin === 'USDT' ? USDT_CONVERT_MIN : HYPERLIQUID_MIN_USDC);

  const sameMove = (a: Step) => (b: Step) => a.from === b.from && a.to === b.to;

  const renumberRounds = (): void => {
    let count = 0;
    let last: number | null = null;
    for (const step of job.steps) {
      if (step.round === null) continue;
      if (step.round !== last) count += 1;
      last = step.round;
      step.round = count;
    }
  };

  /** A step of the transfer: every step of a Move, and the steps a Realize
   * hands on to once it is done. Its cost goes to the transfer, not to the
   * Realize. */
  const isRouteStep = (step: Step): boolean => !job.slice || step.phase === 'route';

  const addMoveCost = (step: Step, usd: number): void => {
    if (!isRouteStep(step) || !Number.isFinite(usd)) return;
    if (job.slice) job.routeCostUsd = nearestCents((job.routeCostUsd ?? 0) + usd);
    else if (job.totalCostUsd !== null && job.totalCostUsd !== undefined) job.totalCostUsd = nearestCents(job.totalCostUsd + usd);
  };

  const keepLeft = (amount: number): void => {
    if (amount > 0) job.leftUsd = nearestCents((job.leftUsd ?? 0) + amount);
  };

  const roundStarted = (current: Step): boolean =>
    job.steps.slice(0, job.stepIndex).some((step) => step.round === current.round && sameMove(current)(step));

  const endMove = (current: Step, reason: string): void => {
    const rest = job.steps.slice(job.stepIndex);
    const dropping = (step: Step): boolean => step.round !== null && sameMove(current)(step);
    const kept = [...job.steps.slice(0, job.stepIndex), ...rest.filter((step) => !dropping(step))];
    if (roundStarted(current) || kept.length === 0) {
      halt(reason);
      return;
    }
    keepLeft(rest.filter((step) => dropping(step) && MOVES_OUT.includes(step.name)).reduce((total, step) => total + (step.planned ?? 0), 0));
    job.steps = kept;
    renumberRounds();
    if (job.stepIndex >= job.steps.length) {
      job.stepIndex = job.steps.length - 1;
      job.status = 'done';
    }
    deps.jobs.write(job);
    if (job.status === 'done') deps.onDone?.();
  };

  const setRoundFigures = (step: Step, size: number): void => {
    const intoFromUsdt = INTO_VENUE.includes(step.name) && step.from === 'CROSSEX';
    if (MOVES_OUT.includes(step.name) || intoFromUsdt) step.planned = size;
    if (ROUND_ARRIVALS.includes(step.name) || (INTO_VENUE.includes(step.name) && !intoFromUsdt)) {
      step.planned = spotArrivalFor(step.from, size);
    }
    if (INTO_VENUE.includes(step.name)) step.arrives = arrivesFor(step.from, step.to, size);
  };

  const staticRead = async <T>(key: string, fetch: () => Promise<T>): Promise<T | null> => {
    try {
      return (await deps.cache.get(key, TTL.static, fetch)).value;
    } catch {
      return null;
    }
  };

  const usdcMinimum = async (): Promise<number> => {
    const coins = await staticRead('transfer:coins', async () => (await crossEx().listCrossexTransferCoins()).body);
    const minimum = Number(coins?.find((coin) => coin.coin === 'USDC')?.minTransAmount);
    return Number.isFinite(minimum) && minimum > 0 ? minimum : HYPERLIQUID_MIN_USDC;
  };

  const orderMax = async (price: number): Promise<number> => {
    const rules = await staticRead('rules:all', async () => (await crossEx().listCrossexRuleSymbols()).body);
    const size = Number(rules?.find((rule) => rule.symbol === SPOT_SYMBOL)?.maxMarketSize);
    return spotOrderMax(price, Number.isFinite(size) && size > 0 ? size : undefined);
  };

  const sellChain = (step: Step): Step[] => {
    const chain: Step[] = [];
    for (let index = job.steps.indexOf(step); index >= 0; index -= 1) {
      const earlier = job.steps[index];
      if (earlier.name !== 'Sell USDC' || earlier.round !== step.round || !sameMove(step)(earlier)) break;
      chain.unshift(earlier);
    }
    return chain;
  };

  const sizeRound = async (step: Step, plannedMove: number, sending: Sending, margins: Margins, fee = 0): Promise<number | null> => {
    const planned = floorCents(plannedMove);
    const minimum = roundMinimum(step.from, step.to, await usdcMinimum());
    const size = fit(margins, Math.min(planned, sending.cash), sending.equity);
    if (size >= planned && planned >= minimum) return planned;
    const marginFit = fit(margins, planned, sending.equity);
    if (Math.min(size, planned) < minimum) {
      endMove(step, marginFit < Math.min(minimum, planned, sending.cash) ? HALT_TEXT.marginTooLow : HALT_TEXT.cashTooLow);
      return null;
    }
    keepLeft(nearestCents(Math.max(0, planned - size - fee)));
    for (const later of job.steps.slice(job.stepIndex)) {
      if (later.round === step.round) setRoundFigures(later, size);
      later.borrowLeft = null;
    }
    deps.jobs.write(job);
    return size;
  };

  const spotTicker = (): Promise<SpotTicker> => readSpotTicker(deps.clients());

  const spotDepth = async (): Promise<Pick<SpotDepth, 'asks' | 'bids'>> => {
    try {
      return bookLevels((await deps.clients().spot.listOrderBook(SPOT_PAIR, { limit: 100 })).body);
    } catch {
      return bookLevels(null);
    }
  };

  const cashFit = (usdc: number, depth: AskDepth, budget: number): number => {
    if (ceilCents(buyCostUsdt(usdc, depth)) <= budget) return usdc;
    let cents = Math.floor(Math.min(usdc, buyableUsdc(budget, depth)) * 100);
    while (cents > 0 && ceilCents(buyCostUsdt(cents / 100, depth)) > budget) cents -= 1;
    return cents / 100;
  };

  const keepCut = (step: Step, cut: number, bought: number): void => {
    if (cut < DUST_USDC) return;
    keepLeft(cut);
    for (const later of job.steps.slice(job.stepIndex)) {
      if (later.round === step.round) setRoundFigures(later, bought);
      later.borrowLeft = null;
    }
    deps.jobs.write(job);
  };

  const sellMax = (ticker: { ask: number; bid: number }): Promise<number> =>
    orderMax(Math.max(...[ticker.bid, ticker.ask].filter((price) => Number.isFinite(price))));

  const prepareBuy = async (step: Step): Promise<number | null> => {
    const move = job.steps.find((later, index) => index > job.stepIndex && later.name === 'To spot');
    if (!move) throw new Error('Buy USDC has no To spot step');
    const account = await readAccount(crossEx());
    const gateCash = account.cash(GATE_WALLET);
    const movable = gateCash >= DUST_USDC ? gateCash : 0;
    const leftBefore = job.leftUsd ?? 0;
    const kept = (): void => {
      step.keptUsd = nearestCents((step.keptUsd ?? 0) + (job.leftUsd ?? 0) - leftBefore);
    };
    step.cashBefore = Number.isFinite(gateCash) ? Math.max(0, gateCash) : 0;
    const { ask } = await spotTicker();
    const price = Number.isFinite(ask) && ask > 0 ? ask : 1;
    const depth = { ask: price, asks: (await spotDepth()).asks };
    const budget = floorCents(Math.max(0, account.cash(USDT_WALLET)));
    const buyable = budget >= SPOT_MIN_QUOTE_USDT ? floorCents(buyableUsdc(budget, depth)) : 0;
    const sending = {
      cash: buyable + movable,
      equity: Math.max(0, account.equity(USDT_WALLET)) + movable,
    };
    const size = await sizeRound(step, move.planned ?? 0, sending, account.margins);
    if (size === null) return null;
    if (movable >= size) {
      kept();
      finish(step, 0, 'GATE');
      return null;
    }
    const wanted = size - movable;
    const rest = cashFit(Math.min(wanted, await orderMax(ask)), depth, budget);
    keepCut(step, nearestCents(wanted - rest), floorCents(movable + rest));
    kept();
    deps.jobs.write(job);
    return Math.min(Math.max(SPOT_MIN_QUOTE_USDT, ceilCents(buyCostUsdt(rest, depth))), budget);
  };

  const lagging = (step: Step, cash: number, before: number, arrived: number): boolean => {
    if (cash < arrived - Number(CENT_STEP)) return true;
    const unmoved = Math.abs(cash - before) < Number(CENT_STEP);
    const waiting = unmoved || deps.now() - (step.startedAt ?? 0) < BALANCE_LAG_MS;
    return waiting && cash < before + arrived - Number(CENT_STEP);
  };

  const prepareToSpot = async (step: Step): Promise<number | null> => {
    const account = await readAccount(crossEx());
    const gateCash = account.cash(GATE_WALLET);
    const buy = job.steps[job.stepIndex - 1];
    const roundBuy = buy?.name === 'Buy USDC' && buy.round === step.round;
    const boughtQty = roundBuy ? (buy.qty ?? 0) : 0;
    const bought = boughtQty > 0;
    const cashBefore = roundBuy ? (buy.cashBefore ?? 0) : 0;
    if (bought && lagging(step, gateCash, cashBefore, boughtQty)) {
      await deps.sleep(POLL_MS);
      return null;
    }
    if (bought && gateCash < HYPERLIQUID_MIN_USDC) {
      halt(HALT_TEXT.shortBuy);
      return null;
    }
    const equity = Math.max(0, account.equity(USDT_WALLET)) + (gateCash >= DUST_USDC ? gateCash : 0);
    const real = roundBuy && isRouteStep(step) && (job.slice !== null || (job.totalCostUsd !== null && job.totalCostUsd !== undefined)) && buy.lossUsd !== undefined;
    const fee = roundBuy && !real ? (buy.feeQty ?? 0) : 0;
    const unfilled = Math.max(0, (step.planned ?? 0) - Math.max(0, gateCash));
    const size = await sizeRound(step, step.planned ?? 0, { cash: Math.max(0, gateCash), equity }, account.margins, fee);
    if (size !== null && real) {
      const spent = Math.min(Math.max(0, buy.lossUsd ?? 0), (buy.keptUsd ?? 0) + unfilled);
      if (spent > 0) job.leftUsd = nearestCents(Math.max(0, (job.leftUsd ?? 0) - spent));
      buy.lossUsd = 0;
      deps.jobs.write(job);
    }
    return size;
  };

  const prepareFromVenue = async (step: Step): Promise<number | null> => {
    const account = await readAccount(crossEx());
    const wallet = poolWallet(step.from);
    const sending = { cash: Math.max(0, account.cash(wallet)), equity: account.equity(wallet) };
    return await sizeRound(step, step.planned ?? 0, sending, account.margins);
  };

  const beforeToGap = (step: Step, account: AccountRead, target: number, sending: number): boolean => {
    const leg = job.realize?.legs.find((row) => row.symbol === step.leg);
    if (step.phase !== 'realize' || step.retry || !leg?.margin || leg.margin.at !== 'before') return false;
    const slice = job.steps.slice(job.stepIndex).find((later) => !later.name.startsWith('Convert'));
    if (!slice || slice.name !== SLICE_STEP || slice.cut || slice.perp?.symbol !== leg.symbol) return false;
    const amount = Math.min(capToBalance(target, sending), floorCents(Math.max(0, convertCapOf(account, step.from, step.to))));
    if (!isRatioLow(account) && amount >= target) return false;
    const before = job.steps.slice(job.stepIndex, job.steps.indexOf(slice)).filter((convert) => convert.leg === leg.symbol && convert.phase === 'realize' && !convert.retry && !isSent(convert));
    job.steps = job.steps.filter((convert) => !before.includes(convert));
    job.steps.splice(job.steps.indexOf(slice) + 1, 0, ...before.map((convert) => ({ ...convert, status: 'pending' as const, startedAt: null })));
    leg.margin = { ...leg.margin, at: 'gap' };
    leg.gapSwitched = isRatioLow(account) ? 'ratio' : 'cash';
    deps.jobs.write(job);
    return true;
  };

  const prepareConvert = async (step: Step): Promise<number | null> => {
    const account = await readAccount(crossEx());
    const gateCash = account.cash(GATE_WALLET);
    const moveJob = isRouteStep(step);
    const shownSale = Math.min(floorCents(gateCash), job.idleSaleUsd ?? 0);
    if (step.name === 'Convert' && step.phase !== 'realize' && shownSale >= DUST_USDC && !reopenOf(job.stepIndex)) {
      const { bid } = await spotTicker();
      delete job.idleSaleUsd;
      if (shownSale * bid >= SPOT_MIN_QUOTE_USDT) {
        const planned = shownSale;
        const sell = { from: step.from, to: step.to, round: null, planned, arrives: null, borrowLeft: null };
        job.steps.splice(job.stepIndex, 0, pendingStep('Sell USDC', sell));
        step.status = 'pending';
        step.startedAt = null;
        deps.jobs.write(job);
        return null;
      }
    }
    const spec = convertSpec(step);
    const firstHalf = step.name === 'Convert to USDT' && job.steps[job.stepIndex + 1]?.name === 'Convert to USDC';
    if (firstHalf && account.cash(USDT_WALLET) < -DUST_USDC) {
      halt(HALT_TEXT.usdtBelowZero);
      return null;
    }
    const sending = Math.max(0, account.cash(spec.fromCoin === 'USDT' ? USDT_WALLET : poolWallet(spec.venue)));
    const half = job.steps[job.stepIndex - 1];
    const converted = step.name === 'Convert to USDC' && half?.name === 'Convert to USDT' && half.status === 'done';
    const target = floorCents(converted ? (half.qty ?? 0) : (step.planned ?? 0));
    if (!converted && beforeToGap(step, account, target, sending)) return null;
    if (step.phase === 'realize' && !converted && isRatioLow(account)) {
      halt(REOPEN_HALT.ratioLow, 'margin');
      return null;
    }
    const realizeCap = Math.min(floorCents(Math.max(0, sending)), floorCents(Math.max(0, convertCapOf(account, step.from, step.to))));
    const amount = step.phase === 'realize' && !converted ? Math.min(capToBalance(target, sending), realizeCap) : capToBalance(target, sending);
    const minimum = sellMinOf(step);
    if (step.phase === 'realize' && !converted && amount < minimum) {
      if (target > 0 && realizeCap >= minimum && account.borrow(poolWallet(step.to)) >= minimum) return minimum;
      finish(step, 0, spec.dest);
      return null;
    }
    if (converted && amount <= 0 && target > 0) {
      halt(HALT_TEXT.usdtBelowZero);
      return null;
    }
    if (moveJob && !converted && amount < target) {
      if (amount < minimum && !job.steps.slice(0, job.stepIndex).some((earlier) => earlier.status === 'done')) {
        halt(HALT_TEXT.cashTooLow);
        return null;
      }
      const sent = amount < minimum ? 0 : amount;
      keepLeft(nearestCents(target - sent));
      step.planned = sent;
      deps.jobs.write(job);
      if (sent === 0) {
        finish(step, 0, spec.dest);
        return null;
      }
    }
    if (converted && amount < minimum) {
      finish(step, 0, spec.dest);
      return null;
    }
    const chunkDone = job.steps
      .slice(0, job.stepIndex)
      .some((earlier) => earlier.round === null && earlier.name.startsWith('Convert') && earlier.status === 'done' && sameMove(step)(earlier));
    if (amount <= 0 && (converted || chunkDone)) {
      finish(step, 0, spec.dest);
      return null;
    }
    return amount;
  };

  const prepareToGate = async (step: Step): Promise<number> => {
    if (step.cashBefore === undefined) {
      const gateCash = (await readAccount(crossEx())).cash(GATE_WALLET);
      step.cashBefore = Number.isFinite(gateCash) ? Math.max(0, gateCash) : 0;
      deps.jobs.write(job);
    }
    return previousQty();
  };

  const prepareSell = async (step: Step): Promise<number | null> => {
    const account = await readAccount(crossEx());
    const cash = account.cash(GATE_WALLET);
    const first = step.round !== null && sellChain(step).length <= 1;
    const arrived = first ? previousQty() : 0;
    const toGate = job.steps[job.stepIndex - 1];
    const landed = toGate?.name === 'To Gate' && toGate.status === 'done';
    if (first && landed && lagging(step, cash, toGate.cashBefore ?? 0, arrived)) {
      await deps.sleep(POLL_MS);
      return null;
    }
    const chainLeft = step.round === null ? (step.planned ?? 0) : cash;
    const amount = Math.min(capToBalance(cash - arrived >= DUST_USDC ? cash : Math.min(cash, arrived), cash), chainLeft);
    const nothingToSell = (): null => {
      finish(step, 0, 'CROSSEX');
      return null;
    };
    if (amount < DUST_USDC) return nothingToSell();
    const ticker = await spotTicker();
    const quote = Number.isFinite(ticker.bid) && ticker.bid > 0 ? amount * ticker.bid : amount;
    if (quote < SPOT_MIN_QUOTE_USDT) return nothingToSell();
    return Math.min(amount, await sellMax(ticker));
  };

  const sellRest = async (step: Step, sold: number): Promise<boolean> => {
    const cash = (await readAccount(crossEx())).cash(GATE_WALLET);
    if (cash < DUST_USDC) return false;
    const ticker = await spotTicker();
    const quote = Number.isFinite(ticker.bid) && ticker.bid > 0 ? cash * ticker.bid : cash;
    if (quote < SPOT_MIN_QUOTE_USDT) return false;
    const chain = sellChain(step);
    if (step.round === null) {
      const left = floorCents((step.planned ?? 0) - (Number.isFinite(sold) ? sold : 0));
      if (left < DUST_USDC || left * (ticker.bid > 0 ? ticker.bid : 1) < SPOT_MIN_QUOTE_USDT) return false;
      job.steps.splice(job.steps.indexOf(step) + 1, 0, pendingStep('Sell USDC', { from: step.from, to: step.to, round: null, planned: left, arrives: null, borrowLeft: null }));
      return chain.length >= Math.ceil(left / (await sellMax(ticker))) + 2;
    }
    const start = chain[1]?.planned ?? floorCents(cash + (Number.isFinite(sold) ? sold : 0));
    const limit = Math.ceil(start / (await sellMax(ticker))) + 2;
    const rest = { from: step.from, to: step.to, round: step.round, planned: start, arrives: null, borrowLeft: null };
    job.steps.splice(job.steps.indexOf(step) + 1, 0, pendingStep('Sell USDC', rest));
    return chain.length >= limit;
  };

  const prepare = (step: Step): Promise<number | null> | number => {
    switch (step.name as StepName) {
      case 'Buy USDC':
        return prepareBuy(step);
      case 'To spot':
        return prepareToSpot(step);
      case 'From Hyperliquid':
      case 'From Lighter':
        return prepareFromVenue(step);
      case 'Convert':
      case 'Convert to USDT':
      case 'Convert to USDC':
        return prepareConvert(step);
      case 'Sell USDC':
        return prepareSell(step);
      case 'To Gate':
        return prepareToGate(step);
      default:
        return previousQty();
    }
  };

  const poll = async (step: Step, spec: MoneySpec, venueId: string): Promise<void> => {
    if (spec.kind !== 'transfer') {
      const { body } = await crossEx().getCrossexOrder(venueId);
      const state = String(body.state ?? '');
      if (decodeStatus(state) !== 'closed') return;
      let filled: number;
      if (spec.kind === 'convert' || spec.side === CrossexOrderRequest.Side.SELL) {
        // Gate books a convert as a market sell of the from coin, so what came
        // back is executedAmount, as for a spot sell.
        filled = Number(body.executedAmount ?? 0);
      } else {
        const fee = String(body.feeCoin ?? '') === 'USDC' ? Number(body.fee ?? 0) : 0;
        filled = Number(body.executedQty ?? 0) - (Number.isFinite(fee) ? fee : 0);
        if (Number.isFinite(fee) && fee > 0) step.feeQty = fee;
      }
      const sell = spec.kind === 'order' && spec.side === CrossexOrderRequest.Side.SELL;
      if (filled > 0) {
        if (spec.kind === 'convert' && !isRouteStep(step)) job.totalCostUsd = nearestCents((job.totalCostUsd ?? 0) + Math.max(0, positiveOf(String(body.executedQty ?? '')) - filled));
        if (spec.kind === 'convert') await trimAfterRetry(step, Number(body.executedQty) || (step.planned ?? 0));
        const stuck = sell && (await sellRest(step, Number(body.executedQty)));
        const usdtFee = String(body.feeCoin ?? '') === 'USDT' ? Math.abs(Number(body.fee ?? 0)) || 0 : 0;
        const paid = spec.kind === 'order' && !sell ? Number(body.executedAmount ?? 0) : Number(body.executedQty ?? 0);
        if (Number.isFinite(paid) && paid > 0) {
          addMoveCost(step, paid - filled + usdtFee);
          if (spec.kind === 'order' && !sell) step.lossUsd = paid - filled + usdtFee;
        }
        finish(step, filled, spec.kind === 'convert' ? convertSpec(step).dest : spec.dest);
        if (stuck) halt(HALT_TEXT.sellStuck);
      } else if (spec.kind === 'convert' && retryPastReopen(step)) finish(step, 0, job.fundsAt);
      else if (sell && sellChain(step).length > 1) haltDead(step, HALT_TEXT.sellStuck);
      else haltDead(step, HALT_TEXT.nothingFilled);
      return;
    }
    const row = await transferRow(crossEx(), spec.coin, (r) => String(r.id) === venueId);
    if (!row) return;
    const status = String(row.status ?? '');
    if (status === 'SUCCESS') {
      const received = receivedOf(row, spec);
      const sent = Number(row.amount);
      if (received > 0 && Number.isFinite(sent) && sent > received) addMoveCost(step, sent - received);
      if (received > 0) finish(step, received, spec.dest);
      else halt(HALT_TEXT.nothingReceived);
      return;
    }
    if (TRANSFER_DEAD.test(status)) haltDead(step, transferFailText(row.failReason ?? ''));
  };

  /** The venue id of a send whose response was lost, or null when Gate has
   * no record of it. A transfer is found by its tag; an order by its tag,
   * which Gate resolves on the order endpoint; a convert by its quote id,
   * which Gate stores as the convert order's text (checked live 2026-09-07). */
  const lookup = async (spec: StepSpec, key: string): Promise<string | null> => {
    if (spec.kind === 'transfer') {
      const row = await transferRow(crossEx(), spec.coin, (r) => r.text === key);
      return row ? String(row.id) : null;
    }
    try {
      const { body } = await crossEx().getCrossexOrder(key);
      return body.orderId ? String(body.orderId) : null;
    } catch (err) {
      const c = classifyGateError(err);
      if (c.httpStatus === 404 || NOT_FOUND.test(c.label ?? '')) return null;
      throw err;
    }
  };

  const sweep = async (step: Step, spec: StepSpec, tag: string): Promise<string | null | undefined> => {
    if (spec.kind === 'transfer') return null;
    const symbol = spec.kind === 'convert' ? convertSpec(step).symbol : (step.perp?.symbol ?? SPOT_SYMBOL);
    const idOf = (rows: CrossexOrder[]): string | null | undefined => {
      const hit = rows.find((row) => String(row.text ?? '') === tag);
      if (!hit) return null;
      return hit.orderId ? String(hit.orderId) : undefined;
    };
    try {
      const open = idOf((await crossEx().listCrossexOpenOrders({ symbol })).body ?? []);
      if (open !== null) return open;
      const from = job.createdAt - SWEEP_SKEW_MS;
      for (let page = 1; page <= SWEEP_MAX_PAGES; page += 1) {
        const rows =
          (await crossEx().listCrossexHistoryOrders({ symbol, from, limit: SWEEP_PAGE_SIZE, page })).body ?? [];
        const hit = idOf(rows);
        if (hit !== null) return hit;
        if (rows.length < SWEEP_PAGE_SIZE) return null;
      }
      return undefined;
    } catch {
      return undefined;
    }
  };

  const pricedTicker = async (gives: TransferCoin): Promise<SpotTicker | null> => {
    const ticker = await spotTicker().catch(() => null);
    const price = Number(gives === 'USDC' ? ticker?.ask : ticker?.bid);
    return Number.isFinite(price) && price > 0 ? ticker : null;
  };

  const gapNetWait = async (): Promise<boolean> => {
    const cut = reopenOf(job.stepIndex)?.cut;
    if (cut?.gap !== 'convert') return false;
    const tries = (cut.netTries ?? 0) + 1;
    cut.netTries = tries;
    cut.netSince ??= deps.now();
    deps.jobs.write(job);
    const waitMs = (GAP_NET_WAITS_SEC[tries - 1] ?? 0) * 1000;
    const until = deps.now() + waitMs;
    if (!(waitMs > 0) || job.pauseRequested || until - cut.netSince > GAP_NET_MS) return false;
    while (deps.now() < until) {
      await deps.sleep(Math.min(POLL_MS, until - deps.now()));
      if (job.pauseRequested) return false;
    }
    return true;
  };

  const gapQuoteRetry = (): boolean => {
    const cut = reopenOf(job.stepIndex)?.cut;
    if (cut?.gap !== 'convert' || (cut.quoteTries ?? 0) >= GAP_QUOTE_RETRIES) return false;
    cut.quoteTries = (cut.quoteTries ?? 0) + 1;
    deps.jobs.write(job);
    return true;
  };

  const sendConvert = async (step: Step, amount: number): Promise<void> => {
    if (amount > CONVERT_MAX) {
      halt(HALT_TEXT.convertTooBig);
      return;
    }
    const spec = convertSpec(step);
    const wait = ctx.lastQuoteAt + CONVERT_GAP_MS - deps.now();
    if (wait > 0) await deps.sleep(wait);
    const gives: TransferCoin = spec.toCoin === 'USDC' ? 'USDC' : 'USDT';
    let ticker = await pricedTicker(gives);
    if (!ticker) {
      await deps.sleep(POLL_MS);
      ticker = await pricedTicker(gives);
    }
    if (!ticker) {
      halt(HALT_TEXT.noPrice);
      return;
    }
    ctx.lastQuoteAt = deps.now();
    ctx.quoting = true;
    ctx.quoteNotedAt = deps.now();
    deps.jobs.noteQuote(ctx.quoteNotedAt);
    const { body: quote } = await crossEx().createCrossexConvertQuote({
      crossexConvertQuoteRequest: {
        exchangeType: spec.venue,
        fromCoin: spec.fromCoin,
        toCoin: spec.toCoin,
        fromAmount: stripZeros(floorToStep(amount, CENT_STEP)),
      },
    });
    ctx.quoting = false;
    job.quotesChecked = true;
    const netCut = reopenOf(job.stepIndex)?.cut;
    if (netCut?.netTries !== undefined || netCut?.netSince !== undefined) {
      delete netCut.netTries;
      delete netCut.netSince;
    }
    const toAmount = Number(quote.toAmount);
    if (!(toAmount >= quoteFloor(amount, gives, ticker))) {
      if (!gapQuoteRetry()) halt(HALT_TEXT.poorQuote);
      return;
    }
    // On disk before the send: if the response is lost, the quote id is the
    // key that finds the order on Gate, so the step is never sent twice.
    step.quoteId = String(quote.quoteId);
    step.qty = toAmount;
    step.sentAt = deps.now();
    deps.jobs.write(job);
    const { body } = await crossEx().createCrossexConvertOrder({
      crossexConvertOrderRequest: { quoteId: step.quoteId },
    });
    if (!body.orderId) throw new Error('convert order response has no orderId');
    step.venueId = String(body.orderId);
    if (!isRouteStep(step)) job.totalCostUsd = nearestCents((job.totalCostUsd ?? 0) + Math.max(0, amount - toAmount));
    else addMoveCost(step, amount - toAmount);
    await trimAfterRetry(step, amount);
    finish(step, toAmount, spec.dest);
  };

  const send = async (step: Step, spec: MoneySpec, tag: string, amount: number): Promise<void> => {
    if (spec.kind === 'convert') return sendConvert(step, amount);
    step.sentAt = deps.now();
    deps.jobs.write(job);
    if (spec.kind === 'transfer') {
      step.venueId = await sendTransfer(crossEx(), { coin: spec.coin, amount, from: spec.from, to: spec.to, text: tag });
    } else {
      const size =
        spec.side === CrossexOrderRequest.Side.SELL
          ? { qty: floorToStep(amount, CENT_STEP) }
          : { quoteQty: stripZeros(roundToStep(amount, CENT_STEP, 'up')) };
      const { body } = await crossEx().createCrossexOrder({
        crossexOrderRequest: {
          symbol: SPOT_SYMBOL,
          side: spec.side,
          type: CrossexOrderRequest.Type.MARKET,
          ...size,
          text: tag,
        },
      });
      if (!body.orderId) throw new Error('order response has no orderId');
      step.venueId = String(body.orderId);
    }
    deps.jobs.write(job);
  };

  const trimRoute = async (missing: number, paid?: Pick<Step, 'from' | 'to'>): Promise<void> => {
    const start = job.steps.reduce((last, step, index) => (step.name === SLICE_STEP ? index : last), -1) + 1;
    const groups: Step[][] = [];
    for (const step of job.steps.slice(start).filter((later) => !isSent(later) && (!paid || (later.from === paid.from && later.to === paid.to)))) {
      const last = groups.at(-1);
      const joins = last !== undefined && (step.name === 'Convert to USDC' || (step.round !== null && step.round === last[0].round));
      if (last && joins) last.push(step);
      else groups.push([step]);
    }
    let left = missing;
    for (const group of groups.reverse()) {
      if (left < DUST_USDC) break;
      const head = group[0];
      const move = group.find((step) => MOVES_OUT.includes(step.name) || step.round === null)?.planned ?? 0;
      const size = floorCents(move - Math.min(left, move));
      const minimum = head.round === null ? DUST_USDC : roundMinimum(head.from, head.to, await usdcMinimum());
      if (size < minimum) {
        job.steps = job.steps.filter((step) => !group.includes(step));
        left = nearestCents(left - move);
        continue;
      }
      left = nearestCents(left - (move - size));
      if (head.round !== null) {
        for (const step of group) setRoundFigures(step, size);
        continue;
      }
      head.planned = size;
      if (group[1]) group[1].planned = floorCents(size * (1 - CONVERT_RATE));
    }
    renumberRounds();
  };

  const ownConvertsOf = (slice: Step): Step[] => {
    const from = job.steps.indexOf(slice) + 1;
    const end = job.steps.findIndex((later, at) => at >= from && !later.name.startsWith('Convert'));
    const symbol = slice.perp?.symbol;
    return job.steps
      .slice(from, end < 0 ? job.steps.length : end)
      .filter((convert) => convert.phase === 'realize' && !convert.retry && !isSent(convert) && convert.status !== 'done' && (convert.leg === undefined || convert.leg === symbol));
  };

  const replaceOwn = (own: Step[], amount: number, symbol: string | undefined): void => {
    const at = job.steps.indexOf(own[0]);
    job.steps = job.steps.filter((convert) => !own.includes(convert));
    const steps = asRealize(convertSteps(own[0].from, own[0].to, amount)).map((convert) => (symbol ? { ...convert, leg: symbol } : convert));
    if (amount >= convertMinOf(own[0].from)) job.steps.splice(at, 0, ...steps);
  };

  const isLegRoute = (convert: Step, leg: RealizeJobLeg): boolean => convert.from === leg.pool && convert.to === CONVERT_TO[leg.pool];

  const convertedFor = (leg: RealizeJobLeg, since: number, retried: boolean): number =>
    job.steps
      .filter((convert) => convert.leg === leg.symbol && isLegRoute(convert, leg) && convert.status === 'done' && convert.name.startsWith('Convert') && convert.name !== 'Convert to USDC')
      .filter((convert) => (convert.doneAt ?? 0) >= since && (!retried || Boolean(convert.retry)))
      .reduce((total, convert) => total + (convert.qty ?? 0) / (1 - CONVERT_RATE), 0);

  const plannedOf = (steps: Step[]): number => steps.filter((convert) => convert.name !== 'Convert to USDC').reduce((total, convert) => total + (convert.planned ?? 0), 0);

  const trimAfterRetry = async (step: Step, given: number): Promise<void> => {
    if (!step.retry) return;
    const slice = job.steps.slice(job.steps.indexOf(step) + 1).find((later) => !later.name.startsWith('Convert'));
    const own = slice?.name === SLICE_STEP ? ownConvertsOf(slice).filter((convert) => convert.from === step.from && convert.to === step.to) : [];
    const planned = plannedOf(own);
    const left = nearestCents(Math.max(0, given - planned));
    if (own.length > 0) replaceOwn(own, floorCents(Math.max(0, planned - given)), slice?.perp?.symbol);
    if (left > 0) await trimRoute(left, step);
  };

  const retryPastReopen = (step: Step): boolean => Boolean(step.retry) && !reopenOf(job.stepIndex);

  const spliceConverts = (step: Step, route: { from: Pool; to: Pool }, retry: StepRetry, symbol: string): void => {
    step.retry = retry;
    const converts = asRealize(convertSteps(route.from, route.to, retry.convertAmount)).map((convert) => ({ ...convert, retry, leg: symbol }));
    job.steps.splice(job.steps.indexOf(step), 0, ...converts);
    deps.jobs.write(job);
  };

  const quotesLeft = (): number => (deps.now() < deps.jobs.quotesBlockedUntil() ? 0 : CONVERT_QUOTES_PER_DAY - deps.jobs.quotesSince(deps.now() - DAY_MS));

  const hasQuoteLeft = async (convert: Step, amount: number): Promise<boolean> => {
    const spec = convertSpec(convert);
    const wait = ctx.lastQuoteAt + CONVERT_GAP_MS - deps.now();
    if (wait > 0) await deps.sleep(wait);
    ctx.lastQuoteAt = deps.now();
    const notedAt = deps.now();
    deps.jobs.noteQuote(notedAt);
    try {
      await crossEx().createCrossexConvertQuote({
        crossexConvertQuoteRequest: {
          exchangeType: spec.venue,
          fromCoin: spec.fromCoin,
          toCoin: spec.toCoin,
          fromAmount: stripZeros(floorToStep(amount, CENT_STEP)),
        },
      });
      return true;
    } catch (err) {
      const c = classifyGateError(err);
      if (!quoteMayExist(err, c)) deps.jobs.dropQuote(notedAt);
      if (c.category === 'insufficient-margin') return true;
      if (c.category !== 'rate-limited') throw err;
      return false;
    }
  };

  const unsentConverts = (): Step[] =>
    job.steps.filter((step) => step.phase === 'realize' && step.status !== 'done' && !isSent(step) && STEPS[step.name as StepName]?.kind === 'convert');

  const quoteChecksOf = async (): Promise<{ convert: Step; amount: number }[]> => {
    if (job.quotesChecked) return [];
    const kinds = new Map<string, Step>();
    for (const step of unsentConverts()) if (!kinds.has(convertSpec(step).symbol)) kinds.set(convertSpec(step).symbol, step);
    if (kinds.size === 0) return [];
    const account = await readAccount(crossEx());
    return [...kinds.values()]
      .map((convert) => {
        const spec = convertSpec(convert);
        const wallet = spec.fromCoin === 'USDT' ? USDT_WALLET : poolWallet(spec.venue);
        const minimum = sellMinOf(convert);
        return { convert, minimum, amount: Math.min(floorCents(convert.planned ?? 0), floorCents(Math.max(0, account.cash(wallet)))) };
      })
      .filter(({ amount, minimum }) => amount >= minimum);
  };

  const quotesShort = async (need: number): Promise<boolean> => quotesLeft() < (await quoteChecksOf()).length + unsentConverts().length + need;

  const checkQuotes = async (checks: { convert: Step; amount: number }[]): Promise<boolean> => {
    for (const { convert, amount } of checks) {
      const first = quotesLeft() >= 1 ? await askQuote(convert, amount) : false;
      if (first === null) return unreachable();
      if (first) continue;
      if (quotesLeft() >= 1) {
        await deps.sleep(QUOTE_RECHECK_MS);
        const again = await askQuote(convert, amount);
        if (again === null) return unreachable();
        if (again) continue;
        deps.jobs.blockQuotesUntil(Math.floor(deps.now() / DAY_MS + 1) * DAY_MS);
      }
      halt(HALT_TEXT.quotesUsed);
      return false;
    }
    return true;
  };

  const askQuote = async (convert: Step, amount: number): Promise<boolean | null> => {
    for (let tries = 0; tries < CHECK_QUOTE_TRIES; tries += 1) {
      if (tries > 0) {
        if (quotesLeft() < 1) return false;
        await deps.sleep(POLL_MS);
      }
      try {
        return await hasQuoteLeft(convert, amount);
      } catch (err) {
        if (!classifyGateError(err).retryable) throw err;
      }
    }
    return null;
  };

  const unreachable = (): false => {
    halt(HALT_TEXT.convertUnreachable);
    return false;
  };

  // When the money gate first held the step now waiting on it. Kept for
  // this run only, so a Resume waits a full timeout again.
  let gateSince: number | null = null;

  const runStep = async (step: Step, spec: MoneySpec): Promise<void> => {
  let phase: 'poll' | 'lookup' | 'read' | 'send' = 'poll';
  let amount: number | null = null;
  ctx.quoting = false;
  try {
    if (step.venueId !== null) {
      await poll(step, spec, step.venueId);
      if (job.status === 'running' && step.status !== 'done') await deps.sleep(POLL_MS);
      return;
    }
    const key = spec.kind === 'convert' ? step.quoteId : step.text;
    if (step.text !== null && key !== null) {
      phase = 'lookup';
      const found = (await lookUpInWindow(deps, () => lookup(spec, key))) ?? (await sweep(step, spec, key));
      if (found === undefined) {
        halt(HALT_TEXT.unconfirmed);
        return;
      }
      if (found !== null) {
        step.venueId = found;
        deps.jobs.write(job);
        return;
      }
      if (retryPastReopen(step)) {
        finish(step, 0, job.fundsAt);
        return;
      }
      if (step.sentAt !== undefined) {
        if (!reopenAhead(HALT_TEXT.notListed)) delete step.sentAt;
        halt(HALT_TEXT.notListed);
        return;
      }
    }
    // Nothing of this step is sent, so a pause asked for during the
    // transfer a Realize hands on to stops here.
    if (job.pauseRequested && step.phase === 'route') {
      ctx.pauseNow();
      return;
    }
    if (deps.pollOnly && !reopenOf(job.stepIndex)) {
      halt(HALT_TEXT.restart, 'restart');
      return;
    }
    // A step that takes cash out of CrossEx margin waits while a TWAP has an
    // order live: its hedge counts on that margin. It checks before the
    // balance read, and again right before the send with no await between,
    // so a TWAP slice that starts after the second check sees this step as
    // sent. A halted TWAP will not end on its own, so the step halts at
    // once; a wait past the step's own timeout halts too. Nothing is sent
    // either way, so Resume checks again and Abandon is safe.
    const marginWait = (): boolean => {
      const hold = MARGIN_OUT_STEPS.includes(step.name) ? (deps.moneyGate?.() ?? null) : null;
      if (!hold) {
        gateSince = null;
        return false;
      }
      gateSince ??= deps.now();
      if (hold.halted) halt(GATE_TEXT.halted(hold.market));
      else if (deps.now() - gateSince > timeoutFor(spec)) halt(GATE_TEXT.waited(hold.market));
      else step.startedAt = deps.now();
      return true;
    };
    if (marginWait()) {
      if (job.status === 'running') await deps.sleep(POLL_MS);
      return;
    }
    phase = 'read';
    amount = await prepare(step);
    if (amount === null) return;
    if (spec.kind === 'transfer' && !isSendable(amount)) {
      halt(HALT_TEXT.cashTooLow);
      return;
    }
    if (marginWait()) {
      if (job.status === 'running') await deps.sleep(POLL_MS);
      return;
    }
    if (step.text === null) {
      job.tagCount += 1;
      step.text = tagFor(job.id, job.tagCount);
      deps.jobs.write(job);
    }
    phase = 'send';
    await send(step, spec, step.text, amount);
  } catch (err) {
    const c = classifyGateError(err);
    const notFound = c.httpStatus === 404 || NOT_FOUND.test(c.label ?? '');
    if (phase === 'send' && ctx.quoting && !quoteMayExist(err, c)) deps.jobs.dropQuote(ctx.quoteNotedAt);
    const serverDown = phase === 'send' && c.httpStatus !== undefined && c.httpStatus >= 500;
    if (phase === 'send' && (isRefusal(c) || c.category === 'rate-limited')) {
      delete step.sentAt;
      // Gate refused the Convert, so the quoted amount never landed.
      if (spec.kind === 'convert') step.qty = null;
      deps.jobs.write(job);
    }
    // A rate limit at send stops the run, so the trader sees it and Gate
    // is not asked again each second. The tag and quote id stay, so Resume
    // looks the send up before it sends again. A refused quote means the
    // day's 100 Convert quotes are used up.
    if (phase === 'send' && c.category === 'rate-limited') {
      if (ctx.quoting) deps.jobs.blockQuotesUntil(Math.floor(deps.now() / DAY_MS + 1) * DAY_MS);
      halt(ctx.quoting ? HALT_TEXT.quotesUsed : HALT_TEXT.rateLimited);
    } else if (phase === 'send' && ctx.quoting && (c.retryable || serverDown) && reopenOf(job.stepIndex)?.cut?.gap === 'convert') {
      if (!(await gapNetWait())) halt(HALT_TEXT.convertUnreachable);
    } else if (c.retryable || serverDown || (phase === 'poll' && notFound)) {
      await deps.sleep(POLL_MS);
    } else if (phase === 'send' && ctx.quoting && !isRefusal(c) && reopenOf(job.stepIndex)?.cut?.gap === 'convert' && !gapQuoteRetry()) {
      const cut = reopenOf(job.stepIndex)?.cut;
      if (cut) cut.failed ??= haltReasonFor(err);
      halt(haltReasonFor(err));
    } else if (phase !== 'send' || isRefusal(c)) {
      if (phase === 'send') step.quoteId = null;
      halt(
        spec.kind === 'transfer' && amount !== null && isSpotShortfall(spec.from, c)
          ? spotShortfallFailText(refusalReason(err), spec.coin, amount)
          : haltReasonFor(err),
      );
    } else {
      await deps.sleep(POLL_MS);
    }
  }
  };

  return {
    runStep,
    convertSpec,
    sellMinOf,
    spliceConverts,
    ownConvertsOf,
    replaceOwn,
    isLegRoute,
    convertedFor,
    plannedOf,
    quotesLeft,
    unsentConverts,
    quoteChecksOf,
    quotesShort,
    checkQuotes,
  };
}
