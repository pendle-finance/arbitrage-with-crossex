/**
 * `execution-reconciled`: after a send or a run ends, the fills the venues
 * booked for it, with their real fees. A follow-up to the outcome event, joined
 * by `outcomeId`, `submitId` and `runId`; the outcome itself never changes.
 *
 * Every read runs on a timer after the answer went out, only while sharing is
 * on, and inside a per-minute read budget. An indexer that is late gets
 * `RECONCILE_TRIES_MS.length` tries; then the event goes out as `unmatched`.
 */
import { createHash } from 'node:crypto';
import { parseSymbol } from '../../core/numbers';
import type { OrderRow } from '../../engine/types';
import { iso, wireSymbol } from './events';
import type { ActionStatus, EventLeg, SharingEvent } from './types';

/** When each try runs, after the outcome. */
export const RECONCILE_TRIES_MS = [20_000, 60_000, 120_000];
/** Reads per minute for each venue. A Boros read is one page of at most 200
 * fills, 1 CU of the 200 CU a minute the API allows. */
export const RECONCILE_READS_PER_MINUTE = 10;
/** Outcomes waiting for a try; past this, a new one goes out `unmatched`. */
const MAX_PENDING = 50;
/** A Boros send's fills land between the send and two minutes after it;
 * the slack covers clocks and a send that waited on the venue. */
const BOROS_BEFORE_MS = 60_000;
const BOROS_AFTER_MS = 120_000;
const SIZE_TOLERANCE = 1e-6;

/** One Boros fill, in the market's size units. */
export interface BorosFill {
  id: string;
  marketId: number;
  timeMs: number;
  /** Signed: a buy is positive. */
  size: number;
  apr: number;
  /** Collateral units. */
  fee: number;
  /** Collateral units, net of the fee. */
  pnl: number;
  maker: boolean | null;
}

/** One Gate CrossEx fill. */
export interface GateFill {
  orderId: string;
  qty: number;
  price: number;
  fee: number;
  feeCoin: string;
  rpnl: number | null;
  maker: boolean | null;
}

export interface RunOrder {
  order: Pick<OrderRow, 'leg' | 'venueOrderId' | 'cumQty' | 'createdAt'>;
  symbol: string;
}

export interface ReconcileDeps {
  now: () => number;
  /** Sharing is on and a wallet is logged in. */
  live: () => boolean;
  record: (event: SharingEvent) => void;
  schedule: (run: () => void, ms: number) => void;
  /** The newest fills of one market in the trader's cross account. */
  borosFills?: (marketId: number) => Promise<BorosFill[]>;
  /** USD price of one unit of the market's collateral. */
  borosPriceUsd?: (marketId: number) => number | null;
  /** The trader's CrossEx fills since `fromMs`. */
  gateFills?: (fromMs: number) => Promise<GateFill[]>;
  /** The perp orders of a run: a top-level deal's own, or a job's child deals'. */
  runOrders?: (runId: string, action: string) => RunOrder[];
  /** When a run began, for a run's Boros legs. */
  runStart?: (runId: string) => number | null;
}

type Maker = boolean | 'mixed' | null;

interface ReconciledLeg {
  kind: 'perp' | 'boros';
  venue: string | null;
  symbol?: string | null;
  marketId?: number | null;
  filledSize: number;
  avgPrice?: number | null;
  avgApr?: number | null;
  actualFeesUsd: number | null;
  realizedPnlUsd: number | null;
  maker: Maker;
  fills: number;
}

interface Found {
  legs: ReconciledLeg[];
  /** Why a try did not match everything; null when it did. */
  missing: string | null;
}

interface Job {
  outcome: Extract<SharingEvent, { type: 'action' }>;
  read: () => Promise<Found>;
  source: 'boros' | 'gate';
}

const ENDED: ReadonlySet<ActionStatus> = new Set(['done', 'halted', 'partial', 'failed', 'abandoned']);
const PERP_ACTIONS: ReadonlySet<string> = new Set(['open', 'close', 'twap', 'rebalance', 'realize', 'clear-debt', 'delever']);
const USD_COINS: ReadonlySet<string> = new Set(['', 'USDT', 'USDC']);

const makerOf = (flags: Array<boolean | null>): Maker => {
  if (flags.length === 0 || flags.some((f) => f === null)) return null;
  return flags.every((f) => f) ? true : flags.every((f) => !f) ? false : 'mixed';
};

/** A fee or PnL in USD: USD coins at par, the contract's own coin at the fill price. */
export function usdOfFee(amount: number, coin: string, symbol: string, price: number): number | null {
  const c = coin.toUpperCase();
  if (USD_COINS.has(c)) return amount;
  return c === parseSymbol(symbol).base.toUpperCase() && price > 0 ? amount * price : null;
}

/**
 * The fills of one Boros leg: unclaimed fills on its market and side inside
 * the window, oldest first, until they add up to its filled size.
 */
export function matchBorosLeg(
  fills: BorosFill[],
  leg: { marketId: number; size: number; buy: boolean | null },
  window: { fromMs: number; toMs: number },
  claimed: ReadonlySet<string>,
): BorosFill[] | null {
  const candidates = fills
    .filter((f) => f.marketId === leg.marketId && !claimed.has(f.id) && f.timeMs >= window.fromMs && f.timeMs <= window.toMs)
    .filter((f) => leg.buy === null || f.size > 0 === leg.buy)
    .sort((a, b) => a.timeMs - b.timeMs || a.id.localeCompare(b.id));
  const picked: BorosFill[] = [];
  let sum = 0;
  for (const f of candidates) {
    if (sum >= leg.size * (1 - SIZE_TOLERANCE)) break;
    picked.push(f);
    sum += Math.abs(f.size);
  }
  const fits = Math.abs(sum - leg.size) <= Math.max(leg.size * SIZE_TOLERANCE, 1e-12);
  return fits ? picked : null;
}

function borosLegOf(leg: EventLeg, fills: BorosFill[], priceUsd: number | null): ReconciledLeg {
  const size = fills.reduce((s, f) => s + Math.abs(f.size), 0);
  const fee = fills.reduce((s, f) => s + f.fee, 0);
  const pnl = fills.reduce((s, f) => s + f.pnl, 0);
  return {
    kind: 'boros',
    venue: leg.venue,
    marketId: leg.marketId,
    filledSize: size,
    avgApr: size > 0 ? fills.reduce((s, f) => s + Math.abs(f.size) * f.apr, 0) / size : null,
    actualFeesUsd: priceUsd === null ? null : fee * priceUsd,
    realizedPnlUsd: priceUsd === null ? null : pnl * priceUsd,
    maker: makerOf(fills.map((f) => f.maker)),
    fills: fills.length,
  };
}

/** Each perp leg's fills, from the trades of its orders. Missing names the
 * orders whose fills the history does not hold in full yet. */
export function perpLegsOf(orders: RunOrder[], trades: GateFill[]): Found {
  const byOrder = new Map<string, GateFill[]>();
  for (const t of trades) byOrder.set(t.orderId, [...(byOrder.get(t.orderId) ?? []), t]);
  const legs = new Map<string, { symbol: string; fills: GateFill[] }>();
  let short = 0;
  let filledOrders = 0;
  for (const { order, symbol } of orders) {
    const want = Number(order.cumQty);
    if (!(want > 0)) continue;
    filledOrders += 1;
    const got = order.venueOrderId === null ? [] : (byOrder.get(order.venueOrderId) ?? []);
    if (got.reduce((s, t) => s + t.qty, 0) < want * (1 - SIZE_TOLERANCE)) short += 1;
    const entry = legs.get(symbol) ?? { symbol, fills: [] };
    entry.fills.push(...got);
    legs.set(symbol, entry);
  }
  const out = [...legs.values()].map(({ symbol, fills }): ReconciledLeg => {
    const qty = fills.reduce((s, t) => s + t.qty, 0);
    const fees = fills.map((t) => usdOfFee(t.fee, t.feeCoin, symbol, t.price));
    const pnls = fills.map((t) => (t.rpnl === null ? null : usdOfFee(t.rpnl, t.feeCoin, symbol, t.price)));
    return {
      kind: 'perp',
      venue: parseSymbol(symbol).exchange || null,
      symbol: wireSymbol(symbol),
      filledSize: qty,
      avgPrice: qty > 0 ? fills.reduce((s, t) => s + t.qty * t.price, 0) / qty : null,
      actualFeesUsd: fees.every((f) => f !== null) ? fees.reduce<number>((s, f) => s + (f ?? 0), 0) : null,
      realizedPnlUsd: pnls.every((p) => p !== null) ? pnls.reduce<number>((s, p) => s + (p ?? 0), 0) : null,
      maker: makerOf(fills.map((t) => t.maker)),
      fills: fills.length,
    };
  });
  return { legs: out, missing: short > 0 ? `${short} of ${filledOrders} filled orders are not in the trade history in full` : null };
}

export interface Reconciler {
  /** Looks at an outcome; schedules a reconcile when it ended with fills. */
  outcome: (event: SharingEvent) => void;
}

export function createReconciler(deps: ReconcileDeps): Reconciler {
  const reads: Record<'boros' | 'gate', number[]> = { boros: [], gate: [] };
  const seen = new Set<string>();
  const claimed = new Set<string>();
  let pending = 0;

  /** Takes one read from the venue's budget; false when the minute is spent. */
  const spend = (source: 'boros' | 'gate'): boolean => {
    const now = deps.now();
    const window = reads[source].filter((at) => now - at < 60_000);
    reads[source] = window;
    if (window.length >= RECONCILE_READS_PER_MINUTE) return false;
    window.push(now);
    return true;
  };

  const emit = (job: Job, found: Found | null, reason: string | null, tries: number): void => {
    const legs = (found?.legs ?? []).slice(0, 10);
    const fees = legs.map((l) => l.actualFeesUsd);
    const now = deps.now();
    deps.record({
      id: `rc-${createHash('sha256').update(`${job.outcome.id}|${job.source}`).digest('hex').slice(0, 32)}`,
      at: iso(now),
      type: 'execution-reconciled',
      status: reason === null ? 'matched' : 'unmatched',
      reason,
      outcomeId: job.outcome.id,
      submitId: job.outcome.submitId ?? null,
      runId: job.outcome.runId,
      legs,
      actualFeesUsd: legs.length > 0 && fees.every((f) => f !== null) ? fees.reduce<number>((s, f) => s + (f ?? 0), 0) : null,
      reconciledAt: iso(now),
      tries,
    });
  };

  const attempt = (job: Job, index: number): void => {
    // Off or logged out since: nothing is read, nothing is sent.
    if (!deps.live()) {
      pending -= 1;
      return;
    }
    const last = index === RECONCILE_TRIES_MS.length - 1;
    if (!spend(job.source)) {
      pending -= 1;
      emit(job, null, 'read-budget', index);
      return;
    }
    job
      .read()
      .then(
        (found) => ({ found, error: null as string | null }),
        () => ({ found: null as Found | null, error: 'read-failed' }),
      )
      .then(({ found, error }) => {
        if (!deps.live()) {
          pending -= 1;
          return;
        }
        const missing = error ?? found?.missing ?? null;
        if (missing === null || last) {
          pending -= 1;
          emit(job, found, missing, index + 1);
          return;
        }
        deps.schedule(() => attempt(job, index + 1), RECONCILE_TRIES_MS[index + 1] - RECONCILE_TRIES_MS[index]);
      })
      .catch(() => undefined);
  };

  const start = (job: Job): void => {
    if (pending >= MAX_PENDING) {
      emit(job, null, 'too-many-pending', 0);
      return;
    }
    pending += 1;
    deps.schedule(() => attempt(job, 0), RECONCILE_TRIES_MS[0]);
  };

  const borosJob = (outcome: Extract<SharingEvent, { type: 'action' }>): Job | null => {
    const legs = outcome.legs.filter((l) => l.kind === 'boros' && l.marketId !== null && typeof l.filledSize === 'number' && l.filledSize > 0);
    const read = deps.borosFills;
    if (legs.length === 0 || !read || outcome.replayed) return null;
    const atMs = Date.parse(outcome.at);
    const started = outcome.runId ? (deps.runStart?.(outcome.runId) ?? null) : null;
    const window = { fromMs: (started ?? atMs) - BOROS_BEFORE_MS, toMs: atMs + BOROS_AFTER_MS };
    return {
      outcome,
      source: 'boros',
      read: async () => {
        const markets = [...new Set(legs.map((l) => l.marketId as number))];
        const byMarket = new Map<number, BorosFill[]>();
        // One read per market; only the first spends the budget `attempt` took.
        for (const [i, id] of markets.entries()) {
          if (i > 0 && !spend('boros')) throw new Error('read budget');
          byMarket.set(id, await read(id));
        }
        const taken = new Set(claimed);
        const out: ReconciledLeg[] = [];
        let unmatched = 0;
        for (const leg of legs) {
          const id = leg.marketId as number;
          const buy = leg.orderSide === 'buy' ? true : leg.orderSide === 'sell' ? false : null;
          const fills = matchBorosLeg(byMarket.get(id) ?? [], { marketId: id, size: leg.filledSize as number, buy }, window, taken);
          if (!fills) {
            unmatched += 1;
            continue;
          }
          for (const f of fills) taken.add(f.id);
          out.push(borosLegOf(leg, fills, deps.borosPriceUsd?.(id) ?? null));
        }
        if (unmatched === 0) for (const id of taken) claimed.add(id);
        if (claimed.size > 5_000) claimed.clear();
        return { legs: out, missing: unmatched === 0 ? null : `${unmatched} of ${legs.length} Boros legs have no fills of their size yet` };
      },
    };
  };

  const perpJob = (outcome: Extract<SharingEvent, { type: 'action' }>): Job | null => {
    const read = deps.gateFills;
    if (!read || !deps.runOrders || outcome.runId === null || !PERP_ACTIONS.has(outcome.action)) return null;
    const orders = deps.runOrders(outcome.runId, outcome.action);
    const filled = orders.filter(({ order }) => Number(order.cumQty) > 0);
    if (filled.length === 0) return null;
    const fromMs = Math.min(...filled.map(({ order }) => order.createdAt)) - 60_000;
    return {
      outcome,
      source: 'gate',
      read: async () => {
        // The orders as they are now: a halted run's later fills count too.
        const now = deps.runOrders?.(outcome.runId as string, outcome.action) ?? orders;
        return perpLegsOf(now, await read(fromMs));
      },
    };
  };

  return {
    outcome(event) {
      if (event.type !== 'action' || !ENDED.has(event.status) || seen.has(event.id) || !deps.live()) return;
      seen.add(event.id);
      if (seen.size > 5_000) seen.clear();
      for (const job of [borosJob(event), perpJob(event)]) if (job) start(job);
    },
  };
}
