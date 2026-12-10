import { describe, expect, it } from 'vitest';
import { makeOpportunityPair } from '../test/fixtures';
import { repriceHeld } from './heldPerps';
import {
  basisOffset,
  chartAxes,
  headlineScenario,
  returnOnCapital,
  SCENARIOS,
  spreadForReturn,
  spreadReturnModel,
} from './spreadReturnModel';

describe('spreadReturnModel', () => {
  it('returns the card APR at the locked spread under the card exit mode (close)', () => {
    const pair = makeOpportunityPair();
    const m = spreadReturnModel(pair)!;
    expect(headlineScenario(pair, false)).toBe('openClose');
    expect(returnOnCapital(m, pair.execSpreadApr!, 'openClose')).toBeCloseTo(pair.netFixedAprOnCapital!, 12);
  });

  it('returns the card APR under roll: this maturity pays the perp entry only', () => {
    const close = makeOpportunityPair();
    const c = close.costs;
    const totalUsd = c.totalUsd! - c.perpExitFeesUsd! - c.perpExitSlippageUsd!;
    const years = close.secondsToMaturity / (365 * 24 * 3600);
    const estProfitUsd = close.execSpreadApr! * close.notionalUsd * years - totalUsd;
    const roll = makeOpportunityPair({
      costs: { ...c, perpExitFeesUsd: 0, perpExitSlippageUsd: 0, totalUsd },
      estProfitUsd,
      netFixedAprOnCapital: estProfitUsd / (close.capitalUsd! * years),
    });
    const m = spreadReturnModel(roll)!;
    expect(headlineScenario(roll, false)).toBe('rollOnce');
    expect(returnOnCapital(m, roll.execSpreadApr!, 'rollOnce')).toBeCloseTo(roll.netFixedAprOnCapital!, 12);
    // The close is still priced, so open + close is the same as on the close card.
    expect(returnOnCapital(m, roll.execSpreadApr!, 'openClose')).toBeCloseTo(close.netFixedAprOnCapital!, 12);
  });

  it('holding the perps only moves the tag: roll once still charges the entry', () => {
    const close = makeOpportunityPair();
    const c = close.costs;
    const totalUsd = c.totalUsd! - c.perpExitFeesUsd! - c.perpExitSlippageUsd!;
    const years = close.secondsToMaturity / (365 * 24 * 3600);
    const estProfitUsd = close.execSpreadApr! * close.notionalUsd * years - totalUsd;
    const rolled = makeOpportunityPair({
      costs: { ...c, perpExitFeesUsd: 0, perpExitSlippageUsd: 0, totalUsd },
      estProfitUsd,
      netFixedAprOnCapital: estProfitUsd / (close.capitalUsd! * years),
    });
    const held = repriceHeld(rolled, rolled.notionalUsd);
    const m = spreadReturnModel(rolled)!;
    expect(headlineScenario(rolled, true)).toBe('keepRolling');
    // Keep it rolling is the held card's APR…
    expect(returnOnCapital(m, rolled.execSpreadApr!, 'keepRolling')).toBeCloseTo(held.netFixedAprOnCapital!, 12);
    // …and roll once is still the unheld card's, entry included.
    expect(returnOnCapital(m, rolled.execSpreadApr!, 'rollOnce')).toBeCloseTo(rolled.netFixedAprOnCapital!, 12);
    expect(returnOnCapital(m, rolled.execSpreadApr!, 'rollOnce')).toBeLessThan(
      returnOnCapital(m, rolled.execSpreadApr!, 'keepRolling'),
    );
    // Held + close charges the close alone: no box is the card's.
    expect(headlineScenario(close, true)).toBeNull();
  });

  it('orders the scenarios by perp cost: open + close < roll once < keep rolling', () => {
    const pair = makeOpportunityPair();
    const m = spreadReturnModel(pair)!;
    const [a, b, c] = SCENARIOS.map((id) => returnOnCapital(m, pair.execSpreadApr!, id));
    expect(a).toBeLessThan(b);
    expect(b).toBeLessThan(c);
  });

  it('spreadForReturn inverts returnOnCapital', () => {
    const m = spreadReturnModel(makeOpportunityPair())!;
    for (const id of SCENARIOS) {
      expect(returnOnCapital(m, spreadForReturn(m, 0.25, id), id)).toBeCloseTo(0.25, 12);
    }
  });

  it('splits the Boros fees for the basis switch, net of a credited rebate', () => {
    const pair = makeOpportunityPair();
    const m = spreadReturnModel(pair)!;
    const nt = pair.notionalUsd * (pair.secondsToMaturity / (365 * 24 * 3600));
    expect(basisOffset(m, 'before')).toBe(0);
    expect(basisOffset(m, 'trade')).toBeCloseTo(pair.costs.borosTakerFeeUsd / nt, 12);
    expect(basisOffset(m, 'all')).toBeCloseTo((pair.costs.borosTakerFeeUsd + pair.costs.borosSettleFeeUsd) / nt, 12);
    const credited = makeOpportunityPair({
      costs: { ...pair.costs, borosSettleRebateUsd: 1, totalUsd: pair.costs.totalUsd! - 1 },
    });
    expect(basisOffset(spreadReturnModel(credited)!, 'all')).toBeCloseTo(basisOffset(m, 'all') - 1 / nt, 12);
  });

  it('is null when the close cost or the capital is unknown', () => {
    const pair = makeOpportunityPair();
    expect(spreadReturnModel(makeOpportunityPair({ costs: { ...pair.costs, perpCloseUsd: null } }))).toBeNull();
    expect(spreadReturnModel(makeOpportunityPair({ capitalUsd: null }))).toBeNull();
  });
});

describe('chartAxes', () => {
  it('spans the live spread ± 4 pp and every line across that band', () => {
    const pair = makeOpportunityPair();
    const m = spreadReturnModel(pair)!;
    const live = 0.05;
    const axes = chartAxes(m, live, 'all');
    expect(axes.y.min).toBeCloseTo(0.01, 12);
    expect(axes.y.max).toBeCloseTo(0.09, 12);
    for (const id of SCENARIOS) {
      for (const y of [axes.y.min, axes.y.max]) {
        const r = returnOnCapital(m, y + basisOffset(m, 'all'), id);
        expect(r).toBeGreaterThanOrEqual(axes.x.min);
        expect(r).toBeLessThanOrEqual(axes.x.max);
      }
    }
  });

  it('floors the spread axis at 0%', () => {
    const m = spreadReturnModel(makeOpportunityPair())!;
    const axes = chartAxes(m, 0.015, 'all');
    expect(axes.y.min).toBe(0);
    expect(axes.y.max).toBeCloseTo(0.055, 12);
  });
});
