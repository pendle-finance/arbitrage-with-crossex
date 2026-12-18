import type { Clients } from '../../core/clients';
import { classifyGateError, CoreError } from '../../core/errors';
import type { VenueFeeRow } from '../../core/estimate/fees';
import { roundToStep, stripZeros } from '../../core/numbers';
import { positiveOf } from '../../core/rebalance/realize';
import type { DealRequest } from '../../engine/create';
import type { Store } from '../../engine/db';
import { project } from '../../engine/decide';
import { commands } from '../../engine/loop';
import { HEDGE_HELD, type PairMode, type PairRow } from '../../engine/types';
import type { TtlCache } from '../cache';
import { childIdFor, FIX_UNCONFIRMED, isChildOf } from '../rebalanceJob';
import { haltWalled, isWalledStop } from '../walledStop';
import { POLL_MS } from './schedule';

/** The order engine a sliced run sends its children through. */
export interface SliceEngine {
  store: Store;
  engineWake: () => void;
  createChild: (req: DealRequest) => Promise<void>;
  now: () => number;
  readFees: (dealIds: string[]) => Promise<Record<string, number>>;
  /** The account's fee rates, to estimate a fee `readFees` leaves out. */
  feeRows?: () => Promise<VenueFeeRow[]>;
}

/** What a fix needs to send and settle one-leg orders: the order engine, the
 * venue rules and the clock. */
export interface FixDeps {
  clients: () => Clients;
  cache: TtlCache;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  twap?: SliceEngine;
}

/** One leg of a child order. */
export interface ChildLeg {
  symbol: string;
  side: 'BUY' | 'SELL';
  reduceOnly: boolean;
}

export const ENDED: readonly PairMode[] = ['DONE', 'HALTED'];
export const ENGINE_MISSING = 'The order engine is not running. Restart the app, then resume.';
/** A fix waits this long for Gate to confirm an order before it gives up. */
const FIX_WAIT_MS = 600_000;
/** A hedge held off for good: the engine never sends it on its own. */
export { HEDGE_HELD };
export const CLOSE_NOT_REDUCE_ONLY = (symbol: string): string => `The ${symbol} close was not reduce-only, so nothing was sent. Stop the run and check Positions.`;

const QTY_SCALE = 1e8;
export const addQty = (a: number, b: number): number => Math.round((a + b) * QTY_SCALE) / QTY_SCALE;
export const qtyText = (lots: number, lot: string): string => stripZeros(roundToStep(lots * Number(lot), lot, 'nearest'));
export const lotsOf = (qty: number, lot: string): number => Math.round(qty / Number(lot));
export const lotsDownOf = (qty: number, lot: string): number => Math.round(Number(roundToStep(qty, lot, 'down')) / Number(lot));

export function engineOf(deps: Pick<FixDeps, 'twap'>): SliceEngine {
  if (!deps.twap) throw new CoreError(ENGINE_MISSING, 'validation');
  return deps.twap;
}

export const isLive = (pair: PairRow | null): boolean => pair !== null && !ENDED.includes(pair.mode);

export const childrenOf = (store: Store, run: { id: string }, opts?: { activeOnly?: boolean }): PairRow[] =>
  store.listPairs(opts).filter((pair) => isChildOf(run.id, pair.id));

export function filledOf(store: Store, pair: PairRow): { a: number; b: number } {
  const projection = project(pair, store.listOrders(pair.id));
  return { a: positiveOf(projection.aFilled), b: positiveOf(projection.bFilled) };
}

export const childLeg = (leg: ChildLeg): DealRequest['a'] => ({ symbol: leg.symbol, side: leg.side, ...(leg.reduceOnly ? { reduceOnly: true } : {}) });

export const oneLegChild = (id: string, leg: ChildLeg, qty: string): DealRequest => ({ id, a: childLeg(leg), b: null, qty, execution: 'taker' });

/** The first free `<job>-s<slice>-<k>` id. */
export function nextChildId(store: Store, jobId: string, slice: number): string {
  let k = 1;
  while (store.getPair(childIdFor(jobId, slice, k))) k += 1;
  return childIdFor(jobId, slice, k);
}

export const isBelowMinimum = (err: unknown): boolean =>
  classifyGateError(err).category === 'size-too-small' || (err instanceof CoreError && /minimum (size|order value)/.test(err.message));

/** True when Gate refused a one-leg child as under its smallest order. */
export const refusedAsTooSmall = (store: Store, child: PairRow): boolean =>
  child.b === null &&
  store
    .listOrders(child.id)
    .some((order) => order.leg === 'A' && order.closeReason?.startsWith('rejected:') && isBelowMinimum({ response: { data: { label: order.closeReason.slice('rejected:'.length) } } }));

export const closeKey = (leg: Pick<ChildLeg, 'symbol' | 'side'>): string => `${leg.symbol}:${leg.side}`;

/** Throws before a send when a leg the run closes is not reduce-only: a close
 * that is not reduce-only can open a position the other way. */
export function assertCloses(req: DealRequest, closes: ReadonlySet<string>): void {
  for (const leg of [req.a, req.b ?? null]) {
    if (leg && closes.has(closeKey(leg)) && leg.reduceOnly !== true) throw new CoreError(CLOSE_NOT_REDUCE_ONLY(leg.symbol), 'validation');
  }
}

/** What a send marks on the run before it goes out, and how to take it back. */
export interface SendIntent {
  mark(): void;
  rollback(): void;
  write(): void;
}

/** Sends one child. The intent is on disk before the send, so a crash finds
 * the child by its id; a failed send takes the intent back only when the
 * engine has no child under that id. */
export async function sendWithIntent(engine: SliceEngine, req: DealRequest, intent: SendIntent, closes: ReadonlySet<string>): Promise<void> {
  assertCloses(req, closes);
  intent.mark();
  intent.write();
  try {
    await engine.createChild(req);
  } catch (err) {
    if (!engine.store.getPair(req.id)) {
      intent.rollback();
      intent.write();
    }
    throw err;
  }
}

export async function waitEnded(deps: Pick<FixDeps, 'now' | 'sleep'>, store: Store, id: string): Promise<PairRow> {
  const start = deps.now();
  for (;;) {
    const pair = store.getPair(id);
    if (!pair) throw new CoreError(FIX_UNCONFIRMED, 'validation');
    if (!isLive(pair)) return pair;
    if (isWalledStop(store, pair)) {
      haltWalled(store, pair);
      return store.getPair(id) ?? pair;
    }
    if (deps.now() - start > FIX_WAIT_MS) {
      if (pair.mode === 'STOPPING' && pair.b !== null && pair.b.reduceOnly !== true) haltWalled(store, pair);
      throw new CoreError(FIX_UNCONFIRMED, 'validation');
    }
    await deps.sleep(POLL_MS);
  }
}

/** Sends a one-leg order under `id`, once, and waits for it to end. */
export async function sendOneLeg(deps: FixDeps, id: string, leg: ChildLeg, qty: string, limit: Partial<DealRequest> | null = null): Promise<PairRow> {
  const engine = engineOf(deps);
  if (!engine.store.getPair(id)) {
    await engine.createChild({ ...oneLegChild(id, leg, qty), ...(limit ?? {}) });
    engine.engineWake();
  }
  return waitEnded(deps, engine.store, id);
}

/** Holds a live one-leg child's hedge and halts it once nothing is pending. */
export async function holdLiveChild(deps: FixDeps, id: string): Promise<void> {
  const engine = engineOf(deps);
  const start = deps.now();
  for (;;) {
    const pair = engine.store.getPair(id);
    if (!pair || !isLive(pair)) return;
    if (pair.hedgeNotBefore !== HEDGE_HELD) engine.store.updatePair(id, { hedgeNotBefore: HEDGE_HELD });
    if (!project(pair, engine.store.listOrders(id)).anyPending) {
      engine.store.updatePair(id, { mode: 'HALTED' });
      return;
    }
    if (deps.now() - start > FIX_WAIT_MS) throw new CoreError(FIX_UNCONFIRMED, 'validation');
    engine.engineWake();
    await deps.sleep(POLL_MS);
  }
}

/** A halted child once every order it sent has settled, its hedge held. */
export async function heldSettled(deps: FixDeps, halted: PairRow): Promise<PairRow> {
  const engine = engineOf(deps);
  const start = deps.now();
  for (;;) {
    const pair = engine.store.getPair(halted.id);
    if (!pair) throw new CoreError(FIX_UNCONFIRMED, 'validation');
    if (pair.hedgeNotBefore !== HEDGE_HELD) engine.store.updatePair(halted.id, { hedgeNotBefore: HEDGE_HELD });
    if (project(pair, engine.store.listOrders(halted.id)).allSettled) return pair;
    if (deps.now() - start > FIX_WAIT_MS) throw new CoreError(FIX_UNCONFIRMED, 'validation');
    engine.engineWake();
    await deps.sleep(POLL_MS);
  }
}

/** Stops every live child of a run; `keepHalted` leaves halted ones as they are.
 * A stopped TWAP stops its slice for good: the engine gives up a hedge the
 * venue keeps refusing instead of retrying it forever. */
export async function stopLiveChild(
  deps: Pick<SliceEngine, 'store' | 'engineWake'>,
  job: { id: string; kind?: string; status?: string },
  keepHalted = false,
): Promise<void> {
  const live = childrenOf(deps.store, job, { activeOnly: true }).filter((pair) => !keepHalted || pair.mode !== 'HALTED');
  const stop = job.kind === 'twap' && job.status === 'abandoned' ? commands.stopForGood : commands.stop;
  for (const pair of live) stop(deps.store, pair.id);
  if (live.length > 0) deps.engineWake();
}
