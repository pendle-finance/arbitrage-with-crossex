import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterEach, describe, expect, it } from 'vitest';
import { isChildOf, type Job, newJob, pendingStep } from '../../src/server/rebalanceJob';
import { A_CONTRACT, B_CONTRACT } from '../unit/engine-sim';
import {
  bootTwapWorld,
  plainDeal,
  post,
  ruleRow,
  runToEnd,
  settle,
  startBody,
  startTwap,
  type TwapWorld,
  writeTwap,
} from './helpers/twapWorld';

const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  nock.cleanAll();
});

const GATE_BTC = 'GATE_FUTURE_BTC_USDT';
const OKX_BTC = 'OKX_FUTURE_BTC_USDT';
const TWAP_ETH = 'A TWAP is trading ETH_USDC on Hyperliquid. Wait for it to end, or stop it.';
const RUNNING_TEXT = 'A TWAP is running. Plain orders and transfers wait until it ends; another TWAP may run on other markets.';

/** A world whose venue also prices and trades BTC. */
function bootWithBtc(): TwapWorld {
  const w = bootTwapWorld(apps);
  w.gate.rules = [ruleRow(A_CONTRACT), ruleRow(B_CONTRACT), ruleRow(GATE_BTC), ruleRow(OKX_BTC)];
  w.venue.refPrices.set(GATE_BTC, '2500');
  w.venue.refPrices.set(OKX_BTC, '2500');
  return w;
}

function deleverOn(w: TwapWorld, a: string, b: string, over: Partial<Job> = {}): Job {
  const job = {
    ...newJob(
      {
        route: 'mix',
        steps: [],
        amount: 0,
        costUsd: 0,
        target: [],
        userId: null,
        kind: 'delever',
        delever: {
          makerLeg: 0,
          legs: [
            { symbol: a, exchange: a.split('_')[0], base: a.split('_')[2], side: 'LONG', before: 2, after: 1, closeQty: 1 },
            { symbol: b, exchange: b.split('_')[0], base: b.split('_')[2], side: 'SHORT', before: 2, after: 1, closeQty: 1 },
          ],
          boros: [],
        },
      },
      w.clock.now(),
    ),
    ...over,
  };
  w.jobs.write(job);
  return job;
}

const position = (symbol: string, qty: string) => ({
  user_id: '1234567',
  position_id: `p-${symbol}`,
  symbol,
  position_side: 'NONE',
  position_qty: qty,
  position_value: String(Math.abs(Number(qty)) * 2500),
  upnl: '0',
  upnl_rate: '0',
  entry_price: '2500',
  mark_price: '2500',
  leverage: '5',
  max_leverage: '50',
  initial_margin: String((Math.abs(Number(qty)) * 2500) / 5),
  maintenance_margin: '1',
  fee: '0',
  funding_fee: '0',
  funding_time: '1751500800000',
  create_time: '1751000000000',
  update_time: '1751500000000',
  closed_pnl: '0',
});

const DELEVER_START = (symbol: string) => ({ kind: 'delever', exec: 'maker', costUsd: 0, delever: { perps: [{ symbol, qty: 1 }], boros: [], exec: 'maker' } });

describe('runs that overlap', { timeout: 60_000 }, () => {
  it('a TWAP on ETH runs to its end beside a live Delever on BTC, whose children pass the deal lock', async () => {
    const w = bootWithBtc();
    w.gate.positions = [position(GATE_BTC, '2'), position(OKX_BTC, '-2')];
    await w.app.ready();
    const delever = deleverOn(w, GATE_BTC, OKX_BTC);
    const id = await startTwap(w, { durationSec: 600, slices: 2 }, { qty: '0.304' });
    const child = await post(w, 'deals', plainDeal(`${delever.id}-s1-1`, { a: { symbol: GATE_BTC, side: 'SELL', reduceOnly: true }, b: { symbol: OKX_BTC, side: 'BUY', reduceOnly: true } }));
    expect(child.statusCode, child.body).toBe(202);
    await runToEnd(w, id);
    expect(w.jobs.read()).toMatchObject({ id: delever.id, status: 'running' });
    expect(w.store.getPair(`${delever.id}-s1-1`)).not.toBeNull();
    const truth = w.venue.truth();
    expect(truth.aTrue).toBe(truth.bTrue);
  });

  it('a Delever on the contracts of a halted TWAP gets 409, and one on other contracts passes the lock', async () => {
    const w = bootWithBtc();
    writeTwap(w, 'halted', { haltKind: 'error' });
    const clash = await post(w, 'rebalance', DELEVER_START(A_CONTRACT));
    expect(clash.statusCode, clash.body).toBe(409);
    expect(clash.json().error.message).toBe(TWAP_ETH);
    expect(w.jobs.read()).toBeNull();
    const other = await post(w, 'rebalance', DELEVER_START(GATE_BTC));
    expect(other.json().error?.message).not.toBe(TWAP_ETH);
  });

  it('a TWAP on the contracts of a running Delever gets 409', async () => {
    const w = bootWithBtc();
    await w.app.ready();
    deleverOn(w, A_CONTRACT, B_CONTRACT);
    const res = await post(w, 'twap', startBody());
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.message).toBe('A Delever is trading ETH_USDC on Hyperliquid. Wait for it to end, or abandon it.');
    expect(w.twaps.list()).toEqual([]);
  });

  it('two TWAPs on one contract: the second gets 409; on two contracts both run', async () => {
    const w = bootWithBtc();
    const first = await startTwap(w);
    const same = await post(w, 'twap', startBody({ clientId: 'client-2' }));
    expect(same.statusCode, same.body).toBe(409);
    expect(same.json().error.message).toBe(TWAP_ETH);
    const second = await startTwap(w, { clientId: 'client-3' }, { a: { symbol: GATE_BTC, side: 'BUY' }, b: { symbol: OKX_BTC, side: 'SELL' } });
    expect(w.twaps.live().map((job) => [job.id, job.status]).sort()).toEqual([
      [first, 'running'],
      [second, 'running'],
    ].sort());
    expect(w.store.getPair(`${first}-s1-1`)).not.toBeNull();
    expect(w.store.getPair(`${second}-s1-1`), JSON.stringify(w.twaps.read(second))).not.toBeNull();
    expect(w.store.getPair(`${second}-s1-1`)!.a.contract).toBe(GATE_BTC);
  });

  it('two TWAP starts on one contract at the same moment make one TWAP', async () => {
    const w = bootWithBtc();
    const [one, two] = await Promise.all([post(w, 'twap', startBody({ clientId: 'client-a' })), post(w, 'twap', startBody({ clientId: 'client-b' }))]);
    expect([one.statusCode, two.statusCode].sort()).toEqual([202, 409]);
    await settle(w);
    expect(w.twaps.list()).toHaveLength(1);
    expect(w.store.listPairs().filter((pair) => isChildOf(w.twaps.list()[0].id, pair.id))).toHaveLength(1);
  });

  it('a TWAP start and a Delever start on one contract at the same moment: only one runs', async () => {
    const w = bootWithBtc();
    await w.app.ready();
    const [twap, delever] = await Promise.all([post(w, 'twap', startBody()), post(w, 'rebalance', DELEVER_START(A_CONTRACT))]);
    const started = [twap.statusCode === 202, w.jobs.read() !== null].filter(Boolean);
    expect(started.length, `${twap.body} ${delever.body}`).toBeLessThanOrEqual(1);
    if (twap.statusCode === 202) expect(w.jobs.read()).toBeNull();
  });

  it('a plain deal is refused while a TWAP runs, even one on other contracts', async () => {
    const w = bootWithBtc();
    await startTwap(w, {}, { a: { symbol: GATE_BTC, side: 'BUY' }, b: { symbol: OKX_BTC, side: 'SELL' } });
    const res = await post(w, 'deals', plainDeal('deal-plain-1'));
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.message).toBe(RUNNING_TEXT);
  });
});

describe('Clear debt and a TWAP never overlap', { timeout: 60_000 }, () => {
  /** A Move job whose To spot step is sent and not done. */
  function sentMove(w: TwapWorld, status: 'running' | 'halted'): Job {
    const toSpot = { ...pendingStep('To spot', { round: 1, planned: 20, arrives: null, borrowLeft: null, from: 'CROSSEX', to: 'HYPERLIQUID' }), status: 'running' as const, startedAt: w.clock.now(), text: 't-rbx1', sentAt: w.clock.now() };
    const job = { ...newJob({ route: 'mix', steps: [], amount: 20, costUsd: 0, target: [], userId: null }, w.clock.now()), kind: 'move' as const, steps: [toSpot], status };
    w.jobs.write(job);
    return job;
  }

  it.each([
    ['running', 'Clear debt is running. Start the TWAP once it ends, or abandon it.'],
    ['halted', 'Clear debt is paused or stopped. Start the TWAP once it ends, or abandon it.'],
  ] as const)('a TWAP start gets 409 while a Move is %s, and starts once it ends', async (status, text) => {
    const w = bootWithBtc();
    await w.app.ready();
    const move = sentMove(w, status);
    const res = await post(w, 'twap', startBody());
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.message).toBe(text);
    expect(w.twaps.list()).toEqual([]);
    move.status = 'done';
    w.jobs.write(move);
    const id = await startTwap(w);
    expect(w.store.getPair(`${id}-s1-1`)).not.toBeNull();
  });

  it('a TWAP start on other contracts gets 409 while a Realize is halted', async () => {
    const w = bootWithBtc();
    await w.app.ready();
    const realize = { ...newJob({ route: 'mix', steps: [], amount: 10, costUsd: 0, target: [], userId: null, kind: 'realize' }, w.clock.now()), status: 'halted' as const };
    w.jobs.write(realize);
    const res = await post(w, 'twap', startBody({}, { a: { symbol: GATE_BTC, side: 'BUY' }, b: { symbol: OKX_BTC, side: 'SELL' } }));
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.message).toBe('Clear debt is paused or stopped. Start the TWAP once it ends, or abandon it.');
  });

  it('a halted Move does not resume while a TWAP is live; it passes the lock once the TWAP ends', async () => {
    const w = bootWithBtc();
    await w.app.ready();
    const move = sentMove(w, 'halted');
    const twap = writeTwap(w, 'halted', { paused: true });
    const res = await post(w, `rebalance/${move.id}/resume`);
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.message).toBe('A TWAP is paused or stopped. Clear debt and transfers wait until it ends. Resume it or stop it.');
    expect(w.jobs.read()).toMatchObject({ id: move.id, status: 'halted' });
    w.twaps.write({ ...twap, status: 'running' });
    const running = await post(w, `rebalance/${move.id}/resume`);
    expect(running.json().error.message).toBe('A TWAP is running. Clear debt and transfers wait until it ends.');
    w.twaps.write({ ...twap, status: 'abandoned' });
    const after = await post(w, `rebalance/${move.id}/resume`);
    expect(after.statusCode, after.body).toBe(200);
    expect(w.jobs.read()).toMatchObject({ id: move.id, status: 'running' });
  });

  it('a halted Delever on other contracts resumes beside a live TWAP', async () => {
    const w = bootWithBtc();
    await w.app.ready();
    writeTwap(w, 'running');
    const delever = deleverOn(w, GATE_BTC, OKX_BTC, { status: 'halted' });
    const res = await post(w, `rebalance/${delever.id}/resume`);
    expect(res.statusCode, res.body).toBe(200);
    expect(w.jobs.read()).toMatchObject({ id: delever.id, status: 'running' });
  });
});
