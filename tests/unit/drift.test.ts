import nock from 'nock';
import { afterEach, describe, expect, it } from 'vitest';
import { driftBpOf, readSpeedBp, speedBpOf, usualSpeedBp } from '../../src/core/estimate/drift';

/** Closes whose minute moves are these many bp, oldest first. */
const closesOf = (movesBp: number[]): number[] => movesBp.reduce<number[]>((closes, bp) => [...closes, closes.at(-1)! * Math.exp(bp / 10_000)], [3_000]);

afterEach(() => nock.cleanAll());

describe('speedBpOf', () => {
  it('a price that moves 5 bp each minute, either way, has a speed of 5', () => {
    expect(speedBpOf(closesOf(Array.from({ length: 60 }, (_, i) => (i % 2 ? 5 : -5))))).toBeCloseTo(5, 6);
  });

  it('a flat price has no speed', () => {
    expect(speedBpOf(closesOf(Array.from({ length: 60 }, () => 0)))).toBe(0);
  });

  it('a fast quarter hour counts more when it is the last one', () => {
    const calm = Array.from({ length: 45 }, () => 2);
    const fast = Array.from({ length: 15 }, () => 20);
    const now = speedBpOf(closesOf([...calm, ...fast]))!;
    const before = speedBpOf(closesOf([...fast, ...calm]))!;
    // The last 15 minutes hold half of the weight, less the tail past the hour.
    expect(now).toBeCloseTo(Math.sqrt((0.5 * 400 + 0.4375 * 4) / 0.9375), 6);
    expect(before).toBeCloseTo(Math.sqrt((0.0625 * 400 + 0.875 * 4) / 0.9375), 6);
  });

  it('reads the last hour only', () => {
    const hour = Array.from({ length: 60 }, () => 3);
    expect(speedBpOf(closesOf([500, 500, ...hour]))).toBeCloseTo(3, 6);
  });

  it('is unknown with too few prices or a bad one', () => {
    expect(speedBpOf([])).toBeNull();
    expect(speedBpOf(closesOf(Array.from({ length: 14 }, () => 3)))).toBeNull();
    expect(speedBpOf([...closesOf(Array.from({ length: 60 }, () => 3)), NaN])).toBeNull();
    expect(speedBpOf([0, ...closesOf(Array.from({ length: 59 }, () => 3))])).toBeNull();
  });
});

describe('driftBpOf', () => {
  it.each([
    ['HYPERLIQUID_FUTURE_ETH_USDC', 0.549],
    ['HYPERLIQUID_FUTURE_BTC_USDC', 0.418],
    ['GATE_FUTURE_ETH_USDT', 0.29],
    ['GATE_FUTURE_BTC_USDT', 0.31],
    ['BINANCE_FUTURE_ETH_USDT', 0.549],
    ['GATE_FUTURE_SOL_USDT', 0.549],
  ])('%s drifts %d times the root of the speed', (symbol, k) => {
    expect(driftBpOf(symbol, 9)).toBeCloseTo(3 * k, 9);
  });

  it('at the usual speed, gives the 61-day average', () => {
    expect(driftBpOf('HYPERLIQUID_FUTURE_ETH_USDC', usualSpeedBp('ETH'))).toBeCloseTo(1.53, 2);
    expect(driftBpOf('HYPERLIQUID_FUTURE_BTC_USDC', usualSpeedBp('BTC'))).toBeCloseTo(1.09, 2);
    expect(usualSpeedBp('SOL')).toBe(usualSpeedBp('ETH'));
  });
});

describe('readSpeedBp', () => {
  const NOW = 1_766_000_000_000;

  it('asks for the last hour of minute prices and reads their closes', async () => {
    const closes = closesOf(Array.from({ length: 60 }, () => 4));
    nock('https://api.hyperliquid.xyz')
      .post('/info', { type: 'candleSnapshot', req: { coin: 'ETH', interval: '1m', startTime: NOW - 61 * 60_000, endTime: NOW } })
      .reply(200, closes.map((close, i) => ({ t: NOW - (60 - i) * 60_000, c: String(close) })));
    expect(await readSpeedBp('ETH', NOW)).toBeCloseTo(4, 6);
  });

  it.each([[200, []], [200, null], [500, null], [429, 'slow down']])('throws on a %d reply with no prices', async (status, body) => {
    nock('https://api.hyperliquid.xyz').post('/info').reply(status, body as nock.Body);
    await expect(readSpeedBp('ETH', NOW)).rejects.toThrow();
  });
});
