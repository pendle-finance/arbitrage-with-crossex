/**
 * `execution-reconciled`: after a send or a run ends, the fills the venues
 * booked for it, with their real fees. A follow-up to the outcome event, joined
 * by `outcomeId`, `submitId` and `runId`; the outcome itself never changes.
 * A run that halts and then ends sends one per outcome, each with all the run's
 * fills so far: add up fees from the newest one of a `runId`, not from all.
 *
 * Every read runs on a timer after the answer went out, and only for the login
 * and the sharing On that saw the outcome: Off, a stop or a login change
 * cancels the timers and drops a read in flight. Each page read counts against
 * a per-venue budget a minute, and a rate-limit answer pauses that venue. An
 * indexer that is late gets `RECONCILE_TRIES_MS.length` tries; then the event
 * goes out as `unmatched`.
 */
import { createHash } from 'node:crypto';
import { classifyGateError } from '../../core/errors';
import { parseSymbol } from '../../core/numbers';
import type { OrderRow } from '../../engine/types';
import { iso, orderSideOf, wireSymbol, wireVenue } from './events';
import type { ActionEvent, ActionStatus, EventLeg, OrderSide, ReconciledLeg, SharingEvent } from './types';

/** When each try runs, after the outcome. */
export const RECONCILE_TRIES_MS = [20_000, 60_000, 120_000];
/** Page reads per minute for each venue, across all reconciles. A Boros page
 * is at most 200 fills, 1 CU of the 200 CU a minute Boros allows one IP; a
 * Gate page is at most 1,000 trades. */
export const RECONCILE_READS_PER_MINUTE = 10;
/** After a rate-limit answer, no reconcile reads that venue for this long. */
export const RATE_LIMIT_PAUSE_MS = 120_000;
/** Outcomes waiting for a try; past this, a new one goes out `unmatched`. */
const MAX_PENDING = 50;
/** A send's Boros fills are booked before its answer comes back. The window
 * runs from just before the send to just after the answer; the slack covers
 * the gap between this machine's clock and the chain's. */
const BOROS_BEFORE_MS = 5_000;
const BOROS_AFTER_MS = 30_000;
const SIZE_TOLERANCE = 1e-6;
const AMBIGUOUS = 'ambiguous';
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const TX_HASHES_PER_LEG = 20;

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
  /** The chain transaction that carried the fill; public. */
  txHash?: string | null;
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
  order: Pick<OrderRow, 'leg' | 'side' | 'venueOrderId' | 'cumQty' | 'createdAt'>;
  symbol: string;
}

export interface ReconcileDeps {
  now: () => number;
  /** Who sharing is for now; null while Off or logged out. `key` changes with the login. */
  context: () => { key: string; root: string } | null;
  /** Aborts `ctrl` on Off, on a stop and on a login change. */
  watch: (ctrl: AbortController) => void;
  record: (event: SharingEvent) => void;
  /** Runs `run` after `ms`; the returned call cancels it. */
  schedule: (run: () => void, ms: number) => () => void;
  /** The newest page of fills of one market in `root`'s cross account. */
  borosFills?: (root: string, marketId: number, signal: AbortSignal) => Promise<BorosFill[]>;
  /** USD price of one unit of the market's collateral. */
  borosPriceUsd?: (marketId: number) => number | null;
  /** The trader's CrossEx fills since `fromMs`. Calls `beforePage` before each
   * page it reads; that call throws when the read must stop. */
  gateFills?: (fromMs: number, beforePage: () => void) => Promise<GateFill[]>;
  /** The perp orders of a run: a top-level deal's own, or a job's child deals'. */
  runOrders?: (runId: string, action: string) => RunOrder[];
  /** When a run began, for a run's Boros legs. */
  runStart?: (runId: string) => number | null;
}

type Maker = boolean | 'mixed' | null;
type Source = 'boros' | 'gate';
type Action = ActionEvent;

interface Found {
  legs: ReconciledLeg[];
  /** Why a try did not match everything; null when it did. */
  missing: string | null;
}

/** The login and the sharing On an outcome was seen under. */
interface Scope {
  key: string;
  root: string;
  signal: AbortSignal;
}

interface ReadCtx {
  root: string;
  signal: AbortSignal;
  /** Call before each page read; throws when the read must stop. */
  page: () => void;
}

interface Job {
  outcome: Action;
  source: Source;
  scope: Scope;
  /** Null: the run has nothing to reconcile, and nothing is sent. */
  read: (ctx: ReadCtx) => Promise<Found | null>;
}

/** Why a read stopped before its next page. `gone`: Off, stopped or another login. */
class Stop extends Error {
  constructor(readonly reason: 'gone' | 'read-budget' | 'rate-limited') {
    super(reason);
  }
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
 * The fills of one Boros leg among the unclaimed fills on its market and side
 * inside the window: the one fill of its whole size, or else the oldest fills
 * until they add up to it. `ambiguous` when two fills each fit the whole size,
 * since either could be this send's.
 */
export function matchBorosLeg(
  fills: BorosFill[],
  leg: { marketId: number; size: number; buy: boolean | null },
  window: { fromMs: number; toMs: number },
  claimed: ReadonlySet<string>,
): BorosFill[] | typeof AMBIGUOUS | null {
  // One entry per fill id: a fill listed twice is still one fill.
  const byId = new Map(
    fills
      .filter((f) => f.marketId === leg.marketId && !claimed.has(f.id) && f.timeMs >= window.fromMs && f.timeMs <= window.toMs)
      .filter((f) => leg.buy === null || f.size > 0 === leg.buy)
      .map((f) => [f.id, f]),
  );
  const candidates = [...byId.values()].sort((a, b) => a.timeMs - b.timeMs || a.id.localeCompare(b.id));
  const fits = (size: number): boolean => Math.abs(size - leg.size) <= Math.max(leg.size * SIZE_TOLERANCE, 1e-12);
  const whole = candidates.filter((f) => fits(Math.abs(f.size)));
  if (whole.length > 1) return AMBIGUOUS;
  if (whole.length === 1) return whole;
  const picked: BorosFill[] = [];
  let sum = 0;
  for (const f of candidates) {
    if (sum >= leg.size * (1 - SIZE_TOLERANCE)) break;
    picked.push(f);
    sum += Math.abs(f.size);
  }
  return fits(sum) ? picked : null;
}

function borosLegOf(leg: EventLeg, fills: BorosFill[], priceUsd: number | null): ReconciledLeg {
  const size = fills.reduce((s, f) => s + Math.abs(f.size), 0);
  const fee = fills.reduce((s, f) => s + f.fee, 0);
  const pnl = fills.reduce((s, f) => s + f.pnl, 0);
  return {
    kind: 'boros',
    venue: leg.venue,
    marketId: leg.marketId,
    orderSide: leg.orderSide ?? null,
    filledSize: size,
    avgApr: size > 0 ? fills.reduce((s, f) => s + Math.abs(f.size) * f.apr, 0) / size : null,
    actualFeesUsd: priceUsd === null ? null : fee * priceUsd,
    realizedPnlUsd: priceUsd === null ? null : pnl * priceUsd,
    maker: makerOf(fills.map((f) => f.maker)),
    fills: fills.length,
    // Capped so a leg of many fills stays inside the 16 KB event cap.
    txHashes: [...new Set(fills.map((f) => f.txHash).filter((h): h is string => typeof h === 'string' && TX_HASH.test(h)))].slice(0, TX_HASHES_PER_LEG),
  };
}

/** Each perp leg's fills, from the trades of its orders: one leg per symbol and
 * order side, so a close and its reopen on one contract stay apart. Missing
 * names the orders whose fills the history does not hold in full yet. */
export function perpLegsOf(orders: RunOrder[], trades: GateFill[]): Found {
  const byOrder = new Map<string, GateFill[]>();
  for (const t of trades) byOrder.set(t.orderId, [...(byOrder.get(t.orderId) ?? []), t]);
  const legs = new Map<string, { symbol: string; side: OrderSide; fills: GateFill[] }>();
  let short = 0;
  let filledOrders = 0;
  for (const { order, symbol } of orders) {
    const want = Number(order.cumQty);
    if (!(want > 0)) continue;
    filledOrders += 1;
    const got = order.venueOrderId === null ? [] : (byOrder.get(order.venueOrderId) ?? []);
    if (got.reduce((s, t) => s + t.qty, 0) < want * (1 - SIZE_TOLERANCE)) short += 1;
    const side = orderSideOf(order.side);
    const key = `${symbol}|${side}`;
    const entry = legs.get(key) ?? { symbol, side, fills: [] };
    entry.fills.push(...got);
    legs.set(key, entry);
  }
  const out = [...legs.values()].map(({ symbol, side, fills }): ReconciledLeg => {
    const qty = fills.reduce((s, t) => s + t.qty, 0);
    const fees = fills.map((t) => usdOfFee(t.fee, t.feeCoin, symbol, t.price));
    const pnls = fills.map((t) => (t.rpnl === null ? null : usdOfFee(t.rpnl, t.feeCoin, symbol, t.price)));
    return {
      kind: 'perp',
      venue: wireVenue(parseSymbol(symbol).exchange),
      symbol: wireSymbol(symbol),
      orderSide: side,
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
  const reads: Record<Source, number[]> = { boros: [], gate: [] };
  const pausedUntil: Record<Source, number> = { boros: 0, gate: 0 };
  const seen = new Set<string>();
  /** Fill id -> the run, or the send, it was counted for. */
  const claimed = new Map<string, string>();
  /** Jobs waiting or reading, each with the call that cancels its timer. */
  const jobs = new Map<Job, (() => void) | null>();
  let ctrl: AbortController | null = null;

  /** The scope of an outcome seen now; a new one after Off, a stop or a login change. */
  const scopeNow = (): Scope | null => {
    const ctx = deps.context();
    if (!ctx) return null;
    if (!ctrl || ctrl.signal.aborted) {
      const next = new AbortController();
      next.signal.addEventListener(
        'abort',
        () => {
          for (const cancel of jobs.values()) cancel?.();
          jobs.clear();
        },
        { once: true },
      );
      deps.watch(next);
      ctrl = next;
    }
    return { key: ctx.key, root: ctx.root, signal: ctrl.signal };
  };

  /** Sharing is still on, since the outcome, for the login it was seen under.
   * `context()` runs first: noticing a login change aborts the signal. */
  const alive = (job: Job): boolean => deps.context()?.key === job.scope.key && !job.scope.signal.aborted;

  /** Takes one page read from the venue's budget; false when the minute is spent. */
  const spend = (source: Source): boolean => {
    const now = deps.now();
    const window = reads[source].filter((at) => now - at < 60_000);
    reads[source] = window;
    if (window.length >= RECONCILE_READS_PER_MINUTE) return false;
    window.push(now);
    return true;
  };

  const pageGate = (job: Job) => (): void => {
    if (!alive(job)) throw new Stop('gone');
    if (deps.now() < pausedUntil[job.source]) throw new Stop('rate-limited');
    if (!spend(job.source)) throw new Stop('read-budget');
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

  /** Ends a job; sends its event only while its scope still holds. */
  const finish = (job: Job, found: Found | null, reason: string | null, tries: number): void => {
    jobs.delete(job);
    if (alive(job)) emit(job, found, reason, tries);
  };

  const later = (job: Job, index: number, ms: number): void => {
    jobs.set(job, deps.schedule(() => void attempt(job, index).catch(() => undefined), ms));
  };

  const attempt = async (job: Job, index: number): Promise<void> => {
    if (!jobs.has(job)) return;
    jobs.set(job, null);
    if (!alive(job)) return void jobs.delete(job);
    const tries = index + 1;
    let found: Found | null = null;
    let error: string | null = null;
    try {
      found = await job.read({ root: job.scope.root, signal: job.scope.signal, page: pageGate(job) });
    } catch (err) {
      if (err instanceof Stop) return err.reason === 'gone' ? void jobs.delete(job) : finish(job, null, err.reason, tries);
      if (!alive(job)) return void jobs.delete(job);
      if (classifyGateError(err).category === 'rate-limited') {
        pausedUntil[job.source] = deps.now() + RATE_LIMIT_PAUSE_MS;
        return finish(job, null, 'rate-limited', tries);
      }
      error = 'read-failed';
    }
    if (!jobs.has(job) || !alive(job)) return void jobs.delete(job);
    if (error === null && found === null) return void jobs.delete(job);
    const missing = error ?? found?.missing ?? null;
    if (missing === null || missing === AMBIGUOUS || index === RECONCILE_TRIES_MS.length - 1) return finish(job, found, missing, tries);
    later(job, index + 1, RECONCILE_TRIES_MS[index + 1] - RECONCILE_TRIES_MS[index]);
  };

  const start = (job: Job): void => {
    if (jobs.size >= MAX_PENDING) {
      emit(job, null, 'too-many-pending', 0);
      return;
    }
    later(job, 0, RECONCILE_TRIES_MS[0]);
  };

  const borosJob = (outcome: Action, scope: Scope): Job | null => {
    const legs = outcome.legs.filter((l) => l.kind === 'boros' && l.marketId !== null && typeof l.filledSize === 'number' && l.filledSize > 0);
    const fetchFills = deps.borosFills;
    if (legs.length === 0 || !fetchFills || outcome.replayed) return null;
    return {
      outcome,
      source: 'boros',
      scope,
      read: async ({ root, signal, page }) => {
        const atMs = Date.parse(outcome.at);
        // A send's answer comes `durationSec` after the send; a run's fills start with the run.
        const sentMs = atMs - (outcome.execution?.durationSec ?? 0) * 1000;
        const started = outcome.runId ? (deps.runStart?.(outcome.runId) ?? null) : null;
        const window = { fromMs: (started ?? sentMs) - BOROS_BEFORE_MS, toMs: atMs + BOROS_AFTER_MS };
        const byMarket = new Map<number, BorosFill[]>();
        for (const id of new Set(legs.map((l) => l.marketId as number))) {
          page();
          byMarket.set(id, await fetchFills(root, id, signal));
        }
        const owner = outcome.runId ?? outcome.id;
        const taken = new Set([...claimed].filter(([, by]) => by !== owner).map(([id]) => id));
        const mine = new Set<string>();
        const out: ReconciledLeg[] = [];
        let unmatched = 0;
        let ambiguous = 0;
        for (const leg of legs) {
          const id = leg.marketId as number;
          const buy = leg.orderSide === 'buy' ? true : leg.orderSide === 'sell' ? false : null;
          const fills = matchBorosLeg(byMarket.get(id) ?? [], { marketId: id, size: leg.filledSize as number, buy }, window, taken);
          if (fills === AMBIGUOUS) ambiguous += 1;
          else if (!fills) unmatched += 1;
          else {
            for (const f of fills) {
              taken.add(f.id);
              mine.add(f.id);
            }
            out.push(borosLegOf(leg, fills, deps.borosPriceUsd?.(id) ?? null));
          }
        }
        if (ambiguous > 0) return { legs: out, missing: AMBIGUOUS };
        if (unmatched === 0) for (const id of mine) claimed.set(id, owner);
        if (claimed.size > 5_000) claimed.clear();
        return { legs: out, missing: unmatched === 0 ? null : `${unmatched} of ${legs.length} Boros legs have no fills of their size yet` };
      },
    };
  };

  const perpJob = (outcome: Action, scope: Scope): Job | null => {
    const { gateFills, runOrders } = deps;
    const runId = outcome.runId;
    if (!gateFills || !runOrders || runId === null || !PERP_ACTIONS.has(outcome.action)) return null;
    return {
      outcome,
      source: 'gate',
      scope,
      read: async ({ page }) => {
        // The orders as they are now: a halted run's later fills count too.
        const orders = runOrders(runId, outcome.action);
        const filled = orders.filter(({ order }) => Number(order.cumQty) > 0);
        if (filled.length === 0) return null;
        const fromMs = Math.min(...filled.map(({ order }) => order.createdAt)) - 60_000;
        return perpLegsOf(orders, await gateFills(fromMs, page));
      },
    };
  };

  return {
    outcome(e) {
      if (e.type !== 'action') return;
      const event = e as Action;
      if (!ENDED.has(event.status) || seen.has(event.id)) return;
      // A command's answer, or a send that failed with nothing filled, has no fills to find.
      if (typeof event.httpStatus === 'number') return;
      if (event.status === 'failed' && !event.legs.some((l) => typeof l.filledSize === 'number' && l.filledSize > 0)) return;
      const scope = scopeNow();
      if (!scope) return;
      seen.add(event.id);
      if (seen.size > 5_000) seen.clear();
      for (const job of [borosJob(event, scope), perpJob(event, scope)]) if (job) start(job);
    },
  };
}
