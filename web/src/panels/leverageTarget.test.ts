import { describe, expect, it } from 'vitest';
import type { CrossexAccount, PositionsResponse } from '../api/types';
import type { OpenPair } from './assets/pairs';
import { closeTextOf, DEBT_TARGET, imPerCoinOf, imUsedAfter, leverageOf, sizeToTarget } from './leverageTarget';
import { IM_STOP } from './rebalanceImStop';

const account = (marginBalance: number, initialMargin: number, availableMargin = marginBalance - initialMargin) =>
  ({ marginBalance: String(marginBalance), initialMargin: String(initialMargin), availableMargin: String(availableMargin) }) as CrossexAccount;

const position = (symbol: string, qty: number, im: number, mark = 2000) =>
  ({ symbol, positionQty: String(qty), initialMargin: String(im), markPrice: String(mark) }) as PositionsResponse['positions'][number];

// An ETH pair of 100 ETH: $8,000 IM on each leg, so $160 of IM per ETH.
const ETH: PositionsResponse = {
  positions: [position('GATE_FUTURE_ETH_USDT', 100, 8_000), position('HYPERLIQUID_FUTURE_ETH_USDC', -100, 8_000)],
  exposure: [{ base: 'ETH', legs: [{ symbol: 'GATE_FUTURE_ETH_USDT' }, { symbol: 'HYPERLIQUID_FUTURE_ETH_USDC' }] }],
} as unknown as PositionsResponse;
const PAIR = { size: 100, perps: [{ symbol: 'GATE_FUTURE_ETH_USDT' }, { symbol: 'HYPERLIQUID_FUTURE_ETH_USDC' }] } as OpenPair;

describe('leverage as CrossEx IM used, against a target', () => {
  it('reads IM used and the guide target: ETH holds 25% on top, so 80% of max', () => {
    const lev = leverageOf(account(20_000, 16_000), ETH)!;
    expect(lev.imUsed).toBeCloseTo(0.8, 9);
    expect(lev.guideTarget).toBeCloseTo(1 / 1.25, 9);
    expect(lev.availableUsd).toBe(4_000);
  });

  it('weights the guide target over the coins held', () => {
    const both = {
      positions: [...ETH.positions, position('GATE_FUTURE_BTC_USDT', 1, 16_000)],
      exposure: [...ETH.exposure, { base: 'BTC', legs: [{ symbol: 'GATE_FUTURE_BTC_USDT' }] }],
    } as unknown as PositionsResponse;
    // $16k at ETH's 25% and $16k at BTC's 10%.
    expect(leverageOf(account(40_000, 32_000), both)!.guideTarget).toBeCloseTo(32_000 / (16_000 * 1.25 + 16_000 * 1.1), 9);
  });

  it('with debt, a target over the Clear debt stop comes down to a whole percent a point under it', () => {
    const btc = { positions: [position('GATE_FUTURE_BTC_USDT', 1, 16_000)], exposure: [{ base: 'BTC', legs: [{ symbol: 'GATE_FUTURE_BTC_USDT' }] }] } as unknown as PositionsResponse;
    const owing = (liability: string) => ({ ...account(17_000, 16_000), assets: [{ coin: 'USDC', exchangeType: 'HYPERLIQUID', liability }] }) as CrossexAccount;
    expect(DEBT_TARGET).toBe(0.88);
    expect(DEBT_TARGET).toBeLessThanOrEqual(IM_STOP - 0.01);
    expect(leverageOf(owing('15000'), btc)).toMatchObject({ guideTarget: DEBT_TARGET, forDebt: true });
    expect(leverageOf(owing('5000'), btc)).toMatchObject({ guideTarget: 1 / 1.1, forDebt: false });
    expect(leverageOf(owing('0'), btc)).toMatchObject({ guideTarget: 1 / 1.1, forDebt: false });
    expect(leverageOf(owing('15000'), ETH)).toMatchObject({ guideTarget: 1 / 1.25, forDebt: false });
  });

  it('sizes a delever to land on target, and none at or under it', () => {
    const perCoin = imPerCoinOf(PAIR, ETH);
    expect(perCoin).toBe(160);
    const high = leverageOf(account(18_000, 16_000), ETH)!;
    const down = sizeToTarget(high, 0.8, perCoin, PAIR)!;
    expect(imUsedAfter(high, perCoin, down.qty)).toBeCloseTo(0.8, 9);
    expect(down.capped).toBe(false);
    expect(sizeToTarget(leverageOf(account(20_000, 16_000), ETH)!, 0.8, perCoin, PAIR)).toBeNull();
    expect(sizeToTarget(leverageOf(account(30_000, 16_000), ETH)!, 0.8, perCoin, PAIR)).toBeNull();
  });

  it('never closes more than the pair holds', () => {
    // Another pair holds the other $16k of IM, so closing all of this one still falls short.
    const full = leverageOf(account(33_000, 32_000), ETH)!;
    expect(sizeToTarget(full, 0.1, 160, PAIR)).toEqual({ qty: 100, capped: true });
  });
});

describe('the size box text for a close', () => {
  it('floors to the coarser lot of the two perps, never rounding up', () => {
    expect(closeTextOf(12.3456789, 100, ['0.001', '0.01'])).toBe('12.34');
    expect(closeTextOf(12.3456789, 100, ['0.001', undefined])).toBe('12.345');
  });

  it('never goes above the pair, and the whole pair is its exact size', () => {
    // sig() would round 99.99996 up to 100, above a 99.99997 pair.
    expect(closeTextOf(99.99996, 99.99997, [undefined, undefined])).toBe('99.9999');
    expect(closeTextOf(150, 99.99997, ['0.001'])).toBe('99.99997');
    expect(closeTextOf(99.99997, 99.99997, ['0.01'])).toBe('99.99997');
  });

  it('under one lot it is one lot', () => {
    expect(closeTextOf(0.004, 5, ['0.01'])).toBe('0.01');
  });
});
