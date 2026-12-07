import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { haltReasonFor } from '../../src/server/rebalanceJob';
import { ENGINE_MISSING } from '../../src/server/slices/child';
import { TwapStore } from '../../src/server/twap/twapJob';
import { A_CONTRACT, B_CONTRACT } from '../unit/engine-sim';
import { HOST, makeTestApp } from './helpers/gate-nock';
import { waitFor } from './helpers/rebalance';
import { bootTwapWorld, get, pass, post, ruleRow, settle, startBody, startTwap, type TwapWorld, writeTwap } from './helpers/twapWorld';

const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  nock.cleanAll();
});

const GATE_BTC = 'GATE_FUTURE_BTC_USDT';
const OKX_BTC = 'OKX_FUTURE_BTC_USDT';
const BTC_DEAL = { a: { symbol: GATE_BTC, side: 'BUY' }, b: { symbol: OKX_BTC, side: 'SELL' } };

function boot(): TwapWorld {
  const w = bootTwapWorld(apps);
  w.gate.rules = [ruleRow(A_CONTRACT), ruleRow(B_CONTRACT), ruleRow(GATE_BTC), ruleRow(OKX_BTC)];
  w.venue.refPrices.set(GATE_BTC, '2500');
  w.venue.refPrices.set(OKX_BTC, '2500');
  return w;
}

describe('/api/twap', { timeout: 60_000 }, () => {
  it('POST starts a TWAP with a tw id and its first slice', async () => {
    const w = boot();
    const res = await post(w, 'twap', startBody());
    expect(res.statusCode, res.body).toBe(202);
    const { id } = res.json().data;
    expect(id).toMatch(/^tw[0-9a-z]+$/);
    await settle(w);
    expect(w.twaps.read(id)).toMatchObject({ kind: 'twap', status: 'running', twap: { slices: 12, sliceIndex: 1 } });
    expect(w.store.getPair(`${id}-s1-1`)).not.toBeNull();
    expect(w.jobs.read()).toBeNull();
  });

  it('GET lists the live TWAPs first, then the ended ones, each with its run view', async () => {
    const w = boot();
    const ended = writeTwap(w, 'done');
    const live = await startTwap(w);
    const res = await get(w, 'twap');
    expect(res.statusCode, res.body).toBe(200);
    const jobs = res.json().data.jobs as Array<Record<string, unknown> & { id: string }>;
    expect(jobs.map((job) => job.id)).toEqual([live, ended.id]);
    expect(jobs[0]).toMatchObject({ status: 'running', twap: { slice: 1, of: 12 }, child: { id: `${live}-s1-1`, slice: 1 } });
    expect(jobs[0].legs).toHaveLength(2);
    expect(jobs[0].fees).toMatchObject({ readUsd: 0 });
    expect(jobs[1]).toMatchObject({ status: 'done', child: null });
  });

  it('GET :id returns one TWAP with its view, and refuses an id it does not know', async () => {
    const w = boot();
    const id = await startTwap(w);
    const one = await get(w, `twap/${id}`);
    expect(one.statusCode, one.body).toBe(200);
    expect(one.json().data).toMatchObject({ id, status: 'running', twap: { slice: 1 } });
    const unknown = await get(w, 'twap/twnope');
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().error.message).toBe('unknown TWAP twnope');
  });

  it('a TWAP whose run throws halts with the error, rather than staying running with no loop', async () => {
    const w = boot();
    const id = await startTwap(w);
    const broken = new Error('disk gone');
    const getPair = w.store.getPair.bind(w.store);
    w.store.getPair = () => {
      throw broken;
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const wake of w.waiters.splice(0)) wake();
    await waitFor(() => w.twaps.read(id)?.status === 'halted', 'the halt');
    w.store.getPair = getPair;
    errors.mockRestore();
    expect(w.twaps.read(id)).toMatchObject({ status: 'halted', haltKind: 'error', haltReason: haltReasonFor(broken) });
  });

  it('a TWAP resumed with no order engine halts with the engine text', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'twap-no-engine-'));
    const twaps = new TwapStore(dataDir);
    const app = makeTestApp({ dataDir, engine: undefined, twaps: { jobs: twaps } });
    apps.push(app);
    const w = { twaps, clock: { now: () => Date.now() } } as unknown as TwapWorld;
    const job = writeTwap(w, 'halted', { haltKind: 'restart', haltReason: 'The app restarted during the run. Nothing failed. Press Resume.' });
    const res = await app.inject({ method: 'POST', url: `/api/twap/${job.id}/resume`, headers: HOST, payload: {} });
    expect(res.statusCode, res.body).toBe(200);
    expect(twaps.read(job.id)).toMatchObject({ status: 'halted', haltKind: 'error', haltReason: ENGINE_MISSING });
  });

  it('pause, resume and stop move the TWAP through its states', async () => {
    const w = boot();
    const id = await startTwap(w);
    const paused = await post(w, `twap/${id}/pause`);
    expect(paused.statusCode, paused.body).toBe(200);
    expect(paused.json().data).toMatchObject({ status: 'running', pauseRequested: true });
    expect(w.store.getPair(`${id}-s1-1`)!.mode).toBe('STOPPING');
    w.store.updatePair(`${id}-s1-1`, { mode: 'DONE' });
    await pass(w);
    expect(w.twaps.read(id)).toMatchObject({ status: 'halted', paused: true });
    const again = await post(w, `twap/${id}/pause`);
    expect(again.statusCode).toBe(409);
    const resumed = await post(w, `twap/${id}/resume`);
    expect(resumed.statusCode, resumed.body).toBe(200);
    expect(resumed.json().data).toMatchObject({ status: 'running', paused: false });
    const stopped = await post(w, `twap/${id}/stop`);
    expect(stopped.statusCode, stopped.body).toBe(200);
    expect(stopped.json().data).toMatchObject({ status: 'abandoned' });
    expect((await post(w, `twap/${id}/stop`)).statusCode).toBe(409);
    expect((await post(w, `twap/${id}/resume`)).statusCode).toBe(409);
  });

  it('fix refuses a TWAP with nothing to fix and an unknown action', async () => {
    const w = boot();
    const halted = writeTwap(w, 'halted', { haltKind: 'restart' });
    const nothing = await post(w, `twap/${halted.id}/fix`, { action: 'market' });
    expect(nothing.statusCode).toBe(409);
    expect(nothing.json().error.message).toBe('Nothing is left to fix.');
    const bad = await post(w, `twap/${halted.id}/fix`, { action: 'add-back' });
    expect(bad.statusCode).toBe(400);
    const running = writeTwap(w, 'running');
    expect((await post(w, `twap/${running.id}/fix`, { action: 'unwind' })).statusCode).toBe(409);
  });

  it('the old POST /rebalance {kind:twap} still starts a TWAP in the TWAP store', async () => {
    const w = boot();
    const res = await post(w, 'rebalance', { kind: 'twap', ...startBody() });
    expect(res.statusCode, res.body).toBe(202);
    await settle(w);
    expect(w.twaps.read(res.json().data.id)).toMatchObject({ status: 'running' });
    expect(w.jobs.read()).toBeNull();
  });

  it('a repeated client id returns its TWAP, across every TWAP kept, and starts nothing new', async () => {
    const w = boot();
    const first = await startTwap(w);
    const second = await startTwap(w, { clientId: 'client-btc' }, BTC_DEAL);
    const repeat = await post(w, 'twap', startBody());
    expect(repeat.statusCode, repeat.body).toBe(202);
    expect(repeat.json().data.id).toBe(first);
    expect((await post(w, `twap/${first}/stop`)).statusCode).toBe(200);
    const afterStop = await post(w, 'twap', startBody());
    expect(afterStop.json().data.id).toBe(first);
    expect(w.twaps.list().map((job) => job.id).sort()).toEqual([first, second].sort());
  });
});
