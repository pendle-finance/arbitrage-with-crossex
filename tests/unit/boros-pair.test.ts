/**
 * Two-leg Boros market entry (src/core/boros/pair.ts): pair eligibility, the
 * per-leg book walk and its sign conventions, the two NET spread numbers, the
 * §4 sizing arithmetic and the confirm gate.
 *
 * Every expectation is hand-derived below — never by calling the code under
 * test. Book APRs carry float noise, so rates are compared with toBeCloseTo.
 */
import { describe, expect, it } from 'vitest';
import type { BorosMarket, BorosOrderBook } from '../../src/core/boros/client';
import {
  acknowledgementCopy,
  attachMaxFundedSize,
  borosSuggestedTopUp,
  evaluatePairGate,
  legMarginNeed,
  maxFillableSize,
  pairEligibility,
  resolveLegSizing,
  simulateBorosPair,
  sizeWithinBound,
  bookDepthLadder,
  DEFAULT_SLIPPAGE_APR,
  MIN_GAS_BALANCE_USD,
  MAX_SLIPPAGE_APR,
  SIMULATION_MAX_AGE_MS,
  type BorosPairAccountState,
  type BorosPairLegInput,
  type EvaluatePairInput,
  type SimulateBorosPairInput,
  type SimulatedLeg,
  type BorosPairSimulation,
} from '../../src/core/boros/pair';
import { SECONDS_IN_YEAR } from '../../src/core/boros/venue';
import { imInputs } from '../helpers/boros-fixtures';

const NOW = 1_752_000_000;
const NOW_MS = NOW * 1000;
const DAY = 86_400;
const MATURITY = NOW + 30 * DAY;
/** Shared duration of the fixture, in years. */
const T = (30 * DAY) / SECONDS_IN_YEAR;
const SIZE = 100_000;

const hlMarket: BorosMarket = {
  maxRateDeviationApr: 0.016,
  marketId: 155,
  tokenId: 3,
  name: 'Hyperliquid ETH 31 Aug 2026',
  venue: 'Hyperliquid',
  base: 'ETH',
  maturity: MATURITY,
  paymentPeriod: 3_600,
  settleFeeApr: 0.001,
  markApr: 0.089,
  floatingApr: 0.088,
  midApr: 0.09,
  notionalOi: 5_000_000,
  takerFeeRate: 0.0005,
  state: 'Normal',
  assetMarkPriceUsd: 1_880,
  spreadVenues: null,
  ...imInputs,
};
const bnMarket: BorosMarket = {
  ...hlMarket,
  marketId: 101,
  name: 'Binance ETHUSDT 31 Aug 2026',
  venue: 'Binance',
  markApr: 0.046,
  midApr: 0.045,
};

/**
 * Both fixture markets charge 5bp taker + 10bp settle.
 *
 * Only SETTLEMENT is netted out of the spread — (0.001 × 2) = 0.002. The
 * taker fee is a one-off entry cost with its own line, published as
 * `takerDragApr` = (0.0005 × 2) = 0.001 and deliberately NOT subtracted.
 */
const FEE_DRAG = 0.002;
const TAKER_DRAG = 0.001;

/** Single deep level per side, so the VWAP is exactly the quoted rate. */
const book = (marketId: number, bidApr: number, askApr: number, size = 20_000_000): BorosOrderBook => ({
  marketId,
  bids: [[bidApr, size]],
  asks: [[askApr, size]],
});

const leg = (over: Partial<BorosPairLegInput> = {}): BorosPairLegInput => ({
  market: hlMarket,
  book: book(155, 0.09, 0.092),
  direction: 'short',
  slippageApr: DEFAULT_SLIPPAGE_APR,
  currentSize: 0,
  ...over,
});

type PairOver = Partial<SimulateBorosPairInput> & { legA?: BorosPairLegInput; legB?: BorosPairLegInput; size?: number };

function simInput(over: PairOver = {}): SimulateBorosPairInput {
  const {
    legA = leg(),
    legB = leg({ market: bnMarket, book: book(101, 0.04, 0.042), direction: 'long' }),
    size = SIZE,
    ...rest
  } = over;
  return {
    legs: [
      { ...legA, size },
      { ...legB, size },
    ],
    intent: 'open',
    collateralPriceUsd: 1,
    nowSec: NOW,
    ...rest,
  };
}

// ---------------------------------------------------------------------------
// §2 eligibility
// ---------------------------------------------------------------------------

describe('pairEligibility', () => {
  it('accepts two live markets sharing collateral and maturity', () => {
    expect(pairEligibility([hlMarket, bnMarket], NOW)).toEqual({
      eligible: true,
      code: null,
      reason: null,
    });
  });

  it('names the collateral mismatch rather than hiding the pair', () => {
    const btcCollateral = { ...bnMarket, tokenId: 1 };
    const res = pairEligibility([hlMarket, btcCollateral], NOW);
    expect(res.eligible).toBe(false);
    expect(res.code).toBe('different-collateral');
    expect(res.reason).toBe('Different collateral — USDT vs BTC');
  });

  it('names the maturity mismatch', () => {
    const later = { ...bnMarket, maturity: MATURITY + DAY };
    expect(pairEligibility([hlMarket, later], NOW).code).toBe('different-maturity');
  });

  it('rejects a leg against itself', () => {
    expect(pairEligibility([hlMarket, hlMarket], NOW).code).toBe('same-market');
  });

  it('rejects a matured or halted market', () => {
    expect(pairEligibility([hlMarket, { ...bnMarket, maturity: NOW - 1 }], NOW).code).toBe(
      'not-tradable',
    );
    expect(pairEligibility([hlMarket, { ...bnMarket, state: 'Halted' }], NOW).code).toBe(
      'not-tradable',
    );
  });

  it('does NOT consult margin mode — that decides where margin sits, not validity', () => {
    // Same inputs, and the caller's isolated-only flags live elsewhere entirely.
    expect(pairEligibility([hlMarket, bnMarket], NOW).eligible).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// §4 sizing arithmetic
// ---------------------------------------------------------------------------

describe('resolveLegSizing', () => {
  it('opens from flat', () => {
    const s = resolveLegSizing(0, 100, 'long', 'open');
    expect(s).toMatchObject({ currentSize: 0, deltaSize: 100, resultingSize: 100, opposing: false, flips: false });
  });

  it('adds to a same-direction position', () => {
    const s = resolveLegSizing(60, 100, 'long', 'open');
    expect(s.resultingSize).toBe(160);
    expect(s.opposing).toBe(false);
  });

  it('reduces an opposing position without crossing zero', () => {
    const s = resolveLegSizing(150, 100, 'short', 'open');
    expect(s.deltaSize).toBe(-100);
    expect(s.resultingSize).toBe(50);
    expect(s.opposing).toBe(true);
    expect(s.flips).toBe(false);
  });

  it('crosses through zero when the size exceeds the position', () => {
    const s = resolveLegSizing(40, 100, 'short', 'open');
    expect(s.resultingSize).toBe(-60);
    expect(s.opposing).toBe(true);
    expect(s.flips).toBe(true);
  });

  it('landing exactly flat closes but does not re-open', () => {
    const s = resolveLegSizing(100, 100, 'short', 'open');
    expect(s.resultingSize).toBe(0);
    expect(s.opposing).toBe(true);
    expect(s.flips).toBe(false);
  });

  it('close intent clamps to the position and can never flip it', () => {
    const s = resolveLegSizing(40, 100, 'short', 'close');
    expect(s.deltaSize).toBe(-40);
    expect(s.resultingSize).toBe(0);
    expect(s.flips).toBe(false);
    expect(s.clampedToClose).toBe(true);
  });

  it('close intent on a flat or same-direction market does nothing', () => {
    expect(resolveLegSizing(0, 100, 'short', 'close').deltaSize).toBe(0);
  });

  it('orderSide agrees with the leg: an open adds on its side, a close only reduces', () => {
    expect(resolveLegSizing(0, 100, 'long', 'open').orderSide).toBe('long');
    expect(resolveLegSizing(100, 100, 'long', 'open').orderSide).toBe('long');
    expect(resolveLegSizing(100, 40, 'short', 'close').orderSide).toBe('short');
    expect(resolveLegSizing(40, 100, 'long', 'close').deltaSize).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// §3 simulation
// ---------------------------------------------------------------------------

describe('simulateBorosPair', () => {
  it('walks each leg on the side it actually crosses', () => {
    const sim = simulateBorosPair(simInput());
    // Leg A is receive-fixed → hits HL's BIDS at 0.09.
    expect(sim.legs[0].execApr).toBeCloseTo(0.09, 12);
    // Leg B is pay-fixed → lifts BN's ASKS at 0.042.
    expect(sim.legs[1].execApr).toBeCloseTo(0.042, 12);
    expect(sim.receiveLeg).toBe(0);
  });

  it('quotes the estimated spread net of SETTLEMENT only — the taker fee is not netted', () => {
    const sim = simulateBorosPair(simInput());
    // 0.09 − 0.042 − 0.002 = 0.046. The taker drag (0.001) is published
    // separately and stays OUT of the spread: it is a one-off entry cost
    // with its own line, not part of the rate the pair locks.
    expect(sim.estSpreadApr).toBeCloseTo(0.09 - 0.042 - FEE_DRAG, 12);
    expect(sim.takerDragApr).toBeCloseTo(TAKER_DRAG, 12);
    // The all-in figure a caller can still reconstruct.
    expect(sim.estSpreadApr! - sim.takerDragApr).toBeCloseTo(0.09 - 0.042 - 0.003, 12);
    expect(sim.feeDragApr).toBeCloseTo(FEE_DRAG, 12);
  });

  it('still prices the mid spread, slippage and the mid-anchored bound when BOTH mids are negative', () => {
    // A `mid > 0` guard read a negative-funding market as "no mid": the
    // spread/slippage went blank and the rate bound silently fell back to the
    // fill instead of mid ± tolerance. 0 is the feed's "none"; a sign is not.
    const sim = simulateBorosPair(
      simInput({
        legA: leg({ market: { ...hlMarket, midApr: -0.02 }, book: book(155, -0.02, -0.018) }),
        legB: leg({ market: { ...bnMarket, midApr: -0.05 }, book: book(101, -0.05, -0.048), direction: 'long' }),
      }),
    );
    expect(sim.midSpreadApr).toBeCloseTo(-0.02 - -0.05 - FEE_DRAG, 12);
    expect(sim.slippageApr).not.toBeNull();
    expect(sim.legs[0].worstApr).toBeCloseTo(-0.02 - DEFAULT_SLIPPAGE_APR, 12);
    expect(sim.legs[1].worstApr).toBeCloseTo(-0.05 + DEFAULT_SLIPPAGE_APR, 12);
  });

  it('reports SLIPPAGE as the distance from mid, not the unused tolerance', () => {
    const worse = {
      legA: leg({ book: book(155, 0.088, 0.092) }),
      legB: leg({ market: bnMarket, book: book(101, 0.04, 0.048), direction: 'long' as const }),
    };
    const sim = simulateBorosPair(simInput(worse));
    expect(sim.midSpreadApr).toBeCloseTo(0.09 - 0.045 - FEE_DRAG, 12);
    expect(sim.slippageApr).toBeCloseTo(Math.abs(0.09 - 0.045 - (0.088 - 0.048)), 12);
    const wide = simulateBorosPair(
      simInput({
        legA: { ...worse.legA, slippageApr: 0.05 },
        legB: { ...worse.legB, slippageApr: 0.05 },
      }),
    );
    expect(wide.slippageApr).toBeCloseTo(sim.slippageApr!, 12);
    expect(wide.worstSpreadApr).not.toBeCloseTo(sim.worstSpreadApr!, 6);
  });

  it('a close counts each leg worse than its mid as slippage: 7.00 bought at 7.02, 5.00 sold at 4.99', () => {
    const legA = leg({ market: { ...hlMarket, midApr: 0.07 }, book: book(155, 0.0698, 0.0702), currentSize: -SIZE, direction: 'long' });
    const legB = leg({ market: { ...bnMarket, midApr: 0.05 }, book: book(101, 0.0499, 0.0501), currentSize: SIZE, direction: 'short' });
    const sim = simulateBorosPair(simInput({ legA, legB, intent: 'close' }));
    expect(sim.slippageApr).toBeCloseTo(0.0003, 12);
  });

  it('an open that fills better than mid shows no slippage', () => {
    const legA = leg({ book: book(155, 0.09001, 0.092) });
    const legB = leg({ market: bnMarket, book: book(101, 0.04, 0.045), direction: 'long' });
    const sim = simulateBorosPair(simInput({ legA, legB }));
    expect(sim.slippageApr).toBe(0);
  });

  it('charges ONE leg\'s fees on a single-leg ticket, not the pair\'s', () => {
    // A single-leg ticket carries a borrowed partner sized to zero so the pair
    // shape stays valid. That phantom leg must not be billed: quoting the full
    // pair drag on a one-leg trade overstates the cost by exactly one leg, and
    // the error propagates into estSpreadApr and the net APR built on it.
    const sim = simulateBorosPair(simInput({ onlyLeg: 0 }));
    // Each fixture market charges 5bp taker + 10bp settle = 0.0015 per leg.
    expect(sim.feeDragApr).toBeCloseTo(FEE_DRAG / 2, 12);
    expect(sim.feeDragApr).toBeLessThan(FEE_DRAG);
  });

  it('still quotes the pair\'s fees before a size is entered', () => {
    // With size 0 NEITHER leg trades, but the ticket is still a pair ticket —
    // reporting zero drag would read as "this trade is free".
    const sim = simulateBorosPair(simInput({ size: 0 }));
    expect(sim.feeDragApr).toBeCloseTo(FEE_DRAG, 12);
  });

  it('compounds BOTH tolerances into the worst case — never just one leg', () => {
    const sim = simulateBorosPair(simInput());
    // Anchored on the two MIDS (0.09 / 0.045), not the fills: receive leg
    // slips DOWN, pay leg slips UP, and the two give-ups add.
    const midSpread = 0.09 - 0.045 - FEE_DRAG;
    expect(sim.worstSpreadApr).toBeCloseTo(midSpread - 2 * DEFAULT_SLIPPAGE_APR, 12);
    // Explicitly: it is worse than moving one leg alone would suggest.
    expect(sim.worstSpreadApr!).toBeLessThan(midSpread - DEFAULT_SLIPPAGE_APR);
  });

  it('moves the worst case live with the slippage setting, leaving the estimate alone', () => {
    const tight = simulateBorosPair(
      simInput({
        legA: leg({ slippageApr: 0.0001 }),
        legB: leg({ market: bnMarket, book: book(101, 0.04, 0.042), direction: 'long', slippageApr: 0.0001 }),
      }),
    );
    const est = 0.09 - 0.042 - FEE_DRAG;
    expect(tight.estSpreadApr).toBeCloseTo(est, 12);
    // The bound anchors on each book's MID (0.09 / 0.045), not on the fill:
    // Est. and Max measure from the same number.
    expect(tight.worstSpreadApr).toBeCloseTo(0.09 - 0.045 - FEE_DRAG - 0.0002, 12);
    expect(tight.legs[0].worstApr).toBeCloseTo(0.09 - 0.0001, 12);
    expect(tight.legs[1].worstApr).toBeCloseTo(0.045 + 0.0001, 12);
  });

  it('measures Est. from mid the adverse way, and blocks a fill past the bound', () => {
    // Leg A is receive-fixed: bids at 0.080 against a 0.090 mid is 1.00%
    // of adverse slippage, past a 0.25% tolerance. Nothing on the book sits
    // inside the order's limit, so the gate refuses it up front.
    const sim = simulateBorosPair(
      simInput({
        legA: leg({ book: book(hlMarket.marketId, 0.08, 0.082), slippageApr: 0.0025 }),
        legB: leg({ market: bnMarket, book: book(101, 0.044, 0.046), direction: 'long', slippageApr: 0.0025 }),
      }),
    );
    expect(sim.legs[0].estSlippageApr).toBeCloseTo(0.01, 12);
    expect(sim.legs[0].slippageExceeded).toBe(true);
    expect(sim.legs[1].estSlippageApr).toBeCloseTo(0.001, 12);
    expect(sim.legs[1].slippageExceeded).toBe(false);
    const g = evaluatePairGate(gateInput({ simulation: sim }));
    const blocker = g.blockers.find((b) => b.code === 'slippage-exceeds-max');
    expect(blocker).toBeDefined();
    expect(blocker!.leg).toBe(0);
    expect(blocker!.message).toMatch(/past your 0\.25% max slippage\. Raise max slippage/);
  });

  it("clamps the order's limit inside the venue band, so a wide tolerance never blocks by itself", () => {
    /**
     * The venue refuses an order reaching past mark ± maxRateDeviationApr
     * ("Executed Rate Out of Range"), whatever tolerance the user set. So the
     * order carries the nearer edge (his call 2026-11-09).
     *
     * hlMarket marks 8.9% with a 1.6% cap ⇒ the floor is 7.3%, and the limit
     * may use 90% of the 1.7% room below the 9% mid: 7.47%. A 2% tolerance
     * (bound 7%) is clamped there, and a fill at 9% goes through.
     */
    const sim = simulateBorosPair(simInput({ legA: leg({ slippageApr: 0.02 }), size: 1_000 }));
    expect(sim.legs[0].worstApr).toBeCloseTo(0.07, 12); // the user's bound, as shown
    expect(sim.legs[0].limitApr).toBeCloseTo(0.0747, 12); // what the order carries
    expect(sim.legs[0].limitBy).toBe('band');
    const g = evaluatePairGate(gateInput({ simulation: sim }));
    expect(g.blockers.map((b) => b.code)).not.toContain('rate-bound-out-of-range');
    expect(g.blockers.map((b) => b.code)).not.toContain('slippage-exceeds-max');
  });

  it('says Boros\'s band, not the slippage, stopped a size whose last level sits past it', () => {
    // Bids 9% / 8% / 7.2% against the 7.47% clamped limit: 200k fills whole,
    // 250k needs the 7.2% level. Widening the 3% tolerance would not help.
    const ladder: BorosOrderBook = { marketId: 155, bids: [[0.09, 100_000], [0.08, 100_000], [0.072, 100_000]], asks: [[0.092, 100_000]] };
    const sim = simulateBorosPair(simInput({ legA: leg({ book: ladder, slippageApr: 0.03 }), size: 250_000 }));
    expect(sim.legs[0].sizeWithinTolerance).toBe(200_000);
    expect(sim.legs[0].bandExceeded).toBe(true);
    expect(sim.legs[0].slippageExceeded).toBe(false);
    const g = evaluatePairGate(gateInput({ simulation: sim }));
    const blocker = g.blockers.find((b) => b.code === 'rate-bound-out-of-range');
    expect(blocker).toMatchObject({ leg: 0, maxSize: 200_000 });
    expect(blocker!.limitApr).toBeCloseTo(0.0747, 12);
    expect(blocker!.message).toMatch(/Boros only fills this market up to 7\.47% right now\. Reduce the size\./);
    expect(g.blockers.map((b) => b.code)).not.toContain('slippage-exceeds-max');
  });

  it('allows a bound that sits inside the venue band', () => {
    // The fixture's default 0.25% tolerance puts leg A's bound at 8.75%,
    // inside 7.3%–10.5% — no blocker.
    const g = evaluatePairGate(gateInput({ simulation: simulateBorosPair(simInput()) }));
    expect(g.blockers.find((b) => b.code === 'rate-bound-out-of-range')).toBeUndefined();
  });

  it('honours a per-leg slippage override', () => {
    const sim = simulateBorosPair(
      simInput({
        legA: leg({ slippageApr: 0.001 }),
        legB: leg({ market: bnMarket, book: book(101, 0.04, 0.042), direction: 'long', slippageApr: 0.004 }),
      }),
    );
    expect(sim.worstSpreadApr).toBeCloseTo(0.09 - 0.045 - FEE_DRAG - 0.005, 12);
  });

  it('clamps a runaway tolerance', () => {
    const sim = simulateBorosPair(simInput({ legA: leg({ slippageApr: 99 }) }));
    expect(sim.legs[0].slippageApr).toBe(MAX_SLIPPAGE_APR);
  });

  it('charges margin per leg off the RESULTING netted position', () => {
    const sim = simulateBorosPair(simInput());
    // IM = N × max(|mark|, floor) × max(DTM, tThresh) / 365 × kIM, with the
    // fixture's floor ≈ 0.08004 dominating leg B's 4.6% mark. Leg A fills at
    // 9% and is charged at its 8.9% mark.
    const floor = 1.00005 ** (770 * 2) - 1;
    const dtmDays = 30;
    const imA = (SIZE * 0.089 * dtmDays * imInputs.kIM) / 365;
    const imB = (SIZE * floor * dtmDays * imInputs.kIM) / 365;
    expect(sim.legs[0].marginRequired).toBeCloseTo(imA, 6);
    expect(sim.legs[1].marginRequired).toBeCloseTo(imB, 6);
    expect(sim.marginRequiredTotal).toBeCloseTo(imA + imB, 6);
    // Not symmetric — the point of showing it per leg.
    expect(sim.legs[0].marginRequired).not.toBeCloseTo(sim.legs[1].marginRequired!, 6);
  });

  it('reports where the RESULTING position liquidates, solved as the contract does', () => {
    const sim = simulateBorosPair(simInput());
    const { kIM, kMM } = imInputs;
    // Leg A SHORT at 9%, above the floor: MM grows with the mark, so
    // liq = 9% × (1 + kIM) / (1 + kMM). DTM (30d) beats the 5d threshold.
    expect(sim.legs[0].liquidationApr).toBeCloseTo((0.09 * (1 + kIM)) / (1 + kMM), 9);
    // Leg B LONG at 4.2%: the floor (≈8.004%) sets the margin and the MM,
    // and the position loses when the rate FALLS.
    const floor = 1.00005 ** (770 * 2) - 1;
    expect(sim.legs[1].liquidationApr).toBeCloseTo(0.042 - floor * (kIM - kMM), 9);
  });

  it('has no liquidation rate for a leg that ends flat or a market without kMM', () => {
    // A close that ends flat is not a position: nothing to liquidate.
    // A close ORDER runs opposite to the side held: long to close a short.
    const flat = simulateBorosPair(
      simInput({ intent: 'close', legA: leg({ currentSize: -SIZE, direction: 'long' }) }),
    );
    expect(flat.legs[0].sizing.resultingSize).toBe(0);
    expect(flat.legs[0].liquidationApr).toBeNull();
    // A market whose config carried no maintenance coefficient cannot be modelled.
    const noMm = simulateBorosPair(simInput({ legA: leg({ market: { ...hlMarket, kMM: 0 } }) }));
    expect(noMm.legs[0].liquidationApr).toBeNull();
  });

  it('totals the taker fee over BOTH legs\' own sizes when they differ', () => {
    // A close of SIZE where B only holds 40%: B clamps to what it holds, so
    // the deltas differ and the fee is what each leg pays.
    const sim = simulateBorosPair(
      simInput({
        intent: 'close',
        legA: leg({ market: hlMarket, book: book(hlMarket.marketId, 0.088, 0.09), direction: 'short', currentSize: SIZE }),
        legB: leg({ market: bnMarket, book: book(bnMarket.marketId, 0.044, 0.046), direction: 'long', currentSize: -SIZE * 0.4 }),
      }),
    );
    const sizeA = Math.abs(sim.legs[0].sizing.deltaSize);
    const sizeB = Math.abs(sim.legs[1].sizing.deltaSize);
    expect(sizeA).toBeCloseTo(SIZE, 6);
    expect(sizeB).toBeCloseTo(SIZE * 0.4, 6);
    expect(sim.costToCrossSize).toBeCloseTo(sim.legs[0].takerFeeCost + sim.legs[1].takerFeeCost, 10);
    expect(sim.costToCrossSize).toBeCloseTo(0.0005 * sizeA * T + 0.0005 * sizeB * T, 8);
  });

  it('prices cost-to-cross off taker fees × size × years', () => {
    const sim = simulateBorosPair(simInput());
    expect(sim.costToCrossSize).toBeCloseTo(0.001 * SIZE * T, 8);
  });

  it('reports the largest size each leg fills WHOLE inside its bound, independent of the size entered', () => {
    // HL asks 0.092 / 0.094 / 0.10 (100k each) against a 0.09 mid, tolerance
    // 0.005 → bound 0.095: the first two levels sit inside it, the third does
    // not, and a FOK takes nothing from a level past its tick. 200k, whatever
    // size the ticket asked for — the VWAP rule said 280k, and the venue
    // refused the 80k it counted from the far level.
    const ladder: BorosOrderBook = { marketId: 155, bids: [[0.09, 100_000]], asks: [[0.092, 100_000], [0.094, 100_000], [0.1, 100_000]] };
    const small = simulateBorosPair(simInput({ legA: leg({ book: ladder, direction: 'long', slippageApr: 0.005 }), size: 10_000 }));
    // Inside the 300k the book holds, past the 200k inside the limit.
    const large = simulateBorosPair(simInput({ legA: leg({ book: ladder, direction: 'long', slippageApr: 0.005 }), size: 250_000 }));
    expect(small.legs[0].sizeWithinTolerance).toBe(200_000);
    expect(large.legs[0].sizeWithinTolerance).toBe(200_000);
    // 250k AVERAGES 9.44%, inside the 9.5% bound, but its last 50k sit at
    // 10%: the venue would refuse the fill-or-kill, so the gate does too.
    expect(large.legs[0].execApr).toBeLessThan(0.095);
    expect(large.legs[0].slippageExceeded).toBe(true);
    expect(small.legs[0].slippageExceeded).toBe(false);
    const blocked = evaluatePairGate(gateInput({ simulation: large })).blockers.find((b) => b.code === 'slippage-exceeds-max');
    expect(blocked).toMatchObject({ leg: 0, maxSize: 200_000 });
    // The ladder the figure is read off: the same whatever was asked, so a
    // caller can answer "what tolerance does size s need" for any s.
    const rungs = small.legs[0].depth as Array<[number, number]>;
    expect(rungs.map(([a]) => +a.toFixed(6))).toEqual([0.002, 0.004, 0.01]);
    expect(rungs.map(([, c]) => c)).toEqual([100_000, 200_000, 300_000]);
    expect(large.legs[0].depth).toEqual(small.legs[0].depth);
    // No book → nothing to size against.
    const bookless = simulateBorosPair(simInput({ legA: leg({ book: null }) })).legs[0];
    expect(bookless.sizeWithinTolerance).toBeNull();
    expect(bookless.depth).toBeNull();
  });

  it("reports the widest tolerance whose bound stays inside the venue's rate band", () => {
    // Band = mark ± cap, bound = mid ± tolerance. A BUY's bound moves up, so
    // its room is (mark + cap) − mid; a SELL's moves down: mid − (mark − cap).
    const market = { ...leg().market, markApr: 0.09, midApr: 0.092, maxRateDeviationApr: 0.02 };
    const buy = simulateBorosPair(simInput({ legA: leg({ market, direction: 'long' }) })).legs[0];
    const sell = simulateBorosPair(simInput({ legA: leg({ market, direction: 'short' }) })).legs[0];
    expect(buy.maxToleranceApr).toBeCloseTo(0.018, 12);
    expect(sell.maxToleranceApr).toBeCloseTo(0.022, 12);
    // No cap reported → left to the venue, not guessed.
    const capless = simulateBorosPair(simInput({ legA: leg({ market: { ...market, maxRateDeviationApr: 0 } }) })).legs[0];
    expect(capless.maxToleranceApr).toBeNull();
  });


  it("caps the fit at the venue's own band when the tolerance reaches past it", () => {
    // Mark 0.089, max deviation 0.016 → the venue refuses past 0.105, and the
    // limit uses 90% of the room above the 0.09 mid: 0.1035. A 0.02
    // tolerance bounds the user at 0.11, but the order is sent at 0.1035,
    // so the 0.104 and 0.108 levels are off limits.
    const ladder: BorosOrderBook = { marketId: 155, bids: [[0.09, 100_000]], asks: [[0.095, 100_000], [0.104, 100_000], [0.108, 100_000]] };
    const sim = simulateBorosPair(simInput({ legA: leg({ book: ladder, direction: 'long', slippageApr: 0.02 }), size: 10_000 }));
    expect(sim.legs[0].worstApr).toBeCloseTo(0.11, 9);
    expect(sim.legs[0].limitApr).toBeCloseTo(0.1035, 9);
    expect(sim.legs[0].limitBy).toBe('band');
    expect(sim.legs[0].sizeWithinTolerance).toBe(100_000);
  });
  it('reports a thin book as a real fill plus a shortfall, never an invented rate', () => {
    const thin = book(155, 0.09, 0.092, 40_000);
    const sim = simulateBorosPair(simInput({ legA: leg({ book: thin }) }));
    expect(sim.legs[0].estFillSize).toBe(40_000);
    expect(sim.legs[0].shortfallSize).toBe(60_000);
    expect(sim.legs[0].bookStatus).toBe('insufficient-depth');
    // The rate it CAN get is still quoted — only the size falls short.
    expect(sim.legs[0].execApr).toBeCloseTo(0.09, 12);
    expect(sim.hedgedSize).toBe(40_000);
    expect(sim.unhedgedSize).toBe(60_000);
    // No "left directional" note: the order is fill-or-kill, so it does not send.
    expect(sim.reasons.join(' ')).not.toMatch(/directional/);
  });

  it('blocks a thin book rather than part-filling it, and names the largest size that fills whole', () => {
    // Orders are fill-or-kill: 40k of a 100k order is no fill at all.
    const thin = book(155, 0.09, 0.092, 40_000);
    const sim = simulateBorosPair(simInput({ legA: leg({ book: thin }) }));
    const g = evaluatePairGate(gateInput({ simulation: sim }));
    const blocker = g.blockers.find((b) => b.code === 'insufficient-depth');
    expect(blocker).toMatchObject({ leg: 0, maxSize: 40_000 });
    expect(blocker!.message).toBe(`${sim.legs[0].marketName}: not enough liquidity to fill this size whole.`);
    expect(sim.reasons.join(' ')).not.toMatch(/fill short/);
  });

  it('states the largest size as the tightest leg\'s fit', () => {
    const sim = simulateBorosPair(simInput()) as BorosPairSimulation;
    const withFit = (fitA: number, fitB: number): BorosPairSimulation => ({
      ...sim,
      legs: sim.legs.map((l, i) => ({ ...l, sizeWithinTolerance: i === 0 ? fitA : fitB })),
    });
    // The tighter leg wins: the pair is one size.
    expect(maxFillableSize(withFit(30, 50))).toBe(30);
    expect(maxFillableSize({ ...withFit(30, 50), legs: [{ ...sim.legs[0], sizeWithinTolerance: null }] })).toBeNull();
  });

  it('refuses to quote a spread when the legs do not offset', () => {
    const sim = simulateBorosPair(
      simInput({ legB: leg({ market: bnMarket, book: book(101, 0.04, 0.042), direction: 'short' }) }),
    );
    expect(sim.receiveLeg).toBeNull();
    expect(sim.estSpreadApr).toBeNull();
    expect(sim.worstSpreadApr).toBeNull();
    expect(sim.reasons.join(' ')).toContain('do not offset');
  });

  it('degrades to null with a reason when a book is unavailable', () => {
    const sim = simulateBorosPair(simInput({ legA: leg({ book: null }) }));
    expect(sim.legs[0].execApr).toBeNull();
    expect(sim.legs[0].bookStatus).toBe('unavailable');
    expect(sim.estSpreadApr).toBeNull();
    expect(sim.reasons.join(' ')).toContain('order book unavailable');
  });

  it('surfaces no gross spread anywhere on the result', () => {
    const sim = simulateBorosPair(simInput());
    const gross = 0.09 - 0.042;
    // The pre-cost 0.048 must not appear as any quoted spread field, and no
    // field may carry it under another name.
    expect(sim.estSpreadApr).not.toBeCloseTo(gross, 9);
    expect(sim.worstSpreadApr).not.toBeCloseTo(gross, 9);
    const aprFields = Object.entries(sim).filter(([k]) => k.endsWith('Apr'));
    expect(aprFields.length).toBeGreaterThan(0);
    for (const [, v] of aprFields) {
      if (typeof v === 'number') expect(v).not.toBeCloseTo(gross, 9);
    }
  });
});

// ---------------------------------------------------------------------------
// §6 / §7 confirm gate
// ---------------------------------------------------------------------------

const account = (over: Partial<BorosPairAccountState> = {}): BorosPairAccountState => ({
  cross: { available: 1_000_000, hasPositionOrOrders: false },
  isolatedByMarket: new Map(),
  ...over,
});

type GateOver = Partial<EvaluatePairInput> & { legA?: BorosPairLegInput; legB?: BorosPairLegInput };

function gateInput(over: GateOver = {}): EvaluatePairInput {
  const {
    legA = leg(),
    legB = leg({ market: bnMarket, book: book(101, 0.04, 0.042), direction: 'long' }),
    ...rest
  } = over;
  return {
    simulation: simulateBorosPair(simInput()),
    legs: [legA, legB],
    account: account(),
    eligibility: pairEligibility([hlMarket, bnMarket], NOW),
    opposingAcknowledged: false,
    simulatedAtMs: NOW_MS,
    nowMs: NOW_MS,
    ...rest,
  };
}

const codes = (g: { blockers: Array<{ code: string }> }) => g.blockers.map((b) => b.code);

describe('borosSuggestedTopUp', () => {
  const legOf = (marginRequired: number | null, suggestedMargin: number | null) =>
    ({ marginRequired, suggestedMargin }) as unknown as SimulatedLeg;

  it('needs the LARGEST leg extra, not the sum, less the free margin left', () => {
    // Extras 3 and 5: one deposit backs both legs of one account.
    expect(borosSuggestedTopUp([legOf(1, 4), legOf(2, 7)], 1.5)).toBeCloseTo(3.5, 12);
  });

  it('is 0 when free margin covers it, and a short account first needs its shortfall', () => {
    expect(borosSuggestedTopUp([legOf(1, 4)], 10)).toBe(0);
    expect(borosSuggestedTopUp([legOf(1, 4)], -2)).toBe(5);
    expect(borosSuggestedTopUp([legOf(1, null)], -2)).toBe(2);
  });

  it('is null without a free-margin figure, and ignores a leg with no suggestion', () => {
    expect(borosSuggestedTopUp([legOf(1, 4)], null)).toBeNull();
    expect(borosSuggestedTopUp([legOf(1, null)], 0)).toBe(0);
  });
});

describe('evaluatePairGate — funding', () => {
  it('states the cross account before and after: margin less what is already posted, and fees', () => {
    const sim = simulateBorosPair(simInput());
    const g = evaluatePairGate(gateInput({ simulation: sim, account: account({ gasBalanceUsd: 100 }) }));
    const spent = sim.legs.reduce((sum, l) => sum + (l.marginRequired ?? 0) + l.takerFeeCost, 0);
    expect(g.funding).toHaveLength(1);
    expect(g.funding[0].marketId).toBeNull();
    expect(g.funding[0].availableBefore).toBe(1_000_000);
    expect(g.funding[0].availableAfter).toBeCloseTo(1_000_000 - spent, 6);
    expect(g.funding[0].suggestedTopUp).toBe(borosSuggestedTopUp(sim.legs, g.funding[0].availableAfter));
  });

  it('asks for a top-up only past the free margin left after the trade', () => {
    const sim = simulateBorosPair(simInput());
    const extra = Math.max(...sim.legs.map((l) => (l.suggestedMargin ?? 0) - (l.marginRequired ?? 0)));
    const spent = sim.legs.reduce((sum, l) => sum + (l.marginRequired ?? 0) + l.takerFeeCost, 0);
    expect(extra).toBeGreaterThan(0);
    const tight = evaluatePairGate(
      gateInput({ simulation: sim, account: account({ cross: { available: spent, hasPositionOrOrders: false }, gasBalanceUsd: 100 }) }),
    );
    expect(tight.funding[0].suggestedTopUp).toBeCloseTo(extra, 6);
    const roomy = evaluatePairGate(
      gateInput({ simulation: sim, account: account({ cross: { available: spent + extra, hasPositionOrOrders: false }, gasBalanceUsd: 100 }) }),
    );
    expect(roomy.funding[0].suggestedTopUp).toBe(0);
  });
});

describe('evaluatePairGate', () => {
  it('unlocks a clean pair', () => {
    expect(evaluatePairGate(gateInput()).blockers).toEqual([]);
  });

  /**
   * Boros refuses an order worth $10 or less and says so as a raw HTTP 400 at
   * the calldata builder — AFTER Confirm. The gate says it while the size is
   * still being typed.
   */
  it('blocks a leg worth $10 or less, and says which leg and how much', () => {
    const g = evaluatePairGate(gateInput({ simulation: simulateBorosPair(simInput({ size: 9 })) }));
    const blocker = g.blockers.find((b) => b.code === 'below-min-order-value');
    expect(blocker).toBeDefined();
    expect(blocker!.message).toMatch(/worth \$9\.00/);
    expect(blocker!.message).toMatch(/at or under \$10/);
  });

  it('blocks the boundary too — the venue prices $10 of USDT at $9.998', () => {
    const g = evaluatePairGate(gateInput({ simulation: simulateBorosPair(simInput({ size: 10 })) }));
    expect(codes(g)).toContain('below-min-order-value');
  });

  it('lets a size past the floor through', () => {
    const g = evaluatePairGate(gateInput({ simulation: simulateBorosPair(simInput({ size: 11 })) }));
    expect(codes(g)).not.toContain('below-min-order-value');
  });

  /** A delta that lands exactly flat is exempt at the venue
   * (`prePositionSignedSize === -orderSignedSize`), so it is exempt here — a
   * small position must never be trapped by the floor that opened it. */
  it('never traps a small position: an exact close is exempt from the floor', () => {
    // Directions OPPOSE the positions, or the close clamps to zero and never
    // reaches the floor at all.
    const legA = leg({ currentSize: -5, direction: 'long' });
    const legB = leg({ market: bnMarket, book: book(101, 0.04, 0.042), direction: 'short', currentSize: 5 });
    const sim = simulateBorosPair(simInput({ legA, legB, size: 5, intent: 'close' }));
    expect(sim.legs[0].sizing.resultingSize).toBe(0);
    expect(sim.legs[1].sizing.resultingSize).toBe(0);
    const g = evaluatePairGate(
      gateInput({ simulation: sim, legA, legB, opposingAcknowledged: true }),
    );
    expect(codes(g)).not.toContain('below-min-order-value');
  });

  it('a close states the margin it releases: the closed size at mark, not what is left', () => {
    // IM = N × max(|mark|, floor) × max(DTM, tThresh) / 365 × kIM. Leg A's
    // mark (8.9%) beats the floor; leg B's (4.6%) does not.
    const floor = 1.00005 ** (770 * 2) - 1;
    const im = (n: number, rate: number) => (n * rate * 30 * imInputs.kIM) / 365;
    const legA = leg({ currentSize: -5, direction: 'long' });
    const legB = leg({ market: bnMarket, book: book(101, 0.04, 0.042), direction: 'short', currentSize: 5 });
    // A whole close leaves nothing, so marginRequired is 0 — the old "freed".
    const whole = simulateBorosPair(simInput({ legA, legB, size: 5, intent: 'close' }));
    expect(whole.marginRequiredTotal).toBeCloseTo(0, 12);
    expect(whole.legs[0].marginReleased).toBeCloseTo(im(5, 0.089), 9);
    expect(whole.legs[1].marginReleased).toBeCloseTo(im(5, floor), 9);
    expect(whole.marginReleasedTotal).toBeCloseTo(im(5, 0.089) + im(5, floor), 9);
    // A part close releases the part it closes.
    const part = simulateBorosPair(simInput({ legA, legB, size: 2, intent: 'close' }));
    expect(part.marginReleasedTotal).toBeCloseTo(im(2, 0.089) + im(2, floor), 9);
    // An open releases nothing.
    expect(simulateBorosPair(simInput()).marginReleasedTotal).toBe(0);
  });

  it('blocks an ineligible pair', () => {
    const g = evaluatePairGate(
      gateInput({ eligibility: pairEligibility([hlMarket, { ...bnMarket, tokenId: 1 }], NOW) }),
    );
    expect(codes(g)).toContain('ineligible-pair');
  });

  it('checks cross margin against the COMBINED requirement of both legs', () => {
    const sim = gateInput().simulation;
    // Each leg funds its margin and its taker fee: Boros takes the fee out
    // of cash before it checks margin.
    const imA = sim.legs[0].marginRequired! + sim.legs[0].takerFeeCost;
    const imB = sim.legs[1].marginRequired! + sim.legs[1].takerFeeCost;
    const total = imA + imB;
    // A balance that clears EITHER leg on its own but not the two together —
    // checking each leg independently would wrongly let this through.
    const available = Math.max(imA, imB) + 1;
    expect(available).toBeLessThan(total);

    const g = evaluatePairGate(
      gateInput({ account: account({ cross: { available, hasPositionOrOrders: false } }) }),
    );
    const blocker = g.blockers.find((b) => b.code === 'cross-short-margin');
    expect(blocker).toBeDefined();
    expect(blocker!.shortfall).toBeCloseTo(total - available, 6);
  });

  it('an open counts what resting orders hold: a same-side order adds its margin, an opposite one covers the new position', () => {
    const sim = gateInput().simulation;
    const needA = sim.legs[0].marginRequired! + sim.legs[0].takerFeeCost + sim.legs[0].fillVsMarkCost;
    const needB = sim.legs[1].marginRequired! + sim.legs[1].takerFeeCost + sim.legs[1].fillVsMarkCost;
    const hold = sim.legs[0].marginRequired!;
    const size = Math.abs(sim.legs[0].sizing.resultingSize);
    const sameSide =
      sim.legs[0].sizing.resultingSize > 0
        ? { long: hold, short: 0, longSize: size, shortSize: 0 }
        : { long: 0, short: hold, longSize: 0, shortSize: size };
    const otherSide = { long: sameSide.short, short: sameSide.long, longSize: sameSide.shortSize, shortSize: sameSide.longSize };
    const cross = { available: needA + needB + hold, availableWithOrders: needA + needB - hold / 2, hasPositionOrOrders: true };

    const same = evaluatePairGate(gateInput({ legA: leg({ restingOrderMargin: sameSide }), account: account({ cross }) }));
    expect(same.blockers.find((b) => b.code === 'cross-short-margin')!.shortfall).toBeCloseTo(hold / 2, 9);
    expect(same.funding[0].availableBefore).toBeCloseTo(needA + needB - hold / 2, 9);

    const unknown = evaluatePairGate(gateInput({ legA: leg({ restingOrderMargin: sameSide }), account: account({ cross: { ...cross, availableWithOrders: undefined } }) }));
    expect(codes(unknown)).not.toContain('cross-short-margin');

    const other = evaluatePairGate(gateInput({ legA: leg({ restingOrderMargin: otherSide }), account: account({ cross }) }));
    expect(codes(other)).not.toContain('cross-short-margin');
  });

  it('counts opposite resting orders as the venue does: only once their size is above the position', () => {
    const base = gateInput().simulation.legs[0];
    const at = (currentSize: number, resultingSize: number, marginRequired: number) => ({
      ...base,
      marginRequired,
      takerFeeCost: 0,
      fillVsMarkCost: 0,
      sizing: { ...base.sizing, currentSize, resultingSize },
    });
    const shorts = (short: number, shortSize: number) => ({ long: 0, short, longSize: 0, shortSize });

    expect(legMarginNeed(at(0, 10, 2), 0, shorts(5, 10))).toBeCloseTo(2 - 5, 9);
    expect(legMarginNeed(at(0, 10, 2), 0, shorts(5, 12))).toBeCloseTo(3 - 5, 9);
    expect(legMarginNeed(at(0, 10, 2), 0, { long: 1, short: 0, longSize: 4, shortSize: 0 })).toBeCloseTo(3 - 1, 9);
    expect(legMarginNeed(at(4, 10, 2), 1, shorts(5, 6))).toBeCloseTo(2 - 5 + 1, 9);
    expect(legMarginNeed(at(-10, -12, 3), 2.5, { long: 4, short: 0, longSize: 11, shortSize: 0 })).toBeCloseTo(3 - 2.5, 9);
    expect(legMarginNeed(at(0, 10, 2), 0, shorts(0, 0))).toBeCloseTo(2, 9);
  });

  it('with no order-aware free cash, an open ignores resting orders on both sides of the check', () => {
    const sim = gateInput().simulation;
    const needA = sim.legs[0].marginRequired! + sim.legs[0].takerFeeCost + sim.legs[0].fillVsMarkCost;
    const needB = sim.legs[1].marginRequired! + sim.legs[1].takerFeeCost + sim.legs[1].fillVsMarkCost;
    const size = Math.abs(sim.legs[0].sizing.resultingSize);
    const big = sim.legs[0].sizing.resultingSize > 0
      ? { long: 0, short: 10 * needA, longSize: 0, shortSize: 10 * size }
      : { long: 10 * needA, short: 0, longSize: 10 * size, shortSize: 0 };
    const g = evaluatePairGate(
      gateInput({ legA: leg({ restingOrderMargin: big }), account: account({ cross: { available: (needA + needB) / 2, hasPositionOrOrders: true } }) }),
    );
    expect(codes(g)).toContain('cross-short-margin');
  });

  it('charges only the INCREMENTAL margin when a leg already posts some', () => {
    // Adding to an existing position: `available` is already net of the margin
    // that position posts, so charging the full resulting margin again would
    // block a trade the account can plainly fund.
    const sim = gateInput().simulation;
    const imA = sim.legs[0].marginRequired! + sim.legs[0].takerFeeCost;
    const imB = sim.legs[1].marginRequired! + sim.legs[1].takerFeeCost;
    const committed = sim.legs[0].marginRequired! * 0.8;
    const legA = leg({ committedMargin: committed });

    const clean = evaluatePairGate(
      gateInput({
        legA,
        account: account({
          cross: { available: imA - committed + imB, hasPositionOrOrders: true },
        }),
      }),
    );
    expect(codes(clean)).not.toContain('cross-short-margin');

    // One unit short of the incremental requirement still blocks.
    const short = evaluatePairGate(
      gateInput({
        legA,
        account: account({
          cross: { available: imA - committed + imB - 1, hasPositionOrOrders: true },
        }),
      }),
    );
    expect(short.blockers.find((b) => b.code === 'cross-short-margin')!.shortfall).toBeCloseTo(1, 6);
  });

  /** A low gas budget makes the order carry a `payTreasury` paid from this
   * same cross margin, in its collateral token. An opening that covers only
   * the legs' margin would be refused at the venue by the top-up's strict
   * margin check, so the gate counts it. */
  it('counts the automatic gas top-up in the cross requirement, in collateral units', () => {
    const sim = gateInput().simulation;
    const im = sim.legs.reduce((s, l) => s + l.marginRequired! + l.takerFeeCost, 0);
    const exact = account({ cross: { available: im, hasPositionOrOrders: false }, gasBalanceUsd: 0 });
    const usdt = evaluatePairGate(gateInput({ account: exact }));
    const b = usdt.blockers.find((x) => x.code === 'cross-short-margin')!;
    expect(b.shortfall).toBeCloseTo(1, 6); // $1 of top-up at $1/USDT
    expect(b.message).toMatch(/^Cross margin is short \S+ \S+ to open both positions\.$/);

    // ETH-margined: the same dollar is 1/2500 of a token.
    const ethSim = { ...sim, collateralPriceUsd: 2500 };
    const eth = evaluatePairGate(gateInput({ simulation: ethSim, account: exact }));
    expect(eth.blockers.find((x) => x.code === 'cross-short-margin')!.shortfall).toBeCloseTo(0.0004, 9);

    // A healthy budget adds nothing.
    const healthy = evaluatePairGate(
      gateInput({ account: account({ cross: { available: im, hasPositionOrOrders: false }, gasBalanceUsd: 42 }) }),
    );
    expect(codes(healthy)).not.toContain('cross-short-margin');
  });

  /** 1.7.5: an open whose own coin cannot spare the top-up after its legs
   * pays it from the best-funded other coin, as a close does, instead of
   * blocking for one dollar of gas. */
  it.each([
    ['$50', 50],
    ['$6M', 6_000_000],
  ])('an open takes the top-up from another coin when its own cannot spare it (%s elsewhere)', (_book, otherUsd) => {
    const sim = { ...gateInput().simulation, collateralPriceUsd: 2500 };
    const im = sim.legs.reduce((t, l) => t + l.marginRequired! + l.takerFeeCost, 0);
    const g = evaluatePairGate(
      gateInput({
        simulation: sim,
        account: account({ cross: { available: im, hasPositionOrOrders: false }, gasBalanceUsd: 0, gasFallbackFreeUsd: otherUsd }),
      }),
    );
    expect(codes(g)).not.toContain('cross-short-margin');
    expect(g.gasTopUpFromFallback).toBe(true);
    expect(g.warnings.join(' ')).toMatch(/cannot spare about \$1\.00, so it comes from the coin with the most free cross margin/);
  });

  it('still blocks an open when no other coin can pay the top-up either', () => {
    const sim = { ...gateInput().simulation, collateralPriceUsd: 2500 };
    const im = sim.legs.reduce((t, l) => t + l.marginRequired! + l.takerFeeCost, 0);
    const g = evaluatePairGate(
      gateInput({
        simulation: sim,
        account: account({ cross: { available: im, hasPositionOrOrders: false }, gasBalanceUsd: 0, gasFallbackFreeUsd: 0.99 }),
      }),
    );
    expect(g.blockers.find((b) => b.code === 'cross-short-margin')!.message).toMatch(/^Cross margin is short \S+ \S+ to open both positions\.$/);
    expect(g.gasTopUpFromFallback).toBe(false);
  });

  it('keeps the top-up on the traded coin when it can spare it', () => {
    const sim = { ...gateInput().simulation, collateralPriceUsd: 2500 };
    const im = sim.legs.reduce((t, l) => t + l.marginRequired! + l.takerFeeCost, 0);
    const g = evaluatePairGate(
      gateInput({
        simulation: sim,
        account: account({ cross: { available: im + 0.001, hasPositionOrOrders: false }, gasBalanceUsd: 0, gasFallbackFreeUsd: 1_000 }),
      }),
    );
    expect(codes(g)).not.toContain('cross-short-margin');
    expect(g.gasTopUpFromFallback).toBe(false);
    expect(g.warnings.join(' ')).toMatch(/from this market's cross margin/);
  });

  it('lets margin one leg frees back the other: the freeing leg is sent first', () => {
    const sim = gateInput().simulation;
    const needB = sim.legs[1].marginRequired! + sim.legs[1].takerFeeCost;
    const needA = sim.legs[0].marginRequired! + sim.legs[0].takerFeeCost;
    // Leg A already posts more than its resulting position needs: the extra
    // goes back to the account and funds leg B in the same batch.
    const legA = leg({ committedMargin: needA + 2 });
    const covered = evaluatePairGate(
      gateInput({ legA, account: account({ cross: { available: needB - 1, hasPositionOrOrders: true } }) }),
    );
    expect(codes(covered)).not.toContain('cross-short-margin');
    expect(covered.funding[0].availableAfter).toBeCloseTo(1, 6);
    // Short of what is left: blocked by exactly what the after figure misses.
    const short = evaluatePairGate(
      gateInput({ legA, account: account({ cross: { available: needB - 3, hasPositionOrOrders: true } }) }),
    );
    expect(short.blockers.find((b) => b.code === 'cross-short-margin')!.shortfall).toBeCloseTo(1, 6);
    expect(short.funding[0].availableAfter).toBeCloseTo(-1, 6);
  });

  it('checks an open\'s gas top-up against the margin free BEFORE the legs: it runs first', () => {
    const base = gateInput().simulation;
    const sim = { ...base, collateralPriceUsd: 2500 };
    const need = base.legs.reduce((t, l) => t + legMarginNeed(l, 0)!, 0);
    // The legs free 5 on balance, but the $1 top-up (0.0004) is checked alone
    // before either has run, against 0.0001 free.
    const legA = leg({ committedMargin: need + 5 });
    const acct = (gasFallbackFreeUsd: number) =>
      account({ cross: { available: 0.0001, hasPositionOrOrders: true }, gasBalanceUsd: 0, gasFallbackFreeUsd });
    const blocked = evaluatePairGate(gateInput({ simulation: sim, legA, account: acct(0) }));
    expect(blocked.blockers.find((b) => b.code === 'cross-short-margin')!.shortfall).toBeCloseTo(0.0003, 9);
    const elsewhere = evaluatePairGate(gateInput({ simulation: sim, legA, account: acct(100) }));
    expect(codes(elsewhere)).not.toContain('cross-short-margin');
    expect(elsewhere.gasTopUpFromFallback).toBe(true);
  });

  it('charges margin at the mark rate, not the fill rate', () => {
    // No rate floor, so the rate alone sets the margin. A short that fills
    // 0.4% of APR under its 8.9% mark posts the margin of 8.9%, and pays the
    // 0.4% as a cost of its own.
    const market = { ...hlMarket, imTickThresh: 0 };
    const short = (bidApr: number) =>
      simulateBorosPair(simInput({ legA: leg({ market, book: book(155, bidApr, 0.092) }) })).legs[0];
    const atMark = short(0.089);
    const below = short(0.085);
    expect(below.execApr).toBeCloseTo(0.085, 9);
    expect(below.marginRequired).toBeCloseTo(atMark.marginRequired!, 9);
    expect(below.fillVsMarkCost).toBeCloseTo(SIZE * 0.004 * T, 9);
    expect(short(0.085).marginRequired).toBeGreaterThan(
      simulateBorosPair(simInput({ legA: leg({ market: { ...market, markApr: 0.085 }, book: book(155, 0.085, 0.092) }) })).legs[0].marginRequired!,
    );
  });

  it('counts a fill worse than mark: Boros takes the fixed leg at the fill and values it at mark', () => {
    // The short fills at its mark (8.9%). The long fills at 5.1%, 0.5% of APR
    // above its 4.6% mark, so its value at mark is that much under what it paid.
    const legA = leg({ book: book(155, 0.089, 0.092) });
    const legB = leg({ market: bnMarket, book: book(101, 0.04, 0.051), direction: 'long' });
    const sim = simulateBorosPair(simInput({ legA, legB }));
    const cost = SIZE * 0.005 * T;
    expect(sim.legs[0].fillVsMarkCost).toBe(0);
    expect(sim.legs[1].fillVsMarkCost).toBeCloseTo(cost, 9);
    const marginAndFee = sim.legs.reduce((t, l) => t + l.marginRequired! + l.takerFeeCost, 0);
    const g = evaluatePairGate(
      gateInput({ simulation: sim, legA, legB, account: account({ cross: { available: marginAndFee, hasPositionOrOrders: false } }) }),
    );
    expect(g.blockers.find((b) => b.code === 'cross-short-margin')!.shortfall).toBeCloseTo(cost, 6);
    expect(g.funding[0].availableAfter).toBeCloseTo(-cost, 6);
  });

  describe('attachMaxFundedSize', () => {
    const sized = (input: SimulateBorosPairInput, size: number) =>
      simulateBorosPair({ ...input, legs: input.legs.map((l) => ({ ...l, size })) });
    const marginShort = (g: { blockers: Array<{ code: string }> }) => codes(g).includes('cross-short-margin');

    it.each([
      ['$50', 50],
      ['$6M', 6_000_000],
    ])('names a size that is funded, 1%% under the largest that is (%s of margin)', (_label, free) => {
      // The long's book steps away from its 4.6% mark, so the need per unit
      // rises with the size and no division gives the answer.
      const legA = leg({ book: book(155, 0.089, 0.092) });
      const legB = leg({
        market: bnMarket,
        direction: 'long',
        book: { marketId: 101, bids: [[0.04, 1e12]], asks: [[0.046, free * 20], [0.051, free * 20], [0.056, 1e12]] },
      });
      const input = simInput({ legA, legB, size: free * 1_000 });
      const rest = gateInput({ legA, legB, account: account({ cross: { available: free, hasPositionOrOrders: false } }) });
      const gate = evaluatePairGate({ ...rest, simulation: simulateBorosPair(input) });
      expect(marginShort(gate)).toBe(true);
      attachMaxFundedSize(gate, input, rest);
      const max = gate.blockers.find((b) => b.code === 'cross-short-margin')!.maxSize!;
      expect(max).toBeGreaterThan(0);
      expect(marginShort(evaluatePairGate({ ...rest, simulation: sized(input, max) }))).toBe(false);
      expect(marginShort(evaluatePairGate({ ...rest, simulation: sized(input, max / 0.99) }))).toBe(false);
      expect(marginShort(evaluatePairGate({ ...rest, simulation: sized(input, (max / 0.99) * 1.001) }))).toBe(true);
    });

    it('counts a leg that reduces: the margin it frees funds the other leg', () => {
      // Leg A sells into a 300-unit long it already holds. On its own, leg B
      // could fund 200 units; the margin leg A frees carries the pair further.
      const sim0 = gateInput().simulation;
      const perUnitB = legMarginNeed(sim0.legs[1], 0)! / SIZE;
      const legA = leg({ currentSize: 300, committedMargin: (sim0.legs[0].marginRequired! / SIZE) * 300 });
      const input = simInput({ legA, size: 10_000 });
      const rest = gateInput({ legA, opposingAcknowledged: true, account: account({ cross: { available: perUnitB * 200, hasPositionOrOrders: true } }) });
      const gate = evaluatePairGate({ ...rest, simulation: simulateBorosPair(input) });
      attachMaxFundedSize(gate, input, rest);
      const max = gate.blockers.find((b) => b.code === 'cross-short-margin')!.maxSize!;
      expect(max).toBeGreaterThan(200);
      expect(marginShort(evaluatePairGate({ ...rest, simulation: sized(input, max) }))).toBe(false);
      expect(marginShort(evaluatePairGate({ ...rest, simulation: sized(input, (max / 0.99) * 1.001) }))).toBe(true);
    });

    it('offers no size when even the gas top-up does not fit', () => {
      const input = { ...simInput(), collateralPriceUsd: 2500 };
      const rest = gateInput({ account: account({ cross: { available: 0.0001, hasPositionOrOrders: false }, gasBalanceUsd: 0, gasFallbackFreeUsd: 0 }) });
      const gate = evaluatePairGate({ ...rest, simulation: simulateBorosPair(input) });
      expect(marginShort(gate)).toBe(true);
      attachMaxFundedSize(gate, input, rest);
      expect(gate.blockers.find((b) => b.code === 'cross-short-margin')!.maxSize).toBeUndefined();
    });

    it('offers no size when the one the margin funds is under the minimum order', () => {
      // 0.00042 ETH free at $2,500, less a $1 top-up, funds about $7 of size.
      const input = { ...simInput({ size: 1 }), collateralPriceUsd: 2500 };
      const rest = gateInput({ account: account({ cross: { available: 0.00042, hasPositionOrOrders: false }, gasBalanceUsd: 0, gasFallbackFreeUsd: 0 }) });
      const gate = evaluatePairGate({ ...rest, simulation: simulateBorosPair(input) });
      expect(marginShort(gate)).toBe(true);
      attachMaxFundedSize(gate, input, rest);
      expect(gate.blockers.find((b) => b.code === 'cross-short-margin')!.maxSize).toBeUndefined();
    });

    it('leaves a gate with no margin blocker alone', () => {
      const rest = gateInput();
      const gate = evaluatePairGate(rest);
      attachMaxFundedSize(gate, simInput(), rest);
      expect(gate.blockers.every((b) => b.maxSize === undefined)).toBe(true);
    });
  });

  it('uses the venue\'s time to maturity, counted from the last settlement', () => {
    // 8-hour market, 6 hours after its settlement: the contract still charges
    // the full 30 days and 6 hours.
    const late = { ...hlMarket, timeToMaturitySec: 30 * DAY + 6 * 3_600 };
    const sim = simulateBorosPair(simInput({ legA: leg({ market: late }) }));
    const base = gateInput().simulation;
    const more = (30 * DAY + 6 * 3_600) / (30 * DAY);
    expect(sim.legs[0].marginRequired!).toBeCloseTo(base.legs[0].marginRequired! * more, 9);
    expect(sim.legs[0].takerFeeCost).toBeCloseTo(base.legs[0].takerFeeCost * more, 12);
    expect(sim.legs[1].marginRequired).toBe(base.legs[1].marginRequired);
  });

  it('does not count on a fill better than mark', () => {
    // The fixture's short fills above its mark and its long below.
    expect(gateInput().simulation.legs.map((l) => l.fillVsMarkCost)).toEqual([0, 0]);
  });

  it('counts the taker fee: margin that covers the position but not the fee is short', () => {
    const sim = gateInput().simulation;
    const margin = sim.legs.reduce((t, l) => t + l.marginRequired!, 0);
    const fee = sim.legs.reduce((t, l) => t + l.takerFeeCost, 0);
    expect(fee).toBeGreaterThan(0);
    const g = evaluatePairGate(gateInput({ account: account({ cross: { available: margin, hasPositionOrOrders: false } }) }));
    expect(g.blockers.find((b) => b.code === 'cross-short-margin')!.shortfall).toBeCloseTo(fee, 6);
    expect(g.funding[0].availableAfter).toBeCloseTo(-fee, 6);
  });

  it('reports an isolated-only leg as its own shortfall, never summed', () => {
    const legA = leg({ isolatedOnly: true });
    const legB = leg({ market: bnMarket, book: book(101, 0.04, 0.042), direction: 'long', isolatedOnly: true });
    const sim = simulateBorosPair(simInput({ legA, legB }));
    const g = evaluatePairGate(
      gateInput({
        legA,
        legB,
        simulation: sim,
        account: account({
          cross: null,
          isolatedByMarket: new Map([
            [155, { available: 0, hasPositionOrOrders: false }],
            [101, { available: 0, hasPositionOrOrders: false }],
          ]),
        }),
      }),
    );
    const shorts = g.blockers.filter((b) => b.code === 'isolated-short-margin');
    expect(shorts).toHaveLength(2);
    expect(shorts[0].shortfall).toBeCloseTo(sim.legs[0].marginRequired! + sim.legs[0].takerFeeCost, 6);
    expect(shorts[1].shortfall).toBeCloseTo(sim.legs[1].marginRequired! + sim.legs[1].takerFeeCost, 6);
    // Two separate numbers — the balances are not fungible.
    expect(shorts[0].shortfall).not.toBeCloseTo(shorts[1].shortfall!, 6);
    expect(codes(g)).not.toContain('cross-short-margin');
  });

  it('quotes the SHORTFALL, not the total required', () => {
    const legA = leg({ isolatedOnly: true });
    const sim = simulateBorosPair(simInput({ legA }));
    const required = sim.legs[0].marginRequired! + sim.legs[0].takerFeeCost;
    const g = evaluatePairGate(
      gateInput({
        legA,
        simulation: sim,
        account: account({
          isolatedByMarket: new Map([[155, { available: required - 250, hasPositionOrOrders: false }]]),
        }),
      }),
    );
    const b = g.blockers.find((x) => x.code === 'isolated-short-margin')!;
    expect(b.shortfall).toBeCloseTo(250, 6);
    // Magnitude-scaled: no trailing zeros at USDT scale, real precision at ETH scale.
    expect(b.message).toContain('250 USDT');
  });

  it('blocks a leg sitting in an isolated bucket with something in it (§6A)', () => {
    const legA = leg({ onIsolatedMargin: true, isolatedHasPositionOrOrders: true });
    const g = evaluatePairGate(gateInput({ legA, simulation: simulateBorosPair(simInput({ legA })) }));
    const b = g.blockers.find((x) => x.code === 'isolated-must-switch')!;
    expect(b.message).toContain('Switch it to cross margin');
  });

  it('does NOT raise §6A for an isolated-ONLY market — that pairing is valid', () => {
    const legA = leg({ isolatedOnly: true, onIsolatedMargin: true, isolatedHasPositionOrOrders: true });
    const g = evaluatePairGate(
      gateInput({
        legA,
        simulation: simulateBorosPair(simInput({ legA })),
        account: account({
          isolatedByMarket: new Map([[155, { available: 1e9, hasPositionOrOrders: true }]]),
        }),
      }),
    );
    expect(codes(g)).not.toContain('isolated-must-switch');
  });

  it('requires the acknowledgement whenever a leg opposes an existing position', () => {
    const legA = leg({ currentSize: 150 }); // short 100 against a long 150 → reduces
    const sim = simulateBorosPair(simInput({ legA }));
    const g = evaluatePairGate(gateInput({ legA, simulation: sim }));
    expect(g.requiresAcknowledgement).toBe(true);
    expect(g.opposingLegs).toEqual([0]);
    expect(codes(g)).toContain('flip-unacknowledged');

    const ticked = evaluatePairGate(gateInput({ legA, simulation: sim, opposingAcknowledged: true }));
    expect(codes(ticked)).not.toContain('flip-unacknowledged');
  });

  it('quotes a token-collateral shortfall at a readable precision, never "0.00"', () => {
    // An ETH-collateralised market: margins land in hundredths. A fixed-2dp
    // format renders the whole blocker as "0.00 ETH" — "you need nothing" on
    // the screen that is refusing the trade.
    const ethMarket = { ...hlMarket, tokenId: 2, kIM: 0.001 };
    const legA = leg({ market: ethMarket, isolatedOnly: true });
    const legB = leg({
      market: { ...bnMarket, tokenId: 2 },
      book: book(101, 0.04, 0.042),
      direction: 'long',
    });
    const sim = simulateBorosPair(simInput({ legA, legB, size: 0.01 }));
    const g = evaluatePairGate(
      gateInput({
        legA,
        legB,
        simulation: sim,
        eligibility: pairEligibility([ethMarket, { ...bnMarket, tokenId: 2 }], NOW),
        account: account({
          isolatedByMarket: new Map([[155, { available: 0, hasPositionOrOrders: false }]]),
        }),
      }),
    );
    const b = g.blockers.find((x) => x.code === 'isolated-short-margin')!;
    expect(b.shortfall).toBeGreaterThan(0);
    // The number the user reads must not round away to zero.
    expect(b.message).not.toMatch(/\b0\.00 ETH\b/);
    expect(b.message).toMatch(/ETH/);
  });

  /** An empty gas balance used to be a blocker, which was a dead end: the one
   * remedy was a top-up the ticket refused to send until you had already made
   * it. The order now carries its own `payTreasury`, so this only has to be
   * SAID — never enforced. */
  it('does not block an empty prepaid gas balance — the order tops itself up', () => {
    const g = evaluatePairGate(gateInput({ account: account({ gasBalanceUsd: 0 }) }));
    const codesOut = codes(g);
    expect(codesOut).not.toContain('no-gas');
    // Plenty of margin here, so the top-up's dollar fits and nothing blocks.
    expect(codesOut).not.toContain('cross-short-margin');
    expect(g.warnings.join(' ')).toMatch(/tops it up as it sends/i);
    // Paid in the pair's own collateral, from its cross margin — not USDT.
    expect(g.warnings.join(' ')).toMatch(/\$1\.00 worth of \w+ from this market's cross margin/i);
  });

  const closeAt = (size: number, gasBalanceUsd: number, available: number, collateralPriceUsd: number | null = 1) => {
    // The positions post margin, which the close hands back: it covers the fee.
    const legA = leg({ currentSize: size, committedMargin: size });
    const legB = leg({ market: bnMarket, book: book(101, 0.04, 0.042), direction: 'long', currentSize: -size, committedMargin: size });
    return evaluatePairGate(
      gateInput({
        legA,
        legB,
        simulation: simulateBorosPair(simInput({ legA, legB, size, intent: 'close', collateralPriceUsd })),
        opposingAcknowledged: true,
        account: account({ gasBalanceUsd, cross: { available, hasPositionOrOrders: true } }),
      }),
    );
  };

  it.each([50, 6_000_000])('a close at gas debt names another coin as the payer when this one cannot spare it (size %s)', (size) => {
    const g = closeAt(size, -0.02, 0.5);
    const msg = g.warnings.join(' ');
    expect(msg).toMatch(/cannot spare about \$1\.02, so it comes from the coin with the most free cross margin\.$/);
    expect(msg).not.toMatch(/If none can|this market's cross margin/);
    expect(codes(g)).toEqual([]);
  });

  it.each([
    [0.8, 1],
    [0, 1],
    [0.8, null],
  ])('a close with gas at $%s sends no top-up, so it says nothing about one (price %s)', (gas, price) => {
    const g = closeAt(SIZE, gas, 0.5, price);
    expect(g.warnings.join(' ')).not.toMatch(/Prepaid gas/);
    expect(codes(g)).toEqual([]);
  });

  it.each([50, 6_000_000])('an open keeps the top-up on this market\'s cross margin, matching its blocker (size %s)', (size) => {
    const g = evaluatePairGate(
      gateInput({
        simulation: simulateBorosPair(simInput({ size })),
        account: account({ gasBalanceUsd: -0.02, cross: { available: 0.5, hasPositionOrOrders: true } }),
      }),
    );
    const msg = g.warnings.join(' ');
    expect(msg).toMatch(/\$1\.02 worth of \w+ from this market's cross margin/);
    expect(msg).not.toMatch(/comes from the coin/);
    expect(g.blockers.find((b) => b.code === 'cross-short-margin')!.message).toMatch(/^Cross margin is short \S+ \S+ to open both positions\.$/);
  });

  it('says how low a LOW balance is, and still does not block', () => {
    const g = evaluatePairGate(gateInput({ account: account({ gasBalanceUsd: 0.05 }) }));
    expect(codes(g)).not.toContain('no-gas');
    const msg = g.warnings.join(' ');
    // Names what is actually there, so the charge is not a surprise.
    expect(msg).toContain('$0.05');
    expect(msg).not.toContain('$10');
  });

  it.each([
    [0.05, 'low (about $0.05)'],
    [0, 'empty'],
  ])('does not promise a top-up at gas %s when the collateral price is unknown', (gasBalanceUsd, level) => {
    const simulation = { ...gateInput().simulation, collateralPriceUsd: null };
    const g = evaluatePairGate(gateInput({ simulation, account: account({ gasBalanceUsd }) }));
    expect(g.warnings).toContain(
      `Boros gas is ${level} and the ${simulation.collateral} price is unknown, so this order can't top it up. It may be refused. Top up gas in the Boros app.`,
    );
    expect(g.warnings.join(' ')).not.toMatch(/tops it up as it sends/);
  });

  it('a healthy balance says nothing about gas at all', () => {
    const g = evaluatePairGate(gateInput({ account: account({ gasBalanceUsd: 5 }) }));
    expect(g.warnings.join(' ')).not.toMatch(/gas/i);
  });

  it('WARNS about an unknown balance without blocking the trade', () => {
    const g = evaluatePairGate(gateInput({ account: account({ gasBalanceUsd: null }) }));
    expect(codes(g)).not.toContain('no-gas');
    expect(g.warnings.join(' ')).toMatch(/could not be read/i);
  });

  it('raises no gas blocker at or above the minimum, or when never read', () => {
    expect(
      codes(evaluatePairGate(gateInput({ account: account({ gasBalanceUsd: undefined }) }))),
    ).not.toContain('no-gas');
    expect(
      codes(evaluatePairGate(gateInput({ account: account({ gasBalanceUsd: 5 }) }))),
    ).not.toContain('no-gas');
    expect(
      codes(
        evaluatePairGate(gateInput({ account: account({ gasBalanceUsd: MIN_GAS_BALANCE_USD }) })),
      ),
    ).not.toContain('no-gas');
  });

  it('refuses a simulation older than the refresh interval', () => {
    const g = evaluatePairGate(gateInput({ nowMs: NOW_MS + SIMULATION_MAX_AGE_MS + 1 }));
    expect(codes(g)).toContain('stale-simulation');
  });

  it('flags a resting TP/SL as a warning, not a blocker', () => {
    const legA = leg({ hasTpSl: true });
    const g = evaluatePairGate(gateInput({ legA, simulation: simulateBorosPair(simInput({ legA })) }));
    expect(g.blockers).toEqual([]);
    expect(g.warnings.join(' ')).toContain('TP/SL');
  });

  it('separates a depth failure from a book that is simply unavailable', () => {
    const empty = { marketId: 155, bids: [], asks: [] as Array<[number, number]> };
    const noDepth = leg({ book: empty });
    const gDepth = evaluatePairGate(
      gateInput({ legA: noDepth, simulation: simulateBorosPair(simInput({ legA: noDepth })) }),
    );
    expect(codes(gDepth)).toContain('no-depth');

    const gone = leg({ book: null });
    const gGone = evaluatePairGate(
      gateInput({ legA: gone, simulation: simulateBorosPair(simInput({ legA: gone })) }),
    );
    expect(codes(gGone)).toContain('book-unavailable');
  });
});

describe('acknowledgementCopy', () => {
  const copyFor = (currentSize: number, size: number) => {
    const legA = leg({ currentSize });
    const sim = simulateBorosPair(simInput({ legA, size }));
    return acknowledgementCopy(sim.legs[0], 'USDT');
  };

  it('says "closes … and opens … in the opposite direction" for a true flip', () => {
    const c = copyFor(40_000, 100_000);
    expect(c).toContain('closes my existing');
    expect(c).toContain('long position of 40,000 USDT');
    expect(c).toContain('opens 60,000 USDT in the opposite direction');
  });

  it('says "closes … in full" when the delta lands exactly flat', () => {
    expect(copyFor(100_000, 100_000)).toContain('in full');
  });

  it('does not overstate a pure reduction as a flip', () => {
    const c = copyFor(150_000, 100_000);
    expect(c).toContain('reduces my existing');
    expect(c).toContain('to 50,000 USDT');
    expect(c).not.toContain('opposite direction');
  });
});

describe('the no-size blocker on a reduce-only ticket', () => {
  /**
   * The live confusion: a size IS entered, but Close is reduce-only and both
   * legs point the same way as the positions held, so both deltas clamp to
   * zero. "Enter a size to trade" then sends the user to fix the one thing
   * that was already right.
   */
  const closeGate = (dirA: 'long' | 'short', dirB: 'long' | 'short', curA: number, curB: number) => {
    const legA = leg({ direction: dirA, currentSize: curA });
    const legB = leg({ market: bnMarket, book: book(101, 0.04, 0.042), direction: dirB, currentSize: curB });
    return evaluatePairGate(
      gateInput({
        legA,
        legB,
        simulation: simulateBorosPair(simInput({ legA, legB, size: SIZE, intent: 'close' })),
        opposingAcknowledged: true,
      }),
    );
  };

  const noSize = (g: { blockers: Array<{ code: string; message: string }> }) =>
    g.blockers.find((b) => b.code === 'no-size')!.message;

  it('names the markets that would ADD rather than asking for a size', () => {
    // Short against a short, long against a long: reduce-only zeroes both.
    const msg = noSize(closeGate('short', 'long', -50_000, 50_000));
    expect(msg).toMatch(/can only reduce/i);
    expect(msg).toContain(hlMarket.name);
    expect(msg).toContain(bnMarket.name);
    expect(msg).toMatch(/point the same way as your position/i);
    expect(msg).toMatch(/Flip the direction, or switch to Open/i);
    expect(msg).not.toMatch(/Enter a size/i);
  });

  it('says there is nothing to close when the account is flat', () => {
    const msg = noSize(closeGate('short', 'long', 0, 0));
    expect(msg).toMatch(/nothing to close/i);
    expect(msg).toContain(hlMarket.name);
  });

  it('still asks for a size when none was entered', () => {
    const legA = leg();
    const legB = leg({ market: bnMarket, book: book(101, 0.04, 0.042), direction: 'long' });
    const g = evaluatePairGate(
      gateInput({ legA, legB, simulation: simulateBorosPair(simInput({ legA, legB, size: 0 })) }),
    );
    expect(noSize(g)).toBe('Enter a size to trade');
  });
});

describe('pairs over legs: spread opens and mixed closes', () => {
  const spreadMarket: BorosMarket = {
    ...hlMarket,
    marketId: 59,
    name: 'HL-GATE ETH 31 Aug 2026',
    venue: 'HL-GATE',
    spreadVenues: ['HYPERLIQUID', 'GATE'],
    takerFeeRate: 0.001,
    settleFeeApr: 0.002,
    markApr: 0.036,
    midApr: 0.036,
  };
  const gateSingle: BorosMarket = { ...bnMarket, marketId: 52, name: 'Gate ETHUSDT 31 Aug 2026', venue: 'Gate' };
  const spreadLeg = (over: Partial<BorosPairLegInput> = {}) =>
    leg({ market: spreadMarket, book: book(59, 0.035, 0.037), ...over });
  const pairOf = (legs: SimulateBorosPairInput['legs'], intent: SimulateBorosPairInput['intent'] = 'open') =>
    simulateBorosPair({ legs, intent, collateralPriceUsd: 1, nowSec: NOW });
  const gateOf = (sim: ReturnType<typeof simulateBorosPair>, legs: BorosPairLegInput[], intent = sim.intent) =>
    evaluatePairGate({
      simulation: sim,
      legs,
      account: account(),
      eligibility: pairEligibility(
        legs.map((l) => l.market),
        NOW,
        intent,
      ),
      opposingAcknowledged: true,
      simulatedAtMs: NOW_MS,
      nowMs: NOW_MS,
    });

  it.each([50, 6_000_000])('prices a 1-leg spread open of %s off its own rate, net of its settle fee', (size) => {
    const sim = pairOf([{ ...spreadLeg(), size }]);

    expect(sim.legs).toHaveLength(1);
    expect(sim.receiveLeg).toBe(0);
    expect(sim.legs[0].execApr).toBeCloseTo(0.035, 12);
    expect(sim.feeDragApr).toBeCloseTo(0.002, 12);
    expect(sim.takerDragApr).toBeCloseTo(0.001, 12);
    expect(sim.estSpreadApr).toBeCloseTo(0.035 - 0.002, 12);
    expect(sim.midSpreadApr).toBeCloseTo(0.036 - 0.002, 12);
    expect(sim.worstSpreadApr).toBeCloseTo(0.036 - DEFAULT_SLIPPAGE_APR - 0.002, 12);
    expect(sim.hedgedSize).toBe(size);
    expect(sim.unhedgedSize).toBe(0);
    expect(sim.costToCrossSize).toBeCloseTo(0.001 * size * T, 9);
    expect(gateOf(sim, [spreadLeg()]).blockers).toEqual([]);
  });

  it.each([50, 6_000_000])('counts the gas top-up once on a 1-leg spread open of %s', (size) => {
    const sim = { ...pairOf([{ ...spreadLeg(), size }]), collateralPriceUsd: 2490.3 };
    const im = legMarginNeed(sim.legs[0], 0)!;
    const g = evaluatePairGate({
      simulation: sim,
      legs: [spreadLeg()],
      account: account({ cross: { available: im, hasPositionOrOrders: false }, gasBalanceUsd: -0.46 }),
      eligibility: pairEligibility([spreadMarket], NOW),
      opposingAcknowledged: true,
      simulatedAtMs: NOW_MS,
      nowMs: NOW_MS,
    });
    const b = g.blockers.find((x) => x.code === 'cross-short-margin')!;
    expect(b.shortfall).toBeCloseTo(1.46 / 2490.3, 12);
    expect(b.message).toMatch(/to open this position\.$/);
  });

  it('quotes a pay-fixed spread as a negative rate and does not ask for a second leg', () => {
    const sim = pairOf([{ ...spreadLeg({ direction: 'long' }), size: SIZE }]);
    expect(sim.receiveLeg).toBeNull();
    expect(sim.estSpreadApr).toBeCloseTo(-0.037 - 0.002, 12);
    expect(codes(gateOf(sim, [spreadLeg({ direction: 'long' })]))).not.toContain('legs-do-not-offset');
  });

  it.each(['open'] as const)('refuses a %s that mixes a spread and a single market', (intent) => {
    const legs = [leg(), spreadLeg({ direction: 'long' })];
    const sim = pairOf(
      legs.map((l) => ({ ...l, size: SIZE })),
      intent,
    );
    const g = gateOf(sim, legs);
    expect(g.blockers[0]).toEqual({ code: 'mixed-open', message: 'Open with spread or single markets, not both' });
  });

  const binanceLong = (over: Partial<BorosPairLegInput> = {}) =>
    leg({ market: bnMarket, book: book(101, 0.04, 0.042), direction: 'long', ...over });
  const gateShort = () => leg({ market: gateSingle, book: book(52, 0.04, 0.042) });

  it('accepts an open of one single leg, as Single mode sends when no same-date single exists', () => {
    const legs = [{ ...leg(), size: SIZE }];
    expect(codes(gateOf(pairOf(legs), legs))).not.toContain('unhedged-open');
  });

  it.each([
    ['three same-side legs', () => [{ ...leg(), size: SIZE }, { ...binanceLong({ direction: 'short' }), size: SIZE }, { ...gateShort(), size: SIZE }]],
    ['two single legs of unequal size', () => [{ ...leg(), size: SIZE }, { ...binanceLong(), size: SIZE / 2 }]],
    ['two spread legs', () => [{ ...spreadLeg(), size: SIZE }, { ...spreadLeg({ direction: 'long' }), size: SIZE }]],
  ])('refuses an open of %s', (_, build) => {
    const legs = build();
    expect(codes(gateOf(pairOf(legs), legs))).toContain('unhedged-open');
  });

  it.each([50, 6_000_000])('accepts a spread leg and two equal opposite singles at %s', (size) => {
    const spread = [{ ...spreadLeg(), size }];
    const singles = [{ ...leg(), size }, { ...binanceLong(), size }];
    expect(gateOf(pairOf(spread), spread).blockers).toEqual([]);
    expect(gateOf(pairOf(singles), singles).blockers).toEqual([]);
  });

  it('lets a one-leg completion through, and leaves a close of unequal legs alone', () => {
    const singles = [{ ...leg(), size: SIZE }, { ...binanceLong(), size: SIZE }];
    const completion = simulateBorosPair({ legs: singles, intent: 'open', onlyLeg: 1, collateralPriceUsd: 1, nowSec: NOW });
    expect(codes(gateOf(completion, singles))).not.toContain('unhedged-open');

    const held = [
      { ...leg({ currentSize: -SIZE, direction: 'long' }), size: SIZE },
      { ...binanceLong({ currentSize: SIZE / 2, direction: 'short' }), size: SIZE / 2 },
    ];
    expect(codes(gateOf(pairOf(held, 'close'), held))).not.toContain('unhedged-open');
  });

  it.each([
    ['$50', 1, 0.03, 0.03, 0.0255],
    ['$6M', 1, 3_000_000, 3_000_000, 2_550_000],
  ])('prices a 3-leg mixed close leg by leg at %s', (_, price, single, gate, spread) => {
    const legs = [
      leg({ currentSize: -single, direction: 'long' }),
      leg({ market: gateSingle, book: book(52, 0.044, 0.046), direction: 'short', currentSize: gate }),
      spreadLeg({ currentSize: -spread, direction: 'long' }),
    ];
    const sim = simulateBorosPair({
      legs: [
        { ...legs[0], size: single },
        { ...legs[1], size: gate },
        { ...legs[2], size: spread },
      ],
      intent: 'close',
      collateralPriceUsd: price * 2_000,
      nowSec: NOW,
    });

    expect(sim.legs.map((l) => l.sizing.deltaSize)).toEqual([single, -gate, spread]);
    expect(sim.legs.map((l) => l.sizing.resultingSize)).toEqual([0, 0, 0]);
    expect(sim.receiveLeg).toBeNull();
    expect(sim.estSpreadApr).toBeNull();
    expect(sim.unhedgedSize).toBe(0);
    expect(sim.feeDragApr).toBeCloseTo(0.001 + 0.001 + 0.002, 12);
    expect(gateOf(sim, legs).blockers).toEqual([]);
  });

  it('completes one leg of two by index', () => {
    const sim = simulateBorosPair(simInput({ onlyLeg: 1 }));
    expect(Math.abs(sim.legs[0].sizing.deltaSize)).toBe(0);
    expect(sim.legs[1].sizing.deltaSize).toBe(SIZE);
    expect(sim.hedgedSize).toBe(0);
  });
});

describe('sizeWithinBound', () => {
  it('sums the levels inside the bound and takes nothing from the first one past it', () => {
    // Buy: 0.05, 0.06 inside a 0.06 bound; 0.08 past it. The VWAP rule this replaced
    // would have taken 50 of the 0.08 level to land the average on the bound —
    // a slice the venue never matches, its limit tick stopping at 0.06.
    expect(sizeWithinBound([[0.05, 100], [0.06, 100], [0.08, 100]], 'long', 0.06)).toBe(200);
  });

  it('reproduces the live book the VWAP rule got wrong (HL ETH 25 Sep, 2026-09-22)', () => {
    // Asks against mid 0.15198 at 1% → bound 0.16198: five levels inside it,
    // then 2,033 ETH at 0.1650. The venue's FOK ceiling bisected to
    // 389.2–390.1; the VWAP rule said 1,128.5.
    const asks: Array<[number, number]> = [[0.1525, 9.44], [0.156, 329.31], [0.1582, 2], [0.1583, 40], [0.1603, 9.2], [0.165, 2033.1], [0.1654, 200]];
    expect(sizeWithinBound(asks, 'long', 0.16198)).toBeCloseTo(389.95, 2);
  });

  it('measures the adverse way for a sell', () => {
    expect(sizeWithinBound([[0.05, 100], [0.03, 100]], 'short', 0.045)).toBe(100);
    expect(sizeWithinBound([[0.05, 100], [0.03, 100]], 'short', 0.03)).toBe(200);
  });

  it('is zero when even the best level sits past the bound, and the whole book when nothing does', () => {
    expect(sizeWithinBound([[0.09, 100]], 'long', 0.06)).toBe(0);
    expect(sizeWithinBound([[0.05, 100], [0.055, 100]], 'long', 0.06)).toBe(200);
    expect(sizeWithinBound([], 'long', 0.06)).toBe(0);
  });

  it('a level better than mid buys NO room for one past the bound', () => {
    expect(sizeWithinBound([[0.04, 100], [0.07, 100]], 'long', 0.06)).toBe(100);
  });
});

describe('bookDepthLadder', () => {
  it('is cumulative, best-first, signed the adverse way, and skips junk levels', () => {
    const buy = bookDepthLadder([[0.04, 100], [0.05, 0], [0.07, 50]], 'long', 0.05);
    expect(buy.map(([a, c]) => [+a.toFixed(6), c])).toEqual([[-0.01, 100], [0.02, 150]]);
    const sell = bookDepthLadder([[0.05, 10], [0.03, 20]], 'short', 0.05);
    expect(sell.map(([a, c]) => [+a.toFixed(6), c])).toEqual([[0, 10], [0.02, 30]]);
    expect(bookDepthLadder([], 'long', 0.05)).toEqual([]);
  });
});
