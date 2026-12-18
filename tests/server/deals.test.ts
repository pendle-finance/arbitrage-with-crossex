/**
 * /api/deals — the app's only execution surface. Route-level behavior: creation
 * validation + idempotency + leverage phase, views, commands, alerts. Engine
 * behavior itself is covered by tests/unit/v2-*.ts; here the loop is DRIVEN
 * MANUALLY (tickPair) against the same FakeVenue the unit sim uses, proving the
 * route → store → loop wiring end to end without timers.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tickPair, type LoopDeps } from '../../src/engine/loop';
import { Store } from '../../src/engine/db';
import { TUNING } from '../../src/engine/types';
import { TTL, TtlCache } from '../../src/server/cache';
import { JobFile, newJob, newTransferJob, TransferFile } from '../../src/server/rebalanceJob';
import { newTwapJob, TwapStore } from '../../src/server/twap/twapJob';
import { A_CONTRACT, B_CONTRACT, FakeVenue, VirtualClock } from '../unit/engine-sim';
import { fixture, gate, HOST, makeTestApp, mockGateGet } from './helpers/gate-nock';
import { mockVenueBooks } from './helpers/venue-books';

let app: FastifyInstance;
let books: ReturnType<typeof mockVenueBooks>;

beforeEach(() => {
  books = mockVenueBooks();
});

const runningJob = () =>
  newJob(
    {
      route: 'loop',
      steps: [{ round: 1, kind: 'round', buy: 300, move: 300, arrives: 299.95, borrowLeft: 0, seconds: 130, from: 'CROSSEX', to: 'HYPERLIQUID' }],
      amount: 300,
      costUsd: 0.05,
      target: [],
      userId: null,
    },
    Date.now(),
  );

afterEach(async () => {
  await app?.close();
  nock.cleanAll();
});

/** Rule fixture rows for the sim contracts (raw snake_case, as Gate sends). */
function simRules(): unknown[] {
  const row = (symbol: string) => ({
    symbol,
    state: 'live',
    business_type: 'FUTURE',
    lot_size: '0.001',
    min_size: '0',
    min_notional: '0',
    tick_size: '0.01',
    max_market_size: '10000',
    max_limit_size: '10000',
  });
  return [row(A_CONTRACT), row(B_CONTRACT)];
}

/**
 * Fallbacks for the reads the position-cap check makes on every leg that grows
 * a position: a cap far above any test size, no position, no resting order.
 * nock answers with the first stub that matches, so call this after a test's
 * own stubs.
 */
function capReads(): void {
  const cap = (symbol: string) => ({ symbol, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '50' }] });
  gate().get('/api/v4/crossex/rule/risk_limits').query(true).times(20).reply(200, [cap(A_CONTRACT), cap(B_CONTRACT)]);
  gate().get('/api/v4/crossex/positions').query(true).times(20).reply(200, []);
  gate().get('/api/v4/crossex/open_orders').query(true).times(20).reply(200, []);
}

function legBLeverage(): void {
  gate().get(`/api/v4/crossex/positions/leverage?symbols=${B_CONTRACT}`).reply(200, { [B_CONTRACT]: '10' });
}

function mkApp(): { app: FastifyInstance; store: Store; venue: FakeVenue; clock: VirtualClock; loop: LoopDeps } {
  const store = new Store(':memory:');
  const venue = new FakeVenue();
  const clock = new VirtualClock();
  const a = makeTestApp({ engine: { store, venue, clock } });
  return { app: a, store, venue, clock, loop: { store, venue, clock } };
}

const makerPayload = (over?: Record<string, unknown>) => ({
  id: 'deal-000001',
  a: { symbol: A_CONTRACT, side: 'BUY' },
  b: { symbol: B_CONTRACT, side: 'SELL' },
  qty: '0.152',
  execution: 'maker',
  price: '2500',
  pricePolicy: 'fixed',
  timeoutSec: 300,
  ...over,
});

describe('POST /api/deals', () => {
  it('creates a maker pair deal (202), and the driven loop opens + hedges it to DONE', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });

    capReads();
    const res = await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload() });
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json().data).toEqual({ id: 'deal-000001' });

    const pair = w.store.getPair('deal-000001')!;
    expect(pair.mode).toBe('OPENING');
    expect(pair.deadlineAt).not.toBeNull(); // maker PAIRS always bound unhedged time

    // Drive the engine: place maker → venue fills → hedge → DONE.
    await tickPair(w.loop, pair.id);
    const maker = w.venue.liveOrder(A_CONTRACT)!;
    expect(maker.tif).toBe('poc');
    w.venue.fill(maker.clientText, '0.152');
    for (let i = 0; i < 5; i++) {
      await tickPair(w.loop, pair.id);
      w.clock.advance(1000);
    }
    const got = await app.inject({ method: 'GET', url: '/api/deals/deal-000001', headers: HOST });
    const view = got.json().data;
    expect(view.pair.mode).toBe('DONE');
    expect(view.projection.aFilled).toBe('0.152');
    expect(view.projection.bFilled).toBe('0.152');
  });

  it('names the venue on the deal view while a re-peg is refused, and clears it once an order is accepted', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    capReads();
    await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload() });
    const pair = w.store.getPair('deal-000001')!;
    const place = (price: string) =>
      w.store.insertPendingOrder({ pairId: pair.id, leg: 'A', kind: 'maker', side: pair.a.side, qty: pair.targetQty, price, tif: 'poc', now: 1 });
    const refusedOf = async () => (await app.inject({ method: 'GET', url: '/api/deals/deal-000001', headers: HOST })).json().data.repegRefused;
    const refused = place('2400');
    w.store.updateOrder(pair.id, 'A', refused.seq, { state: 'DEAD', closeReason: 'rejected:TRADE_HYPERLIQUID_ORDER_LIMIT_ERROR', resolvedAt: 2 });
    expect(await refusedOf()).toBe('HYPERLIQUID');
    const accepted = place('2401');
    w.store.updateOrder(pair.id, 'A', accepted.seq, { state: 'OPEN' });
    expect(await refusedOf()).toBeNull();
  });

  it.each([
    ['rejected:INSUFFICIENT_MARGIN', null, 'Not enough free margin on CrossEx. Add margin or lower the size.'],
    ['rejected:SOMETHING_NEW', null, 'Gate error SOMETHING_NEW.'],
    [null, JSON.stringify({ label: 'Refused', message: 'The order is too large for this market.' }), 'The order is too large for this market.'],
    [null, 'plain words', 'plain words'],
    [null, 'null', null],
    [null, null, null],
  ])('a refused order gives its reason in words on the deal view (%s, %s)', async (closeReason, venueReason, text) => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    capReads();
    await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload() });
    const pair = w.store.getPair('deal-000001')!;
    const order = w.store.insertPendingOrder({ pairId: pair.id, leg: 'A', kind: 'maker', side: pair.a.side, qty: pair.targetQty, price: '2400', tif: 'poc', now: 1 });
    w.store.updateOrder(pair.id, 'A', order.seq, { state: 'DEAD', closeReason, venueReason, resolvedAt: 2 });
    expect((await app.inject({ method: 'GET', url: '/api/deals/deal-000001', headers: HOST })).json().data.refusal).toBe(text);
  });

  it('refuses to start or resume a deal while a rebalance is running, and not while one is halted', async () => {
    const jobs = new JobFile(mkdtempSync(path.join(tmpdir(), 'rebalance-')));
    const store = new Store(':memory:');
    app = makeTestApp({ engine: { store, venue: new FakeVenue(), clock: new VirtualClock() }, rebalance: { jobs } });
    // The rebalance plugin halts a running job at boot, so boot first.
    await app.ready();
    const running = runningJob();
    jobs.write(running);

    capReads();
    let res = await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload() });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      ok: false,
      error: {
        category: 'validation',
        message: 'A rebalance is still running. Wait for it to finish, then start the deal.',
        retryable: true,
      },
    });
    expect(store.getPair('deal-000001')).toBeNull();

    store.createPair({
      id: 'deal-halted',
      mode: 'HALTED',
      a: { contract: A_CONTRACT, side: 'BUY', lot: '0.001', minSize: '0', minNotional: '0', tick: '0.01' },
      b: null,
      targetQty: '0.05',
      limitPrice: '2500',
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
      haltReason: 'test',
      reportJson: null,
      createdAt: Date.now(),
    });
    res = await app.inject({ method: 'POST', url: '/api/deals/deal-halted/resume', headers: HOST });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe('A rebalance is still running. Wait for it to finish, then resume the deal.');
    expect(store.getPair('deal-halted')!.mode).toBe('HALTED');

    running.status = 'halted';
    jobs.write(running);
    res = await app.inject({ method: 'POST', url: '/api/deals/deal-halted/resume', headers: HOST });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ id: 'deal-halted', mode: 'STOPPING' });
    // The create guard is past too: the empty body fails on validation, not on the rebalance.
    res = await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: {} });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('deal id is required');
  });

  async function withMovingTransfer(acceptedMsAgo: number | null) {
    const transfers = new TransferFile(mkdtempSync(path.join(tmpdir(), 'transfer-')));
    const store = new Store(':memory:');
    const clock = new VirtualClock();
    const cache = new TtlCache();
    app = makeTestApp({
      engine: { store, venue: new FakeVenue(), clock },
      cache,
      transfer: { jobs: transfers, sleep: () => new Promise<void>(() => undefined) },
    });
    await app.ready();
    const now = clock.now();
    transfers.write({
      ...newTransferJob({ coin: 'USDC', from: 'CROSSEX_HYPERLIQUID', to: 'SPOT', amount: 11.88, userId: '1' }, now - 10_000),
      sentAt: now - 10_000,
      venueId: acceptedMsAgo === null ? null : '123',
      acceptedAt: acceptedMsAgo === null ? null : now - acceptedMsAgo,
    });
    const post = () => app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload() });
    return { store, clock, cache, transfers, post };
  }

  const TRANSFER_SETTLING = 'Deals wait until Gate takes the transfer. Try again in a few seconds.';

  it('deal starts while a transfer moves', async () => {
    const t = await withMovingTransfer(5_000);
    await t.cache.get('account', TTL.live, async () => fixture('account.json'));
    let accountReads = 0;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/positions', { body: [] });
    gate().get(/positions\/leverage/).reply(200, {});
    gate().get('/api/v4/spot/tickers').query(true).times(2).reply(200, [{ currency_pair: 'ETH_USDT', last: '2500' }]);
    gate()
      .get('/api/v4/crossex/accounts')
      .query(true)
      .reply(200, () => {
        accountReads += 1;
        return fixture('account.json');
      });

    capReads();
    const res = await t.post();

    expect(res.statusCode, res.body).toBe(202);
    expect(t.store.getPair('deal-000001')?.mode).toBe('OPENING');
    expect(t.transfers.read()?.status).toBe('moving');
    expect(accountReads).toBe(1);
  });

  it('deal waits before Gate accepts the transfer', async () => {
    const t = await withMovingTransfer(null);

    const res = await t.post();

    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({ message: TRANSFER_SETTLING, retryable: true });
    expect(t.store.getPair('deal-000001')).toBeNull();
  });

  it('deal waits 5 s after accept', async () => {
    const t = await withMovingTransfer(4_999);

    const early = await t.post();

    expect(early.statusCode).toBe(409);
    expect(early.json().error.message).toBe(TRANSFER_SETTLING);
    expect(t.store.getPair('deal-000001')).toBeNull();

    t.clock.advance(1);
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    capReads();

    const res = await t.post();

    expect(res.statusCode, res.body).toBe(202);
    expect(t.store.getPair('deal-000001')?.mode).toBe('OPENING');
  });

  it('is idempotent on the deal id (duplicate → 202, nothing new created)', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    capReads();
    await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload() });
    const dup = await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload() });
    expect(dup.statusCode).toBe(202);
    expect(dup.json().data).toEqual({ id: 'deal-000001', duplicate: true });
    expect(w.store.listPairs()).toHaveLength(1);
  });

  // The maker price rests post-only: a BUY snaps DOWN. Leg A is Hyperliquid,
  // so the 5-sig-fig cap applies too: 2499.66 → 2499.6 (nearest gives 2499.7).
  it('snaps the maker price down for a BUY maker, not to the nearest tick', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });

    capReads();
    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: makerPayload({ price: '2499.66' }),
    });
    expect(res.statusCode, res.body).toBe(202);
    expect(w.store.getPair('deal-000001')!.limitPrice).toBe('2499.6');
  });

  it('lets a perp pair in any coin CrossEx lists past the coin check, not only the Boros coins', async () => {
    // The perp tickets search every CrossEx coin; the old ETH/HYPE/BTC gate
    // refused a SOL pair here with "This coin is not supported". This fake
    // venue prices only ETH, so the deal stops at the price of SOL — after the
    // coin, which is what this pins.
    const w = mkApp();
    app = w.app;
    const SOL_A = 'GATE_FUTURE_SOL_USDT';
    const SOL_B = 'OKX_FUTURE_SOL_USDT';
    const rules = simRules() as Array<Record<string, unknown>>;
    mockGateGet('/rule/symbols', { body: [...rules, { ...rules[0], symbol: SOL_A }, { ...rules[0], symbol: SOL_B }] });
    mockGateGet('/accounts', { fixture: 'account.json' });
    const cap = (symbol: string) => ({ symbol, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '50' }] });
    gate().get('/api/v4/crossex/rule/risk_limits').query(true).times(20).reply(200, [cap(SOL_A), cap(SOL_B)]);
    capReads();
    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: makerPayload({ a: { symbol: SOL_A, side: 'BUY' }, b: { symbol: SOL_B, side: 'SELL' }, price: '150' }),
    });
    expect(res.body).not.toMatch(/not supported/);
    expect(res.json().error).toMatchObject({ category: 'network', message: 'No SOL price on Gate right now. Nothing was sent. Try again.' });
  });

  it('rejects a same-contract pair, a bad qty, and a maker without a price (400, nothing created)', async () => {
    const w = mkApp();
    app = w.app;
    const bads = [
      makerPayload({ b: { symbol: A_CONTRACT, side: 'SELL' } }), // same contract
      makerPayload({ qty: '0.0005' }), // not a lot multiple
      makerPayload({ price: undefined }), // maker without price
    ];
    for (const payload of bads) {
      mockGateGet('/rule/symbols', { body: simRules() });
      capReads();
      const res = await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(w.store.listPairs()).toHaveLength(0);
  });

  // The delta-neutral guard was short-circuited whenever leg A was reduce-only,
  // which also exempted the MIXED shape: A closes a long while B opens a fresh
  // short the same size. Net delta swings 2x instead of to zero, and the deal
  // still finishes DONE reporting unhedged 0 (the fold compares quantities, not
  // directions). create.ts is the only gate before the loop, so it must hold.
  it('rejects a same-side pair where only leg A is reduce-only (would double exposure)', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    capReads();
    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: makerPayload({
        a: { symbol: A_CONTRACT, side: 'SELL', reduceOnly: true },
        b: { symbol: B_CONTRACT, side: 'SELL' }, // opens NEW short exposure
      }),
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error.message).toMatch(/opposite sides/);
    expect(w.store.listPairs()).toHaveLength(0);
  });

  // Leg B's minimums were never checked, and the failure is SILENT rather than
  // loud: sizeFor returns 0 for every hedge, so no B order is ever created, no
  // reject is ever recorded, hedgeRejectStreak stays 0, HALTED is unreachable —
  // leg A acquires the full target and the deal finishes DONE while the user
  // holds 100% naked directional exposure. A 400 here is the only honest answer.
  it('rejects a deal whose HEDGE leg is below its own venue minimums (400, nothing created)', async () => {
    const w = mkApp();
    app = w.app;
    const rulesWithB = (over: Record<string, unknown>) =>
      (simRules() as Array<Record<string, unknown>>).map((r) =>
        r.symbol === B_CONTRACT ? { ...r, ...over } : r,
      );
    const cases = [
      { over: { min_size: '1' }, why: 'B min size above qty 0.152' },
      { over: { min_notional: '500' }, why: 'B min notional above 0.152 @ 2500 = 380' },
    ];
    for (const c of cases) {
      mockGateGet('/rule/symbols', { body: rulesWithB(c.over) });
      capReads();
      const res = await app.inject({
        method: 'POST',
        url: '/api/deals',
        headers: HOST,
        payload: makerPayload(),
      });
      expect(res.statusCode, c.why).toBe(400);
      expect(res.json().error.message, c.why).toMatch(/hedge leg can't be sent/);
    }
    expect(w.store.listPairs()).toHaveLength(0);
  });

  // The hedge is submitted as ONE market order for the whole unhedged amount and
  // is never split, so a deal above the hedge venue's max market size is
  // unhedgeable BY CONSTRUCTION: every attempt is rejected, the wall trips, and
  // the deal halts one-sided. actions.ts blocks this at preview, so the UI never
  // gets here - but resolveDeal is the only gate a direct API call passes.
  it('rejects a deal that exceeds a venue max order size (400, nothing created)', async () => {
    const w = mkApp();
    app = w.app;
    const withCaps = (over: Record<string, unknown>, symbol: string) =>
      (simRules() as Array<Record<string, unknown>>).map((r) =>
        r.symbol === symbol ? { ...r, ...over } : r,
      );
    const cases = [
      { over: { max_market_size: '0.1' }, symbol: B_CONTRACT, why: 'hedge leg market cap' },
      { over: { max_market_size: '0.1' }, symbol: A_CONTRACT, why: 'maker leg market cap (convert path)' },
      { over: { max_limit_size: '0.1' }, symbol: A_CONTRACT, why: 'maker leg limit cap' },
    ];
    for (const c of cases) {
      mockGateGet('/rule/symbols', { body: withCaps(c.over, c.symbol) });
      capReads();
      const res = await app.inject({
        method: 'POST',
        url: '/api/deals',
        headers: HOST,
        payload: makerPayload(), // qty 0.152 > cap 0.1
      });
      expect(res.statusCode, c.why).toBe(400);
      expect(res.json().error.message, c.why).toMatch(/is above .*'s largest (market|limit) order/);
    }
    expect(w.store.listPairs()).toHaveLength(0);
  });

  it('a rebalance that starts DURING the leverage phase refuses the deal AND puts the leverage back', async () => {
    const jobs = new JobFile(mkdtempSync(path.join(tmpdir(), 'rebalance-')));
    const store = new Store(':memory:');
    app = makeTestApp({ engine: { store, venue: new FakeVenue(), clock: new VirtualClock() }, rebalance: { jobs } });
    await app.ready();
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    mockGateGet('/positions', { body: [], times: 5 });
    legBLeverage();
    mockGateGet('/rule/risk_limits', { body: [{ symbol: A_CONTRACT, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '50' }] }] });
    gate().get(/positions\/leverage/).reply(200, { [A_CONTRACT]: '10' }); // previous value
    const levSets: unknown[] = [];
    gate()
      .post('/api/v4/crossex/positions/leverage')
      .times(2)
      .reply(function (_uri, body) {
        levSets.push(body);
        // The rebalance starts while the first set is in flight.
        if (levSets.length === 1) jobs.write(runningJob());
        return [200, body];
      });
    capReads();
    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: makerPayload({ leverage: { a: 50 } }),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toMatch(/rebalance is still running/);
    expect(store.listPairs()).toHaveLength(0);
    // Applied 50x, then restored 10x — never left at 50x on a deal that was not created.
    expect(levSets).toHaveLength(2);
    expect(String((levSets[1] as { leverage?: unknown }).leverage)).toBe('10');
  });

  it('a transfer that starts during the leverage set refuses the deal and restores leverage', async () => {
    const transfers = new TransferFile(mkdtempSync(path.join(tmpdir(), 'transfer-')));
    const store = new Store(':memory:');
    const clock = new VirtualClock();
    app = makeTestApp({
      engine: { store, venue: new FakeVenue(), clock },
      transfer: { jobs: transfers, sleep: () => new Promise<void>(() => undefined) },
    });
    await app.ready();
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    mockGateGet('/positions', { body: [], times: 5 });
    legBLeverage();
    mockGateGet('/rule/risk_limits', { body: [{ symbol: A_CONTRACT, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '50' }] }] });
    gate().get(/positions\/leverage/).reply(200, { [A_CONTRACT]: '10' });
    const levSets: unknown[] = [];
    gate()
      .post('/api/v4/crossex/positions/leverage')
      .times(2)
      .reply(function (_uri, body) {
        levSets.push(body);
        if (levSets.length === 1) {
          transfers.write({
            ...newTransferJob(
              { coin: 'USDC', from: 'CROSSEX_HYPERLIQUID', to: 'SPOT', amount: 11.88, userId: null },
              clock.now(),
            ),
            venueId: '123',
            acceptedAt: clock.now(),
          });
        }
        return [200, body];
      });
    capReads();
    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: makerPayload({ leverage: { a: 50 } }),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({ message: TRANSFER_SETTLING, retryable: true });
    expect(store.listPairs()).toHaveLength(0);
    expect(levSets).toHaveLength(2);
    expect(String((levSets[1] as { leverage?: unknown }).leverage)).toBe('10');
  });

  it('applies the leverage phase BEFORE creating; a leverage failure aborts with nothing created', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    mockGateGet('/positions', { body: [], times: 5 });
    mockGateGet('/rule/risk_limits', { body: [{ symbol: A_CONTRACT, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '50' }] }] });
    gate().get(/positions\/leverage/).reply(200, { [A_CONTRACT]: '10' }); // previous value
    gate().post('/api/v4/crossex/positions/leverage').reply(400, { label: 'RISK_LIMIT', message: 'too high' });
    capReads();
    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: makerPayload({ leverage: { a: 50 } }),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/Couldn't set leverage/);
    expect(w.store.listPairs()).toHaveLength(0);
  });

  // These arrive as raw JSON and were applied with no checks at all, unlike the
  // sibling PUT /leverage/:symbol which validates type, finiteness and bounds.
  it('rejects an out-of-range or non-numeric leverage before touching the venue', async () => {
    const w = mkApp();
    app = w.app;
    for (const lev of [999, '50']) {
      mockGateGet('/rule/symbols', { body: simRules() });
      mockGateGet('/accounts', { fixture: 'account.json' });
      mockGateGet('/positions', { body: [], times: 5 });
      mockGateGet('/rule/risk_limits', { body: [{ symbol: A_CONTRACT, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '20' }] }] });
      capReads();
      const res = await app.inject({
        method: 'POST',
        url: '/api/deals',
        headers: HOST,
        payload: makerPayload({ leverage: { a: lev } }),
      });
      expect(res.statusCode, String(lev)).toBe(400);
      // The message must come from VALIDATION, not from a failed wire call —
      // the old code sent whatever it was given and wrapped the venue's refusal
      // as "leverage set failed", which is also a 400 and hides the real cause.
      expect(res.json().error.message, String(lev)).toMatch(/must be (a number|between 1 and 20x)/);
      expect(res.json().error.message, String(lev)).not.toMatch(/Couldn't set leverage/);
      expect(w.store.listPairs()).toHaveLength(0);
    }
  });

  // Leg A's leverage used to stay changed after leg B's call failed and the
  // request returned "nothing was created" — a user's existing position had its
  // liquidation price moved for a deal that never existed.
  it('restores leg A leverage when leg B fails', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    mockGateGet('/positions', { body: [], times: 5 });
    mockGateGet('/rule/risk_limits', {
      body: [
        { symbol: A_CONTRACT, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '50' }] },
        { symbol: B_CONTRACT, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '50' }] },
      ],
      times: 2,
    });
    gate().get(/positions\/leverage/).reply(200, { [A_CONTRACT]: '5' }); // A's previous value
    const sets: unknown[] = [];
    gate()
      .post('/api/v4/crossex/positions/leverage')
      .times(3)
      .reply(function (_uri, reqBody) {
        sets.push(reqBody);
        // 1st = A→20 (ok), 2nd = B→20 (fails), 3rd = the A rollback (ok)
        return sets.length === 2 ? [400, { label: 'RISK_LIMIT', message: 'too high' }] : [200, reqBody];
      });

    capReads();
    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: makerPayload({ leverage: { a: 20, b: 20 } }),
    });

    expect(res.statusCode).toBe(400);
    expect(w.store.listPairs()).toHaveLength(0);
    expect(sets).toHaveLength(3); // the third call is the rollback
    expect(sets[2]).toMatchObject({ symbol: A_CONTRACT, leverage: '5' }); // restored
  });

  it('refuses a leverage when CrossEx returns no tiers, and sends no leverage set', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    mockGateGet('/rule/risk_limits', { body: [{ symbol: A_CONTRACT, tiers: [] }] });
    gate().get(/positions\/leverage/).reply(200, { [A_CONTRACT]: '10' });
    let sets = 0;
    gate()
      .post('/api/v4/crossex/positions/leverage')
      .reply(() => {
        sets += 1;
        return [200, {}];
      });

    capReads();
    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: makerPayload({ leverage: { a: 999 } }),
    });

    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error).toMatchObject({
      category: 'leverage',
      message: `CrossEx returned no leverage limit for ${A_CONTRACT}. Nothing was sent. Try again.`,
    });
    expect(sets).toBe(0);
    expect(w.store.listPairs()).toHaveLength(0);
  });

  it('does not cache a missing leverage limit: the next request reads the tiers again', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules(), times: 2 });
    mockGateGet('/accounts', { fixture: 'account.json', times: 2 });
    mockGateGet('/rule/risk_limits', { body: [{ symbol: A_CONTRACT, tiers: [] }] });
    const post = () =>
      app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload({ leverage: { a: 50 } }) });

    const first = await post();
    expect(first.statusCode, first.body).toBe(400);
    expect(first.json().error.message).toMatch(/CrossEx returned no leverage limit/);
    expect(w.store.listPairs()).toHaveLength(0);

    mockGateGet('/positions', { body: [], times: 5 });
    const tiers = mockGateGet('/rule/risk_limits', {
      body: [{ symbol: A_CONTRACT, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '50' }] }],
    });
    gate().get(/positions\/leverage/).reply(200, { [A_CONTRACT]: '10' });
    gate().post('/api/v4/crossex/positions/leverage').reply(200, { symbol: A_CONTRACT, leverage: '50' });
    capReads();

    const second = await post();
    expect(second.statusCode, second.body).toBe(202);
    expect(tiers.isDone()).toBe(true);
    expect(w.store.getPair('deal-000001')?.mode).toBe('OPENING');
  });

  it('aborts and restores every leg when the set reply shows a lower leverage than asked', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    mockGateGet('/positions', { body: [], times: 5 });
    mockGateGet('/rule/risk_limits', {
      body: [
        { symbol: A_CONTRACT, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '50' }] },
        { symbol: B_CONTRACT, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '50' }] },
      ],
      times: 2,
    });
    gate().get(/positions\/leverage/).reply(200, { [A_CONTRACT]: '5' });
    gate().get(/positions\/leverage/).reply(200, { [B_CONTRACT]: '7' });
    const sets: Array<{ symbol: string; leverage: string }> = [];
    gate()
      .post('/api/v4/crossex/positions/leverage')
      .times(4)
      .reply(function (_uri, reqBody) {
        const body = reqBody as { symbol: string; leverage: string };
        sets.push(body);
        return [200, { symbol: body.symbol, leverage: sets.length === 2 ? '10' : body.leverage }];
      });

    capReads();
    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: makerPayload({ leverage: { a: 20, b: 20 } }),
    });

    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error.message).toMatch(new RegExp(`${B_CONTRACT}.*10x.*20x`));
    expect(w.store.listPairs()).toHaveLength(0);
    expect(sets).toHaveLength(4);
    expect(sets[2]).toMatchObject({ symbol: B_CONTRACT, leverage: '7' });
    expect(sets[3]).toMatchObject({ symbol: A_CONTRACT, leverage: '5' });
  });

  it('reads the leverage back when the set reply carries none, and aborts on a mismatch', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    mockGateGet('/positions', { body: [], times: 5 });
    legBLeverage();
    mockGateGet('/rule/risk_limits', { body: [{ symbol: A_CONTRACT, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '50' }] }] });
    gate().get(/positions\/leverage/).reply(200, { [A_CONTRACT]: '10' });
    gate().get(/positions\/leverage/).reply(200, { [A_CONTRACT]: '20' });
    const sets: unknown[] = [];
    gate()
      .post('/api/v4/crossex/positions/leverage')
      .times(2)
      .reply(function (_uri, reqBody) {
        sets.push(reqBody);
        return [200, {}];
      });

    capReads();
    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: makerPayload({ leverage: { a: 50 } }),
    });

    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error.message).toMatch(new RegExp(`${A_CONTRACT}.*20x.*50x`));
    expect(w.store.listPairs()).toHaveLength(0);
    expect(sets).toHaveLength(2);
    expect(sets[1]).toMatchObject({ symbol: A_CONTRACT, leverage: '10' });
  });

  it('reads the leverage back when the set reply carries none, and creates the deal on a match', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    mockGateGet('/positions', { body: [], times: 5 });
    legBLeverage();
    mockGateGet('/rule/risk_limits', { body: [{ symbol: A_CONTRACT, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '50' }] }] });
    let reads = 0;
    gate()
      .get(/positions\/leverage/)
      .times(2)
      .reply(() => {
        reads += 1;
        return [200, { [A_CONTRACT]: reads === 1 ? '10' : '50' }];
      });
    gate().post('/api/v4/crossex/positions/leverage').reply(200, {});

    capReads();
    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: makerPayload({ leverage: { a: 50 } }),
    });

    expect(res.statusCode, res.body).toBe(202);
    expect(reads).toBe(2);
    expect(w.store.getPair('deal-000001')?.mode).toBe('OPENING');
  });

  // 50x to $1,000, then 10x to $5,000, which CrossEx never reaches. The deal
  // buys 0.152 at 2500 = $380.
  const tieredLimits = [
    {
      symbol: A_CONTRACT,
      tiers: [
        { max_risk_limit_value: '1000', leverage_max: '50' },
        { max_risk_limit_value: '5000', leverage_max: '10' },
      ],
    },
  ];

  it.each([50, 10])('refuses a deal that takes the position past its limit (%dx)', async (lev) => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    // Holding 0.3 long ($750): the deal takes it to $1,130. A lower leverage
    // does not raise the cap.
    mockGateGet('/positions', { body: [{ symbol: A_CONTRACT, position_qty: '0.3' }], times: 5 });
    mockGateGet('/rule/risk_limits', { body: tieredLimits });

    capReads();
    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: makerPayload({ leverage: { a: lev } }),
    });

    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error.message).toBe(
      `This deal takes ${A_CONTRACT} to $1,130, above its limit of $980 (2% under the CrossEx risk-limit cap). Nothing was sent.`,
    );
    expect(w.store.listPairs()).toHaveLength(0);
  });

  it('a close and reopen on the same contract near the cap is not counted as new size', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    mockGateGet('/positions', { body: [{ symbol: A_CONTRACT, position_qty: '0.38', mark_price: '2500' }], times: 5 });
    mockGateGet('/rule/risk_limits', { body: tieredLimits });

    capReads();
    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: makerPayload({
        a: { symbol: A_CONTRACT, side: 'SELL', reduceOnly: true },
        b: { symbol: A_CONTRACT, side: 'BUY' },
        pricePolicy: 'touch',
        repegBehindBp: 5,
      }),
    });

    expect(res.statusCode, res.body).toBe(202);
  });

  it('a deal that shrinks an opposite position stays under the cap', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    // Holding 0.3 short: buying 0.152 leaves 0.148 short ($370).
    mockGateGet('/positions', { body: [{ symbol: A_CONTRACT, position_qty: '-0.3' }], times: 5 });
    mockGateGet('/rule/risk_limits', { body: tieredLimits });
    gate().get(/positions\/leverage/).times(2).reply(200, { [A_CONTRACT]: '50' });
    gate().post('/api/v4/crossex/positions/leverage').reply(200, { symbol: A_CONTRACT, leverage: '50' });

    capReads();
    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: makerPayload({ leverage: { a: 50 } }),
    });

    expect(res.statusCode, res.body).toBe(202);
  });

  // The venue counts resting orders, so a deal still working counts too. Neither
  // deal sends a leverage: the cap is checked on every leg that grows a position.
  it('counts the unfilled part of a working deal on the same contract', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules(), times: 2 });
    mockGateGet('/accounts', { fixture: 'account.json', times: 2 });
    mockGateGet('/rule/risk_limits', { body: tieredLimits });
    capReads();
    const post = (id: string) =>
      app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload({ id, qty: '0.24' }) });

    expect((await post('deal-000001')).statusCode).toBe(202);
    const second = await post('deal-000002');

    expect(second.statusCode, second.body).toBe(400);
    expect(second.json().error.message).toBe(
      `This deal takes ${A_CONTRACT} to $1,200, above its limit of $980 (2% under the CrossEx risk-limit cap). Nothing was sent.`,
    );
    expect(w.store.listPairs()).toHaveLength(1);
  });

  it('counts an order resting on the contract that no deal placed', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    mockGateGet('/rule/risk_limits', { body: tieredLimits });
    // 0.2 BUY resting ($500) counts; the SELL and the reduce-only BUY do not.
    mockGateGet('/open_orders', {
      body: [
        { symbol: A_CONTRACT, text: 'web', side: 'BUY', qty: '0.2', executed_qty: '0', reduce_only: 'false' },
        { symbol: A_CONTRACT, text: 'web', side: 'SELL', qty: '5', executed_qty: '0', reduce_only: 'false' },
        { symbol: A_CONTRACT, text: 'web', side: 'BUY', qty: '5', executed_qty: '0', reduce_only: 'true' },
      ],
    });
    capReads();

    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: makerPayload({ qty: '0.24' }),
    });

    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error.message).toMatch(/to \$1,100, above its limit of \$980/);
  });

  it('lets a trade that shrinks a position above the cap through', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    mockGateGet('/rule/risk_limits', { body: tieredLimits });
    // Holding 0.6 long ($1,500, above the cap): selling 0.152 leaves $1,120.
    mockGateGet('/positions', { body: [{ symbol: A_CONTRACT, position_qty: '0.6' }], times: 5 });
    capReads();

    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: { id: 'deal-000001', a: { symbol: A_CONTRACT, side: 'SELL' }, qty: '0.152', execution: 'taker' },
    });

    expect(res.statusCode, res.body).toBe(202);
  });

  it('refuses when no price can size the check', async () => {
    const w = mkApp();
    app = w.app;
    w.venue.refPrices.delete(A_CONTRACT);
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    capReads();

    const res = await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload() });

    expect(res.statusCode, res.body).toBe(502);
    expect(res.json().error.message).toBe('No ETH price on Hyperliquid right now. Nothing was sent. Try again.');
    expect(w.store.listPairs()).toHaveLength(0);
  });

  describe('the check before an open', () => {
    const accountIn = (mode: string) => ({ ...fixture<Record<string, unknown>>('account.json'), position_mode: mode });

    async function send(payload: Record<string, unknown>, held: unknown[] = [], mode = 'SINGLE') {
      const w = mkApp();
      app = w.app;
      mockGateGet('/rule/symbols', { body: simRules() });
      mockGateGet('/accounts', { body: accountIn(mode), times: 5 });
      mockGateGet('/positions', { body: held, times: 5 });
      capReads();
      const res = await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload });
      return { res, sent: w.store.listPairs().length };
    }

    it('refuses a pair whose venues price the name more than 2% apart', async () => {
      books.OKX = { mid: 1100, qty: 1_000_000 };
      const { res, sent } = await send(makerPayload());
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error.message).toBe(
        'ETH is $2,500 on Hyperliquid but $1,100 on OKX. A pair needs both prices within 2%. Nothing was sent. Pick another venue.',
      );
      expect(sent).toBe(0);
    });

    it('refuses a leg the book cannot take within 2%, the hedge and the resting leg with a time to market', async () => {
      books.OKX = { mid: 2500, qty: 0.1 };
      const hedge = await send(makerPayload({ timeoutSec: null }));
      expect(hedge.res.json().error.message).toBe(
        'OKX has about $250 of ETH orders within 2% of the price, less than this order. Nothing was sent. Lower the size or use a TWAP.',
      );
      expect(hedge.sent).toBe(0);
      await app.close();

      books.OKX = { mid: 2500, qty: 100 };
      books.HYPERLIQUID = { mid: 2500, qty: 0.1 };
      const resting = await send(makerPayload());
      expect(resting.res.json().error.message).toMatch(/^Hyperliquid has about \$250 of ETH orders/);
      expect(resting.sent).toBe(0);
      await app.close();

      const never = await send(makerPayload({ timeoutSec: null }));
      expect(never.res.statusCode, never.res.body).toBe(202);
    });

    it('counts the orders past the first 100 levels', async () => {
      books.OKX = { mid: 2500, qty: 0.1, wideQty: 100 };
      const { res, sent } = await send(makerPayload());
      expect(res.statusCode, res.body).toBe(202);
      expect(sent).toBe(1);
    });

    it.each([
      ['passes in one-way mode', 'SINGLE', 202],
      ['is refused in hedge mode, where it opens new positions', 'DUAL', 400],
    ])('a pair opposite to what is held %s', async (_name, mode, status) => {
      books.OKX = { mid: 1100, qty: 0.1 };
      const held = [{ symbol: A_CONTRACT, position_qty: '-0.5' }, { symbol: B_CONTRACT, position_qty: '0.5' }];
      const { res, sent } = await send(makerPayload(), held, mode);
      expect(res.statusCode, res.body).toBe(status);
      expect(sent).toBe(status === 202 ? 1 : 0);
    });

    it('never refuses a reduce-only close', async () => {
      books.OKX = null;
      books.HYPERLIQUID = null;
      const { res } = await send(
        makerPayload({ a: { symbol: A_CONTRACT, side: 'SELL', reduceOnly: true }, b: { symbol: B_CONTRACT, side: 'BUY', reduceOnly: true } }),
        [{ symbol: A_CONTRACT, position_qty: '0.5' }, { symbol: B_CONTRACT, position_qty: '-0.5' }],
      );
      expect(res.statusCode, res.body).toBe(202);
    });
  });

  it('creates a reduce-only close deal validated against the live position', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules(), times: 2 });
    mockGateGet('/positions', {
      body: [{ symbol: A_CONTRACT, position_qty: '0.5', mark_price: '2500' }],
      times: 2,
    });
    // Wrong side → 400
    capReads();
    const bad = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: {
        id: 'close-000001',
        a: { symbol: A_CONTRACT, side: 'BUY', reduceOnly: true }, // long position closes with SELL
        qty: '0.1',
        execution: 'taker',
        clipBandPct: 0.5,
      },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.message).toMatch(/close side must be SELL/);

    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: {
        id: 'close-000001',
        a: { symbol: A_CONTRACT, side: 'SELL', reduceOnly: true },
        qty: '0.1',
        execution: 'taker',
        clipBandPct: 0.5,
      },
    });
    expect(res.statusCode, res.body).toBe(202);
    const pair = w.store.getPair('close-000001')!;
    expect(pair.mode).toBe('CONVERTING'); // taker deals clip from birth
    expect(pair.a.reduceOnly).toBe(true);
    expect(pair.clipBandBp).toBe(50);
    expect(pair.b).toBeNull();

    // The driven loop clips it closed with a reduce-only marketable LIMIT IOC at
    // ref·(1 − band) — the user's 0.5% slippage actually reaches the wire.
    // ref 2500, 50bp → 2487.5.
    await tickPair(w.loop, pair.id);
    const clip = [...w.venue.orders.values()][0];
    expect(clip.tif).toBe('ioc');
    expect(clip.price).toBe('2487.5');
    expect(clip.reduceOnly).toBe(true);
    await tickPair(w.loop, pair.id);
    expect(w.store.getPair(pair.id)!.mode).toBe('DONE');
  });

  it('creates a maker + hedge close, and refuses a second close on a leg it is still closing', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules(), times: 6 });
    mockGateGet('/positions', {
      body: [
        { symbol: A_CONTRACT, position_qty: '0.5', mark_price: '2500' },
        { symbol: B_CONTRACT, position_qty: '-0.5', mark_price: '2500' },
      ],
      times: 6,
    });
    capReads();
    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: {
        id: 'mclose-000001',
        a: { symbol: A_CONTRACT, side: 'SELL', reduceOnly: true },
        b: { symbol: B_CONTRACT, side: 'BUY', reduceOnly: true },
        qty: '0.2',
        execution: 'maker',
        price: '2500',
        pricePolicy: 'touch',
        timeoutSec: 300,
        clipBandPct: 0.5,
        maxClip: '0.1',
      },
    });
    expect(res.statusCode, res.body).toBe(202);
    const pair = w.store.getPair('mclose-000001')!;
    expect(pair.mode).toBe('OPENING');
    expect(pair.a.reduceOnly && pair.b?.reduceOnly).toBe(true);
    expect(pair.clipBandBp).toBe(50);
    expect(pair.maxClip).toBe('0.1');

    // The single-leg close of B while the maker close still rests: refused.
    const second = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: {
        id: 'close-000002',
        a: { symbol: B_CONTRACT, side: 'BUY', reduceOnly: true },
        qty: '0.1',
        execution: 'taker',
        clipBandPct: 0.5,
      },
    });
    expect(second.statusCode, second.body).toBe(409);
    expect(second.json().error.message).toMatch(new RegExp(`A close on ${B_CONTRACT} is still running`));
    expect(w.store.getPair('close-000002')).toBeNull();

    // Once the first close is done, the same close goes through.
    w.store.updatePair('mclose-000001', { mode: 'DONE' });
    const third = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: {
        id: 'close-000003',
        a: { symbol: B_CONTRACT, side: 'BUY', reduceOnly: true },
        qty: '0.1',
        execution: 'taker',
        clipBandPct: 0.5,
      },
    });
    expect(third.statusCode, third.body).toBe(202);
  });
});

describe('deal window fee', () => {
  const feeWire = [
    { exchange_type: 'HYPERLIQUID', future_maker_fee: '0.00015', future_taker_fee: '0.00028', special_fee_list: [] },
    { exchange_type: 'OKX', future_maker_fee: '0.0002', future_taker_fee: '0.0005', special_fee_list: [] },
  ];

  async function filledDeal(trades: unknown[]) {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    mockGateGet('/fee', { body: feeWire }).persist();
    mockGateGet('/history_trades', { body: trades }).persist();
    capReads();
    await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload() });
    await tickPair(w.loop, 'deal-000001');
    w.store.updateOrder('deal-000001', 'A', 1, { venueOrderId: 'v1', cumQty: '0.1', avgFillPrice: '2500' });
    return w;
  }

  it('counts an unread fill at the account rate, not the flat default', async () => {
    await filledDeal([]);
    const res = await app.inject({ method: 'GET', url: '/api/deals/deal-000001', headers: HOST });
    const fees = res.json().data.fees;
    expect(fees.readUsd).toBe(0);
    expect(fees.estUsd).toBeCloseTo(0.1 * 2500 * 0.00015, 10);
    expect(fees.est).toBe(true);
  });

  it('replaces the estimate with the fee Gate charged', async () => {
    await filledDeal([{ order_id: 'v1', qty: '0.1', fee: '-0.07', fee_coin: 'USDT' }]);
    const res = await app.inject({ method: 'GET', url: '/api/deals/deal-000001', headers: HOST });
    const fees = res.json().data.fees;
    expect(fees.readUsd).toBeCloseTo(0.07, 10);
    expect(fees.estUsd).toBe(0);
    expect(fees.est).toBe(false);
  });

  it('returns the estimate inside the deadline when the trade read hangs, then skips the read on the next poll', async () => {
    let reads = 0;
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    mockGateGet('/fee', { body: feeWire }).persist();
    gate()
      .get((uri) => uri.includes('/history_trades'))
      .query(true)
      .delay(8000)
      .reply(200, () => {
        reads += 1;
        return [];
      })
      .persist();
    capReads();
    await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload() });
    await tickPair(w.loop, 'deal-000001');
    w.store.updateOrder('deal-000001', 'A', 1, { venueOrderId: 'v1', cumQty: '0.1', avgFillPrice: '2500' });
    const started = Date.now();
    const first = await app.inject({ method: 'GET', url: '/api/deals/deal-000001', headers: HOST });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(first.json().data.fees.est).toBe(true);
    expect(first.json().data.fees.estUsd).toBeCloseTo(0.1 * 2500 * 0.00015, 10);
    const readsAfterFirst = reads;
    const again = Date.now();
    const second = await app.inject({ method: 'GET', url: '/api/deals/deal-000001', headers: HOST });
    expect(Date.now() - again).toBeLessThan(500);
    expect(second.json().data.fees.est).toBe(true);
    expect(reads).toBe(readsAfterFirst);
  });

  it('answers inside the deadline when the account fee read hangs, then skips it on the next poll', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    gate()
      .get((uri) => uri.includes('/history_trades'))
      .query(true)
      .reply(200, [])
      .persist();
    capReads();
    await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload() });
    await tickPair(w.loop, 'deal-000001');
    w.store.updateOrder('deal-000001', 'A', 1, { venueOrderId: 'v1', cumQty: '0.1', avgFillPrice: '2500' });
    gate()
      .get((uri) => uri.endsWith('/fee'))
      .query(true)
      .delay(8000)
      .reply(200, feeWire)
      .persist();
    const started = Date.now();
    const first = await app.inject({ method: 'GET', url: '/api/deals/deal-000001', headers: HOST });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(first.statusCode).toBe(200);
    const again = Date.now();
    const second = await app.inject({ method: 'GET', url: '/api/deals/deal-000001', headers: HOST });
    expect(Date.now() - again).toBeLessThan(500);
    expect(second.statusCode).toBe(200);
  });
});

describe('deal commands + alerts', () => {
  async function mkWorking(): Promise<ReturnType<typeof mkApp> & { id: string }> {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    capReads();
    await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload() });
    await tickPair(w.loop, 'deal-000001'); // maker resting
    return { ...w, id: 'deal-000001' };
  }

  it('convert flips OPENING → CONVERTING; 400 on unknown/settled deals', async () => {
    const w = await mkWorking();
    const res = await app.inject({ method: 'POST', url: `/api/deals/${w.id}/convert`, headers: HOST });
    expect(res.statusCode).toBe(200);
    expect(w.store.getPair(w.id)!.mode).toBe('CONVERTING');
    const again = await app.inject({ method: 'POST', url: `/api/deals/${w.id}/convert`, headers: HOST });
    expect(again.statusCode).toBe(400);
    const unknown = await app.inject({ method: 'POST', url: '/api/deals/nope-1/convert', headers: HOST });
    expect(unknown.statusCode).toBe(400);
  });

  it('repeg updates the price intent from the best price when no price is given and re-peg is on', async () => {
    const w = await mkWorking();
    w.venue.bestA = '2499';
    w.venue.touchA = '2498';
    const res = await app.inject({ method: 'POST', url: `/api/deals/${w.id}/repeg`, headers: HOST, payload: {} });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.price).toBe('2499');
    expect(w.store.getPair(w.id)!.limitPrice).toBe('2499');
    w.venue.bestA = null;
    const down = await app.inject({ method: 'POST', url: `/api/deals/${w.id}/repeg`, headers: HOST, payload: {} });
    expect(down.statusCode).toBe(400);
  });

  it('repeg with re-peg off reads the touch, and a missing book is refused', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    capReads();
    await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload({ repegBehindBp: null }) });
    await tickPair(w.loop, 'deal-000001');
    w.venue.bestA = '2499';
    w.venue.touchA = '2498';
    const res = await app.inject({ method: 'POST', url: '/api/deals/deal-000001/repeg', headers: HOST, payload: {} });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.price).toBe('2498');
    expect(w.store.getPair('deal-000001')!.repegBehindBp).toBeNull();
    w.venue.touchA = null;
    const down = await app.inject({ method: 'POST', url: '/api/deals/deal-000001/repeg', headers: HOST, payload: {} });
    expect(down.statusCode).toBe(400);
    expect(down.json().error.message).toMatch(/book unavailable/);
  });

  // A pair ticket's maker leg is pricePolicy 'touch', and decide() re-derives
  // the placement price from `ctx.touchA ?? limitPrice` every time. So writing
  // the user's price without pinning the policy meant the route returned 200
  // echoing their number while the engine re-placed at whatever the market had
  // moved to — intermittently, because it IS honored when the book is down.
  it('an explicit re-peg price is honored, not overwritten by the live touch', async () => {
    const w = await mkWorking();
    w.store.updatePair(w.id, { pricePolicy: 'touch' });
    w.venue.touchA = '2505'; // market ran away from the user

    const res = await app.inject({
      method: 'POST',
      url: `/api/deals/${w.id}/repeg`,
      headers: HOST,
      payload: { price: '2470' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.price).toBe('2470');

    const pinned = w.store.getPair(w.id)!;
    expect(pinned.limitPrice).toBe('2470');
    expect(pinned.pricePolicy).toBe('fixed'); // the user took manual control

    // Drive the loop: the maker is cancelled and re-placed AT THE USER'S PRICE.
    for (let i = 0; i < 6; i++) {
      await tickPair(w.loop, w.id);
      w.clock.advance(1000);
    }
    const resting = w.venue.liveOrder(A_CONTRACT);
    expect(resting?.price).toBe('2470'); // not 2505
  });

  it('re-peg to touch restores book tracking on a pinned deal', async () => {
    const w = await mkWorking();
    w.store.updatePair(w.id, { pricePolicy: 'fixed', limitPrice: '2470' });
    w.venue.bestA = '2499';
    const res = await app.inject({ method: 'POST', url: `/api/deals/${w.id}/repeg`, headers: HOST, payload: {} });
    expect(res.statusCode).toBe(200);
    const pair = w.store.getPair(w.id)!;
    expect(pair.limitPrice).toBe('2499');
    expect(pair.pricePolicy).toBe('touch');
  });

  it('rejects a non-numeric re-peg price instead of writing it as the intent', async () => {
    const w = await mkWorking();
    const before = w.store.getPair(w.id)!.limitPrice;
    for (const price of ['abc', '0', '-5']) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/deals/${w.id}/repeg`,
        headers: HOST,
        payload: { price },
      });
      expect(res.statusCode, price).toBe(400);
    }
    expect(w.store.getPair(w.id)!.limitPrice).toBe(before);
  });

  // A BUY re-peg snaps DOWN to the tick, so a price under one tick became "0",
  // slipped past the empty-price check and was pinned as the maker price.
  it('rejects a re-peg price below one tick instead of pinning 0', async () => {
    const w = await mkWorking();
    const before = w.store.getPair(w.id)!;
    const res = await app.inject({
      method: 'POST',
      url: `/api/deals/${w.id}/repeg`,
      headers: HOST,
      payload: { price: '0.004' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/below one tick \(0\.01\)/);
    const after = w.store.getPair(w.id)!;
    expect(after.limitPrice).toBe(before.limitPrice);
    expect(after.pricePolicy).toBe(before.pricePolicy);
  });

  it('stop → STOPPING → honest partial DONE via the driven loop', async () => {
    const w = await mkWorking();
    w.venue.fill(w.venue.liveOrder(A_CONTRACT)!.clientText, '0.05');
    const res = await app.inject({ method: 'POST', url: `/api/deals/${w.id}/stop`, headers: HOST });
    expect(res.statusCode).toBe(200);
    for (let i = 0; i < 6; i++) {
      await tickPair(w.loop, w.id);
      w.clock.advance(1000);
    }
    const view = (await app.inject({ method: 'GET', url: `/api/deals/${w.id}`, headers: HOST })).json().data;
    expect(view.pair.mode).toBe('DONE');
    const report = JSON.parse(view.pair.reportJson);
    expect(report.aFilled).toBe('0.05');
    expect(report.bFilled).toBe('0.05'); // the fill was hedged, remainder relinquished
  });

  it('alerts surface over the API and ack works', async () => {
    const w = await mkWorking();
    w.store.alert('error', w.id, 'test standing alert', Date.now());
    const list = (await app.inject({ method: 'GET', url: '/api/alerts?unacked=1', headers: HOST })).json().data;
    expect(list).toHaveLength(1);
    const ack = await app.inject({ method: 'POST', url: `/api/alerts/${list[0].id}/ack`, headers: HOST });
    expect(ack.statusCode).toBe(200);
    const after = (await app.inject({ method: 'GET', url: '/api/alerts?unacked=1', headers: HOST })).json().data;
    expect(after).toHaveLength(0);
  });

  it('GET /api/deals?active=1 lists only working deals', async () => {
    const w = await mkWorking();
    const active = (await app.inject({ method: 'GET', url: '/api/deals?active=1', headers: HOST })).json().data;
    expect(active).toHaveLength(1);
    w.store.updatePair(w.id, { mode: 'DONE' });
    const after = (await app.inject({ method: 'GET', url: '/api/deals?active=1', headers: HOST })).json().data;
    expect(after).toHaveLength(0);
  });

  const getView = async (id: string) => (await app.inject({ method: 'GET', url: `/api/deals/${id}`, headers: HOST })).json().data;

  async function partHedged(): Promise<ReturnType<typeof mkApp> & { id: string }> {
    const w = await mkWorking();
    w.venue.fill(w.venue.liveOrder(A_CONTRACT)!.clientText, '0.05');
    for (let i = 0; i < 4; i++) {
      await tickPair(w.loop, w.id);
      w.clock.advance(1000);
    }
    return w;
  }

  it('the deal view counts the fee of every fill so far', async () => {
    const w = await partHedged();
    const view = await getView(w.id);
    const orders = w.store.listOrders(w.id);
    const expected = orders.reduce((sum, o) => sum + (Number(o.cumQty) * Number(o.avgFillPrice) * (o.kind === 'maker' ? 2 : 5)) / 10_000, 0);
    expect(expected).toBeGreaterThan(0);
    expect(view.fees.readUsd).toBe(0);
    expect(view.fees.est).toBe(true);
    expect(view.fees.estUsd).toBeCloseTo(expected, 10);
  });

  it('the deal view gives the taker leg its average price while the deal runs', async () => {
    const w = await partHedged();
    const view = await getView(w.id);
    expect(view.pair.mode).toBe('OPENING');
    expect(view.projection.bFilled).toBe('0.05');
    expect(view.avgPrice.b).not.toBeNull();
    expect(view.avgPrice).toEqual({ a: w.store.avgFillPrice(w.id, 'A'), b: w.store.avgFillPrice(w.id, 'B') });
    expect(view.endedAt).toBeNull();
  });

  it('the deal view gives the end time once the deal is done', async () => {
    const w = await partHedged();
    await app.inject({ method: 'POST', url: `/api/deals/${w.id}/stop`, headers: HOST });
    for (let i = 0; i < 6; i++) {
      await tickPair(w.loop, w.id);
      w.clock.advance(1000);
    }
    const view = await getView(w.id);
    expect(view.pair.mode).toBe('DONE');
    const last = Math.max(...w.store.listOrders(w.id).map((o) => o.resolvedAt ?? 0));
    expect(last).toBeGreaterThan(view.pair.createdAt);
    expect(view.endedAt).toBe(last);
  });
});

describe('TWAP children, Taker after, maker leg and re-peg', () => {
  const twapJob = (intervalSec: number, repegBehindBp: 2 | 5 | 10 | null = 5) =>
    newTwapJob(
      {
        userId: null,
        deal: { a: { symbol: A_CONTRACT, side: 'BUY' }, b: { symbol: B_CONTRACT, side: 'SELL' }, execution: 'maker', totalQty: '1.824', coin: 'ETH', rules: [] },
        plan: { slices: 12, sliceQty: '0.152', lastQty: '0.152', intervalSec, durationSec: intervalSec * 12, takerAfterSec: Math.floor(intervalSec * 0.8) },
        makerLeg: 'a',
        repegBehindBp,
        takerAfterSec: Math.floor(intervalSec * 0.8),
        clientId: 'client-1',
      },
      Date.now(),
    );

  async function mkTwapApp(intervalSec: number) {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'rebalance-'));
    const jobs = new JobFile(dataDir);
    const twaps = new TwapStore(dataDir);
    const store = new Store(':memory:');
    const venue = new FakeVenue();
    const clock = new VirtualClock();
    app = makeTestApp({ engine: { store, venue, clock }, rebalance: { jobs }, twaps: { jobs: twaps } });
    await app.ready();
    const job = twapJob(intervalSec);
    twaps.write(job);
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    capReads();
    return { store, venue, clock, job, loop: { store, venue, clock } as LoopDeps };
  }

  const post = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload(payload) });

  it('child deadline over 80% of its interval', async () => {
    const t = await mkTwapApp(720);
    const res = await post({ id: `${t.job.id}-s1-1`, timeoutSec: 600 });
    expect(res.statusCode, res.body).toBe(400);
    expect(t.store.getPair(`${t.job.id}-s1-1`)).toBeNull();
    const ok = await post({ id: `${t.job.id}-s1-2`, timeoutSec: 576 });
    expect(ok.statusCode, ok.body).toBe(202);
  });

  it('single leg child gets a deadline', async () => {
    const t = await mkTwapApp(300);
    const id = `${t.job.id}-s1-1`;
    const res = await post({ id, b: null, timeoutSec: 240 });
    expect(res.statusCode, res.body).toBe(202);
    expect(t.store.getPair(id)!.deadlineAt).toBe(t.clock.now() + 240_000);
  });

  const plainApp = () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    capReads();
    return w;
  };

  it('custom taker after', async () => {
    const w = plainApp();
    const res = await post({ timeoutSec: 1800 });
    expect(res.statusCode, res.body).toBe(202);
    expect(w.store.getPair('deal-000001')!.deadlineAt).toBe(w.clock.now() + 1_800_000);
  });

  it.each([90_000, 20])('taker after %d is refused', async (timeoutSec) => {
    const w = plainApp();
    const res = await post({ timeoutSec });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error.message).toBe('Taker after must be 30s to 24h.');
    expect(w.store.getPair('deal-000001')).toBeNull();
  });

  it('maker leg b', async () => {
    const w = plainApp();
    const res = await post({ makerLeg: 'b' });
    expect(res.statusCode, res.body).toBe(202);
    const pair = w.store.getPair('deal-000001')!;
    expect(pair.a.contract).toBe(B_CONTRACT);
    expect(pair.a.side).toBe('SELL');
    expect(pair.b!.contract).toBe(A_CONTRACT);
    expect(pair.b!.side).toBe('BUY');
  });

  async function restingChild() {
    const t = await mkTwapApp(720);
    const id = `${t.job.id}-s1-1`;
    const res = await post({ id, pricePolicy: 'touch', repegBehindBp: 5 });
    expect(res.statusCode, res.body).toBe(202);
    await tickPair(t.loop, id);
    return { ...t, id };
  }

  it('repeg to price turns auto off', async () => {
    const t = await restingChild();
    const res = await app.inject({ method: 'POST', url: `/api/deals/${t.id}/repeg`, headers: HOST, payload: { price: '1729.50' } });
    expect(res.statusCode, res.body).toBe(200);
    const pair = t.store.getPair(t.id)!;
    expect(pair.limitPrice).toBe('1729.5');
    expect(pair.pricePolicy).toBe('fixed');
    expect(pair.repegBehindBp).toBeNull();
  });

  it('repeg to touch turns auto back on', async () => {
    const t = await restingChild();
    await app.inject({ method: 'POST', url: `/api/deals/${t.id}/repeg`, headers: HOST, payload: { price: '2470' } });
    expect(t.store.getPair(t.id)!.repegBehindBp).toBeNull();
    t.venue.touchA = '2499';
    const res = await app.inject({ method: 'POST', url: `/api/deals/${t.id}/repeg`, headers: HOST, payload: {} });
    expect(res.statusCode, res.body).toBe(200);
    const pair = t.store.getPair(t.id)!;
    expect(pair.pricePolicy).toBe('touch');
    expect(pair.repegBehindBp).toBe(5);
  });

  it('repeg to touch on a plain deal turns auto back on at its own value', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    capReads();
    const created = await post({ pricePolicy: 'touch', repegBehindBp: 10 });
    expect(created.statusCode, created.body).toBe(202);
    await tickPair(w.loop, 'deal-000001');
    const typed = await app.inject({ method: 'POST', url: '/api/deals/deal-000001/repeg', headers: HOST, payload: { price: '2470' } });
    expect(typed.statusCode, typed.body).toBe(200);
    expect(w.store.getPair('deal-000001')!.repegBehindBp).toBeNull();
    w.venue.touchA = '2499';
    const res = await app.inject({ method: 'POST', url: '/api/deals/deal-000001/repeg', headers: HOST, payload: {} });
    expect(res.statusCode, res.body).toBe(200);
    const pair = w.store.getPair('deal-000001')!;
    expect(pair.pricePolicy).toBe('touch');
    expect(pair.repegBehindBp).toBe(10);
    expect(pair.repegAutoBp).toBe(10);
  });

  it('re-peg to best replies with the price the engine rests at, and keeps a maker already there', async () => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    capReads();
    w.venue.touchA = '2499';
    w.venue.bestA = '2500';
    const created = await post({ pricePolicy: 'touch', repegBehindBp: 10 });
    expect(created.statusCode, created.body).toBe(202);
    await tickPair(w.loop, 'deal-000001');
    const maker = w.venue.liveOrder(A_CONTRACT)!;
    expect(maker.price).toBe('2500');

    const res = await app.inject({ method: 'POST', url: '/api/deals/deal-000001/repeg', headers: HOST, payload: {} });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.price).toBe('2500');
    for (let i = 0; i < 4; i++) {
      await tickPair(w.loop, 'deal-000001');
      w.clock.advance(1000);
    }
    expect(w.venue.liveOrder(A_CONTRACT)?.clientText).toBe(maker.clientText);
  });
});

describe('money paths at every size', () => {
  const RUNGS: Array<{ usd: number; qty: string; filled: string; rest: string }> = [
    { usd: 50, qty: '0.021', filled: '0.008', rest: '0.013' },
    { usd: 5_000, qty: '2.003', filled: '0.801', rest: '1.202' },
    { usd: 100_000, qty: '40.007', filled: '16.002', rest: '24.005' },
    { usd: 1_000_000, qty: '400.009', filled: '160.003', rest: '240.006' },
    { usd: 6_000_000, qty: '2400.011', filled: '960.004', rest: '1440.007' },
  ];
  const plainDecimal = /^\d+(\.\d+)?$/;
  const onLot = (qty: string) => Number.isInteger(Math.round(Number(qty) * 1000)) && /^\d+(\.\d{1,3})?$/.test(qty);

  async function drive(w: { loop: LoopDeps; clock: VirtualClock }, id: string, ticks: number): Promise<void> {
    for (let i = 0; i < ticks; i++) {
      await tickPair(w.loop, id);
      w.clock.advance(1000);
    }
  }

  async function twapApp() {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'rebalance-'));
    const jobs = new TwapStore(dataDir);
    const w = mkApp();
    await w.app.close();
    const sleep = () => new Promise<void>((resolve) => setTimeout(resolve, 1));
    app = makeTestApp({ engine: { store: w.store, venue: w.venue, clock: w.clock }, rebalance: { jobs: new JobFile(dataDir), sleep }, twaps: { jobs, sleep } });
    await app.ready();
    const job = newTwapJob(
      {
        userId: null,
        deal: { a: { symbol: A_CONTRACT, side: 'BUY' }, b: { symbol: B_CONTRACT, side: 'SELL' }, execution: 'maker', totalQty: '7200', coin: 'ETH', rules: [] },
        plan: { slices: 12, sliceQty: '600', lastQty: '600', intervalSec: 720, durationSec: 8640, takerAfterSec: 576 },
        makerLeg: 'a',
        repegBehindBp: 5,
        takerAfterSec: 576,
        clientId: 'client-money',
      },
      Date.now(),
    );
    jobs.write(job);
    return { ...w, job, jobs };
  }

  it.each(RUNGS)('market now closes the rest at every rung ($usd)', async ({ qty, filled, rest }) => {
    const w = mkApp();
    app = w.app;
    mockGateGet('/rule/symbols', { body: simRules() });
    mockGateGet('/accounts', { fixture: 'account.json' });
    capReads();
    const res = await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload({ qty }) });
    expect(res.statusCode, res.body).toBe(202);
    await tickPair(w.loop, 'deal-000001');
    w.venue.fill(w.venue.liveOrder(A_CONTRACT)!.clientText, filled);
    await drive(w, 'deal-000001', 4);

    const now = await app.inject({ method: 'POST', url: '/api/deals/deal-000001/convert', headers: HOST });
    expect(now.statusCode, now.body).toBe(200);
    await drive(w, 'deal-000001', 12);

    const orders = w.store.listOrders('deal-000001');
    const clips = orders.filter((o) => o.leg === 'A' && o.kind === 'taker');
    expect(clips).toHaveLength(1);
    expect(clips[0].qty).toBe(rest);
    expect(clips[0].qty).toMatch(plainDecimal);
    expect(onLot(clips[0].qty)).toBe(true);
    for (const o of orders) expect(o.qty).toMatch(plainDecimal);
    const view = (await app.inject({ method: 'GET', url: '/api/deals/deal-000001', headers: HOST })).json().data;
    expect(view.pair.mode).toBe('DONE');
    expect(view.projection.aFilled).toBe(qty);
    expect(view.projection.bFilled).toBe(qty);
  });

  it('market step respects the rule max market size', async () => {
    const w = mkApp();
    app = w.app;
    const withCap = (cap: string, symbol: string) =>
      (simRules() as Array<Record<string, unknown>>).map((r) => (r.symbol === symbol ? { ...r, max_market_size: cap } : r));
    for (const symbol of [A_CONTRACT, B_CONTRACT]) {
      mockGateGet('/rule/symbols', { body: withCap('0.1', symbol) });
      capReads();
      const res = await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload({ qty: '0.35' }) });
      expect(res.statusCode, symbol).toBe(400);
      expect(res.json().error.message, symbol).toBe(`Size 0.35 is above ${symbol}'s largest market order (0.1). Lower the size.`);
    }
    expect(w.store.listPairs()).toHaveLength(0);
    expect(w.venue.createCalls).toHaveLength(0);

    const atCap = (simRules() as Array<Record<string, unknown>>).map((r) => ({ ...r, max_market_size: '0.35' }));
    mockGateGet('/rule/symbols', { body: atCap });
    mockGateGet('/accounts', { fixture: 'account.json' });
    capReads();
    const ok = await app.inject({ method: 'POST', url: '/api/deals', headers: HOST, payload: makerPayload({ qty: '0.35' }) });
    expect(ok.statusCode, ok.body).toBe(202);
    await tickPair(w.loop, 'deal-000001');
    w.venue.fill(w.venue.liveOrder(A_CONTRACT)!.clientText, '0.1');
    await drive(w, 'deal-000001', 4);
    await app.inject({ method: 'POST', url: '/api/deals/deal-000001/convert', headers: HOST });
    await drive(w, 'deal-000001', 12);
    const takers = w.store.listOrders('deal-000001').filter((o) => o.kind === 'taker');
    for (const o of takers) expect(Number(o.qty)).toBeLessThanOrEqual(0.35);
    expect(takers.find((o) => o.leg === 'A')?.qty).toBe('0.25');
    expect(w.store.getPair('deal-000001')!.mode).toBe('DONE');
  });

  it('hedge refused at a lower leverage tier halts as hedge-margin', async () => {
    const t = await twapApp();
    const tiers = (symbol: string) => ({
      symbol,
      tiers: [
        { max_risk_limit_value: '1200000', leverage_max: '25' },
        { max_risk_limit_value: '3000000', leverage_max: '10' },
      ],
    });
    gate().get('/api/v4/crossex/rule/risk_limits').query(true).times(20).reply(200, [tiers(A_CONTRACT), tiers(B_CONTRACT)]);
    mockGateGet('/rule/symbols', { body: simRules(), times: 4 });
    mockGateGet('/accounts', { fixture: 'account.json', times: 4 });
    let held: Array<Record<string, string>> = [];
    gate().get('/api/v4/crossex/positions').query(true).times(20).reply(200, () => held);
    capReads();
    const id = `${t.job.id}-s1-1`;
    const child = (qty: string) =>
      app.inject({
        method: 'POST',
        url: '/api/deals',
        headers: HOST,
        payload: makerPayload({ id, qty, pricePolicy: 'touch', repegBehindBp: 5, timeoutSec: 576 }),
      });
    const past = await child('600');
    expect(past.statusCode, past.body).toBe(400);
    expect(past.json().error.category).toBe('leverage');
    expect(t.store.getPair(id)).toBeNull();
    expect(t.venue.createCalls).toHaveLength(0);

    const res = await child('460');
    expect(res.statusCode, res.body).toBe(202);
    await tickPair(t.loop, id);
    const maker = t.venue.liveOrder(A_CONTRACT)!;
    t.venue.fill(maker.clientText, '460');
    t.venue.nextCreate = Array.from({ length: 50 }, () => 'reject:INSUFFICIENT_MARGIN');
    for (let i = 0; i < 30 && t.store.getPair(id)!.mode !== 'HALTED'; i++) await drive(t, id, 1);

    const halted = t.store.getPair(id)!;
    expect(halted.mode).toBe('HALTED');
    expect(halted.haltKind).toBe('hedge-margin');
    const orders = t.store.listOrders(id);
    expect(orders.filter((o) => o.leg === 'A').reduce((s, o) => s + Number(o.cumQty), 0)).toBe(460);
    const hedgesAtHalt = orders.filter((o) => o.leg === 'B').length;
    expect(hedgesAtHalt).toBe(TUNING.HEDGE_REJECT_HALT);

    t.venue.nextCreate = ['unknown-delivered'];
    t.venue.nextIocFill = [0.5];
    const inDoubt = () => t.store.listOrders(id).some((o) => o.leg === 'B' && o.state === 'PENDING');
    for (let i = 0; i < 10 && !inDoubt(); i++) await drive(t, id, 1);
    expect(inDoubt()).toBe(true);
    expect(t.store.getPair(id)!.mode).toBe('HALTED');
    const hedgesAtUnwind = t.store.listOrders(id).filter((o) => o.leg === 'B').length;

    held = [{ symbol: A_CONTRACT, position_qty: '460', mark_price: '2500' }];
    t.jobs.write({ ...t.job, status: 'halted', haltKind: 'hedge-margin', haltReason: 'Hedge refused for margin.', twap: { ...t.job.twap!, sliceIndex: 1 } });
    const reversalId = `${t.job.id}-f1`;
    let fixed = false;
    const fix = app
      .inject({ method: 'POST', url: `/api/twap/${t.job.id}/fix`, headers: HOST, payload: { action: 'unwind' } })
      .finally(() => {
        fixed = true;
      });
    const hedgeHeld = () => t.store.getPair(id)!.hedgeNotBefore > t.clock.now() + 86_400_000;
    for (let i = 0; i < 200 && !fixed && !hedgeHeld(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(hedgeHeld()).toBe(true);
    expect(inDoubt()).toBe(true);
    for (let i = 0; i < 200 && !fixed; i++) {
      await tickPair(t.loop, id);
      await tickPair(t.loop, reversalId);
      t.clock.advance(1000);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const unwound = await fix;
    expect(unwound.statusCode, unwound.body).toBe(200);
    await drive(t, id, 30);

    const cumOf = (pairId: string, leg: 'A' | 'B') =>
      t.store.listOrders(pairId).filter((o) => o.leg === leg).reduce((s, o) => s + Number(o.cumQty), 0);
    expect(t.store.listOrders(id).filter((o) => o.leg === 'B')).toHaveLength(hedgesAtUnwind);
    expect(t.store.listOrders(id).every((o) => o.state === 'CLOSED' || o.state === 'DEAD')).toBe(true);
    expect(t.store.getPair(id)!.mode).toBe('DONE');
    const hedged = cumOf(id, 'B');
    expect(hedged).toBeGreaterThan(0);
    expect(t.store.getPair(reversalId)!.mode).toBe('DONE');
    expect(cumOf(id, 'A') - cumOf(reversalId, 'A')).toBeCloseTo(hedged, 9);
  });

  it.each(RUNGS)('reopen on the same contract cancels the rest first at every rung ($usd)', async ({ qty, filled }) => {
    const t = await twapApp();
    mockGateGet('/rule/symbols', { body: simRules(), times: 2 });
    mockGateGet('/positions', { body: [{ symbol: A_CONTRACT, position_qty: qty, mark_price: '2500' }], times: 4 });
    mockGateGet('/accounts', { fixture: 'account.json' });
    capReads();
    const events: string[] = [];
    const create = t.venue.create.bind(t.venue);
    const cancel = t.venue.cancel.bind(t.venue);
    t.venue.create = async (req) => {
      events.push(`create ${req.clientText}`);
      return create(req);
    };
    t.venue.cancel = async (ref) => {
      events.push(`cancel ${ref.clientText}`);
      return cancel(ref);
    };
    const id = `${t.job.id}-s1-1`;
    const res = await app.inject({
      method: 'POST',
      url: '/api/deals',
      headers: HOST,
      payload: makerPayload({
        id,
        a: { symbol: A_CONTRACT, side: 'SELL', reduceOnly: true },
        b: { symbol: A_CONTRACT, side: 'BUY' },
        qty,
        pricePolicy: 'touch',
        repegBehindBp: 5,
        timeoutSec: 300,
      }),
    });
    expect(res.statusCode, res.body).toBe(202);
    await tickPair(t.loop, id);
    const close = t.venue.liveOrder(A_CONTRACT)!;
    expect(close.tif).toBe('poc');
    expect(close.reduceOnly).toBe(true);
    t.venue.fill(close.clientText, filled);
    await drive(t, id, 4);

    const reopen = t.store.listOrders(id).find((o) => o.leg === 'B');
    expect(reopen).toBeDefined();
    const cancelAt = events.indexOf(`cancel ${close.clientText}`);
    const reopenAt = events.indexOf(`create ${reopen!.clientId}`);
    expect(cancelAt).toBeGreaterThanOrEqual(0);
    expect(cancelAt).toBeLessThan(reopenAt);
    const closed = t.store.listOrders(id).find((o) => o.clientId === close.clientText)!;
    expect(closed.cumQty).toBe(filled);
    expect(reopen!.qty).toBe(closed.cumQty);
    expect(reopen!.qty).toMatch(plainDecimal);
  });
});
