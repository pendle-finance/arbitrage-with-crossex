/**
 * The slow account read on /fix and /resume is a window where another request
 * can change the job or take the money lock. These drive the real HTTP handlers
 * and hold the account read open to land a second request inside that window.
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeClients } from '../../src/core/clients';
import { Store } from '../../src/engine/db';
import { gateVenue } from '../../src/engine/venueGate';
import { TtlCache } from '../../src/server/cache';
import { childIdFor, JobFile, newJob, TransferFile, type Job } from '../../src/server/rebalanceJob';
import { HOST, makeTestApp, TEST_KEY, TEST_SECRET } from './helpers/gate-nock';
import { waitFor } from './helpers/rebalance';

const HL_ETH = 'HYPERLIQUID_FUTURE_ETH_USDC';
const GATE_ETH_PERP = 'GATE_FUTURE_ETH_USDT';
const FIX_RUNNING = 'A fix is still running. Wait for it to finish.';
const DEAL_RUNNING = 'A deal is still running. Wait for it to finish.';

let apps: FastifyInstance[];

beforeEach(() => {
  apps = [];
});

afterEach(async () => {
  for (const app of apps) await app.close();
  nock.cleanAll();
});

/** Holds every `account` read open until the test resolves it, so a second
 * request can arrive while the first is parked on it. */
class GatedCache extends TtlCache {
  armed = false;
  waiters = 0;
  private gate: Promise<{ value: unknown; stale: boolean }> | null = null;
  private resolveFn: ((v: { value: unknown; stale: boolean }) => void) | null = null;

  armAccount(): void {
    this.armed = true;
    this.gate = new Promise((r) => {
      this.resolveFn = r;
    });
  }

  resolveAccount(userId: string): void {
    this.armed = false;
    this.resolveFn?.({ value: { userId }, stale: false });
  }

  // biome-ignore lint/suspicious/noExplicitAny: test override mirrors TtlCache.get
  async get<T>(key: string, ttlMs: number, fetch: () => Promise<T>, opts?: { fresh?: boolean }): Promise<{ value: T; stale: boolean }> {
    if (key === 'account' && this.armed && this.gate) {
      this.waiters += 1;
      return (await this.gate) as { value: T; stale: boolean };
    }
    return super.get(key, ttlMs, fetch, opts);
  }
}

const DELEVER_JOB = {
  makerLeg: 0 as const,
  legs: [
    { symbol: HL_ETH, exchange: 'HYPERLIQUID', base: 'ETH', side: 'SHORT' as const, before: 66, after: 33, closeQty: 33 },
    { symbol: GATE_ETH_PERP, exchange: 'GATE', base: 'ETH', side: 'LONG' as const, before: 66, after: 33, closeQty: 33 },
  ],
  boros: [],
};

const leg = (symbol: string, side: 'BUY' | 'SELL') => ({ contract: symbol, side, lot: '0.001', minSize: '0.001', minNotional: '0', tick: '0.01' });

const pairRow = (id: string, mode: 'HALTED' | 'OPENING') => ({
  id,
  mode,
  a: leg(GATE_ETH_PERP, 'BUY'),
  b: leg(HL_ETH, 'SELL'),
  targetQty: '0.152',
  limitPrice: '3000',
  pricePolicy: 'touch' as const,
  deadlineAt: null,
  makerNotBefore: 0,
  hedgeNotBefore: 0,
  pocRejects: 0,
  hedgeRejectStreak: 0,
  maxClip: null,
  clipBandBp: null,
  repegBehindBp: 5 as const,
  repegAutoBp: 5 as const,
  repegNotBefore: 0,
  haltKind: null,
  haltReason: null,
  reportJson: null,
  createdAt: 1_000,
});

interface World {
  app: FastifyInstance;
  store: Store;
  jobs: JobFile;
  cache: GatedCache;
  file: () => Job;
  post: (url: string) => Promise<Awaited<ReturnType<FastifyInstance['inject']>>>;
}

function boot(sleep: (ms: number) => Promise<void> = async () => undefined): World {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'resume-race-'));
  const getClients = () => makeClients({ key: TEST_KEY, secret: TEST_SECRET });
  const store = new Store(':memory:');
  const jobs = new JobFile(dataDir);
  const cache = new GatedCache();
  const app = makeTestApp({
    getClients,
    cache,
    dataDir,
    rebalance: { jobs, sleep },
    transfer: { jobs: new TransferFile(dataDir) },
    engine: { store, venue: gateVenue(getClients), clock: { now: () => Date.now() } },
  });
  apps.push(app);
  return {
    app,
    store,
    jobs,
    cache,
    file: () => JSON.parse(readFileSync(path.join(dataDir, 'rebalance.json'), 'utf8')) as Job,
    post: (url: string) => app.inject({ method: 'POST', url, headers: HOST, payload: {} }),
  };
}

const haltedJob = (over: Partial<Job> = {}): Job => ({
  ...newJob({ route: 'mix', steps: [], amount: 0, costUsd: 30, target: [], userId: '1', kind: 'delever', delever: DELEVER_JOB, sliceCount: 14, sliceUsd: 25_000 }, Date.now()),
  status: 'halted',
  haltKind: 'hedge-margin',
  ...over,
});

describe('a slow account read is not a window for two requests to both act', () => {
  it('refuses a resume whose account read lands after an abandon has started, then lets the abandon finish', async () => {
    let released = false;
    let releaseSleep!: () => void;
    const sleepGate = new Promise<void>((r) => {
      releaseSleep = () => {
        released = true;
        r();
      };
    });
    let sleepCalls = 0;
    const sleep = async (_ms: number): Promise<void> => {
      sleepCalls += 1;
      if (!released) await sleepGate;
    };
    const w = boot(sleep);
    await w.app.ready();

    const job = haltedJob({ haltKind: null });
    w.jobs.write(job);
    const childId = childIdFor(job.id, 1, 1);
    w.store.createPair(pairRow(childId, 'HALTED'));
    const pending = w.store.insertPendingOrder({ pairId: childId, leg: 'A', kind: 'maker', side: 'BUY', qty: '0.152', price: '3000', tif: 'poc', now: Date.now() });

    w.cache.armAccount();
    const pResume = w.post(`/api/rebalance/${job.id}/resume`);
    await waitFor(() => w.cache.waiters >= 1, 'resume parks on the account read');

    const pAbandon = w.post(`/api/rebalance/${job.id}/abandon`);
    let abandonDone = false;
    void pAbandon.then(() => {
      abandonDone = true;
    });
    await waitFor(() => sleepCalls >= 1, 'abandon parks waiting for the child to settle');

    w.cache.resolveAccount('1');
    const resume = await pResume;
    expect(resume.statusCode, resume.body).toBe(409);
    expect(resume.json().error.message).toBe(FIX_RUNNING);
    expect(w.file().status).not.toBe('running');
    expect(abandonDone).toBe(false);

    w.store.updateOrder(childId, 'A', pending.seq, { state: 'CLOSED', cumQty: '0.152', avgFillPrice: '3000', resolvedAt: Date.now() });
    releaseSleep();
    const abandon = await pAbandon;
    expect(abandon.statusCode, abandon.body).toBe(200);
    expect(w.file().status).toBe('abandoned');
  });

  it('lets exactly one of a fix and a resume act when both read the account in the same window', async () => {
    const w = boot();
    await w.app.ready();
    w.jobs.write(haltedJob());

    const id = w.file().id;
    w.cache.armAccount();
    const pFix = w.app.inject({ method: 'POST', url: `/api/rebalance/${id}/fix`, headers: HOST, payload: { action: 'unwind' } });
    await waitFor(() => w.cache.waiters >= 1, 'fix parks on the account read');
    const pResume = w.post(`/api/rebalance/${id}/resume`);
    await waitFor(() => w.cache.waiters >= 2, 'resume parks on the account read too');

    w.cache.resolveAccount('1');
    const [fix, resume] = await Promise.all([pFix, pResume]);
    expect(fix.statusCode, fix.body).toBe(200);
    expect(resume.statusCode, resume.body).toBe(409);
    expect(resume.json().error.message).toBe(FIX_RUNNING);
    expect(w.file().status).not.toBe('running');
  });

  it('refuses a fix when a working deal takes the money lock during its account read', async () => {
    const w = boot();
    await w.app.ready();
    w.jobs.write(haltedJob());
    const id = w.file().id;

    w.cache.armAccount();
    const pFix = w.app.inject({ method: 'POST', url: `/api/rebalance/${id}/fix`, headers: HOST, payload: { action: 'unwind' } });
    await waitFor(() => w.cache.waiters >= 1, 'fix parks on the account read');

    w.store.createPair(pairRow('deal-manual-1', 'OPENING'));
    w.cache.resolveAccount('1');
    const fix = await pFix;
    expect(fix.statusCode, fix.body).toBe(409);
    expect(fix.json().error.message).toBe(DEAL_RUNNING);
    expect(w.file().status).toBe('halted');
  });

  it('refuses a fix whose halted job was abandoned during its account read', async () => {
    const w = boot();
    await w.app.ready();
    w.jobs.write(haltedJob());
    const id = w.file().id;

    w.cache.armAccount();
    const pFix = w.app.inject({ method: 'POST', url: `/api/rebalance/${id}/fix`, headers: HOST, payload: { action: 'unwind' } });
    await waitFor(() => w.cache.waiters >= 1, 'fix parks on the account read');

    const abandon = await w.post(`/api/rebalance/${id}/abandon`);
    expect(abandon.statusCode, abandon.body).toBe(200);
    expect(w.file().status).toBe('abandoned');

    w.cache.resolveAccount('1');
    const fix = await pFix;
    expect(fix.statusCode, fix.body).toBe(409);
    expect(fix.json().error.message).toBe(`rebalance ${id} is abandoned`);
    expect(w.file().status).toBe('abandoned');
  });
});
