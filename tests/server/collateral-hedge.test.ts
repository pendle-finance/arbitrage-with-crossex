import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../../src/engine/db';
import { tickPair, type LoopDeps } from '../../src/engine/loop';
import type { PairRow, Side } from '../../src/engine/types';
import { AssetPrefsFile } from '../../src/server/assetPrefs';
import {
  HEDGE_BUSY_TEXT,
  HEDGE_CLOSE_ID,
  HEDGE_ID,
  HEDGE_NO_ANSWER_TEXT,
  hedgeBook,
  onHedgeDealEnd,
  settleEndedHedgeDeals,
} from '../../src/server/collateralHedge';
import { JobFile, newJob, type Job } from '../../src/server/rebalanceJob';
import { HEDGE_DEAL_PREFIXES } from '../../web/src/panels/assets/collateralHedge';
import { A_CONTRACT, B_CONTRACT, FakeVenue, legSpec, VirtualClock } from '../unit/engine-sim';
import { gate, HOST, makeTestApp, mockGateGet } from './helpers/gate-nock';
import { mockVenueBooks } from './helpers/venue-books';

const BTC = 'HYPERLIQUID_FUTURE_BTC_USDC';

let app: FastifyInstance | undefined;
let dataDir = '';

beforeEach(() => {
  delete process.env.BOROS_ROOT_ADDRESS;
  delete process.env.BOROS_AGENT_PRIVATE_KEY;
  process.env.GATE_API_KEY = 'testkey12345678';
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hedge-'));
  mockVenueBooks();
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  nock.cleanAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const prefsFile = () => path.join(dataDir, 'asset-prefs.json');
const marksNow = () => new AssetPrefsFile(dataDir).get(hedgeBook()).exclusions;

function seedMarks(marks: Record<string, { qty: number; at?: number }>): void {
  const exclusions = Object.fromEntries(Object.entries(marks).map(([symbol, mark]) => [`perp:${symbol}`, mark]));
  fs.writeFileSync(prefsFile(), JSON.stringify({ [hedgeBook()]: { sinceByAsset: {}, exclusions, legSince: {} } }));
}

function pairRow(id: string, contract: string, side: Side, over?: Partial<PairRow>): PairRow {
  return {
    id,
    mode: 'CONVERTING',
    a: legSpec(contract, side, { reduceOnly: side === 'BUY' }),
    b: null,
    targetQty: '0.03',
    limitPrice: null,
    pricePolicy: 'fixed',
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
    createdAt: Date.now(),
    ...over,
  };
}

function endedDeal(store: Store, id: string, fill: { qty: string; price: string } | null, over?: Partial<PairRow>): void {
  const side: Side = id.startsWith('hx-') ? 'BUY' : 'SELL';
  store.createPair(pairRow(id, BTC, side, over));
  if (fill) {
    const order = store.insertPendingOrder({ pairId: id, leg: 'A', kind: 'taker', side, qty: '0.03', price: null, tif: 'ioc', now: 1 });
    store.updateOrder(id, 'A', order.seq, { state: 'CLOSED', cumQty: fill.qty, avgFillPrice: fill.price, resolvedAt: 2 });
  }
  store.updatePair(id, { mode: over?.mode ?? 'DONE' });
}

it('the page and the server use the same hedge id prefixes', () => {
  expect(HEDGE_DEAL_PREFIXES).toEqual([HEDGE_ID, HEDGE_CLOSE_ID]);
});

describe('a finished hedge deal moves the mark', () => {
  it('saves what filled at the fill price', () => {
    const store = new Store(':memory:');
    endedDeal(store, 'hc-1', { qty: '0.02', price: '89999.5' });
    onHedgeDealEnd(store, dataDir, 'hc-1');
    expect(marksNow()).toEqual({ [`perp:${BTC}`]: { qty: 0.02, at: 89999.5 } });
  });

  it('a second hedge averages the price', () => {
    seedMarks({ [BTC]: { qty: 0.5, at: 110000 } });
    const store = new Store(':memory:');
    endedDeal(store, 'hc-2', { qty: '0.3', price: '90000' });
    onHedgeDealEnd(store, dataDir, 'hc-2');
    expect(marksNow()[`perp:${BTC}`]).toEqual({ qty: 0.8, at: 102500 });
  });

  it('a part close lowers the mark', () => {
    seedMarks({ [BTC]: { qty: 0.62, at: 89999.5 } });
    const store = new Store(':memory:');
    endedDeal(store, 'hx-1', { qty: '0.2', price: '91000' });
    onHedgeDealEnd(store, dataDir, 'hx-1');
    expect(marksNow()[`perp:${BTC}`]).toEqual({ qty: 0.42, at: 89999.5 });
  });

  it('a full close removes the mark', () => {
    seedMarks({ [BTC]: { qty: 0.62, at: 89999.5 } });
    const store = new Store(':memory:');
    endedDeal(store, 'hx-2', { qty: '0.62', price: '91000' });
    onHedgeDealEnd(store, dataDir, 'hx-2');
    expect(marksNow()).toEqual({});
  });

  it('other deals leave the marks alone', () => {
    const store = new Store(':memory:');
    endedDeal(store, 'hc-3', null);
    endedDeal(store, 'deal-000001', { qty: '0.03', price: '90000' });
    endedDeal(store, 'hc-4', { qty: '0.03', price: '90000' }, { mode: 'HALTED' });
    for (const id of ['hc-3', 'deal-000001', 'hc-4']) onHedgeDealEnd(store, dataDir, id);
    expect(fs.existsSync(prefsFile())).toBe(false);
  });

  it('a deal seen twice moves the mark once', () => {
    const store = new Store(':memory:');
    endedDeal(store, 'hc-5', { qty: '0.03', price: '90000' });
    onHedgeDealEnd(store, dataDir, 'hc-5');
    onHedgeDealEnd(store, dataDir, 'hc-5');
    settleEndedHedgeDeals(store, dataDir);
    expect(marksNow()[`perp:${BTC}`]).toEqual({ qty: 0.03, at: 90000 });
  });

  it('a deal that ended while the server was down moves the mark at boot, in order', () => {
    seedMarks({ [BTC]: { qty: 0.1, at: 90000 } });
    const store = new Store(':memory:');
    endedDeal(store, 'hc-6', { qty: '0.03', price: '90000' });
    endedDeal(store, 'hx-6', { qty: '0.05', price: '90000' });
    settleEndedHedgeDeals(store, dataDir);
    settleEndedHedgeDeals(store, dataDir);
    expect(marksNow()[`perp:${BTC}`]).toEqual({ qty: 0.08, at: 90000 });
  });

  it('a failed save does not stop the engine', async () => {
    const store = new Store(':memory:');
    const venue = new FakeVenue();
    venue.refPrices.set(BTC, '90000');
    const clock = new VirtualClock();
    const blocked = path.join(dataDir, 'not-a-dir');
    fs.writeFileSync(blocked, '');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    store.createPair(pairRow('hc-7', BTC, 'SELL'));
    const deps: LoopDeps = { store, venue, clock, onFinish: (id) => onHedgeDealEnd(store, blocked, id) };
    for (let i = 0; i < 10 && store.getPair('hc-7')!.mode !== 'DONE'; i++) {
      await tickPair(deps, 'hc-7');
      clock.advance(1000);
    }
    expect(store.getPair('hc-7')!.mode).toBe('DONE');
    expect(logged.mock.calls.some(([text]) => String(text).includes('hc-7'))).toBe(true);
  });
});

describe('the server guards a hedge before it starts', () => {
  function boot(job?: Job): Store {
    const store = new Store(':memory:');
    const jobs = new JobFile(dataDir);
    if (job) jobs.write(job);
    app = makeTestApp({ dataDir, engine: { store, venue: new FakeVenue(), clock: new VirtualClock() }, rebalance: { jobs } });
    return store;
  }

  function gateReads(positions: unknown[] = []): void {
    mockGateGet('/positions', { body: positions, times: 20 });
    mockGateGet('/rule/symbols', {
      body: [A_CONTRACT, B_CONTRACT].map((symbol) => ({
        symbol,
        state: 'live',
        business_type: 'FUTURE',
        lot_size: '0.001',
        min_size: '0',
        min_notional: '0',
        tick_size: '0.01',
        max_market_size: '10000',
        max_limit_size: '10000',
      })),
      times: 5,
    });
    mockGateGet('/accounts', { fixture: 'account.json', times: 5 });
    mockGateGet('/rule/risk_limits', {
      body: [A_CONTRACT, B_CONTRACT].map((symbol) => ({ symbol, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '50' }] })),
      times: 5,
    });
    mockGateGet('/open_orders', { body: [], times: 5 });
  }

  const hedge = (id: string, over?: Record<string, unknown>) =>
    app!.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: { id, a: { symbol: A_CONTRACT, side: 'SELL' }, qty: '0.03', execution: 'taker', ...over },
    });

  const hedgeClose = (id: string, qty?: string) =>
    app!.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: { id, a: { symbol: A_CONTRACT, side: 'BUY', reduceOnly: true }, execution: 'taker', ...(qty ? { qty } : {}) },
    });

  it('one deal id opens one hedge', async () => {
    const store = boot();
    gateReads();
    const first = await hedge('hc-000001');
    expect(first.statusCode, first.body).toBe(202);
    const again = await hedge('hc-000001');
    expect(again.statusCode, again.body).toBe(202);
    expect(again.json().data).toEqual({ id: 'hc-000001', duplicate: true });
    expect(store.listPairs().map((pair) => pair.id)).toEqual(['hc-000001']);
  });

  it('one hedge order per coin at a time', async () => {
    const store = boot();
    gateReads();
    store.createPair(pairRow('hc-000002', B_CONTRACT, 'SELL'));
    const res = await hedge('hc-000003');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe(HEDGE_BUSY_TEXT);
    expect(store.getPair('hc-000003')).toBeNull();
  });

  it('never shorts into a long', async () => {
    const store = boot();
    gateReads([{ symbol: A_CONTRACT, position_qty: '0.5', position_side: 'LONG', mark_price: '2500' }]);
    const res = await hedge('hc-000004');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe('ETH is long on Hyperliquid now. Nothing was sent.');
    expect(store.getPair('hc-000004')).toBeNull();
  });

  it('a failed positions read refuses the hedge', async () => {
    boot();
    mockGateGet('/positions', { status: 500, body: { label: 'SERVER_ERROR', message: 'down' } });
    const res = await hedge('hc-000005');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe(HEDGE_NO_ANSWER_TEXT);
  });

  it('a stopped run refuses a hedge', async () => {
    const stopped = {
      ...newJob({ route: 'loop', steps: [], amount: 0, costUsd: 0, target: [], userId: null }, Date.now()),
      kind: 'delever',
      status: 'halted',
      paused: false,
      haltKind: 'error',
      delever: { legs: [{ symbol: A_CONTRACT, side: 'SHORT' }] },
    } as unknown as Job;
    const store = boot(stopped);
    gateReads();
    const res = await hedge('hc-000006');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe('Delever has not finished. Finish or abandon it first.');
    expect(store.getPair('hc-000006')).toBeNull();
  });

  it('a hedge close stops at the mark', async () => {
    seedMarks({ [A_CONTRACT]: { qty: 0.4, at: 2500 } });
    boot();
    gateReads();
    for (const qty of ['0.5', undefined]) {
      const res = await hedgeClose('hx-000001', qty);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.message).toBe('The hedge is 0.4 ETH now. Nothing was sent.');
    }
  });

  it('one hedge close at a time cannot pass the mark', async () => {
    seedMarks({ [A_CONTRACT]: { qty: 0.62, at: 2500 } });
    const store = boot();
    gateReads();
    store.createPair(pairRow('hx-000002', A_CONTRACT, 'BUY', { targetQty: '0.4' }));
    const res = await hedgeClose('hx-000003', '0.3');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe('The hedge is 0.22 ETH now. Nothing was sent.');
    expect(store.getPair('hx-000003')).toBeNull();
  });
});

describe('a fresh positions read lowers a mark that is too large', () => {
  function boot(job?: Job): Store {
    const store = new Store(':memory:');
    const jobs = new JobFile(dataDir);
    if (job) jobs.write(job);
    app = makeTestApp({ dataDir, engine: { store, venue: new FakeVenue(), clock: new VirtualClock() }, rebalance: { jobs } });
    return store;
  }

  const readPositions = (fresh = true) =>
    app!.inject({ method: 'GET', url: `/api/positions${fresh ? '?fresh=1' : ''}`, headers: HOST });
  const short = (qty: string) => [{ symbol: A_CONTRACT, position_qty: `-${qty}`, position_side: 'SHORT', mark_price: '2500' }];

  it('a closed short loses its mark', async () => {
    seedMarks({ [A_CONTRACT]: { qty: 0.62, at: 2500 }, [B_CONTRACT]: { qty: 0.5, at: 2500 } });
    boot();
    mockGateGet('/positions', { body: [...short('4.3'), { symbol: B_CONTRACT, position_qty: '-0.2', position_side: 'SHORT' }] });
    expect((await readPositions()).statusCode).toBe(200);
    expect(marksNow()).toEqual({ [`perp:${A_CONTRACT}`]: { qty: 0.62, at: 2500 }, [`perp:${B_CONTRACT}`]: { qty: 0.2, at: 2500 } });
    mockGateGet('/positions', { body: [] });
    await readPositions();
    expect(marksNow()).toEqual({});
  });

  it('a run never clears a mark', async () => {
    seedMarks({ [A_CONTRACT]: { qty: 0.62, at: 2500 } });
    const running = { ...newJob({ route: 'loop', steps: [], amount: 0, costUsd: 0, target: [], userId: null }, Date.now()), kind: 'realize', realize: { legs: [], costUsd: 0 } } as unknown as Job;
    boot(running);
    mockGateGet('/positions', { body: [] });
    await readPositions();
    expect(marksNow()).toEqual({ [`perp:${A_CONTRACT}`]: { qty: 0.62, at: 2500 } });
  });

  it('a live deal on the symbol keeps the mark', async () => {
    seedMarks({ [A_CONTRACT]: { qty: 0.62, at: 2500 } });
    const store = boot();
    store.createPair(pairRow('deal-000009', A_CONTRACT, 'BUY'));
    mockGateGet('/positions', { body: [] });
    await readPositions();
    expect(marksNow()).toEqual({ [`perp:${A_CONTRACT}`]: { qty: 0.62, at: 2500 } });
  });

  it('an old or failed read keeps the mark', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    boot();
    mockGateGet('/positions', { body: [] });
    await readPositions();
    seedMarks({ [A_CONTRACT]: { qty: 0.62, at: 2500 } });
    await readPositions(false);
    expect(marksNow()).toEqual({ [`perp:${A_CONTRACT}`]: { qty: 0.62, at: 2500 } });
    vi.advanceTimersByTime(3_000);
    mockGateGet('/positions', { status: 429, body: { label: 'TOO_MANY_REQUESTS', message: 'slow down' } });
    const stale = await readPositions(false);
    expect(stale.statusCode).toBe(200);
    expect(marksNow()).toEqual({ [`perp:${A_CONTRACT}`]: { qty: 0.62, at: 2500 } });
    mockGateGet('/positions', { status: 500, body: { label: 'SERVER_ERROR', message: 'down' } });
    await readPositions();
    expect(marksNow()).toEqual({ [`perp:${A_CONTRACT}`]: { qty: 0.62, at: 2500 } });
  });

  it('a mark written after the read started stays', async () => {
    boot();
    gate()
      .get('/api/v4/crossex/positions')
      .query(true)
      .reply(() => {
        new AssetPrefsFile(dataDir).updateMark(hedgeBook(), A_CONTRACT, () => ({ qty: 0.62, at: 2500 }));
        return [200, []];
      });
    await readPositions();
    expect(marksNow()).toEqual({ [`perp:${A_CONTRACT}`]: { qty: 0.62, at: 2500 } });
  });
});
