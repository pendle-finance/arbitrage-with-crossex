import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { expect } from 'vitest';
import { Store } from '../../../src/engine/db';
import { tickPair, type LoopDeps } from '../../../src/engine/loop';
import { TtlCache } from '../../../src/server/cache';
import { JobFile, TransferFile } from '../../../src/server/rebalanceJob';
import { newTwapJob, type TwapJob, TwapStore } from '../../../src/server/twap/twapJob';
import { A_CONTRACT, B_CONTRACT, FakeVenue, VirtualClock } from '../../unit/engine-sim';
import { fixture, gate, HOST, makeTestApp } from './gate-nock';
import { waitFor } from './rebalance';
import { mockVenueBooks } from './venue-books';

/** An app on a fake venue with the TWAP and rebalance stores, driven by hand:
 * each runner sleep parks until the test lets it go. */

const API = '/api/v4';
const BOT_HOST = 'https://boros-bot-notification.pendle.finance';

export const ruleRow = (symbol: string) => ({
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

export interface TwapWorld {
  app: FastifyInstance;
  store: Store;
  venue: FakeVenue;
  clock: VirtualClock;
  jobs: JobFile;
  twaps: TwapStore;
  dataDir: string;
  loop: LoopDeps;
  gate: { rules: unknown[]; positions: unknown[] };
  waiters: Array<() => void>;
  books: ReturnType<typeof mockVenueBooks>;
}

function mockVenueReads(w: TwapWorld): void {
  gate().persist().get(`${API}/crossex/rule/symbols`).query(true).reply(200, () => w.gate.rules);
  gate().persist().get(`${API}/crossex/accounts`).query(true).reply(200, fixture('account.json'));
  gate().persist().get(`${API}/crossex/fee`).query(true).reply(500, { label: 'SERVER_ERROR', message: 'no fee read' });
  const cap = (symbol: string) => ({ symbol, tiers: [{ max_risk_limit_value: '1000000000', leverage_max: '50' }] });
  gate()
    .persist()
    .get(`${API}/crossex/rule/risk_limits`)
    .query(true)
    .reply(200, () => w.gate.rules.map((rule) => cap((rule as { symbol: string }).symbol)));
  gate().persist().get(`${API}/crossex/positions`).query(true).reply(200, () => w.gate.positions);
  gate().persist().get(`${API}/crossex/open_orders`).query(true).reply(200, []);
  for (const method of ['GET', 'POST', 'PUT', 'DELETE']) nock(BOT_HOST).persist().intercept(/.*/, method).reply(200, {});
}

export function bootTwapWorld(apps: FastifyInstance[]): TwapWorld {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'twap-world-'));
  const store = new Store(':memory:');
  const venue = new FakeVenue();
  const clock = new VirtualClock();
  const jobs = new JobFile(dataDir);
  const twaps = new TwapStore(dataDir);
  const waiters: Array<() => void> = [];
  const sleep = (): Promise<void> => new Promise<void>((resolve) => waiters.push(resolve));
  const park = (): Promise<void> => new Promise<void>(() => undefined);
  const app = makeTestApp({
    cache: new TtlCache(),
    dataDir,
    engine: { store, venue, clock },
    rebalance: { jobs, sleep },
    twaps: { jobs: twaps, sleep },
    transfer: { jobs: new TransferFile(dataDir), sleep: park },
  });
  apps.push(app);
  const w: TwapWorld = {
    app,
    store,
    venue,
    clock,
    jobs,
    twaps,
    dataDir,
    loop: { store, venue, clock },
    gate: { rules: [ruleRow(A_CONTRACT), ruleRow(B_CONTRACT)], positions: [] },
    waiters,
    books: mockVenueBooks(),
  };
  mockVenueReads(w);
  return w;
}

export const post = (w: TwapWorld, url: string, payload: Record<string, unknown> = {}) =>
  w.app.inject({ method: 'POST', url: `/api/${url}`, headers: HOST, payload });

export const get = (w: TwapWorld, url: string) => w.app.inject({ method: 'GET', url: `/api/${url}`, headers: HOST });

export const dealBody = (over: Record<string, unknown> = {}) => ({
  id: 'deal-twap-1',
  a: { symbol: A_CONTRACT, side: 'BUY' },
  b: { symbol: B_CONTRACT, side: 'SELL' },
  qty: '1.824',
  execution: 'maker',
  pricePolicy: 'touch',
  ...over,
});

export const startBody = (over: Record<string, unknown> = {}, deal: Record<string, unknown> = {}) => ({
  clientId: 'client-1',
  durationSec: 3600,
  slices: 12,
  deal: dealBody(deal),
  ...over,
});

export const plainDeal = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  a: { symbol: A_CONTRACT, side: 'BUY' },
  b: { symbol: B_CONTRACT, side: 'SELL' },
  qty: '0.152',
  execution: 'maker',
  price: '2500',
  pricePolicy: 'fixed',
  timeoutSec: 240,
  ...over,
});

const running = (w: TwapWorld) => w.twaps.live().filter((job) => job.status === 'running');

/** Waits until every running TWAP's loop is parked in its sleep, with no
 * order on its way. */
export async function settle(w: TwapWorld): Promise<void> {
  await waitFor(
    () => w.waiters.length >= running(w).length && !w.twaps.list().some((job) => w.twaps.sending(job.id)),
    'a runner pass',
    10_000,
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
}

/** Lets every parked runner make one more pass. */
export async function pass(w: TwapWorld): Promise<void> {
  await settle(w);
  for (const wake of w.waiters.splice(0)) wake();
  await settle(w);
}

export async function tickLive(w: TwapWorld): Promise<void> {
  for (let round = 0; round < 6; round += 1) {
    for (const pair of w.store.listPairs({ activeOnly: true })) await tickPair(w.loop, pair.id);
  }
}

export async function step(w: TwapWorld, ms = 30_000): Promise<void> {
  w.clock.advance(ms);
  await tickLive(w);
  await pass(w);
}

export async function fillChild(w: TwapWorld, id: string): Promise<void> {
  if (!w.venue.liveOrder(w.store.getPair(id)!.a.contract)) await tickPair(w.loop, id);
  const pair = w.store.getPair(id)!;
  const maker = w.venue.liveOrder(pair.a.contract)!;
  expect(maker, `resting maker of ${id}`).toBeDefined();
  w.venue.fill(maker.clientText, pair.targetQty);
  await tickLive(w);
}

export async function startTwap(w: TwapWorld, over: Record<string, unknown> = {}, deal: Record<string, unknown> = {}): Promise<string> {
  const res = await post(w, 'twap', startBody(over, deal));
  expect(res.statusCode, res.body).toBe(202);
  await settle(w);
  return res.json().data.id as string;
}

/** Runs a started TWAP to its end, filling each slice in full. */
export async function runToEnd(w: TwapWorld, id: string, maxSteps = 600): Promise<void> {
  for (let i = 0; i < maxSteps && w.twaps.read(id)?.status === 'running'; i += 1) {
    const job = w.twaps.read(id)!;
    const live = w.store.getPair(`${id}-s${job.twap.sliceIndex}-1`);
    if (live && live.mode === 'OPENING') await fillChild(w, live.id);
    await step(w);
  }
  expect(w.twaps.read(id)?.status).toBe('done');
}

export function writeTwap(w: TwapWorld, status: TwapJob['status'], over: Partial<TwapJob> = {}): TwapJob {
  const made = newTwapJob(
    {
      userId: null,
      deal: { a: { symbol: A_CONTRACT, side: 'BUY' }, b: { symbol: B_CONTRACT, side: 'SELL' }, execution: 'maker', totalQty: '1.824', coin: 'ETH', rules: [] },
      plan: { slices: 12, sliceQty: '0.152', lastQty: '0.152', intervalSec: 300, durationSec: 3600, takerAfterSec: 240 },
      makerLeg: 'a',
      repegBehindBp: 5,
      takerAfterSec: 240,
      clientId: `client-${status}-${w.twaps.list().length}`,
    },
    w.clock.now(),
    w.twaps.freshId(w.clock.now()),
  );
  const written = { ...made, status, ...over };
  w.twaps.write(written);
  return written;
}
