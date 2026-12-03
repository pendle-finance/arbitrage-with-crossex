import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BorosLegFill, BorosMarketOrderRequest, BorosOrderClient } from '../../src/core/boros/orders';
import type { AppDeps } from '../../src/server/app';
import { TtlCache } from '../../src/server/cache';
import { closeBorosLegs, forgetBorosExecutions, type BorosCloseDeps } from '../../src/server/borosClose';
import { createPairPricer } from '../../src/server/routes/borosPair';
import { marketAcc, raw } from '../helpers/boros-fixtures';
import { borosStub } from '../helpers/boros-stub';

// Boros lists an isolated account while its cash is above dust, and keeps its
// market entered at size 0 until an explicit exit, so one market can sit in
// both the cross and the isolated account. Every order this app sends goes to
// cross.

const ADDRESS = '0x1111111111111111111111111111111111111111';
const MARKET = 59;
const TOKEN = 2;

const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/boros/spread-2026-10-08.json', import.meta.url), 'utf8'),
) as { results: Array<{ marketId: number; data: { midApr: number } }> };

const wei = (n: number): string => (BigInt(Math.round(n * 1e6)) * 10n ** 12n).toString();
const wireBook = (midApr: number) => ({
  short: { ia: [Math.round((midApr + 0.001) * 10_000)], sz: [raw(1_000_000)] },
  long: { ia: [Math.round((midApr - 0.001) * 10_000)], sz: [raw(1_000_000)] },
});

interface Row {
  size: number;
  order?: boolean;
}

function bodies(cross: Row | null, iso: Row | null): Record<string, unknown> {
  const crossAcc = marketAcc(ADDRESS, TOKEN);
  const isoAcc = marketAcc(ADDRESS, TOKEN, MARKET);
  const position = (row: Row) => ({
    marketId: MARKET,
    signedSize: row.size === 0 ? '0' : wei(row.size),
    initialMargin: raw(row.order ? 1 : 0),
    orders: row.order ? [{ side: 0, size: raw(1), initialMargin: raw(1) }] : [],
  });
  const rows: unknown[] = [];
  const active: unknown[] = [];
  for (const [row, acc, cash] of [
    [cross, crossAcc, 100_000],
    [iso, isoAcc, 5],
  ] as const) {
    if (!row) continue;
    rows.push({ marketAcc: acc, netBalance: raw(cash), initialMargin: raw(0), positions: [position(row)] });
    if (row.size !== 0) {
      active.push({
        marketAcc: acc,
        marketId: MARKET,
        side: row.size > 0 ? 0 : 1,
        fixedApr: 0.06,
        signedSize: wei(row.size),
        unrealisedPnl: '0',
        settlementPnl: '0',
      });
    }
  }
  return {
    '/apis/v1/markets': { results: fixture.results, total: fixture.results.length, skip: 0 },
    ...Object.fromEntries(
      fixture.results.map((m) => [`/apis/v1/markets/order-book?marketId=${m.marketId}`, wireBook(m.data.midApr)]),
    ),
    '/apis/v1/accounts/market-acc-infos-by-root': { results: rows },
    '/apis/v1/accounts/active-positions': { results: active },
  };
}

function setup(cross: Row | null, iso: Row | null) {
  const placed: BorosMarketOrderRequest[][] = [];
  const fill = (r: BorosMarketOrderRequest): BorosLegFill => ({
    marketId: r.marketId,
    direction: r.direction,
    filledSize: r.size,
    shortfallSize: 0,
    execApr: 0.06,
    feeSize: 0,
    failure: null,
  });
  const client: BorosOrderClient = {
    placeMarketOrders: async (reqs) => {
      placed.push(reqs);
      return reqs.map(fill);
    },
    cancelOrders: async () => {},
    closePosition: async (r) => fill({ ...r, limitApr: 0 }),
  };
  const appDeps = {
    cache: new TtlCache(),
    borosFetch: borosStub(bodies(cross, iso)),
    getBorosOrders: () => client,
    borosSettle: { maxMs: 0 },
  } as unknown as AppDeps;
  const pricer = createPairPricer(appDeps);
  const deps: BorosCloseDeps = {
    getBorosOrders: appDeps.getBorosOrders,
    checkCanTrade: async () => {},
    parseTradableAddress: (value) => String(value),
    pricer,
  };
  return { placed, deps, pricer };
}

const close40 = (deps: BorosCloseDeps) =>
  closeBorosLegs(deps, { address: ADDRESS, legs: [{ marketId: MARKET, size: 40 }], slippagePct: 1, clientOrderId: 'iso-row-close' });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.UTC(2026, 9, 8));
  forgetBorosExecutions();
});
afterEach(() => vi.useRealTimers());

describe('a market listed in both the cross and the isolated account', () => {
  it('an empty isolated row beside cross +100 is ignored: the size, margin and cash stay cross', async () => {
    const { pricer } = setup({ size: 100 }, { size: 0 });
    const alone = await setup({ size: 100 }, null).pricer.loadAccount(ADDRESS, true);
    const account = await pricer.loadAccount(ADDRESS, true);

    expect(account.positionByMarket.get(MARKET)).toBeCloseTo(100, 6);
    expect(account.positionRawByMarket.get(MARKET)).toBe(alone.positionRawByMarket.get(MARKET));
    expect(account.committedMarginByMarket.get(MARKET)).toBe(alone.committedMarginByMarket.get(MARKET));
    expect(account.isolatedMarkets.has(MARKET)).toBe(false);
    expect(account.isolatedByMarket.has(MARKET)).toBe(false);
  });

  it('a close of 40 there sends a 40 short to cross', async () => {
    const { placed, deps } = setup({ size: 100 }, { size: 0 });

    await close40(deps);

    expect(placed).toHaveLength(1);
    expect(placed[0][0]).toMatchObject({ marketId: MARKET, direction: 'short' });
    expect(placed[0][0].size).toBeCloseTo(40, 6);
  });

  it.each([
    ['only a resting order', { size: 0, order: true }],
    ['a position of -20', { size: -20 }],
  ])('an isolated row with %s beside cross +100 keeps the cross size and blocks the close', async (_name, iso) => {
    const { placed, deps, pricer } = setup({ size: 100 }, iso);
    const account = await pricer.loadAccount(ADDRESS, true);

    expect(account.positionByMarket.get(MARKET)).toBeCloseTo(100, 6);
    expect(account.isolatedOccupied.has(MARKET)).toBe(true);
    await expect(close40(deps)).rejects.toThrow();
    expect(placed).toHaveLength(0);
  });

  it('a flat cross entry does not hide an isolated +50: the size reads 50 and the close is blocked', async () => {
    const { placed, deps, pricer } = setup({ size: 0 }, { size: 50 });
    const account = await pricer.loadAccount(ADDRESS, true);

    expect(account.positionByMarket.get(MARKET)).toBeCloseTo(50, 6);
    expect(account.isolatedOccupied.has(MARKET)).toBe(true);
    await expect(close40(deps)).rejects.toThrow();
    expect(placed).toHaveLength(0);
  });

  it('an isolated +50 with no cross entry reads from isolated', async () => {
    const account = await setup(null, { size: 50 }).pricer.loadAccount(ADDRESS, true);

    expect(account.positionByMarket.get(MARKET)).toBeCloseTo(50, 6);
    expect(account.isolatedMarkets.has(MARKET)).toBe(true);
    expect(account.isolatedOccupied.has(MARKET)).toBe(true);
  });
});
