import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { RealizePlan } from '../../src/core/rebalance/realize';
import { Store } from '../../src/engine/db';
import type { AppDeps } from '../../src/server/app';
import { type Job, JobFile, LOCK_TEXT, newJob, newTransferJob, pendingStep, TransferFile } from '../../src/server/rebalanceJob';
import {
  CLEAR_DEBT_LOCK_TEXT,
  clashText,
  liveRuns,
  MAX_LIVE_TWAPS,
  moneyLock,
  moneyLockText,
  ownerOf,
  plainDealLock,
  resumeLock,
  startLock,
  tooManyTwapsText,
  TWAP_LOCK_TEXT,
  twapClearDebtLock,
} from '../../src/server/runLocks';
import { newTwapJob, type TwapJob, TwapStore } from '../../src/server/twap/twapJob';

const T0 = Date.UTC(2026, 11, 4, 9, 0, 0);
const GATE_ETH = 'GATE_FUTURE_ETH_USDT';
const HL_ETH = 'HYPERLIQUID_FUTURE_ETH_USDC';
const GATE_BTC = 'GATE_FUTURE_BTC_USDT';
const BIN_BTC = 'BINANCE_FUTURE_BTC_USDT';
const GATE_SOL = 'GATE_FUTURE_SOL_USDT';

interface World {
  store: Store;
  twaps: TwapStore;
  jobs: JobFile;
  transfers: TransferFile;
  deps: AppDeps;
}

let w: World;

beforeEach(() => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'run-locks-'));
  const store = new Store(':memory:');
  const twaps = new TwapStore(dir, () => T0);
  const jobs = new JobFile(dir, () => T0);
  const transfers = new TransferFile(dir, () => T0);
  const deps = { engine: { store }, twaps: { jobs: twaps }, rebalance: { jobs }, transfer: { jobs: transfers } } as unknown as AppDeps;
  w = { store, twaps, jobs, transfers, deps };
});

let clock = T0;

function twap(a: string, b: string | null, over: Partial<TwapJob> = {}): TwapJob {
  clock += 1;
  const job: TwapJob = {
    ...newTwapJob(
      {
        userId: '1',
        deal: { a: { symbol: a, side: 'BUY' }, b: b ? { symbol: b, side: 'SELL' } : null, execution: 'maker', totalQty: '1', coin: 'ETH', rules: [] },
        plan: { slices: 10, sliceQty: '0.1', lastQty: '0.1', intervalSec: 300, durationSec: 3000, takerAfterSec: 240 },
        makerLeg: 'a',
        repegBehindBp: 5,
        takerAfterSec: 240,
        clientId: `c${clock}`,
      },
      clock,
    ),
    ...over,
  };
  w.twaps.write(job);
  return job;
}

function delever(over: Partial<Job> = {}): Job {
  const job = {
    ...newJob(
      {
        route: 'mix',
        steps: [],
        amount: 0,
        costUsd: 0,
        target: [],
        userId: '1',
        kind: 'delever',
        delever: {
          makerLeg: 0,
          legs: [
            { symbol: GATE_BTC, exchange: 'GATE', base: 'BTC', side: 'LONG', before: 2, after: 1, closeQty: 1 },
            { symbol: BIN_BTC, exchange: 'BINANCE', base: 'BTC', side: 'SHORT', before: 2, after: 1, closeQty: 1 },
          ],
          boros: [],
        },
      },
      T0,
    ),
    ...over,
  };
  w.jobs.write(job);
  return job;
}

/** A Realize of the Gate ETH long whose hedge is the Hyperliquid ETH short. */
function realize(over: Partial<Job> = {}): Job {
  const leg = { symbol: GATE_ETH, base: 'ETH', exchange: 'GATE', pool: 'CROSSEX', side: 'LONG', positionQty: 2, qty: 1, realizedUsd: 10 };
  const job = {
    ...newJob(
      {
        route: 'mix',
        steps: [],
        amount: 10,
        costUsd: 0,
        target: [],
        userId: '1',
        kind: 'realize',
        realize: { legs: [leg] } as unknown as RealizePlan,
        before: { buckets: [], perps: [{ symbol: HL_ETH, exchange: 'HYPERLIQUID', side: 'SHORT', qty: 2 }] },
      },
      T0,
    ),
    ...over,
  };
  w.jobs.write(job);
  return job;
}

function move(over: Partial<Job> = {}): Job {
  const step = pendingStep('To spot', { round: 1, planned: 20, arrives: null, borrowLeft: null, from: 'CROSSEX', to: 'HYPERLIQUID' });
  const job = { ...newJob({ route: 'mix', steps: [], amount: 20, costUsd: 0, target: [], userId: '1' }, T0), kind: 'move' as const, steps: [step], ...over };
  w.jobs.write(job);
  return job;
}

function pair(id: string, mode: 'OPENING' | 'HALTED' | 'STOPPING' | 'DONE' = 'OPENING'): void {
  const leg = (symbol: string, side: 'BUY' | 'SELL') => ({ contract: symbol, side, lot: '0.001', minSize: '0.001', minNotional: '0', tick: '0.01' });
  w.store.createPair({
    id,
    mode,
    a: leg(GATE_ETH, 'BUY'),
    b: leg(HL_ETH, 'SELL'),
    targetQty: '0.1',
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
  });
}

const twapStart = (...symbols: string[]) => startLock(w.deps, { kind: 'twap', symbols });
const dealLock = (id = 'plain-deal-1') => plainDealLock(w.deps, id, 'start the deal');
const TWAP_ETH = 'A TWAP is trading ETH_USDT on Gate. Wait for it to end, or stop it.';

describe('a live TWAP on ETH', () => {
  it.each([
    ['running', { status: 'running' }],
    ['paused', { status: 'halted', paused: true }],
    ['stopped on an error', { status: 'halted', haltKind: 'error' }],
  ] as const)('%s refuses a TWAP or a Delever on its contracts, and Clear debt on any', (state, over) => {
    twap(GATE_ETH, HL_ETH, over);
    expect(twapStart(GATE_ETH, HL_ETH)).toBe(TWAP_ETH);
    expect(twapStart(HL_ETH)).toBe('A TWAP is trading ETH_USDC on Hyperliquid. Wait for it to end, or stop it.');
    expect(startLock(w.deps, { kind: 'delever', symbols: [GATE_ETH] })).toBe(TWAP_ETH);
    const clearDebt = state === 'running' ? CLEAR_DEBT_LOCK_TEXT.twapRunning : CLEAR_DEBT_LOCK_TEXT.twapHalted;
    expect(startLock(w.deps, { kind: 'realize', symbols: [BIN_BTC, HL_ETH] })).toBe(clearDebt);
    expect(startLock(w.deps, { kind: 'realize', symbols: [GATE_BTC] })).toBe(clearDebt);
    expect(startLock(w.deps, { kind: 'move', symbols: [] })).toBe(clearDebt);
    expect(twapClearDebtLock(w.deps)).toBe(clearDebt);
  });

  it('lets a TWAP and a Delever on BTC start, and refuses Clear debt', () => {
    twap(GATE_ETH, HL_ETH);
    expect(twapStart(GATE_BTC, BIN_BTC)).toBeNull();
    expect(startLock(w.deps, { kind: 'delever', symbols: [GATE_BTC] })).toBeNull();
    expect(startLock(w.deps, { kind: 'realize', symbols: [GATE_BTC] })).toBe('A TWAP is running. Clear debt and transfers wait until it ends.');
    expect(startLock(w.deps, { kind: 'move', symbols: [] })).toBe('A TWAP is running. Clear debt and transfers wait until it ends.');
  });

  it('a running TWAP beside a paused one reads as running', () => {
    twap(GATE_ETH, HL_ETH, { status: 'halted', paused: true });
    expect(twapClearDebtLock(w.deps)).toBe('A TWAP is paused or stopped. Clear debt and transfers wait until it ends. Resume it or stop it.');
    twap(GATE_BTC, BIN_BTC);
    expect(twapClearDebtLock(w.deps)).toBe(CLEAR_DEBT_LOCK_TEXT.twapRunning);
  });

  it('refuses a plain deal, and its own slice and fix children pass', () => {
    const job = twap(GATE_ETH, HL_ETH);
    expect(dealLock()).toBe(TWAP_LOCK_TEXT.running);
    expect(dealLock(`${job.id}-s3-1`)).toBeNull();
    expect(dealLock(`${job.id}-f2-2`)).toBeNull();
    expect(dealLock(`${job.id}-x`)).toBe(TWAP_LOCK_TEXT.running);
    expect(dealLock(`${job.id}-g1`)).toBe(TWAP_LOCK_TEXT.running);
  });

  it('a paused TWAP holds transfers and refuses deals', () => {
    const job = twap(GATE_ETH, HL_ETH, { status: 'halted', paused: true });
    expect(moneyLock(w.deps)).toEqual({ kind: 'twapPaused', id: job.id });
    expect(moneyLockText(moneyLock(w.deps)!)).toBe('A TWAP is paused. Transfers wait until you resume or stop it.');
    expect(dealLock()).toBe(TWAP_LOCK_TEXT.paused);
  });

  it('a TWAP stopped on an error with a live child blocks transfers', () => {
    const job = twap(GATE_ETH, HL_ETH, { status: 'halted', haltKind: 'error' });
    expect(dealLock()).toBe(TWAP_LOCK_TEXT.errorOrders);
    pair(`${job.id}-s1-1`, 'HALTED');
    expect(moneyLock(w.deps)).toEqual({ kind: 'twapError', id: job.id });
    expect(dealLock()).toBe(TWAP_LOCK_TEXT.error);
  });

  it.each(['restart', 'sleep'] as const)('a TWAP a %s halted, its slice still ending, blocks transfers as paused, not as an error', (haltKind) => {
    const job = twap(GATE_ETH, HL_ETH, { status: 'halted', haltKind });
    pair(`${job.id}-s1-1`, 'STOPPING');
    expect(moneyLock(w.deps)).toEqual({ kind: 'twapPaused', id: job.id });
    expect(moneyLockText(moneyLock(w.deps)!)).toBe('A TWAP is paused. Transfers wait until you resume or stop it.');
    expect(dealLock()).toBe(TWAP_LOCK_TEXT.paused);
  });

  it('a running TWAP blocks transfers', () => {
    const job = twap(GATE_ETH, HL_ETH);
    expect(moneyLock(w.deps)).toEqual({ kind: 'twapRunning', id: job.id });
  });

  it('an ended TWAP holds nothing', () => {
    twap(GATE_ETH, HL_ETH, { status: 'abandoned' });
    twap(GATE_BTC, BIN_BTC, { status: 'done' });
    expect(twapStart(GATE_ETH, HL_ETH)).toBeNull();
    expect(dealLock()).toBeNull();
    expect(moneyLock(w.deps)).toBeNull();
    expect(liveRuns(w.deps)).toEqual([]);
    expect(twapClearDebtLock(w.deps)).toBeNull();
    expect(startLock(w.deps, { kind: 'move', symbols: [] })).toBeNull();
  });

  it(`refuses the TWAP after ${MAX_LIVE_TWAPS} live ones`, () => {
    for (let n = 0; n < MAX_LIVE_TWAPS; n += 1) twap(`GATE_FUTURE_C${n}_USDT`, null);
    expect(twapStart(GATE_SOL)).toBe(tooManyTwapsText(MAX_LIVE_TWAPS));
    expect(startLock(w.deps, { kind: 'delever', symbols: [GATE_SOL] })).toBeNull();
  });
});

describe('a live rebalance', () => {
  it('a Delever on BTC refuses a TWAP on BTC and lets a TWAP on ETH start', () => {
    delever();
    expect(twapStart(GATE_BTC)).toBe('A Delever is trading BTC_USDT on Gate. Wait for it to end, or abandon it.');
    expect(twapStart(BIN_BTC)).toBe('A Delever is trading BTC_USDT on Binance. Wait for it to end, or abandon it.');
    expect(twapStart(GATE_ETH, HL_ETH)).toBeNull();
  });

  it('a running Realize refuses every TWAP, on its contracts or not', () => {
    realize();
    expect(twapStart(HL_ETH)).toBe('Clear debt is running. Start the TWAP once it ends, or abandon it.');
    expect(twapStart(GATE_BTC)).toBe(CLEAR_DEBT_LOCK_TEXT.running);
  });

  it('a halted Realize or Move refuses a TWAP until it ends', () => {
    const job = realize({ status: 'halted' });
    expect(twapStart(GATE_BTC)).toBe('Clear debt is paused or stopped. Start the TWAP once it ends, or abandon it.');
    job.status = 'abandoned';
    expect(twapStart(GATE_BTC)).toBeNull();
  });

  it('keeps its one slot: a second rebalance waits whatever it trades', () => {
    const job = realize({ status: 'halted' });
    expect(startLock(w.deps, { kind: 'move', symbols: [] })).toBe(`rebalance ${job.id} is halted`);
    expect(startLock(w.deps, { kind: 'delever', symbols: [GATE_BTC] })).toBe(`rebalance ${job.id} is halted`);
  });

  it('a Move holds no contract, and still refuses a TWAP', () => {
    const job = move();
    expect(twapStart(GATE_ETH, HL_ETH)).toBe(CLEAR_DEBT_LOCK_TEXT.running);
    job.status = 'halted';
    expect(twapStart(GATE_ETH, HL_ETH)).toBe(CLEAR_DEBT_LOCK_TEXT.halted);
    job.status = 'done';
    expect(twapStart(GATE_ETH, HL_ETH)).toBeNull();
  });

  it('refuses a plain deal while running or paused, and passes its own and gap children', () => {
    const job = delever();
    expect(dealLock()).toBe('A rebalance is still running. Wait for it to finish, then start the deal.');
    expect(dealLock(`${job.id}-s1-1`)).toBeNull();
    expect(dealLock(`${job.id}-g4`)).toBeNull();
    job.status = 'halted';
    expect(dealLock()).toBeNull();
    job.paused = true;
    expect(dealLock()).not.toBeNull();
  });

  it('a TWAP and a rebalance both live: a plain deal reads the TWAP lock first', () => {
    twap(GATE_ETH, HL_ETH);
    delever();
    expect(dealLock()).toBe(TWAP_LOCK_TEXT.running);
    expect(moneyLock(w.deps)?.kind).toBe('twapRunning');
  });
});

describe('deals and transfers in the way of a start', () => {
  it('a working plain deal refuses a TWAP, a rebalance and a resume', () => {
    pair('plain-deal-1');
    expect(twapStart(GATE_BTC)).toBe('A deal is still running. Wait for it to finish.');
    expect(startLock(w.deps, { kind: 'move', symbols: [] })).toBe('A deal is still running. Wait for it to finish.');
    expect(resumeLock(w.deps)).toBe('A deal is still running. Wait for it to finish.');
    expect(moneyLock(w.deps)).toEqual({ kind: 'deal', id: 'plain-deal-1' });
  });

  it("a live run's child is not a plain deal: a run on other contracts starts beside it", () => {
    const job = twap(GATE_ETH, HL_ETH);
    pair(`${job.id}-s1-1`);
    expect(twapStart(GATE_BTC)).toBeNull();
    expect(startLock(w.deps, { kind: 'delever', symbols: [GATE_BTC] })).toBeNull();
    expect(resumeLock(w.deps)).toBeNull();
  });

  it('the child of an ended TWAP that is still stopping counts as a working deal', () => {
    const job = twap(GATE_ETH, HL_ETH, { status: 'abandoned' });
    pair(`${job.id}-s1-1`, 'STOPPING');
    expect(twapStart(GATE_ETH, HL_ETH)).toBe('A deal is still running. Wait for it to finish.');
  });

  it('a moving transfer refuses every start', () => {
    w.transfers.write(newTransferJob({ coin: 'USDC', from: 'CROSSEX_HYPERLIQUID', to: 'SPOT', amount: 20, userId: '1' }, T0));
    expect(twapStart(GATE_BTC)).toBe('The TWAP waits until the transfer ends.');
    expect(resumeLock(w.deps, 'twap')).toBe('The TWAP waits until the transfer ends.');
    expect(resumeLock(w.deps)).toBe(LOCK_TEXT.rebalanceWaits);
    expect(startLock(w.deps, { kind: 'realize', symbols: [GATE_BTC] })).toBe(LOCK_TEXT.rebalanceWaits);
    expect(moneyLock(w.deps)).toEqual({ kind: 'moving' });
  });
});

describe('ownerOf', () => {
  it('matches a child to its run by the whole id prefix', () => {
    const job = twap(GATE_ETH, HL_ETH);
    const reb = delever();
    expect(ownerOf(w.deps, `${job.id}-s1-1`)?.id).toBe(job.id);
    expect(ownerOf(w.deps, `${job.id}-f1-2`)?.store).toBe('twap');
    expect(ownerOf(w.deps, `${reb.id}-g2`)?.store).toBe('rebalance');
    expect(ownerOf(w.deps, `${job.id}-g2`)).toBeNull();
    expect(ownerOf(w.deps, `${job.id}x-s1-1`)).toBeNull();
    expect(ownerOf(w.deps, 'plain-deal-1')).toBeNull();
  });

  it('a TWAP id never equals a rebalance id started in the same millisecond', () => {
    const job = twap(GATE_ETH, HL_ETH);
    const reb = newJob({ route: 'mix', steps: [], amount: 0, costUsd: 0, target: [], userId: null }, job.createdAt);
    expect(job.id.startsWith('tw')).toBe(true);
    expect(reb.id).not.toBe(job.id);
    expect(job.id).toBe(`tw${reb.id}`);
    w.jobs.write({ ...reb, kind: 'delever', delever: { pct: 0.5, legs: [], boros: [] } });
    expect(ownerOf(w.deps, `${reb.id}-s1-1`)?.store).toBe('rebalance');
    expect(ownerOf(w.deps, `${job.id}-s1-1`)?.store).toBe('twap');
  });
});

describe('clashText', () => {
  it('the clash text names the venue and the pair', () => {
    const job = twap(GATE_ETH, HL_ETH);
    const run = liveRuns(w.deps).find((row) => row.id === job.id)!;
    expect(clashText({ symbol: HL_ETH, run })).toBe('A TWAP is trading ETH_USDC on Hyperliquid. Wait for it to end, or stop it.');
  });
});
