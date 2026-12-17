import { prettyVenue } from '../../web/src/lib/fmt';
import { CoreError } from '../core/errors';
import { parseSymbol } from '../core/numbers';
import { heldQty } from '../core/orders';
import type { DealRequest } from '../engine/create';
import type { Store } from '../engine/db';
import { fx, fxDiv, fxMax, fxMul, fxStr, FX_ZERO, type Fx } from '../engine/fx';
import type { AppDeps } from './app';
import { AssetPrefsFile, type HedgeMark } from './assetPrefs';
import { TTL } from './cache';
import { liveRuns, rebalanceSymbolsOf } from './runLocks';
import { currentBorosLogin } from './sharing/service';
import { bookKeyOf } from './sharing/snapshot';

export const HEDGE_ID = 'hc-';
export const HEDGE_CLOSE_ID = 'hx-';

export const HEDGE_BUSY_TEXT = 'A hedge is already being sent. Wait for it to finish.';
export const HEDGE_NO_ANSWER_TEXT = 'Gate CrossEx did not answer. Nothing was sent.';
export const hedgeLongText = (coin: string, venue: string): string => `${coin} is long on ${venue} now. Nothing was sent.`;
export const hedgeSizeText = (qty: string, coin: string): string => `The hedge is ${qty} ${coin} now. Nothing was sent.`;
export const runUnfinishedText = (run: string): string => `${run} has not finished. Finish or abandon it first.`;

const HEDGE_SHAPE_TEXT = 'A hedge is one market sell, and a hedge close one reduce-only market buy with a size.';

type PositionRow = { symbol?: string; positionQty?: string; positionSide?: string };

type HedgeBody = Pick<DealRequest, 'id' | 'a' | 'b' | 'qty' | 'execution'>;

const isHedgeId = (id: string): boolean => id.startsWith(HEDGE_ID) || id.startsWith(HEDGE_CLOSE_ID);

const fxOf = (n: number): Fx => fx(n.toFixed(12));

const numOf = (x: Fx): number => Number(fxStr(x));

const symbolOf = (body: HedgeBody): string => body.a.symbol.toUpperCase();

export function hedgeBook(): string {
  return bookKeyOf(currentBorosLogin()?.wallet ?? 'none');
}

function sizeOf(qty: unknown): Fx | null {
  if (typeof qty !== 'string') return null;
  try {
    const size = fx(qty);
    return size > FX_ZERO ? size : null;
  } catch {
    return null;
  }
}

export function assertHedgeShape(body: HedgeBody): void {
  if (!isHedgeId(body.id)) return;
  const opening = body.id.startsWith(HEDGE_ID);
  const leg = body.a;
  const fits =
    !body.b &&
    body.execution === 'taker' &&
    typeof leg?.symbol === 'string' &&
    leg.side === (opening ? 'SELL' : 'BUY') &&
    (leg.reduceOnly === true) === !opening;
  if (!fits) throw new CoreError(HEDGE_SHAPE_TEXT, 'validation');
}

function runName(kind: string, goal: string | undefined): string {
  if (kind === 'delever') return 'Delever';
  return goal === 'repay' ? 'Clear debt' : 'Realize uPnL';
}

function stoppedRunText(deps: AppDeps, base: string): string | null {
  const job = deps.rebalance?.jobs.read() ?? null;
  if (!job || job.status !== 'halted') return null;
  if (!rebalanceSymbolsOf(job).some((symbol) => parseSymbol(symbol).base === base)) return null;
  return runUnfinishedText(runName(job.kind, job.goal));
}

function openLockText(deps: AppDeps, body: HedgeBody): string | null {
  const { base } = parseSymbol(symbolOf(body));
  const live = deps.engine!.store.listPairs({ activeOnly: true });
  if (live.some((pair) => pair.id !== body.id && pair.id.startsWith(HEDGE_ID) && parseSymbol(pair.a.contract).base === base)) {
    return HEDGE_BUSY_TEXT;
  }
  return stoppedRunText(deps, base);
}

function closeLockText(deps: AppDeps, body: HedgeBody): string | null {
  const symbol = symbolOf(body);
  const mark = new AssetPrefsFile(deps.dataDir).marks(hedgeBook()).get(symbol);
  const closing = deps
    .engine!.store.listPairs({ activeOnly: true })
    .filter((pair) => pair.id !== body.id && pair.id.startsWith(HEDGE_CLOSE_ID) && pair.a.contract === symbol)
    .reduce((sum, pair) => sum + fx(pair.targetQty), FX_ZERO);
  const left = fxMax(FX_ZERO, (mark ? fxOf(mark.qty) : FX_ZERO) - closing);
  const asked = sizeOf(body.qty);
  return asked === null || asked > left ? hedgeSizeText(fxStr(left), parseSymbol(symbol).base) : null;
}

export function hedgeLockText(deps: AppDeps, body: HedgeBody): string | null {
  if (body.id.startsWith(HEDGE_ID)) return openLockText(deps, body);
  if (body.id.startsWith(HEDGE_CLOSE_ID)) return closeLockText(deps, body);
  return null;
}

export async function hedgeReadText(deps: AppDeps, body: HedgeBody): Promise<string | null> {
  if (!body.id.startsWith(HEDGE_ID)) return null;
  const { exchange, base } = parseSymbol(symbolOf(body));
  let positions: PositionRow[];
  try {
    const read = await deps.cache.get('positions', TTL.live, async () => (await deps.getClients().crossEx.listCrossexPositions()).body, {
      fresh: true,
    });
    positions = read.value ?? [];
  } catch {
    return HEDGE_NO_ANSWER_TEXT;
  }
  const coinSymbols = new Set(
    positions
      .map((row) => (row.symbol ?? '').toUpperCase())
      .filter((symbol) => {
        const parts = parseSymbol(symbol);
        return parts.exchange === exchange && parts.base === base;
      }),
  );
  return [...coinSymbols].some((symbol) => heldQty(positions, symbol) > 0) ? hedgeLongText(base, prettyVenue(exchange)) : null;
}

function addedMark(prev: HedgeMark | null, filled: Fx, price: string | null): HedgeMark {
  const old = prev ? fxOf(prev.qty) : FX_ZERO;
  const qty = old + filled;
  const oldAt = prev?.at;
  const at =
    price === null || (prev !== null && oldAt === undefined)
      ? null
      : fxDiv(fxMul(old, oldAt === undefined ? FX_ZERO : fxOf(oldAt)) + fxMul(filled, fx(price)), qty);
  return at === null ? { qty: numOf(qty) } : { qty: numOf(qty), at: numOf(at) };
}

function closedMark(prev: HedgeMark | null, filled: Fx): HedgeMark | null {
  if (!prev) return null;
  const left = fxOf(prev.qty) - filled;
  return left > FX_ZERO ? { ...prev, qty: numOf(left) } : null;
}

function settleHedgeDeal(store: Store, prefs: AssetPrefsFile, pairId: string): void {
  if (!isHedgeId(pairId)) return;
  const pair = store.getPair(pairId);
  if (!pair || pair.mode !== 'DONE' || prefs.hedgeDealSettled(pairId)) return;
  const filled = store
    .listOrders(pairId)
    .filter((order) => order.leg === 'A')
    .reduce((sum, order) => sum + fx(order.cumQty), FX_ZERO);
  if (filled <= FX_ZERO) return;
  const price = store.avgFillPrice(pairId, 'A');
  const opening = pairId.startsWith(HEDGE_ID);
  prefs.settleHedgeDeal(hedgeBook(), pairId, pair.a.contract, (prev) =>
    opening ? addedMark(prev, filled, price) : closedMark(prev, filled),
  );
}

export function onHedgeDealEnd(store: Store, dataDir: string, pairId: string): void {
  try {
    settleHedgeDeal(store, new AssetPrefsFile(dataDir), pairId);
  } catch (err) {
    console.error(`[hedge] could not save the hedge mark of deal ${pairId}`, err);
  }
}

export function settleEndedHedgeDeals(store: Store, dataDir: string): void {
  for (const pair of store.listPairs()) {
    if (pair.mode === 'DONE') onHedgeDealEnd(store, dataDir, pair.id);
  }
}

function liveSymbols(deps: AppDeps): Set<string> {
  const pairs = deps.engine?.store.listPairs({ activeOnly: true }) ?? [];
  return new Set(pairs.flatMap((pair) => [pair.a.contract, ...(pair.b ? [pair.b.contract] : [])]));
}

export interface MarkReadWatch {
  start(): void;
  correct(positions: readonly PositionRow[]): void;
}

export function watchMarkRead(deps: AppDeps): MarkReadWatch {
  let started: { at: number; busy: Set<string> } | null = null;
  return {
    start() {
      started = liveRuns(deps).length > 0 ? null : { at: Date.now(), busy: liveSymbols(deps) };
    },
    correct(positions) {
      if (!started || liveRuns(deps).length > 0) return;
      try {
        const prefs = new AssetPrefsFile(deps.dataDir);
        if (prefs.lastWriteAt >= started.at) return;
        const book = hedgeBook();
        const busyNow = liveSymbols(deps);
        for (const [symbol, mark] of prefs.marks(book)) {
          if (started.busy.has(symbol) || busyNow.has(symbol)) continue;
          const short = fxOf(Math.max(0, -heldQty(positions, symbol)));
          if (short >= fxOf(mark.qty)) continue;
          prefs.updateMark(book, symbol, (prev) => (prev && short > FX_ZERO ? { ...prev, qty: numOf(short) } : null));
        }
      } catch (err) {
        console.error('[hedge] could not correct the hedge marks', err);
      }
    },
  };
}
