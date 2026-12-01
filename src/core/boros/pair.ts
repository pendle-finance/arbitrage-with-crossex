/**
 * Two-leg Boros market entry: eligibility, simulation, sizing arithmetic and
 * the confirm-time failsafes. Pure module — books, positions, margin buckets
 * and the clock are all injected, so nothing here fetches or reads time.
 *
 * The trade is a rate SPREAD across two Boros books that share a collateral
 * token and a maturity. One leg receives fixed, the other pays fixed:
 *
 *   direction 'short' → hit the BIDS  → RECEIVE fixed at exec_short
 *   direction 'long'  → lift the ASKS → PAY     fixed at exec_long
 *   spread = exec_short − exec_long − fees
 *
 * Sign discipline, because getting it wrong silently inverts every readout:
 * a HIGHER exec rate is better on the receive-fixed leg and WORSE on the
 * pay-fixed leg. Slippage therefore moves the two legs in opposite directions
 * on the number line but the SAME direction in the spread — the two tolerances
 * ADD. `worstSpreadApr = estSpreadApr − (slipShort + slipLong)`; quoting one
 * leg's worst case would understate the pair's by roughly half.
 *
 * Units: everything money-shaped in this module is in COLLATERAL-TOKEN units
 * (the unit a Boros margin bucket is actually denominated in, and the unit §6's
 * "you need X USDT in its account" has to be quoted in). USD is a display
 * conversion the caller applies with `collateralPriceUsd`. Since both legs of
 * an eligible pair share a tokenId, one collateral unit serves both.
 *
 * APRs are per-year decimal FRACTIONS everywhere, never percent. Slippage
 * tolerances are quoted in the same unit — an APR fraction, where one Boros
 * book tick is 0.0001 — never as a percentage OF the rate: the book is priced
 * in rate space, so a rate-relative tolerance would mean a different number of
 * ticks on a 3% book than on a 30% one.
 */
import {
  borosInitialMarginUsd,
  borosLiquidationApr,
  borosMarginForLiquidationRate,
  borosSuggestedLiquidationApr,
  borosTimeToMaturitySec,
  walkBorosBook,
  type BookStatus,
} from './opportunities';
import { SECONDS_IN_YEAR } from './venue';
import {
  AUTO_TOP_UP_BELOW_USD,
  AUTO_TOP_UP_USD,
  BOROS_TOKEN_SYMBOLS,
  norm18,
  type BorosMarket,
  type BorosOrderBook,
} from './client';
import { isSpreadMarket, knownRateOf } from './spread';
import { absWei, decimalString } from './borosApi';
import { parseUnits } from 'viem';

/** Default per-leg tolerance: 25 ticks of APR. Wide enough that a normal
 * two-or-three-level walk is not rejected, tight enough that the worst-case
 * spread it implies (2 × 25 ticks = 0.5% APR of give-up) is still a number a
 * spread trader will react to rather than wave through. */
export const DEFAULT_SLIPPAGE_APR = 0.0025;

/** Hard ceiling on a per-leg tolerance. Past this the "worst case" stops
 * bounding anything — 10% APR of give-up on each leg is not a market order
 * with a limit, it is a market order. */
export const MAX_SLIPPAGE_APR = 0.1;

export const MIN_GAS_BALANCE_USD = AUTO_TOP_UP_BELOW_USD;

export interface GasTopUpZones {
  markets: Pick<BorosMarket, 'marketId' | 'tokenId' | 'state' | 'spreadVenues'>[];
  /** Free cross margin per tokenId, collateral units. */
  freeCrossByToken: Map<number, number>;
  pricesUsd: Map<number, number | null>;
}

export type GasTopUpZone =
  | { ok: true; marketId: number; tokenId: number; symbol: string; freeUsd: number }
  | { ok: false; message: string };

/**
 * Which cross margin pays a gas top-up.
 *
 * `payTreasury` is charged to the cross account of the market it names, in
 * that market's token, and its `_checkIMStrict` refuses it when that account
 * cannot spare the amount. So the zone must be one the user actually funds:
 * the zone of the market they are trading when the caller names one, else the
 * zone with the most free margin in USD. When the traded zone is short, the
 * best-funded zone pays instead, named by a live single market of its token
 * (the backend looks the id up). Refused, with the reason, when no zone can
 * cover the dollars.
 */
export function chooseGasTopUpZone(input: GasTopUpZones & { amountUsd: number; preferMarketId?: number }): GasTopUpZone {
  const symbolOf = (tokenId: number) => BOROS_TOKEN_SYMBOLS[tokenId] ?? `token ${tokenId}`;
  const freeUsdOf = (tokenId: number): number | null => {
    const price = input.pricesUsd.get(tokenId);
    if (typeof price !== 'number' || !(price > 0)) return null;
    return Math.max(0, input.freeCrossByToken.get(tokenId) ?? 0) * price;
  };
  if (input.preferMarketId !== undefined) {
    const market = input.markets.find((m) => m.marketId === input.preferMarketId);
    if (!market) return { ok: false, message: `Boros market ${input.preferMarketId} is not listed.` };
    const symbol = symbolOf(market.tokenId);
    const freeUsd = freeUsdOf(market.tokenId);
    if (freeUsd === null) {
      return { ok: false, message: `The ${symbol} price is unknown, so a dollar gas top-up cannot be paid from your ${symbol} margin.` };
    }
    // The same coin's margin pays either way; the id the backend charges it
    // to must be a trading single (as in the fallback below), never a spread
    // or a close-only market.
    const payer =
      market.state === 'Normal' && !isSpreadMarket(market)
        ? market
        : input.markets.find((m) => m.tokenId === market.tokenId && m.state === 'Normal' && !isSpreadMarket(m));
    if (freeUsd >= input.amountUsd && payer) return { ok: true, marketId: payer.marketId, tokenId: payer.tokenId, symbol, freeUsd };
  }
  let best: { tokenId: number; freeUsd: number; marketId: number } | null = null;
  for (const tokenId of input.freeCrossByToken.keys()) {
    const freeUsd = freeUsdOf(tokenId);
    const market = input.markets.find((m) => m.tokenId === tokenId && m.state === 'Normal' && !isSpreadMarket(m));
    if (freeUsd === null || !market) continue;
    if (!best || freeUsd > best.freeUsd) best = { tokenId, freeUsd, marketId: market.marketId };
  }
  if (!best || best.freeUsd < input.amountUsd) {
    return {
      ok: false,
      message: `No Boros cross margin has $${input.amountUsd.toFixed(2)} free to pay this gas top-up${best ? ` (the most is about $${best.freeUsd.toFixed(2)} of ${symbolOf(best.tokenId)})` : ''}. Lower the amount or add collateral.`,
    };
  }
  return { ok: true, marketId: best.marketId, tokenId: best.tokenId, symbol: symbolOf(best.tokenId), freeUsd: best.freeUsd };
}

/** Boros refuses any order worth less than this (`DEFAULT_MIN_ORDER_VALUE`
 * in the backend's trade.service). Checked here so the refusal arrives while
 * the size is being typed rather than after Confirm.
 *
 * The BOUNDARY is blocked too, not just below it. The venue prices the order
 * with its own collateral quote, and a USDT quote a hair under $1 makes 10
 * units worth $9.998 — observed live: a 10-unit pair came back "Order value
 * must be greater than 10 USD". Blocking exactly $10 costs nobody a trade. */
export const MIN_ORDER_VALUE_USD = 10;

/** How long a simulation may back a confirm before it is refused as stale
 * (§7). The panel re-simulates well inside this. */
export const SIMULATION_MAX_AGE_MS = 12_000;

/** 'short' RECEIVES fixed (hits bids); 'long' PAYS fixed (lifts asks). */
export type BorosLegDirection = 'long' | 'short';

/**
 * What the ticket is doing with the entered size. `open` ADDS the requested
 * size (typing 100 twice opens 200 — what a trader means by "open 100 more").
 * `close` forces every leg reduce-only against what the account already
 * holds and can never flip.
 */
export type PairIntent = 'open' | 'close';

export type PairIneligibleCode =
  | 'different-collateral'
  | 'different-maturity'
  | 'same-market'
  | 'not-tradable'
  | 'close-only';

export interface PairEligibility {
  eligible: boolean;
  code: PairIneligibleCode | null;
  /** Shown verbatim next to the greyed pair (§2) — never hide the pair. */
  reason: string | null;
}

/**
 * Can these markets offset each other? Shared collateral and shared
 * maturity, per §2 — margin MODE is deliberately not consulted, it decides
 * where margin sits, not whether a pair is valid (§6).
 */
export function pairEligibility(
  markets: readonly BorosMarket[],
  nowSec: number,
  intent: PairIntent = 'open',
): PairEligibility {
  const no = (code: PairIneligibleCode, reason: string): PairEligibility => ({
    eligible: false,
    code,
    reason,
  });
  if (new Set(markets.map((m) => m.marketId)).size !== markets.length) {
    return no('same-market', 'Same market — a market cannot offset itself');
  }
  const dead = markets.find(
    (m) => (m.state !== 'Normal' && m.state !== 'CloseOnly') || m.maturity <= nowSec,
  );
  if (dead) {
    return no(
      'not-tradable',
      dead.maturity <= nowSec ? `${dead.name} has matured` : `${dead.name} is not trading`,
    );
  }
  if (intent !== 'close' && markets.some((m) => m.state === 'CloseOnly')) {
    return no('close-only', 'This market takes closes only. Switch to Close.');
  }
  const [first] = markets;
  const otherToken = markets.find((m) => m.tokenId !== first.tokenId);
  if (otherToken) {
    const nameOf = (m: BorosMarket) => BOROS_TOKEN_SYMBOLS[m.tokenId] ?? `token#${m.tokenId}`;
    return no('different-collateral', `Different collateral — ${nameOf(first)} vs ${nameOf(otherToken)}`);
  }
  if (markets.some((m) => m.maturity !== first.maturity)) return no('different-maturity', 'Different maturities');
  return { eligible: true, code: null, reason: null };
}

// ---------------------------------------------------------------------------
// Sizing (§4)
// ---------------------------------------------------------------------------

export interface LegSizing {
  /** What the account holds on this market NOW, signed: + long fixed, − short
   * fixed. Read off the NETTED (account, market) position — it is the whole
   * exposure in this market, not just what this panel opened. */
  currentSize: number;
  /** Signed change this leg attempts, before any depth shortfall. */
  deltaSize: number;
  /** currentSize + deltaSize — what the account would hold if it all fills. */
  resultingSize: number;
  /** The delta opposes an existing position (§4 row 3). */
  opposing: boolean;
  /** Opposing AND large enough to cross zero: closes and re-opens the other way. */
  flips: boolean;
  /** `close` intent clamped the size down to what is actually there to close. */
  clampedToClose: boolean;
  /**
   * The side the ORDER takes: the sign of `deltaSize`. An `open` delta is the
   * signed request and a `close` delta only opposes the position, so both
   * agree with the leg's `direction`; a zero delta keeps the held side, so
   * the rate bound shown beside an idle leg still reads from its own side.
   */
  orderSide: BorosLegDirection;
}

const sign = (n: number): number => (n > 0 ? 1 : n < 0 ? -1 : 0);

/**
 * The §4 arithmetic for one leg. `close` reduces the existing position and can
 * never flip it (size clamps at |current|, and a flat market gets a zero
 * delta); `open` runs the three starting states — flat, same direction,
 * opposing — off the same signed sum.
 */
export function resolveLegSizing(
  currentSize: number,
  requestedSize: number,
  direction: BorosLegDirection,
  intent: PairIntent,
): LegSizing {
  const cur = Number.isFinite(currentSize) ? currentSize : 0;
  const want = Number.isFinite(requestedSize) && requestedSize > 0 ? requestedSize : 0;
  const signedWant = direction === 'long' ? want : -want;

  let delta = signedWant;
  let clampedToClose = false;
  if (intent === 'close') {
    // Reduce-only: the delta must oppose the position and can never exceed it.
    if (cur === 0 || sign(signedWant) === sign(cur)) {
      delta = 0;
      clampedToClose = want > 0;
    } else if (want > Math.abs(cur)) {
      delta = -cur;
      clampedToClose = true;
    }
  }

  const resulting = cur + delta;
  const opposing = cur !== 0 && delta !== 0 && sign(delta) !== sign(cur);
  return {
    currentSize: cur,
    deltaSize: delta,
    resultingSize: resulting,
    opposing,
    // Strictly through zero — a delta that lands exactly flat closes, it does
    // not re-open, so it needs no flip acknowledgement.
    flips: opposing && Math.abs(delta) > Math.abs(cur),
    clampedToClose,
    orderSide: delta === 0 ? direction : delta > 0 ? 'long' : 'short',
  };
}

export interface ReducingOrderSize {
  size: number;
  sizeWei: string | undefined;
}

export function reducingOrderSize(openSizeWei: string, requested: number): ReducingOrderSize {
  const openSize = Math.abs(norm18(openSizeWei));
  const size = Math.min(requested, openSize);
  const open = absWei(openSizeWei);
  if (open === null) return { size, sizeWei: undefined };
  const full = requested >= openSize - Math.max(1e-12, openSize * 1e-9);
  return { size, sizeWei: full || parseUnits(decimalString(size), 18) > open ? open.toString() : undefined };
}

// ---------------------------------------------------------------------------
// Simulation (§3)
// ---------------------------------------------------------------------------

export interface BorosPairLegInput {
  market: BorosMarket;
  /** null = the book fetch failed or was not attempted. */
  book: BorosOrderBook | null;
  direction: BorosLegDirection;
  /** Per-leg tolerance as an APR fraction. Clamped to [0, MAX_SLIPPAGE_APR]. */
  slippageApr: number;
  /** Netted signed position on this market, collateral units. */
  currentSize: number;
  /** True when this market can only be traded on isolated margin (§6B). */
  isolatedOnly?: boolean;
  /** True when the account currently holds this market inside an ISOLATED
   * bucket — the §6A precondition, derived from the live margin groups. */
  onIsolatedMargin?: boolean;
  /** §6A only fires when that isolated bucket actually has something in it. */
  isolatedHasPositionOrOrders?: boolean;
  /** Any TP/SL resting on this market (§7 — flagged at confirm, not blocking). */
  hasTpSl?: boolean;
  /**
   * Initial margin this market ALREADY has committed in its bucket, collateral
   * units. Needed because `available` is net of every committed margin: a leg
   * that adds to an existing position only has to fund the DIFFERENCE between
   * the resulting position's margin and what it already posts. Charging the
   * full resulting margin against an already-net balance double-counts the
   * existing position and blocks trades that are perfectly fundable. Defaults
   * to 0, which is exactly right for a leg opening from flat.
   */
  committedMargin?: number;
  restingOrderMargin?: RestingOrderMargin;
}

export interface RestingOrderMargin {
  long: number;
  short: number;
  longSize: number;
  shortSize: number;
}

function marketMarginWithOrders(positionMargin: number, size: number, orders: RestingOrderMargin): number {
  if (size === 0) return Math.max(orders.long, orders.short);
  const same = positionMargin + (size > 0 ? orders.long : orders.short);
  const oppositeSize = size > 0 ? orders.shortSize : orders.longSize;
  const opposite = oppositeSize <= Math.abs(size) ? 0 : Math.max(0, (size > 0 ? orders.short : orders.long) - positionMargin);
  return Math.max(same, opposite);
}

export interface SimulatedLeg {
  marketId: number;
  marketName: string;
  venue: string;
  base: string;
  /** The side this leg trades: what the hedge is made of, and what the §4 row
   * and the acknowledgement describe. Equal to `sizing.orderSide`, which is
   * what everything that acts on the trade reads. */
  direction: BorosLegDirection;
  /** VWAP the entered size would achieve against the book as it stands. */
  execApr: number | null;
  /** The book's mid, the anchor for every slippage figure on this leg. */
  midApr: number;
  /** How far the fill sits from mid the WRONG way for the ORDER
   * (`sizing.orderSide`, positive = worse than mid): mid − exec on a sell,
   * exec − mid on a buy. Null without a fill or a mid. */
  estSlippageApr: number | null;
  /** The user's own bound: mid moved a full tolerance the WRONG way for the
   * ORDER (`sizing.orderSide`) — lower on a sell, higher on a buy. Mid, not
   * exec: "Est." and "Max" measure from the same number. What the ticket
   * shows as the max; the order carries `limitApr`. */
  worstApr: number | null;
  /**
   * The rate limit the order is SENT with: the nearer to mid of `worstApr`
   * and the venue's band (mark ± max rate deviation, less BAND_USE's
   * margin). The venue refuses a fill whose last matched level sits past its
   * band, however wide the user's tolerance. A limit inside the band can
   * never match such a level, so a wider tolerance is clamped here, without
   * telling the user: the part past the band is never usable anyway. Null
   * when `worstApr` is.
   */
  limitApr: number | null;
  /** Which edge `limitApr` is: the user's tolerance or the venue's band. */
  limitBy: 'slippage' | 'band' | null;
  /** The book holds the size, but not inside `limitApr`, and the user's
   * tolerance is the nearer edge: widening it would help. Boros matches
   * level by level up to the limit and the order is fill-or-kill, so ONE
   * level past it refuses the whole order (`slippage-exceeds-max`). */
  slippageExceeded: boolean;
  /** As `slippageExceeded`, but the venue's band is the nearer edge: only a
   * smaller size helps (`rate-bound-out-of-range`). */
  bandExceeded: boolean;
  /**
   * The LARGEST order size (collateral units) this side of the book fills
   * WHOLE: the depth at levels inside `limitApr` — a market order is
   * matched level by level up to its limit tick, so no averaging can reach a
   * level past it. A property of the book and the tolerance, not of the
   * size entered, so a caller can size an order to it without a search.
   * Null without a book or a mid; 0 when even the best level sits past the
   * bound. Not capped by the position: a close's caller takes the smaller
   * of this and what it holds.
   */
  sizeWithinTolerance: number | null;
  /**
   * The order's side of the book as a cumulative ladder (`bookDepthLadder`):
   * `[adverseApr from mid, cumSize]`, best-first. Lets a caller answer "what
   * tolerance does size s need" and "how much fills at tolerance t" for ANY s
   * and t off one quote. Null without a book or a mid.
   */
  depth: Array<[number, number]> | null;
  /**
   * The WIDEST tolerance whose rate bound (mid ± tolerance) still sits inside
   * the venue's max-rate-deviation band (mark ± cap) — past it the order is
   * refused whatever the book holds (the gate's `rate-bound-out-of-range`).
   * 0 when mid already sits at or past the band's edge; null when the market
   * reports no cap, mark or mid.
   */
  maxToleranceApr: number | null;
  /** Collateral units the book can actually supply; < requested on a thin book. */
  estFillSize: number;
  /** Requested − estFillSize. Non-zero means this leg alone will fall short. */
  shortfallSize: number;
  bookStatus: BookStatus;
  /** Initial margin this leg posts, at the market's mark rate, collateral units. */
  marginRequired: number | null;
  /** Initial margin a REDUCING trade stops posting: the margin of the size it
   * closes, at the mark the venue margins a held position at (the fill when
   * the mark is unknown). 0 when the leg does not reduce, null when unpriced. */
  marginReleased: number | null;
  /** The mark rate at which the RESULTING position, backed by exactly its
   * initial margin, is liquidated (see borosLiquidationApr). Null when the
   * leg ends flat, has no rate, the market carries no margin coefficients,
   * or the rate is past the range the Boros app shows (it shows "N/A"). */
  liquidationApr: number | null;
  /** The liquidation rate the terminal suggests for the resulting position:
   * 5% APR past the market's mark (borosSuggestedLiquidationApr). Null when
   * the leg ends flat. */
  suggestedLiquidationApr: number | null;
  /** Margin the resulting position needs posted to liquidate at the
   * suggested rate, on its own (borosMarginForLiquidationRate), never below
   * `marginRequired`. Null when flat or the solve does not apply. */
  suggestedMargin: number | null;
  /** Effective tolerance after clamping. */
  slippageApr: number;
  sizing: LegSizing;
  /** Taker fee THIS leg pays to cross the book at its traded size,
   * collateral units: rate × |deltaSize| × years to maturity. Zero for a
   * leg that does not trade. Per leg because a close asks "what does this
   * order cost me", and the pair-level `costToCrossSize` is sized off the
   * SMALLER leg. */
  takerFeeCost: number;
  /** What this leg's fill costs the account's value at once, collateral
   * units: |deltaSize| × (fill − mark the wrong way for the order) × years to
   * maturity. Boros takes the fixed leg from cash at the FILL rate and values
   * the position at MARK, so a fill worse than mark uses free margin as the
   * fee does. Never below 0: a fill better than mark is not counted on, since
   * mark moves before the order lands. 0 without a fill or a mark. */
  fillVsMarkCost: number;
}

/** What a trading leg takes out of its margin account, collateral units: the
 * resulting position's margin less what the position already posts, plus the
 * taker fee and the fill's cost against mark. Negative when the leg frees
 * margin. The ONE sum behind the margin blockers, the "after" figure and the
 * send order. They part in one case: an Open's gas top-up is paid before any
 * leg frees margin, so it can block while "after" stays positive. Null when
 * the margin is unpriced. */
export function legMarginNeed(
  leg: SimulatedLeg,
  committedMargin: number | undefined,
  orders?: RestingOrderMargin,
): number | null {
  if (leg.marginRequired === null) return null;
  const before = committedMargin ?? 0;
  const delta =
    orders === undefined
      ? leg.marginRequired - before
      : marketMarginWithOrders(leg.marginRequired, leg.sizing.resultingSize, orders) -
        marketMarginWithOrders(before, leg.sizing.currentSize, orders);
  return delta + (leg.takerFeeCost + leg.fillVsMarkCost);
}

export interface BorosPairSimulation {
  legs: SimulatedLeg[];
  receiveLeg: number | null;
  /**
   * The spread this pair locks, net of SETTLEMENT fees only.
   *
   * ⚠ The taker fee is NOT subtracted here. Settlement is part of the rate —
   * it is charged for the life of the position, in the same units, and a
   * trader holding to maturity never sees it separately — whereas the taker
   * fee is a one-off cost of getting in, quoted on its own line beside this
   * one (`costToCrossSize`). Netting both made the headline disagree with the
   * "locked spread minus fees" arithmetic a trader does by hand, and double
   * counted the taker fee against the fee row right below it (his call
   * 2026-09-18). `takerDragApr` carries the part no longer netted.
   */
  estSpreadApr: number | null;
  /** estSpreadApr with BOTH tolerances spent at once — the legs cross in
   * opposite directions, so the slips add rather than offset. */
  worstSpreadApr: number | null;
  /** Taker fee to cross both books now, collateral units. */
  costToCrossSize: number;
  /** Settlement drag already subtracted from both spread numbers, as an APR. */
  feeDragApr: number;
  /** The taker drag NOT subtracted from the spread numbers, as an APR —
   * `costToCrossSize` expressed as a rate, so a caller that wants the
   * all-in figure can take `estSpreadApr − takerDragApr`. */
  takerDragApr: number;
  /** How the entered size was read (see PairIntent). */
  intent: PairIntent;
  /** The spread at MID — the same composition as `estSpreadApr`, priced off
   * each book's mid rather than the walk. Null when either mid is unknown. */
  midSpreadApr: number | null;
  /** |midSpread − estSpread|: what crossing the books costs at this size.
   * This is SLIPPAGE proper — the distance from mid, not the unused part of
   * the tolerance. */
  slippageApr: number | null;
  /** Σ of the legs' margin; null if either leg's is unknown. Displayed per leg
   * as well — per-market floors differ, so one figure hides the asymmetry. */
  marginRequiredTotal: number | null;
  /** Σ of the legs' `marginReleased`; null if either leg's is unknown. */
  marginReleasedTotal: number | null;
  /** Σ of the traded legs' `suggestedMargin`; null if any is unknown. */
  suggestedMarginTotal: number | null;
  /** min(fill A, fill B) — the size that actually ends up hedged. */
  hedgedSize: number;
  /** How much of the entered size ends up directional if both legs fill to
   * their estimates. */
  unhedgedSize: number;
  collateral: string;
  collateralPriceUsd: number | null;
  secondsToMaturity: number;
  /** Plain-language notes for everything that could not be computed. */
  reasons: string[];
}

const clampSlippage = (s: number): number =>
  !Number.isFinite(s) || s < 0 ? 0 : Math.min(s, MAX_SLIPPAGE_APR);

/**
 * One book side as a cumulative ladder, best-first: `[adverseApr, cumSize]`
 * per level, where `adverseApr` is how far that level's rate sits from
 * `midApr` the WRONG way for the order (negative = better than mid) and
 * `cumSize` the collateral units available down to and including it.
 *
 * A property of the book and the mid alone — not of the size or tolerance
 * asked — so one quote answers both "how much fills inside tolerance t" and
 * "what tolerance does size s need" without another round trip.
 */
export function bookDepthLadder(
  levels: Array<[number, number]>,
  orderSide: BorosLegDirection,
  midApr: number,
): Array<[number, number]> {
  if (!Array.isArray(levels) || !Number.isFinite(midApr)) return [];
  const ladder: Array<[number, number]> = [];
  let cum = 0;
  for (const [apr, size] of levels) {
    if (!Number.isFinite(apr) || !(size > 0)) continue;
    cum += size;
    ladder.push([orderSide === 'long' ? apr - midApr : midApr - apr, cum]);
  }
  return ladder;
}

/**
 * The largest size a market order fills WHOLE inside a rate bound: the depth
 * at the levels on the near side of it, summed. Boros matches a market order
 * level by level up to its limit tick and never averages — a level past the
 * tick is untouched however good the ones before it were — so the VWAP
 * version of this over-promised on a lumpy book: it sized a roll at 648 ETH
 * with the average inside the tolerance, and the venue refused the FOK for
 * want of the last 87 ETH sitting one level past the bound (2026-09-21).
 */
export function sizeWithinBound(
  levels: Array<[number, number]>,
  orderSide: BorosLegDirection,
  boundApr: number,
): number {
  if (!Array.isArray(levels) || !Number.isFinite(boundApr)) return 0;
  let depth = 0;
  for (const [apr, size] of levels) {
    if (!Number.isFinite(apr) || !(size > 0)) continue;
    if (orderSide === 'long' ? apr <= boundApr : apr >= boundApr) depth += size;
  }
  return depth;
}

/**
 * How much of the room between mid and the venue's band edge an order's
 * limit may use. The band hangs off mark and the limit off mid, and both
 * drift between the quote and the fill: a limit at the band's very edge
 * matched a level the moved band then refused, so a tenth is kept back.
 * The roll's auto tolerance (web rollSizing BAND_USE) keeps the same tenth.
 */
const BAND_USE = 0.9;

/** The band edge an order's limit may reach: BAND_USE of the room from mid,
 * or the edge itself when mid already sits at or past it (nothing fills). */
function usableBandEdge(orderSide: BorosLegDirection, mid: number, bandEdge: number): number {
  const room = orderSide === 'short' ? mid - bandEdge : bandEdge - mid;
  if (!(room > 0)) return bandEdge;
  return orderSide === 'short' ? mid - room * BAND_USE : mid + room * BAND_USE;
}

/**
 * Walk one leg's book at the entered size. Reuses `walkBorosBook`, which never
 * extrapolates past the last level — a size the book cannot support comes back
 * as a real fill estimate plus a shortfall, not an invented rate.
 */
function simulateLeg(
  leg: BorosPairLegInput,
  requestedSize: number,
  intent: PairIntent,
  nowSec: number,
  reasons: string[],
): SimulatedLeg {
  const slippageApr = clampSlippage(leg.slippageApr);
  const sizing = resolveLegSizing(leg.currentSize, requestedSize, leg.direction, intent);
  const size = Math.abs(sizing.deltaSize);

  // The side the ORDER takes: a sell walks the bids, a buy the asks.
  const { orderSide } = sizing;
  const levels = leg.book ? (orderSide === 'long' ? leg.book.asks : leg.book.bids) : null;
  // Collateral units in, collateral units out: the walk is linear in the price
  // it is handed, so passing 1 keeps every size in book units.
  const walk = levels && size > 0 ? walkBorosBook(levels, size, 1) : null;

  let bookStatus: BookStatus = 'ok';
  if (!leg.book) {
    bookStatus = 'unavailable';
    reasons.push(
      `${leg.market.name}: order book unavailable — no rate, spread or margin can be quoted for this position.`,
    );
  } else if (!walk) {
    bookStatus = size > 0 ? 'insufficient-depth' : 'not-fetched';
    if (size > 0) {
      reasons.push(
        `${leg.market.name}: the ${orderSide === 'long' ? 'ask' : 'bid'} side is empty — nothing to cross.`,
      );
    }
  } else if (walk.insufficient) {
    // A blocker now (`insufficient-depth`): orders are fill-or-kill, so a
    // size the book cannot fill whole is refused, never part-filled.
    bookStatus = 'insufficient-depth';
  }

  const execApr = walk ? walk.execApr : null;
  const mid = knownRateOf(leg.market, leg.market.midApr) ? leg.market.midApr : null;
  // A SELL is hurt by a LOWER rate, a BUY by a HIGHER one — which way is
  // wrong is a property of the order, so it follows `orderSide` too.
  const estSlippageApr =
    execApr === null || mid === null ? null : orderSide === 'short' ? mid - execApr : execApr - mid;
  // The bound is MID ± tolerance (a mid-less market falls back to the fill),
  // so the "Est." beside it is measured from the same anchor as the "Max".
  const anchor = mid ?? execApr;
  const worstApr =
    anchor === null ? null : orderSide === 'short' ? anchor - slippageApr : anchor + slippageApr;
  // The venue refuses a fill whose last matched level sits past mark ± its
  // max rate deviation — so the order is sent with the NEARER of the two
  // edges, and what fills whole is the depth inside it.
  const cap = leg.market.maxRateDeviationApr;
  const mark = leg.market.markApr;
  const bandEdge =
    knownRateOf(leg.market, mark) && Number.isFinite(cap) && cap > 0 ? (orderSide === 'short' ? mark - cap : mark + cap) : null;
  const usableBand = bandEdge === null || mid === null ? bandEdge : usableBandEdge(orderSide, mid, bandEdge);
  const bandNearer =
    worstApr !== null && usableBand !== null && (orderSide === 'short' ? usableBand > worstApr : usableBand < worstApr);
  const limitApr = worstApr === null ? null : bandNearer ? usableBand : worstApr;
  const limitBy = limitApr === null ? null : bandNearer ? 'band' : 'slippage';
  const fitSize = levels && limitApr !== null && mid !== null ? sizeWithinBound(levels, orderSide, limitApr) : null;
  // Book-holds-it-but-not-inside-the-limit. A book too thin for the size is
  // `insufficient-depth` instead: no limit would help.
  const pastLimit =
    size > 0 && bookStatus === 'ok' && fitSize !== null && size > fitSize + Math.max(1e-12, size * 1e-9);
  const slippageExceeded = pastLimit && limitBy === 'slippage';
  const bandExceeded = pastLimit && limitBy === 'band';
  const depth = levels && mid !== null ? bookDepthLadder(levels, orderSide, mid) : null;
  // The band is around MARK, the bound around MID: the room left is the
  // band's far edge minus mid, the order's adverse way.
  const maxToleranceApr =
    mid !== null && bandEdge !== null ? Math.max(0, orderSide === 'long' ? bandEdge - mid : mid - bandEdge) : null;

  // Boros charges margin at the MARK rate, not the rate the leg locks
  // (MarginViewUtils `_calcIM`); the fill's distance from mark is a cash cost
  // of its own (`fillVsMarkCost`). The fill rate stands in only on a market
  // with no mark. The IM formula is linear in notional, so collateral units in
  // gives collateral units out. Sized off the RESULTING position, not the
  // delta — Boros nets to one position per (account, market), so that is what
  // the bucket has to carry.
  const marginApr = knownRateOf(leg.market, leg.market.markApr) ? leg.market.markApr : execApr;
  const marginRequired =
    execApr === null || marginApr === null
      ? null
      : borosInitialMarginUsd(leg.market, marginApr, Math.abs(sizing.resultingSize), nowSec);
  if (marginRequired === null && execApr !== null) {
    reasons.push(
      `${leg.market.name} carries no margin coefficient — its initial margin cannot be modelled.`,
    );
  }

  // What a close releases. `marginRequired` is sized off what is LEFT, which
  // a whole close makes 0, so the exit step showed "Margin freed 0".
  const cur = sizing.currentSize;
  const res = sizing.resultingSize;
  const reducing = cur !== 0 && Math.sign(res) !== -Math.sign(cur) && Math.abs(res) < Math.abs(cur);
  const marginReleased = !reducing
    ? 0
    : marginApr === null
      ? null
      : borosInitialMarginUsd(leg.market, marginApr, Math.abs(cur) - Math.abs(res), nowSec);

  // Liquidation is a fact about the position that RESULTS, so its side is the
  // sign of the netted size — not the order's side, and not the side held
  // before this trade.
  const resultingSide =
    sizing.resultingSize > 0 ? 'long' : sizing.resultingSize < 0 ? 'short' : null;
  const liquidationApr =
    execApr === null || resultingSide === null
      ? null
      : borosLiquidationApr(leg.market, execApr, resultingSide, nowSec);
  const suggestedLiquidationApr =
    resultingSide === null ? null : borosSuggestedLiquidationApr(resultingSide, leg.market.markApr);
  const suggestedRaw =
    execApr === null || suggestedLiquidationApr === null || marginRequired === null
      ? null
      : borosMarginForLiquidationRate(leg.market, sizing.resultingSize, execApr, suggestedLiquidationApr, nowSec);
  const suggestedMargin = suggestedRaw === null || marginRequired === null ? null : Math.max(marginRequired, suggestedRaw);

  const estFill = walk ? walk.filledUsd : 0;
  return {
    marketId: leg.market.marketId,
    marketName: leg.market.name,
    venue: leg.market.venue,
    base: leg.market.base,
    direction: leg.direction,
    execApr,
    midApr: leg.market.midApr,
    estSlippageApr,
    worstApr,
    limitApr,
    limitBy,
    slippageExceeded,
    bandExceeded,
    sizeWithinTolerance: fitSize,
    depth,
    maxToleranceApr,
    estFillSize: estFill,
    shortfallSize: Math.max(0, size - estFill),
    bookStatus,
    marginRequired,
    marginReleased,
    liquidationApr,
    suggestedLiquidationApr,
    suggestedMargin,
    slippageApr,
    sizing,
    // Both priced by the caller, which knows the rate and the term.
    takerFeeCost: 0,
    fillVsMarkCost: 0,
  };
}

type SimulateBorosPairLeg = BorosPairLegInput & { size: number };

export interface SimulateBorosPairInput {
  legs: SimulateBorosPairLeg[];
  intent: PairIntent;
  /**
   * Trade ONE leg only, leaving the other untouched (size 0).
   *
   * This is what "complete now at market" needs: after a partial fill the gap
   * is closed by adding to the leg that filled LESS, and trading both legs
   * again would just grow the book at the same imbalance. Modelled here rather
   * than in a separate single-leg path so completion keeps the whole gate —
   * margin, gas, depth, eligibility — instead of a thinner copy of it.
   */
  onlyLeg?: number;
  /** USD per collateral token; null = unpriceable (USD readouts suppressed). */
  collateralPriceUsd: number | null;
  nowSec: number;
  /** Replaces every market's own taker rate when set — mirrors the
   * BOROS_TAKER_FEE_OVERRIDE knob the opportunities scan already honours. */
  takerFeeOverride?: number;
}

/**
 * Price the pair at the entered size. Every spread number that comes out of
 * here is already net of Boros taker and settlement fees; the gross figure is
 * never computed, so it cannot leak into a readout (§3).
 */
export function simulateBorosPair(input: SimulateBorosPairInput): BorosPairSimulation {
  const { intent, nowSec } = input;
  const reasons: string[] = [];

  const sizeFor = (index: number, size: number): number =>
    input.onlyLeg !== undefined && input.onlyLeg !== index ? 0 : size;
  const legs = input.legs.map((leg, i) => simulateLeg(leg, sizeFor(i, leg.size), intent, nowSec, reasons));

  const [first] = input.legs;
  const maturity = first.market.maturity;
  const secondsToMaturity = Math.max(0, maturity - nowSec);

  const takerRate = (m: BorosMarket): number =>
    input.takerFeeOverride !== undefined && input.takerFeeOverride >= 0
      ? input.takerFeeOverride
      : m.takerFeeRate;

  const tradedSizes = legs.map((l) => Math.abs(l.sizing.deltaSize));
  const allIdle = tradedSizes.every((s) => s === 0);
  const priced = input.legs.filter((_, i) => tradedSizes[i] > 0 || allIdle);
  const takerDragApr = priced.reduce((sum, l) => sum + takerRate(l.market), 0);
  const settleDragApr = priced.reduce((sum, l) => sum + l.market.settleFeeApr, 0);
  /**
   * ⚠ SETTLEMENT ONLY. The taker fee is a one-off entry cost with its own
   * line (`costToCrossSize`); settlement accrues over the position's life and
   * genuinely reduces the rate received, so only it belongs inside a "spread"
   * (his call 2026-09-18). `takerDragApr` is published unsubtracted.
   */
  const feeDragApr = settleDragApr;

  const receiveLeg = receiveLegOf(legs);
  if (legs.length === 2 && receiveLeg === null) {
    reasons.push(
      'Both markets point the same way, so they do not offset — no spread is quoted. Flip one to trade a spread.',
    );
  }

  const signs = spreadSigns(legs, receiveLeg);
  const signedSum = (values: number[]): number =>
    values.reduce((sum, v, i) => sum + (signs?.[i] ?? 0) * v, 0);
  const quotable = signs !== null && legs.every((l) => l.execApr !== null);
  const estSpreadApr = quotable ? signedSum(legs.map((l) => l.execApr!)) - feeDragApr : null;
  const mids = input.legs.map((l) => l.market.midApr);
  const midsKnown = input.legs.every((l) => knownRateOf(l.market, l.market.midApr));
  const midSpreadApr = quotable && midsKnown ? signedSum(mids) - feeDragApr : null;
  const tradedSlips = legs.filter((_, i) => tradedSizes[i] > 0).map((l) => l.estSlippageApr);
  const slippageApr = tradedSlips.some((s) => s === null)
    ? null
    : Math.max(0, tradedSlips.reduce<number>((sum, s) => sum + (s ?? 0), 0));
  const worstSpreadApr = quotable ? signedSum(legs.map((l) => l.worstApr!)) - feeDragApr : null;

  legs.forEach((l, i) => {
    const m = input.legs[i].market;
    // Charged on the venue's own time to maturity, as the margin is.
    const years = borosTimeToMaturitySec(m, nowSec) / SECONDS_IN_YEAR;
    l.takerFeeCost = takerRate(m) * tradedSizes[i] * years;
    const pastMark =
      l.execApr === null || !knownRateOf(m, m.markApr)
        ? 0
        : l.sizing.orderSide === 'long'
          ? l.execApr - m.markApr
          : m.markApr - l.execApr;
    l.fillVsMarkCost = Math.max(0, pastMark) * tradedSizes[i] * years;
  });
  const costToCrossSize = legs.reduce((sum, l) => sum + l.takerFeeCost, 0);

  const marginParts = legs.filter((_, i) => tradedSizes[i] > 0).map((l) => l.marginRequired);
  const marginRequiredTotal = marginParts.some((m) => m === null)
    ? null
    : marginParts.reduce<number>((sum, m) => sum + (m ?? 0), 0);
  const suggestedParts = legs.filter((_, i) => tradedSizes[i] > 0).map((l) => l.suggestedMargin);
  const suggestedMarginTotal = suggestedParts.some((m) => m === null)
    ? null
    : suggestedParts.reduce<number>((sum, m) => sum + (m ?? 0), 0);
  const marginReleasedTotal = legs.some((l) => l.marginReleased === null)
    ? null
    : legs.reduce((sum, l) => sum + (l.marginReleased ?? 0), 0);

  const pairTrades = legs.length === 2 && tradedSizes.every((s) => s > 0);
  const hedgedSize =
    legs.length === 1 ? legs[0].estFillSize : pairTrades ? Math.min(legs[0].estFillSize, legs[1].estFillSize) : 0;
  // Dust guard, as in the fill decoder: walkBorosBook accumulates `filled`
  // across levels while decrementing `remaining`, so two legs walking different
  // level counts drift by ~1e-11 at 18-decimal magnitudes. Without this a
  // perfectly matched pair reports itself as partly directional.
  const rawUnhedged = pairTrades ? Math.abs(legs[0].estFillSize - legs[1].estFillSize) : 0;
  const largestSize = Math.max(...input.legs.map((l) => l.size));
  const unhedgedSize = rawUnhedged > Math.max(1e-12, largestSize * 1e-9) ? rawUnhedged : 0;
  // No note for it: a leg that cannot fill whole is the `insufficient-depth`
  // blocker, and that blocker names the size that fills.

  return {
    legs,
    receiveLeg,
    estSpreadApr,
    worstSpreadApr,
    midSpreadApr,
    slippageApr,
    costToCrossSize,
    feeDragApr,
    takerDragApr,
    intent,
    marginRequiredTotal,
    suggestedMarginTotal,
    marginReleasedTotal,
    hedgedSize,
    unhedgedSize,
    collateral: BOROS_TOKEN_SYMBOLS[first.market.tokenId] ?? `token#${first.market.tokenId}`,
    collateralPriceUsd: input.collateralPriceUsd,
    secondsToMaturity,
    reasons,
  };
}

function receiveLegOf(legs: readonly SimulatedLeg[]): number | null {
  if (legs.length === 1) return legs[0].direction === 'short' ? 0 : null;
  if (legs.length !== 2 || legs[0].direction === legs[1].direction) return null;
  return legs[0].direction === 'short' ? 0 : 1;
}

function isHedgedOpenShape(inputs: readonly BorosPairLegInput[], legs: readonly SimulatedLeg[]): boolean {
  // One leg is a spread, or a single that Single mode opens alone, as it does
  // with a zero-size partner when one exists.
  if (inputs.length === 1) return true;
  if (inputs.length !== 2 || inputs.some((l) => isSpreadMarket(l.market))) return false;
  const [a, b] = legs.map((l) => Math.abs(l.sizing.deltaSize));
  return a === 0 || b === 0 || a === b;
}

function spreadSigns(legs: readonly SimulatedLeg[], receiveLeg: number | null): number[] | null {
  if (legs.length === 1) return [legs[0].direction === 'short' ? 1 : -1];
  if (legs.length !== 2 || receiveLeg === null) return null;
  return legs.map((_, i) => (i === receiveLeg ? 1 : -1));
}

// ---------------------------------------------------------------------------
// Margin buckets + confirm gating (§6, §7)
// ---------------------------------------------------------------------------

export interface BorosMarginBucket {
  /** Free collateral in this bucket: netBalance − initial margin already
   * committed. Bonds and pending withdrawals must be excluded UPSTREAM — this
   * module trusts the number it is handed (§6). */
  available: number;
  availableWithOrders?: number;
  /** Whether the bucket holds any position or resting order right now. */
  hasPositionOrOrders: boolean;
}

export interface BorosPairAccountState {
  /** The shared cross bucket for the pair's collateral token; null when the
   * account has no cross bucket in that token at all. */
  cross: BorosMarginBucket | null;
  /** marketId → that market's own isolated bucket, when one exists. */
  isolatedByMarket: Map<number, BorosMarginBucket>;
  /**
   * Prepaid gas the relayer spends submitting these orders, in USD — that is
   * what `Exchange.getGasBalance()` returns (`balanceInUSD`), NOT a collateral
   * amount. Boros charges it from a treasury balance topped up with
   * `payTreasury`, SEPARATELY from trading collateral, so an account with
   * plenty of margin can still be unable to send an order.
   *
   * undefined = not read; no blocker is raised, which is the right default for
   * an install that cannot place orders anyway.
   */
  gasBalanceUsd?: number | null;
  /** The most free cross margin, in USD, in any OTHER coin a gas top-up can be
   * paid from (one with a live single market). An open whose own coin cannot
   * spare the top-up after its legs pays it from there. Unknown = 0. */
  gasFallbackFreeUsd?: number | null;
}

export type BlockerCode =
  | 'ineligible-pair'
  | 'no-size'
  | 'legs-do-not-offset'
  | 'book-unavailable'
  | 'no-depth'
  | 'insufficient-depth'
  | 'slippage-exceeds-max'
  | 'rate-bound-out-of-range'
  | 'isolated-must-switch'
  | 'isolated-short-margin'
  | 'cross-short-margin'
  | 'margin-unknown'
  | 'flip-unacknowledged'
  | 'below-min-order-value'
  | 'stale-simulation'
  | 'mixed-open'
  | 'unhedged-open'
  | 'perp-limit';

export interface PairBlocker {
  code: BlockerCode;
  message: string;
  /** Which leg it is about, when it is about one. */
  leg?: number;
  /** The market it is about — what a remediation button acts on. */
  marketId?: number;
  /** The exact top-up a margin blocker needs, collateral units — the SHORTFALL
   * (required − available), never the total required (§6). */
  shortfall?: number;
  /** The largest size, in the ticket's own terms, that clears this blocker:
   * what the book fills whole inside the order's bound and the venue's band
   * (maxFillableSize), or what the margin funds (attachMaxFundedSize).
   * Absent when it cannot be worked out. */
  maxSize?: number;
  /** `rate-bound-out-of-range`: the furthest rate the venue fills this
   * market to right now, the order's clamped limit. */
  limitApr?: number;
}

/** Blockers a smaller size clears: the book or the bound cannot take this
 * one whole, and orders are fill-or-kill. */
const SIZE_BLOCKERS: ReadonlySet<BlockerCode> = new Set(['insufficient-depth', 'slippage-exceeds-max', 'rate-bound-out-of-range']);
const MARGIN_BLOCKERS: ReadonlySet<BlockerCode> = new Set(['cross-short-margin', 'isolated-short-margin']);
/** What makes a size no offer: the margin still refuses it, or it is under
 * the venue's minimum order. */
const UNSENDABLE: ReadonlySet<BlockerCode> = new Set([...MARGIN_BLOCKERS, 'below-min-order-value']);

/** The share of the largest funded size a margin blocker offers. The mark
 * rate moves between the quote and the send, and margin sized to the last
 * unit is refused when it does. */
const FUNDED_SIZE_USE = 0.99;

/**
 * Puts the LARGEST size the margin funds on the gate's margin blockers
 * (`maxSize`), so the ticket can offer it. The need is not linear in size — a
 * larger order walks further from mark, a reducing leg frees margin before it
 * costs any, a gas top-up is a fixed part — so the size is searched with the
 * gate's own sum instead of solved. Left unset when no size fits, or when the
 * size that fits cannot be sent.
 */
export function attachMaxFundedSize(
  gate: PairGate,
  sim: SimulateBorosPairInput,
  input: Omit<EvaluatePairInput, 'simulation'>,
): void {
  if (!gate.blockers.some((b) => MARGIN_BLOCKERS.has(b.code))) return;
  const blocked = (share: number, codes: ReadonlySet<BlockerCode>): boolean => {
    const simulation = simulateBorosPair({ ...sim, legs: sim.legs.map((l) => ({ ...l, size: l.size * share })) });
    return evaluatePairGate({ ...input, simulation }).blockers.some((b) => codes.has(b.code));
  };
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (blocked(mid, MARGIN_BLOCKERS)) hi = mid;
    else lo = mid;
  }
  const share = lo * FUNDED_SIZE_USE;
  const maxSize = Math.max(...sim.legs.map((l) => l.size)) * share;
  if (!(maxSize > 0) || blocked(share, UNSENDABLE)) return;
  for (const b of gate.blockers) if (MARGIN_BLOCKERS.has(b.code)) b.maxSize = maxSize;
}

/**
 * The largest size every traded leg fills WHOLE: each leg's
 * `sizeWithinTolerance` is an order size, which is the ticket's size, and the
 * pair is one size, so the tightest leg wins. Null when a traded leg has no
 * fit (no book or mid).
 */
export function maxFillableSize(sim: BorosPairSimulation): number | null {
  let max = Number.POSITIVE_INFINITY;
  for (const leg of sim.legs) {
    if (leg.sizing.deltaSize === 0) continue;
    const fit = leg.sizeWithinTolerance;
    if (fit === null) return null;
    max = Math.min(max, fit);
  }
  return Number.isFinite(max) ? max : null;
}

export interface EvaluatePairInput {
  simulation: BorosPairSimulation;
  legs: BorosPairLegInput[];
  account: BorosPairAccountState;
  eligibility: PairEligibility;
  /** The §4 acknowledgement, ticked by the user. */
  opposingAcknowledged: boolean;
  /** When the simulation backing this confirm was produced. */
  simulatedAtMs: number;
  nowMs: number;
}

export interface PairGate {
  /** Confirm unlocks only when this is empty. */
  blockers: PairBlocker[];
  /** Non-blocking things the user must still be told at confirm (§7 TP/SL). */
  warnings: string[];
  /** True when either leg opposes an existing position — the checkbox is
   * required (§4), and its copy has to say which case it is. */
  requiresAcknowledgement: boolean;
  /** The legs that oppose, so the copy can name the market and the size. */
  opposingLegs: number[];
  /** An open's gas top-up cannot come from its own coin after the legs, so the
   * order pays it from the coin with the most free cross margin. */
  gasTopUpFromFallback: boolean;
  /** Each margin account the traded legs draw on: cross first, then any
   * isolated-only leg's own. */
  funding: PairFunding[];
}

/** One margin account a trade draws on, around the trade. Collateral units. */
export interface PairFunding {
  /** null for the cross account; the market for an isolated-only leg's own. */
  marketId: number | null;
  /** Free margin before the trade. */
  availableBefore: number;
  /** …and after its margin, fees and any gas top-up; null when a leg is
   * unpriced. Negative when the legs leave the account short. */
  availableAfter: number | null;
  /** Deposit that puts the account's legs at the suggested liquidation rate
   * (borosSuggestedTopUp); 0 when the free margin covers it. */
  suggestedTopUp: number | null;
}

/**
 * Collateral to deposit so every leg in one margin account liquidates no
 * closer to the mark than the suggested rate, after the margin the account
 * still has free once the trade is in. A leg needs `suggestedMargin` behind
 * it and the trade already reserves `marginRequired`, so the extra is the
 * difference. Cash in an account backs every leg on it at once, so the
 * account needs the LARGEST extra, never the sum. Null when the free margin
 * after the trade is unknown.
 */
export function borosSuggestedTopUp(legs: SimulatedLeg[], availableAfter: number | null): number | null {
  if (availableAfter === null) return null;
  const extra = Math.max(
    0,
    ...legs.map((l) => (l.suggestedMargin === null || l.marginRequired === null ? 0 : l.suggestedMargin - l.marginRequired)),
  );
  return Math.max(0, extra - availableAfter);
}

/**
 * Everything that stands between the user and a confirm. Margin is the subtle
 * one: §7 wants the COMBINED requirement of both legs checked rather than each
 * leg independently, but §6 forbids summing across isolated buckets because
 * those balances are not fungible. Both hold at once — cross legs pool and are
 * checked together against the cross bucket, isolated legs are each checked
 * against their own.
 */
export function evaluatePairGate(input: EvaluatePairInput): PairGate {
  const { simulation: sim, account } = input;
  const blockers: PairBlocker[] = [];
  const warnings: string[] = [];
  const opening = sim.intent !== 'close';
  const ordersKnown = opening && account.cross?.availableWithOrders !== undefined;
  const ordersOf = (leg: BorosPairLegInput): RestingOrderMargin | undefined =>
    ordersKnown && !leg.isolatedOnly ? leg.restingOrderMargin : undefined;
  const crossAvailable = (opening ? account.cross?.availableWithOrders : undefined) ?? account.cross?.available ?? 0;

  const spreadLegs = input.legs.filter((l) => isSpreadMarket(l.market)).length;
  if (sim.intent !== 'close' && spreadLegs > 0 && spreadLegs < input.legs.length) {
    blockers.push({ code: 'mixed-open', message: 'Open with spread or single markets, not both' });
  }

  if (sim.intent === 'open' && !isHedgedOpenShape(input.legs, sim.legs)) {
    blockers.push({
      code: 'unhedged-open',
      message: 'Open one spread market, or two single markets on opposite sides at one size',
    });
  }

  if (!input.eligibility.eligible) {
    blockers.push({
      code: 'ineligible-pair',
      message: input.eligibility.reason ?? 'These two markets cannot be paired',
    });
  }

  const legs = input.legs.map((legIn, index) => ({ index, sim: sim.legs[index], input: legIn }));

  if (legs.every((l) => Math.abs(l.sim.sizing.deltaSize) === 0)) {
    /**
     * "Enter a size" is wrong when a size WAS entered and reduce-only zeroed
     * it — the user is then told to do the one thing they already did, with no
     * hint that the direction is what needs changing. `clampedToClose` already
     * records exactly this, so say which market and why.
     */
    const clamped = legs.filter(
      (l) => l.sim.sizing.clampedToClose && Math.abs(l.sim.sizing.deltaSize) === 0,
    );
    const flat = clamped.filter((l) => l.sim.sizing.currentSize === 0);
    const adding = clamped.filter((l) => l.sim.sizing.currentSize !== 0);
    let message = 'Enter a size to trade';
    if (adding.length) {
      message =
        `Close can only reduce. ${adding.map((l) => l.sim.marketName).join(' and ')} ` +
        `${adding.length > 1 ? 'point' : 'points'} the same way as your position. Flip the direction, or switch to Open.`;
    } else if (flat.length) {
      message = `You hold nothing on ${flat.map((l) => l.sim.marketName).join(' or ')} — there is nothing to close`;
    }
    blockers.push({ code: 'no-size', message });
  }

  if (sim.legs.length === 2 && sim.receiveLeg === null) {
    blockers.push({
      code: 'legs-do-not-offset',
      message: 'Both markets point the same way — flip one to trade a spread',
    });
  }

  for (const { index, sim: leg, input: legIn } of legs) {
    if (Math.abs(leg.sizing.deltaSize) === 0) continue;
    // Boros refuses an order worth under $10 (DEFAULT_MIN_ORDER_VALUE,
    // trade.service) and phrases it as a raw HTTP 400 at the calldata builder —
    // AFTER the user has pressed Confirm. Say it here instead, in the panel
    // that set the size. A delta that lands the position exactly flat is
    // exempt at the venue, so it is exempt here.
    // No collateral price means no USD value to test. Let it through and let
    // the venue answer: blocking on an unknown would refuse valid sizes.
    const value =
      sim.collateralPriceUsd === null
        ? null
        : Math.abs(leg.sizing.deltaSize) * sim.collateralPriceUsd;
    const flattens = leg.sizing.currentSize !== 0 && leg.sizing.resultingSize === 0;
    if (!flattens && value !== null && value <= MIN_ORDER_VALUE_USD) {
      blockers.push({
        code: 'below-min-order-value',
        leg: index,
        marketId: leg.marketId,
        message:
          `${leg.marketName}: this order is worth $${value.toFixed(2)}, and Boros takes nothing ` +
          `at or under $${MIN_ORDER_VALUE_USD} — increase the size.`,
      });
    }
    if (leg.bookStatus === 'unavailable') {
      blockers.push({
        code: 'book-unavailable',
        leg: index,
        marketId: leg.marketId,
        message: `${leg.marketName}: order book unavailable — cannot price this position.`,
      });
    } else if (leg.execApr === null) {
      blockers.push({
        code: 'no-depth',
        leg: index,
        marketId: leg.marketId,
        message: `${leg.marketName}: nothing resting on the side this order would cross.`,
      });
    } else if (leg.bookStatus === 'insufficient-depth') {
      blockers.push({
        code: 'insufficient-depth',
        leg: index,
        marketId: leg.marketId,
        message: `${leg.marketName}: not enough liquidity to fill this size whole.`,
      });
    } else if (leg.slippageExceeded) {
      // Part of the size sits at levels past the user's max slippage, and the
      // order is fill-or-kill, so the venue would refuse all of it. Said here,
      // while the size is still being typed, rather than as a failed order.
      blockers.push({
        code: 'slippage-exceeds-max',
        leg: index,
        marketId: leg.marketId,
        message: `${leg.marketName}: this size fills past your ${pct(leg.slippageApr)} max slippage. Raise max slippage or reduce the size.`,
      });
    } else if (leg.bandExceeded) {
      // The venue's band is the nearer edge, so a wider tolerance does nothing:
      // only a smaller size fills inside it.
      blockers.push({
        code: 'rate-bound-out-of-range',
        leg: index,
        marketId: leg.marketId,
        limitApr: leg.limitApr ?? undefined,
        message: `${leg.marketName}: Boros only fills this market up to ${pct(leg.limitApr ?? 0)} right now. Reduce the size.`,
      });
    }
    if (leg.marginRequired === null && leg.execApr !== null) {
      blockers.push({
        code: 'margin-unknown',
        leg: index,
        marketId: leg.marketId,
        message: `${leg.marketName}: initial margin cannot be modelled, so margin sufficiency is unknown.`,
      });
    }
    // §6A — an isolated bucket with something in it must be emptied and the
    // market switched to cross before this pair can trade. We never switch a
    // margin mode on the user's behalf.
    if (legIn.onIsolatedMargin && legIn.isolatedHasPositionOrOrders && !legIn.isolatedOnly) {
      blockers.push({
        code: 'isolated-must-switch',
        leg: index,
        marketId: leg.marketId,
        message: `${leg.marketName} is on isolated margin with an open position/order. Switch it to cross margin to trade this pair.`,
      });
    }
    if (legIn.hasTpSl) {
      warnings.push(
        `${leg.marketName} has a TP/SL order set — if it triggers, this pair stops being hedged.`,
      );
    }
  }

  // --- Margin sufficiency --------------------------------------------------
  // §6B: an isolated-only market draws on its own bucket and cannot borrow from
  // the cross pool, so its shortfall is reported alone and never summed with
  // another bucket's.
  let crossRequired = 0;
  let crossKnown = true;
  for (const { index, sim: leg, input: legIn } of legs) {
    if (Math.abs(leg.sizing.deltaSize) === 0) continue;
    // What this leg still has to FUND (`legMarginNeed`). Boros takes the fee
    // and the fixed leg out of cash before it checks margin, so margin that
    // covers the position alone is refused. It checks after EACH order
    // (MarketHub.orderAndOtc), so margin one leg frees backs another only
    // because the batch sends the freeing legs first (submitBorosPair
    // `sendFirst`). Unclamped for that reason.
    const required = legMarginNeed(leg, legIn.committedMargin, ordersOf(legIn));
    if (legIn.isolatedOnly) {
      const bucket = account.isolatedByMarket.get(leg.marketId);
      const available = bucket?.available ?? 0;
      if (required !== null && required > available) {
        blockers.push({
          code: 'isolated-short-margin',
          leg: index,
          marketId: leg.marketId,
          shortfall: required - available,
          message: `${leg.marketName} is isolated-only. You need ${fmtSize(required - available)} ${sim.collateral} in its account to open this position.`,
        });
      }
      continue;
    }
    if (required === null) crossKnown = false;
    else crossRequired += required;
  }
  const tradingLegs = sim.legs.filter((l) => Math.abs(l.sizing.deltaSize) > 0).length;
  // A low gas budget makes the order carry its own top-up, paid from this same
  // cross margin in the collateral token (borosApi.autoTopUpCalldata). An
  // opening must afford it on top of the legs' margin, or `payTreasury`'s
  // strict margin check refuses the whole batch at the venue. A close tops up
  // at gas debt (the `reducing` floor in autoTopUpCalldata), or after the
  // relayer refuses it for gas, which it cannot know here.
  const gasBalance = input.account.gasBalanceUsd;
  const topUpBelowUsd = sim.intent === 'close' ? 0 : MIN_GAS_BALANCE_USD;
  const autoTopUpUsd =
    typeof gasBalance === 'number' && gasBalance < topUpBelowUsd
      ? AUTO_TOP_UP_USD + (gasBalance < 0 ? -gasBalance : 0)
      : 0;
  const autoTopUpToken =
    autoTopUpUsd > 0 && sim.collateralPriceUsd !== null && sim.collateralPriceUsd > 0
      ? autoTopUpUsd / sim.collateralPriceUsd
      : 0;
  // An open's top-up runs before its orders. When its own coin cannot spare it
  // on top of the legs, another coin with enough free cross margin pays it, as
  // a close's does, so the open is not blocked for one dollar of gas.
  const openTopUpElsewhere =
    sim.intent !== 'close' &&
    autoTopUpUsd > 0 &&
    autoTopUpToken > 0 &&
    crossKnown &&
    Math.max(0, crossRequired) + autoTopUpToken > crossAvailable &&
    (input.account.gasFallbackFreeUsd ?? 0) >= autoTopUpUsd;
  // A close's top-up runs after its closes and may come from another coin.
  const topUpHere = sim.intent !== 'close' && !openTopUpElsewhere ? autoTopUpToken : 0;
  if (crossKnown && (crossRequired > 0 || topUpHere > 0)) {
    // The top-up is checked alone, before any leg has freed margin, so legs
    // that free margin on balance do not pay for it.
    crossRequired = Math.max(0, crossRequired) + topUpHere;
    const available = crossAvailable;
    if (crossRequired > available) {
      blockers.push({
        code: 'cross-short-margin',
        shortfall: crossRequired - available,
        // "both legs" is a lie on a single-leg ticket: it names a second leg the
        // user never asked for, in the one message that is telling them why
        // their order cannot go out.
        message: `Cross margin is short ${fmtSize(crossRequired - available)} ${sim.collateral} to open ${
          tradingLegs > 2 ? 'all positions' : tradingLegs === 2 ? 'both positions' : 'this position'
        }.`,
      });
    }
  }

  // --- Gas ------------------------------------------------------------------
  // Distinct from margin on purpose: the remedy is `payTreasury`, not a
  // collateral top-up, and conflating them sends the user to the wrong screen.
  const gas = input.account.gasBalanceUsd;
  if (gas === null) {
    warnings.push(
      'Prepaid gas on this Boros account could not be read, so this order may still be refused for gas. ' +
        'This is gas, not trading collateral: topping up your margin will not fix it.',
    );
  } else if (gas !== undefined && gas < topUpBelowUsd && !((sim.collateralPriceUsd ?? 0) > 0)) {
    warnings.push(
      `Boros gas is ${gas <= 0 ? 'empty' : `low (about $${gas.toFixed(2)})`} and the ${sim.collateral} price is unknown, so this order can't top it up. It may be refused. ` +
        'Top up gas in the Boros app.',
    );
  } else if (gas !== undefined && gas < topUpBelowUsd) {
    // NOT a blocker. The order carries its own `payTreasury` and the relayer
    // counts that as a credit when it checks the budget, so a low balance stops
    // nothing. Said anyway because it spends real money.
    //
    // A negative balance is debt the top-up clears on top of its own dollar, so
    // quote the amount rather than the constant.
    const topUp = AUTO_TOP_UP_USD + (gas < 0 ? -gas : 0);
    warnings.push(
      `Prepaid gas on this Boros account is ${gas <= 0 ? 'empty' : `low, about $${gas.toFixed(2)}`}, so this order tops it up as it sends. ` +
        ((sim.intent === 'close' && (account.cross?.available ?? 0) < autoTopUpToken) || openTopUpElsewhere
          ? `Your ${sim.collateral} cross margin cannot spare about $${topUp.toFixed(2)}, so it comes from the coin with the most free cross margin.`
          : `That takes about $${topUp.toFixed(2)} worth of ${sim.collateral} from this market's cross margin, on top of the margin for this trade.`),
    );
  }

  // --- §4 acknowledgement --------------------------------------------------
  const opposingLegs = legs.filter((l) => l.sim.sizing.opposing).map((l) => l.index);
  if (opposingLegs.length > 0 && !input.opposingAcknowledged) {
    blockers.push({
      code: 'flip-unacknowledged',
      message: 'Tick the acknowledgement to confirm what happens to your existing position.',
    });
  }

  // --- §7 staleness --------------------------------------------------------
  const age = input.nowMs - input.simulatedAtMs;
  if (!Number.isFinite(age) || age > SIMULATION_MAX_AGE_MS || age < 0) {
    blockers.push({
      code: 'stale-simulation',
      message: 'The simulation is out of date — waiting for a fresh quote.',
    });
  }

  // --- The largest size that fills whole -------------------------------------
  // Orders are fill-or-kill: a size the book or the bound cannot take whole
  // is refused, so every such blocker says what size would go through.
  if (blockers.some((b) => SIZE_BLOCKERS.has(b.code))) {
    const maxSize = maxFillableSize(sim);
    if (maxSize !== null) {
      for (const b of blockers) if (SIZE_BLOCKERS.has(b.code)) b.maxSize = maxSize;
    }
  }

  // --- Free margin around the trade ------------------------------------------
  // The margin blockers' own sum, per account: a leg that frees margin hands
  // it back to its account, and the after figure says what is left.
  const traded = legs.filter((l) => Math.abs(l.sim.sizing.deltaSize) > 0);
  const fundingOf = (
    marketId: number | null,
    bucket: BorosMarginBucket | null | undefined,
    group: typeof traded,
    extra: number,
  ): PairFunding => {
    const availableBefore = bucket?.available ?? 0;
    const availableAfter = group.some((l) => l.sim.marginRequired === null)
      ? null
      : group.reduce(
          (left, l) => left - (legMarginNeed(l.sim, l.input.committedMargin, ordersOf(l.input)) ?? 0),
          availableBefore - extra,
        );
    return {
      marketId,
      availableBefore,
      availableAfter,
      suggestedTopUp: borosSuggestedTopUp(group.map((l) => l.sim), availableAfter),
    };
  };
  const crossTraded = traded.filter((l) => !l.input.isolatedOnly);
  const funding: PairFunding[] = [
    ...(crossTraded.length > 0
      ? [fundingOf(null, account.cross ? { ...account.cross, available: crossAvailable } : null, crossTraded, sim.intent !== 'close' && !openTopUpElsewhere ? autoTopUpToken : 0)]
      : []),
    ...traded
      .filter((l) => l.input.isolatedOnly)
      .map((l) => fundingOf(l.sim.marketId, account.isolatedByMarket.get(l.sim.marketId), [l], 0)),
  ];

  return {
    blockers,
    warnings,
    requiresAcknowledgement: opposingLegs.length > 0,
    opposingLegs,
    gasTopUpFromFallback: openTopUpElsewhere,
    funding,
  };
}

/**
 * A collateral amount for a user-facing message.
 *
 * Fixed 2dp is wrong here: an eligible pair's collateral may be USDT (amounts
 * in the thousands) or ETH/BTC (amounts in hundredths), and "you need 0.00 ETH"
 * is worse than useless — it reads as "you need nothing" on the exact screen
 * that is blocking the trade. Scale the precision to the magnitude instead.
 */
/** An APR ratio for a user-facing message: 0.0612 → "6.12%". */
const pct = (n: number): string => `${(n * 100).toFixed(2)}%`;

export const fmtSize = (n: number): string => {
  const abs = Math.abs(n);
  if (abs > 0 && abs < 1e-6) return '<0.000001';
  const dp = abs >= 100 ? 2 : abs >= 1 ? 4 : 6;
  return n.toLocaleString('en-US', { maximumFractionDigits: dp });
};

/**
 * The §4 checkbox copy. The spec's sentence describes a FLIP; a delta that
 * only reduces (or lands exactly flat) does something materially different, so
 * it gets its own wording rather than a sentence that overstates it.
 */
export function acknowledgementCopy(leg: SimulatedLeg, collateral: string): string {
  const { sizing } = leg;
  const held = fmtSize(Math.abs(sizing.currentSize));
  const heldSide = sizing.currentSize > 0 ? 'long' : 'short';
  if (sizing.flips) {
    const opened = fmtSize(Math.abs(sizing.resultingSize));
    return `I understand this closes my existing ${leg.marketName} ${heldSide} position of ${held} ${collateral}, realising its PnL, and opens ${opened} ${collateral} in the opposite direction.`;
  }
  if (sizing.resultingSize === 0) {
    return `I understand this closes my existing ${leg.marketName} ${heldSide} position of ${held} ${collateral} in full, realising its PnL.`;
  }
  const reducedTo = fmtSize(Math.abs(sizing.resultingSize));
  return `I understand this reduces my existing ${leg.marketName} ${heldSide} position of ${held} ${collateral} to ${reducedTo} ${collateral}, realising part of its PnL.`;
}
