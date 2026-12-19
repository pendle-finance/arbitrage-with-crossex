import axios from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deepenBook, estimatedNearMid, fetchDeepBook, type NormalizedBook, sigFigsWidth, symbolBook, visibleNearMid } from '../../src/core/estimate/books';
import { bookMaxOf } from '../../src/core/preview';
import { TtlCache } from '../../src/server/cache';
import { checkBookOf, deepBookOf } from '../../src/server/deepBook';
import { planRealize, type RealizeInput } from '../../src/core/rebalance/realize';
import { FEE_ROWS } from './fixtures/realize-books';

vi.mock('axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));

const MID = 2800;
const LADDER = [50, 5_000, 100_000, 1_000_000, 6_000_000];

const range = <T,>(count: number, at: (i: number) => T): T[] => Array.from({ length: count }, (_, i) => at(i));

const hlBody = (sigFigs: number | undefined) => {
  if (sigFigs === undefined) {
    return {
      levels: [
        range(20, (i) => ({ px: (MID - 0.05 - i * 0.1).toFixed(2), sz: '15' })),
        range(20, (i) => ({ px: (MID + 0.05 + i * 0.1).toFixed(2), sz: '15' })),
      ],
    };
  }
  const step = sigFigsWidth(sigFigs)(MID);
  const bucket = String(15 * step * 10);
  return {
    levels: [
      range(20, (i) => ({ px: String(MID - (i + 1) * step), sz: bucket })),
      range(20, (i) => ({ px: String(MID + (i + 1) * step), sz: bucket })),
    ],
  };
};

const shortInput = (need: number, book: NormalizedBook | null): RealizeInput => {
  const positionQty = Math.max(1, (need / 200) * 1.5);
  return {
    pool: 'HYPERLIQUID',
    moveUsd: need + 100,
    cashUsd: 100,
    borrowUsd: need * 2,
    availableMargin: 1e9,
    perps: [
      {
        symbol: 'HYPERLIQUID_FUTURE_ETH_USDC',
        positionQty: String(-positionQty),
        entryPrice: '3000',
        markPrice: '2800',
        initialMargin: String((positionQty * 2800) / 25),
      },
    ],
    books: { HYPERLIQUID_FUTURE_ETH_USDC: book },
    feeRows: FEE_ROWS,
    rules: { HYPERLIQUID_FUTURE_ETH_USDC: { lotSize: '0.0001', minSize: '0.0001' } },
  };
};

describe('deep book reads', () => {
  beforeEach(() => {
    vi.mocked(axios.post).mockReset();
    vi.mocked(axios.get).mockReset();
  });

  it('coarse buckets round against the trader and skip the boundary bucket', () => {
    const fine: NormalizedBook = { bids: [[2799.95, 1], [2799.05, 1]], asks: [[2800.05, 1], [2800.95, 1]], ts: 0 };
    const coarse: NormalizedBook = {
      bids: [[2799, 9], [2797.6, 4], [2797, 3]],
      asks: [[2801, 9], [2802.4, 4], [2803, 3]],
      ts: 0,
    };
    const deep = deepenBook(fine, coarse, () => 1);
    expect(deep.asks).toEqual([[2800.05, 1], [2800.95, 1], [2803, 4], [2803, 3]]);
    expect(deep.bids).toEqual([[2799.95, 1], [2799.05, 1], [2797, 4], [2797, 3]]);
  });

  it('uses xyz:ANT for the regular book and all Hyperliquid depth reads', async () => {
    vi.mocked(axios.post).mockImplementation(async (_url, body) => ({
      data: hlBody((body as { nSigFigs?: number }).nSigFigs),
    }));

    expect(await symbolBook('HYPERLIQUID_FUTURE_ANT_USDC')).not.toBeNull();
    expect(await fetchDeepBook('HYPERLIQUID', 'ANT', 'USDC')).not.toBeNull();
    expect(vi.mocked(axios.post).mock.calls.map(([, body]) => body)).toEqual([
      { type: 'l2Book', coin: 'xyz:ANT' },
      { type: 'l2Book', coin: 'xyz:ANT' },
      { type: 'l2Book', coin: 'xyz:ANT', nSigFigs: 4 },
      { type: 'l2Book', coin: 'xyz:ANT', nSigFigs: 3 },
    ]);
  });

  it('a $100K Hyperliquid order at about 10 bp is priced from the deep read, not refused past-book', async () => {
    vi.mocked(axios.post).mockImplementation(async (_url, body) => ({
      data: hlBody((body as { nSigFigs?: number }).nSigFigs),
    }));
    const deep = await fetchDeepBook('HYPERLIQUID', 'ETH', 'USDC');
    expect(vi.mocked(axios.post).mock.calls.map(([, body]) => (body as { nSigFigs?: number }).nSigFigs)).toEqual([
      undefined,
      4,
      3,
    ]);
    const fine = hlBody(undefined);
    const top: NormalizedBook = {
      bids: fine.levels[0].map((l) => [Number(l.px), Number(l.sz)]),
      asks: fine.levels[1].map((l) => [Number(l.px), Number(l.sz)]),
      ts: 0,
    };
    expect(planRealize(shortInput(100_000, top))?.refused?.reason).toBe('past-book');
    const plan = planRealize(shortInput(100_000, deep));
    expect(plan?.refused).toBeNull();
    expect(plan?.legs[0].impactBp).toBeGreaterThan(5);
    expect(plan?.legs[0].impactBp).toBeLessThan(25);
    const held = Math.min(...[deep?.asks ?? [], deep?.bids ?? []].map((side) => side.reduce((t, [, q]) => t + q, 0)));
    let priced = 0;
    for (const need of LADDER) {
      const rung = planRealize(shortInput(need, deep));
      if ((rung?.legs[0].qty ?? 0) > held) expect(rung?.refused?.reason).toBe('past-book');
      else {
        priced += 1;
        expect(rung?.refused?.reason).not.toBe('past-book');
      }
    }
    expect(priced).toBe(4);
  });

  it('a Gate read takes 300 levels and one coarse read at ten ticks', async () => {
    const urls: string[] = [];
    vi.mocked(axios.get).mockImplementation(async (url: string) => {
      urls.push(url);
      if (url.includes('/contracts/')) return { data: { quanto_multiplier: '0.01', order_price_round: '0.01' } };
      const coarse = url.includes('interval=');
      const step = coarse ? 0.1 : 0.01;
      const size = coarse ? '50000' : '5000';
      return {
        data: {
          bids: range(300, (i) => ({ p: (MID - (coarse ? 4 : 0) - i * step).toFixed(2), s: size })),
          asks: range(300, (i) => ({ p: (MID + (coarse ? 4 : 0.01) + i * step).toFixed(2), s: size })),
        },
      };
    });
    const deep = await fetchDeepBook('GATE', 'ETH', 'USDT');
    expect(urls.filter((url) => url.includes('order_book')).sort()).toEqual([
      'https://api.gateio.ws/api/v4/futures/usdt/order_book?contract=ETH_USDT&limit=300',
      'https://api.gateio.ws/api/v4/futures/usdt/order_book?contract=ETH_USDT&limit=300&interval=0.1',
    ]);
    expect(deep?.asks.length).toBeGreaterThan(300);
    expect(deep?.asks.every(([price], i, all) => i === 0 || price > all[i - 1][0])).toBe(true);
    expect(deep?.bids.every(([price], i, all) => i === 0 || price < all[i - 1][0])).toBe(true);
  });

  it('a failed coarse read keeps the fine book', async () => {
    vi.mocked(axios.post).mockImplementation(async (_url, body) => {
      if ((body as { nSigFigs?: number }).nSigFigs) throw new Error('rate limited');
      return { data: hlBody(undefined) };
    });
    const deep = await fetchDeepBook('HYPERLIQUID', 'ETH', 'USDC');
    expect(deep?.asks).toHaveLength(20);
  });
});

describe('the depth within 2% of mid', () => {
  const ladder = (count: number, step: number, size: number) => ({
    bids: range(count, (i): [string, string] => [String(100 - (i + 0.5) * step), String(size)]),
    asks: range(count, (i): [string, string] => [String(100 + (i + 0.5) * step), String(size)]),
  });
  const limitOf = (url: string): number => Number(/limit=(\d+)/.exec(url)?.[1]);
  const venueWith = (full: ReturnType<typeof ladder>, refuseDeep = false) => {
    const asked: number[] = [];
    vi.mocked(axios.get).mockReset();
    vi.mocked(axios.get).mockImplementation(async (url: string) => {
      const limit = limitOf(url);
      asked.push(limit);
      if (refuseDeep && limit > 100) throw new Error('Request failed with status code 429');
      return { data: { bids: full.bids.slice(0, limit), asks: full.asks.slice(0, limit) } };
    });
    return asked;
  };
  const near = (book: NormalizedBook | null) => estimatedNearMid({ book, side: 'BUY' });

  const checkBook = (symbol: string) => checkBookOf({ cache: new TtlCache() }, symbol);

  it('the check reads 1000 levels and counts those within 2%', async () => {
    const asked = venueWith(ladder(1000, 0.01, 5));
    expect(near(await checkBook('BINANCE_FUTURE_ETH_USDT'))).toBe(200 * 5);
    expect(asked).toEqual([1000]);
  });

  it('a refused 1000-level read falls back to the planner book, scaled to 2% at the density it shows', async () => {
    const asked = venueWith(ladder(1000, 0.01, 5), true);
    const book = await checkBook('BINANCE_FUTURE_ETH_USDT');
    expect(asked).toEqual([1000, 100]);
    expect(near(book)).toBeCloseTo((500 * 2) / 0.995, 6);
    expect(visibleNearMid({ book, side: 'BUY' })).toBe(500);
  });

  it('a thin book of over 100 levels that ends before 2% is not scaled up', async () => {
    venueWith(ladder(150, 0.005, 0.13));
    const book = await checkBook('BINANCE_FUTURE_THIN_USDT');
    expect(book?.cut).toBeUndefined();
    expect(near(book)).toBeCloseTo(150 * 0.13, 6);
  });

  it('a book with fewer levels than asked is whole, so it is not scaled up', async () => {
    venueWith(ladder(40, 0.001, 0.5), true);
    expect(near(await checkBook('BINANCE_FUTURE_THIN_USDT'))).toBeCloseTo(20, 6);
  });

  it('the planner reads 100 levels, before and after the check has read 1000 in the same cache', async () => {
    const full = ladder(1000, 0.01, 5);
    const cache = new TtlCache();
    for (const venue of ['BINANCE', 'ASTER', 'BYBIT', 'OKX']) {
      vi.mocked(axios.get).mockReset();
      vi.mocked(axios.get).mockImplementation(async (url: string) => {
        if (url.includes('/instruments')) return { data: { data: [{ ctVal: '1' }] } };
        const limit = Number(/(?:limit|sz)=(\d+)/.exec(url)?.[1]);
        const [bids, asks] = [full.bids.slice(0, limit), full.asks.slice(0, limit)];
        return { data: { bids, asks, result: { b: bids, a: asks }, data: [{ bids, asks }] } };
      });
      const symbol = `${venue}_FUTURE_ETH_USDT`;
      expect((await checkBookOf({ cache }, symbol))?.asks, venue).toHaveLength(1000);
      expect((await deepBookOf({ cache }, symbol))?.asks, venue).toHaveLength(100);
      expect((await fetchDeepBook(venue, 'ETH', 'USDT'))?.asks, venue).toHaveLength(100);
    }
  });

  it('an opening slice is capped at what the planner book shows within 2%, never scaled past it', () => {
    const legOf = (asks: NormalizedBook['asks'], opens: boolean) => {
      const book: NormalizedBook = { bids: [[99.9, 1]], asks, ts: 0, cut: { bids: true, asks: true } };
      return { symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'BUY' as const, book, mid: 100, opens };
    };
    expect(bookMaxOf([legOf([[100.1, 1], [100.5, 2]], true)])).toBe(3);
    expect(bookMaxOf([legOf([[100.1, 1], [103, 2]], true)])).toBe(1);
    expect(bookMaxOf([legOf([[100.1, 1], [103, 2]], false)])).toBe(3);
    expect(bookMaxOf([{ ...legOf([[100.1, 1], [103, 2]], true), book: { bids: [], asks: [[100.1, 1], [103, 2]], ts: 0 } }])).toBe(3);
  });

  it('a level past 2% does not count', () => {
    const book: NormalizedBook = { bids: [[99.9, 1]], asks: [[100.1, 1], [101.9, 2], [102.1, 1_000]], ts: 0 };
    expect(near(book)).toBe(3);
    expect(estimatedNearMid({ book: null, side: 'BUY' })).toBeNull();
  });
});
