import type { AssetBorosMargin, CrossexPosition, RebalanceJob, SymbolRule } from '../../api/types';
import { fieldValue, fmtPctTrim, parseSymbol } from '../../lib/fmt';
import { gateNumber } from '../../lib/liquidation';
import { roundToStep } from '../../lib/ticks';
import { exclusionAt, exclusionQty, perpKey, type ExclusionSlice, type Exclusions } from './assetModel';

const HEDGE_BUTTON_BELOW = 0.99;
const HEDGE_WARN_ABOVE = 1.01;
const HEDGE_VENUE_ORDER = ['GATE', 'HYPERLIQUID', 'BINANCE', 'OKX', 'LIGHTER'] as const;
export const HEDGE_DEAL_PREFIXES = ['hc-', 'hx-'] as const;
const QTY_DIGITS = 12;

export interface HedgeMark {
  symbol: string;
  exchange: string;
  size: number;
  positionQty: number;
  at: number;
  markPrice: number | null;
  initialMarginUsd: number | null;
  pricePnlUsd: number | null;
}

export type HedgeLevel = 'under' | 'even' | 'over';

export interface HedgeState {
  coin: string;
  collateral: number | null;
  hedged: number;
  share: number | null;
  left: number | null;
  over: number;
  level: HedgeLevel | null;
  marks: HedgeMark[];
}

export interface HedgeInput {
  coin: string;
  borosMargin: readonly AssetBorosMargin[] | null;
  positions: readonly CrossexPosition[];
  exclusions: Exclusions;
  lot?: number;
}

export interface HedgeVenue {
  symbol: string;
  exchange: string;
}

export interface HedgeSize {
  size: number;
  text: string;
  minSize: number;
  belowMin: boolean;
}

interface CoinPosition {
  position: CrossexPosition;
  exchange: string;
  side: 'LONG' | 'SHORT';
  qty: number;
}

export const sameCoin = (a: string, b: string): boolean => a.toUpperCase() === b.toUpperCase();

const cleanQty = (n: number): number => Number(fieldValue(n, QTY_DIGITS));

export function sideOf(position: CrossexPosition): 'LONG' | 'SHORT' {
  const named = position.positionSide.toUpperCase();
  return named === 'LONG' || named === 'SHORT' ? named : Number(position.positionQty) > 0 ? 'LONG' : 'SHORT';
}

function coinPositionsOf(coin: string, positions: readonly CrossexPosition[]): CoinPosition[] {
  return positions.flatMap((position) => {
    const { exchange, base } = parseSymbol(position.symbol);
    const qty = Number(position.positionQty);
    if (!sameCoin(base, coin) || !Number.isFinite(qty) || qty === 0) return [];
    return [{ position, exchange: exchange.toUpperCase(), side: sideOf(position), qty: Math.abs(qty) }];
  });
}

export function collateralOf(coin: string, borosMargin: readonly AssetBorosMargin[] | null): number | null {
  if (borosMargin === null) return null;
  let sum = 0;
  for (const row of borosMargin) {
    if (!sameCoin(row.collateral, coin)) continue;
    if (row.equityToken === undefined || !Number.isFinite(row.equityToken)) return null;
    sum += row.equityToken;
  }
  return sum;
}

function levelOf(collateral: number | null, hedged: number): HedgeLevel | null {
  if (collateral === null) return null;
  if (!(collateral > 0)) return hedged > 0 ? 'over' : null;
  const share = hedged / collateral;
  if (share < HEDGE_BUTTON_BELOW) return 'under';
  return share > HEDGE_WARN_ABOVE ? 'over' : 'even';
}

export function hedgeStateOf({ coin, borosMargin, positions, exclusions, lot = 0 }: HedgeInput): HedgeState {
  const marks = coinPositionsOf(coin, positions).flatMap(({ position, exchange, side, qty }): HedgeMark[] => {
    const saved = exclusions[perpKey(position.symbol)];
    const markQty = exclusionQty(saved);
    if (side !== 'SHORT' || markQty === null) return [];
    const size = Math.min(markQty, qty);
    const entry = gateNumber(position.entryPrice);
    const at = exclusionAt(saved) ?? entry;
    if (at === null) return [];
    const markPrice = gateNumber(position.markPrice);
    const margin = gateNumber(position.initialMargin);
    return [
      {
        symbol: position.symbol,
        exchange,
        size,
        positionQty: qty,
        at,
        markPrice,
        initialMarginUsd: margin === null ? null : (margin * size) / qty,
        pricePnlUsd: markPrice === null ? null : size * (at - markPrice),
      },
    ];
  });
  const hedged = cleanQty(marks.reduce((sum, mark) => sum + mark.size, 0));
  const read = collateralOf(coin, borosMargin);
  const collateral = read === null ? null : read > 0 && read >= lot ? read : 0;
  return {
    coin,
    collateral,
    hedged,
    share: collateral !== null && collateral > 0 ? hedged / collateral : null,
    left: collateral === null ? null : cleanQty(Math.max(0, collateral - hedged)),
    over: collateral === null ? 0 : cleanQty(Math.max(0, hedged - collateral)),
    level: levelOf(collateral, hedged),
    marks,
  };
}

export function hedgeVenueOf(
  coin: string,
  positions: readonly CrossexPosition[],
  rules: readonly SymbolRule[],
): HedgeVenue | null {
  const held = coinPositionsOf(coin, positions);
  const rank = (exchange: string): number => {
    const i = HEDGE_VENUE_ORDER.findIndex((venue) => venue === exchange);
    return i < 0 ? HEDGE_VENUE_ORDER.length : i;
  };
  const long = new Set(held.filter((p) => p.side === 'LONG').map((p) => p.exchange));
  const largest = held
    .filter((p) => p.side === 'SHORT' && !long.has(p.exchange))
    .sort((a, b) => b.qty - a.qty || rank(a.exchange) - rank(b.exchange))[0];
  if (largest) return { symbol: largest.position.symbol, exchange: largest.exchange };
  for (const exchange of HEDGE_VENUE_ORDER) {
    if (long.has(exchange)) continue;
    const rule = rules.find((r) => r.exchange.toUpperCase() === exchange && sameCoin(r.base, coin));
    if (rule) return { symbol: rule.symbol, exchange };
  }
  return null;
}

export function shareText(share: number): string {
  const fine = share < 0.01 || (share >= 0.98 && share <= 1.02);
  return fmtPctTrim(share, fine ? 1 : 0);
}

export function hedgeSizeOf(
  want: number,
  cap: number,
  rule: Pick<SymbolRule, 'lotSize' | 'minSize' | 'minNotional'>,
  priceUsd: number | null,
): HedgeSize {
  const raw = Math.min(want, cap);
  const text = roundToStep(Number.isFinite(raw) && raw > 0 ? raw : 0, rule.lotSize, 'down');
  const size = Number(text);
  const minNotional = Number(rule.minNotional);
  const byValue =
    priceUsd !== null && priceUsd > 0 && minNotional > 0
      ? Number(roundToStep(minNotional / priceUsd, rule.lotSize, 'up'))
      : 0;
  const minSize = Math.max(Number(rule.minSize) || 0, byValue);
  return { size, text, minSize, belowMin: !(size > 0) || size < minSize };
}

const isHedgeDealId = (id: string): boolean => HEDGE_DEAL_PREFIXES.some((prefix) => id.startsWith(prefix));

export function liveHedgeIdsOf(coin: string, deals: readonly { pair: { id: string; a: { contract: string } } }[]): string[] {
  return deals
    .filter(({ pair }) => isHedgeDealId(pair.id) && sameCoin(parseSymbol(pair.a.contract).base, coin))
    .map(({ pair }) => pair.id)
    .sort();
}

export type HedgeRun = 'realize' | 'delever' | 'clearDebt' | 'move';

export interface HedgeRunBlock {
  run: HedgeRun;
  stopped: boolean;
}

export type HedgeRunJob = Pick<RebalanceJob, 'status' | 'paused' | 'kind' | 'goal'> & {
  realize?: { legs: readonly { base: string }[] } | null;
  delever?: { legs: readonly { base: string }[] } | null;
};

const runOf = (job: HedgeRunJob): HedgeRun => {
  if (job.kind === 'delever') return 'delever';
  if (job.goal === 'repay') return 'clearDebt';
  return job.kind === 'realize' ? 'realize' : 'move';
};

const runBasesOf = (job: HedgeRunJob): string[] =>
  job.kind === 'delever'
    ? (job.delever?.legs ?? []).map((leg) => leg.base)
    : (job.realize?.legs ?? []).map((leg) => leg.base);

export function runBlockOf(coin: string, job: HedgeRunJob | null): HedgeRunBlock | null {
  if (!job || (job.status !== 'running' && job.status !== 'halted')) return null;
  const stopped = job.status === 'halted' && job.paused !== true;
  if (!stopped) return { run: runOf(job), stopped };
  return runBasesOf(job).some((base) => sameCoin(base, coin)) ? { run: runOf(job), stopped } : null;
}

export type HedgeRead = 'positions' | 'marks' | 'boros' | 'rule';

export type HedgeOff =
  | { code: 'watched' }
  | { code: 'sending' }
  | { code: 'closing' }
  | { code: 'run'; run: HedgeRun; stopped: boolean }
  | { code: 'not-read'; what: HedgeRead; failed: boolean }
  | { code: 'no-collateral' }
  | { code: 'all-hedged' }
  | { code: 'long-everywhere'; coin: string }
  | { code: 'below-min'; exchange: string; coin: string; minSize: number };

export interface HedgeOffInput {
  watched: boolean;
  sending: boolean;
  closing: boolean;
  run: HedgeRunBlock | null;
  unread: HedgeRead | null;
  failed: Readonly<Record<HedgeRead, boolean>>;
  state: HedgeState | null;
  venue: HedgeVenue | null;
  size: HedgeSize | null;
}

export function hedgeOffOf({ watched, sending, closing, run, unread, failed, state, venue, size }: HedgeOffInput): HedgeOff | null {
  const notRead = (what: HedgeRead): HedgeOff => ({ code: 'not-read', what, failed: failed[what] });
  if (watched) return { code: 'watched' };
  if (sending) return { code: 'sending' };
  if (closing) return { code: 'closing' };
  if (run) return { code: 'run', ...run };
  if (unread) return notRead(unread);
  if (!state) return notRead('positions');
  if (state.collateral === 0) return { code: 'no-collateral' };
  if (state.left === null) return notRead('boros');
  if (!(state.left > 0)) return { code: 'all-hedged' };
  if (!venue) return { code: 'long-everywhere', coin: state.coin };
  if (!size) return notRead('rule');
  if (size.belowMin) return { code: 'below-min', exchange: venue.exchange, coin: state.coin, minSize: size.minSize };
  return null;
}

export interface MarkedShort {
  qty: number;
  entry: number;
}

export function addToMark(
  mark: Pick<HedgeMark, 'size' | 'at'> | undefined,
  take: number,
  short: MarkedShort,
  lotSize: string,
): ExclusionSlice | null {
  const before = mark?.size ?? 0;
  const qty = Number(roundToStep(before + take, lotSize, 'down'));
  const added = qty - before;
  if (!(added > 0)) return null;
  const rest = short.qty - before;
  const restAt = mark && rest >= added ? (short.qty * short.entry - before * mark.at) / rest : short.entry;
  const at = Number.isFinite(restAt) && restAt > 0 ? restAt : short.entry;
  return { qty, at: (before * (mark?.at ?? at) + added * at) / qty };
}
