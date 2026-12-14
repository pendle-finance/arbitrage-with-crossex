import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '../../src/engine/db';
import type { PairRow } from '../../src/engine/types';
import { JobFile, newTransferJob, TransferFile, type Job, type TransferJob } from '../../src/server/rebalanceJob';
import { maskFreeText } from '../../src/server/sharing/mask';
import type { TwapJob } from '../../src/server/twap/twapJob';
import Fastify from 'fastify';
import { sharingHook, sharingRequestStart } from '../../src/server/routes/sharing';
import { borosEvent, borosPreviewEvent, commandAcceptedEvent, refusedSendEvent, type BorosMarketLookup } from '../../src/server/sharing/borosEvents';
import { ATTEMPTS_PER_RUN, baselineCursor, diffRecords, pageEvent, parsePageEvent, type RunLinks } from '../../src/server/sharing/events';
import { appStartEvents, createSharingService, type SharingLogin, type SharingService } from '../../src/server/sharing/service';
import { buildSnapshot } from '../../src/server/sharing/snapshot';
import type { SharingEvent } from '../../src/server/sharing/types';
import { TelegramStatus } from '../../src/server/telegram/status';
import { HOST, makeTestApp } from './helpers/gate-nock';

const WALLET = '0x1111111111111111111111111111111111111111';
const SUBMIT = 'sb-0b6f9a4e-2c1d-4f3a-9e8b-7a6c5d4e3f21';
const OTHER_SUBMIT = 'sb-1c7a0b5f-3d2e-4a4b-8f9c-8b7d6e5f4a32';
const MATURITY = 1_798_156_800;

let dataDir: string;
let login: SharingLogin;
let services: SharingService[] = [];

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(tmpdir(), 'sharing-track-'));
  login = { wallet: WALLET, root: WALLET, agentPrivateKey: generatePrivateKey() };
});

afterEach(() => {
  for (const s of services) s.stop();
  services = [];
});

function makeService(store?: Store) {
  const status = new TelegramStatus();
  status.setSynced(Date.now(), { liquidation: true, interest: true, maturity: true, rollover: true }, WALLET);
  const service = createSharingService({
    dataDir,
    status,
    readSnapshot: async () =>
      buildSnapshot({
        now: Date.now(),
        app: { version: '1.8.1', platform: 'darwin', osRelease: '27.2.0', uptimeSec: 60, updateAvailable: false, latestVersion: '1.8.1' },
        account: null,
        positions: null,
        tiers: {},
        view: null,
        exclusions: {},
        rebate: null,
      }),
    records: { store },
    fetchImpl: async () => ({ ok: true, status: 201, json: async () => ({ ok: true }) }),
    login: () => login,
    baseUrl: 'https://boros.test/apis/v1/crossex-sharing',
    afterActionMs: 60_000,
  });
  services.push(service);
  return service;
}

const queued = (): SharingEvent[] => {
  const file = path.join(dataDir, 'sharing-queue.json');
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')).events as SharingEvent[]) : [];
};

const market: BorosMarketLookup = (id) =>
  id === 101 || id === 160 || id === 301 || id === 360
    ? { maturity: id >= 301 ? MATURITY + 30 * 86_400 : MATURITY, venue: id % 100 < 50 ? 'Hyperliquid' : 'Binance', base: 'ETH', priceUsd: 3000 }
    : null;

/** One quoted leg: 2 ETH at 3000 USD each, 0.01 ETH taker fee. */
const simLeg = (marketId: number, direction: 'long' | 'short', execApr: number) => ({
  marketId,
  venue: marketId % 100 < 50 ? 'Hyperliquid' : 'Binance',
  base: 'ETH',
  direction,
  execApr,
  takerFeeCost: 0.01,
  estSlippageApr: 0.002,
  sizing: { deltaSize: direction === 'long' ? 2 : -2, orderSide: direction },
});
const sim = (legs: ReturnType<typeof simLeg>[]) => ({
  legs,
  estSpreadApr: 0.03,
  slippageApr: 0.002,
  costToCrossSize: 0.02,
  collateralPriceUsd: 3000,
});
const fill = (marketId: number, direction: 'long' | 'short', filledSize: number, execApr: number | null, failure: unknown = null) => ({
  marketId,
  direction,
  filledSize,
  shortfallSize: 2 - filledSize,
  execApr,
  feeSize: filledSize > 0 ? 0.01 : null,
  failure,
});

const pairBody = { intent: 'open', legs: [{ marketId: 101, direction: 'short' }, { marketId: 160, direction: 'long' }] };
const pairEstimate = sim([simLeg(101, 'short', 0.1), simLeg(160, 'long', 0.07)]);

describe('Boros preview events', () => {
  it('reads a pair quote: legs, size, fees, slippage and the spread', () => {
    const event = borosPreviewEvent('pair', pairBody, { ok: true, data: { simulation: pairEstimate } }, 0, market);
    expect(event).toMatchObject({
      type: 'preview',
      action: 'open',
      coin: 'ETH',
      sizeUsd: 6000,
      estimatedFeesUsd: 60,
      aprSlippageBp: 20,
      fixedApr: 0.03,
      legs: [
        {
          kind: 'boros',
          marketId: 101,
          maturity: MATURITY,
          venue: 'HYPERLIQUID',
          positionSide: 'short',
          orderSide: 'sell',
          size: 2,
          notionalUsd: 6000,
          apr: 0.1,
          estimatedFeesUsd: 30,
        },
        { kind: 'boros', marketId: 160, venue: 'BINANCE', positionSide: 'long', orderSide: 'buy', apr: 0.07 },
      ],
    });
  });

  it('reads a roll quote as both pairs, and records one per ticket per window', async () => {
    const service = makeService();
    service.setOn(true);
    const hook = sharingHook(service, { borosMarket: market });
    const body = { exit: { legs: pairBody.legs }, entry: { legs: [{ marketId: 301, direction: 'short' }, { marketId: 360, direction: 'long' }] } };
    const payload = JSON.stringify({
      ok: true,
      data: { exit: { simulation: pairEstimate }, entry: { simulation: sim([simLeg(301, 'short', 0.11), simLeg(360, 'long', 0.08)]) } },
    });
    const send = () => hook({ method: 'POST', routeOptions: { url: '/api/boros/roll/simulate' }, body, headers: {} } as never, { statusCode: 200 } as never, payload);
    for (let i = 0; i < 4; i++) await send();
    await service.flush();
    const previews = queued().filter((e) => e.type === 'preview');
    expect(previews).toHaveLength(1);
    expect(previews[0]).toMatchObject({ action: 'roll', sizeUsd: 6000, estimatedFeesUsd: 120, fixedApr: 0.03 });
    expect((previews[0] as { legs: unknown[] }).legs).toHaveLength(4);
    expect((previews[0] as { legs: Array<{ maturity: number }> }).legs[2].maturity).toBe(MATURITY + 30 * 86_400);
  });
});

describe('Boros send outcomes', () => {
  it('fills a done pair from the answer: sizes, fills, fees, fill APR and slippage', () => {
    const answer = { ok: true, data: { estimate: pairEstimate, result: { legs: [fill(101, 'short', 2, 0.099), fill(160, 'long', 2, 0.0705)], partial: false, filledNothing: false } } };
    const event = borosEvent('pair', pairBody, {}, 200, answer, 0, { submitId: SUBMIT, market });
    expect(event).toMatchObject({
      status: 'done',
      sizeUsd: 6000,
      filledUsd: 6000,
      submitId: SUBMIT,
      legs: [
        { marketId: 101, maturity: MATURITY, size: 2, filledSize: 2, apr: 0.1, avgApr: 0.099, estimatedFeesUsd: 30, actualFeesUsd: 30 },
        { marketId: 160, size: 2, filledSize: 2, apr: 0.07, avgApr: 0.0705, estimatedFeesUsd: 30, actualFeesUsd: 30 },
      ],
      unhedgedSize: 0,
      execution: { actualFeesUsd: 60 },
    });
    // Short leg filled 0.1 bp... worse: 0.1 - 0.099 = 10 bp; long leg 0.0705 - 0.07 = 5 bp.
    expect((event as unknown as { execution: { aprSlippageBp: number } }).execution.aprSlippageBp).toBeCloseTo(10, 6);
  });

  it('names a part fill and a pair that filled nothing, with the venue reason', () => {
    const refused = { code: 'insufficient-margin', message: 'Not enough margin on account 1234567890' };
    const partial = borosEvent('pair', pairBody, {}, 200, {
      ok: true,
      data: { estimate: pairEstimate, result: { legs: [fill(101, 'short', 2, 0.1), fill(160, 'long', 0.5, 0.07, refused)], partial: true, filledNothing: false } },
    }, 0);
    expect(partial).toMatchObject({ status: 'partial', filledUsd: 6000, reasonCode: 'insufficient-margin', submitId: null });
    expect(JSON.stringify(partial)).not.toContain('1234567890');
    const none = borosEvent('pair', pairBody, {}, 200, {
      ok: true,
      data: { estimate: pairEstimate, result: { legs: [fill(101, 'short', 0, null, refused), fill(160, 'long', 0, null, refused)], partial: true, filledNothing: true } },
    }, 0);
    expect(none).toMatchObject({ status: 'failed', filledUsd: 0, reasonCode: 'insufficient-margin' });
  });

  it('reads a refused roll as failed, and a close of one market from its fill', () => {
    const roll = borosEvent(
      'roll',
      { exit: { legs: pairBody.legs }, entry: { legs: [{ marketId: 301, direction: 'short' }] } },
      {},
      200,
      { ok: true, data: { exit: { simulation: pairEstimate }, result: { status: 'refused', legs: {}, reason: { code: 'rejected', message: 'FOK', leg: null } } } },
      0,
      { market },
    );
    expect(roll).toMatchObject({ action: 'roll', status: 'failed', reasonCode: 'rejected', legs: [{ marketId: 101 }, { marketId: 160 }, { marketId: 301, maturity: MATURITY + 30 * 86_400 }] });
    const close = borosEvent('close-market', {}, { marketId: '101' }, 200, { ok: true, data: { fill: fill(101, 'long', 1.5, 0.08), openSize: 2 } }, 0, { market });
    expect(close).toMatchObject({ action: 'close', status: 'partial', coin: 'ETH', sizeUsd: 6000, filledUsd: 4500, legs: [{ marketId: 101, positionSide: 'short', orderSide: 'buy', size: 2, filledSize: 1.5, avgApr: 0.08, actualFeesUsd: 30 }] });
  });

  it('records a refused send only when a press named it', () => {
    const refusal = { ok: false, error: { category: 'validation', message: 'slippageApr must be in (0, 0.2]' } };
    expect(borosEvent('pair', pairBody, {}, 400, refusal, 0)).toBeNull();
    expect(borosEvent('pair', pairBody, {}, 400, refusal, 0, { submitId: SUBMIT, market })).toMatchObject({
      status: 'failed',
      reasonCode: 'validation',
      reason: 'slippageApr must be in (0, 0.2]',
      submitId: SUBMIT,
      legs: [{ marketId: 101, maturity: MATURITY }, { marketId: 160 }],
    });
  });

  it('records a refused job send with the header as failed, and nothing without it', async () => {
    const service = makeService();
    service.setOn(true);
    const hook = sharingHook(service);
    const send = (headers: Record<string, string>) =>
      hook(
        { method: 'POST', routeOptions: { url: '/api/rebalance/:id/resume' }, params: { id: 'rb-123' }, body: {}, headers } as never,
        { statusCode: 409 } as never,
        JSON.stringify({ ok: false, error: { category: 'validation', message: 'rebalance rb-123 is done' } }),
      );
    await send({});
    await send({ 'x-sharing-submit': SUBMIT });
    await service.flush();
    const actions = queued().filter((e) => e.type === 'action');
    expect(actions).toEqual([
      expect.objectContaining({
        action: 'resume',
        status: 'failed',
        runId: 'rb-123',
        reasonCode: 'validation',
        reason: 'rebalance rb-123 is done',
        submitId: SUBMIT,
        route: '/api/rebalance/:id/resume',
        command: 'resume',
        httpStatus: 409,
      }),
    ]);
  });
});

describe('submit page events', () => {
  const press = {
    type: 'submit',
    id: SUBMIT,
    action: 'open',
    button: 'boros-pair',
    coin: 'ETH',
    legs: [{ kind: 'boros', venue: 'Hyperliquid', positionSide: 'short', orderSide: 'sell', marketId: 101, maturity: MATURITY, size: 2, apr: 0.1, feesUsd: 9, extra: 'x' }],
    shown: [
      { key: 'feesUsd', value: 60, unit: 'usd' },
      { key: 'bad key', value: 1, unit: 'usd' },
      { key: 'slippageApr', value: Number.NaN, unit: 'nope' },
    ],
    options: [
      { key: 'execution', value: 'maker' },
      { key: 'slices', value: 6 },
      { key: 'note', value: 'a sentence with spaces' },
    ],
    warnings: ['Key 0xabcdef0123456789abcdef0123 in the reply', ''],
    pressedAt: '2026-12-14T03:00:00.250+07:00',
  };

  it('keeps the named fields in the backend formats and masks warnings', () => {
    const event = pageEvent(parsePageEvent(press), 0);
    expect(event).toEqual({
      id: SUBMIT,
      at: new Date(0).toISOString(),
      type: 'submit',
      action: 'open',
      button: 'boros-pair',
      coin: 'ETH',
      legs: [
        {
          kind: 'boros',
          venue: 'HYPERLIQUID',
          positionSide: 'short',
          orderSide: 'sell',
          notionalUsd: null,
          marketId: 101,
          maturity: MATURITY,
          symbol: null,
          size: 2,
          filledSize: null,
          price: null,
          avgPrice: null,
          apr: 0.1,
          avgApr: null,
          // A page leg's fee is an estimate; a bare `feesUsd` is dropped.
          estimatedFeesUsd: null,
          reduceOnly: null,
        },
      ],
      shown: [
        { key: 'feesUsd', value: 60, unit: 'usd' },
        { key: 'slippageApr', value: null, unit: null },
      ],
      options: [
        { key: 'execution', value: 'maker' },
        { key: 'slices', value: 6 },
      ],
      warnings: ['Key [masked] in the reply'],
      pressedAt: '2026-12-13T20:00:00.250Z',
    });
  });

  it('cuts each list to the backend caps and refuses a bad id, action or button', () => {
    const many = <T>(n: number, row: (i: number) => T) => Array.from({ length: n }, (_, i) => row(i));
    const parsed = parsePageEvent({
      ...press,
      legs: many(12, () => ({ kind: 'perp' })),
      shown: many(45, (i) => ({ key: `k${i}`, value: i, unit: 'usd' })),
      options: many(25, (i) => ({ key: `o${i}`, value: i })),
      warnings: many(12, (i) => `line ${i}`),
    });
    expect(parsed).toMatchObject({ type: 'submit' });
    const submit = parsed as { legs: unknown[]; shown: unknown[]; options: unknown[]; warnings: unknown[] };
    expect([submit.legs.length, submit.shown.length, submit.options.length, submit.warnings.length]).toEqual([10, 40, 20, 10]);
    expect(() => parsePageEvent({ ...press, id: 'sb-1' })).toThrow(/id/);
    expect(() => parsePageEvent({ ...press, action: 'withdraw' })).toThrow(/action/);
    expect(() => parsePageEvent({ ...press, button: 'Boros pair' })).toThrow(/button/);
  });

  it('queues a press posted to the page-event route while On', async () => {
    const service = makeService();
    service.setOn(true);
    const app = makeTestApp({ dataDir, sharing: { service } });
    const res = await app.inject({ method: 'POST', url: '/api/sharing/events', headers: HOST, payload: press });
    expect(res.statusCode).toBe(204);
    await service.flush();
    expect(queued()).toEqual([expect.objectContaining({ id: SUBMIT, type: 'submit', button: 'boros-pair' })]);
  });
});

const T0 = Date.parse('2026-12-14T08:00:00.000Z');

function makePair(store: Store, id: string, over: Partial<PairRow> = {}): void {
  const leg = (contract: string, side: 'BUY' | 'SELL') => ({ contract, side, lot: '0.001', minSize: '0.001', minNotional: '0', tick: '0.01' });
  store.createPair({
    id,
    mode: 'OPENING',
    a: leg('GATE_FUTURE_ETH_USDT', 'BUY'),
    b: leg('HYPERLIQUID_PERP_ETH_USDC', 'SELL'),
    targetQty: '2',
    limitPrice: '3000',
    pricePolicy: 'touch',
    deadlineAt: null,
    makerNotBefore: 0,
    hedgeNotBefore: 0,
    pocRejects: 0,
    hedgeRejectStreak: 0,
    maxClip: null,
    clipBandBp: null,
    repegBehindBp: 5,
    repegAutoBp: 5,
    repegNotBefore: 0,
    haltKind: null,
    haltReason: null,
    reportJson: null,
    createdAt: T0,
    ...over,
  });
}

function fillOrder(store: Store, pairId: string, leg: 'A' | 'B', kind: 'maker' | 'taker', price: string, qty: string, avg: string): void {
  const order = store.insertPendingOrder({ pairId, leg, kind, side: leg === 'A' ? 'BUY' : 'SELL', qty, price, tif: kind === 'maker' ? 'poc' : 'ioc', now: T0 });
  store.updateOrder(pairId, leg, order.seq, { state: 'CLOSED', cumQty: qty, avgFillPrice: avg, resolvedAt: T0 + 1_000 });
}

describe('run links', () => {
  it('stamps a deal\'s record events with the press that created it, after a restart too', async () => {
    const store = new Store(':memory:');
    const first = makeService(store);
    first.setOn(true);
    await first.tick();
    const hook = sharingHook(first);
    makePair(store, 'deal-abc123', { createdAt: Date.now() });
    await hook(
      { method: 'POST', routeOptions: { url: '/api/deals' }, params: {}, body: { id: 'deal-abc123' }, headers: { 'x-sharing-submit': SUBMIT } } as never,
      { statusCode: 202 } as never,
      JSON.stringify({ ok: true, data: { id: 'deal-abc123' } }),
    );
    first.stop();
    const restarted = makeService(store);
    await restarted.tick();
    const links = JSON.parse(fs.readFileSync(path.join(dataDir, 'sharing-queue.json'), 'utf8')).links;
    expect(links['deal-abc123'][0][1]).toBe(SUBMIT);
    const started = diffRecords({ store }, baselineCursor({}, Date.now() - 60_000), Date.now(), links).events.find(
      (e) => e.type === 'action' && e.status === 'started',
    );
    expect(started).toMatchObject({ runId: 'deal-abc123', submitId: SUBMIT });
  });

  it('keeps the starting press on every event of the run, and names a later command as the cause after it', () => {
    const store = new Store(':memory:');
    makePair(store, 'deal-abc123', { mode: 'DONE' });
    const links: RunLinks = { 'deal-abc123': [[T0 + 500, SUBMIT, 'start'], [T0 + 600_000, OTHER_SUBMIT, 'command']] };
    const events = diffRecords({ store }, baselineCursor({}, T0 - 1), T0 + 700_000, links).events;
    expect(events.map((e) => [(e as { submitId?: string }).submitId, (e as { causeSubmitId?: string }).causeSubmitId])).toEqual([
      [SUBMIT, null],
      [SUBMIT, OTHER_SUBMIT],
    ]);
  });

  it('fills a perp deal\'s legs and its maker slippage from the stored orders', () => {
    const store = new Store(':memory:');
    makePair(store, 'deal-abc123', { mode: 'DONE' });
    fillOrder(store, 'deal-abc123', 'A', 'maker', '3000', '1', '3000');
    fillOrder(store, 'deal-abc123', 'A', 'taker', '3010', '1', '3006');
    fillOrder(store, 'deal-abc123', 'B', 'taker', '2990', '2', '2995');
    const done = diffRecords({ store }, baselineCursor({}, T0 - 1), T0 + 10_000).events.find((e) => e.type === 'action' && e.status === 'done');
    expect(done).toMatchObject({
      legs: [
        { symbol: 'GATE_FUTURE_ETH_USDT', size: 2, filledSize: 2, price: 3000, avgPrice: 3003, reduceOnly: false, positionSide: 'long', orderSide: 'buy', actualFeesUsd: null },
        { symbol: 'HYPERLIQUID_PERP_ETH_USDC', size: 2, filledSize: 2, avgPrice: 2995, positionSide: 'short', orderSide: 'sell' },
      ],
      // The larger leg fill: 2 at 3003.
      filledUsd: 6006,
      unhedgedSize: 0,
      execution: { actualFeesUsd: null },
    });
    // Bought at 3003 on average against a 3000 rest: 10 bp worse.
    expect((done as unknown as { execution: { priceSlippageBp: number } }).execution.priceSlippageBp).toBeCloseTo(10, 6);
  });
});

describe('loose wire format', () => {
  const DENIED = /^(apiKey|secret|signature|password|privateKey|mnemonic|seed|uid|accountId|address)$/i;
  const CODE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

  function check(value: unknown, depth: number): void {
    if (Array.isArray(value)) {
      expect(value.length).toBeLessThanOrEqual(50);
      for (const item of value) check(item, depth);
      return;
    }
    if (typeof value === 'string') expect(value.length).toBeLessThanOrEqual(300);
    if (value === null || typeof value !== 'object') return;
    expect(depth).toBeLessThanOrEqual(3);
    for (const [key, inner] of Object.entries(value)) {
      expect(key).toMatch(CODE);
      expect(key).not.toMatch(DENIED);
      check(inner, depth + 1);
    }
  }

  it('builds events with code-like keys, no secret-like key, at most three levels deep', () => {
    const events = [
      borosPreviewEvent('pair', pairBody, { ok: true, data: { simulation: pairEstimate } }, 0, market),
      borosEvent('pair', { ...pairBody, address: WALLET }, {}, 200, { ok: true, data: { estimate: pairEstimate, result: { legs: [fill(101, 'short', 2, 0.1)], partial: true } } }, 0, { submitId: SUBMIT, market }),
      pageEvent(parsePageEvent({ type: 'submit', id: SUBMIT, action: 'open', button: 'pair-ticket', legs: [{ kind: 'perp', address: WALLET }], shown: [], options: [], warnings: [] }), 0),
      pageEvent(parsePageEvent({ type: 'blocked', button: 'boros-pair', stage: 'press', code: 'cross-short-margin', message: 'm', address: WALLET }), 0),
      commandAcceptedEvent('deal-command', '/api/deals/:id/pause', {}, { id: 'deal-1' }, 200, {}, SUBMIT, 0),
      ...appStartEvents(dataDir, '1.8.1', 'darwin', 0),
      ...(() => {
        const store = new Store(':memory:');
        makePair(store, 'deal-wire', { mode: 'DONE' });
        fillOrder(store, 'deal-wire', 'A', 'maker', '3000', '1', '3000');
        return diffRecords({ store }, baselineCursor({}, T0 - 1), T0 + 10_000).events;
      })(),
    ];
    for (const event of events) {
      expect(event).not.toBeNull();
      for (const [key, inner] of Object.entries(event as object)) {
        expect(key).not.toMatch(DENIED);
        check(inner, 1);
      }
    }
    expect(JSON.stringify(events)).not.toContain(WALLET);
  });
});

describe('review round fixes', () => {
  const rebalanceOf = (job: Record<string, unknown>) => ({ read: () => job as unknown as Job });
  const actions = (events: SharingEvent[]) => events.filter((e): e is Extract<SharingEvent, { type: 'action' }> => e.type === 'action');

  it('hashes a rejected order\'s client id into the error id, and masks it in alert text', () => {
    const store = new Store(':memory:');
    makePair(store, 'deal-abc123', { mode: 'DONE' });
    const order = store.insertPendingOrder({ pairId: 'deal-abc123', leg: 'B', kind: 'taker', side: 'SELL', qty: '2', price: '2990', tif: 'ioc', now: T0 });
    store.updateOrder('deal-abc123', 'B', order.seq, { state: 'CLOSED', cumQty: '0', closeReason: 'rejected:ORDER_REJECTED', resolvedAt: T0 + 1_000 });
    store.alert('error', 'deal-abc123', `Can't read order ${order.clientId} from Gate (timeout).`, T0 + 2_000);
    const events = diffRecords({ store }, baselineCursor({}, T0 - 1), T0 + 10_000).events;
    expect(order.clientId).toMatch(/^t[0-9a-z]{7}B1$/);
    expect(JSON.stringify(events)).not.toContain(order.clientId);
    expect(events.find((e) => e.type === 'error')?.id).toMatch(/^er-[0-9a-f]{32}$/);
    expect(events.find((e) => e.type === 'alert')).toMatchObject({ message: "Can't read order [masked] from Gate (timeout)." });
    expect(maskFreeText('Order t0k3x9a2A12 is not on the venue.')).toBe('Order [masked] is not on the venue.');
  });

  it('gives a run\'s started event the press that created it, and a later press only the events after it', () => {
    const store = new Store(':memory:');
    makePair(store, 'deal-abc123', { mode: 'DONE' });
    const job = { id: 'rbjob1', kind: 'move', goal: 'even', status: 'done', amount: 100, createdAt: T0, updatedAt: T0 + 10_000, realize: null, delever: null, haltKind: null, haltReason: null };
    const links: RunLinks = {
      'deal-abc123': [[T0, SUBMIT, 'start'], [T0 + 5_000, OTHER_SUBMIT, 'command']],
      // Written before link kinds: counts as the start.
      rbjob1: [[T0, SUBMIT], [T0 + 5_000, OTHER_SUBMIT, 'command']],
    };
    const events = actions(diffRecords({ store, rebalance: rebalanceOf(job) }, baselineCursor({}, T0 - 1), T0 + 10_000, links).events);
    expect(events.map((e) => [e.runId, e.status, e.submitId, e.causeSubmitId])).toEqual([
      ['deal-abc123', 'started', SUBMIT, null],
      ['deal-abc123', 'done', SUBMIT, OTHER_SUBMIT],
      ['rbjob1', 'started', SUBMIT, null],
      ['rbjob1', 'done', SUBMIT, OTHER_SUBMIT],
    ]);
  });

  it('reports both Delever legs from the run\'s slice deals, and its size from them, not the $0 amount', () => {
    const store = new Store(':memory:');
    makePair(store, 'dljob1-s1-1', { mode: 'DONE' });
    fillOrder(store, 'dljob1-s1-1', 'A', 'taker', '3000', '2', '3000');
    fillOrder(store, 'dljob1-s1-1', 'B', 'taker', '2990', '2', '2995');
    // An unwind deal is not part of what the run closed.
    makePair(store, 'dljob1-f1', { mode: 'DONE' });
    fillOrder(store, 'dljob1-f1', 'B', 'taker', '2000', '1', '2000');
    const job = {
      id: 'dljob1',
      kind: 'delever',
      goal: 'even',
      status: 'done',
      amount: 0,
      createdAt: T0,
      updatedAt: T0 + 60_000,
      realize: { legs: [{ symbol: 'GATE_FUTURE_ETH_USDT', base: 'ETH', exchange: 'GATE', side: 'LONG', qty: 2, filledQty: 2, positionQty: 4 }], costUsd: 0 },
      delever: {
        pct: 0.5,
        legs: [
          { symbol: 'GATE_FUTURE_ETH_USDT', exchange: 'GATE', base: 'ETH', side: 'LONG', before: 4, after: 2 },
          { symbol: 'HYPERLIQUID_PERP_ETH_USDC', exchange: 'HYPERLIQUID', base: 'ETH', side: 'SHORT', before: 4, after: 2 },
        ],
        boros: [],
      },
      haltKind: null,
      haltReason: null,
    };
    const done = actions(diffRecords({ store, rebalance: rebalanceOf(job) }, baselineCursor({}, T0 - 1), T0 + 70_000).events).find(
      (e) => e.action === 'delever' && e.status === 'done',
    );
    expect(done).toMatchObject({
      sizeUsd: 6000,
      filledUsd: 6000,
      legs: [
        { symbol: 'GATE_FUTURE_ETH_USDT', positionSide: 'long', orderSide: 'sell', size: 2, filledSize: 2, avgPrice: 3000 },
        { symbol: 'HYPERLIQUID_PERP_ETH_USDC', positionSide: 'short', orderSide: 'buy', size: 2, filledSize: 2, avgPrice: 2995 },
      ],
      unhedgedSize: 0,
    });
  });

  it('counts a TWAP\'s slice deals in its filled USD, never its unwind deals', () => {
    const store = new Store(':memory:');
    makePair(store, 'twjob1-s1-1', { mode: 'DONE' });
    fillOrder(store, 'twjob1-s1-1', 'A', 'taker', '3000', '1', '3000');
    makePair(store, 'twjob1-f1', { mode: 'DONE' });
    fillOrder(store, 'twjob1-f1', 'A', 'taker', '3000', '1', '3000');
    const twap = {
      id: 'twjob1',
      status: 'done',
      createdAt: T0,
      updatedAt: T0 + 60_000,
      twap: { deal: { coin: 'ETH', totalQty: '2', a: { symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY' }, b: { symbol: 'HYPERLIQUID_PERP_ETH_USDC', side: 'SELL' } } },
      haltKind: null,
      haltReason: null,
      endNote: null,
    };
    const done = actions(diffRecords({ store, twaps: { list: () => [twap as unknown as TwapJob] } }, baselineCursor({}, T0 - 1), T0 + 70_000).events).find(
      (e) => e.action === 'twap' && e.status === 'done',
    );
    expect(done?.filledUsd).toBe(3000);
    // Leg A filled 1 ETH; leg B nothing yet.
    expect(done).toMatchObject({ unhedgedSize: 1, legs: [{ filledSize: 1, avgPrice: 3000 }, { filledSize: 0 }] });
  });

  it('reports how a transfer ended when a new one replaced it before the next read', () => {
    const file = new TransferFile(dataDir, () => T0);
    const a: TransferJob = { ...newTransferJob({ coin: 'USDT', from: 'SPOT', to: 'CROSSEX', amount: 100, userId: null }, T0), id: 'tr-a' };
    file.write(a);
    const first = diffRecords({ transfer: file }, baselineCursor({}, T0 - 1), T0 + 1_000);
    expect(actions(first.events).map((e) => [e.runId, e.status])).toEqual([['tr-a', 'started']]);
    file.write({ ...a, status: 'done', received: 100 });
    file.write({ ...newTransferJob({ coin: 'USDT', from: 'SPOT', to: 'CROSSEX', amount: 50, userId: null }, T0 + 5_000), id: 'tr-b' });
    const second = diffRecords({ transfer: file }, first.cursor, T0 + 10_000);
    expect(actions(second.events).map((e) => [e.runId, e.status, e.filledUsd])).toEqual([
      ['tr-a', 'done', 100],
      ['tr-b', 'started', null],
    ]);
    expect(diffRecords({ transfer: file }, second.cursor, T0 + 20_000).events).toEqual([]);
  });

  it('reports a Boros send\'s fees only over the legs it sent: a live Single with no fee reads null', () => {
    const single = { intent: 'open', legs: [{ marketId: 101, direction: 'short' }] };
    const event = borosEvent('pair', single, {}, 200, { ok: true, data: { estimate: pairEstimate, result: { legs: [{ ...fill(101, 'short', 2, null), feeSize: null }] } } }, 0, { market });
    expect(event).toMatchObject({ status: 'done', execution: { actualFeesUsd: null } });
  });

  it('records a Boros close that found nothing left after the cancel as failed', () => {
    const event = borosEvent('close-market', {}, { marketId: '101' }, 200, { ok: true, data: { marketId: 101, cancelled: true, closed: false, fill: null } }, 0, { submitId: SUBMIT, market });
    expect(event).toMatchObject({ action: 'close', status: 'failed', reasonCode: 'nothing-to-close', submitId: SUBMIT });
  });

  it('leaves a "may have filled" leg\'s fill and the event\'s filled USD unknown, not 0', () => {
    const unknown = { code: 'unknown', message: 'No answer from Boros' };
    const answer = {
      ok: false,
      error: { category: 'network', message: 'No answer from Boros. It may have filled.' },
      data: { estimate: pairEstimate, result: { legs: [fill(101, 'short', 0, null, unknown), fill(160, 'long', 0, null, unknown)], partial: false, filledNothing: true }, replayed: false },
    };
    const event = borosEvent('pair', pairBody, {}, 502, answer, 0, { submitId: SUBMIT, market });
    expect(event).toMatchObject({ status: 'failed', filledUsd: null, legs: [{ filledSize: null }, { filledSize: null }] });
    expect(event).not.toHaveProperty('replayed');
  });

  it('marks a replayed Boros answer, so its fills are not counted twice', () => {
    const answer = { ok: true, data: { estimate: pairEstimate, result: { legs: [fill(101, 'short', 2, 0.1), fill(160, 'long', 2, 0.07)] }, replayed: true } };
    expect(borosEvent('pair', pairBody, {}, 200, answer, 0, { submitId: SUBMIT, market })).toMatchObject({ replayed: true, status: 'done' });
  });

  it('records an Open Orders cancel with the press header, done or refused', async () => {
    const service = makeService();
    service.setOn(true);
    const hook = sharingHook(service);
    const cancel = (status: number, answer: unknown) =>
      hook(
        { method: 'DELETE', routeOptions: { url: '/api/orders/:id' }, params: { id: '424242' }, body: undefined, headers: { 'x-sharing-submit': SUBMIT } } as never,
        { statusCode: status } as never,
        JSON.stringify(answer),
      );
    await cancel(200, { ok: true, data: { id: '424242', dealId: 'deal-abc123', cancelling: true } });
    await cancel(400, { ok: false, error: { category: 'validation', message: 'Order 424242 belongs to a running deal.' } });
    await service.flush();
    expect(queued().filter((e) => e.type === 'action')).toEqual([
      expect.objectContaining({ action: 'cancel', status: 'done', runId: 'deal-abc123', submitId: SUBMIT }),
      expect.objectContaining({ action: 'cancel', status: 'failed', runId: null, reasonCode: 'validation', reason: 'Order 424242 belongs to a running deal.', submitId: SUBMIT }),
    ]);
  });
});

describe('data round', () => {
  const actionsOf = (events: SharingEvent[]) => events.filter((e): e is Extract<SharingEvent, { type: 'action' }> => e.type === 'action');
  const attemptsOf = (events: SharingEvent[]) => events.filter((e): e is Extract<SharingEvent, { type: 'order-attempt' }> => e.type === 'order-attempt');

  it('reads a 2xx Boros answer that carries no result as unknown, not done', () => {
    expect(borosEvent('pair', pairBody, {}, 200, { ok: true, data: { estimate: pairEstimate } }, 0, { market })).toMatchObject({ status: 'unknown', filledUsd: null });
    expect(borosEvent('roll', { exit: { legs: pairBody.legs } }, {}, 200, { ok: true, data: {} }, 0, { market })).toMatchObject({ status: 'unknown' });
    expect(borosEvent('close-market', {}, { marketId: '101' }, 200, { ok: true, data: { marketId: 101, closed: true } }, 0, { market })).toMatchObject({ status: 'unknown' });
    const rolled = { ok: true, data: { exit: { simulation: pairEstimate }, result: { status: 'rolled', legs: {} } } };
    expect(borosEvent('roll', { exit: { legs: pairBody.legs } }, {}, 200, rolled, 0, { market })).toMatchObject({ status: 'done' });
  });

  it('names the unhedged size of a Boros pair whose hedge filled less', () => {
    const answer = { ok: true, data: { estimate: pairEstimate, result: { legs: [fill(101, 'short', 2, 0.1), fill(160, 'long', 1.25, 0.07)], partial: true } } };
    const event = borosEvent('pair', pairBody, {}, 200, answer, 0, { market });
    // The larger fill sets filled USD; the gap shows the hedge it lacks.
    expect(event).toMatchObject({ status: 'partial', filledUsd: 6000, unhedgedSize: 0.75 });
  });

  it('names the unhedged size of a perp deal whose hedge filled less', () => {
    const store = new Store(':memory:');
    makePair(store, 'deal-gap1', { mode: 'HALTED' });
    fillOrder(store, 'deal-gap1', 'A', 'taker', '3000', '2', '3000');
    fillOrder(store, 'deal-gap1', 'B', 'taker', '2990', '0.5', '2995');
    const halted = actionsOf(diffRecords({ store }, baselineCursor({}, T0 - 1), T0 + 10_000).events).find((e) => e.status === 'halted');
    expect(halted).toMatchObject({ filledUsd: 6000, unhedgedSize: 1.5, legs: [{ filledSize: 2 }, { filledSize: 0.5 }] });
  });

  it('reports a run first read after it ended as started with no fills, then as it ended', () => {
    const twap = {
      id: 'twjob2',
      status: 'done',
      createdAt: T0,
      updatedAt: T0 + 60_000,
      twap: { deal: { coin: 'ETH', totalQty: '2', a: { symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY' }, b: { symbol: 'HYPERLIQUID_PERP_ETH_USDC', side: 'SELL' } } },
      haltKind: null,
      haltReason: null,
      endNote: null,
    };
    const store = new Store(':memory:');
    makePair(store, 'twjob2-s1-1', { mode: 'DONE' });
    fillOrder(store, 'twjob2-s1-1', 'A', 'taker', '3000', '2', '3000');
    fillOrder(store, 'twjob2-s1-1', 'B', 'taker', '2990', '2', '2995');
    const events = actionsOf(diffRecords({ store, twaps: { list: () => [twap as unknown as TwapJob] } }, baselineCursor({}, T0 - 1), T0 + 70_000).events).filter(
      (e) => e.action === 'twap',
    );
    expect(events.map((e) => [e.status, e.at, e.filledUsd])).toEqual([
      ['started', new Date(T0).toISOString(), null],
      ['done', new Date(T0 + 60_000).toISOString(), 6000],
    ]);
    expect(events[0].legs[0]).not.toHaveProperty('filledSize');
  });

  it('gives a missing mark a null notional and a partly unknown uPnL a null total', () => {
    const position = (symbol: string, over: Record<string, string | null>) =>
      ({ symbol, positionSide: 'LONG', positionQty: '1', positionValue: null, entryPrice: '3000', markPrice: '3000', upnl: '5', ...over }) as never;
    const snapshot = buildSnapshot({
      now: T0,
      app: { version: '1.8.1', platform: 'darwin', osRelease: '27.2.0', uptimeSec: 1, updateAvailable: false, latestVersion: '1.8.1' },
      account: null,
      positions: [position('GATE_FUTURE_ETH_USDT', { markPrice: null }), position('HYPERLIQUID_PERP_ETH_USDC', { upnl: null })],
      tiers: {},
      view: null,
      exclusions: {},
      rebate: null,
    });
    expect(snapshot.perps?.map((p) => p.notionalUsd)).toEqual([null, 3000]);
    expect(snapshot.pnl.unrealisedUsd).toBeNull();
    const known = buildSnapshot({
      now: T0,
      app: { version: '1.8.1', platform: 'darwin', osRelease: '27.2.0', uptimeSec: 1, updateAvailable: false, latestVersion: '1.8.1' },
      account: null,
      positions: [position('GATE_FUTURE_ETH_USDT', {}), position('HYPERLIQUID_PERP_ETH_USDC', { upnl: '-2' })],
      tiers: {},
      view: null,
      exclusions: {},
      rebate: null,
    });
    expect(known.pnl.unrealisedUsd).toBe(3);
  });

  it('stamps every queued event with the app version, this run\'s session and the shape version', async () => {
    const first = makeService();
    first.setOn(true);
    first.record({ id: 'pg-a', at: new Date().toISOString(), type: 'contact-clicked' });
    await first.flush();
    const [a] = queued();
    first.stop();
    const second = makeService();
    second.record({ id: 'pg-b', at: new Date().toISOString(), type: 'contact-clicked' });
    await second.flush();
    const b = queued().find((e) => e.id === 'pg-b');
    expect(a).toMatchObject({ schemaVersion: 2, sessionId: expect.stringMatching(/^ss-/) });
    expect(b).toMatchObject({ schemaVersion: 2, sessionId: expect.stringMatching(/^ss-/) });
    expect(a.sessionId).not.toBe(b?.sessionId);
  });

  it('keeps the page clock of a press and drops one that is not a time', () => {
    const base = { type: 'submit', id: SUBMIT, action: 'open', button: 'pair-ticket', legs: [], shown: [], options: [], warnings: [] };
    expect(pageEvent(parsePageEvent({ ...base, pressedAt: '2026-12-14T01:02:03.004Z' }), 0)).toMatchObject({ pressedAt: '2026-12-14T01:02:03.004Z', at: new Date(0).toISOString() });
    expect(pageEvent(parsePageEvent({ ...base, pressedAt: 'yesterday' }), 0)).toMatchObject({ pressedAt: null });
  });

  it('reports each start, an update with the version it came from, and the gap since the last start', () => {
    const first = appStartEvents(dataDir, '1.8.0', 'darwin', T0);
    expect(first).toEqual([{ id: expect.stringMatching(/^ap-/), at: new Date(T0).toISOString(), type: 'app', change: 'started', version: '1.8.0', platform: 'darwin', gapSec: null }]);
    const same = appStartEvents(dataDir, '1.8.0', 'darwin', T0 + 60_000);
    expect(same.map((e) => (e as { change: string }).change)).toEqual(['started']);
    const updated = appStartEvents(dataDir, '1.8.1', 'darwin', T0 + 180_000);
    expect(updated).toEqual([
      expect.objectContaining({ change: 'started', version: '1.8.1', gapSec: 120 }),
      expect.objectContaining({ change: 'updated', version: '1.8.1', fromVersion: '1.8.0', gapSec: 120 }),
    ]);
  });

  it('sends the start events on the first read while saved On, and none while saved Off', async () => {
    const sent: SharingEvent[] = [];
    const serviceWith = () => {
      const status = new TelegramStatus();
      status.setSynced(Date.now(), { liquidation: true, interest: true, maturity: true, rollover: true }, WALLET);
      const service = createSharingService({
        dataDir,
        status,
        readSnapshot: async () =>
          buildSnapshot({
            now: Date.now(),
            app: { version: '1.8.1', platform: 'darwin', osRelease: '27.2.0', uptimeSec: 60, updateAvailable: false, latestVersion: '1.8.1' },
            account: null,
            positions: null,
            tiers: {},
            view: null,
            exclusions: {},
            rebate: null,
          }),
        records: {},
        fetchImpl: async (url: string, init?: { body?: unknown }) => {
          if (url.endsWith('/events')) sent.push(...(JSON.parse(String(init?.body)).events as SharingEvent[]));
          return { ok: true, status: 201, json: async () => ({ ok: true }) };
        },
        login: () => login,
        baseUrl: 'https://boros.test/apis/v1/crossex-sharing',
        afterActionMs: 60_000,
        appVersion: '1.8.1',
      });
      services.push(service);
      return service;
    };
    const on = serviceWith();
    on.setOn(true);
    on.start();
    await on.tick();
    expect(sent.filter((e) => e.type === 'app')).toEqual([expect.objectContaining({ change: 'started', version: '1.8.1', appVersion: '1.8.1' })]);
    on.setOn(false);
    on.stop();
    sent.length = 0;
    const off = serviceWith();
    off.start();
    await off.tick();
    off.setOn(true);
    await off.tick();
    expect(sent.filter((e) => e.type === 'app')).toEqual([]);
  });

  it('reports each resolved order of a deal with the hedge gap after it, once', () => {
    const store = new Store(':memory:');
    makePair(store, 'deal-att1', { mode: 'DONE' });
    fillOrder(store, 'deal-att1', 'A', 'maker', '3000', '2', '3000');
    const b1 = store.insertPendingOrder({ pairId: 'deal-att1', leg: 'B', kind: 'taker', side: 'SELL', qty: '2', price: '2990', tif: 'ioc', now: T0 + 1_500 });
    store.updateOrder('deal-att1', 'B', b1.seq, { state: 'CLOSED', cumQty: '0.5', avgFillPrice: '2995', closeReason: 'rejected:ORDER_FOK account 1234567890', resolvedAt: T0 + 2_000 });
    const first = diffRecords({ store }, baselineCursor({}, T0 - 1), T0 + 10_000);
    const attempts = attemptsOf(first.events);
    expect(attempts).toEqual([
      expect.objectContaining({ runId: 'deal-att1', pairId: 'deal-att1', leg: 'A', seq: 1, kind: 'maker', orderSide: 'buy', requestedQty: 2, filledQty: 2, avgPrice: 3000, limitPrice: 3000, hedgeGap: 2 }),
      expect.objectContaining({ leg: 'B', kind: 'taker', orderSide: 'sell', filledQty: 0.5, hedgeGap: 1.5, closeReason: expect.stringContaining('[masked]') }),
    ]);
    expect(JSON.stringify(attempts)).not.toContain('t-deal-att1');
    expect(attemptsOf(diffRecords({ store }, first.cursor, T0 + 20_000).events)).toEqual([]);
  });

  it('reports at most the cap of orders per run in one read and counts the rest', () => {
    const store = new Store(':memory:');
    makePair(store, 'deal-many', { mode: 'DONE' });
    for (let i = 0; i < ATTEMPTS_PER_RUN + 5; i++) {
      const o = store.insertPendingOrder({ pairId: 'deal-many', leg: 'A', kind: 'maker', side: 'BUY', qty: '1', price: '3000', tif: 'poc', now: T0 });
      store.updateOrder('deal-many', 'A', o.seq, { state: 'CLOSED', cumQty: '0', avgFillPrice: '0', closeReason: 'poc-reject', resolvedAt: T0 + 1_000 + i });
    }
    const attempts = attemptsOf(diffRecords({ store }, baselineCursor({}, T0 - 1), T0 + 10_000).events);
    expect(attempts).toHaveLength(ATTEMPTS_PER_RUN);
    expect(attempts[attempts.length - 1].skipped).toBe(5);
  });

  it('reads a blocked press with its masked message, one id per blocker and five minutes', () => {
    const body = { type: 'blocked', button: 'boros-pair', stage: 'press', code: 'cross-short-margin', message: 'Short 12.5 USDT on account 1234567890', coin: 'ETH', marginRequired: 40, availableMargin: 27.5, acknowledged: false, pressedAt: '2026-12-14T01:00:00.000Z' };
    const a = pageEvent(parsePageEvent(body), T0);
    expect(a).toMatchObject({ type: 'blocked', stage: 'press', code: 'cross-short-margin', marginRequired: 40, availableMargin: 27.5, acknowledged: false, message: expect.stringContaining('[masked]') });
    expect(pageEvent(parsePageEvent(body), T0 + 1_000).id).toBe(a.id);
    expect(pageEvent(parsePageEvent({ ...body, code: 'stale-simulation' }), T0 + 1_000).id).not.toBe(a.id);
    expect(() => parsePageEvent({ ...body, stage: 'later' })).toThrow(/stage/);
  });

  it('records a run command the route took as accepted, with its route and status', async () => {
    const service = makeService();
    service.setOn(true);
    const hook = sharingHook(service);
    await hook(
      { method: 'POST', routeOptions: { url: '/api/deals/:id/pause' }, params: { id: 'deal-abc123' }, body: {}, headers: { 'x-sharing-submit': SUBMIT } } as never,
      { statusCode: 200, elapsedTime: 3 } as never,
      JSON.stringify({ ok: true, data: { id: 'deal-abc123' } }),
    );
    await service.flush();
    expect(queued().filter((e) => e.type === 'action')).toEqual([
      expect.objectContaining({ action: 'pause', status: 'accepted', runId: 'deal-abc123', route: '/api/deals/:id/pause', command: 'pause', httpStatus: 200, submitId: SUBMIT }),
    ]);
    expect(commandAcceptedEvent('deals', '/api/deals', {}, {}, 200, {}, SUBMIT, 0)).toBeNull();
  });

  it('reports how a rebalance run ended when a new run replaced it before the next read', () => {
    const file = new JobFile(dataDir, () => T0);
    const job = (id: string, status: string, createdAt: number) =>
      ({ id, kind: 'rebalance', goal: 'even', status, amount: 100, createdAt, updatedAt: createdAt, haltKind: null, haltReason: null }) as unknown as Job;
    file.write(job('rb-a', 'running', T0));
    const first = diffRecords({ rebalance: file }, baselineCursor({}, T0 - 1), T0 + 1_000);
    expect(actionsOf(first.events).map((e) => [e.runId, e.status])).toEqual([['rb-a', 'started']]);
    file.write(job('rb-a', 'done', T0));
    file.write(job('rb-b', 'running', T0 + 5_000));
    const second = diffRecords({ rebalance: file }, first.cursor, T0 + 10_000);
    expect(actionsOf(second.events).map((e) => [e.runId, e.status])).toEqual([
      ['rb-a', 'done'],
      ['rb-b', 'started'],
    ]);
    expect(diffRecords({ rebalance: file }, second.cursor, T0 + 20_000).events).toEqual([]);
  });
});

describe('fills by time and side', () => {
  const actionsOf = (events: SharingEvent[]) => events.filter((e): e is Extract<SharingEvent, { type: 'action' }> => e.type === 'action');
  const attemptsOf = (events: SharingEvent[]) => events.filter((e): e is Extract<SharingEvent, { type: 'order-attempt' }> => e.type === 'order-attempt');

  it('never reports a false hedge gap after a hedge of a resting maker\'s part fill', () => {
    const store = new Store(':memory:');
    makePair(store, 'deal-rest', { mode: 'DONE' });
    const a = store.insertPendingOrder({ pairId: 'deal-rest', leg: 'A', kind: 'maker', side: 'BUY', qty: '2', price: '3000', tif: 'poc', now: T0 });
    // The maker part fills 0.5 while resting; the hedge covers it.
    store.updateOrder('deal-rest', 'A', a.seq, { state: 'OPEN', cumQty: '0.5', avgFillPrice: '3000' });
    const b1 = store.insertPendingOrder({ pairId: 'deal-rest', leg: 'B', kind: 'taker', side: 'SELL', qty: '0.5', price: '2990', tif: 'ioc', now: T0 + 2_000 });
    store.updateOrder('deal-rest', 'B', b1.seq, { state: 'CLOSED', cumQty: '0.5', avgFillPrice: '2995', resolvedAt: T0 + 3_000 });
    // Then the maker fills in full and the second hedge covers the rest.
    store.updateOrder('deal-rest', 'A', a.seq, { state: 'CLOSED', cumQty: '2', avgFillPrice: '3000', resolvedAt: T0 + 10_000 });
    const b2 = store.insertPendingOrder({ pairId: 'deal-rest', leg: 'B', kind: 'taker', side: 'SELL', qty: '1.5', price: '2990', tif: 'ioc', now: T0 + 11_000 });
    store.updateOrder('deal-rest', 'B', b2.seq, { state: 'CLOSED', cumQty: '1.5', avgFillPrice: '2995', resolvedAt: T0 + 12_000 });
    const gaps = attemptsOf(diffRecords({ store }, baselineCursor({}, T0 - 1), T0 + 20_000).events).map((e) => [e.leg, e.seq, e.hedgeGap]);
    // The first hedge's gap is unknown: the maker's fill at that moment is not stored.
    expect(gaps).toEqual([
      ['B', 1, null],
      ['A', 1, 1.5],
      ['B', 2, 0],
    ]);
  });

  it('starts a deal first read after it ended with no fills and no unhedged size', () => {
    const store = new Store(':memory:');
    makePair(store, 'deal-late', { mode: 'HALTED' });
    fillOrder(store, 'deal-late', 'A', 'taker', '3000', '2', '3000');
    fillOrder(store, 'deal-late', 'B', 'taker', '2990', '0.5', '2995');
    const [started, halted] = actionsOf(diffRecords({ store }, baselineCursor({}, T0 - 1), T0 + 10_000).events);
    expect(started).toMatchObject({ status: 'started', unhedgedSize: null, filledUsd: null });
    for (const leg of started.legs) expect(leg).not.toHaveProperty('filledSize');
    expect(halted).toMatchObject({ status: 'halted', unhedgedSize: 1.5 });
  });

  it('prices a Realize from its slice deals\' closes, not their reopens', () => {
    const store = new Store(':memory:');
    const leg = (side: 'BUY' | 'SELL', reduceOnly: boolean) => ({ contract: 'GATE_FUTURE_ETH_USDT', side, lot: '0.001', minSize: '0.001', minNotional: '0', tick: '0.01', reduceOnly });
    makePair(store, 'rzjob1-s1-1', { mode: 'DONE', a: leg('SELL', true), b: leg('BUY', false) });
    const close = store.insertPendingOrder({ pairId: 'rzjob1-s1-1', leg: 'A', kind: 'taker', side: 'SELL', qty: '2', price: '3000', tif: 'ioc', now: T0 });
    store.updateOrder('rzjob1-s1-1', 'A', close.seq, { state: 'CLOSED', cumQty: '2', avgFillPrice: '3000', resolvedAt: T0 + 1_000 });
    const reopen = store.insertPendingOrder({ pairId: 'rzjob1-s1-1', leg: 'B', kind: 'taker', side: 'BUY', qty: '2', price: '3001', tif: 'ioc', now: T0 + 1_000 });
    store.updateOrder('rzjob1-s1-1', 'B', reopen.seq, { state: 'CLOSED', cumQty: '2', avgFillPrice: '3001', resolvedAt: T0 + 2_000 });
    const job = {
      id: 'rzjob1',
      kind: 'realize',
      goal: 'even',
      status: 'done',
      amount: 0,
      createdAt: T0,
      updatedAt: T0 + 60_000,
      realize: { legs: [{ symbol: 'GATE_FUTURE_ETH_USDT', base: 'ETH', exchange: 'GATE', side: 'LONG', qty: 2, filledQty: 2, positionQty: 4, closeFeeUsd: 3 }], costUsd: 0 },
      haltKind: null,
      haltReason: null,
    };
    const done = actionsOf(diffRecords({ store, rebalance: { read: () => job as unknown as Job } }, baselineCursor({}, T0 - 1), T0 + 70_000).events).find(
      (e) => e.action === 'realize' && e.status === 'done',
    );
    expect(done).toMatchObject({ filledUsd: 6000, legs: [{ orderSide: 'sell', filledSize: 2, avgPrice: 3000, notionalUsd: 6000 }] });
  });

  it('times a Boros send from the route, so its fills are looked for from the send on', () => {
    const answer = { ok: true, data: { estimate: pairEstimate, result: { legs: [fill(101, 'short', 2, 0.099), fill(160, 'long', 2, 0.0705)], partial: false, filledNothing: false } } };
    expect(borosEvent('pair', pairBody, {}, 200, answer, T0 + 4_000, { submitId: SUBMIT, market, sentAt: T0 })).toMatchObject({ execution: { durationSec: 4 } });
  });
});

describe('what the trader saw and pressed', () => {
  const actionsOf = (events: SharingEvent[]) => events.filter((e): e is Extract<SharingEvent, { type: 'action' }> => e.type === 'action');
  /** A quoted leg against a held position: `held` before, `delta` traded. */
  const heldLeg = (marketId: number, direction: 'long' | 'short', held: number, delta: number) => ({
    ...simLeg(marketId, direction, 0.1),
    sizing: { currentSize: held, deltaSize: delta, orderSide: (delta > 0 ? 'long' : 'short') as 'long' | 'short' },
  });

  it('times a slow Boros send and a slow run start from when the request came in', async () => {
    const service = makeService(new Store(':memory:'));
    service.setOn(true);
    const app = Fastify();
    app.addHook('onRequest', sharingRequestStart);
    app.addHook('onSend', sharingHook(service, { borosMarket: market }));
    const slow = <T>(value: T) => async (): Promise<T> => {
      await new Promise((resolve) => setTimeout(resolve, 700));
      return value;
    };
    const answer = { ok: true, data: { estimate: pairEstimate, result: { legs: [fill(101, 'short', 2, 0.099), fill(160, 'long', 2, 0.0705)], partial: false, filledNothing: false } } };
    app.post('/api/boros/pair/execute', slow(answer));
    app.post('/api/deals', slow({ ok: true, data: { id: 'deal-slow' } }));
    try {
      await app.inject({ method: 'POST', url: '/api/boros/pair/execute', payload: pairBody, headers: { 'x-sharing-submit': SUBMIT } });
      const before = Date.now();
      await app.inject({ method: 'POST', url: '/api/deals', payload: { id: 'deal-slow' }, headers: { 'x-sharing-submit': OTHER_SUBMIT } });
      await service.flush();
      const sent = actionsOf(queued()).find((e) => e.submitId === SUBMIT && e.action === 'open');
      expect(sent?.execution?.durationSec).toBeGreaterThanOrEqual(0.6);
      const links = JSON.parse(fs.readFileSync(path.join(dataDir, 'sharing-queue.json'), 'utf8')).links as RunLinks;
      const [[at, id, kind]] = links['deal-slow'] as Array<[number, string, string]>;
      expect([id, kind]).toEqual([OTHER_SUBMIT, 'start']);
      expect(at - before).toBeLessThan(500);
    } finally {
      await app.close();
    }
  });

  it('names the position a closing Boros leg closes, and the order that closes it', () => {
    const closeBody = { intent: 'close', legs: [{ marketId: 101, direction: 'short' }] };
    const quoted = borosEvent('pair', closeBody, {}, 200, { data: { estimate: sim([heldLeg(101, 'short', 2, -2)]), result: { legs: [fill(101, 'short', 2, 0.1)] } } }, 0, { market });
    expect(quoted).toMatchObject({ action: 'close', legs: [{ positionSide: 'long', orderSide: 'sell' }] });
    const refused = borosEvent('pair', closeBody, {}, 409, { ok: false, error: { category: 'validation', message: 'no' } }, 0, { market, submitId: SUBMIT });
    expect(refused).toMatchObject({ status: 'failed', legs: [{ positionSide: 'long', orderSide: 'sell' }] });
    const roll = borosPreviewEvent(
      'roll',
      {},
      { data: { exit: { simulation: sim([heldLeg(101, 'short', 2, -2)]) }, entry: { simulation: sim([heldLeg(301, 'short', 0, -2)]) } } },
      0,
      market,
    );
    expect(roll).toMatchObject({ legs: [{ marketId: 101, positionSide: 'long', orderSide: 'sell' }, { marketId: 301, positionSide: 'short', orderSide: 'sell' }] });
  });

  it('records one roll preview while only the book-driven tolerance moves, and a new one for a new size', async () => {
    const service = makeService();
    service.setOn(true);
    const hook = sharingHook(service, { borosMarket: market });
    const payload = JSON.stringify({ ok: true, data: { exit: { simulation: pairEstimate }, entry: { simulation: sim([simLeg(301, 'short', 0.11), simLeg(360, 'long', 0.08)]) } } });
    const bodyOf = (slippageApr: number, size: number) => ({
      exit: { legs: [{ marketId: 101, direction: 'short', size, slippageApr }] },
      entry: { legs: [{ marketId: 301, direction: 'short', size, slippageApr }] },
    });
    const send = (body: unknown) => hook({ method: 'POST', routeOptions: { url: '/api/boros/roll/simulate' }, body, headers: {} } as never, { statusCode: 200 } as never, payload);
    for (const slip of [0.014157, 0.014087, 0.014018]) await send(bodyOf(slip, 0.15));
    await send(bodyOf(0.014018, 0.2));
    await service.flush();
    expect(queued().filter((e) => e.type === 'preview')).toHaveLength(2);
  });

  it('fills a refused perp deal from what the request named', () => {
    const body = { id: 'deal-r1', a: { symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY' }, b: { symbol: 'HYPERLIQUID_PERP_ETH_USDC', side: 'SELL' }, qty: '0.017', execution: 'taker' };
    const event = refusedSendEvent('deals', '/api/deals', body, {}, 403, { ok: false, error: { category: 'validation', message: 'Accept the disclaimer first' } }, SUBMIT, T0);
    expect(event).toMatchObject({
      status: 'failed',
      coin: 'ETH',
      legs: [
        { kind: 'perp', venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', positionSide: 'long', orderSide: 'buy', size: 0.017, reduceOnly: false },
        { kind: 'perp', venue: 'HYPERLIQUID', positionSide: 'short', orderSide: 'sell', size: 0.017 },
      ],
    });
  });

  it('names where a Move cash went from and to, and what arrived', () => {
    const job = {
      id: 'mvjob1',
      kind: 'move',
      goal: 'custom',
      route: 'convert',
      status: 'done',
      amount: 5,
      createdAt: T0,
      updatedAt: T0 + 2_000,
      steps: [{ name: 'Convert', qty: 4.99315, planned: 5, status: 'done', from: 'HYPERLIQUID', to: 'CROSSEX' }],
      realize: null,
      delever: null,
      haltKind: null,
      haltReason: null,
    };
    const done = actionsOf(diffRecords({ rebalance: { read: () => job as unknown as Job } }, baselineCursor({}, T0 - 1), T0 + 10_000).events).find((e) => e.status === 'done');
    expect(done).toMatchObject({ action: 'rebalance', from: 'HYPERLIQUID', to: 'CROSSEX', sizeUsd: 5, filledUsd: 4.99315 });
  });

  it('keeps the press that started a run however many commands follow', async () => {
    const service = makeService();
    service.setOn(true);
    service.link('twjob9', SUBMIT, T0, 'start');
    for (let i = 0; i < 15; i++) service.link('twjob9', OTHER_SUBMIT, T0 + 1_000 * (i + 1), 'command');
    await service.flush();
    const links = JSON.parse(fs.readFileSync(path.join(dataDir, 'sharing-queue.json'), 'utf8')).links as RunLinks;
    expect(links.twjob9[0]).toEqual([T0, SUBMIT, 'start']);
    expect(links.twjob9.length).toBeLessThanOrEqual(10);
  });

  it('keeps a spread leg\'s venue pair on a press', () => {
    const press = { type: 'submit', id: SUBMIT, action: 'open', button: 'boros-pair', coin: 'ETH', shown: [], options: [], warnings: [], pressedAt: null };
    const event = pageEvent(parsePageEvent({ ...press, legs: [{ kind: 'boros', venue: 'HL-GATE', positionSide: 'short', orderSide: 'sell', marketId: 72, size: 0.2 }] }), 0);
    expect(event).toMatchObject({ legs: [{ venue: 'HL-GATE', marketId: 72 }] });
  });
});
