import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { JobFile } from '../../src/server/rebalanceJob';
import { migrateTwapOut, newTwapJob, parseTwapJob, TWAP_HISTORY, type TwapJob, TwapStore } from '../../src/server/twap/twapJob';

const T0 = Date.UTC(2026, 11, 4, 9, 0, 0);

const dir = (): string => fs.mkdtempSync(path.join(tmpdir(), 'twap-store-'));

const deal = {
  a: { symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY' as const },
  b: { symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', side: 'SELL' as const },
  execution: 'maker' as const,
  totalQty: '1.2',
  coin: 'ETH',
  rules: [],
};

const plan = { slices: 12, sliceQty: '0.1', lastQty: '0.1', intervalSec: 300, durationSec: 3600, takerAfterSec: 240 };

const made = (at: number, over: Partial<TwapJob> = {}): TwapJob => ({
  ...newTwapJob({ userId: 'u1', deal, plan, makerLeg: 'a', repegBehindBp: 5, takerAfterSec: 240, clientId: `c-${at}` }, at),
  ...over,
});

/** A TWAP as builds before twaps.json saved it: the rebalance job, kind twap. */
const legacyTwap = (over: Record<string, unknown> = {}) => ({
  id: 'mj3k2f1a',
  userId: '1',
  goal: 'even',
  route: 'mix',
  amount: 1.2,
  costUsd: null,
  target: null,
  status: 'running',
  stepIndex: 0,
  steps: [],
  fundsAt: 'CROSSEX',
  haltReason: null,
  tagCount: 0,
  createdAt: T0,
  updatedAt: T0,
  realize: null,
  kind: 'twap',
  exec: 'maker',
  slice: null,
  notHedgedQty: 0,
  followMisses: 0,
  follow: null,
  borosGapYu: 0,
  borosLeftYu: 0,
  feeSoFarUsd: 0,
  estimate: null,
  pauseRequested: false,
  paused: false,
  delever: null,
  imUsedNow: null,
  imUsedEnd: null,
  imUsedStart: null,
  totalCostUsd: null,
  retryConverts: 0,
  haltKind: null,
  sleptFrom: null,
  sleptTo: null,
  twap: {
    deal,
    durationSec: 3600,
    intervalSec: 300,
    slices: 12,
    sliceQty: '0.1',
    sliceIndex: 3,
    nextAt: T0 + 900_000,
    carryQty: '0.02',
    behindQty: '0.01',
    replan: false,
    makerLeg: 'a',
    repegBehindBp: 5,
    takerAfterSec: 240,
    clientId: 'client-old',
    startedAt: T0,
  },
  ...over,
});

const writeLegacy = (dataDir: string, job: unknown): void => fs.writeFileSync(path.join(dataDir, 'rebalance.json'), JSON.stringify(job));

const fileOf = (dataDir: string): { v: number; jobs: TwapJob[] } => JSON.parse(fs.readFileSync(path.join(dataDir, 'twaps.json'), 'utf8'));

describe('twap job', () => {
  it('a new TWAP id starts with tw, so it never equals a rebalance id', () => {
    const job = made(T0);
    expect(job.id).toBe(`tw${T0.toString(36)}`);
    expect(job.id).not.toBe(T0.toString(36));
    expect(job).toMatchObject({ kind: 'twap', status: 'running', paused: false, notHedgedQty: 0, twap: { sliceIndex: 0, nextAt: T0, startedAt: T0 } });
  });

  it('a second TWAP in the same millisecond gets the next id', () => {
    const store = new TwapStore(dir(), () => T0);
    store.write(made(T0));
    const id = store.freshId(T0);
    expect(id).toBe(`tw${(T0 + 1).toString(36)}`);
    expect(store.read(id)).toBeNull();
  });

  it('parse keeps the TWAP fields and drops what a TWAP does not use', () => {
    const parsed = parseTwapJob({ ...made(T0), steps: [], goal: 'even', haltKind: 'nonsense', follow: 'x' });
    expect(parsed).not.toBeNull();
    expect(parsed).not.toHaveProperty('steps');
    expect(parsed).not.toHaveProperty('goal');
    expect(parsed?.haltKind).toBeNull();
    expect(parsed?.follow).toBeNull();
  });

  it('parse reads a TWAP saved with the old waiting note, and leaves the note out', () => {
    const parsed = parseTwapJob({ ...made(T0), waiting: 'Waiting for the cash transfer to finish.', endNote: null });
    expect(parsed).toMatchObject({ id: made(T0).id, status: 'running' });
    expect(parsed).not.toHaveProperty('waiting');
  });

  it('parse refuses a TWAP with no slice state', () => {
    expect(parseTwapJob({ ...made(T0), twap: null })).toBeNull();
    expect(parseTwapJob({ ...made(T0), status: 'lost' })).toBeNull();
    expect(parseTwapJob({ ...made(T0), id: 7 })).toBeNull();
    expect(parseTwapJob(null)).toBeNull();
  });
});

describe('TwapStore', () => {
  it('reads every TWAP back from disk and writes owner-only JSON', () => {
    const dataDir = dir();
    const store = new TwapStore(dataDir, () => T0);
    store.write(made(T0));
    store.write(made(T0 + 1));
    const again = new TwapStore(dataDir, () => T0);
    expect(again.list().map((job) => job.id)).toEqual([`tw${(T0 + 1).toString(36)}`, `tw${T0.toString(36)}`]);
    expect(fileOf(dataDir).v).toBe(1);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dataDir, 'twaps.json')).mode & 0o777).toBe(0o600);
  });

  it('read returns the same object each time, so the route and the runner change one TWAP', () => {
    const dataDir = dir();
    new TwapStore(dataDir, () => T0).write(made(T0));
    const store = new TwapStore(dataDir, () => T0);
    const id = `tw${T0.toString(36)}`;
    const runner = store.read(id)!;
    const route = store.read(id)!;
    expect(route).toBe(runner);
    route.pauseRequested = true;
    store.write(route);
    expect(runner.pauseRequested).toBe(true);
    expect(store.list()[0]).toBe(runner);
  });

  it('drops a broken entry alone and keeps the rest', () => {
    const dataDir = dir();
    const good = made(T0);
    fs.writeFileSync(path.join(dataDir, 'twaps.json'), JSON.stringify({ v: 1, jobs: [good, { id: 'tw-bad', status: 'running' }, 'junk'] }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const store = new TwapStore(dataDir, () => T0);
    expect(store.list().map((job) => job.id)).toEqual([good.id]);
    expect(errors).toHaveBeenCalledTimes(2);
    errors.mockRestore();
  });

  it('drops an entry whose deal legs are broken, as any other broken entry', () => {
    const dataDir = dir();
    const good = made(T0);
    const legless = { ...made(T0 + 1), twap: { ...made(T0 + 1).twap, deal: { ...deal, a: null } } };
    const sideless = { ...made(T0 + 2), twap: { ...made(T0 + 2).twap, deal: { ...deal, b: { symbol: 'HYPERLIQUID_FUTURE_ETH_USDC' } } } };
    const nameless = { ...made(T0 + 3), twap: { ...made(T0 + 3).twap, deal: { ...deal, a: { symbol: '', side: 'BUY' } } } };
    const single = { ...made(T0 + 4), twap: { ...made(T0 + 4).twap, deal: { ...deal, b: null } } };
    fs.writeFileSync(path.join(dataDir, 'twaps.json'), JSON.stringify({ v: 1, jobs: [good, legless, sideless, nameless, single] }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const store = new TwapStore(dataDir, () => T0);
    expect(store.list().map((job) => job.id)).toEqual([single.id, good.id]);
    expect(errors).toHaveBeenCalledTimes(3);
    errors.mockRestore();
  });

  it('treats an unreadable file as no TWAP', () => {
    const dataDir = dir();
    fs.writeFileSync(path.join(dataDir, 'twaps.json'), '{not json');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(new TwapStore(dataDir).list()).toEqual([]);
    errors.mockRestore();
  });

  it.each([
    ['not JSON', '{not json'],
    ['JSON with no job list', '{"v":1,"jobs":"lost"}'],
  ])('moves a file that is %s aside, owner-only, before the next write, and says where', (_label, text) => {
    const dataDir = dir();
    const file = path.join(dataDir, 'twaps.json');
    fs.writeFileSync(file, text);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const store = new TwapStore(dataDir, () => T0);
    store.write(made(T0));
    const aside = path.join(dataDir, `twaps.json.bad-${T0}`);
    expect(fs.readFileSync(aside, 'utf8')).toBe(text);
    if (process.platform !== 'win32') expect(fs.statSync(aside).mode & 0o777).toBe(0o600);
    expect(fileOf(dataDir).jobs.map((job) => job.id)).toEqual([made(T0).id]);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining(aside));
    errors.mockRestore();
  });

  it(`keeps every live TWAP and the last ${TWAP_HISTORY} ended ones`, () => {
    const dataDir = dir();
    let t = T0;
    const store = new TwapStore(dataDir, () => t);
    const halted = made(T0, { id: 'twhalted', status: 'halted' });
    store.write(halted);
    for (let n = 0; n < TWAP_HISTORY + 5; n += 1) {
      t += 1000;
      store.write(made(T0 + n + 1, { id: `twdone${n}`, status: n % 2 ? 'done' : 'abandoned' }));
    }
    const kept = new TwapStore(dataDir).list();
    expect(kept.filter((job) => job.status === 'done' || job.status === 'abandoned')).toHaveLength(TWAP_HISTORY);
    expect(kept.map((job) => job.id)).toContain('twhalted');
    expect(kept.map((job) => job.id)).not.toContain('twdone0');
    expect(kept.map((job) => job.id)).toContain(`twdone${TWAP_HISTORY + 4}`);
    expect(store.live().map((job) => job.id)).toEqual(['twhalted']);
  });

  it('counts a send in flight per TWAP', () => {
    const store = new TwapStore(dir());
    store.sendStarted('tw1');
    store.sendStarted('tw1');
    store.sendEnded('tw1');
    expect(store.sending('tw1')).toBe(true);
    store.sendEnded('tw1');
    expect(store.sending('tw1')).toBe(false);
  });
});

describe('migrateTwapOut', () => {
  const migrate = (job: unknown) => {
    const dataDir = dir();
    writeLegacy(dataDir, job);
    const jobs = new JobFile(dataDir, () => T0);
    const twaps = new TwapStore(dataDir, () => T0 + 5);
    const moved = migrateTwapOut(jobs, twaps);
    return { dataDir, jobs, twaps, moved };
  };

  it('a running TWAP moves with its id and slice state, and rebalance.json goes', () => {
    const { dataDir, jobs, twaps, moved } = migrate(legacyTwap());
    expect(moved?.id).toBe('mj3k2f1a');
    expect(twaps.read('mj3k2f1a')).toMatchObject({
      status: 'running',
      userId: '1',
      twap: { sliceIndex: 3, carryQty: '0.02', behindQty: '0.01', nextAt: T0 + 900_000, clientId: 'client-old' },
    });
    expect(fs.existsSync(path.join(dataDir, 'rebalance.json'))).toBe(false);
    expect(jobs.read()).toBeNull();
    expect(new TwapStore(dataDir).read('mj3k2f1a')?.status).toBe('running');
  });

  it('a TWAP halted on a refused hedge keeps its gap, target and pause', () => {
    const unwindTarget = { symbol: 'GATE_FUTURE_ETH_USDT', exchange: 'GATE', side: 'SELL', qty: 0.4, reduceOnly: true };
    const { twaps } = migrate(
      legacyTwap({ status: 'halted', haltKind: 'hedge-margin', haltReason: 'Hyperliquid refused the hedge in slice 3', notHedgedQty: 0.4, unwindTarget, pauseRequested: true }),
    );
    expect(twaps.read('mj3k2f1a')).toMatchObject({
      status: 'halted',
      haltKind: 'hedge-margin',
      haltReason: 'Hyperliquid refused the hedge in slice 3',
      notHedgedQty: 0.4,
      unwindTarget,
      pauseRequested: true,
    });
  });

  it('a TWAP whose whole rest is under the minimum keeps the size refusal', () => {
    const sizeRefusal = { slice: 4, venue: 'Gate', limit: '0.01 ETH', bound: 'min', wholeRest: true };
    const { twaps } = migrate(legacyTwap({ status: 'halted', haltKind: 'refused', haltReason: 'Rest 0.004 ETH is under', sizeRefusal }));
    expect(twaps.read('mj3k2f1a')?.sizeRefusal).toEqual(sizeRefusal);
  });

  it('a TWAP slept through keeps when it slept', () => {
    const { twaps } = migrate(legacyTwap({ status: 'halted', haltKind: 'sleep', sleptFrom: T0, sleptTo: T0 + 60_000 }));
    expect(twaps.read('mj3k2f1a')).toMatchObject({ sleptFrom: T0, sleptTo: T0 + 60_000 });
  });

  it.each(['done', 'abandoned'] as const)('a %s TWAP moves as history', (status) => {
    const { twaps } = migrate(legacyTwap({ status }));
    expect(twaps.list().map((job) => [job.id, job.status])).toEqual([['mj3k2f1a', status]]);
    expect(twaps.live()).toEqual([]);
  });

  it('a crash after the TWAP was written only removes rebalance.json at the next boot', () => {
    const dataDir = dir();
    const legacy = legacyTwap();
    writeLegacy(dataDir, legacy);
    new TwapStore(dataDir, () => T0).write({ ...parseTwapJob(legacy)!, status: 'halted', haltKind: 'restart' });
    const twaps = new TwapStore(dataDir, () => T0 + 5);
    migrateTwapOut(new JobFile(dataDir, () => T0), twaps);
    expect(twaps.list()).toHaveLength(1);
    expect(twaps.read('mj3k2f1a')).toMatchObject({ status: 'halted', haltKind: 'restart' });
    expect(fs.existsSync(path.join(dataDir, 'rebalance.json'))).toBe(false);
  });

  it('leaves a rebalance job alone', () => {
    const dataDir = dir();
    const jobs = new JobFile(dataDir, () => T0);
    const move = {
      ...legacyTwap(),
      kind: 'move',
      twap: null,
      steps: [{ name: 'To spot', text: null, quoteId: null, venueId: null, qty: null, attempt: 0, status: 'pending', startedAt: null, doneAt: null, round: 1, planned: 20, arrives: null, borrowLeft: null, from: 'CROSSEX', to: 'HYPERLIQUID' }],
    };
    writeLegacy(dataDir, move);
    expect(migrateTwapOut(jobs, new TwapStore(dataDir))).toBeNull();
    expect(jobs.read()?.kind).toBe('move');
    expect(fs.existsSync(path.join(dataDir, 'rebalance.json'))).toBe(true);
  });

  it('a broken rebalance.json moves nothing and stays for the rebalance store to report', () => {
    const dataDir = dir();
    fs.writeFileSync(path.join(dataDir, 'rebalance.json'), '{"kind":"twap",');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const twaps = new TwapStore(dataDir);
    expect(migrateTwapOut(new JobFile(dataDir), twaps)).toBeNull();
    expect(twaps.list()).toEqual([]);
    expect(fs.existsSync(path.join(dataDir, 'rebalance.json'))).toBe(true);
    errors.mockRestore();
  });
});
