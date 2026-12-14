import { CoreError } from '../../core/errors';
import { parseSymbol } from '../../core/numbers';
import type { Store } from '../../engine/db';
import { commands } from '../../engine/loop';
import type { PairMode, PairRow } from '../../engine/types';
import { FIX_UNCONFIRMED, HALT_TEXT, type JobFollow, REOPEN_HALT } from '../rebalanceJob';
import { addQty, ENGINE_MISSING, type FixDeps, filledOf, heldSettled, stopLiveChild, waitEnded } from '../slices/child';
import { closeInParts, holdOrPause, opposite } from '../slices/gap';
import { SLEEP_TEXT } from '../slices/halt';
import { passSlices } from '../slices/pass';
import { POLL_MS } from '../slices/schedule';
import { sliceRule } from '../slices/size';
import type { TwapJob, TwapStore } from './twapJob';
import { childOf, haltTwap, resumeNextAt, type TwapEngineDeps, twapPluginOf } from './twapPlugin';

export { SleepWatch } from '../slices/schedule';
export type { TwapEngineDeps } from './twapPlugin';

export type TwapFixAction = 'market' | 'unwind';

const ENDED: readonly PairMode[] = ['DONE', 'HALTED'];

const exchangeOf = (symbol: string): string => parseSymbol(symbol).exchange;

/** The hedge leg of the current slice, sized to the gap left open. */
export function twapHedgeOf(store: Store, job: TwapJob): JobFollow | null {
  const child = childOf(store, job, job.twap.sliceIndex);
  if (!child?.b || !(job.notHedgedQty > 0)) return null;
  const { contract, side, reduceOnly } = child.b;
  return { symbol: contract, exchange: exchangeOf(contract), side, qty: job.notHedgedQty, reduceOnly: reduceOnly === true };
}

/** At boot a running TWAP stops its live slice and waits for Resume: nothing
 * is sent on a schedule the app missed. */
export async function bootHaltTwap(deps: TwapEngineDeps, job: TwapJob): Promise<TwapJob> {
  if (job.status !== 'running') return job;
  void stopLiveChild(deps, job);
  job.pauseRequested = false;
  haltTwap(deps, job, 'restart', HALT_TEXT.restart);
  return job;
}

/** A sleep halts a running TWAP like a restart and says when it slept. */
export function sleepHaltTwap(deps: TwapEngineDeps, job: TwapJob, gap: { fromMs: number; toMs: number }): TwapJob {
  if (job.status !== 'running') return job;
  void stopLiveChild(deps, job);
  job.sleptFrom = gap.fromMs;
  job.sleptTo = gap.toMs;
  job.pauseRequested = false;
  haltTwap(deps, job, 'sleep', SLEEP_TEXT);
  return job;
}

/** One pass of a running TWAP. */
export async function runTwap(deps: TwapEngineDeps, job: TwapJob): Promise<void> {
  const current = deps.jobs.read(job.id);
  if (current?.status !== 'running') {
    deps.watch.forget(job.id);
    return;
  }
  const now = deps.now();
  const slept = deps.watch.pass(current.id, now);
  if (slept) {
    sleepHaltTwap(deps, current, slept);
    return;
  }
  if (current.notHedgedQty > 0 || current.unwindTarget || current.follow) {
    current.notHedgedQty = 0;
    current.unwindTarget = null;
    current.follow = null;
    deps.jobs.write(current);
  }
  await passSlices(deps, twapPluginOf(deps, current), now);
  if (current.status === 'running') deps.watch.note(current.id, deps.now());
}

/** Runs a TWAP pass each POLL_MS until it stops running. */
export async function runTwapLoop(deps: TwapEngineDeps & { sleep: (ms: number) => Promise<void> }, id: string): Promise<void> {
  try {
    for (let job = deps.jobs.read(id); job?.status === 'running'; job = deps.jobs.read(id)) {
      await runTwap(deps, job);
      if (deps.jobs.read(id)?.status !== 'running') break;
      await deps.sleep(POLL_MS);
    }
  } finally {
    // A loop that ends leaves no last pass: the next loop (a Resume) starts
    // its sleep watch fresh.
    deps.watch.forget(id);
  }
}

export type TwapFixDeps = FixDeps & { jobs: TwapStore };

function resumeTwap(job: TwapJob, nextAt: number | null): void {
  job.status = 'running';
  job.twap.nextAt = nextAt;
  job.paused = false;
  job.haltReason = null;
  job.haltKind = null;
  job.notHedgedQty = 0;
  job.follow = null;
  job.unwindTarget = null;
}

const write = (deps: TwapFixDeps) => (job: TwapJob): void => deps.jobs.write(job);

/** Closes the filled leg of a slice whose hedge was refused: one order the
 * other way, `<id>-f<slice>`. */
async function unwindChild(deps: TwapFixDeps, job: TwapJob, halted: PairRow): Promise<TwapJob> {
  const engine = deps.twap!;
  const settled = await heldSettled(deps, halted);
  const filled = filledOf(engine.store, settled);
  const rule = await sliceRule(deps, halted.a.contract);
  const gap = Math.max(0, addQty(filled.a, -filled.b));
  const target: JobFollow = { symbol: halted.a.contract, exchange: exchangeOf(halted.a.contract), side: opposite(halted.a.side), qty: gap, reduceOnly: halted.a.reduceOnly !== true };
  const { done } = await closeInParts(deps, target, gap, { lot: rule.lot, capLots: Infinity, idOf: () => `${job.id}-f${job.twap.sliceIndex}` });
  engine.store.updatePair(halted.id, { mode: 'DONE' });
  job.unwindTarget = target;
  return holdOrPause(job, gap, done, Number(rule.lot), write(deps));
}

/** The rest of a gap after a fix filled part of it: `<id>-f<slice>-<k>`, k
 * from 2, past the orders that already ended. */
async function unwindRest(deps: TwapFixDeps, job: TwapJob, target: JobFollow): Promise<TwapJob> {
  const engine = deps.twap!;
  const rule = await sliceRule(deps, target.symbol);
  const base = `${job.id}-f${job.twap.sliceIndex}`;
  let k = 2;
  for (let pair = engine.store.getPair(`${base}-${k}`); pair && ENDED.includes(pair.mode); pair = engine.store.getPair(`${base}-${k}`)) k += 1;
  const { done } = await closeInParts(deps, target, job.notHedgedQty, { lot: rule.lot, capLots: Infinity, idOf: () => `${base}-${k}` });
  return holdOrPause(job, job.notHedgedQty, done, Number(rule.lot), write(deps));
}

/** A hold on a TWAP halted on a refused hedge: `market` sends the hedge
 * again, `unwind` closes the filled leg. */
export async function fixTwap(deps: TwapFixDeps, job: TwapJob, action: TwapFixAction): Promise<TwapJob> {
  const engine = deps.twap;
  if (!engine) throw new CoreError(ENGINE_MISSING, 'validation');
  const current = childOf(engine.store, job, job.twap.sliceIndex);
  const halted = current?.mode === 'HALTED' ? current : null;
  if (!halted) {
    // Nothing is left open (the slice ended hedged): the TWAP goes on.
    if (!(job.notHedgedQty > 0)) {
      resumeTwap(job, resumeNextAt(engine.store, job, deps.now()));
      deps.jobs.write(job);
      return job;
    }
    const rest = action === 'unwind' ? job.unwindTarget : twapHedgeOf(engine.store, job);
    return rest ? unwindRest(deps, job, rest) : job;
  }
  if (action === 'unwind') return unwindChild(deps, job, halted);
  commands.resumeAfterHalt(engine.store, halted.id);
  engine.engineWake();
  const ended = await waitEnded(deps, engine.store, halted.id);
  if (ended.mode === 'HALTED') {
    deps.jobs.write(job);
    throw new CoreError(ended.haltKind === 'hedge-margin' ? REOPEN_HALT.hedgeRefusedAgain : FIX_UNCONFIRMED, 'validation');
  }
  resumeTwap(job, resumeNextAt(engine.store, job, deps.now()));
  deps.jobs.write(job);
  return job;
}
