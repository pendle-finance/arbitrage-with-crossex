import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Store } from '../../src/engine/db';
import { tickPair, type LoopDeps } from '../../src/engine/loop';
import type { PairRow, Side } from '../../src/engine/types';
import { parseSymbol } from '../../src/core/numbers';
import { AssetPrefsFile } from '../../src/server/assetPrefs';
import {
  HEDGE_BUSY_TEXT,
  HEDGE_CLOSE_ID,
  HEDGE_CLOSING_TEXT,
  HEDGE_ID,
  HEDGE_NO_ANSWER_TEXT,
  HEDGE_SAVE_TEXT,
  hedgeBook,
  hedgeLockText,
  MARK_QUIET_MS,
  onHedgeDealEnd,
  settleEndedHedgeDeals,
} from '../../src/server/collateralHedge';
import type { AppDeps } from '../../src/server/app';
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
    seedMarks({});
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
    expect(marksNow()).toEqual({});
  });

  it('a deal seen twice moves the mark once', () => {
    seedMarks({});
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
    expect(logged.mock.calls.some(([text]) => String(text).includes('could not save the hedge marks'))).toBe(true);
  });

  it.each([
    ['missing', null],
    ['unreadable', '{not json'],
  ])('a %s prefs file brings back no old hedge, and later hedges still move the mark', (_, text) => {
    const store = new Store(':memory:');
    endedDeal(store, 'hc-8', { qty: '0.3', price: '90000' });
    endedDeal(store, 'hx-8', { qty: '0.1', price: '90000' });
    if (text !== null) fs.writeFileSync(prefsFile(), text);
    settleEndedHedgeDeals(store, dataDir);
    settleEndedHedgeDeals(store, dataDir);
    expect(marksNow()).toEqual({});
    endedDeal(store, 'hc-9', { qty: '0.02', price: '91000' });
    onHedgeDealEnd(store, dataDir, 'hc-9');
    expect(marksNow()).toEqual({ [`perp:${BTC}`]: { qty: 0.02, at: 91000 } });
  });

  it.each([
    ['$50', 0.02],
    ['$5,000', 2],
    ['$100,000', 40],
    ['$1,000,000', 400],
    ['$6,000,000', 2400],
  ])('at %s a close fill whose mark was not saved is counted before the next close', (_, qty) => {
    seedMarks({ [A_CONTRACT]: { qty, at: 2500 } });
    const store = new Store(':memory:');
    const deps = { dataDir, engine: { store } } as unknown as AppDeps;
    const close = (id: string, asked: string) => hedgeLockText(deps, { id, a: { symbol: A_CONTRACT, side: 'BUY', reduceOnly: true }, qty: asked, execution: 'taker' });
    const hairUnder = (Math.round(qty * 1000) - 1) / 1000;
    store.createPair(pairRow('hx-100', A_CONTRACT, 'BUY'));
    const order = store.insertPendingOrder({ pairId: 'hx-100', leg: 'A', kind: 'taker', side: 'BUY', qty: String(hairUnder), price: null, tif: 'ioc', now: 1 });
    store.updateOrder('hx-100', 'A', order.seq, { state: 'CLOSED', cumQty: String(hairUnder), avgFillPrice: '2500', resolvedAt: 2 });
    store.updatePair('hx-100', { mode: 'DONE' });
    expect(close('hx-101', '0.002')).toBe('The hedge is 0.001 ETH now. Nothing was sent.');
    expect(close('hx-102', '0.001')).toBeNull();
    expect(marksNow()[`perp:${A_CONTRACT}`]).toEqual({ qty: 0.001, at: 2500 });
  });

  it('a mark that cannot be saved refuses every hedge order', () => {
    fs.mkdirSync(prefsFile());
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const deps = { dataDir, engine: { store: new Store(':memory:') } } as unknown as AppDeps;
    const leg = (side: 'SELL' | 'BUY') => ({ symbol: A_CONTRACT, side, reduceOnly: side === 'BUY' });
    expect(hedgeLockText(deps, { id: 'hc-200', a: leg('SELL'), qty: '0.1', execution: 'taker' })).toBe(HEDGE_SAVE_TEXT);
    expect(hedgeLockText(deps, { id: 'hx-200', a: leg('BUY'), qty: '0.1', execution: 'taker' })).toBe(HEDGE_SAVE_TEXT);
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
      payload: { id, a: { symbol: A_CONTRACT, side: 'SELL' }, qty: '0.03', execution: 'taker', collateral: '1', ...over },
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

  it('a second hedge is refused while the first is still being prepared', async () => {
    const store = boot();
    gate().get('/api/v4/crossex/positions').query(true).delay(400).reply(200, []);
    gateReads();
    const first = hedge('hc-000050');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(store.getPair('hc-000050')).toBeNull();
    const second = await hedge('hc-000051');
    expect(second.statusCode, second.body).toBe(409);
    expect(second.json().error.message).toBe(HEDGE_BUSY_TEXT);
    const close = await hedgeClose('hx-000050', '0.01');
    expect(close.json().error.message).toBe(HEDGE_BUSY_TEXT);
    expect((await first).statusCode).toBe(202);
    expect(store.listPairs().map((pair) => pair.id)).toEqual(['hc-000050']);
  });

  it.each(['0.0006', '0.0556', '1.112', '66.667'])('a late second hedge of %s is refused once the first has filled', async (qty) => {
    const store = boot();
    gateReads();
    seedMarks({});
    new AssetPrefsFile(dataDir).recordHedgeDeals(hedgeBook(), []);
    store.createPair(pairRow('hc-000060', A_CONTRACT, 'SELL'));
    const order = store.insertPendingOrder({ pairId: 'hc-000060', leg: 'A', kind: 'taker', side: 'SELL', qty, price: null, tif: 'ioc', now: 1 });
    store.updateOrder('hc-000060', 'A', order.seq, { state: 'CLOSED', cumQty: qty, avgFillPrice: '90000', resolvedAt: 2 });
    store.updatePair('hc-000060', { mode: 'DONE' });
    const late = await hedge('hc-000061', { qty, collateral: qty });
    expect(late.statusCode, late.body).toBe(409);
    expect(late.json().error.message).toBe(`${qty} ${parseSymbol(A_CONTRACT).base} is already hedged. Nothing was sent.`);
    expect(store.getPair('hc-000061')).toBeNull();
  });

  it('a second hedge for the rest of the collateral goes through, on any exchange', async () => {
    const store = boot();
    gateReads([{ symbol: B_CONTRACT, position_qty: '-0.4', position_side: 'SHORT', mark_price: '2500' }]);
    seedMarks({ [B_CONTRACT]: { qty: 0.4, at: 2_500 } });
    expect((await hedge('hc-000064', { qty: '0.62', collateral: '1' })).statusCode).toBe(409);
    expect((await hedge('hc-000062', { qty: '0.6', collateral: '1' })).statusCode).toBe(202);
    expect(store.getPair('hc-000062')).not.toBeNull();
  });

  it.each([
    ['closed', [], '0.62'],
    ['cut to 0.3', [{ symbol: A_CONTRACT, position_qty: '-0.3', position_side: 'SHORT', mark_price: '2500' }], '0.32'],
  ])('a marked short that was %s outside the app counts for what is left of it', async (_how, positions, qty) => {
    const store = boot();
    gateReads(positions);
    seedMarks({ [A_CONTRACT]: { qty: 0.62, at: 2_500 } });
    expect((await hedge('hc-000065', { qty: '0.63', collateral: '0.62' })).statusCode).toBe(409);
    expect((await hedge('hc-000066', { qty, collateral: '0.62' })).statusCode).toBe(202);
    expect(store.getPair('hc-000066')).not.toBeNull();
    const order = store.insertPendingOrder({ pairId: 'hc-000066', leg: 'A', kind: 'taker', side: 'SELL', qty, price: null, tif: 'ioc', now: 1 });
    store.updateOrder('hc-000066', 'A', order.seq, { state: 'CLOSED', cumQty: qty, avgFillPrice: '3000', resolvedAt: 2 });
    store.updatePair('hc-000066', { mode: 'DONE' });
    onHedgeDealEnd(store, dataDir, 'hc-000066');
    const saved = marksNow()[`perp:${A_CONTRACT}`];
    expect(saved).toMatchObject({ qty: 0.62 });
    expect(saved).toMatchObject({ at: expect.closeTo(((0.62 - Number(qty)) * 2500 + Number(qty) * 3000) / 0.62, 6) });
  });

  it('a hedge without its collateral is a bad request', async () => {
    boot();
    gateReads();
    for (const collateral of [undefined, '0', 'x']) expect((await hedge('hc-000063', { collateral })).statusCode).toBe(400);
  });

  it('a refused hedge frees the coin for the next one', async () => {
    const store = boot();
    mockGateGet('/positions', { body: null });
    expect((await hedge('hc-000052')).statusCode).toBe(409);
    gateReads();
    expect((await hedge('hc-000053')).statusCode).toBe(202);
    expect(store.getPair('hc-000053')).not.toBeNull();
  });

  it('no hedge starts while a hedge of the coin is being closed', async () => {
    const store = boot();
    gateReads();
    store.createPair(pairRow('hx-000054', A_CONTRACT, 'BUY'));
    const res = await hedge('hc-000055');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe(HEDGE_CLOSING_TEXT);
  });

  it('a hedge above 8,192 coins closes at its own size', () => {
    boot();
    const deps = { engine: { store: new Store(':memory:') }, dataDir } as unknown as AppDeps;
    for (const qty of [1_999.98, 8_192.01, 9_000.1, 10_000.37, 40_000.03, 120_000.77, 239_999.99]) {
      seedMarks({ [A_CONTRACT]: { qty, at: 25.123456 } });
      const body = { id: 'hx-000056', a: { symbol: A_CONTRACT, side: 'BUY' as const, reduceOnly: true }, qty: String(qty), execution: 'taker' as const };
      expect(hedgeLockText(deps, body), String(qty)).toBeNull();
    }
  });

  it('a full close above 8,192 coins leaves no mark', () => {
    const store = new Store(':memory:');
    seedMarks({ [BTC]: { qty: 9_000.1, at: 25 } });
    new AssetPrefsFile(dataDir).recordHedgeDeals(hedgeBook(), []);
    endedDeal(store, 'hx-000057', { qty: '9000.1', price: '26' });
    expect(settleEndedHedgeDeals(store, dataDir)).toBe(true);
    expect(marksNow()).toEqual({});
  });

  it('a size set by hand is not saved when the last hedge cannot be', async () => {
    const store = boot();
    endedDeal(store, 'hc-000058', { qty: '0.03', price: '90000' });
    seedMarks({});
    new AssetPrefsFile(dataDir).recordHedgeDeals(hedgeBook(), []);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(AssetPrefsFile.prototype, 'settleHedgeDeal').mockImplementation(() => {
      throw new Error('disk full');
    });
    const res = await app!.inject({
      method: 'PATCH',
      url: `/api/asset-prefs/${hedgeBook()}`,
      headers: HOST,
      payload: { exclusions: { [`perp:${BTC}`]: { qty: 1 } } },
    });
    expect(res.statusCode).toBe(500);
    expect(marksNow()).toEqual({});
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

  it('a second close after an unsaved full close is refused', async () => {
    seedMarks({ [A_CONTRACT]: { qty: 0.62, at: 2500 } });
    const store = boot();
    gateReads();
    store.createPair(pairRow('hx-000004', A_CONTRACT, 'BUY', { targetQty: '0.62' }));
    const order = store.insertPendingOrder({ pairId: 'hx-000004', leg: 'A', kind: 'taker', side: 'BUY', qty: '0.62', price: null, tif: 'ioc', now: 1 });
    store.updateOrder('hx-000004', 'A', order.seq, { state: 'CLOSED', cumQty: '0.62', avgFillPrice: '2600', resolvedAt: 2 });
    store.updatePair('hx-000004', { mode: 'DONE' });
    const res = await hedgeClose('hx-000005', '0.3');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe('The hedge is 0 ETH now. Nothing was sent.');
  });

  it('an unsaved fill shows on the next prefs read, and Use as hedge then a restart does not double it', async () => {
    seedMarks({});
    const store = boot();
    const fill = (id: string, qty: string) => {
      store.createPair(pairRow(id, A_CONTRACT, 'SELL', { targetQty: qty }));
      const order = store.insertPendingOrder({ pairId: id, leg: 'A', kind: 'taker', side: 'SELL', qty, price: null, tif: 'ioc', now: 1 });
      store.updateOrder(id, 'A', order.seq, { state: 'CLOSED', cumQty: qty, avgFillPrice: '2500', resolvedAt: 2 });
      store.updatePair(id, { mode: 'DONE' });
    };
    const prefsUrl = `/api/asset-prefs/${encodeURIComponent(hedgeBook())}`;
    fill('hc-000020', '0.3');
    const read = await app!.inject({ method: 'GET', url: prefsUrl, headers: HOST });
    expect(read.json().data.exclusions).toEqual({ [`perp:${A_CONTRACT}`]: { qty: 0.3, at: 2500 } });
    fill('hc-000021', '0.2');
    const patch = await app!.inject({ method: 'PATCH', url: prefsUrl, headers: HOST, payload: { exclusions: { [`perp:${A_CONTRACT}`]: { qty: 0.5, at: 2500 } } } });
    expect(patch.statusCode).toBe(200);
    settleEndedHedgeDeals(store, dataDir);
    expect(marksNow()).toEqual({ [`perp:${A_CONTRACT}`]: { qty: 0.5, at: 2500 } });
  });

  it('the first hedge on an install with no prefs file is marked when it fills', async () => {
    const store = boot();
    gateReads();
    expect((await hedge('hc-000030')).statusCode).toBe(202);
    expect(fs.existsSync(prefsFile())).toBe(true);
    const order = store.insertPendingOrder({ pairId: 'hc-000030', leg: 'A', kind: 'taker', side: 'SELL', qty: '0.03', price: null, tif: 'ioc', now: 1 });
    store.updateOrder('hc-000030', 'A', order.seq, { state: 'CLOSED', cumQty: '0.03', avgFillPrice: '2500', resolvedAt: 2 });
    store.updatePair('hc-000030', { mode: 'DONE' });
    onHedgeDealEnd(store, dataDir, 'hc-000030');
    expect(marksNow()).toEqual({ [`perp:${A_CONTRACT}`]: { qty: 0.03, at: 2500 } });
  });

  it('a null positions body counts as no answer', async () => {
    const store = boot();
    mockGateGet('/positions', { body: null });
    const res = await hedge('hc-000040');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe(HEDGE_NO_ANSWER_TEXT);
    expect(store.getPair('hc-000040')).toBeNull();
  });

  it('a deal id that is not a string is a bad request', async () => {
    boot();
    gateReads();
    expect((await hedge(5 as unknown as string)).statusCode).toBe(400);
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

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 2 * MARK_QUIET_MS);
  });

  const readPositions = (fresh = true) =>
    app!.inject({ method: 'GET', url: `/api/positions${fresh ? '?fresh=1' : ''}`, headers: HOST });
  const short = (qty: string) => [{ symbol: A_CONTRACT, position_qty: `-${qty}`, position_side: 'SHORT', mark_price: '2500' }];

  it('a late read keeps a mark for 15 s after it was written or a deal on it ended', async () => {
    const store = boot();
    new AssetPrefsFile(dataDir).updateMark(hedgeBook(), A_CONTRACT, () => ({ qty: 0.62, at: 2500 }));
    vi.advanceTimersByTime(MARK_QUIET_MS - 1_000);
    mockGateGet('/positions', { body: [] });
    await readPositions();
    expect(marksNow()).toEqual({ [`perp:${A_CONTRACT}`]: { qty: 0.62, at: 2500 } });
    vi.advanceTimersByTime(2_000);
    endedDeal(store, 'deal-000020', { qty: '0.1', price: '2500' }, { a: legSpec(A_CONTRACT, 'BUY') });
    onHedgeDealEnd(store, dataDir, 'deal-000020');
    vi.advanceTimersByTime(MARK_QUIET_MS - 1_000);
    mockGateGet('/positions', { body: [] });
    await readPositions();
    expect(marksNow()).toEqual({ [`perp:${A_CONTRACT}`]: { qty: 0.62, at: 2500 } });
    vi.advanceTimersByTime(2_000);
    mockGateGet('/positions', { body: [] });
    await readPositions();
    expect(marksNow()).toEqual({});
  });

  it('a read inside 15 s of a restart keeps every mark', async () => {
    vi.useRealTimers();
    vi.resetModules();
    const fresh = await import('./helpers/gate-nock');
    seedMarks({ [A_CONTRACT]: { qty: 0.62, at: 2500 } });
    app = fresh.makeTestApp({ dataDir, engine: { store: new Store(':memory:'), venue: new FakeVenue(), clock: new VirtualClock() } });
    mockGateGet('/positions', { body: [] });
    await readPositions();
    expect(marksNow()).toEqual({ [`perp:${A_CONTRACT}`]: { qty: 0.62, at: 2500 } });
  });

  it('a live deal on another symbol, at the start or the end of the read, keeps every mark', async () => {
    seedMarks({ [A_CONTRACT]: { qty: 0.62, at: 2500 } });
    const store = boot();
    store.createPair(pairRow('deal-000030', B_CONTRACT, 'BUY'));
    mockGateGet('/positions', { body: [] });
    await readPositions();
    expect(marksNow()).toEqual({ [`perp:${A_CONTRACT}`]: { qty: 0.62, at: 2500 } });
    store.updatePair('deal-000030', { mode: 'DONE' });
    gate()
      .get('/api/v4/crossex/positions')
      .query(true)
      .reply(() => {
        store.createPair(pairRow('deal-000031', B_CONTRACT, 'BUY'));
        return [200, []];
      });
    await readPositions();
    expect(marksNow()).toEqual({ [`perp:${A_CONTRACT}`]: { qty: 0.62, at: 2500 } });
  });

  it('a closed short loses its mark', async () => {
    seedMarks({ [A_CONTRACT]: { qty: 0.62, at: 2500 }, [B_CONTRACT]: { qty: 0.5, at: 2500 } });
    boot();
    mockGateGet('/positions', { body: [...short('4.3'), { symbol: B_CONTRACT, position_qty: '-0.2', position_side: 'SHORT' }] });
    expect((await readPositions()).statusCode).toBe(200);
    expect(marksNow()).toEqual({ [`perp:${A_CONTRACT}`]: { qty: 0.62, at: 2500 }, [`perp:${B_CONTRACT}`]: { qty: 0.2, at: 2500 } });
    vi.advanceTimersByTime(MARK_QUIET_MS);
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
