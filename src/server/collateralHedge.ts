import { prettyVenue } from '../../web/src/lib/fmt';
import { CoreError } from '../core/errors';
import { parseSymbol } from '../core/numbers';
import { heldQty } from '../core/orders';
import type { DealRequest } from '../engine/create';
import type { Store } from '../engine/db';
import { fx, fxDiv, fxMax, fxMin, fxMul, fxStr, FX_ZERO, type Fx } from '../engine/fx';
import type { PairRow } from '../engine/types';
import type { AppDeps } from './app';
import { AssetPrefsFile, type HedgeMark } from './assetPrefs';
import { TTL } from './cache';
import { liveRuns, rebalanceSymbolsOf } from './runLocks';
import { currentBorosLogin } from './sharing/service';
import { bookKeyOf } from './sharing/snapshot';

export const HEDGE_ID = 'hc-';
export const HEDGE_CLOSE_ID = 'hx-';

export const HEDGE_BUSY_TEXT = 'A hedge is already being sent. Wait for it to finish.';
export const HEDGE_CLOSING_TEXT = 'A hedge is being closed. Wait for it to finish.';
export const HEDGE_NO_ANSWER_TEXT = 'Gate CrossEx did not answer. Nothing was sent.';
export const HEDGE_SAVE_TEXT = 'The app could not save the last hedge. Nothing was sent.';
export const MARK_QUIET_MS = 15_000;
const bootAt = Date.now();
const hedgeLongText = (coin: string, venue: string): string => `${coin} is long on ${venue} now. Nothing was sent.`;
const hedgedText = (qty: string, coin: string): string => `${qty} ${coin} is already hedged. Nothing was sent.`;
const hedgeSizeText = (qty: string, coin: string): string => `The hedge is ${qty} ${coin} now. Nothing was sent.`;
const runUnfinishedText = (run: string): string => `${run} has not finished. Finish or abandon it first.`;

const HEDGE_SHAPE_TEXT = 'A hedge is one market sell with the collateral it hedges, and a hedge close one reduce-only market buy with a size.';

type PositionRow = { symbol?: string; positionQty?: string; positionSide?: string };

type HedgeBody = Pick<DealRequest, 'id' | 'a' | 'b' | 'qty' | 'execution'> & { collateral?: string };

const idStarts = (id: unknown, prefix: string): boolean => typeof id === 'string' && id.startsWith(prefix);

const isHedgeId = (id: unknown): boolean => idStarts(id, HEDGE_ID) || idStarts(id, HEDGE_CLOSE_ID);

const fxOf = (n: number): Fx => fx(/^-?\d+(\.\d{1,12})?$/.test(String(n)) ? String(n) : n.toFixed(12));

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
    (leg.reduceOnly === true) === !opening &&
    (!opening || sizeOf(body.collateral) !== null);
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

const preparing = new Set<{ id: string; base: string }>();

export function holdHedge(body: HedgeBody): () => void {
  if (!isHedgeId(body?.id)) return () => undefined;
  assertHedgeShape(body);
  const entry = { id: body.id, base: parseSymbol(symbolOf(body)).base };
  preparing.add(entry);
  return () => void preparing.delete(entry);
}

function otherHedgeText(deps: AppDeps, body: HedgeBody): string | null {
  const { base } = parseSymbol(symbolOf(body));
  const live = deps.engine!.store.listPairs({ activeOnly: true }).map((pair) => ({ id: pair.id, base: parseSymbol(pair.a.contract).base }));
  const others = [...live, ...preparing].filter((deal) => deal.id !== body.id && deal.base === base);
  if (others.some((deal) => deal.id.startsWith(HEDGE_ID))) return HEDGE_BUSY_TEXT;
  return body.id.startsWith(HEDGE_ID) && others.some((deal) => deal.id.startsWith(HEDGE_CLOSE_ID)) ? HEDGE_CLOSING_TEXT : null;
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
  if (!isHedgeId(body.id)) return null;
  if (!settleEndedHedgeDeals(deps.engine!.store, deps.dataDir, true)) return HEDGE_SAVE_TEXT;
  const other = otherHedgeText(deps, body);
  if (other) return other;
  return body.id.startsWith(HEDGE_ID) ? stoppedRunText(deps, parseSymbol(symbolOf(body)).base) : closeLockText(deps, body);
}

export async function hedgeReadText(deps: AppDeps, body: HedgeBody): Promise<string | null> {
  if (!idStarts(body.id, HEDGE_ID)) return null;
  const { exchange, base } = parseSymbol(symbolOf(body));
  let positions: PositionRow[];
  try {
    const read = await deps.cache.get('positions', TTL.live, async () => (await deps.getClients().crossEx.listCrossexPositions()).body, {
      fresh: true,
    });
    if (!Array.isArray(read.value)) return HEDGE_NO_ANSWER_TEXT;
    positions = read.value;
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
  if ([...coinSymbols].some((symbol) => heldQty(positions, symbol) > 0)) return hedgeLongText(base, prettyVenue(exchange));
  const prefs = new AssetPrefsFile(deps.dataDir);
  const quietSince = Date.now() - MARK_QUIET_MS;
  const book = hedgeBook();
  const marks = prefs.marks(book);
  const hedged = [...marks]
    .filter(([symbol]) => parseSymbol(symbol).base === base && heldQty(positions, symbol) <= 0)
    .reduce((sum, [symbol, mark]) => {
      const marked = fxOf(mark.qty);
      return sum + (prefs.touchedAt(symbol) > quietSince ? marked : fxMin(marked, fxOf(-heldQty(positions, symbol))));
    }, FX_ZERO);
  const most = fxMul(sizeOf(body.collateral) ?? FX_ZERO, fx('1.01'));
  if (hedged + (sizeOf(body.qty) ?? FX_ZERO) > most) return hedgedText(fxStr(hedged), base);
  // Settlement must average the new fill with the same live quantity used for admission.
  const symbol = symbolOf(body);
  const mark = marks.get(symbol);
  const short = Math.max(0, -heldQty(positions, symbol));
  if (mark && prefs.touchedAt(symbol) <= quietSince && short < mark.qty) {
    try {
      prefs.updateMark(book, symbol, () => short > 0 ? { ...mark, qty: short } : null);
    } catch {
      return HEDGE_SAVE_TEXT;
    }
  }
  return null;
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

function settleHedgeDeal(store: Store, prefs: AssetPrefsFile, pair: PairRow): void {
  const filled = store
    .listOrders(pair.id)
    .filter((order) => order.leg === 'A')
    .reduce((sum, order) => sum + fx(order.cumQty), FX_ZERO);
  const price = store.avgFillPrice(pair.id, 'A');
  const opening = pair.id.startsWith(HEDGE_ID);
  prefs.settleHedgeDeal(hedgeBook(), pair.id, pair.a.contract, (prev) => {
    if (filled <= FX_ZERO) return prev;
    return opening ? addedMark(prev, filled, price) : closedMark(prev, filled);
  });
}

export function settleEndedHedgeDeals(store: Store, dataDir: string, keepFile = false): boolean {
  try {
    const prefs = new AssetPrefsFile(dataDir);
    const settled = prefs.settledHedgeDeals();
    const ended = store.listPairs().filter((pair) => pair.mode === 'DONE' && isHedgeId(pair.id) && !settled?.has(pair.id));
    if (settled !== null) for (const pair of ended) settleHedgeDeal(store, prefs, pair);
    else if (keepFile || ended.length > 0) prefs.recordHedgeDeals(hedgeBook(), ended.map((pair) => pair.id));
    return true;
  } catch (err) {
    console.error('[hedge] could not save the hedge marks', err);
    return false;
  }
}

export function onHedgeDealEnd(store: Store, dataDir: string, pairId: string): void {
  const pair = store.getPair(pairId);
  if (pair) new AssetPrefsFile(dataDir).touch([pair.a.contract, ...(pair.b ? [pair.b.contract] : [])]);
  if (isHedgeId(pairId)) settleEndedHedgeDeals(store, dataDir);
}

const anyLive = (deps: AppDeps): boolean =>
  liveRuns(deps).length > 0 || (deps.engine?.store.listPairs({ activeOnly: true }).length ?? 0) > 0;

interface MarkReadWatch {
  start(): void;
  correct(positions: readonly PositionRow[]): void;
}

export function watchMarkRead(deps: AppDeps): MarkReadWatch {
  let startedAt: number | null = null;
  return {
    start() {
      startedAt = anyLive(deps) ? null : Date.now();
    },
    correct(positions) {
      if (startedAt === null || anyLive(deps)) return;
      const quietSince = startedAt - MARK_QUIET_MS;
      if (quietSince < bootAt) return;
      try {
        const prefs = new AssetPrefsFile(deps.dataDir);
        const book = hedgeBook();
        for (const [symbol, mark] of prefs.marks(book)) {
          if (prefs.touchedAt(symbol) > quietSince) continue;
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
