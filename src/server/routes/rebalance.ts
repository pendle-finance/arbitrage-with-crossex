import type { FastifyInstance, FastifyReply } from 'fastify';
import { classifyPlain, CoreError, describeError } from '../../core/errors';
import { fetchBorosOrderBook, fetchBorosTransactions, resolveBorosFetch, resolveCollateralPricesUsd } from '../../core/boros/client';
import { BOROS_API_BASE, CROSS_MARKET_ID, packMarketAcc } from '../../core/boros/borosApi';
import { halfCapSeedPct } from '../../core/boros/rollProbe';
import { borosTimeToMaturitySec } from '../../core/boros/opportunities';
import type { NormalizedBook } from '../../core/estimate/books';
import { driftBpOf, readSpeedBp, usualSpeedBp } from '../../core/estimate/drift';
import { DEFAULT_STEP, parseSymbol } from '../../core/numbers';
import { type BorosCloseCharge, type BorosCloseCostInput, borosCloseCostOf, type DeleverInput, type DeleverPlan, type DeleverRequest, planDelever } from '../../core/rebalance/delever';
import { computeExposure } from '../../core/positions';
import {
  capsUsdOf,
  isInProfit,
  type CloseTime,
  positiveOf,
  type PerpRule,
  type PerpSide,
  twapEstimateOf,
  type RealizeEstimate,
  type RealizeExec,
  type RealizeLeg,
  type RealizePerp,
  type RealizePlan,
  driftUsdOf,
} from '../../core/rebalance/realize';
import { oneOrderUsdOf, type SliceOption } from '../../core/rebalance/slices';
import {
  arrivesFor,
  bookLevels,
  bucketsFrom,
  DEBT_STAYS_REASON,
  DUST_USDC,
  EVEN_GOAL,
  floorCents,
  fullPlanOf,
  imUsedOf,
  nearestCents,
  notionalByWallet,
  planFor,
  POOLS,
  realizeTabEstimateOf,
  realizeTabOf,
  twapJobsOf,
  type TwapSearch,
  REPAY_GOAL,
  SPOT_PAIR,
  SPOT_SYMBOL,
  type EvenPlan,
  type Goal,
  type GoalKind,
  type InterestPaidLike,
  type Pool,
  type RouteName,
} from '../../core/rebalance/plan';
import { TWAP_DEFAULT_INPUT } from '../../core/preview';
import { splitFixOf, type SplitLeg, splitPlans, splitSlices, type TwapInput, type TwapPlan, type TwapPlanResult, type TwapRefusal } from '../../core/twap';
import { TIMEOUT_MAX_S, TIMEOUT_MIN_S, TIMEOUT_RANGE_TEXT } from '../../engine/create';
import type { AppDeps } from '../app';
import { TTL } from '../cache';
import { type OrderLeg, perpBooks as perpBooksOf, qtyText, readRules as readRulesOf, repegOf, runViewFor, sliceEngineOf, takerAfterOf, twapPlanFor as twapPlanForDeps } from '../childDeals';
import { DISCLAIMER_NOT_ACCEPTED, isDisclaimerAccepted } from '../disclaimer';
import { catchRateLimit, refuse, sendError } from '../errorReply';
import type { TwapRunDeps } from '../rebalance/runCtx';
import { stopLiveChild } from '../slices/child';
import { markOpenGap, sliceStepBehind } from '../slices/gap';
import { isSlicedTwap } from '../slices/view';
import type { DealBody } from './deals';
import { INTEREST_OVERFLOW, InterestFile, syncInterest } from '../interestLedger';
import {
  ADD_BACK_FIRST,
  addBackAbandonText,
  addBackGapsOf,
  bannerFor,
  FIX_UNCONFIRMED,
  formatMoney,
  gapsLeftBy,
  HALT_TEXT,
  inTransitOf,
  MAKER_REST_MS,
  newJob,
  requestPause,
  SLICE_STEP,
  type FixAction,
  type Job,
  type JobFile,
  type JobKind,
  type JobPerp,
  type JobThen,
  type MakerOpts,
  type StepName,
} from '../rebalanceJob';
import { clashText, type LiveRun, moneyLock, rebalanceSymbolsOf, resumeLock as resumeLockOf, startLock, symbolClash, twapClearDebtLock } from '../runLocks';
import { startTwapFor } from './twap';
import {
  applyFix,
  BOROS_OTHER_WALLET_TEXT,
  cancelRestingLead,
  costLeftChild,
  creditGapChild,
  endHaltedChildren,
  type PlanNext,
  receivedOf,
  runJob,
  sameBorosWallet,
  settleAddBack,
  STEPS,
  transferRow,
  type RunnerDeps,
} from '../rebalanceRunner';
import { BOROS_LOGIN_CHANGED } from '../borosClose';
import { configuredRoot, createBorosCloseDeps, createPairPricer } from './borosPair';

const BOROS_GAS_PAGES = 3;
const ROUTE_NAMES: readonly string[] = ['mix', 'loop', 'convert'];
const GOAL_KINDS: readonly string[] = ['even', 'repay', 'custom'];
const ALREADY_EVEN = 'Already even.';
const NO_LEGS = 'No open positions. Nothing to rebalance.';
const NO_BORROW = 'No debt to clear.';
const NOTHING_TO_MOVE = 'Nothing to move.';
const CUSTOM_NEEDS = 'A custom move needs from, to and amount.';
const RELOAD_TEXT = 'This page is out of date. Reload it and check the plan before you rebalance.';
const PLAN_CHANGED_TEXT = 'The plan changed. Check the new route before you rebalance.';
const JOB_KINDS: readonly string[] = ['move', 'realize', 'delever', 'twap'];
const EXECS: readonly string[] = ['maker', 'market'];
const FIX_ACTIONS: readonly string[] = ['market', 'limit', 'boros-retry', 'add-back', 'unwind'];
const NOTHING_TO_REALIZE = 'No perp in profit to realize.';
const NOTHING_TO_CLOSE = 'Nothing to close.';
export const NOTHING_TO_FIX = 'Nothing is left to fix.';
export const FIX_RUNNING = 'A fix is still running. Wait for it to finish.';
const NOT_SLICED = 'Only a sliced run can pause.';
const REALIZE_TARGET_NEEDED = 'Pick Clear debt, All or Custom before you realize.';
const CUSTOM_NEEDS_USD = 'Enter the Custom amount before you realize.';
const EXCHANGE_HAS_NO_UPNL = 'This exchange has no winning leg to realize now. Pick another.';
const DELEVER_NEEDS = 'A Delever needs perps, Boros legs and an order mode.';
const NO_BOROS_WALLET = 'The app has no Boros wallet to close the Boros share with.';
const DELEVER_ISOLATED = (market: string): string =>
  `${market} has an isolated position or orders on Boros. Close them on Boros first.`;
const YEAR_SEC = 365 * 86_400;

export const STALE_TEXT = 'Gate is limiting requests from this account. Try again in a few seconds.';

export const conflict = (reply: FastifyReply, message: string, label?: string): FastifyReply =>
  reply.code(409).send({ ok: false, error: { category: 'validation', label, message, retryable: true } });

export const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

export { readChildFees, type TradePage, type TradeRow } from '../childDeals';

function twapInputOf(value: unknown): TwapInput | null {
  if (value === undefined || value === null) return null;
  const raw = value as Partial<Record<keyof TwapInput, unknown>>;
  const num = (field: unknown): number | undefined => (typeof field === 'number' ? field : undefined);
  const input: TwapInput = {
    ...(raw.durationSec === undefined ? {} : { durationSec: num(raw.durationSec) }),
    ...(raw.intervalSec === undefined ? {} : { intervalSec: num(raw.intervalSec) }),
    ...(raw.slices === undefined ? {} : { slices: num(raw.slices) }),
    ...(typeof raw.sliceQty === 'string' ? { sliceQty: raw.sliceQty } : {}),
  };
  if (Object.values(input).some((field) => field === undefined)) throw new CoreError('twap needs numbers for durationSec, intervalSec and slices');
  return input;
}

function twapSliceSecOf(twap: TwapInput): number | undefined {
  const sec = twap.intervalSec ?? (twap.durationSec !== undefined && twap.slices ? twap.durationSec / twap.slices : undefined);
  return sec !== undefined && sec > 0 ? sec : undefined;
}

function realizeCloseQueryOf(exec: unknown, takerAfterSec: unknown): CloseTime {
  if (exec !== undefined && !isExec(exec)) throw new CoreError(`unknown order mode ${String(exec)}`);
  const sec = takerAfterSec === undefined ? undefined : takerAfterSec === 'never' ? null : Number(takerAfterSec);
  if (typeof sec === 'number' && !(Number.isInteger(sec) && sec > 0)) throw new CoreError('realizeTakerAfterSec must be a whole number of seconds or never');
  return { ...(exec === undefined ? {} : { exec }), ...(sec === undefined ? {} : { takerAfterSec: sec }) };
}

function realizeTwapQueryOf(durationSec: unknown, slices: unknown): TwapInput | null {
  if (durationSec === undefined && slices === undefined) return null;
  const duration = Number(durationSec);
  const count = Number(slices);
  if (!Number.isInteger(duration) || !Number.isInteger(count) || duration <= 0 || count <= 0) {
    throw new CoreError('twapDurationSec and twapSlices must be whole numbers');
  }
  return { durationSec: duration, slices: count };
}

interface RealizeTwap {
  plan: TwapPlan | null;
  refusal: TwapRefusal | null;
  price: number;
  legs: { symbol: string; slices: number; plan: TwapPlan | null }[];
  estimates: Record<RealizeExec, RealizeEstimate> | null;
}

export const PLAN_CHANGED_LABEL = 'PLAN_CHANGED';

const orEmpty = <T>(read: Promise<{ value: T[]; stale: boolean }>): Promise<{ value: T[]; stale: boolean }> =>
  read.catch(() => ({ value: [], stale: true }));

const isRouteName = (value: unknown): value is RouteName => typeof value === 'string' && ROUTE_NAMES.includes(value);

const isGoalKind = (value: unknown): value is GoalKind => typeof value === 'string' && GOAL_KINDS.includes(value);

const isPool = (value: unknown): value is Pool => typeof value === 'string' && (POOLS as readonly string[]).includes(value);

const isShownCost = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

const isPositive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

const isExec = (value: unknown): value is RealizeExec => typeof value === 'string' && EXECS.includes(value);

const isJobKind = (value: unknown): value is JobKind => typeof value === 'string' && JOB_KINDS.includes(value);

const isFixAction = (value: unknown): value is FixAction => typeof value === 'string' && FIX_ACTIONS.includes(value);

function positiveQueryOf(raw: unknown, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = typeof raw === 'string' ? Number(raw) : raw;
  if (!isPositive(value)) throw new CoreError(`${name} must be a positive number`);
  return value;
}

function exchangeQueryOf(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^[A-Z]+$/.test(raw)) throw new CoreError('realizeExchange must be an exchange name such as GATE');
  return raw;
}

function deleverRequestOf(value: unknown): DeleverRequest | null {
  const raw = (value ?? {}) as Partial<Record<keyof DeleverRequest, unknown>>;
  if (!Array.isArray(raw.perps) || !Array.isArray(raw.boros) || !isExec(raw.exec)) return null;
  const perps = raw.perps.map((leg: unknown) => {
    const { symbol, qty } = (leg ?? {}) as { symbol?: unknown; qty?: unknown };
    return typeof symbol === 'string' && isPositive(qty) ? { symbol, qty } : null;
  });
  const boros = raw.boros.map((leg: unknown) => {
    const { marketId, size } = (leg ?? {}) as { marketId?: unknown; size?: unknown };
    return typeof marketId === 'number' && Number.isInteger(marketId) && isPositive(size) ? { marketId, size } : null;
  });
  if (perps.some((leg) => leg === null) || boros.some((leg) => leg === null)) return null;
  return {
    perps: perps.filter((leg) => leg !== null),
    boros: boros.filter((leg) => leg !== null),
    exec: raw.exec,
  };
}

const REALIZE_TARGETS = { 'clear-debt': 'clearDebt', all: 'all', custom: 'custom' } as const;
type RealizeTarget = keyof typeof REALIZE_TARGETS;
const isRealizeTarget = (value: unknown): value is RealizeTarget => typeof value === 'string' && Object.hasOwn(REALIZE_TARGETS, value);

const sliceCountOf = (options: SliceOption[], sliceUsd: number, notionalUsd: number): number =>
  options.find((option) => option.sizeUsd === sliceUsd)?.count ?? Math.max(1, Math.ceil(notionalUsd / sliceUsd));

const belowMinText = (refused: NonNullable<DeleverPlan['refused']>): string =>
  refused.reason === 'same-side'
    ? 'Both perps are on the same side, so a Delever would add to the position.'
    : `${refused.venue} takes at least ${refused.minQty} ${refused.coin}.`;

const twapQtysOf = (plan: { slices: number; sliceQty: string; lastQty: string }): number[] =>
  plan.slices > 0 ? [...Array.from({ length: plan.slices - 1 }, () => Number(plan.sliceQty)), Number(plan.lastQty)] : [];

interface LivePerp extends JobPerp {
  base: string;
  markPrice: number;
  initialMargin: number;
  maxLeverage?: string;
}

const livePerpsOf = (perps: RealizePerp[]): LivePerp[] =>
  perps.flatMap((perp) => {
    const qty = Number(perp.positionQty);
    if (!perp.symbol || !Number.isFinite(qty) || qty === 0) return [];
    const { exchange, base } = parseSymbol(perp.symbol);
    const side: PerpSide = qty < 0 ? 'SHORT' : 'LONG';
    return [{ symbol: perp.symbol, exchange, base, side, qty: Math.abs(qty), markPrice: positiveOf(perp.markPrice), initialMargin: positiveOf(perp.initialMargin), maxLeverage: perp.maxLeverage }];
  });

const jobPerpsOf = (perps: RealizePerp[]): JobPerp[] =>
  livePerpsOf(perps).map(({ symbol, exchange, side, qty }) => ({ symbol, exchange, side, qty }));

/** The custom goal from a query or body: null when none of its three parts
 * is given, the goal when all three are, and an error in between. */
function customGoalOf(input: { from?: unknown; to?: unknown; amount?: unknown }): Goal | null {
  const { from, to, amount } = input;
  if (from === undefined && to === undefined && amount === undefined) return null;
  const usd = typeof amount === 'string' ? Number(amount) : amount;
  if (!isPool(from) || !isPool(to) || typeof usd !== 'number' || !Number.isFinite(usd) || usd <= 0) {
    throw new CoreError(CUSTOM_NEEDS);
  }
  if (from === to) throw new CoreError(`from and to are both ${from}`);
  return { kind: 'custom', from, to, amount: floorCents(usd) };
}

/** Why a plan has nothing to run, in the goal's own words. */
function nothingText(plan: EvenPlan): string {
  if (plan.goal.kind === 'repay') return plan.routes.convert.reason ?? NO_BORROW;
  if (plan.goal.kind === 'custom') return NOTHING_TO_MOVE;
  return plan.noLegs ? NO_LEGS : ALREADY_EVEN;
}

const cents = (usd: number): number => Math.round(usd * 100);

const costRoseTooMuch = (fresh: number, shown: number): boolean =>
  cents(fresh) - cents(shown) > Math.max(100, cents(shown) / 20);

interface RouteCost {
  costUsd: number;
  moveUsd: number;
}

export const routeCostRoseText = (fresh: RouteCost, shown: RouteCost): string =>
  `The transfer of ${formatMoney(fresh.moveUsd)} USD now costs ${formatMoney(fresh.costUsd)} USD. Shown before: ${formatMoney(shown.costUsd)} USD for ${formatMoney(shown.moveUsd)} USD. Press Resume to accept the new cost.`;

const LATER_COST_ROOM = 0.0005;

function laterCostRoseTooMuch(fresh: RouteCost, shown: RouteCost, flatFeesUsd: number): boolean {
  const moveUsd = Math.min(fresh.moveUsd, shown.moveUsd);
  const scaled = shown.moveUsd > 0 ? (shown.costUsd * moveUsd) / shown.moveUsd : shown.costUsd;
  const fair = Math.max(scaled, Math.min(shown.costUsd, flatFeesUsd));
  return cents(fresh.costUsd) > cents(fair + Math.max(1, moveUsd * LATER_COST_ROOM));
}

/** Why the transfer after a Realize did not start when its route is gone. */
export const ROUTE_CHANGED_TEXT = 'The route changed.';

/** The picked Clear debt route once the Realize before it is done: refused
 * when it is closed, has no cash to move or now costs too much more than the
 * trader last saw, nothing when the debt is already clear. A mix that is gone
 * is only rounds or only a Convert now, so the recommended route stands in
 * for it under the same cost limit. `plan` is the debt plan on the balances
 * now; `planFor` plans it with no perp, so it never realizes: a Realize that
 * ended short leaves less cash, and the route moves only what is there. */
export function routeAfterRealize(plan: EvenPlan, then: Pick<JobThen, 'route' | 'shownCostUsd' | 'shownMoveUsd'>): PlanNext {
  const refusedBy = (reason: string | null): PlanNext => ({ kind: 'refused', reason: reason ?? ROUTE_CHANGED_TEXT });
  if (plan.balanced) return plan.routes.convert.reason === null ? { kind: 'nothing' } : refusedBy(plan.routes.convert.reason);
  const route = plan.routes[then.route] ? then.route : (plan.recommended ?? then.route);
  const picked = plan.routes[route];
  if (!picked?.available) return plan.moves + plan.shortOfEven < DUST_USDC ? { kind: 'nothing' } : refusedBy(picked?.reason ?? null);
  if (picked.steps.length === 0) return refusedBy(DEBT_STAYS_REASON);
  const fresh = { costUsd: picked.costUsd, moveUsd: floorCents(picked.steps.reduce((total, step) => total + step.move, 0)) };
  const shown = { costUsd: then.shownCostUsd ?? 0, moveUsd: then.shownMoveUsd ?? fresh.moveUsd };
  const flatFeesUsd = picked.steps.reduce((total, step) => total + (step.kind === 'round' ? step.move - arrivesFor(step.from, step.to, step.move) : 0), 0);
  if (laterCostRoseTooMuch(fresh, shown, flatFeesUsd)) {
    return { kind: 'refused', reason: routeCostRoseText(fresh, shown), offer: { route, shownCostUsd: fresh.costUsd, shownMoveUsd: fresh.moveUsd } };
  }
  return {
    kind: 'steps',
    route,
    steps: picked.steps,
    costUsd: picked.costUsd,
    amount: fresh.moveUsd,
    debtLeftUsd: plan.shortOfEven,
    target: picked.after,
    routeImpactUsd: picked.priceImpactUsd,
    priceGainUsd: picked.priceGainUsd,
    idleSaleUsd: picked.idleSale?.usdc ?? 0,
  };
}

interface ShownLeg {
  symbol: string;
  qty: number;
}

function shownLegsOf(value: unknown): ShownLeg[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const isShownLeg = (leg: unknown): leg is ShownLeg => {
    const { symbol, qty } = (leg ?? {}) as Partial<ShownLeg>;
    return typeof symbol === 'string' && typeof qty === 'number' && Number.isFinite(qty);
  };
  return value.every(isShownLeg) ? value : null;
}

const SHOWN_SIZE_GAP = 0.01;

export function isShownRealize(fresh: RealizeLeg[], shown: ShownLeg[], rules: Record<string, PerpRule>): boolean {
  if (fresh.length !== shown.length) return false;
  return fresh.every((leg) => {
    const seen = shown.find((candidate) => candidate.symbol === leg.symbol);
    const lot = Number(rules[leg.symbol]?.lotSize) || Number(DEFAULT_STEP);
    const allowedLots = Math.max(1, Math.floor((leg.qty * SHOWN_SIZE_GAP) / lot + 1e-9));
    return seen !== undefined && Math.abs(Math.round(seen.qty / lot) - Math.round(leg.qty / lot)) <= allowedLots;
  });
}

export function coinsChanged(fresh: RealizeLeg[], shown: unknown): boolean {
  if (!Array.isArray(shown)) return false;
  const seen = new Set(shown.map((row) => (row as { symbol?: unknown } | null)?.symbol));
  return fresh.some((leg) => !seen.has(leg.symbol));
}

interface ShownMargin {
  symbol: string;
  at: 'before' | 'gap' | null;
  firstQty: number | null;
}

export function marginGrew(fresh: RealizeLeg[], shown: unknown, rules: Record<string, PerpRule>): boolean {
  const rows = Array.isArray(shown) ? (shown as Partial<ShownMargin>[]) : [];
  return fresh.some((leg) => {
    if (leg.margin?.at !== 'gap') return false;
    const seen = rows.find((row) => row?.symbol === leg.symbol);
    if (seen?.at !== 'gap' || typeof seen.firstQty !== 'number') return true;
    const lot = Number(rules[leg.symbol]?.lotSize) || Number(DEFAULT_STEP);
    return leg.margin.firstQty - seen.firstQty > Math.max(lot, seen.firstQty * SHOWN_SIZE_GAP) + 1e-9;
  });
}

export function rebalanceRoutes(deps: AppDeps) {
  return async function plugin(app: FastifyInstance): Promise<void> {
    app.setErrorHandler((err, req, reply) => sendError(err, req, reply, classifyPlain));
    const jobs = deps.rebalance?.jobs ?? null;
    const now = (): number => deps.engine!.clock.now();
    const alert = (pairId: string | null, message: string): void => {
      console.error(message);
      const engine = deps.engine;
      if (engine) engine.store.alert('error', pairId, message, engine.clock.now(), { once: true });
    };
    const onHalt = (job: Job): void => alert(`rebalance:${job.id}`, bannerFor(job));
    let inflight: Promise<void> | null = null;

    const ackAlerts = (job: Job): void => {
      const store = deps.engine?.store;
      if (!store) return;
      for (const row of store.listAlerts({ unackedOnly: true })) {
        const pairId = 'pair_id' in row ? row.pair_id : row.pairId;
        if (pairId === `rebalance:${job.id}`) store.ackAlert(row.id);
      }
    };

    const requireJobs = (): JobFile => {
      if (!jobs) throw new CoreError('rebalance store not configured', 'not-configured');
      return jobs;
    };

    const pricer = createPairPricer(deps);
    const borosFetch = resolveBorosFetch(deps.borosFetch);
    const borosCloseDeps = createBorosCloseDeps(deps, pricer);
    const envTakerFee = Number(process.env.BOROS_TAKER_FEE_OVERRIDE);
    const takerFeeOverride = Number.isFinite(envTakerFee) ? envTakerFee : undefined;
    let fixing: Promise<Job> | null = null;

    const borosSlippagePct = async (marketId: number): Promise<number | null> => {
      const market = (await pricer.loadMarkets(false)).find((m) => m.marketId === marketId);
      return halfCapSeedPct([market?.maxRateDeviationApr ?? 0]);
    };

    const borosCollateralUsd = async (marketId: number): Promise<number | null> => {
      const markets = await pricer.loadMarkets(false);
      const market = markets.find((m) => m.marketId === marketId);
      const price = market ? resolveCollateralPricesUsd(markets).get(market.tokenId) : undefined;
      return isPositive(price) ? price : null;
    };

    const borosGasOf = async (root: string, txs: string[]): Promise<{ gasUsd: number; gasTxs: string[] }> => {
      const want = new Set(txs);
      const found = new Set<string>();
      let gasUsd = 0;
      let resumeToken: string | null = null;
      for (let page = 0; page < BOROS_GAS_PAGES && found.size < want.size; page += 1) {
        const resp = await borosFetch(
          `${BOROS_API_BASE}/v1/accounts/gas-consumption-history?root=${root}&limit=100${resumeToken ? `&resumeToken=${encodeURIComponent(resumeToken)}` : ''}`,
          { signal: AbortSignal.timeout(15_000) },
        );
        if (!resp.ok) break;
        const body = (await resp.json()) as { results?: { txHash?: unknown; gasFee?: unknown }[]; resumeToken?: string | null };
        for (const row of body.results ?? []) {
          const hash = typeof row.txHash === 'string' ? row.txHash.toLowerCase() : '';
          const fee = typeof row.gasFee === 'number' ? row.gasFee : typeof row.gasFee === 'string' && row.gasFee.trim() !== '' ? Number(row.gasFee) : Number.NaN;
          if (!want.has(hash) || !(fee >= 0)) continue;
          found.add(hash);
          gasUsd += fee;
        }
        resumeToken = body.resumeToken ?? null;
        if (!resumeToken || !body.results?.length) break;
      }
      return { gasUsd, gasTxs: [...found] };
    };

    const borosCloseCostUsd = async (input: BorosCloseCostInput): Promise<BorosCloseCharge | null> => {
      const root = configuredRoot();
      const markets = await pricer.loadMarkets(false);
      const market = markets.find((m) => m.marketId === input.marketId);
      const price = market ? resolveCollateralPricesUsd(markets).get(market.tokenId) : undefined;
      if (!root || !market || !isPositive(price)) return null;
      const marketAcc = packMarketAcc(root as `0x${string}`, 0, market.tokenId, CROSS_MARKET_ID);
      const read = await fetchBorosTransactions(borosFetch, marketAcc, input.marketId, { pages: 1 }).catch(() => null);
      const cost = borosCloseCostOf(
        input,
        read?.txns ?? null,
        { feeRate: takerFeeOverride ?? market.takerFeeRate, priceUsd: price, yearsAt: (sec) => borosTimeToMaturitySec(market, sec) / YEAR_SEC },
        Math.floor(now() / 1000),
      );
      const charged = new Set((input.skipTx ?? []).map((hash) => hash.toLowerCase()));
      const txs = [...new Set([...cost.txHashes, ...(input.dueTx ?? [])].map((hash) => hash.toLowerCase()))].filter((hash) => !charged.has(hash));
      const gas = txs.length > 0 ? await borosGasOf(root, txs).catch(() => null) : { gasUsd: 0, gasTxs: [] };
      const paid = new Set(gas?.gasTxs ?? []);
      return { ...cost, gasUsd: gas?.gasUsd ?? 0, gasTxs: [...paid], gasDue: txs.filter((hash) => !paid.has(hash)) };
    };

    const runnerDeps = (store: JobFile, pollOnly = false): RunnerDeps => {
      const address = configuredRoot();
      return {
        clients: () => deps.getClients(),
        jobs: store,
        cache: deps.cache,
        now,
        sleep: deps.rebalance?.sleep ?? sleep,
        onHalt,
        onDone: deps.rebalance?.onDone,
        pollOnly,
        ...(address ? { boros: { deps: borosCloseDeps, address, slippagePct: borosSlippagePct, collateralUsd: borosCollateralUsd, closeCostUsd: borosCloseCostUsd } } : {}),
        ...(deps.engine ? { twap: twapDeps(store) } : {}),
        planNext,
      };
    };

    // The transfer a Realize hands on to, planned again on fresh reads. A
    // failed read throws, and the runner tries again.
    const planNext = async (job: Job): Promise<PlanNext> => (job.then ? routeAfterRealize((await loadView(true, null)).plans.repay, job.then) : { kind: 'nothing' });

    const start = (store: JobFile, pollOnly = false): void => {
      if (inflight) return;
      inflight = runJob(runnerDeps(store, pollOnly))
        .then(() => {
          const job = store.read();
          if (job?.status === 'done') ackAlerts(job);
        })
        .catch((err: unknown) => console.error(`rebalance stopped: ${describeError(err)}`))
        .finally(() => {
          inflight = null;
        });
    };

    const twapPlanFor = (legs: OrderLeg[], totalQty: string, input: TwapInput, fresh: boolean, markUsd: number | null) =>
      twapPlanForDeps(deps, legs, totalQty, input, fresh, markUsd);

    const twapDeps = (store: JobFile): TwapRunDeps => ({ ...sliceEngineOf(deps), jobs: store });

    const bootJob = jobs?.read() ?? null;
    const bootStep = bootJob?.status === 'running' ? bootJob.steps[bootJob.stepIndex] : undefined;
    const resumesAtBoot =
      bootJob !== null &&
      bootStep !== undefined &&
      (bootStep.venueId !== null || bootStep.text !== null);
    if (jobs && deps.engine && bootJob && bootStep && bootJob.kind === 'realize' && sliceStepBehind(bootJob)?.cut?.gap) {
      void stopLiveChild(twapDeps(jobs), bootJob, true);
      bootStep.startedAt = now();
      jobs.write(bootJob);
      start(jobs, true);
    } else if (jobs && deps.engine && bootJob && isSlicedTwap(bootJob) && bootJob.status === 'running') {
      void stopLiveChild(twapDeps(jobs), bootJob, true);
      if (jobs.haltIfRunning()) {
        const halted = jobs.read() ?? bootJob;
        markOpenGap(deps.engine.store, halted);
        if (halted.notHedgedQty > 0) halted.haltReason = HALT_TEXT.restartGap;
        jobs.write(halted);
        onHalt(halted);
      }
    } else if (jobs && bootJob && bootStep && (bootStep.name === SLICE_STEP || (!resumesAtBoot && sliceStepBehind(bootJob) !== null))) {
      inflight = cancelRestingLead(runnerDeps(jobs), bootJob)
        .then(() => {
          if (!bootJob.paused) onHalt(bootJob);
        })
        .catch((err: unknown) => console.error(`rebalance boot: ${describeError(err)}`))
        .finally(() => {
          inflight = null;
        });
    } else if (jobs && bootStep && resumesAtBoot) {
      bootStep.startedAt = now();
      jobs.write(bootJob);
      start(jobs, true);
    } else if (bootJob && jobs?.haltIfRunning()) {
      onHalt(bootJob);
    } else if (jobs && deps.engine && bootJob?.status === 'halted' && deps.engine.store.getPair(`${bootJob.id}-g${bootJob.tagCount}`)) {
      // A fix the app died in: book the gap parts it sent before a Resume,
      // a fix or an Abandon reads the gap.
      const settle = creditGapChild(runnerDeps(jobs), bootJob).then(() => bootJob);
      fixing = settle;
      settle
        .catch((err: unknown) => console.error(`rebalance boot: ${describeError(err)}`))
        .finally(() => {
          if (fixing === settle) fixing = null;
        });
    }

    // All-time interest, kept on disk and topped up with the rows since the
    // last sync. The account is read first because the ledger is per account.
    const interest = deps.rebalance?.interest ?? new InterestFile(null);
    const interestPaid = (userId: string | null): Promise<{ value: InterestPaidLike; stale: boolean }> =>
      deps.cache
        .get('interest:paid', TTL.fills, () =>
          syncInterest(
            interest,
            userId,
            async (q) => (await deps.getClients().crossEx.listCrossexHistoryMarginInterests(q)).body ?? [],
            now(),
          ),
        )
        .catch((e: unknown) => {
          if (e instanceof CoreError && e.details === INTEREST_OVERFLOW) alert(null, e.message);
          return { value: {}, stale: true };
        });

    const perpBooks = (symbols: string[]): Promise<Record<string, NormalizedBook | null>> => perpBooksOf(deps, symbols);

    // A failed read keeps the last figure, or the coin's usual one, for the
    // same minute: an estimate never holds up the page or a start.
    const speedBp = async (base: string): Promise<number> => {
      const key = `price-speed:${base}`;
      const { value } = await deps.cache.get(key, TTL.priceSpeed, () => readSpeedBp(base, now()).catch(() => deps.cache.peek<number>(key) ?? usualSpeedBp(base)));
      return value;
    };
    const driftBps = async (symbols: string[]): Promise<Record<string, number>> =>
      Object.fromEntries(await Promise.all(symbols.map(async (symbol) => [symbol, driftBpOf(symbol, await speedBp(parseSymbol(symbol).base))] as const)));

    const crossEx = () => deps.getClients().crossEx;
    const readAccount = (fresh: boolean) =>
      deps.cache.get('account', TTL.live, async () => (await crossEx().getCrossexAccount()).body, { fresh });
    const readPositions = (fresh: boolean) =>
      deps.cache.get('positions', TTL.live, async () => (await crossEx().listCrossexPositions()).body, { fresh });
    const readRates = () => orEmpty(deps.cache.get('interest:rate', TTL.static, async () => (await crossEx().getCrossexInterestRate()).body));
    const readRules = (fresh = false) => readRulesOf(deps, fresh);
    const readFees = () => deps.cache.get('fees', TTL.static, async () => (await crossEx().getCrossexFee()).body);
    const perpRulesOf = (rows: Awaited<ReturnType<typeof readRules>>['value']): Record<string, PerpRule> =>
      Object.fromEntries(
        rows.flatMap((rule) =>
          rule.symbol ? [[rule.symbol, { lotSize: rule.lotSize, minSize: rule.minSize, minNotional: rule.minNotional, maxMarketSize: rule.maxMarketSize }]] : [],
        ),
      );

    const twapMemo: TwapSearch['memo'] = new Map();
    let twapMemoUser: string | null = null;
    const twapJobs = twapJobsOf(
      (run) => setImmediate(run),
      () => moneyLock(deps) !== null,
    );
    app.addHook('onClose', async () => twapJobs.clear());
    const twapSearchNow = (userId: string | null, panel: boolean): TwapSearch => {
      if (userId !== twapMemoUser) {
        twapMemo.clear();
        twapJobs.clear();
      }
      twapMemoUser = userId;
      return { memo: twapMemo, frozen: moneyLock(deps) !== null, user: userId ?? '', panel, jobs: twapJobs };
    };

    const loadView = async (fresh: boolean, custom: Goal | null, realizeUsd: number | null = null, realizeExchange?: string, twap?: TwapInput | null, close: CloseTime = {}) => {
      const account = await readAccount(fresh);
      const userId = account.value.userId ? String(account.value.userId) : null;
      const [positions, rates, paid, coins, rules, fees, tickers, depth] = await Promise.all([
        readPositions(fresh),
        readRates(),
        interestPaid(userId),
        deps.cache.get('transfer:coins', TTL.static, async () => (await crossEx().listCrossexTransferCoins()).body),
        readRules(),
        readFees(),
        deps.cache.get(
          'spot:usdc',
          TTL.live,
          async () => (await deps.getClients().spot.listTickers({ currencyPair: SPOT_PAIR })).body,
        ),
        deps.cache
          .get('spot:book', TTL.live, async () => (await deps.getClients().spot.listOrderBook(SPOT_PAIR, { limit: 100 })).body)
          .then(
            ({ value, stale }) => bookLevels(stale ? null : value),
            () => bookLevels(null),
          ),
      ]);
      const buckets = bucketsFrom(account.value, rates.value, paid.value);
      const perps: RealizePerp[] = positions.value ?? [];
      const winning = perps.filter(isInProfit).flatMap((perp) => (perp.symbol ? [perp.symbol] : []));
      const [books, driftBp] = await Promise.all([perpBooks(winning), driftBps(winning)]);
      const perpRules = perpRulesOf(rules.value);
      const gateFees = fees.value.find((f) => f.exchangeType === 'GATE');
      const special = gateFees?.specialFeeList?.find((s) => s.symbol === SPOT_SYMBOL);
      const ask = Number(tickers.value[0]?.lowestAsk);
      const bid = Number(tickers.value[0]?.highestBid);
      const inputs = {
        coins: coins.value,
        spotRule: rules.value.find((r) => r.symbol === SPOT_SYMBOL) ?? null,
        spotTakerRate: Number(special?.takerFeeRate ?? gateFees?.spotTakerFee ?? 0),
        ask: Number.isFinite(ask) ? ask : null,
        bid: Number.isFinite(bid) ? bid : null,
        asks: depth.asks,
        bids: depth.bids,
        notional: notionalByWallet(computeExposure(positions.value ?? []).flatMap((group) => group.legs)),
        perps,
        books,
        feeRows: fees.value,
        perpRules,
        driftBp,
        availableMargin: Number(account.value.availableMargin),
      };
      // Every goal is planned off the same read, so the presets a trader
      // compares are priced against one account picture.
      const plans = {
        even: planFor(buckets, account.value, inputs, EVEN_GOAL),
        repay: planFor(buckets, account.value, inputs, REPAY_GOAL),
        custom: custom ? planFor(buckets, account.value, inputs, custom) : null,
      };
      const closeInputs = { ...inputs, realizeExec: close.exec, realizeTakerAfterSec: close.takerAfterSec };
      const search = twapSearchNow(userId, close.exec !== undefined);
      const realize = realizeTabOf(buckets, account.value, twap?.slices === undefined ? closeInputs : { ...closeInputs, twapSlices: twap.slices, twapSliceSec: twapSliceSecOf(twap) }, realizeUsd, realizeExchange, search);
      // The plan prices the realize form's own best run, on the form's exchange,
      // so the form opens on what the plan shows.
      const fullPlan = fullPlanOf(buckets, account.value, realize ? { ...inputs, realizeExchange: realize.exchange } : inputs, search, realize?.clearDebtSlices);
      const imUsed = imUsedOf(account.value);
      const stale = [account, positions, rates, paid, coins, rules, fees, tickers].some((r) => r.stale);
      return { buckets, plans, realize, fullPlan, imUsed, stale, userId, perpRules, perps, books };
    };

    const borosLegsOf = async (request: DeleverRequest, fresh: boolean, address: string | null): Promise<(DeleverInput['boros'][number] & { name: string })[]> => {
      if (request.boros.length === 0) return [];
      if (!address) throw new CoreError(NO_BOROS_WALLET);
      const [markets, account] = await Promise.all([pricer.loadMarkets(fresh), pricer.loadAccount(address, fresh)]);
      const prices = resolveCollateralPricesUsd(markets);
      const nowSec = Math.floor(now() / 1000);
      const legs = request.boros.flatMap(({ marketId }) => {
        const size = account.positionByMarket.get(marketId) ?? 0;
        const market = markets.find((m) => m.marketId === marketId);
        // Refused before the plan, not at the Boros close: the job closes a
        // perp slice first, and a Boros leg the gate then blocks would leave
        // the book unhedged mid-run.
        if (account.isolatedOccupied.has(marketId)) {
          throw new CoreError(DELEVER_ISOLATED(market?.name ?? `market ${marketId}`), 'validation');
        }
        return size !== 0 && market ? [{ marketId, size, market }] : [];
      });
      return Promise.all(
        legs.map(async ({ marketId, size, market }) => {
          const collateralPriceUsd = prices.get(market.tokenId);
          if (!isPositive(collateralPriceUsd)) throw new CoreError(`No collateral price for Boros market ${marketId}.`);
          return {
            marketId,
            name: market.name,
            size,
            book: await fetchBorosOrderBook(borosFetch, marketId).catch(() => null),
            collateralPriceUsd,
            feeRate: takerFeeOverride ?? market.takerFeeRate,
            yearsToMaturity: borosTimeToMaturitySec(market, nowSec) / YEAR_SEC,
          };
        }),
      );
    };

    const borosOrderGasUsd = (): Promise<number | null> =>
      deps.cache
        .get('boros:gas-price', TTL.boros, async () => {
          const resp = await borosFetch(`${BOROS_API_BASE}/v1/gas-price/current`, { signal: AbortSignal.timeout(15_000) });
          if (!resp.ok) throw new CoreError(`Boros gas price read returned HTTP ${resp.status}`, 'network');
          return ((await resp.json()) as { estimatedOrderGasCostUsd?: unknown }).estimatedOrderGasCostUsd;
        })
        .then(
          ({ value }) => (isPositive(value) ? value : null),
          () => null,
        );

    const borosGasEstimateOf = async (plan: DeleverPlan, slices: number | undefined): Promise<{ closes: number; usd: number | null }> => {
      const closes = (slices ?? 1) * plan.boros.filter((row) => row.closeSize > 0).length;
      const perCloseUsd = closes > 0 ? await borosOrderGasUsd() : 0;
      return { closes, usd: perCloseUsd === null ? null : closes * perCloseUsd };
    };

    const loadDelever = async (request: DeleverRequest, fresh: boolean) => {
      // Read once: the job saves the wallet these rows were sized from.
      const borosRoot = request.boros.length > 0 ? configuredRoot() : null;
      const [account, positions, rules, fees, books, boros] = await Promise.all([
        readAccount(fresh),
        readPositions(fresh),
        readRules(),
        readFees(),
        perpBooks(request.perps.map((leg) => leg.symbol)),
        borosLegsOf(request, fresh, borosRoot),
      ]);
      const input: DeleverInput = {
        request,
        positions: livePerpsOf(positions.value ?? []),
        boros,
        books,
        feeRows: fees.value,
        rules: perpRulesOf(rules.value),
        account: account.value,
      };
      const names = new Map(boros.map((row) => [row.marketId, row.name]));
      return { input, names, plan: planDelever(input), userId: account.value.userId ? String(account.value.userId) : null, account: account.value, perps: positions.value ?? [], borosRoot };
    };

    const loadInTransit = async (job: Job): Promise<ReturnType<typeof inTransitOf>> => {
      const inTransit = inTransitOf(job);
      const step = job.steps[job.stepIndex];
      const spec = step ? STEPS[step.name as StepName] : undefined;
      const venueId = step?.venueId;
      if (job.status !== 'halted' || inTransit?.at !== 'MOVING' || spec?.kind !== 'transfer' || !venueId) return inTransit;
      const row = await deps.cache
        .get(`rebalance:transfer:${venueId}`, TTL.live, () =>
          transferRow(deps.getClients().crossEx, spec.coin, (r) => String(r.id) === venueId),
        )
        .then(
          ({ value }) => value,
          () => null,
        );
      if (!row || String(row.status) !== 'SUCCESS') return inTransit;
      return spec.dest === 'SPOT' ? { coin: inTransit.coin, qty: receivedOf(row, spec), at: 'SPOT' } : null;
    };

    // A start checks here first, and again on the built job's contracts right
    // before it writes, with no await between that check and the write.
    // A sleep halt can leave the runner saving a slice fee even after
    // Abandon. It still owns the job file until its last write finishes.
    const runnerLock = (): string | null => {
      // A Boros retry can still write an abandoned job.
      if (fixing) return FIX_RUNNING;
      const job = inflight && jobs?.read();
      return job ? `rebalance ${job.id} is running` : null;
    };
    const findLock = (kind: LiveRun['kind'], symbols: string[] = []): string | null => startLock(deps, { kind, symbols }) ?? runnerLock();

    const resumeLock = (): string | null => resumeLockOf(deps) ?? runnerLock();

    // A halted Clear debt (a Move or a Realize) resumes only with no TWAP
    // live, as it starts. A fix still runs: it only closes a gap.
    const resumeLockFor = (job: Job): string | null =>
      (job.kind === 'move' || job.kind === 'realize' ? twapClearDebtLock(deps) : null) ?? resumeLock();

    const currentUserId = async (): Promise<string | null> => {
      const { value } = await deps.cache.get(
        'account',
        TTL.live,
        async () => (await deps.getClients().crossEx.getCrossexAccount()).body,
      );
      return value.userId ? String(value.userId) : null;
    };

    const haltedOr409 = (store: JobFile, id: string, reply: FastifyReply): Job | null => {
      const job = store.read();
      if (!job || job.id !== id) throw new CoreError(`unknown rebalance ${id}`);
      if (job.status !== 'halted') {
        conflict(reply, `rebalance ${job.id} is ${job.status}`);
        return null;
      }
      return job;
    };

    app.get('/rebalance', async (req, reply) => {
      const query = (req.query ?? {}) as { from?: unknown; to?: unknown; amount?: unknown; realizeUsd?: unknown; realizeExchange?: unknown; twapDurationSec?: unknown; twapSlices?: unknown; realizeExec?: unknown; realizeTakerAfterSec?: unknown };
      const custom = customGoalOf(query);
      const realizeUsd = positiveQueryOf(query.realizeUsd, 'realizeUsd') ?? null;
      const realizeExchange = exchangeQueryOf(query.realizeExchange);
      const twapInput = realizeTwapQueryOf(query.twapDurationSec, query.twapSlices);
      const close = realizeCloseQueryOf(query.realizeExec, query.realizeTakerAfterSec);
      const { buckets, plans, realize, fullPlan, imUsed, stale, perps, books } = await loadView(false, custom, realizeUsd, realizeExchange, twapInput, close);
      const twapOf = (plan: RealizePlan | null) => (twapInput ? realizeTwapOf(plan, perps, books, twapInput, false).catch(() => null) : null);
      const realizeTwap = twapInput && realize ? { clearDebt: await twapOf(realize.clearDebt), all: await twapOf(realize.all), custom: await twapOf(realize.custom) } : null;
      const impactOf = (key: 'clearDebt' | 'all' | 'custom', exec: RealizeExec, view: NonNullable<typeof realize>): Promise<RealizeTwap | null> => {
        const span = view.twapDefault[key][exec];
        const input = { durationSec: span.durationSec, slices: Math.max(1, Math.floor(span.durationSec / span.intervalSec)) };
        return realizeTwapOf(view[key], perps, books, input, false).catch(() => null);
      };
      const exec = close.exec;
      const realizeImpact =
        !twapInput && realizeExchange !== undefined && exec !== undefined && realize
          ? await Promise.all([impactOf('clearDebt', exec, realize), impactOf('all', exec, realize), impactOf('custom', exec, realize)]).then(
              ([clearDebt, all, custom]) => ({ clearDebt, all, custom }),
            )
          : null;
      const job = jobs?.read() ?? null;
      const slicedView = job && isSlicedTwap(job) ? await runViewFor(deps, job) : {};
      return reply.ok(
        { buckets, plans, realize, realizeTwap, realizeImpact, fullPlan, imUsed, job: job ? { ...job, inTransit: await loadInTransit(job), ...slicedView } : null },
        { stale },
      );
    });

    const deleverTwapOf = async (plan: DeleverPlan, perps: RealizePerp[], input: TwapInput | null, fresh: boolean) => {
      const lead = plan.legs[plan.makerLeg];
      if (plan.refused || !lead || lead.closeQty <= 0) return { twap: null, priceImpact: null, twapDefault: null };
      const ordered = [lead, ...plan.legs.filter((leg) => leg !== lead)];
      const legs = ordered.map((leg): OrderLeg => ({ symbol: leg.symbol, side: leg.side === 'LONG' ? 'SELL' : 'BUY' }));
      const markUsd = livePerpsOf(perps).find((perp) => perp.symbol === lead.symbol)?.markPrice ?? null;
      const planned = await twapPlanFor(legs, qtyText(lead.closeQty), input ?? TWAP_DEFAULT_INPUT, fresh, markUsd);
      const { result } = planned;
      return {
        twap: input === null ? null : { plan: result.plan, refusal: result.ok ? null : result.refusal, price: planned.price },
        priceImpact: planned.priceImpact,
        twapDefault: planned.twapDefault,
      };
    };

    const realizeTwapOf = async (
      plan: RealizePlan | null,
      perps: RealizePerp[],
      books: Record<string, NormalizedBook | null>,
      input: TwapInput,
      fresh: boolean,
    ): Promise<RealizeTwap | null> => {
      const legs = (plan?.legs ?? []).filter((leg) => leg.qty > 0);
      if (!plan || plan.refused || legs.length === 0) return null;
      const live = livePerpsOf(perps);
      const markOf = (symbol: string): number | null => live.find((perp) => perp.symbol === symbol)?.markPrice ?? null;
      const orderLeg = (leg: RealizeLeg): OrderLeg => ({ symbol: leg.symbol, side: leg.side === 'LONG' ? 'SELL' : 'BUY' });
      const usd = legs.map((leg) => leg.qty * (markOf(leg.symbol) ?? 0));
      const lead = usd.indexOf(Math.max(...usd));
      const whole = await twapPlanFor([orderLeg(legs[lead])], qtyText(legs[lead].qty), input, fresh, markOf(legs[lead].symbol));
      const refusalOf = (result: TwapPlanResult): TwapRefusal | null => (result.ok ? null : result.refusal);
      const estimatesOf = (rows: RealizeTwap['legs']): RealizeTwap['estimates'] => {
        const qtys = Object.fromEntries(rows.flatMap((row) => (row.plan ? [[row.symbol, twapQtysOf(row.plan)]] : [])));
        return { maker: twapEstimateOf(plan, 'maker', books, qtys), market: twapEstimateOf(plan, 'market', books, qtys) };
      };
      if (legs.length === 1) {
        const { plan: one } = whole.result;
        const refusal = refusalOf(whole.result);
        const rows = [{ symbol: legs[0].symbol, slices: one?.slices ?? 0, plan: one }];
        return { plan: one, refusal, price: whole.price, legs: rows, estimates: one && !refusal ? estimatesOf(rows) : null };
      }
      const shape = whole.result.plan;
      const shapeRefusal = refusalOf(whole.result);
      if (!shape || (shapeRefusal && shapeRefusal.field !== 'sliceSize')) return { plan: null, refusal: shapeRefusal, price: whole.price, legs: [], estimates: null };
      if (legs.length > shape.slices) {
        const fix = { label: `Use ${legs.length} slices`, patch: { ...input, slices: legs.length } };
        return { plan: null, refusal: { field: 'sliceSize', text: `Use at least ${legs.length} slices, one for each perp.`, fix }, price: whole.price, legs: [], estimates: null };
      }
      const counts = splitSlices(shape.slices, usd).map((count) => Math.max(2, count));
      const split: SplitLeg[] = [];
      for (const [index, leg] of legs.entries()) {
        const reopen: OrderLeg = { symbol: leg.symbol, side: orderLeg(leg).side === 'BUY' ? 'SELL' : 'BUY' };
        const planned = await twapPlanFor([orderLeg(leg), reopen], qtyText(leg.qty), { intervalSec: shape.intervalSec, slices: counts[index] }, fresh, markOf(leg.symbol));
        split.push({ qty: qtyText(leg.qty), rules: planned.rules, mark: planned.price, bookQty: planned.bookQty });
      }
      const planned = splitPlans(shape.intervalSec, counts, split);
      const rows: RealizeTwap['legs'] = legs.map((leg, index) => ({ symbol: leg.symbol, slices: planned[index].plan?.slices ?? counts[index], plan: planned[index].plan }));
      const failed = planned.find((row) => row.refusal)?.refusal ?? null;
      const leadLeg: SplitLeg = { qty: qtyText(legs[lead].qty), rules: whole.rules, mark: whole.price, bookQty: whole.bookQty };
      const offFix = failed?.fix && Object.keys(failed.fix.patch).length === 0 ? failed.fix : null;
      const refusal: TwapRefusal | null = failed ? { ...failed, fix: splitFixOf(input, leadLeg, split, usd) ?? offFix } : null;
      const slices = rows.reduce((total, row) => total + row.slices, 0);
      const joined: TwapPlan = { ...shape, slices, durationSec: slices === shape.slices ? shape.durationSec : slices * shape.intervalSec };
      return { plan: refusal ? null : joined, refusal, price: whole.price, legs: rows, estimates: refusal ? null : estimatesOf(rows) };
    };

    app.post('/rebalance/delever/plan', async (req, reply) => {
      const request = deleverRequestOf(req.body);
      if (!request) throw new CoreError(DELEVER_NEEDS);
      const busy = symbolClash(deps, request.perps.map((leg) => leg.symbol));
      if (busy?.run.store === 'twap') return conflict(reply, clashText(busy));
      const twapInput = twapInputOf((req.body as { twap?: unknown } | undefined)?.twap);
      const { input, names, plan: whole, perps } = await loadDelever(request, false);
      const twapped = await deleverTwapOf(whole, perps, twapInput, false);
      const plan = twapped.twap?.plan ? planDelever(input, twapQtysOf(twapped.twap.plan)) : whole;
      const gas = await borosGasEstimateOf(plan, twapped.twap?.plan?.slices);
      const boros = plan.boros.map((row) => ({ ...row, name: names.get(row.marketId) ?? null }));
      return reply.ok({ ...plan, boros, ...twapped, borosCloses: gas.closes, borosGasUsd: gas.usd });
    });

    interface StartBody {
      kind?: unknown;
      goal?: unknown;
      route?: unknown;
      costUsd?: unknown;
      from?: unknown;
      to?: unknown;
      amount?: unknown;
      realizeQty?: unknown;
      exec?: unknown;
      realizeUsd?: unknown;
      realizeTarget?: unknown;
      realizeExchange?: unknown;
      realizeShown?: unknown;
      delever?: unknown;
      clientId?: unknown;
      deal?: unknown;
      durationSec?: unknown;
      slices?: unknown;
      intervalSec?: unknown;
      sliceQty?: unknown;
      maker?: unknown;
      twap?: unknown;
      thenCostUsd?: unknown;
    }

    const refuse400 = (reply: FastifyReply, message: string): FastifyReply =>
      refuse(reply, { code: 400, category: 'validation', message, retryable: false });

    const makerOf = (asked: unknown): MakerOpts => {
      const maker = (asked ?? {}) as { takerAfterSec?: unknown; repegBehindBp?: unknown };
      const sec = maker.takerAfterSec === undefined ? MAKER_REST_MS / 1000 : maker.takerAfterSec === null ? null : Number(maker.takerAfterSec);
      if (sec !== null && (!Number.isFinite(sec) || sec < TIMEOUT_MIN_S || sec > TIMEOUT_MAX_S)) throw new CoreError(TIMEOUT_RANGE_TEXT);
      return { takerAfterSec: sec, repegBehindBp: repegOf({ repegBehindBp: maker.repegBehindBp as DealBody['repegBehindBp'] }) };
    };

    const startRealize = async (body: StartBody, exec: RealizeExec, reply: FastifyReply): Promise<FastifyReply> => {
      const target = body.realizeTarget;
      if (!isRealizeTarget(target)) throw new CoreError(REALIZE_TARGET_NEEDED);
      if (target === 'custom' && body.realizeUsd === undefined) throw new CoreError(CUSTOM_NEEDS_USD);
      const realizeUsd = target !== 'custom' ? null : isPositive(body.realizeUsd) ? body.realizeUsd : undefined;
      if (realizeUsd === undefined) return conflict(reply, RELOAD_TEXT);
      // Clear debt hands on to a transfer: its route, and the cost the form
      // showed for it, which the run checks the fresh route against.
      if (body.route !== undefined && body.route !== null && !isRouteName(body.route)) throw new CoreError(`unknown route ${String(body.route)}`);
      if (isRouteName(body.route) && !isShownCost(body.thenCostUsd)) return conflict(reply, RELOAD_TEXT, PLAN_CHANGED_LABEL);
      const realizeExchange = exchangeQueryOf(body.realizeExchange);
      const askedTwap = body.twap as { takerAfterSec?: number | null; repegBehindBp?: 2 | 5 | 10 | null } | null | undefined;
      const twapInput = twapInputOf(askedTwap);
      const maker = exec === 'maker' && twapInput === null ? makerOf(body.maker) : null;
      const store = requireJobs();
      const locked = findLock('realize');
      if (locked) return conflict(reply, locked);
      const view = await catchRateLimit(loadView(true, null, realizeUsd, realizeExchange, twapInput, { exec, takerAfterSec: twapInput ? askedTwap?.takerAfterSec : maker?.takerAfterSec }));
      if (!view) return conflict(reply, STALE_TEXT);
      const tab = view.realize;
      if (tab && realizeExchange !== undefined && tab.exchange !== realizeExchange) return conflict(reply, EXCHANGE_HAS_NO_UPNL, PLAN_CHANGED_LABEL);
      const key = REALIZE_TARGETS[target];
      const plan = tab ? tab[key] : null;
      if (!tab || !plan) return conflict(reply, NOTHING_TO_REALIZE);
      if (plan.refused) return conflict(reply, PLAN_CHANGED_TEXT, PLAN_CHANGED_LABEL);
      if (plan.legs.length === 0) return conflict(reply, NOTHING_TO_REALIZE);
      if (coinsChanged(plan.legs, body.realizeShown) || marginGrew(plan.legs, body.realizeShown, view.perpRules)) return conflict(reply, PLAN_CHANGED_TEXT, PLAN_CHANGED_LABEL);
      const twap = twapInput ? await realizeTwapOf(plan, view.perps, view.books, twapInput, true) : null;
      if (twap?.refusal) return refuse400(reply, twap.refusal.text);
      if (twapInput && !twap?.plan) return conflict(reply, PLAN_CHANGED_TEXT, PLAN_CHANGED_LABEL);
      const takerAfterSec = twap?.plan ? takerAfterOf({ timeoutSec: askedTwap?.takerAfterSec }, twap.plan) : null;
      const repegBehindBp = repegOf({ repegBehindBp: askedTwap?.repegBehindBp });
      const priced = twap?.estimates ? twap.estimates[exec] : realizeTabEstimateOf(tab, key, plan, exec);
      const estimate = { ...priced, totalUsd: priced.totalUsd + driftUsdOf(plan, exec) };
      if (costRoseTooMuch(estimate.totalUsd, body.costUsd as number)) return conflict(reply, PLAN_CHANGED_TEXT, PLAN_CHANGED_LABEL);
      const transfer = isRouteName(body.route) ? tab.transfers[key]?.routes[body.route] : undefined;
      if (isRouteName(body.route) && (!transfer || costRoseTooMuch(transfer.costUsd, body.thenCostUsd as number))) return conflict(reply, PLAN_CHANGED_TEXT, PLAN_CHANGED_LABEL);
      const live = livePerpsOf(view.perps);
      const notionalUsd = plan.legs.reduce((total, leg) => total + leg.qty * (live.find((perp) => perp.symbol === leg.symbol)?.markPrice ?? 0), 0);
      const livePerps = jobPerpsOf(view.perps);
      // Realize first (Clear debt): once done, the job moves the cash by the
      // route picked, if that route still costs about what the form showed.
      const then: JobThen | null =
        isRouteName(body.route) && transfer
          ? { goal: 'repay', route: body.route, shownCostUsd: body.thenCostUsd as number, shownMoveUsd: transfer.moveUsd, state: 'pending' }
          : null;
      const capsUsd = capsUsdOf(view.perps, view.perpRules);
      const job = newJob(
        {
          route: isRouteName(body.route) ? body.route : 'mix',
          steps: [],
          amount: nearestCents(plan.legs.reduce((total, leg) => total + leg.realizedUsd, 0)),
          costUsd: estimate.totalUsd,
          target: [],
          userId: view.userId,
          realize: plan,
          realizeCostUsd: estimate.totalUsd,
          before: { buckets: view.buckets, perps: livePerps },
          openGaps: gapsLeftBy(store.read(), livePerps),
          kind: 'realize',
          exec,
          sliceUsd: 0,
          sliceCount: twap?.plan ? twap.plan.slices : (tab.slices[key]?.count ?? Math.max(1, Math.ceil(notionalUsd / oneOrderUsdOf(capsUsd[plan.legs[0].symbol] ?? Infinity)))),
          capsUsd,
          estimate,
          twap: twap?.plan
            ? {
                durationSec: twap.plan.durationSec,
                intervalSec: twap.plan.intervalSec,
                slices: twap.plan.slices,
                takerAfterSec,
                repegBehindBp,
                legs: twap.legs.map(({ symbol, slices }) => ({ symbol, slices })),
              }
            : null,
          maker,
          then,
        },
        now(),
      );
      const lockedNow = findLock('realize', rebalanceSymbolsOf(job));
      if (lockedNow) return conflict(reply, lockedNow);
      store.write(job);
      start(store);
      return reply.code(202).ok({ id: job.id });
    };

    const startDelever = async (body: StartBody, exec: RealizeExec, reply: FastifyReply): Promise<FastifyReply> => {
      const asked = deleverRequestOf(body.delever);
      if (!asked) throw new CoreError(DELEVER_NEEDS);
      const request: DeleverRequest = { ...asked, exec };
      // The job closes a perp slice before its first Boros close, so a Boros
      // leg with no order client would halt the book unhedged.
      if (request.boros.length > 0 && !deps.getBorosOrders?.()) {
        throw new CoreError('Boros order placement is not configured on this install.', 'not-configured');
      }
      const store = requireJobs();
      const locked = findLock('delever', asked.perps.map((leg) => leg.symbol));
      if (locked) return conflict(reply, locked);
      const loaded = await catchRateLimit(loadDelever(request, true));
      if (!loaded) return conflict(reply, STALE_TEXT);
      const { userId, account } = loaded;
      if (loaded.plan.refused) return conflict(reply, belowMinText(loaded.plan.refused));
      if (loaded.plan.legs.every((leg) => leg.closeQty <= 0)) return conflict(reply, NOTHING_TO_CLOSE);
      const askedTwap = (body.delever as { twap?: { takerAfterSec?: number | null; repegBehindBp?: 2 | 5 | 10 | null } | null } | undefined)?.twap;
      const twapInput = twapInputOf(askedTwap);
      const twap = twapInput ? (await deleverTwapOf(loaded.plan, loaded.perps, twapInput, true)).twap : null;
      if (twap?.refusal) return refuse400(reply, twap.refusal.text);
      const plan = twap?.plan ? planDelever(loaded.input, twapQtysOf(twap.plan)) : loaded.plan;
      const takerAfterSec = twap?.plan ? takerAfterOf({ timeoutSec: askedTwap?.takerAfterSec }, twap.plan) : null;
      const repegBehindBp = repegOf({ repegBehindBp: askedTwap?.repegBehindBp });
      const maker = exec === 'maker' && !twap?.plan ? makerOf(body.maker) : null;
      const cost = plan.estimates[exec];
      if (costRoseTooMuch(cost.totalUsd, body.costUsd as number)) return conflict(reply, PLAN_CHANGED_TEXT, PLAN_CHANGED_LABEL);
      const [rates, paid, gas] = await Promise.all([readRates(), interestPaid(userId), borosGasEstimateOf(plan, twap?.plan?.slices)]);
      const gasUsd = gas.usd ?? 0;
      const sliceUsd = plan.defaultSliceUsd;
      if (!twap?.plan && plan.sliceOptions[0]?.pastBook) return conflict(reply, PLAN_CHANGED_TEXT, PLAN_CHANGED_LABEL);
      const lead = plan.legs[plan.makerLeg];
      const leadUsd = lead ? (lead.closeQty * plan.notHedgedMaxUsd) / Math.max(plan.notHedgedMaxQty, Number.EPSILON) : 0;
      const livePerps = jobPerpsOf(loaded.perps);
      const job = newJob(
        {
          route: 'mix',
          steps: [],
          amount: 0,
          costUsd: cost.totalUsd + gasUsd,
          target: [],
          userId,
          before: { buckets: bucketsFrom(account, rates.value, paid.value), perps: livePerps },
          openGaps: gapsLeftBy(store.read(), livePerps),
          kind: 'delever',
          exec,
          sliceUsd,
          sliceCount: sliceCountOf(plan.sliceOptions, sliceUsd, leadUsd),
          capsUsd: capsUsdOf(loaded.perps, loaded.input.rules),
          estimate: { feeUsd: cost.feePerpsUsd + cost.feeBorosUsd + gasUsd, impactUsd: cost.impactUsd, totalUsd: cost.totalUsd + gasUsd },
          delever: plan,
          imUsedStart: plan.imUsed.map((row) => ({ account: row.account, pct: row.before })),
          twap: twap?.plan
            ? { durationSec: twap.plan.durationSec, intervalSec: twap.plan.intervalSec, slices: twap.plan.slices, takerAfterSec, repegBehindBp }
            : null,
          maker,
        },
        now(),
      );
      job.imUsedEnd = plan.imUsed.map((row) => ({ account: row.account, pct: row.after }));
      const lockedNow = findLock('delever', rebalanceSymbolsOf(job));
      if (lockedNow) return conflict(reply, lockedNow);
      if (job.delever && job.delever.boros.length > 0) {
        if (configuredRoot() !== loaded.borosRoot) return conflict(reply, BOROS_LOGIN_CHANGED);
        job.delever.borosRoot = loaded.borosRoot;
      }
      store.write(job);
      start(store);
      return reply.code(202).ok({ id: job.id });
    };

    app.post('/rebalance', async (req, reply) => {
      const envPath = deps.credentials?.envPath;
      if (envPath && !isDisclaimerAccepted(envPath)) return reply.code(403).send(DISCLAIMER_NOT_ACCEPTED);
      const body = (req.body ?? {}) as StartBody;
      const kind: JobKind = body.kind === undefined ? 'move' : isJobKind(body.kind) ? body.kind : (() => {
        throw new CoreError(`unknown kind ${String(body.kind)}`);
      })();
      // Open tabs from before /api/twap still start a TWAP here, for one release.
      if (kind === 'twap') return startTwapFor(deps)(body, reply);
      if (kind !== 'move') {
        const exec: RealizeExec = body.exec === undefined ? 'maker' : isExec(body.exec) ? body.exec : (() => {
          throw new CoreError(`unknown order mode ${String(body.exec)}`);
        })();
        if (!isShownCost(body.costUsd)) return conflict(reply, RELOAD_TEXT);
        return kind === 'realize' ? startRealize(body, exec, reply) : startDelever(body, exec, reply);
      }
      const { route, costUsd } = body;
      const goal: GoalKind = body.goal === undefined ? 'even' : isGoalKind(body.goal) ? body.goal : (() => {
        throw new CoreError(`unknown goal ${String(body.goal)}`);
      })();
      if (!isRouteName(route)) throw new CoreError(`unknown route ${String(route)}`);
      if (!isShownCost(costUsd)) return conflict(reply, RELOAD_TEXT);
      const shownLegs = shownLegsOf(body.realizeQty);
      if (shownLegs === null) return conflict(reply, RELOAD_TEXT);
      const custom = goal === 'custom' ? customGoalOf(body) : null;
      if (goal === 'custom' && custom === null) throw new CoreError(CUSTOM_NEEDS);
      const store = requireJobs();
      const locked = findLock('move');
      if (locked) return conflict(reply, locked);
      const view = await catchRateLimit(loadView(true, custom));
      if (!view) return conflict(reply, STALE_TEXT);
      const { plans, userId, perpRules, buckets, perps } = view;
      const plan = plans[goal];
      if (!plan) throw new CoreError(CUSTOM_NEEDS);
      if (plan.balanced) return conflict(reply, nothingText(plan));
      const picked = plan.routes[route];
      if (!picked) return conflict(reply, PLAN_CHANGED_TEXT, PLAN_CHANGED_LABEL);
      if (!picked.available) return conflict(reply, picked.reason ?? PLAN_CHANGED_TEXT);
      if (picked.steps.length === 0) return conflict(reply, nothingText(plan));
      if (!isShownRealize([], shownLegs, perpRules)) return conflict(reply, PLAN_CHANGED_TEXT, PLAN_CHANGED_LABEL);
      if (costRoseTooMuch(picked.costUsd, costUsd)) return conflict(reply, PLAN_CHANGED_TEXT, PLAN_CHANGED_LABEL);
      const moved = picked.steps.reduce((total, step) => total + step.move, 0);
      const livePerps = jobPerpsOf(perps);
      const job = newJob(
        {
          goal,
          route,
          steps: picked.steps,
          amount: floorCents(moved),
          costUsd: picked.costUsd,
          target: picked.after,
          userId,
          before: { buckets, perps: livePerps },
          routeImpactUsd: picked.priceImpactUsd,
          priceGainUsd: picked.priceGainUsd,
          openGaps: gapsLeftBy(store.read(), livePerps),
          idleSaleUsd: picked.idleSale?.usdc ?? 0,
        },
        now(),
      );
      const lockedNow = findLock('move');
      if (lockedNow) return conflict(reply, lockedNow);
      store.write(job);
      start(store);
      return reply.code(202).ok({ id: job.id });
    });

    const jobOr404 = (store: JobFile, id: string): Job => {
      const job = store.read();
      if (!job || job.id !== id) throw new CoreError(`unknown rebalance ${id}`);
      return job;
    };

    app.post('/rebalance/:id/pause', async (req, reply) => {
      const store = requireJobs();
      const job = jobOr404(store, (req.params as { id: string }).id);
      if (job.status !== 'running') return conflict(reply, `rebalance ${job.id} is ${job.status}`);
      if (job.slice === null) return conflict(reply, NOT_SLICED);
      if (!job.pauseRequested) store.write(requestPause(job));
      return reply.ok(job);
    });

    app.post('/rebalance/:id/fix', async (req, reply) => {
      const { action } = (req.body ?? {}) as { action?: unknown };
      if (!isFixAction(action)) throw new CoreError(`unknown fix ${String(action)}`);
      const store = requireJobs();
      if (fixing) return reply.ok(await fixing);
      const job = jobOr404(store, (req.params as { id: string }).id);
      const follow = action === 'market' || action === 'limit';
      const status = job.status;
      const fixable = status === 'halted' || (action === 'boros-retry' && status === 'abandoned' && job.delever !== null);
      if (!fixable) return conflict(reply, `rebalance ${job.id} is ${job.status}`);
      const hedgeRefused = job.status === 'halted' && (job.haltKind === 'hedge-margin' || job.notHedgedQty > 0);
      const open = action === 'unwind'
        ? hedgeRefused
        : follow
        ? hedgeRefused || (job.follow?.qty ?? 0) > 0
        : action === 'boros-retry'
          ? job.delever !== null && Math.max(job.borosLeftYu, job.borosGapYu) > 0
          : job.borosLeftYu > 0;
      if (!open) return conflict(reply, NOTHING_TO_FIX);
      if (action === 'boros-retry' && job.status === 'halted' && job.steps[job.stepIndex]?.addBack) return conflict(reply, ADD_BACK_FIRST);
      const working = resumeLock();
      if (working) return conflict(reply, working);
      if (job.userId !== null && (await currentUserId()) !== job.userId) {
        return conflict(reply, 'This rebalance was started on another Gate account. Abandon it.');
      }
      if (action === 'boros-retry' && !sameBorosWallet(job, configuredRoot())) return conflict(reply, BOROS_OTHER_WALLET_TEXT);
      if (store.read() !== job || job.status !== status) return conflict(reply, 'This rebalance changed during the account check.');
      if (fixing) return reply.ok(await fixing);
      const lockedNow = resumeLock();
      if (lockedNow) return conflict(reply, lockedNow);
      const run = applyFix(runnerDeps(store), job, action);
      fixing = run;
      try {
        const fixed = await run;
        if (fixed.status === 'running') start(store);
        return reply.ok(fixed);
      } finally {
        fixing = null;
      }
    });

    app.post('/rebalance/:id/resume', async (req, reply) => {
      const store = requireJobs();
      const job = haltedOr409(store, (req.params as { id: string }).id, reply);
      if (!job) return reply;
      if (fixing) return conflict(reply, FIX_RUNNING);
      if (job.steps[job.stepIndex]?.addBack) return conflict(reply, ADD_BACK_FIRST);
      // The same rule as the start: the remaining steps move cash a working
      // deal or a TWAP may be counting on.
      const working = resumeLockFor(job);
      if (working) return conflict(reply, working);
      // The steps hold venue ids and amounts of the account they ran on. On
      // another account they would poll ids it does not know, or send from it.
      if (job.userId !== null && (await currentUserId()) !== job.userId) {
        return conflict(reply, 'This rebalance was started on another Gate account. Abandon it.');
      }
      if (!sameBorosWallet(job, configuredRoot())) return conflict(reply, BOROS_OTHER_WALLET_TEXT);
      const current = store.read();
      if (current?.id !== job.id || current.status !== 'halted') {
        return conflict(reply, 'This rebalance is no longer halted');
      }
      const lockedNow = resumeLockFor(current);
      if (lockedNow) return conflict(reply, lockedNow);
      current.status = 'running';
      current.haltReason = null;
      current.steps[current.stepIndex].startedAt = now();
      current.retryConverts = 0;
      current.fallbackConverts = 0;
      current.topUps = 0;
      current.topUpPending = false;
      store.write(current);
      start(store);
      return reply.ok(current);
    });

    app.post('/rebalance/:id/abandon', async (req, reply) => {
      const store = requireJobs();
      const id = (req.params as { id: string }).id;
      const job = haltedOr409(store, id, reply);
      if (!job) return reply;
      if (fixing) return conflict(reply, FIX_RUNNING);
      const settle = endHaltedChildren(runnerDeps(store), job).then(() => creditGapChild(runnerDeps(store), job)).then(() => settleAddBack(runnerDeps(store), job)).then(async (unread) => {
        await costLeftChild(runnerDeps(store), job);
        job.status = 'abandoned';
        job.haltReason = addBackAbandonText(job, unread) ?? job.haltReason;
        const gaps = addBackGapsOf(job, unread);
        if (gaps.length > 0) job.openGaps = [...(job.openGaps ?? []), ...gaps];
        store.write(job);
        return job;
      });
      fixing = settle;
      try {
        return reply.ok(await settle);
      } catch (err) {
        if (err instanceof Error && err.message === FIX_UNCONFIRMED) return conflict(reply, FIX_UNCONFIRMED);
        throw err;
      } finally {
        fixing = null;
      }
    });
  };
}
