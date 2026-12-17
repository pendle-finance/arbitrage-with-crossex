import type { AssetBorosMargin, CrossexPosition, RebalanceJob, SymbolRule } from '../../api/types';
import { fmtPctTrim, parseSymbol } from '../../lib/fmt';
import { roundToStep } from '../../lib/ticks';
import { exclusionAt, exclusionQty, perpKey, type ExclusionSlice, type Exclusions } from './assetModel';

const HEDGE_BUTTON_BELOW = 0.99;
const HEDGE_WARN_ABOVE = 1.01;
const HEDGE_VENUE_ORDER = ['GATE', 'HYPERLIQUID', 'BINANCE', 'OKX', 'LIGHTER'] as const;
export const HEDGE_DEAL_PREFIXES = ['hc-', 'hx-'] as const;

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

const sameCoin = (a: string, b: string): boolean => a.toUpperCase() === b.toUpperCase();

const numberOf = (raw: string | undefined): number | null => {
  const n = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(n) ? n : null;
};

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

export function hedgeStateOf({ coin, borosMargin, positions, exclusions }: HedgeInput): HedgeState {
  const marks = coinPositionsOf(coin, positions).flatMap(({ position, exchange, side, qty }): HedgeMark[] => {
    const saved = exclusions[perpKey(position.symbol)];
    const markQty = exclusionQty(saved);
    if (side !== 'SHORT' || markQty === null) return [];
    const size = Math.min(markQty, qty);
    const entry = numberOf(position.entryPrice);
    const at = exclusionAt(saved) ?? entry;
    if (at === null) return [];
    const markPrice = numberOf(position.markPrice);
    const margin = numberOf(position.initialMargin);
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
  const hedged = marks.reduce((sum, mark) => sum + mark.size, 0);
  const collateral = collateralOf(coin, borosMargin);
  return {
    coin,
    collateral,
    hedged,
    share: collateral !== null && collateral > 0 ? hedged / collateral : null,
    left: collateral === null ? null : Math.max(0, collateral - hedged),
    over: collateral === null ? 0 : Math.max(0, hedged - collateral),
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
  const largest = held
    .filter((p) => p.side === 'SHORT')
    .sort((a, b) => b.qty - a.qty || rank(a.exchange) - rank(b.exchange))[0];
  if (largest) return { symbol: largest.position.symbol, exchange: largest.exchange };
  const long = new Set(held.filter((p) => p.side === 'LONG').map((p) => p.exchange));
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
  | { code: 'run'; run: HedgeRun; stopped: boolean }
  | { code: 'not-read'; what: HedgeRead }
  | { code: 'no-collateral' }
  | { code: 'all-hedged' }
  | { code: 'long-everywhere'; coin: string }
  | { code: 'below-min'; exchange: string; coin: string; minSize: number };

export interface HedgeOffInput {
  watched: boolean;
  sending: boolean;
  run: HedgeRunBlock | null;
  unread: HedgeRead | null;
  state: HedgeState | null;
  venue: HedgeVenue | null;
  size: HedgeSize | null;
}

export function hedgeOffOf({ watched, sending, run, unread, state, venue, size }: HedgeOffInput): HedgeOff | null {
  if (watched) return { code: 'watched' };
  if (sending) return { code: 'sending' };
  if (run) return { code: 'run', ...run };
  if (unread) return { code: 'not-read', what: unread };
  if (!state) return { code: 'not-read', what: 'positions' };
  if (state.collateral === 0) return { code: 'no-collateral' };
  if (state.left === null) return { code: 'not-read', what: 'boros' };
  if (!(state.left > 0)) return { code: 'all-hedged' };
  if (!venue) return { code: 'long-everywhere', coin: state.coin };
  if (!size) return { code: 'not-read', what: 'rule' };
  if (size.belowMin) return { code: 'below-min', exchange: venue.exchange, coin: state.coin, minSize: size.minSize };
  return null;
}

export function addToMark(mark: Pick<HedgeMark, 'size' | 'at'> | undefined, take: number, entry: number): ExclusionSlice {
  const before = mark?.size ?? 0;
  const qty = before + take;
  return { qty, at: (before * (mark?.at ?? entry) + take * entry) / qty };
}
