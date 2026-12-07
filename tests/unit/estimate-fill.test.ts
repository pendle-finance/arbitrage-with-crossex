/**
 * estimateFill's labeled fallback chain, driven with an INJECTED book read
 * (deps.book) — no network.
 * Pins source/confidence/partialDepth per branch and the ACTUAL slippagePct sign.
 */
import { describe, expect, it } from 'vitest';
import type { NormalizedBook } from '../../src/core/estimate/books';
import { estimateFill } from '../../src/core/estimate/fill';

/** A book with best bid 99 / best ask 100 (mid 99.5) plus deeper levels. */
const book = (over?: Partial<NormalizedBook>): NormalizedBook => ({
  bids: [
    [99, 10],
    [98, 10],
  ],
  asks: [
    [100, 1],
    [101, 10],
  ],
  ts: 0,
  ...over,
});

/** Book stub: returns `map[exchange]` (default null). */
function bookFor(map: Record<string, NormalizedBook | null>) {
  return async (symbol: string): Promise<NormalizedBook | null> => map[symbol.split('_')[0]] ?? null;
}

describe('estimateFill — venue orderbook (source 1)', () => {
  it('BUY that walks the asks → venue-orderbook / high, positive slippage vs mid', async () => {
    const est = await estimateFill(
      { book: bookFor({ BYBIT: book() }) },
      { symbol: 'BYBIT_FUTURE_ETH_USDT', side: 'BUY', qty: '0.5' },
    );
    expect(est).toMatchObject({ source: 'venue-orderbook', confidence: 'high', venue: 'BYBIT' });
    expect(est!.avgPrice).toBe(100); // 0.5 filled entirely at the 100 ask level
    expect(est!.midPrice).toBe(99.5);
    // BUY above mid → paying up → positive.
    expect(est!.slippagePct).toBeGreaterThan(0);
    expect(est!.partialDepth).toBeUndefined();
  });

  it('SELL that walks the bids → slippagePct is ALSO positive (signedSlippage flips SELL)', async () => {
    // signedSlippage returns `side==='BUY' ? raw : -raw`; a SELL fills BELOW mid so raw<0,
    // and -raw>0 — the convention reports "paying up vs mid" as positive on BOTH sides.
    const est = await estimateFill(
      { book: bookFor({ BYBIT: book() }) },
      { symbol: 'BYBIT_FUTURE_ETH_USDT', side: 'SELL', qty: '0.5' },
    );
    expect(est!.avgPrice).toBe(99); // filled at the 99 bid
    expect(est!.midPrice).toBe(99.5);
    expect(est!.slippagePct).toBeGreaterThan(0);
  });

  it('walk that exhausts depth → confidence medium + partialDepth', async () => {
    const est = await estimateFill(
      { book: bookFor({ BYBIT: book() }) },
      { symbol: 'BYBIT_FUTURE_ETH_USDT', side: 'BUY', qty: '15' }, // asks total only 11
    );
    expect(est).toMatchObject({ source: 'venue-orderbook', confidence: 'medium', partialDepth: true });
  });
});

describe('estimateFill — reference + spread (source 2)', () => {
  it('no books, explicit refPrice → reference+spread / low, avg = ref×(1+bps) for BUY', async () => {
    const est = await estimateFill(
      { book: bookFor({}) },
      { symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY', qty: '0.5', refPrice: 2000 },
    );
    // default EST_SPREAD_BPS = 10 bps → +0.1%
    expect(est).toMatchObject({ source: 'reference+spread', confidence: 'low', midPrice: 2000 });
    expect(est!.avgPrice).toBeCloseTo(2000 * 1.001, 6);
    expect(est!.slippagePct).toBeGreaterThan(0);
  });

  it('SELL haircut is on the LOW side: avg = ref×(1−bps)', async () => {
    const est = await estimateFill(
      { book: bookFor({}) },
      { symbol: 'GATE_FUTURE_ETH_USDT', side: 'SELL', qty: '0.5', refPrice: 2000 },
    );
    expect(est!.avgPrice).toBeCloseTo(2000 * 0.999, 6);
    expect(est!.slippagePct).toBeGreaterThan(0); // SELL below ref → reported positive
  });
});

describe('estimateFill — exhausted chain (source 3)', () => {
  it('no book of its own and no reference price → null, whatever Gate lists under that name', async () => {
    const est = await estimateFill(
      { book: bookFor({ GATE: book() }) },
      { symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'BUY', qty: '0.5' },
    );
    expect(est).toBeNull();
  });

  it('invalid qty → null before any lookup', async () => {
    const est = await estimateFill(
      { book: bookFor({ GATE: book() }) },
      { symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY', qty: '0' },
    );
    expect(est).toBeNull();
  });
});
