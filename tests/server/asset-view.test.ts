/**
 * GET /api/asset-view/:address — grouping by underlying asset, the venue-
 * reported lifetime sums (open + closed, both sides), the `since` window,
 * and the degradation paths (Gate missing, history unreadable, unknown
 * markets). Boros is stubbed through the AppDeps.borosFetch seam; Gate via
 * nock — same harness as the strategy route tests.
 */
import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoreError } from '../../src/core/errors';
import { Store } from '../../src/engine/db';
import type { PairRow, VenuePort } from '../../src/engine/types';
import { BOROS_LIVE_TTL_MS } from '../../src/server/routes/assetView';
import { TtlCache } from '../../src/server/cache';
import { INTEREST_PAGE_SIZE } from '../../src/server/interestLedger';
import { marketAcc, raw } from '../helpers/boros-fixtures';
import { borosStub } from '../helpers/boros-stub';
import { gate, HOST, makeTestApp, mockGateGet } from './helpers/gate-nock';

const ADDR = '0xB2684Cd15b0CF17050531C51d581A9dDc365f1ef';
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;
/** This account's cross USDT (tokenId 3) handle. */
const CROSS_USDT = marketAcc(ADDR, 3);

/** ETH book: SHORT HL / LONG OKX Boros pair (tokenId 3 = USDT, so token
 * amounts are dollars), plus settlement + fill history for both markets. */
function borosBodies(): Record<string, unknown> {
  const market = (marketId: number, platformName: string) => ({
    marketId,
    tokenId: 3,
    imData: { name: `${platformName} ETH 31 Jul 2026`, maturity: NOW + 15 * DAY },
    extConfig: { settleFeeRate: '1000000000000000', paymentPeriod: 3600 },
    config: { status: 2 },
    platform: { platformId: platformName },
    metadata: { underlyingSymbol: 'ETH' },
    data: { markApr: 0.076, floatingApr: 0.075, assetMarkPrice: 1880 },
  });
  return {
    '/apis/v1/markets': {
      results: [market(155, 'Hyperliquid'), market(158, 'OKX')],
      total: 2,
      skip: 0,
    },
    // The two account reads the client joins into collateral zones.
    '/apis/v1/accounts/market-acc-infos-by-root': {
      results: [
        {
          marketAcc: CROSS_USDT,
          netBalance: raw(20_000),
          initialMargin: raw(10_000),
          availableInitialMargin: raw(9_000),
          positions: [
            { marketId: 155, signedSize: raw(-1_000_000), initialMargin: raw(5_000), maintMargin: raw(3_000), liquidationApr: raw(0.12), orders: [] },
            { marketId: 158, signedSize: raw(1_000_000), initialMargin: raw(5_000), maintMargin: raw(3_000), liquidationApr: raw(0.015), orders: [] },
          ],
        },
      ],
    },
    '/apis/v1/accounts/active-positions': {
      results: [
        {
          marketAcc: CROSS_USDT,
          marketId: 155,
          side: 1,
          fixedApr: 0.08,
          signedSize: raw(-1_000_000),
          unrealisedPnl: raw(820),
          settlementPnl: raw(3_205),
        },
        {
          marketAcc: CROSS_USDT,
          marketId: 158,
          side: 0,
          fixedApr: 0.03,
          signedSize: raw(1_000_000),
          unrealisedPnl: raw(-300),
          settlementPnl: raw(1_120),
        },
      ],
    },
    // The fill feed is per (marketAcc, marketId); the stub keys on the
    // marketId query param, so the bare path is the empty default for every
    // market the account touched but this book does not model.
    '/apis/v1/accounts/position-update-events': { results: [], resumeToken: null },
    '/apis/v1/accounts/position-update-events?marketId=155': {
      results: [
        {
          marketId: 155,
          timestamp: NOW - 12 * DAY,
          fee: raw(390),
          pnl: raw(-390),
          prevPositionS: '0',
          postPositionS: raw(-1_000_000),
          tradeRate: 0.08,
        },
      ],
      resumeToken: null,
    },
    '/apis/v1/accounts/position-update-events?marketId=158': {
      results: [
        {
          marketId: 158,
          timestamp: NOW - 12 * DAY,
          fee: raw(300),
          pnl: raw(-300),
          prevPositionS: '0',
          postPositionS: raw(1_000_000),
        },
      ],
      resumeToken: null,
    },
    // Doubles as the fill feed's market enumerator: every row carries the
    // (marketAcc, marketId) pair the feed is keyed by.
    '/apis/v1/accounts/settlement-events': {
      results: [
        {
          marketAcc: CROSS_USDT,
          marketId: 155,
          timestamp: NOW - 2 * DAY,
          positionSize: raw(1_000_000),
          settlement: raw(100),
          fee: raw(2),
          settlementRate: 0.07,
        },
        {
          marketAcc: CROSS_USDT,
          marketId: 155,
          timestamp: NOW - 10 * DAY,
          positionSize: raw(1_000_000),
          settlement: raw(100),
          fee: raw(2),
          settlementRate: 0.07,
        },
        {
          marketAcc: CROSS_USDT,
          marketId: 158,
          timestamp: NOW - 2 * DAY,
          positionSize: raw(1_000_000),
          settlement: raw(-40),
          fee: raw(2),
          settlementRate: 0.07,
        },
      ],
      resumeToken: null,
    },
  };
}

const gatePositions = [
  {
    symbol: 'HYPERLIQUID_FUTURE_ETH_USDC',
    position_side: 'SHORT',
    position_qty: '-531',
    position_value: '1000000',
    entry_price: '1883.0',
    mark_price: '1885.0',
    leverage: '10',
    upnl: '50',
    funding_fee: '3120',
    fee: '-210',
    initial_margin: '12500',
    create_time: String((NOW - 12 * DAY) * 1000),
  },
  {
    symbol: 'OKX_FUTURE_ETH_USDT',
    position_side: 'LONG',
    position_qty: '531',
    position_value: '1000000',
    entry_price: '1883.4',
    mark_price: '1885.0',
    leverage: '10',
    upnl: '-45',
    funding_fee: '-1940',
    fee: '-202',
    initial_margin: '12500',
    create_time: String((NOW - 12 * DAY) * 1000),
  },
];

const closedPositions = [
  {
    symbol: 'GATE_FUTURE_ETH_USDT',
    closed_pnl: '150',
    funding_fee: '30',
    fee: '-12',
    liq_fee: '0',
    update_time: String((NOW - 5 * DAY) * 1000),
    business_type: 'FUTURE',
  },
  {
    symbol: 'GATE_FUTURE_ETH_USDT',
    closed_pnl: '-20',
    funding_fee: '5',
    fee: '-3',
    liq_fee: '0',
    update_time: String((NOW - 4 * DAY) * 1000),
    business_type: 'FUTURE',
  },
  {
    symbol: 'OKX_FUTURE_BTC_USDT',
    closed_pnl: '77',
    funding_fee: '11',
    fee: '-6',
    liq_fee: '0',
    update_time: String((NOW - 6 * DAY) * 1000),
    business_type: 'FUTURE',
  },
];

const REBATE_ENV = ['BOROS_ROOT_ADDRESS', 'BOROS_ACCOUNT_ID', 'BOROS_AGENT_PRIVATE_KEY'] as const;
const AGENT_KEY = `0x${'11'.repeat(32)}`;

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  for (const k of REBATE_ENV) delete process.env[k];
});

const get = (url: string) => app!.inject({ method: 'GET', url, headers: HOST });

describe('GET /api/asset-view/:address', () => {
  it('rejects a malformed address with a 400 validation envelope (no upstream calls)', async () => {
    const calls: string[] = [];
    app = makeTestApp({ borosFetch: borosStub({}, calls) });
    const res = await get('/api/asset-view/nonsense');
    expect(res.statusCode).toBe(400);
    expect(res.json().error.category).toBe('validation');
    expect(calls).toHaveLength(0);
  });

  it("annualises each open perp's last 7 days of funding, off its own ledger rows", async () => {
    // The floating rate of a venue no Boros market tells: what the position
    // realised over the trailing week, and never anything older.
    app = makeTestApp({ borosFetch: borosStub({ ...borosBodies(), '/apis/v1/markets': { results: [], total: 0, skip: 0 } }) });
    const withIds = [
      { ...gatePositions[0], position_id: 'hl-1' },
      { ...gatePositions[1], position_id: 'okx-1' },
    ];
    mockGateGet('/positions', { body: withIds });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { body: [] }).persist();
    const tick = (pid: string, usd: number, ageDays: number) => ({
      business_id: `${pid}_${ageDays}`,
      change: String(usd),
      create_time: String((NOW - ageDays * DAY) * 1000),
      statement_type: 'FUNDING_FEE',
    });
    mockGateGet('/account_book', {
      body: [
        // HL short received $100 a day for the week; one tick from 9 days
        // ago sits outside it and must not count.
        ...[1, 2, 3, 4, 5, 6, 6.5].map((d) => tick('hl-1', 100, d)),
        tick('hl-1', 5_000, 9),
        // OKX long paid $50 a day.
        ...[1, 3, 5].map((d) => tick('okx-1', -50, d)),
      ],
    }).persist();

    const res = await get(`/api/asset-view/${ADDR}?since=0`);
    expect(res.statusCode).toBe(200);
    const eth = res.json().data.assets.find((a: { base: string }) => a.base === 'ETH');
    const week = 7 / 365;
    // $700 on $1,000,000 over a week; −$150 on $1,000,000 over a week.
    expect(eth.fundingApr7d.HYPERLIQUID).toBeCloseTo(700 / 1_000_000 / week, 9);
    // The LONG paid it, so the venue's rate is positive.
    expect(eth.fundingApr7d.OKX).toBeCloseTo(150 / 1_000_000 / week, 9);
  });

  it("keeps a position's own average only from a full week, when Boros tells the other exchange", async () => {
    const bodies = borosBodies();
    const markets = bodies['/apis/v1/markets'] as { results: { marketId: number }[] };
    bodies['/apis/v1/markets'] = { results: markets.results.filter((m) => m.marketId === 155), total: 1, skip: 0 };
    bodies['/apis/v1/indicators?marketId=155'] = { results: [{ ts: NOW - 3600, udma: { 7: 0.1 } }] };
    const ratesAt = async (ageDays: number) => {
      app = makeTestApp({ borosFetch: borosStub(bodies) });
      mockGateGet('/positions', { body: [{ ...gatePositions[0], position_id: 'hl-1' }, { ...gatePositions[1], position_id: 'okx-1', create_time: String((NOW - ageDays * DAY) * 1000) }] });
      mockGateGet('/history_positions', { body: [] });
      mockGateGet('/history_margin_interests', { body: [] });
      mockGateGet('/account_book', { body: [{ business_id: 'okx-1_1', change: '-50', create_time: String((NOW - DAY) * 1000), statement_type: 'FUNDING_FEE' }] });
      const res = await get(`/api/asset-view/${ADDR}?since=0`);
      await app!.close();
      return res.json().data.assets.find((a: { base: string }) => a.base === 'ETH').fundingApr7d;
    };
    expect(await ratesAt(2)).toEqual({ HYPERLIQUID: 0.1 });
    expect(await ratesAt(8)).toEqual({ HYPERLIQUID: 0.1, OKX: expect.closeTo(50 / 1_000_000 / (7 / 365), 9) });
  });

  it('the trailing rate uses the average size of the week, and waits for a day of history', async () => {
    app = makeTestApp({ borosFetch: borosStub({ ...borosBodies(), '/apis/v1/markets': { results: [], total: 0, skip: 0 } }) });
    const [hl, okx] = gatePositions;
    mockGateGet('/positions', {
      body: [{ ...hl, position_id: 'hl-1' }, { ...okx, position_id: 'okx-1', create_time: String((NOW - 2 * 3600) * 1000) }],
    });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    // The Hyperliquid short doubled to 531 halfway through the week.
    mockGateGet('/history_trades', {
      body: [{ symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', side: 'SELL', qty: '265.5', price: '1883', fee: '1', create_time: String((NOW - 3.5 * DAY) * 1000) }],
    }).persist();
    const tick = (pid: string, usd: number, ageDays: number) => ({
      business_id: `${pid}_${ageDays}`,
      change: String(usd),
      create_time: String((NOW - ageDays * DAY) * 1000),
      statement_type: 'FUNDING_FEE',
    });
    mockGateGet('/account_book', { body: [...[1, 2, 3, 4, 5, 6].map((d) => tick('hl-1', 100, d)), tick('okx-1', -50, 0.05)] }).persist();
    const res = await get(`/api/asset-view/${ADDR}?since=${NOW - 20 * DAY}`);
    const eth = res.json().data.assets.find((a: { base: string }) => a.base === 'ETH');
    expect(eth.fundingApr7d.HYPERLIQUID).toBeCloseTo(600 / 750_000 / (7 / 365), 4);
    expect(eth.fundingApr7d).not.toHaveProperty('OKX');
  });

  /** Hyperliquid's Boros SHORT was closed two days ago; OKX's LONG is still on. */
  const hyperliquidUnhedged = async (coinUsdThen: number | null, change: (bodies: Record<string, unknown>) => void = () => {}, okx: object = {}) => {
    const bodies = borosBodies();
    const fills = (id: number) => bodies[`/apis/v1/accounts/position-update-events?marketId=${id}`] as { results: object[] };
    const indicators = (id: number, u: number, udma: number) => {
      bodies[`/apis/v1/indicators?marketId=${id}`] = { results: [{ ts: NOW - 3600, ...(coinUsdThen === null ? {} : { ap: coinUsdThen }), u, udma: { 7: udma } }] };
    };
    indicators(155, 0.09, 0.071);
    indicators(158, 0.02, 0.04);
    fills(155).results.push({ marketId: 155, timestamp: NOW - 2 * DAY, fee: raw(1), pnl: raw(0), prevPositionS: raw(-1_000_000), postPositionS: '0', tradeRate: 0.08 });
    change(bodies);
    app = makeTestApp({ borosFetch: borosStub(bodies) });
    mockGateGet('/positions', { body: [{ ...gatePositions[0], position_id: 'hl-1' }, { ...gatePositions[1], position_id: 'okx-1', ...okx }] });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', {
      body: [
        { symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', side: 'SELL', qty: '531', fee: '1', create_time: String((NOW - 12 * DAY) * 1000) },
        { symbol: 'OKX_FUTURE_ETH_USDT', side: 'BUY', qty: '531', fee: '1', create_time: String((NOW - 12 * DAY) * 1000) },
      ],
    }).persist();
    const tick = (pid: string, usd: number, ageDays: number) => ({
      business_id: `${pid}_${ageDays}`,
      change: String(usd),
      create_time: String((NOW - ageDays * DAY) * 1000),
      statement_type: 'FUNDING_FEE',
    });
    mockGateGet('/account_book', {
      body: [...[0.5, 1, 1.5, 3, 4].map((d) => tick('hl-1', 100, d)), ...[0.5, 1].map((d) => tick('okx-1', -50, d))],
    }).persist();

    const res = await get(`/api/asset-view/${ADDR}?since=${NOW - 20 * DAY}`);
    const eth = res.json().data.assets.find((a: { base: string }) => a.base === 'ETH');
    const [hlOut, okxOut] = ['HYPERLIQUID', 'OKX'].map((venue) => eth.perpOpen.find((l: { venue: string }) => l.venue === venue));
    return { eth, hl: hlOut, okx: okxOut };
  };

  it('reads what each perp settled since its Boros leg was closed, and its last funding rate', async () => {
    // The coin was at $1,883 when both $1,000,000 legs were opened.
    const { eth, hl, okx } = await hyperliquidUnhedged(1883);
    // Three payments since the close; the two before it were hedged.
    expect(hl.unhedged).toEqual({ sinceSec: NOW - 2 * DAY, gapQty: 531, fundingUsd: 300 });
    expect(okx.unhedged).toBeNull();
    // The SHORT received Hyperliquid's last 9%, the LONG paid OKX's last 2%.
    expect([hl.fundingAprLast, okx.fundingAprLast]).toEqual([0.09, -0.02]);
    expect(eth.fundingApr7d).toEqual({ HYPERLIQUID: 0.071, OKX: 0.04 });
  });

  it('sizes a dollar leg at the coin price when it was opened, and says nothing without that price', async () => {
    // At $3,766 the $1,000,000 leg covered half of the 531 coins, so half of
    // the two payments before the close was unhedged too.
    const { hl } = await hyperliquidUnhedged(3766);
    expect(hl.unhedged.sinceSec).toBe(NOW - 12 * DAY);
    expect(hl.unhedged.fundingUsd).toBeCloseTo(300 + 2 * 50, 1);
    await app!.close();
    expect((await hyperliquidUnhedged(null)).hl.unhedged).toBeNull();
  });

  it('an old market that matured before the perp was opened hides nothing, even with no price', async () => {
    const oldMarket = (bodies: Record<string, unknown>) => {
      const markets = bodies['/apis/v1/markets'] as { results: { marketId: number; imData: object }[]; total: number };
      const old = { ...markets.results[0], marketId: 99, imData: { ...markets.results[0].imData, maturity: NOW - 60 * DAY } };
      bodies['/apis/v1/markets'] = { ...markets, results: [...markets.results, old], total: 3 };
      const settled = bodies['/apis/v1/accounts/settlement-events'] as { results: object[] };
      settled.results.push({ marketAcc: CROSS_USDT, marketId: 99, timestamp: NOW - 61 * DAY, positionSize: raw(1_000_000), settlement: raw(1), fee: raw(0), settlementRate: 0.07 });
      bodies['/apis/v1/accounts/position-update-events?marketId=99'] = {
        results: [{ marketId: 99, timestamp: NOW - 90 * DAY, fee: raw(0), pnl: raw(0), prevPositionS: '0', postPositionS: raw(-1_000_000), tradeRate: 0.08 }],
        resumeToken: null,
      };
    };
    const shown = { sinceSec: NOW - 2 * DAY, gapQty: 531, fundingUsd: 300 };
    expect((await hyperliquidUnhedged(1883, oldMarket)).hl.unhedged).toEqual(shown);
    await app!.close();
    // The coin's other perp is older than that market.
    const older = { create_time: String((NOW - 80 * DAY) * 1000) };
    expect((await hyperliquidUnhedged(1883, oldMarket, older)).hl.unhedged).toEqual(shown);
  });

  it('says nothing about the uncovered part when Gate answers with a rate limit and only old fills are left', async () => {
    expect((await hyperliquidUnhedged(1883)).hl.unhedged).not.toBeNull();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 40_000 });
    try {
      nock.cleanAll();
      mockGateGet('/positions', { body: [{ ...gatePositions[0], position_id: 'hl-1', position_qty: '-1062' }] });
      mockGateGet('/history_positions', { body: [] });
      mockGateGet('/history_margin_interests', { body: [] });
      mockGateGet('/history_trades', { status: 429, body: { label: 'TOO_MANY_REQUESTS' } }).persist();
      mockGateGet('/account_book', { body: [] }).persist();
      const res = await get(`/api/asset-view/${ADDR}?since=${NOW - 20 * DAY}`);
      const [hl] = res.json().data.assets.find((a: { base: string }) => a.base === 'ETH').perpOpen;
      expect([hl.qty, hl.unhedged]).toEqual([1062, null]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads Bybit's last rate from Bybit when Boros has only a spread there, and shows none when Bybit is down", async () => {
    const lastRates = async (history: Record<string, unknown>) => {
      app = makeTestApp({ borosFetch: borosStub({ ...borosBodies(), ...history }) });
      mockGateGet('/positions', { body: [gatePositions[0], { ...gatePositions[1], symbol: 'BYBIT_FUTURE_ETH_USDT' }] });
      mockGateGet('/history_positions', { body: [] });
      mockGateGet('/history_margin_interests', { body: [] });
      mockGateGet('/account_book', { body: [] });
      const res = await get(`/api/asset-view/${ADDR}?since=0`);
      await app!.close();
      const eth = res.json().data.assets.find((a: { base: string }) => a.base === 'ETH');
      return eth.perpOpen.map((p: { fundingAprLast: number | null }) => p.fundingAprLast);
    };
    // 0.01% every 8 hours is 10.95% a year, and the LONG paid it.
    const list = [NOW - 3600, NOW - 9 * 3600].map((sec) => ({ fundingRate: '0.0001', fundingRateTimestamp: String(sec * 1000) }));
    expect(await lastRates({ '/v5/market/funding/history': { result: { list } } })).toEqual([null, expect.closeTo(-0.1095, 9)]);
    expect(await lastRates({})).toEqual([null, null]);
  });

  it('serves the Boros accounts alone, the same rows the asset view carries, with balance in the token', async () => {
    // The header polls this on every tab; the asset view is far heavier.
    app = makeTestApp({ borosFetch: borosStub(borosBodies()) });
    mockGateGet('/positions', { body: gatePositions });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { body: [] }).persist();

    const light = await get(`/api/boros/margin/${ADDR}`);
    expect(light.statusCode).toBe(200);
    const rows = light.json().data.borosMargin;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ collateral: 'USDT', isCross: true, equityToken: 20_000 });

    const full = await get(`/api/asset-view/${ADDR}?since=0`);
    expect(full.json().data.borosMargin).toEqual(rows);

    expect((await get('/api/boros/margin/nonsense')).statusCode).toBe(400);
  });

  it('flags cached margin during a 429 and reads the account again for a hedge', async () => {
    const cache = new TtlCache();
    const key = `boros:collaterals:${ADDR.toLowerCase()}`;
    await cache.get(key, 0, async () => []);
    await cache.get(key, 0, async () => Promise.reject({ response: { status: 429 } }));
    app = makeTestApp({ cache, borosFetch: borosStub(borosBodies()) });
    const path = `/api/boros/margin/${ADDR}`;
    expect((await get(path)).json().data).toEqual({ stale: true, borosMargin: [] });
    expect((await get(`${path}?fresh=1`)).json().data).toMatchObject({
      stale: false,
      borosMargin: [{ equityToken: 20_000 }],
    });
  });

  it('keys the header margin by the lowercase address, as the asset view and the trades do', async () => {
    // A trade refreshes only the lowercase entry, so a checksummed key kept
    // the margin from before the trade for 30 s.
    const calls: string[] = [];
    app = makeTestApp({ borosFetch: borosStub(borosBodies(), calls) });
    mockGateGet('/positions', { body: [] });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { body: [] }).persist();

    expect((await get(`/api/boros/margin/${ADDR}`)).statusCode).toBe(200);
    expect((await get(`/api/asset-view/${ADDR}?since=0`)).statusCode).toBe(200);
    expect(calls.filter((c) => c.includes('/market-acc-infos-by-root'))).toHaveLength(1);
  });

  it('after a trade, fresh=live re-reads the Gate positions and the Boros account, but leaves the Boros history on its cache', async () => {
    // Forcing the Boros reads fresh on every post-trade refresh queued the
    // view behind the 30-a-minute Boros pacer for minutes.
    const calls: string[] = [];
    let positionReads = 0;
    const bodies = { ...borosBodies(), '/apis/v1/indicators': { results: [{ ts: NOW - 3600, udma: { 7: 0.07 } }] } };
    app = makeTestApp({ borosFetch: borosStub(bodies, calls) });
    gate().persist().get('/api/v4/crossex/positions').query(true).reply(200, () => {
      positionReads += 1;
      return [];
    });
    mockGateGet('/history_positions', { body: [] }).persist();
    mockGateGet('/history_margin_interests', { body: [] }).persist();
    mockGateGet('/history_trades', { body: [] }).persist();

    expect((await get(`/api/asset-view/${ADDR}?since=0`)).statusCode).toBe(200);
    const borosReads = calls.length;
    expect(positionReads).toBe(1);
    expect((await get(`/api/asset-view/${ADDR}?since=0&fresh=live`)).statusCode).toBe(200);
    expect(positionReads).toBe(2);
    // Only the account read (its positions per market) comes again; no history read.
    const again = calls.slice(borosReads);
    expect(again.length).toBeGreaterThan(0);
    expect(again.every((c) => c.includes('/market-acc-infos-by-root') || c.includes('/active-positions'))).toBe(true);
  });

  it('keeps the last Gate positions when the read after a trade meets a rate limit', async () => {
    app = makeTestApp({ borosFetch: borosStub(borosBodies()) });
    mockGateGet('/positions', { body: gatePositions });
    mockGateGet('/positions', { status: 429, body: { label: 'TOO_MANY_REQUESTS', message: 'too many requests' } });
    mockGateGet('/history_positions', { body: [] }).persist();
    mockGateGet('/history_margin_interests', { body: [] }).persist();
    mockGateGet('/history_trades', { body: [] }).persist();

    const view = async (query: string) => {
      const res = await get(`/api/asset-view/${ADDR}?since=0${query}`);
      expect(res.statusCode).toBe(200);
      const data = res.json().data as { assets: { perpOpen: unknown[] }[]; warnings: string[]; perpAvailable: boolean };
      return { perps: data.assets.flatMap((a) => a.perpOpen), warnings: data.warnings.join(' '), perpAvailable: data.perpAvailable };
    };
    const before = await view('');
    expect(before.perps).toHaveLength(gatePositions.length);
    const limited = await view('&fresh=live');
    expect(limited.perps).toEqual(before.perps);
    expect(limited.warnings).not.toContain('Gate positions');
    expect(limited.perpAvailable).toBe(true);
  });

  it.each([
    ['a 500', 500, { label: 'INTERNAL', message: 'down' }],
    ['a 429 with nothing cached', 429, { label: 'TOO_MANY_REQUESTS', message: 'too many requests' }],
  ])('says the Gate positions were not read after %s', async (_name, status, body) => {
    app = makeTestApp({ borosFetch: borosStub(borosBodies()) });
    mockGateGet('/positions', { status, body }).persist();
    mockGateGet('/history_positions', { body: [] }).persist();
    mockGateGet('/history_margin_interests', { body: [] }).persist();
    mockGateGet('/history_trades', { body: [] }).persist();
    const res = await get(`/api/asset-view/${ADDR}?since=0`);
    expect(res.statusCode).toBe(200);
    expect(res.json().data.perpAvailable).toBe(false);
  });

  it('counts a held Boros position in a market the app cannot find, without the unpriced warning', async () => {
    const bodies = borosBodies();
    const markets = bodies['/apis/v1/markets'] as { results: Array<{ marketId: number }>; total: number };
    markets.results = markets.results.filter((m) => m.marketId !== 158);
    markets.total = 1;
    app = makeTestApp({ borosFetch: borosStub(bodies) });
    mockGateGet('/positions', { body: [] });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { body: [] }).persist();
    const { data } = (await get(`/api/asset-view/${ADDR}?since=0`)).json();
    expect(data.assets.flatMap((a: { borosOpen: unknown[] }) => a.borosOpen)).toHaveLength(1);
    expect(data.unlistedBoros).toBe(1);
    expect(data.unpricedZones).toBe(0);
    expect(data.warnings.join(' ')).not.toMatch(/collateral zone/);
  });

  it('shares one build between the same view asked twice while it builds', async () => {
    let positionReads = 0;
    app = makeTestApp({ borosFetch: borosStub(borosBodies()) });
    gate().persist().get('/api/v4/crossex/positions').query(true).reply(200, () => {
      positionReads += 1;
      return [];
    });
    mockGateGet('/history_positions', { body: [] }).persist();
    mockGateGet('/history_margin_interests', { body: [] }).persist();
    mockGateGet('/history_trades', { body: [] }).persist();

    const [a, b] = await Promise.all([get(`/api/asset-view/${ADDR}?since=0&fresh=live`), get(`/api/asset-view/${ADDR}?since=0&fresh=live`)]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect(a.json().data).toEqual(b.json().data);
    expect(positionReads).toBe(1);
  });

  it('rejects a since in the future', async () => {
    app = makeTestApp({ borosFetch: borosStub({}) });
    const res = await get(`/api/asset-view/${ADDR}?since=${NOW + DAY}`);
    expect(res.statusCode).toBe(400);
  });

  it('groups both sides by asset with venue-reported lifetime numbers', async () => {
    app = makeTestApp({ borosFetch: borosStub(borosBodies()) });
    mockGateGet('/positions', { body: gatePositions });
    mockGateGet('/history_positions', { body: closedPositions });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { body: [] }).persist();

    const res = await get(`/api/asset-view/${ADDR}?since=0`);
    expect(res.statusCode).toBe(200);
    const { data } = res.json();

    expect(data.assets).toHaveLength(2);
    const eth = data.assets.find((a: { base: string }) => a.base === 'ETH');
    const btc = data.assets.find((a: { base: string }) => a.base === 'BTC');

    // ETH: two open perps, venue-normalized, with the venue's own numbers.
    expect(eth.perpOpen).toHaveLength(2);
    const hl = eth.perpOpen.find((l: { venue: string }) => l.venue === 'HYPERLIQUID');
    expect(hl).toMatchObject({
      side: 'SHORT',
      qty: 531,
      upnlUsd: 50,
      fundingUsd: 3120,
      feesUsd: 210,
      imUsd: 12500,
      openedAt: NOW - 12 * DAY,
    });

    // Closed perps aggregate per symbol (two GATE ETH rows fold into one).
    expect(eth.perpClosed).toHaveLength(1);
    expect(eth.perpClosed[0]).toMatchObject({
      symbol: 'GATE_FUTURE_ETH_USDT',
      venue: 'GATE',
      closedPnlUsd: 130,
      fundingUsd: 35,
      feesUsd: 15,
      count: 2,
      lastClosedAt: NOW - 4 * DAY,
    });

    // Open Boros legs: signed size → side, token amounts in USD (USDT zone).
    expect(eth.borosOpen).toHaveLength(2);
    const bHl = eth.borosOpen.find((l: { marketId: number }) => l.marketId === 155);
    expect(bHl).toMatchObject({
      venue: 'HYPERLIQUID',
      side: 'SHORT',
      sizeToken: 1_000_000,
      notionalUsd: 1_000_000,
    });
    expect(bHl.settleUsd).toBeCloseTo(3_205, 6);
    expect(bHl.mtmUsd).toBeCloseTo(820, 6);
    expect(bHl.imUsd).toBeCloseTo(5_000, 6);
    // The venue's own liquidation APR rides on each leg (a rate, unscaled).
    expect(bHl.liquidationApr).toBeCloseTo(0.12, 9);
    expect(eth.borosOpen.find((l: { marketId: number }) => l.marketId === 158).liquidationApr).toBeCloseTo(0.015, 9);

    // One margin bucket: the cross USDT account that holds both legs.
    expect(data.borosMargin).toHaveLength(1);
    expect(data.borosMargin[0]).toMatchObject({ tokenId: 3, collateral: 'USDT', isCross: true });
    // equity 20,000 / maintenance (3,000 + 3,000); venue-reported free margin.
    expect(data.borosMargin[0].healthFactor).toBeCloseTo(20_000 / 6_000, 9);
    expect(data.borosMargin[0].availableToken).toBeCloseTo(9_000, 6);
    expect(data.borosMargin[0].availableUsd).toBeCloseTo(9_000, 6);
    expect(data.borosMargin[0].equityUsd).toBeCloseTo(20_000, 6);
    expect(data.borosMargin[0].maintMarginUsd).toBeCloseTo(6_000, 6);

    // History sums: settlements + fills per market, all-time (since=0).
    const h155 = eth.borosHistory.find((h: { marketId: number }) => h.marketId === 155);
    expect(h155.settleUsd).toBeCloseTo(200, 6);
    expect(h155.settleFeeUsd).toBeCloseTo(4, 6);
    // The locked rate is replayed from the OPENING fill (0 → −1M at 8%), so
    // a matured or closed market keeps it after the chain forgets the position.
    expect(h155.entryApr).toBeCloseTo(0.08, 9);
    expect(h155.side).toBe('SHORT');
    expect(h155.tradePnlUsd).toBeCloseTo(-390, 6);
    expect(h155.tradeFeeUsd).toBeCloseTo(390, 6);
    const h158 = eth.borosHistory.find((h: { marketId: number }) => h.marketId === 158);
    expect(h158.settleUsd).toBeCloseTo(-40, 6);

    // BTC exists purely from closed history — no open legs.
    expect(btc.perpOpen).toHaveLength(0);
    expect(btc.borosOpen).toHaveLength(0);
    expect(btc.perpClosed[0].closedPnlUsd).toBe(77);
    expect(btc.earliestSec).toBe(NOW - 6 * DAY);

    // Clocks and coverage.
    expect(eth.earliestSec).toBe(NOW - 12 * DAY);
    expect(data.earliestSec).toBe(NOW - 12 * DAY);
    expect(data.coverage).toEqual({
      settlementsFromSec: 0,
      perpClosedFromSec: 0,
      borosTxnsComplete: true,
      backfilling: false,
    });
    expect(data.warnings).toHaveLength(0);
  });

  it('emits a margin row for a collateral-only bucket, with null health and the fallback available', async () => {
    const ISO = marketAcc(ADDR, 3, 155);
    const bodies = {
      '/apis/v1/markets': {
        results: [
          {
            marketId: 155,
            tokenId: 3,
            imData: { name: 'Hyperliquid ETH 31 Jul 2026', maturity: NOW + 15 * DAY },
            extConfig: { settleFeeRate: '0', paymentPeriod: 3600 },
            config: { status: 2 },
            platform: { platformId: 'Hyperliquid' },
            metadata: { underlyingSymbol: 'ETH' },
            data: { markApr: 0.07, floatingApr: 0.07, assetMarkPrice: 1880 },
          },
        ],
        total: 1,
        skip: 0,
      },
      '/apis/v1/accounts/market-acc-infos-by-root': {
        results: [{ marketAcc: ISO, netBalance: raw(500), initialMargin: raw(0), positions: [] }],
      },
      '/apis/v1/accounts/active-positions': { results: [] },
      '/apis/v1/accounts/position-update-events': { results: [], resumeToken: null },
      '/apis/v1/accounts/settlement-events': { results: [], resumeToken: null },
    };
    app = makeTestApp({ borosFetch: borosStub(bodies) });
    mockGateGet('/positions', { body: [] });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { body: [] }).persist();

    const res = await get(`/api/asset-view/${ADDR}?since=0`);
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data.borosMargin).toHaveLength(1);
    const b = data.borosMargin[0];
    expect(b).toMatchObject({ tokenId: 3, collateral: 'USDT', isCross: false, accountMarketId: 155 });
    expect(b.marketId).toBeUndefined();
    // No position, so no maintenance margin → nothing to liquidate against.
    expect(b.healthFactor).toBeNull();
    // No venue availableInitialMargin here → netBalance minus committed (0).
    expect(b.availableToken).toBeCloseTo(500, 6);
    expect(b.availableUsd).toBeCloseTo(500, 6);
  });

  it("keeps a bucket's health when its token has no USD price, with the USD fields null", async () => {
    const CROSS_BNB = marketAcc(ADDR, 4); // tokenId 4 = BNB, with no BNB market to price it
    const bodies = {
      '/apis/v1/markets': { results: [], total: 0, skip: 0 },
      '/apis/v1/accounts/market-acc-infos-by-root': {
        results: [
          {
            marketAcc: CROSS_BNB,
            netBalance: raw(10),
            initialMargin: raw(4),
            availableInitialMargin: raw(6),
            positions: [{ marketId: 300, signedSize: raw(2), initialMargin: raw(4), maintMargin: raw(2), orders: [] }],
          },
        ],
      },
      '/apis/v1/accounts/active-positions': { results: [] },
      '/apis/v1/accounts/position-update-events': { results: [], resumeToken: null },
      '/apis/v1/accounts/settlement-events': { results: [], resumeToken: null },
    };
    app = makeTestApp({ borosFetch: borosStub(bodies) });
    mockGateGet('/positions', { body: [] });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { body: [] }).persist();

    const res = await get(`/api/asset-view/${ADDR}?since=0`);
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data.borosMargin).toHaveLength(1);
    const b = data.borosMargin[0];
    expect(b).toMatchObject({ tokenId: 4, collateral: 'BNB', isCross: true });
    expect(b.healthFactor).toBeCloseTo(10 / 2, 9); // equity 10 / maintenance 2
    expect(b.availableToken).toBeCloseTo(6, 6); // venue-reported, token units
    expect(b.availableUsd).toBeNull();
    expect(b.equityUsd).toBeNull();
    expect(b.maintMarginUsd).toBeNull();
  });

  it('joins the backend rebate per settlement onto its market history, priced with the same px', async () => {
    const bodies = borosBodies();
    // One rebated settlement, matching market 155 @ NOW-2*DAY (fee raw(2), so a
    // 50% rebate is raw(1) = 1 token = $1 at USDT px 1). marketId:timestamp is
    // the join key, no eventIndex on the public settlement feed.
    bodies['/apis/v1/crossex-rebate/settlements'] = {
      results: [
        { marketId: 155, tokenId: 3, timestamp: NOW - 2 * DAY, eventIndex: 0, settlementFeeX18: raw(2), rebateX18: raw(1) },
      ],
      resumeToken: null,
    };
    app = makeTestApp({ borosFetch: borosStub(bodies) });
    mockGateGet('/positions', { body: gatePositions });
    mockGateGet('/history_positions', { body: closedPositions });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { body: [] }).persist();
    // The rebate is offered only for the account this install is logged in AS.
    process.env.BOROS_ROOT_ADDRESS = ADDR;
    process.env.BOROS_AGENT_PRIVATE_KEY = AGENT_KEY;

    const res = await get(`/api/asset-view/${ADDR}?since=0`);
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    const eth = data.assets.find((a: { base: string }) => a.base === 'ETH');
    const h155 = eth.borosHistory.find((h: { marketId: number }) => h.marketId === 155);
    expect(h155.rebateUsd).toBeCloseTo(1, 6);
    // A settlement with no matching rebate row stays at 0.
    const h158 = eth.borosHistory.find((h: { marketId: number }) => h.marketId === 158);
    expect(h158.rebateUsd).toBe(0);
  });

  it('credits a shared (marketId, timeSec) rebate once when two settlements collide', async () => {
    const bodies = borosBodies();
    // A SECOND settlement event at the same (marketId, timeSec) as the first.
    // readRebateByEvent sums the backend rows for that key into one entry, so
    // crediting it per settlement event would double it — it must land once.
    (bodies['/apis/v1/accounts/settlement-events'] as { results: unknown[] }).results.push({
      marketAcc: CROSS_USDT,
      marketId: 155,
      timestamp: NOW - 2 * DAY,
      positionSize: raw(1_000_000),
      settlement: raw(100),
      fee: raw(2),
      settlementRate: 0.07,
    });
    bodies['/apis/v1/crossex-rebate/settlements'] = {
      results: [
        { marketId: 155, tokenId: 3, timestamp: NOW - 2 * DAY, eventIndex: 0, settlementFeeX18: raw(2), rebateX18: raw(1) },
      ],
      resumeToken: null,
    };
    app = makeTestApp({ borosFetch: borosStub(bodies) });
    mockGateGet('/positions', { body: gatePositions });
    mockGateGet('/history_positions', { body: closedPositions });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { body: [] }).persist();
    process.env.BOROS_ROOT_ADDRESS = ADDR;
    process.env.BOROS_AGENT_PRIVATE_KEY = AGENT_KEY;

    const res = await get(`/api/asset-view/${ADDR}?since=0`);
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    const eth = data.assets.find((a: { base: string }) => a.base === 'ETH');
    const h155 = eth.borosHistory.find((h: { marketId: number }) => h.marketId === 155);
    // $1 once, not $2 — despite two settlement events sharing the key.
    expect(h155.rebateUsd).toBeCloseTo(1, 6);
  });

  it('offers no rebate for an address this install is not logged in as', async () => {
    const bodies = borosBodies();
    bodies['/apis/v1/crossex-rebate/settlements'] = {
      results: [{ marketId: 155, tokenId: 3, timestamp: NOW - 2 * DAY, eventIndex: 0, settlementFeeX18: raw(2), rebateX18: raw(1) }],
      resumeToken: null,
    };
    app = makeTestApp({ borosFetch: borosStub(bodies) });
    mockGateGet('/positions', { body: gatePositions });
    mockGateGet('/history_positions', { body: closedPositions });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { body: [] }).persist();
    // Logged in as a DIFFERENT root than the one being viewed.
    process.env.BOROS_ROOT_ADDRESS = '0x0000000000000000000000000000000000000001';
    process.env.BOROS_AGENT_PRIVATE_KEY = AGENT_KEY;

    const res = await get(`/api/asset-view/${ADDR}?since=0`);
    const { data } = res.json();
    const eth = data.assets.find((a: { base: string }) => a.base === 'ETH');
    const h155 = eth.borosHistory.find((h: { marketId: number }) => h.marketId === 155);
    expect(h155.rebateUsd).toBe(0);
  });

  it('windows history to ?since= (open positions stay whole by design)', async () => {
    app = makeTestApp({ borosFetch: borosStub(borosBodies()) });
    mockGateGet('/positions', { body: gatePositions });
    mockGateGet('/history_positions', { body: closedPositions });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { body: [] }).persist();

    // Between the NOW−5d and NOW−4d closed rows, and after every fill.
    const since = NOW - 4 * DAY - DAY / 2;
    const res = await get(`/api/asset-view/${ADDR}?since=${since}`);
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    const eth = data.assets.find((a: { base: string }) => a.base === 'ETH');

    // Settlements: only the NOW−2d rows survive; fills (NOW−12d) drop out.
    const h155 = eth.borosHistory.find((h: { marketId: number }) => h.marketId === 155);
    expect(h155.settleUsd).toBeCloseTo(100, 6);
    expect(h155.tradePnlUsd).toBe(0);

    // Closed perps: only the NOW−4d row survives.
    expect(eth.perpClosed).toHaveLength(1);
    expect(eth.perpClosed[0].count).toBe(1);
    expect(eth.perpClosed[0].closedPnlUsd).toBe(-20);

    // BTC vanishes entirely: its only activity predates the window.
    expect(data.assets.find((a: { base: string }) => a.base === 'BTC')).toBeUndefined();

    // Open legs still whole; the ETH clock floors at the window start.
    expect(eth.perpOpen).toHaveLength(2);
    expect(data.sinceSec).toBe(since);
  });

  it('degrades to a Boros-only 200 when Gate is not configured, with no warning', async () => {
    app = makeTestApp({
      borosFetch: borosStub(borosBodies()),
      getClients: () => {
        throw new CoreError('no credentials', 'not-configured');
      },
    });
    const res = await get(`/api/asset-view/${ADDR}`);
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    const eth = data.assets.find((a: { base: string }) => a.base === 'ETH');
    expect(eth.perpOpen).toHaveLength(0);
    expect(eth.perpClosed).toHaveLength(0);
    expect(eth.borosOpen).toHaveLength(2);
    expect(data.warnings).toHaveLength(0);
  });

  it('keeps open positions and warns when closed-position history fails', async () => {
    app = makeTestApp({ borosFetch: borosStub(borosBodies()) });
    mockGateGet('/positions', { body: gatePositions });
    mockGateGet('/history_positions', { status: 500, body: { label: 'INTERNAL' } });

    const res = await get(`/api/asset-view/${ADDR}`);
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    const eth = data.assets.find((a: { base: string }) => a.base === 'ETH');
    expect(eth.perpOpen).toHaveLength(2);
    expect(eth.perpClosed).toHaveLength(0);
    expect(data.warnings.join(' ')).toMatch(/closed-position history/i);
  });

  it('resolves a MATURED (delisted) market by id so its history keeps its asset', async () => {
    const bodies = borosBodies();
    (bodies['/apis/v1/accounts/settlement-events'] as { results: unknown[] }).results.push({
      marketAcc: CROSS_USDT,
      marketId: 42,
      timestamp: NOW - DAY,
      positionSize: raw(500),
      settlement: raw(75),
      fee: raw(1),
      settlementRate: 0.07,
    });
    // The by-ids endpoint serves what the listing no longer carries, and
    // still wraps the market in results[].
    bodies['/apis/v1/markets/by-ids'] = {
      results: [
        {
          marketId: 42,
          tokenId: 3,
          imData: { name: 'Binance BTC 31 Jul 2026', maturity: NOW - 30 * DAY },
          extConfig: { settleFeeRate: '1000000000000000', paymentPeriod: 28800 },
          platform: { platformId: 'Binance' },
          metadata: { underlyingSymbol: 'BTC' },
          data: {},
          config: { status: 2 },
        },
      ],
    };
    app = makeTestApp({ borosFetch: borosStub(bodies) });
    mockGateGet('/positions', { body: [] });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { body: [] }).persist();

    const res = await get(`/api/asset-view/${ADDR}`);
    const { data } = res.json();
    const btc = data.assets.find((a: { base: string }) => a.base === 'BTC');
    expect(btc.borosHistory).toHaveLength(1);
    expect(btc.borosHistory[0]).toMatchObject({ marketId: 42, venue: 'BINANCE' });
    expect(btc.borosHistory[0].settleUsd).toBeCloseTo(75, 6);
    expect(data.warnings).toHaveLength(0);
  });

  it('looks up every matured market in one by-ids read', async () => {
    const bodies = borosBodies();
    const settled = (bodies['/apis/v1/accounts/settlement-events'] as { results: unknown[] }).results;
    const matured = (marketId: number, name: string) => ({
      marketId,
      tokenId: 3,
      imData: { name, maturity: NOW - 30 * DAY },
      extConfig: { settleFeeRate: '1000000000000000', paymentPeriod: 28800 },
      platform: { platformId: 'Binance' },
      metadata: { underlyingSymbol: 'BTC' },
      data: {},
      config: { status: 2 },
    });
    for (const marketId of [42, 43]) {
      settled.push({
        marketAcc: CROSS_USDT,
        marketId,
        timestamp: NOW - DAY,
        positionSize: raw(500),
        settlement: raw(75),
        fee: raw(1),
        settlementRate: 0.07,
      });
    }
    bodies['/apis/v1/markets/by-ids'] = { results: [matured(42, 'Binance BTC 31 Jul 2026'), matured(43, 'Binance BTC 28 Aug 2026')] };
    const calls: string[] = [];
    app = makeTestApp({ borosFetch: borosStub(bodies, calls) });
    mockGateGet('/positions', { body: [] });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { body: [] }).persist();

    const { data } = (await get(`/api/asset-view/${ADDR}`)).json();
    const btc = data.assets.find((a: { base: string }) => a.base === 'BTC');
    expect(btc.borosHistory.map((r: { marketId: number }) => r.marketId).sort()).toEqual([42, 43]);
    const byIds = calls.filter((c) => c.startsWith('/apis/v1/markets/by-ids'));
    expect(byIds).toHaveLength(1);
    expect(new URLSearchParams(byIds[0].split('?')[1]).get('marketIds')?.split(',').sort()).toEqual(['42', '43']);
    expect(data.warnings).toHaveLength(0);
  });

  it('excludes history rows on unlisted markets and says so', async () => {
    const bodies = borosBodies();
    (bodies['/apis/v1/accounts/settlement-events'] as { results: unknown[] }).results.push({
      marketAcc: CROSS_USDT,
      marketId: 999,
      timestamp: NOW - DAY,
      positionSize: raw(500),
      settlement: raw(50),
      fee: raw(1),
      settlementRate: 0.07,
    });
    app = makeTestApp({ borosFetch: borosStub(bodies) });
    mockGateGet('/positions', { body: [] });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { body: [] }).persist();

    const res = await get(`/api/asset-view/${ADDR}`);
    const { data } = res.json();
    const allSettle = data.assets.flatMap((a: { borosHistory: Array<{ settleUsd: number }> }) =>
      a.borosHistory.map((h) => h.settleUsd),
    );
    expect(allSettle.reduce((s: number, v: number) => s + v, 0)).toBeCloseTo(160, 6);
    expect(data.warnings.join(' ')).toMatch(/no longer listed/);
  });

  it('keeps the original interest read time through a 429 until the next successful read', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = NOW * 1000;
      vi.setSystemTime(start);
      app = makeTestApp({ borosFetch: borosStub(borosBodies()) });
      mockGateGet('/positions', { body: gatePositions }).persist();
      mockGateGet('/history_positions', { body: [] }).persist();
      mockGateGet('/account_book', { body: [] }).persist();
      mockGateGet('/history_trades', { body: [] }).persist();
      mockGateGet('/history_margin_interests', { body: [] });
      mockGateGet('/history_margin_interests', { status: 429, body: { label: 'TOO_MANY_REQUESTS' } });
      mockGateGet('/history_margin_interests', {
        body: [{ interest: '100', liability_coin: 'USDT', create_time: String(start + 1000) }],
      });
      const url = `/api/asset-view/${ADDR}?since=${NOW - DAY}`;
      expect((await get(url)).json().data.interest.paidUsd).toBe(0);
      vi.setSystemTime(start + 6000);
      const cached = (await get(url)).json().data;
      expect(cached.interest).toMatchObject({ available: true, paidUsd: 0 });
      expect(cached.reads).toMatchObject({ interest: start, convertLoss: start + 6000, fundingWindow: start, feesWindow: start });
      vi.setSystemTime(start + 9000);
      const updated = (await get(url)).json().data;
      expect(updated.interest.paidUsd).toBe(100);
      expect(updated.reads.interest).toBe(start + 9000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sums the Convert loss of stable Convert fills inside the window, from $50 to $6M', async () => {
    app = makeTestApp({ borosFetch: borosStub(borosBodies()) });
    mockGateGet('/positions', { body: gatePositions });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/account_book', { body: [] }).persist();
    const fill = (symbol: string, side: string, qty: number, price: number, ageDays: number) => ({
      symbol,
      side,
      qty: String(qty),
      price: String(price),
      fee: '0',
      create_time: String((NOW - ageDays * DAY) * 1000),
    });
    mockGateGet('/history_trades', {
      body: [
        fill('HYPERLIQUID_CONVERT_USDC_USDT', 'SELL', 12_100, 0.99836, 1),
        fill('LIGHTER_CONVERT_USDT_USDC', 'SELL', 50, 0.998, 1),
        fill('HYPERLIQUID_CONVERT_USDC_USDT', 'SELL', 6_000_000, 0.9977, 1),
        fill('LIGHTER_CONVERT_USDT_USDC', 'SELL', 1_000, 1.0005, 1),
        fill('GATE_FUTURE_ETH_USDT', 'BUY', 10, 3_000, 1),
        fill('LIGHTER_CONVERT_USDC_USDT', '', 10, 0.998, 1),
        fill('HYPERLIQUID_CONVERT_USDC_USDT', 'SELL', 50_000, 0.99, 5),
      ],
    }).persist();

    const res = await get(`/api/asset-view/${ADDR}?since=${NOW - 3 * DAY}`);
    expect(res.statusCode).toBe(200);
    const { convertLoss, warnings } = res.json().data;
    expect(convertLoss.available).toBe(true);
    expect(convertLoss.count).toBe(4);
    expect(convertLoss.lossUsd).toBeCloseTo(19.844 + 0.1 + 13_800 - 0.5, 6);
    expect(convertLoss.coversFromSec).toBe(0);
    expect(warnings.join(' ')).toMatch(/Convert fills on LIGHTER_CONVERT_USDC_USDT could not be read/);
  });

  it('warns when the fill history hits its page cap before the start date', async () => {
    app = makeTestApp({ borosFetch: borosStub(borosBodies()) });
    mockGateGet('/positions', { body: gatePositions });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/account_book', { body: [] }).persist();
    const page = Array.from({ length: INTEREST_PAGE_SIZE }, () => ({
      symbol: 'GATE_FUTURE_ETH_USDT',
      side: 'BUY',
      qty: '1',
      price: '3000',
      fee: '0',
      create_time: String((NOW - DAY) * 1000),
    }));
    mockGateGet('/history_trades', { body: page }).persist();

    const res = await get(`/api/asset-view/${ADDR}?since=${NOW - 3 * DAY}`);
    const { convertLoss, warnings } = res.json().data;
    expect(convertLoss.coversFromSec).toBe(NOW - DAY);
    expect(warnings.join(' ')).toMatch(/Convert loss may be missing early Converts/);
  });

  it('starts the Gate history reads without waiting for the Boros ones', async () => {
    let gateAsked = (): void => undefined;
    const asked = new Promise<void>((resolve) => { gateAsked = resolve; });
    const boros = borosStub(borosBodies());
    app = makeTestApp({
      borosFetch: async (url, init) => {
        if (url.includes('/v1/markets')) await asked;
        return boros(url, init);
      },
    });
    mockGateGet('/positions', { body: gatePositions });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    gate().persist().get(/account_book/).reply(200, []);
    gate().persist().get(/history_trades/).reply(200, () => { gateAsked(); return []; });

    const res = await get(`/api/asset-view/${ADDR}?since=${NOW - DAY}`);
    expect(res.json().data.reads.feesWindow).not.toBeNull();
  });

  it('answers with an error, and keeps running, when Boros fails while Gate is still being read', async () => {
    app = makeTestApp({ borosFetch: async () => { throw new Error('down'); } });
    gate().get(/\/positions/).delay(50).reply(200, gatePositions);
    mockGateGet('/history_positions', { status: 500, body: { label: 'INTERNAL' } });
    expect((await get(`/api/asset-view/${ADDR}?since=0`)).statusCode).toBeGreaterThanOrEqual(500);
  });

  it('reports the Convert loss unavailable, with a warning, when the fill history fails', async () => {
    app = makeTestApp({ borosFetch: borosStub(borosBodies()) });
    mockGateGet('/positions', { body: gatePositions });
    mockGateGet('/history_positions', { body: [] });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { status: 500, body: { label: 'INTERNAL' } });

    const res = await get(`/api/asset-view/${ADDR}?since=0`);
    expect(res.statusCode).toBe(200);
    const { convertLoss, warnings } = res.json().data;
    expect(convertLoss).toEqual({ lossUsd: 0, count: 0, coversFromSec: 0, available: false });
    expect(warnings.join(' ')).toMatch(/Convert loss unavailable — the total PnL omits it/);
  });
});

class TtlSpy extends TtlCache {
  readonly ttls = new Map<string, number>();

  override async get<T>(
    key: string,
    ttlMs: number,
    fetch: () => Promise<T>,
    opts?: { fresh?: boolean },
  ): Promise<{ value: T; stale: boolean; readAt: number }> {
    this.ttls.set(key, ttlMs);
    return super.get(key, ttlMs, fetch, opts);
  }
}

describe('what the asset view costs Boros in computing units', () => {
  it('caches the settlement head and the live fill history for 60 s', async () => {
    const cache = new TtlSpy();
    app = makeTestApp({ borosFetch: borosStub(borosBodies()), cache });
    mockGateGet('/positions', { body: gatePositions });
    mockGateGet('/history_positions', { body: closedPositions });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { body: [] }).persist();

    expect((await get(`/api/asset-view/${ADDR}?since=0`)).statusCode).toBe(200);

    const ttlOf = (match: (key: string) => boolean): number[] =>
      [...cache.ttls].filter(([key]) => match(key)).map(([, ttl]) => ttl);
    expect(ttlOf((k) => k.startsWith('boros:settlements:'))).toEqual([BOROS_LIVE_TTL_MS]);
    expect(ttlOf((k) => k.startsWith('boros:txns:') && k.endsWith(':live')).length).toBeGreaterThan(0);
    for (const ttl of ttlOf((k) => k.startsWith('boros:txns:') && k.endsWith(':live'))) expect(ttl).toBe(60_000);
    expect(BOROS_LIVE_TTL_MS).toBe(60_000);
  });
});

describe('open perp held window', () => {
  const pos = (symbol: string, side: 'LONG' | 'SHORT', openedAt: number, id: string) => ({
    symbol,
    position_id: id,
    position_side: side,
    position_qty: side === 'SHORT' ? '-66' : '66',
    position_value: '150000',
    entry_price: '2270',
    mark_price: '2270',
    leverage: '10',
    upnl: '0',
    funding_fee: '0',
    fee: '0',
    initial_margin: '15000',
    create_time: String(openedAt * 1000),
  });
  const closed = (symbol: string, side: 'LONG' | 'SHORT', openedAt: number, closedAt: number | null, pnl: number, id: string) => ({
    symbol,
    position_id: id,
    position_side: side,
    closed_type: 'COMPLETE_CLOSED',
    closed_pnl: String(pnl),
    funding_fee: '0',
    fee: '0',
    liq_fee: '0',
    create_time: String(openedAt * 1000),
    ...(closedAt === null ? {} : { update_time: String(closedAt * 1000) }),
  });
  const GATE = 'GATE_FUTURE_ETH_USDT';
  const HL = 'HYPERLIQUID_FUTURE_ETH_USDC';
  const leg = (contract: string, side: 'BUY' | 'SELL', reduceOnly: boolean) => ({ contract, side, lot: '0.001', minSize: '0.001', minNotional: '1', tick: '0.01', reduceOnly });
  type Fill = ['A' | 'B', number, number | null, string?];
  interface Deal {
    id: string;
    a: ReturnType<typeof leg>;
    b: ReturnType<typeof leg> | null;
    fills: Fill[];
  }
  const realizeDeal = (contract: string, closeSec: number, side: 'BUY' | 'SELL' = 'BUY', restSec = 2): Deal => ({
    id: `job${closeSec}-s1-1`,
    a: leg(contract, side, true),
    b: leg(contract, side === 'BUY' ? 'SELL' : 'BUY', false),
    fills: [['A', closeSec - restSec, closeSec], ['B', closeSec + 1, closeSec + 2]],
  });
  const pairOf = (deal: Deal): PairRow => ({
    id: deal.id,
    mode: 'DONE',
    a: deal.a,
    b: deal.b,
    targetQty: '66',
    limitPrice: null,
    pricePolicy: 'touch',
    deadlineAt: null,
    makerNotBefore: 0,
    hedgeNotBefore: 0,
    pocRejects: 0,
    hedgeRejectStreak: 0,
    maxClip: null,
    clipBandBp: null,
    repegBehindBp: null,
    repegAutoBp: null,
    repegNotBefore: 0,
    haltKind: null,
    haltReason: null,
    reportJson: null,
    createdAt: Math.min(...deal.fills.map(([, from]) => from)) * 1000,
  });
  const view = async (positions: unknown[], history: unknown[], since = 0, deals: Deal[] = []) => {
    const store = new Store(':memory:');
    for (const deal of deals) {
      store.createPair(pairOf(deal));
      for (const [name, from, to, filled = '66'] of deal.fills) {
        const spec = name === 'A' ? deal.a : deal.b;
        const order = store.insertPendingOrder({ pairId: deal.id, leg: name, kind: 'taker', side: spec?.side ?? 'BUY', qty: '66', price: null, tif: 'ioc', now: from * 1000 });
        store.updateOrder(deal.id, name, order.seq, { state: filled === '0' ? 'OPEN' : 'CLOSED', cumQty: filled, resolvedAt: to === null ? null : to * 1000 });
      }
    }
    app = makeTestApp({ borosFetch: borosStub(borosBodies()), engine: { store, venue: {} as VenuePort, clock: { now: () => Date.now() } } });
    mockGateGet('/positions', { body: positions });
    mockGateGet('/history_positions', { body: history });
    mockGateGet('/history_margin_interests', { body: [] });
    mockGateGet('/history_trades', { body: [] }).persist();
    const { data } = (await get(`/api/asset-view/${ADDR}?since=${since}`)).json();
    const eth = data.assets.find((a: { base: string }) => a.base === 'ETH');
    return { eth, held: (symbol: string) => eth.perpOpen.find((p: { symbol: string }) => p.symbol === symbol).held };
  };

  it('leaves out an older close on the symbol that ended before this leg opened', async () => {
    const { held } = await view(
      [pos(GATE, 'LONG', NOW - 30 * DAY, 'g1'), pos(HL, 'SHORT', NOW - 15 * DAY, 'h2')],
      [closed(HL, 'SHORT', NOW - 40 * DAY, NOW - 20 * DAY, 40_000, 'h1')],
    );
    expect(held(HL)).toEqual({ sinceSec: NOW - 15 * DAY, bookedUsd: 0, feesUsd: 0 });
    expect(held(GATE)).toEqual({ sinceSec: NOW - 30 * DAY, bookedUsd: 0, feesUsd: 0 });
  });

  it.each([29_447.48, 0.49])('follows Realize close-and-reopen steps back, at %s', async (realized) => {
    const reopen = NOW - 10 * DAY;
    const { held } = await view(
      [pos(GATE, 'LONG', NOW - 60 * DAY, 'g1'), pos(HL, 'SHORT', reopen, 'h3')],
      [
        { ...closed(HL, 'SHORT', reopen, NOW - 2 * DAY, 100, 'h3'), closed_type: 'PARTIAL_CLOSED', fee: '-7' },
        closed(HL, 'LONG', NOW - 8 * DAY, NOW - 5 * DAY, 777, 'x1'),
        { ...closed(HL, 'SHORT', NOW - 40 * DAY, reopen - 300, realized, 'h2'), fee: '-20' },
        { ...closed(HL, 'SHORT', NOW - 60 * DAY, NOW - 40 * DAY - 120, 1_000, 'h1'), fee: '-20' },
        { ...closed(HL, 'SHORT', NOW - 80 * DAY, NOW - 70 * DAY, 5_000, 'h0'), fee: '-20' },
      ],
      0,
      [realizeDeal(HL, reopen - 300), realizeDeal(HL, NOW - 40 * DAY - 120)],
    );
    expect(held(HL).sinceSec).toBe(NOW - 60 * DAY);
    expect(held(HL).bookedUsd).toBeCloseTo(100 + realized + 1_000, 6);
    // The two closed positions it continues; its own part close is in the open row.
    expect(held(HL).feesUsd).toBe(40);
  });

  it('a perp-only pair whose two legs were both realized counts both closes', async () => {
    const { held } = await view(
      [pos(GATE, 'LONG', NOW - 3 * DAY, 'g2'), pos(HL, 'SHORT', NOW - 3 * DAY + 60, 'h2')],
      [
        closed(GATE, 'LONG', NOW - 20 * DAY, NOW - 3 * DAY - 30, -52_240.98, 'g1'),
        closed(HL, 'SHORT', NOW - 20 * DAY, NOW - 3 * DAY, 29_447.48, 'h1'),
      ],
      0,
      [realizeDeal(GATE, NOW - 3 * DAY - 30, 'SELL'), realizeDeal(HL, NOW - 3 * DAY)],
    );
    expect(held(GATE)).toEqual({ sinceSec: NOW - 20 * DAY, bookedUsd: -52_240.98, feesUsd: 0 });
    expect(held(HL)).toEqual({ sinceSec: NOW - 20 * DAY, bookedUsd: 29_447.48, feesUsd: 0 });
  });

  it.each([12.4, 5_871_204.37])('a pair closed and opened again within 10 min starts fresh, at %s', async (earlier) => {
    const { held } = await view(
      [pos(GATE, 'LONG', NOW - 120, 'g2'), pos(HL, 'SHORT', NOW - 115, 'h2')],
      [
        closed(GATE, 'LONG', NOW - 20 * DAY, NOW - 300, -earlier, 'g1'),
        closed(HL, 'SHORT', NOW - 20 * DAY, NOW - 298, earlier, 'h1'),
      ],
    );
    expect(held(GATE)).toEqual({ sinceSec: NOW - 120, bookedUsd: 0, feesUsd: 0 });
    expect(held(HL)).toEqual({ sinceSec: NOW - 115, bookedUsd: 0, feesUsd: 0 });
  });

  const C = NOW - 3 * DAY;
  const hlChain = (deals: Deal[]) =>
    view([pos(GATE, 'LONG', NOW - 60 * DAY, 'g1'), pos(HL, 'SHORT', C + 30, 'h2')], [{ ...closed(HL, 'SHORT', NOW - 20 * DAY, C, 29_447.48, 'h1'), fee: '-450' }], 0, deals);
  const joined = { sinceSec: NOW - 20 * DAY, bookedUsd: 29_447.48, feesUsd: 450 };
  const fresh = { sinceSec: C + 30, bookedUsd: 0, feesUsd: 0 };

  it('a plain close 8 min after a Realize does not join the windows', async () => {
    const { held } = await hlChain([realizeDeal(HL, C - 480), { id: 'plain-close', a: leg(HL, 'BUY', true), b: leg(GATE, 'SELL', true), fills: [['A', C - 1, C], ['B', C, C + 1]] }]);
    expect(held(HL)).toEqual(fresh);
  });

  it('a Realize close that rested 15 min as a Limit order joins at its fill', async () => {
    const { held } = await hlChain([realizeDeal(HL, C, 'BUY', 900)]);
    expect(held(HL)).toEqual(joined);
  });

  it('a gap-first Realize: a close-only slice, then a reopen in its own deal, joins', async () => {
    const { held } = await hlChain([
      { id: 'jgap-s1-1', a: leg(HL, 'BUY', true), b: null, fills: [['A', C - 5, C]] },
      { id: 'jgap-g1', a: leg(HL, 'SELL', false), b: null, fills: [['A', C + 20, C + 25]] },
    ]);
    expect(held(HL)).toEqual(joined);
  });

  it('a TWAP close, then a new pair from the ticket, starts fresh', async () => {
    const { held } = await hlChain([
      { id: 'jtwap-s2-1', a: leg(HL, 'BUY', true), b: leg(GATE, 'SELL', true), fills: [['A', C - 5, C], ['B', C, C + 1]] },
      { id: 'new-pair', a: leg(GATE, 'BUY', false), b: leg(HL, 'SELL', false), fills: [['A', C + 25, C + 26], ['B', C + 26, C + 30]] },
    ]);
    expect(held(HL)).toEqual(fresh);
  });

  it('a TWAP close unwound once, whose last slice flattens the perp before a new pair, starts fresh', async () => {
    const { held } = await hlChain([
      { id: 'jtw-s2-1', a: leg(HL, 'BUY', true), b: leg(GATE, 'SELL', true), fills: [['A', C - 905, C - 900]] },
      { id: 'jtw-f2', a: leg(HL, 'SELL', false), b: null, fills: [['A', C - 880, C - 878]] },
      { id: 'jtw-s4-1', a: leg(HL, 'BUY', true), b: leg(GATE, 'SELL', true), fills: [['A', C - 5, C], ['B', C, C + 1]] },
      { id: 'new-pair', a: leg(GATE, 'BUY', false), b: leg(HL, 'SELL', false), fills: [['A', C + 25, C + 26], ['B', C + 26, C + 30]] },
    ]);
    expect(held(HL)).toEqual(fresh);
  });

  it('a Realize close order that has not filled joins nothing', async () => {
    const { held } = await hlChain([{ ...realizeDeal(HL, C), fills: [['A', C - 30, null, '0'], ['B', C + 1, C + 2]] }]);
    expect(held(HL)).toEqual(fresh);
  });

  it('skips a close with no close time, in the window and in the held sum', async () => {
    const { eth, held } = await view(
      [pos(GATE, 'LONG', NOW - 30 * DAY, 'g1'), pos(HL, 'SHORT', NOW - 30 * DAY, 'h1')],
      [closed(GATE, 'LONG', NOW - 90 * DAY, null, 999, 'g0'), closed(GATE, 'LONG', NOW - 29 * DAY, NOW - 20 * DAY, 10, 'g9')],
      NOW - 25 * DAY,
    );
    expect(eth.perpClosed.find((c: { symbol: string }) => c.symbol === GATE)).toMatchObject({ closedPnlUsd: 10, count: 1 });
    expect(held(GATE)).toEqual({ sinceSec: NOW - 30 * DAY, bookedUsd: 10, feesUsd: 0 });
  });
});
