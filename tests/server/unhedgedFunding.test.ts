import { describe, expect, it } from 'vitest';
import { unhedgedFunding, venueFunding, type VenueHistory } from '../../src/server/unhedgedFunding';

const NOW = 1_800_000_000;
const H = 3600;
const DAY = 86_400;
const ago = (sec: number) => NOW - sec;

/** 10 coins LONG since day 10, $1 of funding an hour for the last 5 days. */
const history = (over: Partial<VenueHistory> = {}): VenueHistory => ({
  side: 'LONG',
  perpNow: 10,
  excluded: 0,
  fills: [{ sec: ago(10 * DAY), qty: 10 }],
  boros: [],
  ticks: Array.from({ length: 120 }, (_, i) => ({ sec: ago(i * H + 60), usd: 1 })),
  fromSec: ago(30 * DAY),
  capped: false,
  nowSec: NOW,
  ...over,
});

describe('unhedgedFunding', () => {
  it('a hedge that matured: counts from the maturity', () => {
    const maturity = ago(2 * DAY);
    const u = unhedgedFunding(history({ boros: [{ maturity, sec: ago(9 * DAY), qty: 10 }] }))!;
    expect(u.gapQty).toBe(10);
    expect(u.fundingUsd).toBe(48);
    expect(Math.abs(u.sinceSec - maturity)).toBeLessThanOrEqual(300);
  });

  it('a hedge that was closed: counts from the close', () => {
    const maturity = NOW + 20 * DAY;
    const u = unhedgedFunding(history({ boros: [{ maturity, sec: ago(9 * DAY), qty: 10 }, { maturity, sec: ago(DAY), qty: -10 }] }))!;
    expect(u).toEqual({ sinceSec: ago(DAY), gapQty: 10, fundingUsd: 24 });
  });

  it('a part close: counts only the uncovered share', () => {
    const maturity = NOW + 20 * DAY;
    const u = unhedgedFunding(history({ boros: [{ maturity, sec: ago(9 * DAY), qty: 10 }, { maturity, sec: ago(DAY), qty: -4 }] }))!;
    expect(u.gapQty).toBe(4);
    expect(u.fundingUsd).toBeCloseTo(24 * 0.4, 9);
  });

  it('never hedged: counts from the open', () => {
    const u = unhedgedFunding(history({ fills: [{ sec: ago(3 * DAY), qty: 10 }], ticks: history().ticks.filter((t) => t.sec > ago(3 * DAY)) }))!;
    expect(u).toEqual({ sinceSec: ago(3 * DAY), gapQty: 10, fundingUsd: 72 });
  });

  it('a perp closed and opened again at once keeps the earlier start', () => {
    const reopened = [
      { sec: ago(3 * DAY), qty: 10 },
      { sec: ago(DAY) - 5, qty: -10 },
      { sec: ago(DAY), qty: 10 },
    ];
    const u = unhedgedFunding(history({ fills: reopened, ticks: history().ticks.filter((t) => t.sec > ago(3 * DAY)) }))!;
    expect(u.sinceSec).toBe(ago(3 * DAY));
    expect(u.fundingUsd).toBe(72);
  });

  it('a SHORT perp reads the same with every sign turned', () => {
    const maturity = NOW + 20 * DAY;
    const u = unhedgedFunding(
      history({ side: 'SHORT', perpNow: -10, fills: [{ sec: ago(10 * DAY), qty: -10 }], boros: [{ maturity, sec: ago(9 * DAY), qty: -10 }, { maturity, sec: ago(DAY), qty: 10 }] }),
    )!;
    expect(u).toEqual({ sinceSec: ago(DAY), gapQty: 10, fundingUsd: 24 });
  });

  it('nothing to report when the perp is covered, or only excluded coins are left', () => {
    const maturity = NOW + 20 * DAY;
    expect(unhedgedFunding(history({ boros: [{ maturity, sec: ago(9 * DAY), qty: 10 }] }))).toBeNull();
    expect(unhedgedFunding(history({ excluded: 10 }))).toBeNull();
  });

  it('funding from an earlier position on the same perp does not count', () => {
    const u = unhedgedFunding(history({ fills: [{ sec: ago(4 * DAY), qty: 10 }, { sec: ago(3 * DAY), qty: -10 }, { sec: ago(2 * DAY), qty: 10 }], fromSec: ago(2 * DAY) }))!;
    expect(u).toEqual({ sinceSec: ago(2 * DAY), gapQty: 10, fundingUsd: 48 });
  });

  it('a perp that grew with no hedge keeps the funding from its smaller days', () => {
    const u = unhedgedFunding(history({ fills: [{ sec: ago(4 * DAY), qty: 1 }, { sec: ago(DAY), qty: 9 }], fromSec: ago(4 * DAY) }))!;
    expect(u).toEqual({ sinceSec: ago(4 * DAY), gapQty: 10, fundingUsd: 96 });
  });

  it('a dollar hedge that matured counts from the maturity, however far the price moved', () => {
    const maturity = ago(2 * DAY);
    const u = unhedgedFunding(history({ boros: [{ maturity, sec: ago(9 * DAY), qty: 10, qtyNow: 6 }] }))!;
    expect(u.fundingUsd).toBe(48);
  });

  it('says nothing when only the price opened the gap', () => {
    const maturity = NOW + 20 * DAY;
    expect(unhedgedFunding(history({ boros: [{ maturity, sec: ago(9 * DAY), qty: 10, qtyNow: 6 }] }))).toBeNull();
  });

  it('a Boros leg on the wrong side adds no coins to the gap', () => {
    const maturity = NOW + 20 * DAY;
    const u = unhedgedFunding(history({ boros: [{ maturity, sec: ago(3 * DAY), qty: -10 }], fromSec: ago(4 * DAY) }))!;
    expect(u).toEqual({ sinceSec: ago(4 * DAY), gapQty: 10, fundingUsd: 96 });
  });

  it('says nothing when the read stopped before the gap opened', () => {
    expect(unhedgedFunding(history({ fills: [], capped: true }))).toBeNull();
  });
});

const single = (marketId: number, venue: string) => ({ marketId, base: 'BTC', venue, spreadVenues: null });
const spread = (marketId: number, a: string, b: string) => ({ marketId, base: 'BTC', venue: a, spreadVenues: [a, b] as [string, string] });

describe('venueFunding', () => {
  // Boros, 22 Dec: the spread last settled two hours before the newest hour.
  const averages: Record<number, number[]> = { 1: [0.0318, 0.0315, 0.0315, 0.0315], 2: [0.072, 0.0715, 0.074, 0.0748], 3: [0.05, 0.05, 0.05, 0.052] };
  const hoursOf = async (id: number) => (averages[id] ?? []).map((avg, i) => ({ ts: NOW + i * H, udma: { 1: avg * 2, 7: avg } }));
  const at = (markets: ReturnType<typeof single | typeof spread>[], venue: string) => venueFunding(markets, 'BTC', venue, hoursOf);

  it("is the newest averages of the venue's own market", async () => {
    expect(await at([spread(1, 'HYPERLIQUID', 'GATE'), single(3, 'GATE')], 'GATE')).toEqual({ avg24h: 0.104, avg7d: 0.052 });
  });

  it('is the newest day average also when the week stays flat', async () => {
    const flatWeek = async () => [0.03, 0.09, 0.09].map((day, i) => ({ ts: NOW + i * H, udma: { 1: day, 7: 0.05 } }));
    expect(await venueFunding([single(1, 'GATE')], 'BTC', 'GATE', flatWeek)).toEqual({ avg24h: 0.09, avg7d: 0.05 });
  });

  it('works both averages out from a spread at the hour it last settled, on either side of it', async () => {
    expect(await at([spread(1, 'HYPERLIQUID', 'BYBIT'), single(2, 'HYPERLIQUID')], 'BYBIT')).toEqual({ avg24h: expect.closeTo(0.08, 12), avg7d: expect.closeTo(0.04, 12) });
    expect(await at([spread(1, 'OKX', 'HYPERLIQUID'), single(2, 'HYPERLIQUID')], 'OKX')).toEqual({ avg24h: expect.closeTo(0.206, 12), avg7d: expect.closeTo(0.103, 12) });
  });

  it('knows no average when the other venue has none at that hour', async () => {
    const late = async (id: number) => (await hoursOf(id)).slice(id === 2 ? 2 : 0);
    expect(await venueFunding([spread(1, 'HYPERLIQUID', 'BYBIT'), single(2, 'HYPERLIQUID')], 'BTC', 'BYBIT', late)).toEqual({ avg24h: null, avg7d: null });
  });

  it('tells a venue with no market from a market with no average', async () => {
    expect(await at([single(2, 'HYPERLIQUID')], 'BYBIT')).toBeUndefined();
    expect(await at([single(9, 'BYBIT')], 'BYBIT')).toEqual({ avg24h: null, avg7d: null });
  });
});
