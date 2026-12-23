import type { CrossexTrade } from 'gate-api';
import { CoreError } from '../core/errors';
import { type NormalizedBook, touchOf } from '../core/estimate/books';
import { bookMaxOf, legsTwapDefaultOf, makerLegOf, priceImpactOf, qtyText, type TwapLegBook, twapRuleOf, type TwapRuleRow } from '../core/preview';
import { planSlices, takerAfterCapSec, type TwapInput, type TwapLegRule, type TwapPlan, type TwapPlanResult } from '../core/twap';
import { type DealRequest, REPEG_CHOICES_BP, REPEG_DEFAULT_BP, takerAfterCapText, TIMEOUT_MIN_S } from '../engine/create';
import type { Store } from '../engine/db';
import { fx, FX_ZERO, type Fx } from '../engine/fx';
import type { AppDeps } from './app';
import { TTL } from './cache';
import { accountFeeRowsOf, cachedTradesOf, feeReadWithin, feeRowsWithin } from './dealFees';
import { deepBookOf } from './deepBook';
import { INTEREST_PAGE_SIZE } from './interestLedger';
import { createDeal } from './routes/deals';
import { isFixChild, type Job } from './rebalanceJob';
import type { TwapJob } from './twap/twapJob';
import type { SliceEngine } from './slices/child';
import { loadTwapChildren, type TwapJobView, twapViewOf } from './slices/view';

/** The deals a run sends as its children: their price, their fees and the
 * TWAP plan they follow. Shared by the rebalance and TWAP routes. */

export interface OrderLeg {
  symbol: string;
  side: 'BUY' | 'SELL';
  opens?: boolean;
}

export type TradeRow = Pick<CrossexTrade, 'orderId' | 'qty' | 'fee' | 'feeCoin'>;
export type TradePage = (query: { page: number; limit: number; from: number }) => Promise<TradeRow[]>;

const FEE_READ_PAGES = 10;
const FEE_READ_SLACK_MS = 60_000;
const USD_FEE_COINS: readonly string[] = ['', 'USDT', 'USDC'];

export const fxOrZero = (raw: unknown): Fx => {
  try {
    return fx(String(raw ?? '0'));
  } catch {
    return FX_ZERO;
  }
};

/** The venue fee each deal paid, in dollars, for the deals whose every fill
 * is in the trade history yet; the rest are left out to be estimated. */
export async function readChildFees(store: Pick<Store, 'listOrders'>, listTrades: TradePage, dealIds: string[]): Promise<Record<string, number>> {
  const deals = dealIds.map((id) => ({
    id,
    orders: store.listOrders(id).filter((order) => fxOrZero(order.cumQty) > FX_ZERO),
  }));
  const orders = deals.flatMap((deal) => deal.orders);
  if (orders.length === 0) return {};
  const from = Math.min(...orders.map((order) => order.createdAt)) - FEE_READ_SLACK_MS;
  const read = new Map<string, { qty: Fx; fee: number; usd: boolean }>();
  for (let page = 1; page <= FEE_READ_PAGES; page += 1) {
    const rows = await listTrades({ page, limit: INTEREST_PAGE_SIZE, from });
    for (const row of rows) {
      const id = String(row.orderId ?? '');
      if (id === '') continue;
      const seen = read.get(id) ?? { qty: FX_ZERO, fee: 0, usd: true };
      const fee = Number(row.fee);
      read.set(id, {
        qty: seen.qty + fxOrZero(row.qty),
        fee: seen.fee + (Number.isFinite(fee) ? Math.abs(fee) : 0),
        usd: seen.usd && Number.isFinite(fee) && USD_FEE_COINS.includes(String(row.feeCoin ?? '').toUpperCase()),
      });
    }
    if (rows.length < INTEREST_PAGE_SIZE) break;
  }
  const fees: Record<string, number> = {};
  for (const deal of deals) {
    const rows = deal.orders.map((order) => ({ order, got: order.venueOrderId === null ? undefined : read.get(order.venueOrderId) }));
    const whole = rows.length > 0 && rows.every(({ order, got }) => got !== undefined && got.usd && got.qty >= fxOrZero(order.cumQty));
    if (whole) fees[deal.id] = rows.reduce((sum, { got }) => sum + (got?.fee ?? 0), 0);
  }
  return fees;
}

export const legBookOf = (leg: OrderLeg, book: NormalizedBook | null): TwapLegBook => ({ ...leg, book, mid: touchOf(book)?.mid ?? null });

export async function autoMakerLeg(deps: AppDeps, a: OrderLeg, b: OrderLeg, qty: string): Promise<'a' | 'b'> {
  const feeRows = await accountFeeRowsOf(deps);
  const sizedOf = async (leg: OrderLeg) => ({ ...legBookOf(leg, await deepBookOf(deps, leg.symbol)), qty: Number(qty) });
  const [legA, legB] = await Promise.all([sizedOf(a), sizedOf(b)]);
  return makerLegOf(feeRows, legA, legB).auto;
}

export { qtyText };

function planOr400(totalQty: string, input: TwapInput, rules: TwapLegRule[], price: number, bookMaxQty: string | null): TwapPlanResult {
  try {
    return planSlices(totalQty, input, rules, price, bookMaxQty);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('twap:')) throw new CoreError(err.message, 'validation');
    throw err;
  }
}

export const readRules = (deps: AppDeps, fresh = false) =>
  deps.cache.get('rules:all', TTL.static, async () => (await deps.getClients().crossEx.listCrossexRuleSymbols()).body, { fresh });

export const perpBooks = async (deps: AppDeps, symbols: string[]): Promise<Record<string, NormalizedBook | null>> =>
  Object.fromEntries(await Promise.all(symbols.map(async (symbol) => [symbol, await deepBookOf(deps, symbol)] as const)));

export async function rulesForLegs(deps: AppDeps, legs: OrderLeg[], fresh: boolean): Promise<TwapLegRule[]> {
  const rules = await readRules(deps, fresh);
  return legs.map((leg) => {
    const row = rules.value.find((rule) => rule.symbol === leg.symbol);
    if (!row) throw new CoreError(`No venue rule for ${leg.symbol}, so the TWAP is not planned.`);
    return twapRuleOf(row as TwapRuleRow, leg.symbol);
  });
}

/** The TWAP plan for `legs`, on the venue rules and the books now. */
export async function twapPlanFor(deps: AppDeps, legs: OrderLeg[], totalQty: string, input: TwapInput, fresh: boolean, markUsd: number | null) {
  const [twapRules, books] = await Promise.all([rulesForLegs(deps, legs, fresh), perpBooks(deps, legs.map((leg) => leg.symbol))]);
  const lead = legs[0];
  const refPrice = touchOf(books[lead.symbol])?.mid ?? markUsd ?? Number(await deps.engine!.venue.refPrice(lead.symbol).catch(() => null));
  if (!(refPrice > 0)) throw new CoreError(`No price for ${lead.symbol}, so the TWAP is not planned. Try again.`);
  const legBooks = legs.map((leg) => legBookOf(leg, books[leg.symbol]));
  const bookMax = bookMaxOf(legBooks);
  const bookQty = bookMax === null ? null : qtyText(bookMax);
  const result = planOr400(totalQty, input, twapRules, refPrice, bookQty);
  const priceImpact = result.plan ? priceImpactOf(legBooks, Number(totalQty), result.plan) : null;
  return { result, price: refPrice, rules: twapRules, bookQty, priceImpact, twapDefault: legsTwapDefaultOf(legBooks, Number(totalQty)) };
}

const makerSymbolOf = (req: DealRequest): OrderLeg => (req.makerLeg === 'b' && req.b ? req.b : req.a);

/** Sends one child deal, priced at the maker leg's best when it has no price.
 * A fix that only closes goes out with no book. */
export function createChildFor(deps: AppDeps): (req: DealRequest) => Promise<void> {
  return async (req) => {
    let price = req.price;
    if (price === undefined && !(req.execution === 'taker' && req.a.reduceOnly === true && isFixChild(req.id))) {
      const maker = makerSymbolOf(req);
      const rules = await readRules(deps);
      const tick = (rules.value.find((rule) => rule.symbol === maker.symbol) as { tickSize?: string } | undefined)?.tickSize;
      if (!tick) throw new CoreError(`No venue rule for ${maker.symbol}, so the slice was not sent.`);
      price = (await deps.engine!.venue.best(maker.symbol, maker.side, tick)) ?? undefined;
      if (price === undefined) throw new CoreError(`No best price for ${maker.symbol}, so the slice was not sent.`, 'network');
    }
    const outcome = await createDeal(deps, { ...req, price });
    if ('refusal' in outcome) throw new CoreError(outcome.refusal.message, outcome.refusal.category);
  };
}

/** The order engine a run slices through, with its fee reads. */
export function sliceEngineOf(deps: AppDeps, createChild: (req: DealRequest) => Promise<void> = createChildFor(deps)): SliceEngine {
  const cachedTrades = cachedTradesOf(deps);
  return {
    store: deps.engine!.store,
    engineWake: () => deps.engine!.wake?.(),
    createChild,
    now: () => deps.engine!.clock.now(),
    readFees: (dealIds) => readChildFees(deps.engine!.store, cachedTrades, dealIds),
    feeRows: () => feeRowsWithin(deps),
  };
}

/** The run view of a TWAP or a sliced Realize or Delever: its children with
 * their fees, and the best price beside a live maker. `estimateFees` skips
 * the venue's trade history and estimates every fee, for a list of ended
 * runs that would otherwise read the history once per run each poll. */
export async function runViewFor(deps: AppDeps, job: Job | TwapJob, opts: { estimateFees?: boolean } = {}): Promise<TwapJobView> {
  const cachedTrades = cachedTradesOf(deps);
  const children = await loadTwapChildren(
    {
      store: deps.engine!.store,
      readFees: (dealIds) =>
        opts.estimateFees
          ? Promise.resolve({})
          : feeReadWithin(deps, { kind: 'read', work: () => readChildFees(deps.engine!.store, cachedTrades, dealIds), fallback: {} as Record<string, number> }),
    },
    job,
  );
  const withBest = await Promise.all(
    children.map(async (child) =>
      child.pair.mode === 'OPENING'
        ? { ...child, bestPrice: await deps.engine!.venue.best(child.pair.a.contract, child.pair.a.side, child.pair.a.tick).catch(() => null) }
        : child,
    ),
  );
  return twapViewOf(job, withBest, await feeRowsWithin(deps));
}

const REPEG_OR_OFF: readonly unknown[] = [...REPEG_CHOICES_BP, null];

/** The taker-after a TWAP slice rests for: null is never, a number must fit
 * under the interval's cap. */
export function takerAfterOf(deal: { timeoutSec?: number | null }, plan: TwapPlan): number | null {
  if (deal.timeoutSec === null) return null;
  if (deal.timeoutSec === undefined) return plan.takerAfterSec;
  const sec = Number(deal.timeoutSec);
  const cap = takerAfterCapSec(plan.intervalSec);
  if (!Number.isFinite(sec) || sec < TIMEOUT_MIN_S || sec > cap) throw new CoreError(takerAfterCapText(cap));
  return sec;
}

export function repegOf(deal: { repegBehindBp?: DealRequest['repegBehindBp'] }): 2 | 5 | 10 | null {
  if (deal.repegBehindBp === undefined) return REPEG_DEFAULT_BP;
  if (!REPEG_OR_OFF.includes(deal.repegBehindBp)) throw new CoreError('repegBehindBp must be 2, 5, 10 or null');
  return deal.repegBehindBp;
}
