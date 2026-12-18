import { type CrossexTransferRecord } from 'gate-api';
import type { Clients } from '../core/clients';
import { classifyGateError, CoreError, refusalReason } from '../core/errors';
import { commands } from '../engine/loop';
import { type PairRow } from '../engine/types';
import type { TtlCache } from './cache';
import { deleverFix, deleverSlices } from './rebalance/deleverSlices';
import { legFor } from './rebalance/legs';
import { chargeJobCost, closeGap, creditGapChild, creditSliceChild, legSlices, resumeRun, settleHalted } from './rebalance/legSlices';
import { isSendable, lookUpInWindow, moneySteps, receivedOf, sendTransfer, type StepSpec, STEPS, timeoutFor, TRANSFER_DEAD, transferRow, isRefusal, isSpotShortfall } from './rebalance/moneySteps';
import { realizeSlices } from './rebalance/realizeSlices';
import { haltedChildOf, holdHaltedHedge, readImUsed, runCtxOf, type RunnerDeps } from './rebalance/runCtx';
import { planRoute } from './rebalance/thenRoute';
import { addQty, engineOf, filledOf, heldSettled, holdLiveChild, isLive, waitEnded } from './slices/child';
import { holdOrPause, markOpenGap, settleGap, sliceStepBehind, unwindTargetOf } from './slices/gap';
import { passSlices } from './slices/pass';
import { POLL_MS } from './slices/schedule';
import { sliceRule } from './slices/size';
import { setBorosGap } from './rebalance/legs';
import {
  type FixAction,
  FIX_UNCONFIRMED,
  HALT_TEXT,
  haltReasonFor,
  isChildOf,
  REOPEN_HALT,
  SLICE_STEP,
  spotShortfallFailText,
  type Job,
  type StepName,
  type TransferFile,
  transferFailText,
} from './rebalanceJob';

/** The rebalance runner: the step loop of a Move, Realize or Delever job,
 * the fixes on a halted slice, and the manual transfer. The money steps live
 * in `rebalance/moneySteps.ts`; the slices run on the shared slice engine in
 * `slices/`, through the Realize and Delever plug-ins. */

export type { BorosRunnerDeps, PlanNext, RunnerDeps, TwapRunDeps } from './rebalance/runCtx';
export { PLAN_NEXT_MS, PLAN_NEXT_UNREAD } from './rebalance/thenRoute';
export { POLL_MS } from './slices/schedule';
export { lotsDownOf } from './slices/child';
export { BOROS_LATE_SEND_MS, BOROS_OTHER_WALLET_TEXT, sameBorosWallet, settleAddBack } from './rebalance/deleverSlices';
export { costLeftChild, creditGapChild } from './rebalance/legSlices';
export { FALLBACK_CONVERT_CAP, FALLBACK_SLICES, GAP_EXTRA_CLOSES, GAP_GROWTH_CAP, gapQuotesNeeded } from './rebalance/realizeSlices';
export {
  BALANCE_LAG_MS,
  CHECK_QUOTE_TRIES,
  CONVERT_GAP_MS,
  GAP_NET_MS,
  GAP_NET_WAITS_SEC,
  GAP_QUOTE_RETRIES,
  HL_TRANSFER_TIMEOUT_MS,
  isSendable,
  LOOKUP_RETRY_MS,
  LOOKUP_WINDOW_MS,
  QUOTE_FLOOR,
  QUOTE_RECHECK_MS,
  quoteFloor,
  readSpotTicker,
  receivedOf,
  type SpotTicker,
  STEP_TIMEOUT_MS,
  STEPS,
  tagFor,
  TRANSFER_STEP,
  transferRow,
} from './rebalance/moneySteps';

export interface TransferRunnerDeps {
  clients: () => Clients;
  transfers: TransferFile;
  cache: TtlCache;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  onDone?: () => void;
}

export async function cancelRestingLead(deps: RunnerDeps, job: Job): Promise<void> {
  const id = sliceStepBehind(job)?.lead?.text ?? null;
  const child = id !== null && deps.twap ? deps.twap.store.getPair(id) : null;
  if (deps.twap && child && isLive(child) && child.mode !== 'HALTED') {
    commands.stop(deps.twap.store, child.id);
    deps.twap.engineWake();
  }
  const sliceDone = !isLive(child);
  job.status = 'halted';
  job.paused = job.pauseRequested && sliceDone;
  if (job.paused) job.pauseRequested = false;
  job.haltReason = job.paused ? null : HALT_TEXT.restart;
  job.haltKind = job.paused ? null : 'restart';
  if (deps.twap) markOpenGap(deps.twap.store, job);
  if (!job.paused && job.notHedgedQty > 0) job.haltReason = HALT_TEXT.restartGap;
  setBorosGap(job);
  deps.jobs.write(job);
}

export async function endHaltedChildren(deps: RunnerDeps, job: Job): Promise<void> {
  if (!deps.twap) return;
  const { store } = deps.twap;
  const addBack = new Set((job.steps[job.stepIndex]?.addBack?.legs ?? []).map((row) => row.order?.text));
  const live = store.listPairs({ activeOnly: true }).filter((pair) => pair.mode === 'STOPPING' && isChildOf(job.id, pair.id) && !addBack.has(pair.id));
  for (const pair of live) {
    if (pair.b === null) {
      await holdLiveChild(deps, pair.id);
      continue;
    }
    const ended = await waitEnded(deps, store, pair.id);
    if (isLive(ended)) continue;
    creditSliceChild(job, store, ended);
    markOpenGap(store, job);
  }
  const halted = store.listPairs({ activeOnly: true }).filter((pair) => pair.mode === 'HALTED' && isChildOf(job.id, pair.id));
  for (const pair of halted) {
    creditSliceChild(job, store, await heldSettled(deps, pair));
    markOpenGap(store, job);
    store.updatePair(pair.id, { mode: 'DONE' });
  }
}

function skipRetryConverts(deps: RunnerDeps, job: Job): void {
  const step = sliceStepBehind(job);
  if (!step || step === job.steps[job.stepIndex]) return;
  const between = job.steps.slice(job.stepIndex, job.steps.indexOf(step));
  if (between.some((convert) => convert.quoteId !== null || convert.venueId !== null)) return;
  for (const convert of between) {
    convert.status = 'done';
    convert.qty ??= 0;
    convert.doneAt = deps.now();
    delete convert.sentAt;
  }
  job.stepIndex = job.steps.indexOf(step);
}

async function unwindGap(deps: RunnerDeps, job: Job, halted: PairRow | null): Promise<Job> {
  const engine = engineOf(deps);
  const step = job.steps[job.stepIndex];
  const leg = legFor(job, step);
  if (!step || !leg) throw new CoreError(FIX_UNCONFIRMED, 'validation');
  let gap = job.notHedgedQty;
  let target = job.unwindTarget ?? null;
  const alone = job.kind === 'realize' && leg.hedge === null;
  if (halted) {
    if (!alone && !unwindTargetOf(job, step, halted, gap)) throw new CoreError(REOPEN_HALT.noHedgePerp, 'validation');
    const held = await settleHalted(deps, job, halted);
    gap = held.gap;
    target = unwindTargetOf(job, step, held.settled, gap);
    engine.store.updatePair(halted.id, { mode: 'DONE' });
    job.notHedgedQty = gap;
    job.unwindTarget = target;
    deps.jobs.write(job);
  }
  if (alone) {
    step.qty = addQty(step.qty ?? 0, gap);
    leg.shrunkQty = addQty(leg.shrunkQty ?? 0, gap);
    return holdOrPause(job, gap, gap, Number((await sliceRule(deps, leg.symbol)).lot), deps.jobs.write.bind(deps.jobs));
  }
  if (!target) throw new CoreError(REOPEN_HALT.noHedgePerp, 'validation');
  const { done, lot } = await closeGap(deps, job, target, gap, { credit: true, onPart: (_filled, part) => chargeJobCost(deps, job, part, 0) });
  setBorosGap(job);
  return holdOrPause(job, gap, done, lot, deps.jobs.write.bind(deps.jobs));
}

async function followGap(deps: RunnerDeps, job: Job, limit = false): Promise<Job> {
  const step = job.steps[job.stepIndex];
  const follow = job.follow;
  if (!step || !follow) throw new CoreError(FIX_UNCONFIRMED, 'validation');
  const gap = job.notHedgedQty;
  const { done, lot } = await closeGap(deps, job, follow, gap, { limit, credit: true, onPart: (_filled, part) => chargeJobCost(deps, job, part, 0) });
  setBorosGap(job);
  if (settleGap(job, gap, done, lot)) resumeRun(job);
  deps.jobs.write(job);
  return job;
}

export async function applyFix(deps: RunnerDeps, job: Job, action: FixAction | 'unwind'): Promise<Job> {
  const delevered = await deleverFix(deps, job, action);
  if (delevered) return delevered;
  if (job.kind === 'twap') return job;
  const halted = haltedChildOf(deps, job);
  if (!halted && deps.twap) {
    await creditGapChild(deps, job);
    if (job.kind === 'realize') {
      markOpenGap(deps.twap.store, job);
      deps.jobs.write(job);
    }
  }
  if (!halted && !(job.notHedgedQty > 0)) return job;
  const liveId = sliceStepBehind(job)?.lead?.text;
  const lead = liveId ? engineOf(deps).store.getPair(liveId) : null;
  if (!halted && lead && isLive(lead)) throw new CoreError(FIX_UNCONFIRMED, 'validation');
  const leadFills = lead ? filledOf(engineOf(deps).store, lead) : null;
  if (!halted && job.kind !== 'realize' && lead?.b && leadFills && !(addQty(leadFills.a, -leadFills.b) > 0)) {
    creditSliceChild(job, engineOf(deps).store, lead);
    markOpenGap(engineOf(deps).store, job);
    deps.jobs.write(job);
    return job;
  }
  skipRetryConverts(deps, job);
  if (job.steps[job.stepIndex]?.name !== SLICE_STEP) throw new CoreError(FIX_UNCONFIRMED, 'validation');
  if (action === 'unwind') return unwindGap(deps, job, halted);
  if (!halted) return followGap(deps, job, action === 'limit');
  if (action === 'limit' && job.follow && job.notHedgedQty > 0) {
    const store = engineOf(deps).store;
    job.notHedgedQty = (await settleHalted(deps, job, halted)).gap;
    job.follow = { ...job.follow, qty: job.notHedgedQty };
    store.updatePair(halted.id, { mode: 'DONE' });
    deps.jobs.write(job);
    return followGap(deps, job, true);
  }
  const engine = engineOf(deps);
  commands.resumeAfterHalt(engine.store, halted.id);
  engine.engineWake();
  const ended = await waitEnded(deps, engine.store, halted.id);
  creditSliceChild(job, engine.store, ended);
  if (ended.mode === 'HALTED') {
    markOpenGap(engine.store, job);
    deps.jobs.write(job);
    const refused = REOPEN_HALT.noCash(legFor(job, job.steps[job.stepIndex])?.pool ?? 'CROSSEX');
    throw new CoreError(ended.haltKind === 'hedge-margin' ? refused : FIX_UNCONFIRMED, 'validation');
  }
  resumeRun(job);
  deps.jobs.write(job);
  return job;
}

export async function runJob(deps: RunnerDeps): Promise<void> {
  const job = deps.jobs.read();
  if (!job) return;
  // A TWAP runs in the TWAP store; a twap kind here is an old file the boot
  // moves out, so there is nothing to run.
  if (job.kind === 'twap') return;
  const ctx = runCtxOf(deps, job);
  const { halt, legOf, openOf, hedgeOpen } = ctx;
  const money = moneySteps(ctx);
  const legs = legSlices(ctx);
  const realize = realizeSlices(ctx, money, legs);
  const delever = deleverSlices(ctx, legs);
  // Read only once a slice has a child: a run with no engine halts on it
  // inside the pass, as any other slice error.
  const sliceEngine = { get store() { return engineOf(deps).store; } };

  const runSlices = async (step: Job['steps'][number], perp: NonNullable<Job['steps'][number]['perp']>, leg: NonNullable<ReturnType<typeof legOf>>): Promise<void> => {
    const follow = step.follow;
    if (!follow) return halt(`unknown step ${step.name}`);
    const kind = job.kind === 'delever' ? delever.kindOf(step, perp, follow) : realize.kindOf(step, perp, follow, leg);
    await passSlices(sliceEngine, legs.pluginOf(step, perp, follow, leg, kind), deps.now());
  };

  // A run that starts again (a Resume) plans the transfer on a fresh window.
  if (job.status === 'running' && job.then?.state === 'planning' && (job.then.since !== undefined || job.then.tries !== undefined)) {
    const { since: _since, tries: _tries, ...then } = job.then;
    job.then = then;
    deps.jobs.write(job);
  }

  if (job.status === 'running' && (job.paused || job.haltKind || job.notHedgedQty > 0)) {
    job.paused = false;
    job.haltKind = null;
    job.notHedgedQty = 0;
    job.follow = null;
    deps.jobs.write(job);
  }

  const syncOpenGap = (): void => {
    if (job.kind !== 'realize' || job.status === 'halted') return;
    const slice = sliceStepBehind(job);
    const leg = slice ? legFor(job, slice) : null;
    const open = slice?.cut?.gap && leg ? Math.max(0, openOf(leg, slice)) : 0;
    if (open === job.notHedgedQty) return;
    job.notHedgedQty = open;
    deps.jobs.write(job);
  };

  try {
    while (job.status === 'running') {
      if (job.then?.state === 'planning') {
        await planRoute(ctx);
        continue;
      }
      syncOpenGap();
      const step = job.steps[job.stepIndex];
      const spec: StepSpec | undefined = STEPS[step.name as StepName];
      if (!spec) {
        halt(`unknown step ${step.name}`);
        continue;
      }
      if (step.startedAt === null) {
        step.startedAt = deps.now();
        step.status = 'running';
        deps.jobs.write(job);
      }
      const longRunning = step.name === SLICE_STEP || spec.kind === 'boros';
      if (!longRunning && deps.now() - step.startedAt > timeoutFor(spec)) {
        halt(HALT_TEXT.timeout);
        continue;
      }
      if (spec.kind === 'boros') {
        await delever.runBoros(step);
        continue;
      }
      if (spec.kind === 'perp') {
        const leg = legOf(step);
        if (!step.perp || !leg || step.name !== SLICE_STEP) halt(`unknown step ${step.name}`);
        else await runSlices(step, step.perp, leg);
        continue;
      }
      await money.runStep(step, spec);
    }
  } catch (err) {
    job.status = 'halted';
    job.haltReason = haltReasonFor(err);
    job.haltKind = hedgeOpen() ? 'not-hedged' : 'other';
    try {
      holdHaltedHedge(deps, job);
      deps.jobs.write(job);
    } catch {}
    deps.onHalt(job);
    deps.onDone?.();
  }
  syncOpenGap();
  if (job.status === 'done' && job.kind === 'delever') {
    job.imUsedEnd = (await readImUsed(deps)) ?? job.imUsedEnd;
    deps.jobs.write(job);
  }
}

export async function runTransfer(deps: TransferRunnerDeps): Promise<void> {
  const transfer = deps.transfers.read();
  if (transfer?.status !== 'moving') return;
  const crossEx = () => deps.clients().crossEx;
  const find = (match: (row: CrossexTransferRecord) => boolean) => transferRow(crossEx(), transfer.coin, match);

  const accept = (venueId: string): void => {
    transfer.venueId = venueId;
    transfer.acceptedAt = deps.now();
    deps.transfers.write(transfer);
    deps.cache.bust('account');
  };

  const end = (status: 'done' | 'failed', received: number | null, failText: string | null): void => {
    Object.assign(transfer, { status, received, failText, doneAt: deps.now() });
    deps.transfers.write(transfer);
    deps.cache.bust('account');
    deps.onDone?.();
  };

  if (transfer.venueId === null && transfer.sentAt === null) {
    if (!isSendable(transfer.amount)) {
      end('failed', null, transferFailText(''));
      return;
    }
    transfer.sentAt = deps.now();
    deps.transfers.write(transfer);
    let venueId: string | null = null;
    try {
      const { coin, amount, from, to, text } = transfer;
      venueId = await sendTransfer(crossEx(), { coin, amount, from, to, text });
    } catch (err) {
      const classified = classifyGateError(err);
      if (classified.category === 'rate-limited') {
        end('failed', null, HALT_TEXT.transferRateLimited);
        return;
      }
      if (isRefusal(classified)) {
        if (isSpotShortfall(transfer.from, classified)) {
          end('failed', null, spotShortfallFailText(refusalReason(err), transfer.coin, transfer.amount));
          return;
        }
        const reason = haltReasonFor(err);
        end('failed', null, reason === HALT_TEXT.marginRefused ? reason : transferFailText(refusalReason(err)));
        return;
      }
    }
    if (venueId !== null) accept(venueId);
  }

  if (transfer.venueId === null) {
    const found = await lookUpInWindow(deps, () =>
      find((row) => row.text === transfer.text).then(
        (row) => (row ? String(row.id) : null),
        () => undefined,
      ),
    );
    if (found === null) {
      end('failed', null, HALT_TEXT.noRecord);
      return;
    }
    accept(found);
  }

  const venueId = transfer.venueId;
  for (;;) {
    const row = await find((r) => String(r.id) === venueId).catch(() => null);
    const status = String(row?.status ?? '');
    if (row && status === 'SUCCESS') {
      end('done', receivedOf(row, transfer), null);
      return;
    }
    if (row && TRANSFER_DEAD.test(status)) {
      end('failed', null, transferFailText(row.failReason ?? ''));
      return;
    }
    await deps.sleep(POLL_MS);
  }
}
