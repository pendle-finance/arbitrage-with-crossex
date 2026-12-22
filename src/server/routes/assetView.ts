/**
 * GET /api/asset-view/:address — the ASSET-GROUPED tracking view.
 *
 * No strategies, no enrollment, no maturity lifecycle: every leg (perp and
 * Boros) is grouped by its underlying asset (ETH, BTC, …) and the numbers are
 * LIFETIME sums since a caller-chosen start instant, taken from the venues'
 * own records:
 *
 *  - Open perps: the live positions feed — upnl / cumulative fundingFee /
 *    fee / initialMargin are all venue-reported for the current position.
 *  - Closed perps: /crossex/history_positions — the venue reports each closed
 *    position's whole-lifetime closedPnl, fundingFee and fee directly.
 *  - Boros (open AND closed, uniformly): the per-settlement event ledger plus
 *    the per-market fill feed, both timestamped, summed per market since the
 *    start instant. The live zones feed adds the open legs' MtM and IM.
 *
 * Double-count guard: a Boros OPEN leg's cumulative `rateSettlementPnl` and
 * the settlement-events sums cover the same flows. The per-leg figure is
 * returned for display only; PnL totals must be built from `borosHistory`
 * (which also covers closed/matured positions) — never from both.
 *
 * Coverage honesty (same doctrine as the strategy feed): every history source
 * reports how far back it actually read. A window older than what a venue
 * still serves comes back flagged, never silently zeroed.
 */
import type { FastifyInstance } from 'fastify';
import {
  createRequestPacer,
  fetchBorosCollaterals,
  fetchBorosIndicators,
  fetchBorosMarketsByIds,
  fetchBorosMarkets,
  fetchBorosTransactions,
  settlementWindow,
  syncSettlementLedger,
  type BorosSettlementLedger,
  decodeMarketAcc,
  norm18,
  readSettlementHead,
  resolveBorosFetch,
  resolveCollateralPricesUsd,
  BOROS_TOKEN_SYMBOLS,
  type BorosMarket,
  type BorosTxn,
  type FetchLike,
} from '../../core/boros/client';
import {
  borosCashToLiquidationRate,
  borosHealthFactor,
  borosSuggestedLiquidationApr,
} from '../../core/boros/opportunities';
import { normalizeVenue, type PerpPositionLike } from '../../core/boros/venue';
import { isSupportedCoin, SUPPORTED_COINS } from '../../core/coins';
import { convertFill } from '../../core/convert';
import { fetchBybitLastFunding } from '../../core/estimate/books';
import { classifyGateError, CoreError } from '../../core/errors';
import { rememberMarks } from '../../core/marks';
import { isQuoteTwin, parseSymbol } from '../../core/numbers';
import type { AppDeps } from '../app';
import { TTL } from '../cache';
import { jobIdOf } from '../rebalanceJob';
import { currentRebateClient, loggedInRoot } from '../borosRebate';
import { AssetPrefsFile, bookKeyOf, type ExclusionEntry } from '../assetPrefs';
import { MATURITY_GRACE_SEC, unhedgedFunding, venueFunding, type UnhedgedFunding } from '../unhedgedFunding';
import { POOLS } from '../../core/rebalance/plan';
import { GATE_HISTORY_FLOOR_MS, INTEREST_MAX_PAGES, INTEREST_PAGE_SIZE } from '../interestLedger';
import { LedgerStore } from '../ledgerStore';
import { earliestCountedOpenMs, heldOtherCoins, TrackingStartFile } from '../trackingStart';

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** Boros allows 200 computing units per IP per minute, measured against its live rate-limit headers on 2026-09-21. */
export const BOROS_LIVE_TTL_MS = 60_000;

// The venue pages newest-first at up to 1,000 rows; 100 pages is the same
// ceiling the persisted interest ledger uses. With `from` set to the window
// start (or Gate's 2025-01-01 floor for all time) the read covers the whole
// window instead of the last 2,000 hourly rows.
const PAGE_LIMIT = INTEREST_PAGE_SIZE;
const MAX_PAGES = INTEREST_MAX_PAGES;

const SECONDS_PER_YEAR = 365 * 24 * 3600;
/** The window a perp's trailing funding rate is averaged over. */
const TRAILING_FUNDING_SEC = 7 * 24 * 3600;
/** Hours of 7-day averages to read: past the last settlement of a venue that
 * settles every 8 hours. */
const FUNDING_7D_POINTS_SEC = 9 * 3600;
/** Younger than this, a position has no funding history worth annualising:
 * a venue that pays every 8 hours has settled at most twice. */
const MIN_TRAILING_FUNDING_SEC = 24 * 3600;

const excludedShare = (entry: ExclusionEntry | undefined, size: number): number => {
  if (entry === undefined) return 0;
  if (entry === 'all') return 1;
  return size > 0 ? Math.min(1, (typeof entry === 'object' ? entry.qty : entry) / size) : 0;
};

const fin = (v: string | number | undefined | null): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const epochToSec = (n: number): number => (n < 1e12 ? Math.floor(n) : Math.floor(n / 1000));

const oldestOf = (rows: ReadonlyArray<{ sec: number }>): number => rows.reduce((min, r) => Math.min(min, r.sec), Infinity);

/** A venue's longs-pay rate as this side receives it. */
const signedFor = (side: 'LONG' | 'SHORT', rate: number | null): number | null => (rate === null || side === 'SHORT' ? rate : -rate);

// ---------------------------------------------------------------------------
// Response shape (mirrored in web/src/api/types.ts)
// ---------------------------------------------------------------------------

export interface AssetPerpOpenOut {
  symbol: string;
  venue: string;
  side: 'LONG' | 'SHORT';
  /** |qty| in the base coin. */
  qty: number;
  notionalUsd: number;
  entryPrice: number;
  markPrice: number;
  leverage: number;
  upnlUsd: number;
  /** Venue-reported cumulative funding for the CURRENT position (signed,
   * positive = received). Whole position lifetime — not windowed to `since`. */
  fundingUsd: number;
  /** Cumulative trading fees, positive cost. */
  feesUsd: number;
  imUsd: number;
  openedAt: number | null;
  quoteTwin: boolean;
  held: AssetPerpHeldOut | null;
  /** The venue's last settled funding rate, signed for this position (+ = received).
   * Null when neither a Boros market nor the venue tells it. */
  fundingAprLast: number | null;
  /** The part of this venue's perps with no Boros position behind it. Null
   * when all of it is covered, or when its history could not be read. */
  unhedged: UnhedgedFunding | null;
}

export interface AssetPerpHeldOut {
  sinceSec: number;
  bookedUsd: number;
  /** Fees of the closed positions this one continues, after a Realize. */
  feesUsd: number;
}

/** Closed positions since `since`, aggregated per symbol. Whole-lifetime
 * venue numbers per position; a position closed after `since` but opened
 * before it counts in full (documented approximation of the start date). */
export interface AssetPerpClosedRowOut {
  closedAt: number | null;
  qty: number;
  openPx: number;
  closePx: number;
  priceUsd: number;
  fundingUsd: number;
  feesUsd: number;
  /** COMPLETE_CLOSED = the position ended (a later reopen is a NEW id, with
   * its own books); anything else is a partial slice of a live id. */
  complete: boolean;
  /** Funding/fees booked on the surviving open row (same position id). */
  dedupedIntoOpen: boolean;
}

export interface AssetPerpClosedOut {
  symbol: string;
  venue: string;
  closedPnlUsd: number;
  fundingUsd: number;
  feesUsd: number;
  count: number;
  lastClosedAt: number | null;
  /** True when this batch's funding/fees were zeroed because the SURVIVING
   * open position's cumulatives already carry them (split-position dedupe) —
   * the close wasn't free, its costs are just booked on the open row. */
  dedupedIntoOpen?: boolean;
  /** The individual closed rows (newest first, capped) — feeds the
   * completed-history section. */
  rows: AssetPerpClosedRowOut[];
}

export interface AssetBorosOpenOut {
  marketId: number;
  venue: string;
  spreadVenues: [string, string] | null;
  maturity: number;
  collateral: string;
  /** LONG = pays fixed, receives floating (hedges a LONG perp's funding). */
  side: 'LONG' | 'SHORT';
  /** |notionalSize| in the collateral token. */
  sizeToken: number;
  notionalUsd: number;
  entryApr: number | null;
  markApr: number;
  floatingApr: number;
  /** The mark rate at which the venue liquidates this leg, as it reports it
   * (a rate, unscaled). Null when the venue reports none. */
  liquidationApr: number | null;
  /** The liquidation rate the terminal suggests: 5% APR past the mark
   * (borosSuggestedLiquidationApr). A suggestion only. */
  suggestedLiquidationApr: number | null;
  /** USD of margin that moves `liquidationApr` out to the suggested rate; 0
   * when it is already there. Null when either rate is unknown. */
  toSuggestedUsd: number | null;
  /** The same top-up in the collateral token: what the trader deposits. */
  toSuggestedToken: number | null;
  /** The margin account this position draws on: the collateral's cross
   * account, or its own isolated one. Cash added to a cross account backs
   * every position on it at once. */
  marginMode: 'cross' | 'isolated';
  /** Cumulative settlement of the CURRENT position, net of settle fees.
   * DISPLAY ONLY — totals come from borosHistory (see the double-count
   * guard in the header). */
  settleUsd: number;
  /** Mark value of the remaining rate stream (excluded from headline PnL). */
  mtmUsd: number;
  imUsd: number;
  /**
   * The market's settlement fee as an APR fraction, charged on notional
   * every settlement until maturity.
   *
   * Unlike a trade fee this is UNAVOIDABLE — it accrues however the
   * position was entered and however it is rolled — so the client nets it
   * out of the locked rate rather than listing it as a cost. Mirrors what
   * the opportunities feed already charges at entry.
   */
  settleFeeApr: number;
}

/** Per-market history sums since `since` — covers open, closed and matured
 * positions uniformly (settlements and fills are account-level events). */
export interface AssetBorosHistoryOut {
  marketId: number;
  venue: string;
  spreadVenues: [string, string] | null;
  maturity: number;
  /** Σ settlement amounts, net of per-settlement fees (the venue reports net). */
  settleUsd: number;
  /** The fees inside that net, positive cost (display; do not re-subtract). */
  settleFeeUsd: number;
  /** Σ CrossEx settlement-fee rebate the backend attributed to this market's
   * settlements inside the window — a positive credit ADDED BACK to PnL, never
   * a re-netting. 0 when the account is not rebated. */
  rebateUsd: number;
  /** Σ realized trade PnL, net of trade fees. */
  tradePnlUsd: number;
  /** The trade fees inside that net, positive cost (display; do not re-subtract). */
  tradeFeeUsd: number;
  /** Largest |position| seen at any settlement in the window — the leg's
   * notional footprint (token units / USD at today's price). */
  peakSizeToken: number;
  peakNotionalUsd: number;
  /** Earliest settlement/trade seen in the window — a proxy for when the
   * leg opened (settlements are hourly, so at most an hour late; clipped
   * to the window start when a start date is set). 0 = no events. */
  firstEventSec: number;
  /**
   * The fixed rate the position was LOCKED at: the size-weighted average of
   * its opening fills' traded rates (fills that grew the position), replayed
   * from the fill feed. Survives maturity and closure — the chain's own
   * position record does not — so a finished leg can still be judged by
   * the rate it locked. Null when no opening fill is in the window.
   */
  entryApr: number | null;
  /** Side of the position those fills built (sign of the post-fill size). */
  side: 'LONG' | 'SHORT' | null;
}

/**
 * One Boros margin bucket — the cross bucket of a collateral token, or one
 * isolated position's bucket. Built for every bucket that holds anything, not
 * gated on a live position or a USD price, so the account's margin is visible
 * even when a bucket only holds collateral. USD fields are null when the
 * collateral token has no live price; health is price-independent either way.
 */
export interface AssetBorosMarginOut {
  tokenId: number;
  collateral: string;
  isCross: boolean;
  /** The market an isolated bucket backs; absent for the cross bucket. */
  marketId?: number;
  accountMarketId?: number;
  /** equity / maintenance margin; above 1 is safe. Null when nothing is at
   * risk (no maintenance margin posted). */
  healthFactor: number | null;
  /** Free collateral in the bucket's token. */
  availableToken: number;
  /** The account's value in its token (the USD figures need a price). */
  equityToken: number;
  availableUsd: number | null;
  equityUsd: number | null;
  maintMarginUsd: number | null;
  /** An isolated bucket's market venue and coin, for naming it. */
  marketVenue?: string;
  marketBase?: string;
}

export interface AssetGroupOut {
  base: string;
  supported: boolean;
  /** USD price of the underlying (0 = no live market to price it from). */
  priceUsd: number;
  /** Earliest activity instant that entered THIS asset's sums (APR clock). */
  earliestSec: number | null;
  /** Each held venue's 7-day average funding rate, longs-pay sign. A venue is
   * absent when its average is not known. */
  fundingApr7d: Record<string, number>;
  perpOpen: AssetPerpOpenOut[];
  perpClosed: AssetPerpClosedOut[];
  borosOpen: AssetBorosOpenOut[];
  borosHistory: AssetBorosHistoryOut[];
}

export interface AssetViewOut {
  sinceSec: number;
  nowSec: number;
  defaultSinceSec: number | null;
  assets: AssetGroupOut[];
  /** One row per Boros margin bucket (cross + each isolated). Absent only on
   * an older server; empty when the account holds no Boros collateral. */
  borosMargin?: AssetBorosMarginOut[];
  supportedCoins: string[];
  /** Earliest activity instant that entered any sum (unix sec) — the APR
   * clock floor; null when nothing was found at all. */
  earliestSec: number | null;
  coverage: {
    /** Oldest settlement row read when the page cap was hit; 0 = complete. */
    settlementsFromSec: number;
    /** Oldest closed-position row read when the page cap was hit; 0 = complete. */
    perpClosedFromSec: number;
    borosTxnsComplete: boolean;
    backfilling: boolean;
  };
  /** Margin-borrow interest the CrossEx account paid inside the window.
   * ACCOUNT-level: the venue books it per liability coin, not per market,
   * so it belongs to the total and not to any one asset's card. Stable
   * liabilities count 1:1 in USD; any other coin is listed in `byCoin`
   * but left out of `paidUsd` (no price here). */
  interest: {
    paidUsd: number;
    byCoin: Record<string, number>;
    /** Oldest interest row read when the page cap was hit; 0 = complete. */
    coversFromSec: number;
    /** False when the venue call failed — the total is then missing it. */
    available: boolean;
  };
  convertLoss: {
    lossUsd: number;
    count: number;
    coversFromSec: number;
    available: boolean;
  };
  warnings: string[];
  unpricedZones?: number;
  unlistedBoros?: number;
  perpAvailable?: boolean;
  reads?: AssetViewReads;
}

export interface AssetViewReads {
  positions: number | null;
  closedPositions: number | null;
  fundingWindow: number | null;
  feesWindow: number | null;
  interest: number | null;
  convertLoss: number | null;
  borosMarkets: number | null;
  borosCollaterals: number | null;
}

// ---------------------------------------------------------------------------

/** Structural subset of the SDK's CrossexMarginInterestRecord. */
interface InterestRecordLike {
  interest?: string;
  liabilityCoin?: string;
  createTime?: string;
}

export const STABLE_COIN_RE = /^(USDT|USDC|USD1|FDUSD|DAI|USDE|USD)$/i;

/** Every interest row, newest first, windowed by its own timestamp AFTER the
 * fetch — the same rule as the closed-positions walk, so a window boundary
 * cannot be mis-applied by the venue's own `from` semantics. */
async function fetchInterestPaid(
  deps: AppDeps,
  sinceSec: number,
): Promise<{ paidUsd: number; byCoin: Record<string, number>; coversFromSec: number }> {
  const rows: InterestRecordLike[] = [];
  let capped = false;
  const from = Math.max(sinceSec * 1000, GATE_HISTORY_FLOOR_MS);
  const to = Date.now();
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const { body } = await deps.getClients().crossEx.listCrossexHistoryMarginInterests({
      from,
      to,
      page,
      limit: PAGE_LIMIT,
    });
    const batch = body as InterestRecordLike[];
    rows.push(...batch);
    if (batch.length < PAGE_LIMIT) break;
    if (page === MAX_PAGES) capped = true;
  }
  const byCoin: Record<string, number> = {};
  let paidUsd = 0;
  let oldest = Number.POSITIVE_INFINITY;
  for (const r of rows) {
    const t = fin(r.createTime);
    const sec = t > 0 ? epochToSec(t) : 0;
    if (sec > 0) oldest = Math.min(oldest, sec);
    if (sec < sinceSec) continue;
    const amt = fin(r.interest);
    if (!(amt > 0)) continue;
    const coin = (r.liabilityCoin ?? '?').toUpperCase();
    byCoin[coin] = (byCoin[coin] ?? 0) + amt;
    if (STABLE_COIN_RE.test(coin)) paidUsd += amt;
  }
  return { paidUsd, byCoin, coversFromSec: capped && Number.isFinite(oldest) ? oldest : 0 };
}

interface TradeLike {
  symbol?: string;
  side?: string;
  qty?: string;
  price?: string;
  createTime?: string;
}

const CONVERT_SYMBOLS = POOLS.filter((p) => p !== 'CROSSEX').flatMap((venue) => [
  `${venue}_CONVERT_USDT_USDC`,
  `${venue}_CONVERT_USDC_USDT`,
]);

async function fetchConvertLoss(
  deps: AppDeps,
  sinceSec: number,
): Promise<{ lossUsd: number; count: number; coversFromSec: number; skipped: string[] }> {
  const from = Math.max(sinceSec * 1000, GATE_HISTORY_FLOOR_MS);
  const to = Date.now();
  let lossUsd = 0;
  let count = 0;
  let coversFromSec = 0;
  const skipped = new Set<string>();
  for (const symbol of CONVERT_SYMBOLS) {
    let capped = false;
    let oldest = Number.POSITIVE_INFINITY;
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const { body } = await deps.getClients().crossEx.listCrossexHistoryTrades({
        symbol,
        from,
        to,
        page,
        limit: PAGE_LIMIT,
      });
      const batch = body as TradeLike[];
      for (const r of batch) {
        const t = fin(r.createTime);
        const sec = t > 0 ? epochToSec(t) : 0;
        if (sec > 0) oldest = Math.min(oldest, sec);
        if (sec < sinceSec || String(r.symbol ?? '').toUpperCase() !== symbol) continue;
        const fill = convertFill(symbol, r.side, r.qty, r.price);
        if (!fill) {
          skipped.add(symbol);
          continue;
        }
        lossUsd += fill.costUsd;
        count += 1;
      }
      if (batch.length < PAGE_LIMIT) break;
      if (page === MAX_PAGES) capped = true;
    }
    if (capped && Number.isFinite(oldest)) coversFromSec = Math.max(coversFromSec, oldest);
  }
  return { lossUsd, count, coversFromSec, skipped: [...skipped] };
}

/** Structural subset of the SDK's CrossexHistoricalPosition. */
interface HistoryPositionLike {
  symbol?: string;
  positionId?: string;
  closedType?: string;
  positionSide?: string;
  closedPnl?: string;
  fundingFee?: string;
  fee?: string;
  liqFee?: string;
  openAvgPrice?: string;
  closedAvgPrice?: string;
  closedQty?: string;
  createTime?: string;
  updateTime?: string;
  userId?: string;
}

const oldestSec = (rows: HistoryPositionLike[]): number => {
  let oldest = Number.POSITIVE_INFINITY;
  for (const r of rows) {
    const t = fin(r.updateTime);
    if (t > 0) oldest = Math.min(oldest, epochToSec(t));
  }
  return oldest;
};

const REOPEN_GAP_SEC = 600;
const CLOCK_SKEW_SEC = 60;

interface CloseWindow {
  fromSec: number;
  toSec: number;
}

export function closeAndReopenWindows(
  legs: readonly { dealId: string; contract: string; reduceOnly: boolean; createdAt: number; resolvedAt: number | null }[],
  nowSec: number,
): Map<string, CloseWindow[]> {
  const opens = new Map<string, number[]>();
  for (const leg of legs) {
    const job = jobIdOf(leg.dealId);
    if (job === null || leg.reduceOnly) continue;
    const key = `${job} ${leg.contract}`;
    opens.set(key, [...(opens.get(key) ?? []), epochToSec(leg.createdAt)]);
  }
  const out = new Map<string, CloseWindow[]>();
  for (const leg of legs) {
    const job = jobIdOf(leg.dealId);
    if (job === null || !leg.reduceOnly) continue;
    const toSec = leg.resolvedAt === null ? nowSec : epochToSec(leg.resolvedAt);
    if (!(opens.get(`${job} ${leg.contract}`) ?? []).some((t) => t >= toSec - CLOCK_SKEW_SEC && t <= toSec + REOPEN_GAP_SEC)) continue;
    const windows = out.get(leg.contract) ?? [];
    windows.push({ fromSec: epochToSec(leg.createdAt), toSec });
    out.set(leg.contract, windows);
  }
  return out;
}

function heldOf(
  rows: readonly HistoryPositionLike[],
  symbol: string,
  side: 'LONG' | 'SHORT',
  openedAt: number | null,
  closes: readonly CloseWindow[],
  windowFromSec: number,
): AssetPerpHeldOut | null {
  if (openedAt === null) return null;
  const mine = rows.flatMap((r) => {
    const rowSide = (r.positionSide ?? '').toUpperCase();
    const closedAt = fin(r.updateTime) > 0 ? epochToSec(fin(r.updateTime)) : null;
    if (r.symbol !== symbol || closedAt === null || ((rowSide === 'LONG' || rowSide === 'SHORT') && rowSide !== side)) return [];
    return [{ closedAt, openedAt: fin(r.createTime) > 0 ? epochToSec(fin(r.createTime)) : null, pnl: fin(r.closedPnl), fee: Math.abs(fin(r.fee)) }];
  });
  const byReopen = (closedAt: number): boolean => closes.some((w) => closedAt >= w.fromSec - CLOCK_SKEW_SEC && closedAt <= w.toSec + CLOCK_SKEW_SEC);
  let sinceSec = openedAt;
  for (;;) {
    const before = mine.flatMap((r) =>
      r.openedAt !== null && r.openedAt < sinceSec && r.closedAt >= sinceSec - REOPEN_GAP_SEC && byReopen(r.closedAt) ? [r.openedAt] : [],
    );
    if (before.length === 0) break;
    sinceSec = Math.min(...before);
  }
  const continued = mine.filter(
    (r) => r.openedAt !== null && r.openedAt >= sinceSec && r.openedAt < openedAt && r.closedAt >= windowFromSec,
  );
  return {
    sinceSec,
    bookedUsd: mine.reduce((s, r) => (r.closedAt >= sinceSec ? s + r.pnl : s), 0),
    feesUsd: continued.reduce((s, r) => s + r.fee, 0),
  };
}

async function fetchClosedPositions(
  deps: AppDeps,
): Promise<{ rows: HistoryPositionLike[]; coversFromSec: number }> {
  const rows: HistoryPositionLike[] = [];
  let capped = false;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    // ⚠ NO `from` here: the venue filters that parameter by the position's
    // OPEN time, so a window starting mid-life dropped the very closed row
    // whose realized price PnL offsets the surviving legs' uPnL (an Aug-24
    // window lost the Jul-31-opened +\$831k close and reported −\$829k).
    // The route already windows by CLOSE time (updateTime) after the fetch.
    const { body } = await deps.getClients().crossEx.listCrossexHistoryPositions({
      page,
      limit: PAGE_LIMIT,
    });
    const batch = body as HistoryPositionLike[];
    rows.push(...batch);
    if (batch.length < PAGE_LIMIT) break;
    if (page === MAX_PAGES) capped = true;
  }
  const oldest = oldestSec(rows);
  return { rows, coversFromSec: capped && Number.isFinite(oldest) ? oldest : 0 };
}

export interface AssetViewParams {
  address: string;
  requestedSinceSec: number | null;
  legSince: Map<number, number>;
  fresh: boolean;
  /** Re-read only the live Gate position reads (after a trade ends). The
   * Boros history reads share a 30-a-minute pacer; forcing them fresh on
   * every post-trade refresh queued the view for minutes. */
  freshLive?: boolean;
}

/**
 * Boros margin per bucket: one row for the cross bucket and each isolated
 * bucket that holds anything. Health (equity / maintenance) is unitless, so
 * it survives an unpriced token; only the USD columns go null there. Not
 * gated on open positions — a bucket holding only collateral is still a row.
 * Shared by the asset view and the light `/boros/margin` read.
 */
export function borosMarginOf(
  zones: Awaited<ReturnType<typeof fetchBorosCollaterals>>,
  markets: BorosMarket[],
): AssetBorosMarginOut[] {
  const prices = resolveCollateralPricesUsd(markets);
  const tokenPrice = (tokenId: number): number | null => prices.get(tokenId) ?? null;
  const marketById = new Map(markets.map((m) => [m.marketId, m]));
  const borosMargin: AssetBorosMarginOut[] = [];
  for (const zone of zones) {
    const px = tokenPrice(zone.tokenId);
    const collateral = BOROS_TOKEN_SYMBOLS[zone.tokenId] ?? `token${zone.tokenId}`;
    const buckets: Array<{ group: (typeof zone.isolated)[number]; isCross: boolean }> = [
      ...(zone.cross ? [{ group: zone.cross, isCross: true }] : []),
      ...zone.isolated.map((group) => ({ group, isCross: false })),
    ];
    for (const { group, isCross } of buckets) {
      const equityToken = norm18(group.netBalance);
      const holdsPosition = group.marketPositions.some((p) => norm18(p.notionalSize) !== 0);
      if (equityToken === 0 && !holdsPosition) continue;
      const maintToken = group.marketPositions.reduce((s, p) => s + norm18(p.maintMargin), 0);
      const usedToken = group.marketPositions.reduce(
        (s, p) => s + norm18(p.positionInitialMargin ?? p.initialMargin),
        0,
      );
      // The venue's own free-margin figure when present (borosPair readAccount
      // trusts it the same way); else netBalance minus committed margin.
      const availableToken =
        group.availableInitialMargin !== undefined
          ? norm18(group.availableInitialMargin)
          : equityToken - usedToken;
      const marketId = isCross ? undefined : group.marketPositions[0]?.marketId;
      const market = marketId !== undefined ? marketById.get(marketId) : undefined;
      const accountMarketId = isCross ? undefined : decodeMarketAcc(group.marketAcc)?.marketId;
      borosMargin.push({
        tokenId: zone.tokenId,
        collateral,
        isCross,
        ...(marketId !== undefined ? { marketId } : {}),
        ...(accountMarketId !== undefined ? { accountMarketId } : {}),
        ...(market ? { marketVenue: market.venue, marketBase: market.base } : {}),
        healthFactor: borosHealthFactor(equityToken, maintToken),
        availableToken,
        equityToken,
        availableUsd: px === null ? null : availableToken * px,
        equityUsd: px === null ? null : equityToken * px,
        maintMarginUsd: px === null ? null : maintToken * px,
      });
    }
  }
  return borosMargin;
}

export function createAssetViewBuilder(deps: AppDeps) {
  // Last synced ledger per address — the next sync reads only rows newer than its head.
  const settlementLedgers = new Map<string, BorosSettlementLedger>();
  const backfills = new Set<string>();
  const lastFills = new Map<string, { txns: BorosTxn[]; complete: boolean }>();
  const ledgerStore = new LedgerStore(deps.dataDir);
  const trackingStart = new TrackingStartFile(deps.dataDir);
  const prefs = new AssetPrefsFile(deps.dataDir);
  const pace = createRequestPacer({
    perMinute: 30,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  const fetchImpl: FetchLike = resolveBorosFetch(deps.borosFetch);

  const keepLedger = (
    address: string,
    prev: BorosSettlementLedger | undefined,
    next: BorosSettlementLedger,
  ): void => {
    settlementLedgers.set(address, next);
    const unchanged =
      prev !== undefined &&
      prev.coversFromSec === next.coversFromSec &&
      prev.rows.length === next.rows.length &&
      prev.rows[0]?.id === next.rows[0]?.id;
    if (!unchanged) ledgerStore.write(address, next);
  };

  const startSync = (address: string, floorSec: number): void => {
    if (backfills.has(address)) return;
    const prev = settlementLedgers.get(address);
    backfills.add(address);
    syncSettlementLedger(fetchImpl, address, 0, prev, { floorSec, pace })
      .then((next) => {
        keepLedger(address, prev, next);
        deps.cache.bust(`boros:settlements:${address}`);
      })
      .catch(() => undefined)
      .finally(() => backfills.delete(address));
  };

  const syncHead = async (address: string, floorSec: number): Promise<BorosSettlementLedger> => {
    const prev = settlementLedgers.get(address) ?? ledgerStore.read(address) ?? undefined;
    const next = await readSettlementHead(fetchImpl, address, 0, prev, pace);
    if (next !== null) {
      if (!backfills.has(address)) keepLedger(address, prev, next);
      return next;
    }
    if (prev) settlementLedgers.set(address, prev);
    startSync(address, floorSec);
    return prev ?? { rows: [], coversFromSec: Math.floor(Date.now() / 1000) };
  };

  const readLedger = async (address: string, floorSec: number, fresh: boolean): Promise<BorosSettlementLedger> => {
    const running = backfills.has(address) ? settlementLedgers.get(address) : undefined;
    if (running) return running;
    const { value } = await deps.cache.get(
      `boros:settlements:${address}`,
      BOROS_LIVE_TTL_MS,
      () => syncHead(address, floorSec),
      { fresh },
    );
    return value;
  };

  /**
   * (marketId:timeSec) → the rebate amount (token units) the backend attributed
   * to that settlement. Empty unless this install is logged in AS `address` (the
   * rebate is the agent-owner's, keyed on the root) and the read succeeds — every
   * failure degrades to no rebate, so a rebate lookup never breaks the view.
   * The backend is the single source of truth for the amount; the terminal only
   * joins it onto the settlements it already windows.
   */
  const readRebateByEvent = async (
    address: string,
    fromSec: number,
    fresh: boolean,
  ): Promise<Map<string, number>> => {
    if (loggedInRoot() !== address) return new Map();
    const client = currentRebateClient(deps);
    if (!client) return new Map();
    try {
      const { value } = await deps.cache.get(
        `boros:rebate-settlements:${address}:${fromSec}`,
        TTL.boros,
        async () => {
          const rows = await client.settlements(fromSec);
          const map = new Map<string, number>();
          for (const r of rows) {
            const key = `${r.marketId}:${r.timestamp}`;
            map.set(key, (map.get(key) ?? 0) + norm18(r.rebateX18));
          }
          return map;
        },
        { fresh },
      );
      return value;
    } catch {
      return new Map();
    }
  };

  const readOrLast = async <T>(
    key: string,
    ttlMs: number,
    read: () => Promise<T>,
    fresh: boolean,
  ): Promise<{ value: T; readAt: number | null; stale: boolean }> => {
    try {
      return await deps.cache.get(key, ttlMs, read, { fresh });
    } catch (err) {
      const last = classifyGateError(err).category === 'rate-limited' ? deps.cache.peek<T>(key) : undefined;
      if (last === undefined) throw err;
      return { value: last, readAt: null, stale: true };
    }
  };

  /** A read started now and awaited later. Without a handler until then, a
   * failure in between would stop the process. */
  const early = <T>(read: Promise<T>): Promise<T> => {
    read.catch(() => undefined);
    return read;
  };

  return async function buildAssetView(params: AssetViewParams): Promise<AssetViewOut> {
    const { address, requestedSinceSec, legSince, fresh } = params;
    const liveFresh = fresh || params.freshLive === true;
    const nowSec = Math.floor(Date.now() / 1000);

    const warnings: string[] = [];

    const reads: AssetViewReads = {
      positions: null, closedPositions: null, borosMarkets: null, borosCollaterals: null,
      fundingWindow: null, feesWindow: null, interest: null, convertLoss: null,
    };
    // Started beside the Gate positions, which they do not need.
    const marketsP = deps.cache
      .get('boros:markets', TTL.boros, () => fetchBorosMarkets(fetchImpl), { fresh })
      .then((r) => {
        reads.borosMarkets = r.readAt;
        return r.value;
      });
    const zonesP = early(marketsP.then((ms) =>
      deps.cache
        // The account's Boros positions: one unpaced read, so a post-trade
        // refresh (fresh=live) re-reads it too.
        .get(`boros:collaterals:${address}`, TTL.boros, () => fetchBorosCollaterals(fetchImpl, address, ms), {
          fresh: liveFresh,
        })
        .then((r) => {
          reads.borosCollaterals = r.readAt;
          return r.value;
        }),
    ));
    let perpPositions: PerpPositionLike[] = [];
    let perpAvailable = true;
    try {
      const { value, readAt } = await readOrLast(
        'positions',
        TTL.live,
        async () => (await deps.getClients().crossEx.listCrossexPositions()).body,
        liveFresh,
      );
      reads.positions = readAt;
      perpPositions = rememberMarks(value as PerpPositionLike[]).rows;
    } catch (err) {
      perpAvailable = false;
      const category = classifyGateError(err).category;
      if (category !== 'not-configured') {
        warnings.push(
          `Couldn't load Gate positions right now (${category}) — showing the Boros side only.`,
        );
      }
    }

    const hoursOf = async (marketId: number) =>
      (await readOrLast(
        `boros:funding:${marketId}`,
        TTL.borosHistory,
        () => fetchBorosIndicators(fetchImpl, marketId, 'u,udma:7', nowSec - FUNDING_7D_POINTS_SEC, nowSec),
        false,
      )).value;
    // Only fills the cache: the rates are read below, once the coins are grouped.
    void early(marketsP.then((ms) =>
      Promise.all(perpPositions.map((p) => {
        const { exchange, base } = parseSymbol(p.symbol ?? '');
        return venueFunding(ms, base.toUpperCase(), normalizeVenue(exchange), hoursOf);
      })),
    ));

    let closedRows: HistoryPositionLike[] = [];
    let closedAvailable = false;
    let perpClosedFromSec = 0;
    if (perpAvailable) {
      try {
        // After the open positions, so one that closes in between is in both, not in neither.
        const { value, readAt } = await readOrLast(
          'crossex:closed-positions',
          TTL.boros,
          () => fetchClosedPositions(deps),
          liveFresh,
        );
        reads.closedPositions = readAt;
        closedRows = value.rows;
        perpClosedFromSec = value.coversFromSec;
        closedAvailable = true;
      } catch (err) {
        const category = classifyGateError(err).category;
        warnings.push(
          `Couldn't load closed-position history (${category}) — totals cover open positions and Boros only.`,
        );
      }
    }

    let defaultSinceSec: number | null = null;
    let countedCoins: string[] = [];
    {
      const gateRows: Array<{ symbol?: string; createTime?: string; userId?: unknown }> = [
        ...perpPositions,
        ...closedRows,
      ];
      const owner = gateRows.find((r) => r.userId !== undefined && r.userId !== null && r.userId !== '')?.userId;
      const userId = owner === undefined ? null : String(owner);
      const file = trackingStart.read();
      const saved = file && (userId === null || file.userId === userId) ? file : null;
      const savedCoins = saved?.coins ?? [];
      countedCoins = [...new Set([...savedCoins, ...heldOtherCoins(perpPositions)])];
      const firstOpenMs =
        saved?.firstOpenMs ?? (perpAvailable && closedAvailable ? earliestCountedOpenMs(gateRows, countedCoins) : null);
      if (firstOpenMs !== null) {
        defaultSinceSec = Math.floor(firstOpenMs / 1000);
        const coins = userId !== null && countedCoins.length > savedCoins.length ? countedCoins : null;
        if (!saved || coins) {
          try {
            trackingStart.write({ userId: userId ?? '', firstOpenMs, ...(coins ? { coins } : {}) });
          } catch (err) {
            console.warn(`[asset-view] could not save tracking-start.json (${(err as Error).message})`);
          }
        }
      }
    }

    const sinceSec = requestedSinceSec ?? defaultSinceSec ?? 0;
    const floorFor = (marketId: number): number => Math.max(sinceSec, legSince.get(marketId) ?? 0);

    // The reads that needed the start date, started together. They are awaited
    // where they are used, so their warnings keep one order.
    const trailingFromSec = nowSec - TRAILING_FUNDING_SEC;
    const windowed = perpAvailable && sinceSec > 0;
    const fundingWindowP = windowed ? early(deps.cache.get(
      `crossex:funding-window:${Math.floor(sinceSec / 3600)}`,
      TTL.boros,
      async () => {
        const rows: Array<{ businessId?: string; change?: string; createTime?: string }> = [];
        let capped = true;
        for (let page = 1; page <= 25; page += 1) {
          const { body } = await deps.getClients().crossEx.listCrossexAccountBook({
            statementType: 'FUNDING_FEE',
            from: sinceSec * 1000 - 3_600_000,
            limit: PAGE_LIMIT,
            page,
          });
          rows.push(...(body as typeof rows));
          if ((body as unknown[]).length < PAGE_LIMIT) {
            capped = false;
            break;
          }
        }
        const byPosition = new Map<string, number>();
        const ticks: Array<{ pid: string; sec: number; usd: number }> = [];
        for (const r of rows) {
          const pid = String(r.businessId ?? '').split('_')[0];
          const sec = epochToSec(fin(r.createTime));
          const usd = Number(r.change);
          if (!pid || !Number.isFinite(usd) || sec < sinceSec) continue;
          byPosition.set(pid, (byPosition.get(pid) ?? 0) + usd);
          ticks.push({ pid, sec, usd });
        }
        return { byPosition, ticks, capped };
      },
      { fresh },
    )) : null;
    const feesWindowP = windowed ? early(readOrLast(
      `crossex:fees-window:${Math.floor(sinceSec / 3600)}`,
      TTL.boros,
      async () => {
        const bySymbol = new Map<string, number>();
        const fills: Array<{ symbol: string; sec: number; qty: number }> = [];
        let capped = true;
        for (let page = 1; page <= 25; page += 1) {
          const { body } = await deps.getClients().crossEx.listCrossexHistoryTrades({
            page,
            limit: PAGE_LIMIT,
            from: sinceSec * 1000,
          });
          for (const f of body as Array<{ symbol?: string; fee?: string; side?: string; qty?: string; price?: string; createTime?: string }>) {
            const sym = String(f.symbol ?? '');
            if (!sym) continue;
            bySymbol.set(sym, (bySymbol.get(sym) ?? 0) + Math.abs(Number(f.fee) || 0));
            const qty = Math.abs(fin(f.qty));
            fills.push({ symbol: sym, sec: epochToSec(fin(f.createTime)), qty: String(f.side).toUpperCase() === 'SELL' ? -qty : qty });
          }
          if ((body as unknown[]).length < PAGE_LIMIT) {
            capped = false;
            break;
          }
        }
        return { bySymbol, fills, capped };
      },
      liveFresh,
    )) : null;
    const funding7dP = perpAvailable ? early(deps.cache.get(
      `crossex:funding-7d:${Math.floor(nowSec / 3600)}`,
      TTL.fills,
      async () => {
        const byPosition = new Map<string, number>();
        for (let page = 1; page <= 25; page += 1) {
          const { body } = await deps.getClients().crossEx.listCrossexAccountBook({
            statementType: 'FUNDING_FEE',
            from: trailingFromSec * 1000,
            limit: PAGE_LIMIT,
            page,
          });
          for (const r of body as Array<{ businessId?: string; change?: string; createTime?: string }>) {
            const pid = String(r.businessId ?? '').split('_')[0];
            const usd = Number(r.change);
            if (!pid || !Number.isFinite(usd) || epochToSec(fin(r.createTime)) < trailingFromSec) continue;
            byPosition.set(pid, (byPosition.get(pid) ?? 0) + usd);
          }
          if ((body as unknown[]).length < PAGE_LIMIT) return byPosition;
        }
        // Capped: an undercounted week would state a rate nobody earned.
        return null;
      },
      { fresh },
    )) : null;
    const interestP = early(deps.cache.get(
      `crossex:interest:${Math.floor(sinceSec / 3600)}`,
      TTL.trades,
      () => fetchInterestPaid(deps, sinceSec),
      { fresh },
    ));
    const convertLossP = early(deps.cache.get(
      `crossex:convert-loss:${Math.floor(sinceSec / 3600)}`,
      TTL.trades,
      () => fetchConvertLoss(deps, sinceSec),
      { fresh },
    ));
    const rebateP = readRebateByEvent(address, sinceSec, fresh);

    // --- Boros reads (shared cache keys with the strategy feed) ----------
    const [markets, zones, ledger] = await Promise.all([
      marketsP,
      zonesP,
      readLedger(address, sinceSec, fresh),
    ]);
    const settlements = settlementWindow(ledger, sinceSec);
    // Backend-provided per-settlement rebate amounts, joined onto the windowed
    // events by (marketId, timeSec). Nothing before the program start is ever
    // rebated, so the backend returns none — the client passes `sinceSec` and
    // lets the backend bound it.
    const rebateByEvent = await rebateP;

    const marketById = new Map<number, BorosMarket>(markets.map((m) => [m.marketId, m]));
    const collateralPriceUsd = resolveCollateralPricesUsd(markets);
    const tokenPrice = (tokenId: number): number | null => collateralPriceUsd.get(tokenId) ?? null;

    // Txns for EVERY zone the account has — history sums must include
    // markets whose positions are long gone, and a fill's zone is the
    // token it settled in, position or not.
    //
    // The fill feed is keyed by (marketAcc, marketId) and refuses to answer
    // without a marketId, so each zone's id set is BUILT: every market the
    // account ever settled (the ledger above, not just the window),
    // plus the ones it holds right now. Its coverage is that sweep's own.
    const txnsComplete: boolean[] = [];
    const txnsByToken = new Map<
      number,
      Array<{ marketId: number; time: number; pnlTok: number; feeTok: number; fixedApr: number; prev: number; post: number }>
    >(
      await Promise.all(
        zones.map(async (z): Promise<[number, Array<{ marketId: number; time: number; pnlTok: number; feeTok: number; fixedApr: number; prev: number; post: number }>]> => {
          const pairs = new Map<string, { marketAcc: string; marketId: number; live: boolean }>();
          for (const a of settlements.pairs) {
            if (a.tokenId !== z.tokenId) continue;
            pairs.set(`${a.marketAcc.toLowerCase()}:${a.marketId}`, { ...a, live: false });
          }
          for (const g of [z.cross, ...z.isolated]) {
            if (!g) continue;
            for (const p of g.marketPositions) {
              pairs.set(`${g.marketAcc.toLowerCase()}:${p.marketId}`, {
                marketAcc: g.marketAcc,
                marketId: p.marketId,
                live: true,
              });
            }
          }
          // One cache entry per (marketAcc, marketId), so a newly traded
          // market does not invalidate the rest of the zone. A market the
          // zone no longer holds takes no new fills, so it refreshes slowly.
          const perMarket = await Promise.all(
            [...pairs.values()].map(async ({ marketAcc, marketId, live }) => {
              const key = `boros:txns:${marketAcc}:${marketId}:${live ? 'live' : 'past'}`;
              const { value } = await deps.cache.get(
                key,
                live ? BOROS_LIVE_TTL_MS : TTL.borosHistory,
                async () => {
                  const read = await fetchBorosTransactions(fetchImpl, marketAcc, marketId, {
                    pace,
                    prev: lastFills.get(key),
                  });
                  lastFills.set(key, read);
                  return read;
                },
                { fresh },
              );
              return value;
            }),
          );
          for (const v of perMarket) txnsComplete.push(v.complete);
          return [
            z.tokenId,
            perMarket.flatMap((v) =>
              v.txns.map((t) => ({
                marketId: t.marketId,
                time: t.time,
                pnlTok: norm18(t.pnl),
                feeTok: Math.abs(norm18(t.fee)),
                fixedApr: Number(t.fixedApr),
                prev: norm18(t.prevPositionS ?? '0'),
                post: norm18(t.postPositionS ?? '0'),
              })),
            ),
          ];
        }),
      ),
    );

    // The listing serves LIVE markets only — a matured market drops out of
    // it, taking its history's asset/venue mapping with it. Resolve every
    // id the account's history references but the listing lacks through the
    // by-id endpoint (which still serves matured markets); metadata of a
    // matured market is immutable, so these ride the long static TTL.
    {
      const referenced = new Set<number>();
      for (const ev of settlements.events) referenced.add(ev.marketId);
      for (const txns of txnsByToken.values()) for (const t of txns) referenced.add(t.marketId);
      const unknown = [...referenced].filter((id) => !marketById.has(id));
      // One by-ids read for every id this view misses (up to 100 ids for 2 CU),
      // not one read per id. Each id keeps its own cache entry.
      let batch: Promise<Map<number, BorosMarket>> | undefined;
      const resolved = await Promise.all(
        unknown.map(async (id) => {
          try {
            const { value } = await deps.cache.get(`boros:market:${id}`, TTL.static, async () => {
              batch ??= fetchBorosMarketsByIds(fetchImpl, unknown);
              const market = (await batch).get(id);
              if (!market) throw new CoreError(`Boros /markets/by-ids ${id}: not served`, 'network');
              return market;
            });
            return value;
          } catch {
            return null; // stays unmapped; counted into the warning below
          }
        }),
      );
      for (const m of resolved) if (m) marketById.set(m.marketId, m);
    }

    /**
     * WINDOWED open-leg funding and fees (only when a start date is set).
     * The venue's cumulative fundingFee/fee cover the position's whole
     * life; a window starting mid-life must count only in-window flows.
     * The account book has one FUNDING_FEE row per tick per position —
     * and each row is the amount actually paid AT THE SIZE OF THAT TICK,
     * so summing in-window rows is exact through resizes (a 1000→500 cut
     * before the window contributes only 500-sized rows inside it). Fees
     * come from the per-fill history the same way. If a ledger cannot
     * reach the window start, the cumulative stands with a warning.
     */
    let fundingWindow: Map<string, number> | null = null; // positionId → USD
    let feesWindow: Map<string, number> | null = null; // symbol → USD
    let ticks: { rows: Array<{ pid: string; sec: number; usd: number }>; coversFromSec: number } | null = null;
    let fills: { rows: Array<{ symbol: string; sec: number; qty: number }>; coversFromSec: number } | null = null;
    if (fundingWindowP && feesWindowP) {
      try {
        const { value, readAt } = await fundingWindowP;
        reads.fundingWindow = readAt;
        fundingWindow = value.byPosition;
        ticks = { rows: value.ticks, coversFromSec: value.capped ? oldestOf(value.ticks) : 0 };
        if (value.capped) {
          warnings.push(
            'The funding ledger read hit its page cap before covering the whole window — windowed funding may be missing early ticks.',
          );
        }
      } catch {
        warnings.push(
          'Funding ledger unavailable — open perp funding shows whole-position cumulatives despite the start date.',
        );
      }
      try {
        const { value, readAt, stale } = await feesWindowP;
        reads.feesWindow = readAt;
        feesWindow = value.bySymbol;
        // Older fills cannot be set against newer positions.
        if (!stale) fills = { rows: value.fills, coversFromSec: value.capped ? oldestOf(value.fills) : 0 };
        if (value.capped) {
          warnings.push(
            'The fill-history read hit its page cap before covering the whole window — windowed perp fees may be missing early fills.',
          );
        }
      } catch {
        warnings.push(
          'Fill history unavailable — perp fees show whole-position cumulatives despite the start date.',
        );
      }
    }

    /**
     * TRAILING funding, per position: what each open perp actually collected
     * (or paid) over the last 7 days, off the same FUNDING_FEE ledger. It is
     * the floating rate of a venue no Boros market tells. Windowed
     * on its own clock, never the asset's start date, and keyed by the hour
     * so the week rolls forward. Null when the ledger cannot be read in full.
     */
    let funding7d: Map<string, number> | null = null; // positionId → USD
    if (funding7dP) {
      try {
        const { value } = await funding7dP;
        funding7d = value;
      } catch {
        funding7d = null;
      }
    }
    /** A position's realised funding over the trailing week (or its life,
     * if younger), annualised on its average size over that time at today's
     * price. Signed, + = received. */
    const fundingApr7dOf = (pid: string, symbol: string, signedQty: number, notionalUsd: number, openedAt: number | null): number | null => {
      if (funding7d === null || !pid || notionalUsd <= 0) return null;
      const spanFromSec = Math.max(trailingFromSec, openedAt ?? trailingFromSec);
      const spanSec = nowSec - spanFromSec;
      if (spanSec < MIN_TRAILING_FUNDING_SEC) return null;
      const averageQty = (fills?.rows ?? []).reduce(
        (q, f) => (f.symbol === symbol && f.sec > spanFromSec ? q - (f.qty * (f.sec - spanFromSec)) / spanSec : q),
        signedQty,
      );
      const averageShare = averageQty / signedQty;
      if (!(averageShare > 0)) return null;
      return (funding7d.get(pid) ?? 0) / (notionalUsd * averageShare) / (spanSec / SECONDS_PER_YEAR);
    };

    // --- Group by asset --------------------------------------------------
    const groups = new Map<string, AssetGroupOut>();
    const groupFor = (base: string): AssetGroupOut => {
      const key = base.toUpperCase();
      let g = groups.get(key);
      if (!g) {
        g = {
          base: key,
          supported: isSupportedCoin(key),
          priceUsd: 0,
          earliestSec: null,
          fundingApr7d: {},
          perpOpen: [],
          perpClosed: [],
          borosOpen: [],
          borosHistory: [],
        };
        groups.set(key, g);
      }
      return g;
    };
    const seen = (g: AssetGroupOut, t: number | null | undefined): void => {
      if (!t || !Number.isFinite(t) || t <= 0) return;
      if (g.earliestSec === null || t < g.earliestSec) g.earliestSec = t;
    };

    const reopenBySymbol = closedAvailable ? closeAndReopenWindows(deps.engine?.store.filledLegs() ?? [], epochToSec(Date.now())) : new Map<string, CloseWindow[]>();

    const openFeesBySymbol = new Map<string, number>();
    const own7d: Array<{ base: string; venue: string; rate: number; notionalUsd: number; fullWeek: boolean }> = [];
    for (const pos of perpPositions) {
      const qty = fin(pos.positionQty);
      if (qty === 0) continue;
      const { exchange, base, quote } = parseSymbol(pos.symbol ?? '');
      if (!base) continue;
      const openedAtRaw = fin(pos.createTime);
      const openedAt = openedAtRaw > 0 ? epochToSec(openedAtRaw) : null;
      const notionalUsd = Math.abs(fin(pos.positionValue));
      const absQty = Math.abs(qty);
      const g = groupFor(base);
      seen(g, openedAt);
      if (g.priceUsd === 0 && absQty > 0) g.priceUsd = notionalUsd / absQty;
      const pid = (pos as { positionId?: string }).positionId ?? '';
      const feesUsd =
        feesWindow !== null && pos.symbol && (openedAt === null || openedAt < sinceSec)
          ? (feesWindow.get(pos.symbol) ?? 0)
          : Math.abs(fin(pos.fee));
      if (pos.symbol) openFeesBySymbol.set(pos.symbol, (openFeesBySymbol.get(pos.symbol) ?? 0) + feesUsd);
      const side = (pos.positionSide ?? '').toUpperCase() === 'SHORT' || qty < 0 ? 'SHORT' : 'LONG';
      const received7d = fundingApr7dOf(pid, pos.symbol ?? '', side === 'SHORT' ? -absQty : absQty, notionalUsd, openedAt);
      if (received7d !== null) own7d.push({ base: g.base, venue: normalizeVenue(exchange), rate: side === 'SHORT' ? received7d : -received7d, notionalUsd, fullWeek: openedAt !== null && nowSec - openedAt >= TRAILING_FUNDING_SEC });
      g.perpOpen.push({
        symbol: pos.symbol ?? '',
        venue: normalizeVenue(exchange),
        side,
        qty: absQty,
        notionalUsd,
        entryPrice: fin(pos.entryPrice),
        markPrice: fin((pos as { markPrice?: string }).markPrice),
        leverage: fin(pos.leverage),
        upnlUsd: fin(pos.upnl),
        fundingUsd:
          fundingWindow !== null && pid ? (fundingWindow.get(pid) ?? 0) : fin(pos.fundingFee),
        feesUsd,
        imUsd: Math.abs(fin(pos.initialMargin)),
        openedAt,
        quoteTwin: isQuoteTwin(exchange, quote),
        held: closedAvailable ? heldOf(closedRows, pos.symbol ?? '', side, openedAt, reopenBySymbol.get(pos.symbol ?? '') ?? [], sinceSec) : null,
        fundingAprLast: null,
        unhedged: null,
      });
    }

    // Closed perps since T0, aggregated per symbol.
    //
    // ⚠ SPLIT-POSITION DEDUPE, BY POSITION ID (ledger-verified 2026-09-04):
    // a PARTIAL close's funding/fee ride the SURVIVING open row's
    // cumulatives (the open row's cumulative equals the account-book total
    // exactly), so counting the closed slice again double-charges it. The
    // match is by position id — a close-and-REOPEN mints a new id, and the
    // old COMPLETE_CLOSED row rightly keeps its own funding/fees (an
    // earlier symbol-based match would have swallowed them).
    const openIds = new Set(
      perpPositions.map((p) => (p as { positionId?: string }).positionId ?? '').filter(Boolean),
    );
    const closedBySymbol = new Map<string, AssetPerpClosedOut>();
    for (const r of closedRows) {
      const closedAtRaw = fin(r.updateTime);
      const closedAt = closedAtRaw > 0 ? epochToSec(closedAtRaw) : null;
      if (sinceSec > 0 && (closedAt === null || closedAt < sinceSec)) continue;
      const { exchange, base } = parseSymbol(r.symbol ?? '');
      if (!base) continue;
      seen(groupFor(base), closedAt);
      const key = r.symbol ?? '';
      let agg = closedBySymbol.get(key);
      if (!agg) {
        agg = {
          symbol: key,
          venue: normalizeVenue(exchange),
          closedPnlUsd: 0,
          fundingUsd: 0,
          feesUsd: 0,
          count: 0,
          lastClosedAt: null,
          rows: [],
        };
        closedBySymbol.set(key, agg);
        groupFor(base).perpClosed.push(agg);
      }
      const deduped = r.positionId !== undefined && openIds.has(r.positionId);
      agg.closedPnlUsd += fin(r.closedPnl);
      if (!deduped) {
        agg.fundingUsd +=
          fundingWindow !== null && r.positionId
            ? (fundingWindow.get(r.positionId) ?? 0)
            : fin(r.fundingFee);
        // Windowed mode assigns fees per SYMBOL below (fills carry no
        // position id), exactly once — adding the whole-life fee here too
        // would double-count a position closed inside the window.
        if (feesWindow === null) {
          agg.feesUsd += Math.abs(fin(r.fee)) + Math.abs(fin(r.liqFee));
        }
      } else {
        agg.dedupedIntoOpen = true;
      }
      if (agg.rows.length < 20) {
        agg.rows.push({
          closedAt,
          qty: fin(r.closedQty),
          openPx: fin(r.openAvgPrice),
          closePx: fin(r.closedAvgPrice),
          priceUsd: fin(r.closedPnl),
          fundingUsd: deduped
            ? 0
            : fundingWindow !== null && r.positionId
              ? (fundingWindow.get(r.positionId) ?? 0)
              : fin(r.fundingFee),
          feesUsd: deduped ? 0 : Math.abs(fin(r.fee)) + Math.abs(fin(r.liqFee)),
          complete: String(r.closedType ?? '') === 'COMPLETE_CLOSED',
          dedupedIntoOpen: deduped,
        });
      }
      agg.count += 1;
      if (closedAt !== null && (agg.lastClosedAt === null || closedAt > agg.lastClosedAt)) {
        agg.lastClosedAt = closedAt;
      }
    }
    if (feesWindow !== null) {
      for (const agg of closedBySymbol.values()) {
        agg.feesUsd = Math.max(0, (feesWindow.get(agg.symbol) ?? 0) - (openFeesBySymbol.get(agg.symbol) ?? 0));
      }
    }

    // Open Boros legs.
    let unpricedZones = 0;
    let unlistedBoros = 0;
    for (const zone of zones) {
      const px = tokenPrice(zone.tokenId);
      const zoneGroups = [...(zone.cross ? [zone.cross] : []), ...zone.isolated];
      const hasPositions = zoneGroups.some((mg) => mg.marketPositions.some((p) => norm18(p.notionalSize) !== 0));
      if (px === null) {
        if (hasPositions) unpricedZones += 1;
        continue;
      }
      for (const mg of zoneGroups) {
        for (const p of mg.marketPositions) {
          const sizeSigned = norm18(p.notionalSize);
          if (sizeSigned === 0) continue;
          const market = marketById.get(p.marketId);
          if (!market) {
            unlistedBoros += 1;
            continue;
          }
          const g = groupFor(market.base);
          if (g.priceUsd === 0 && market.assetMarkPriceUsd > 0) g.priceUsd = market.assetMarkPriceUsd;
          const liquidationApr = p.liquidationApr ?? null;
          const suggestedLiquidationApr = borosSuggestedLiquidationApr(sizeSigned > 0 ? 'long' : 'short', p.markApr);
          const toSuggested =
            liquidationApr === null || suggestedLiquidationApr === null
              ? null
              : borosCashToLiquidationRate(market, sizeSigned, liquidationApr, suggestedLiquidationApr, nowSec);
          g.borosOpen.push({
            marketId: p.marketId,
            venue: normalizeVenue(market.spreadVenues?.[0] ?? market.venue),
            spreadVenues: market.spreadVenues,
            maturity: market.maturity,
            collateral: BOROS_TOKEN_SYMBOLS[zone.tokenId] ?? `token${zone.tokenId}`,
            side: p.side === 0 || sizeSigned > 0 ? 'LONG' : 'SHORT',
            sizeToken: Math.abs(sizeSigned),
            notionalUsd: Math.abs(sizeSigned) * px,
            entryApr: p.fixedApr,
            markApr: p.markApr,
            floatingApr: market.floatingApr,
            liquidationApr,
            suggestedLiquidationApr,
            toSuggestedUsd: toSuggested === null ? null : toSuggested * px,
            toSuggestedToken: toSuggested,
            marginMode: mg === zone.cross ? 'cross' : 'isolated',
            settleUsd: norm18(p.pnl.rateSettlementPnl) * px,
            mtmUsd: norm18(p.pnl.unrealisedPnl) * px,
            imUsd: norm18(p.positionInitialMargin ?? p.initialMargin) * px,
            settleFeeApr: market.settleFeeApr,
          });
        }
      }
    }
    if (unpricedZones > 0) {
      warnings.push(
        `${unpricedZones} Boros collateral zone(s) hold positions in a token with no live USD price — those positions are excluded from the view.`,
      );
    }

    await Promise.all(
      [...groups.values()].map(async (g) => {
        const venues = [...new Set([...g.perpOpen.map((p) => p.venue), ...g.borosOpen.flatMap((b) => b.spreadVenues ?? [b.venue])])];
        const funding = await Promise.all(venues.map((venue) => venueFunding(markets, g.base, venue, hoursOf).catch(() => ({ last: null, avg7d: null }))));
        const besideBoros = funding.some((f) => typeof f?.avg7d === 'number');
        venues.forEach((venue, i) => {
          let rate = funding[i]?.avg7d;
          if (rate === undefined) {
            // Beside a full week from Boros, a younger position's average is another window.
            const mine = own7d.filter((p) => p.base === g.base && p.venue === venue && (p.fullWeek || !besideBoros));
            const total = mine.reduce((t, p) => t + p.notionalUsd, 0);
            rate = total > 0 ? mine.reduce((t, p) => t + p.rate * p.notionalUsd, 0) / total : null;
          }
          if (rate !== null) g.fundingApr7d[venue] = rate;
        });
        await Promise.all(
          g.perpOpen.map(async (perp) => {
            let last = funding[venues.indexOf(perp.venue)]?.last ?? null;
            if (last === null && perp.venue === 'BYBIT') {
              const { base, quote } = parseSymbol(perp.symbol);
              last = (await deps.cache.get(`bybit:last-funding:${base}${quote}`, TTL.borosHistory, () => fetchBybitLastFunding(fetchImpl, base, quote).catch(() => null))).value;
            }
            perp.fundingAprLast = signedFor(perp.side, last);
          }),
        );
      }),
    );
    /** The coin's price when a dollar leg was opened; null when unreadable. */
    const coinPriceAt = async (marketId: number, sec: number): Promise<number | null> => {
      try {
        const { value } = await deps.cache.get(`boros:price-at:${marketId}:${sec}`, TTL.version, async () => {
          const [hour] = await fetchBorosIndicators(fetchImpl, marketId, 'ap', sec, sec);
          // Thrown, so an hour not published yet is asked for again.
          if (!hour?.ap || hour.ap <= 0) throw new CoreError(`Boros has no price for market ${marketId} at ${sec}`, 'network');
          return hour.ap;
        });
        return value;
      } catch {
        return null;
      }
    };

    if (ticks !== null && fills !== null && closedAvailable && txnsComplete.every(Boolean)) {
      const symbolByPid = new Map([...closedRows, ...perpPositions].map((p) => [(p as { positionId?: string }).positionId ?? '', p.symbol ?? '']));
      const exclusions = prefs.get(bookKeyOf(address)).exclusions;
      const coversFromSec = Math.max(ticks.coversFromSec, fills.coversFromSec);
      for (const g of groups.values()) {
        if (g.perpOpen.length === 0) continue;
        const oldestSec = Math.min(...g.perpOpen.map((p) => p.held?.sinceSec ?? p.openedAt ?? 0));
        const held = [...txnsByToken].flatMap(([tokenId, txns]) => {
          const inCoins = BOROS_TOKEN_SYMBOLS[tokenId]?.toUpperCase() === g.base;
          const tokenUsd = tokenPrice(tokenId) ?? 0;
          return [...new Set(txns.map((t) => t.marketId))].flatMap((marketId) => {
            const market = marketById.get(marketId);
            if (market?.base.toUpperCase() !== g.base || market.maturity + MATURITY_GRACE_SEC < oldestSec) return [];
            const changes = txns.filter((t) => t.marketId === marketId);
            const left = Math.abs(changes.reduce((q, t) => q + t.post - t.prev, 0));
            const size = left > 1e-9 ? left : Math.max(...changes.map((t) => Math.abs(t.post)));
            const keep = 1 - excludedShare(exclusions[`boros:${marketId}`], size);
            return keep > 0 ? [{ market, changes, keep, inCoins, tokenUsd, firstSec: Math.min(...changes.map((t) => t.time)) }] : [];
          });
        });
        // A dollar leg was sized at the price when it was opened.
        const boros = await Promise.all(
          held.map(async (h) => ({ ...h, coinUsdThen: h.inCoins ? null : await coinPriceAt(h.market.marketId, h.firstSec) })),
        );
        for (const perp of g.perpOpen) {
          const excluded = exclusions[`perp:${perp.symbol}`];
          if (excluded === 'all') continue;
          const symbolFills = fills.rows.filter((f) => f.symbol === perp.symbol);
          const heldFromSec = perp.held?.sinceSec ?? perp.openedAt ?? 0;
          const fromSec = Math.max(sinceSec, heldFromSec);
          // A matured Boros market is known only once the settlement read reaches it.
          if (ledger.coversFromSec > fromSec) continue;
          const onVenue = boros.filter(({ market }) => market.maturity + MATURITY_GRACE_SEC >= heldFromSec && (market.spreadVenues ?? [market.venue]).some((v) => normalizeVenue(v) === perp.venue));
          if (onVenue.some((b) => !b.inCoins && !b.coinUsdThen)) continue;
          perp.unhedged = unhedgedFunding({
            side: perp.side,
            perpNow: perp.side === 'LONG' ? perp.qty : -perp.qty,
            excluded: typeof excluded === 'object' ? excluded.qty : (excluded ?? 0),
            fills: symbolFills,
            boros: onVenue.flatMap(({ market, changes, keep, inCoins, tokenUsd, coinUsdThen }) => {
              const [first] = (market.spreadVenues ?? [market.venue]).map(normalizeVenue);
              const sign = first === perp.venue ? keep : -keep;
              if (!(g.priceUsd > 0)) return [];
              const perCoinThen = inCoins ? 1 : tokenUsd / (coinUsdThen ?? g.priceUsd);
              const perCoinNow = inCoins ? 1 : tokenUsd / g.priceUsd;
              return changes.map((t) => ({
                maturity: market.maturity,
                sec: t.time,
                qty: (t.post - t.prev) * sign * perCoinThen,
                qtyNow: (t.post - t.prev) * sign * perCoinNow,
              }));
            }),
            ticks: ticks.rows.filter((r) => symbolByPid.get(r.pid) === perp.symbol),
            fromSec: Math.max(fromSec, coversFromSec),
            capped: coversFromSec > fromSec,
            nowSec,
          });
        }
      }
    }

    const borosMargin = borosMarginOf(zones, markets);

    // Boros history sums per market: settlements + fills since T0.
    interface HistAgg extends AssetBorosHistoryOut {
      _base: string;
    }
    const histByMarket = new Map<number, HistAgg>();
    let unknownMarketRows = 0;
    const histFor = (marketId: number): HistAgg | null => {
      let h = histByMarket.get(marketId);
      if (h) return h;
      const market = marketById.get(marketId);
      if (!market) return null;
      h = {
        marketId,
        venue: normalizeVenue(market.spreadVenues?.[0] ?? market.venue),
        spreadVenues: market.spreadVenues,
        maturity: market.maturity,
        settleUsd: 0,
        settleFeeUsd: 0,
        rebateUsd: 0,
        tradePnlUsd: 0,
        tradeFeeUsd: 0,
        peakSizeToken: 0,
        peakNotionalUsd: 0,
        firstEventSec: 0,
        entryApr: null,
        side: null,
        _base: market.base,
      };
      histByMarket.set(marketId, h);
      return h;
    };
    // readRebateByEvent already SUMS every backend rebate row for a
    // (marketId, timeSec) into one entry, so its value is the full rebate for
    // that market-second. Credit it once per key — were two settlement events
    // ever to share a (marketId, timeSec), adding per event would multiply it.
    // A local set (never the cached map) so the shared cache is not mutated.
    const rebateCredited = new Set<string>();
    for (const ev of settlements.events) {
      if (ev.timeSec < floorFor(ev.marketId)) continue;
      const market = marketById.get(ev.marketId);
      const px = market ? tokenPrice(market.tokenId) : null;
      // Unpriceable ⇒ no aggregate at all. histFor() stores the row it
      // creates and the final loop pushes every stored row — creating one
      // here and then skipping it shipped a $0 history line with a real
      // locked rate while the leg's PnL was left out of the sums.
      if (px === null) {
        unknownMarketRows += 1;
        continue;
      }
      const h = histFor(ev.marketId);
      if (!h) {
        unknownMarketRows += 1;
        continue;
      }
      seen(groupFor(h._base), ev.timeSec);
      h.settleUsd += ev.settlementToken * px;
      h.settleFeeUsd += ev.feeToken * px;
      // Same floor as the settlement it belongs to (this event already passed
      // it above): a settlement outside the window contributes no rebate either.
      const rebateKey = `${ev.marketId}:${ev.timeSec}`;
      if (!rebateCredited.has(rebateKey)) {
        const rebateTok = rebateByEvent.get(rebateKey);
        if (rebateTok) h.rebateUsd += rebateTok * px;
        rebateCredited.add(rebateKey);
      }
      if (ev.positionAbs > h.peakSizeToken) {
        h.peakSizeToken = ev.positionAbs;
        h.peakNotionalUsd = ev.positionAbs * px;
      }
      if (h.firstEventSec === 0 || ev.timeSec < h.firstEventSec) h.firstEventSec = ev.timeSec;
    }
    /**
     * The locked rate is a property of the POSITION, not of the window:
     * a leg opened before the start date and settling inside it still
     * locked its rate on that earlier fill. So the opening-fill average is
     * replayed over EVERY fill (per-market "counted from" respected, the
     * asset window not), and attached only to markets the window shows.
     */
    const openRate = new Map<number, { size: number; sizeApr: number; side: 'LONG' | 'SHORT' }>();
    for (const [tokenId, txns] of txnsByToken) {
      const px = tokenPrice(tokenId);
      for (const t of txns) {
        // An OPENING fill grows |position|; its traded rate, weighted by
        // the size it added, is what the position locked.
        const grew = Math.abs(t.post) - Math.abs(t.prev);
        if (grew > 0 && Number.isFinite(t.fixedApr) && t.time >= (legSince.get(t.marketId) ?? 0)) {
          const r = openRate.get(t.marketId) ?? { size: 0, sizeApr: 0, side: 'LONG' as const };
          r.size += grew;
          r.sizeApr += grew * t.fixedApr;
          r.side = t.post > 0 ? 'LONG' : 'SHORT';
          openRate.set(t.marketId, r);
        }
        if (t.time < floorFor(t.marketId)) continue;
        if (px === null) {
          unknownMarketRows += 1;
          continue;
        }
        const h = histFor(t.marketId);
        if (!h) {
          unknownMarketRows += 1;
          continue;
        }
        seen(groupFor(h._base), t.time);
        h.tradePnlUsd += t.pnlTok * px;
        h.tradeFeeUsd += t.feeTok * px;
        // The peak is what a partial exclusion is measured against once the
        // leg is gone. Settlements alone miss a leg opened and closed
        // between two settlements — its fills are the only size record.
        // Both sides of the fill: a leg opened before the window and wound
        // down inside it is seen only through its pre-fill sizes.
        const absPeak = Math.max(Math.abs(t.prev), Math.abs(t.post));
        if (absPeak > h.peakSizeToken) {
          h.peakSizeToken = absPeak;
          h.peakNotionalUsd = absPeak * px;
        }
        if (h.firstEventSec === 0 || t.time < h.firstEventSec) h.firstEventSec = t.time;
      }
    }
    if (unknownMarketRows > 0) {
      warnings.push(
        `${unknownMarketRows} Boros history row(s) reference a market that is no longer listed or cannot be priced — they are excluded from the sums.`,
      );
    }
    for (const h of histByMarket.values()) {
      const { _base, ...out } = h;
      const r = openRate.get(h.marketId);
      out.entryApr = r && r.size > 0 ? r.sizeApr / r.size : null;
      out.side = r?.side ?? null;
      groupFor(_base).borosHistory.push(out);
    }

    // Stable order: biggest live footprint first, then name.
    const assets = [...groups.values()]
      .filter((g) => g.supported || countedCoins.includes(g.base) || g.borosOpen.length > 0)
      .sort((a, b) => {
        const foot = (g: AssetGroupOut): number =>
          g.perpOpen.reduce((s, l) => s + l.notionalUsd, 0) +
          g.borosOpen.reduce((s, l) => s + l.notionalUsd, 0);
        return foot(b) - foot(a) || a.base.localeCompare(b.base);
      });
    const earliestSec = assets.reduce<number | null>(
      (min, g) => (g.earliestSec !== null && (min === null || g.earliestSec < min) ? g.earliestSec : min),
      null,
    );

    // Borrow interest rides beside the per-asset sums, never inside them.
    // A failed read must not sink the view: the total is then reported
    // without it, and says so.
    let interest: AssetViewOut['interest'] = { paidUsd: 0, byCoin: {}, coversFromSec: 0, available: false };
    try {
      const { value, readAt } = await interestP;
      reads.interest = readAt;
      interest = { ...value, available: true };
      const unpriced = Object.keys(value.byCoin).filter((c) => !STABLE_COIN_RE.test(c));
      if (unpriced.length > 0) {
        warnings.push(`Borrow interest in ${unpriced.join(', ')} is not priced — left out of the total.`);
      }
    } catch (err) {
      // Unconfigured Gate is the Boros-only mode, not a failure worth a line.
      const c = classifyGateError(err);
      if (c.category !== 'not-configured') {
        warnings.push(`Borrow interest unavailable — the total PnL omits it (${c.category}).`);
      }
    }

    let convertLoss: AssetViewOut['convertLoss'] = { lossUsd: 0, count: 0, coversFromSec: 0, available: false };
    try {
      const { value, readAt } = await convertLossP;
      reads.convertLoss = readAt;
      const { skipped, ...loss } = value;
      convertLoss = { ...loss, available: true };
      if (skipped.length > 0) {
        warnings.push(`Convert fills on ${skipped.join(', ')} could not be read — left out of the total.`);
      }
      if (loss.coversFromSec > sinceSec) {
        warnings.push(
          'The Convert history read hit its page cap before covering the whole window — Convert loss may be missing early Converts.',
        );
      }
    } catch (err) {
      const c = classifyGateError(err);
      if (c.category !== 'not-configured') {
        warnings.push(`Convert loss unavailable — the total PnL omits it (${c.category}).`);
      }
    }

    if (ledger.coversFromSec !== 0 && ledger.coversFromSec > sinceSec) startSync(address, sinceSec);

    const out: AssetViewOut = {
      sinceSec,
      nowSec,
      defaultSinceSec,
      assets,
      borosMargin,
      supportedCoins: [...SUPPORTED_COINS],
      interest,
      convertLoss,
      earliestSec,
      coverage: {
        settlementsFromSec: settlements.coversFromSec,
        perpClosedFromSec,
        borosTxnsComplete: txnsComplete.every(Boolean),
        backfilling: backfills.has(address),
      },
      warnings,
      unpricedZones,
      unlistedBoros,
      perpAvailable,
      reads,
    };
    return out;
  };
}

/**
 * One builder per app. The builder holds the settlement ledgers, the fill
 * memory and the pacer, so a second one (the Telegram roll probe had its own)
 * swept a new wallet's whole settlement history a second time.
 */
const builders = new WeakMap<AppDeps, ReturnType<typeof createAssetViewBuilder>>();
export function assetViewBuilderFor(deps: AppDeps): ReturnType<typeof createAssetViewBuilder> {
  let builder = builders.get(deps);
  if (!builder) builders.set(deps, (builder = createAssetViewBuilder(deps)));
  return builder;
}

export function assetViewRoutes(deps: AppDeps) {
  const buildAssetView = assetViewBuilderFor(deps);
  const building = new Map<string, Promise<AssetViewOut>>();
  const fetchImpl: FetchLike = resolveBorosFetch(deps.borosFetch);
  return async function plugin(app: FastifyInstance): Promise<void> {
    /**
     * Just the Boros accounts' margin — what the header's account status
     * needs on every tab. The same two cached reads the asset view makes, so
     * it costs nothing extra while Positions is open and little otherwise.
     */
    app.get('/boros/margin/:address', async (req, reply) => {
      const raw = (req.params as { address: string }).address;
      if (!EVM_ADDRESS_RE.test(raw)) {
        throw new CoreError('invalid EVM address (expected 0x + 40 hex chars)', 'validation');
      }
      // Lowercase, as the asset view and the Boros writes key it: a trade
      // refreshes only the lowercase entry.
      const address = raw.toLowerCase();
      const markets = (await deps.cache.get('boros:markets', TTL.boros, () => fetchBorosMarkets(fetchImpl))).value;
      const fresh = (req.query as { fresh?: string }).fresh === '1';
      const zones = await deps.cache.get(
        `boros:collaterals:${address}`,
        TTL.boros,
        () => fetchBorosCollaterals(fetchImpl, address, markets),
        { fresh },
      );
      return reply.ok({ borosMargin: borosMarginOf(zones.value, markets), stale: zones.stale });
    });

    app.get('/asset-view/:address', async (req, reply) => {
      const raw = (req.params as { address: string }).address;
      if (!EVM_ADDRESS_RE.test(raw)) {
        throw new CoreError('invalid EVM address (expected 0x + 40 hex chars)', 'validation');
      }
      const query = req.query as { since?: string; fresh?: string; legSince?: string };
      /**
       * Per-market "counted from" floors: `legSince=<marketId>:<sec>,…`.
       * A Boros market that was traded before, closed, and re-opened for THIS
       * farm carries history the farm never earned; the floor drops the
       * earlier events for that market only. Never below `since` — the
       * window start still bounds every market.
       */
      const legSince = new Map<number, number>();
      if (query.legSince) {
        for (const part of query.legSince.split(',')) {
          const m = /^(\d+):(\d+)$/.exec(part.trim());
          if (!m) throw new CoreError('invalid legSince (expected marketId:unixSeconds pairs)', 'validation');
          legSince.set(Number(m[1]), Number(m[2]));
        }
      }
      const nowSec = Math.floor(Date.now() / 1000);

      let requestedSinceSec: number | null = null;
      if (query.since !== undefined && query.since !== '') {
        const n = /^\d+$/.test(query.since)
          ? Number(query.since)
          : Math.floor(Date.parse(query.since) / 1000);
        if (!Number.isFinite(n) || n < 0) {
          throw new CoreError('invalid since (expected unix seconds or an ISO date)', 'validation');
        }
        if (n >= nowSec) {
          throw new CoreError('since must be in the past', 'validation');
        }
        requestedSinceSec = n;
      }

      // Same view asked again while it builds (polls, several tabs, a
      // post-trade refresh): share the build instead of stacking another.
      const key = [raw.toLowerCase(), requestedSinceSec ?? '', query.legSince ?? '', query.fresh ?? ''].join('|');
      let build = building.get(key);
      if (!build) {
        build = buildAssetView({
          address: raw.toLowerCase(),
          requestedSinceSec,
          legSince,
          fresh: query.fresh === '1',
          freshLive: query.fresh === 'live',
        }).finally(() => building.delete(key));
        building.set(key, build);
      }
      return reply.ok(await build);
    });
  };
}
