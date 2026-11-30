import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeClients } from '../../src/core/clients';
import { Store } from '../../src/engine/db';
import { gateVenue } from '../../src/engine/venueGate';
import { gapsLeftBy, JobFile, newJob, TransferFile, type Job, type JobPerp, type OpenGap } from '../../src/server/rebalanceJob';
import { LOOKUP_WINDOW_MS } from '../../src/server/rebalanceRunner';
import { OWNER_HL_ETH, type RealizeBook } from '../unit/fixtures/realize-books';
import { gate, HOST, makeTestApp, TEST_KEY, TEST_SECRET } from './helpers/gate-nock';
import { waitFor } from './helpers/rebalance';
import { mockGateEthBook, mockRealizeAccount, ownerAccount, refuseSends } from './rebalanceWorld';

const HL_ETH = 'HYPERLIQUID_FUTURE_ETH_USDC';
const GATE_ETH_PERP = 'GATE_FUTURE_ETH_USDT';
const LIGHTER_ETH = 'LIGHTER_FUTURE_ETH_USDC';

let t: number;
let apps: FastifyInstance[];

beforeEach(() => {
  t = Date.now();
  apps = [];
});

afterEach(async () => {
  for (const app of apps) await app.close();
  nock.cleanAll();
});

const sleep = async (ms: number): Promise<void> => {
  t += ms;
};

const mockAccount = (book: RealizeBook): void => mockRealizeAccount(book, { ETH: OWNER_HL_ETH }, { transferReads: false });

function boot() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'rebalance-abandon-'));
  const getClients = () => makeClients({ key: TEST_KEY, secret: TEST_SECRET });
  const jobs = new JobFile(dataDir);
  const app = makeTestApp({
    getClients,
    rebalance: { jobs, sleep },
    transfer: { jobs: new TransferFile(dataDir) },
    engine: { store: new Store(':memory:'), venue: gateVenue(getClients), clock: { now: () => t } },
  });
  apps.push(app);
  return {
    jobs,
    ready: () => app.ready(),
    file: () => JSON.parse(readFileSync(path.join(dataDir, 'rebalance.json'), 'utf8')) as Job,
    post: (url: string, payload: Record<string, unknown> = {}) => app.inject({ method: 'POST', url, headers: HOST, payload }),
  };
}

const DELEVER_JOB = {
  makerLeg: 0 as const,
  legs: [
    { symbol: HL_ETH, exchange: 'HYPERLIQUID', base: 'ETH', side: 'SHORT' as const, before: 66, after: 33, closeQty: 33 },
    { symbol: GATE_ETH_PERP, exchange: 'GATE', base: 'ETH', side: 'LONG' as const, before: 66, after: 33, closeQty: 33 },
  ],
  boros: [],
};

const slicedJob = (over: Partial<Job>): Job => ({
  ...newJob({ route: 'mix', steps: [], amount: 0, costUsd: 30, target: [], userId: '1', kind: 'delever', delever: DELEVER_JOB, sliceCount: 14, sliceUsd: 25_000 }, t),
  ...over,
});

const tagOnlyOrder = (sentAt: number) => ({ text: `t-ab-${sentAt}`, venueId: null, sentAt, credited: 0, poc: false, price: null, side: 'SELL' as const, mid: null });

const livePair = (hl: number, gateQty: number, extra: JobPerp[] = []): JobPerp[] => [
  { symbol: HL_ETH, exchange: 'HYPERLIQUID', side: 'SHORT', qty: hl },
  { symbol: GATE_ETH_PERP, exchange: 'GATE', side: 'LONG', qty: gateQty },
  ...extra,
];

const lighterShort = (qty: number): JobPerp => ({ symbol: LIGHTER_ETH, exchange: 'LIGHTER', side: 'SHORT', qty });

const gateGap = (q: number): OpenGap => ({
  leg: { symbol: GATE_ETH_PERP, base: 'ETH', exchange: 'GATE', side: 'LONG', positionQty: 66, hedge: 'HYPERLIQUID' },
  qty: q,
  hedges: [{ symbol: HL_ETH, exchange: 'HYPERLIQUID', side: 'SHORT', qty: 66 }],
});

describe('Abandon with an add back order Gate never confirmed', () => {
  it.each([
    [0.0166, '0.0166'],
    [2_000, '2,000'],
  ])('a tag-only add back order the read cannot find past the window is named, and stores a worst-case gap, %d ETH', async (q, size) => {
    mockAccount(ownerAccount());
    gate().get(/\/api\/v4\/crossex\/orders\/.+/).query(true).reply(404, { label: 'ORDER_NOT_FOUND', message: 'not found' });
    const h = boot();
    await h.ready();
    const job = slicedJob({ status: 'halted', haltKind: 'boros', borosLeftYu: 30, haltReason: 'Add back stopped.' });
    job.steps[job.stepIndex].addBack = { qty: q, legs: [{ symbol: HL_ETH, filled: 0, order: tagOnlyOrder(t - LOOKUP_WINDOW_MS - 1) }, { symbol: GATE_ETH_PERP, filled: 0, order: null }] };
    h.jobs.write(job);

    const abandon = await h.post(`/api/rebalance/${job.id}/abandon`);

    expect(abandon.statusCode).toBe(200);
    const file = h.file();
    expect(file.status).toBe('abandoned');
    expect(file.haltReason).toBe(
      `Add back stopped: Hyperliquid 0 of ${size} ETH, Gate 0 of ${size} ETH. Gate has not confirmed the Hyperliquid add back order. Check the Hyperliquid short in Positions before you trade.`,
    );
    expect(file.steps[file.stepIndex].addBack?.legs[0].order).toBeNull();
    expect(file.openGaps).toEqual([gateGap(q)]);
  });

  it.each([0.0166, 2_000])('an unread add back leg keeps a card gap while the live perps are uneven, and none when they are even, %d ETH', async (q) => {
    mockAccount(ownerAccount());
    gate().get(/\/api\/v4\/crossex\/orders\/.+/).query(true).reply(404, { label: 'ORDER_NOT_FOUND', message: 'not found' });
    const h = boot();
    await h.ready();
    const job = slicedJob({ status: 'halted', haltKind: 'boros', borosLeftYu: 30, haltReason: 'Add back stopped.' });
    job.steps[job.stepIndex].addBack = { qty: q, legs: [{ symbol: HL_ETH, filled: 0, order: tagOnlyOrder(t - LOOKUP_WINDOW_MS - 1) }, { symbol: GATE_ETH_PERP, filled: 0, order: null }] };
    h.jobs.write(job);
    await h.post(`/api/rebalance/${job.id}/abandon`);
    h.jobs.write({ ...h.file(), borosLeftYu: 0, borosGapYu: 0 });

    const closed = h.file();
    expect(gapsLeftBy(closed, livePair(33 + q, 33))).toEqual([gateGap(q)]);
    expect(gapsLeftBy(closed, livePair(33, 33))).toEqual([]);
  });

  it.each([0.0166, 2_000])('both add back orders unread: the card names whichever perp the live sizes show is smaller, %d ETH', async (q) => {
    mockAccount(ownerAccount());
    gate().persist().get(/\/api\/v4\/crossex\/orders\/.+/).query(true).reply(404, { label: 'ORDER_NOT_FOUND', message: 'not found' });
    const h = boot();
    await h.ready();
    const job = slicedJob({ status: 'halted', haltKind: 'boros', borosLeftYu: 30, haltReason: 'Add back stopped.' });
    const old = t - LOOKUP_WINDOW_MS - 1;
    job.steps[job.stepIndex].addBack = { qty: q, legs: [{ symbol: HL_ETH, filled: 0, order: tagOnlyOrder(old) }, { symbol: GATE_ETH_PERP, filled: 0, order: { ...tagOnlyOrder(old + 1), side: 'BUY' as const } }] };
    h.jobs.write(job);
    await h.post(`/api/rebalance/${job.id}/abandon`);

    const closed = h.file();
    expect(gapsLeftBy(closed, livePair(33 + q, 33))).toEqual([gateGap(q)]);
    expect(gapsLeftBy(closed, livePair(33, 33 + q))).toEqual([expect.objectContaining({ qty: q, leg: expect.objectContaining({ symbol: HL_ETH, side: 'SHORT' }) })]);
    expect(gapsLeftBy(closed, livePair(33 + q, 33 + q))).toEqual([]);
  });
});

describe('the stored add back gap reads only its own hedge', () => {
  it.each([0.0166, 2_000])('the pair evened plus a Lighter short of 500 gives no gap; the pair uneven still gives the gap, %d ETH', async (q) => {
    mockAccount(ownerAccount());
    const h = boot();
    await h.ready();
    const job = slicedJob({ status: 'halted', haltKind: 'boros', borosLeftYu: 30, haltReason: 'Add back stopped.' });
    job.steps[job.stepIndex].addBack = { qty: q, legs: [{ symbol: HL_ETH, filled: q, order: null }, { symbol: GATE_ETH_PERP, filled: 0, order: null }] };
    h.jobs.write(job);
    await h.post(`/api/rebalance/${job.id}/abandon`);

    const closed = h.file();
    expect(gapsLeftBy(closed, livePair(33 + q, 33 + q, [lighterShort(500)]))).toEqual([]);
    expect(gapsLeftBy(closed, livePair(33 + q, 33, [lighterShort(500)]))).toEqual([gateGap(q)]);
  });
});

describe('a new Delever keeps the gaps the last job left', () => {
  it.each([0.0166, 2_000])('a stored add back gap survives a new Delever start, %d ETH', async (q) => {
    mockAccount(ownerAccount());
    mockGateEthBook();
    refuseSends();
    const h = boot();
    await h.ready();
    const stored: OpenGap = { ...gateGap(q), leg: { ...gateGap(q).leg, positionQty: 66 + q } };
    h.jobs.write(slicedJob({ status: 'abandoned', openGaps: [stored] }));
    const ask = { perps: [{ symbol: HL_ETH, qty: 10 }, { symbol: GATE_ETH_PERP, qty: 10 }], boros: [], exec: 'maker' };
    const plan = (await h.post('/api/rebalance/delever/plan', ask)).json().data;

    const res = await h.post('/api/rebalance', { kind: 'delever', exec: 'maker', costUsd: plan.estimates.maker.totalUsd, delever: ask });

    expect(res.statusCode).toBe(202);
    expect(h.file().openGaps).toEqual([stored]);
    expect(h.file().before?.perps).toEqual(livePair(66, 66));
    await waitFor(() => h.file().status === 'halted', 'the halt');
  });
});
