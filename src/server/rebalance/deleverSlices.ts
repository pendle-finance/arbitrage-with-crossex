import type { BorosCloseCharge, BorosCloseCostInput } from '../../core/rebalance/delever';
import { CoreError } from '../../core/errors';
import type { PairRow } from '../../engine/types';
import { BOROS_CLOSE_FALLBACK_SLIPPAGE_PCT, closeBorosLegs, type BorosSendMid } from '../borosClose';
import {
  ADD_BACK_FIRST,
  type AddBack,
  addBackPartText,
  addBackRowsOf,
  BOROS_STEP,
  borosPartText,
  type BorosSend,
  borosWaitText,
  FIX_UNCONFIRMED,
  type FixAction,
  haltReasonFor,
  type Job,
  type JobDelever,
  SLICE_STEP,
  type Step,
  type StepPerp,
} from '../rebalanceJob';
import { addQty, engineOf, filledOf, isLive, lotsDownOf, lotsOf, qtyText, sendOneLeg } from '../slices/child';
import type { Gate } from '../slices/pass';
import { sliceRule } from '../slices/size';
import { BOROS_DUST_YU, borosTargets, setBorosGap, wholeLegOf } from './legs';
import { closesOf, type LegKind, type LegSlices, resumeRun } from './legSlices';
import { LOOKUP_WINDOW_MS, tagFor } from './moneySteps';
import { type BorosRunnerDeps, endJob, readImUsed, type RunCtx, type RunnerDeps } from './runCtx';

/** The Delever plug-in: a slice closes both perps reduce-only, then closes
 * the Boros share the closed perps freed. A whole leg is read live, and what
 * one leg has left past the other is closed on its own. */

const BOROS_MIN_USD = 10;
const BOROS_MISSING_TEXT = 'The app has no Boros wallet to close the Boros share with.';
export const BOROS_OTHER_WALLET_TEXT = 'This rebalance was started on another Boros wallet. Log in with that wallet, or abandon it.';

/** False when the job saved a Boros wallet and `address` is another one. */
export function sameBorosWallet(job: Pick<Job, 'delever'>, address: string | null): boolean {
  const saved = job.delever?.borosRoot;
  return !saved || (address !== null && saved === address.toLowerCase());
}
export const BOROS_LATE_SEND_MS = 10 * 60_000;

class BorosWaitError extends CoreError {}

const BOROS_FILL_READS = 6;
const BOROS_FILL_WAIT_MS = 5_000;

async function chargeBorosClose(
  deps: RunnerDeps,
  boros: BorosRunnerDeps,
  job: Job,
  row: JobDelever['boros'][number],
  late: BorosCloseCostInput['late'],
  fresh: BorosCloseCostInput['fresh'],
): Promise<void> {
  if (job.totalCostUsd === null || job.totalCostUsd === undefined || !boros.closeCostUsd) return;
  if (!(late.size > 0 && late.sends.length > 0) && !(fresh && fresh.size > 0)) return;
  const rows = job.delever?.boros ?? [];
  const due = [...new Set(rows.flatMap((r) => r.gasDue ?? []))];
  const input: BorosCloseCostInput = {
    marketId: row.marketId,
    direction: row.before > 0 ? 'short' : 'long',
    late,
    fresh: fresh && fresh.size > 0 ? fresh : null,
    skip: row.fillIds ?? [],
    skipTx: rows.flatMap((r) => r.gasTxs ?? []),
    dueTx: due,
  };
  let cost: BorosCloseCharge | null = null;
  for (let read = 1; ; read += 1) {
    cost = (await boros.closeCostUsd(input).catch(() => null)) ?? cost;
    if ((cost?.complete && (cost.gasDue.length === 0 || due.length > 0)) || read >= BOROS_FILL_READS) break;
    await deps.sleep(BOROS_FILL_WAIT_MS);
  }
  if (!cost) return;
  const paid = new Set(cost.gasTxs);
  for (const r of rows) r.gasDue = (r.gasDue ?? []).filter((hash) => !paid.has(hash));
  row.fillIds = [...(row.fillIds ?? []), ...cost.ids];
  row.gasTxs = [...(row.gasTxs ?? []), ...cost.gasTxs];
  row.gasDue = [...(row.gasDue ?? []), ...cost.gasDue.filter((hash) => !due.includes(hash))];
  job.feeSoFarUsd += cost.feeUsd + cost.gasUsd;
  job.borosFeeUsd = (job.borosFeeUsd ?? 0) + cost.feeUsd + cost.gasUsd;
  job.priceCostUsd = (job.priceCostUsd ?? 0) + cost.impactUsd;
  job.totalCostUsd += cost.feeUsd + cost.impactUsd + cost.gasUsd;
}

async function closeBorosRest(deps: RunnerDeps, job: Job, usdPerYu: Map<number, number> | null = null): Promise<number> {
  let short = 0;
  try {
    for (const { row, target } of borosTargets(job)) {
      const rest = target - row.closed;
      if (!(rest > BOROS_DUST_YU)) continue;
      if (usdPerYu !== null && rest * (usdPerYu.get(row.marketId) ?? Number.POSITIVE_INFINITY) <= BOROS_MIN_USD) continue;
      const boros = deps.boros;
      if (!boros) throw new Error(BOROS_MISSING_TEXT);
      if (!sameBorosWallet(job, boros.address)) throw new Error(BOROS_OTHER_WALLET_TEXT);
      const waitMs = row.sent ? row.sent.sentAt + BOROS_LATE_SEND_MS - deps.now() : 0;
      if (waitMs > 0) throw new BorosWaitError(borosWaitText(waitMs), 'validation');
      const earlier = row.pending?.length ? row.pending : row.sent ? [row.sent] : [];
      let fresh = null as BorosSend | null;
      job.tagCount += 1;
      const clientOrderId = tagFor(job.id, job.tagCount);
      deps.jobs.write(job);
      const slippagePct = (await boros.slippagePct?.(row.marketId).catch(() => null)) ?? BOROS_CLOSE_FALLBACK_SLIPPAGE_PCT;
      const keep = Math.max(0, Math.abs(row.before) - target);
      const onSend = (mids: BorosSendMid[]): void => {
        const mid = mids.find((leg) => leg.marketId === row.marketId);
        fresh = { tag: clientOrderId, size: rest, sentAt: deps.now(), midApr: mid?.midApr ?? null, walkApr: mid?.walkApr ?? null };
        row.sent = fresh;
        row.pending = [...earlier, fresh];
        deps.jobs.write(job);
      };
      const result = await closeBorosLegs(boros.deps, { address: boros.address, legs: [{ marketId: row.marketId, size: rest, keep }], slippagePct, clientOrderId, onSend });
      const held = result.held.find((leg) => leg.marketId === row.marketId)?.size;
      const goneBefore = held === undefined ? row.closed : Math.max(row.closed, Math.abs(row.before) - held);
      const filled = result.filled.find((leg) => leg.marketId === row.marketId)?.size ?? 0;
      const closedBefore = row.closed;
      const closedNow = Math.min(target, goneBefore + filled);
      const late = Math.max(0, Math.min(closedNow, goneBefore) - closedBefore);
      const sendOf = (sent: BorosSend) => ({ sentAt: sent.sentAt, midApr: sent.midApr ?? null, walkApr: sent.walkApr ?? null });
      await chargeBorosClose(
        deps,
        boros,
        job,
        row,
        { size: earlier.length > 0 ? late : 0, sends: earlier.map(sendOf) },
        fresh ? { size: closedNow - closedBefore - late, send: sendOf(fresh) } : null,
      );
      row.closed = closedNow;
      row.sent = null;
      row.pending = [];
      short += Math.max(0, target - row.closed);
      deps.jobs.write(job);
    }
  } finally {
    job.borosLeftYu = borosTargets(job).reduce((total, { row, target }) => total + Math.max(0, target - row.closed), 0);
    if (job.borosLeftYu <= BOROS_DUST_YU) job.borosLeftYu = 0;
    setBorosGap(job);
    deps.jobs.write(job);
  }
  if (usdPerYu !== null) return short > BOROS_DUST_YU ? short : 0;
  return job.borosLeftYu;
}

async function addBackLeg(
  deps: RunnerDeps,
  job: Job,
  perp: NonNullable<Job['delever']>['legs'][number],
  row: AddBack['legs'][number],
  qty: number,
): Promise<void> {
  const rule = await sliceRule(deps, perp.symbol);
  if (!row.order) {
    const lots = lotsDownOf(qty, rule.lot) - lotsOf(row.filled, rule.lot);
    if (lots <= 0) return;
    job.tagCount += 1;
    row.order = { text: `${job.id}-f${job.tagCount}`, venueId: null, sentAt: deps.now(), credited: 0, poc: false, price: null };
    deps.jobs.write(job);
  }
  const order = row.order;
  const side = perp.side === 'SHORT' ? 'SELL' : 'BUY';
  let ended: PairRow;
  try {
    const lots = Math.max(1, lotsDownOf(qty, rule.lot) - lotsOf(row.filled, rule.lot));
    ended = await sendOneLeg(deps, order.text, { symbol: perp.symbol, side, reduceOnly: false }, qtyText(lots, rule.lot));
  } catch (err) {
    if (!engineOf(deps).store.getPair(order.text)) row.order = null;
    deps.jobs.write(job);
    throw err;
  }
  row.filled = addQty(row.filled, filledOf(engineOf(deps).store, ended).a);
  row.order = null;
  deps.jobs.write(job);
  if (filledOf(engineOf(deps).store, ended).a === 0) throw new Error(`Gate filled none of the ${perp.base} order. Try again.`);
  if (lotsDownOf(qty, rule.lot) > lotsOf(row.filled, rule.lot)) throw new Error(`Gate filled only part of the ${perp.base} order. Try again.`);
}

export async function settleAddBack(deps: RunnerDeps, job: Job): Promise<string[]> {
  const unread: string[] = [];
  for (const row of job.steps[job.stepIndex]?.addBack?.legs ?? []) {
    const order = row.order;
    if (!order) continue;
    const pair = deps.twap?.store.getPair(order.text) ?? null;
    if (!pair) {
      if (deps.now() - order.sentAt < LOOKUP_WINDOW_MS) throw new CoreError(FIX_UNCONFIRMED, 'validation');
      unread.push(row.symbol);
    } else {
      if (isLive(pair)) throw new CoreError(FIX_UNCONFIRMED, 'validation');
      row.filled = addQty(row.filled, filledOf(engineOf(deps).store, pair).a);
    }
    row.order = null;
    deps.jobs.write(job);
  }
  return unread;
}

/** The Boros fixes of a Delever: close the Boros rest again, or add the
 * perps back to match the Boros that stayed open. Null for any other fix. */
export async function deleverFix(deps: RunnerDeps, job: Job, action: FixAction | 'unwind'): Promise<Job | null> {
  const step = job.steps[job.stepIndex];
  if (action === 'boros-retry') {
    if (step?.addBack && job.status === 'halted') throw new CoreError(ADD_BACK_FIRST, 'validation');
    if (job.delever && (job.status === 'abandoned' || step?.name === SLICE_STEP)) {
      const left = await closeBorosRest(deps, job);
      const shareDone = borosTargets(job).every(({ row, target }) => target - row.closed <= BOROS_DUST_YU || row.sent);
      if (job.status === 'halted' && job.haltKind === 'boros' && step?.name === SLICE_STEP && (left === 0 || shareDone)) resumeRun(job);
      deps.jobs.write(job);
      return job;
    }
    if (step?.name !== BOROS_STEP) return job;
    const left = await closeBorosRest(deps, job);
    if (left > 0) {
      job.haltReason = borosPartText(left);
      job.haltKind = 'boros';
    } else {
      step.status = 'done';
      step.doneAt = deps.now();
      if (job.stepIndex === job.steps.length - 1) await endJob(deps, job);
      else {
        job.stepIndex += 1;
        job.status = 'running';
        job.haltReason = null;
        job.haltKind = null;
      }
    }
    deps.jobs.write(job);
    return job;
  }
  if (action === 'add-back') {
    const lead = job.realize?.legs[0];
    const total = borosTargets(job).reduce((sum, { target }) => sum + target, 0);
    const perps = job.delever?.legs ?? [];
    if (step?.name !== BOROS_STEP || !lead || !(total > 0) || perps.length < 2) return job;
    if (!step.addBack && !(job.borosLeftYu > 0)) return job;
    const plan = (step.addBack ??= { qty: (lead.filledQty * job.borosLeftYu) / total, legs: perps.map((perp) => ({ symbol: perp.symbol, filled: 0, order: null })) });
    try {
      for (const perp of perps) {
        const row = plan.legs.find((candidate) => candidate.symbol === perp.symbol);
        if (row) await addBackLeg(deps, job, perp, row, plan.qty);
      }
    } catch (err) {
      const rows = addBackRowsOf(job);
      if (rows.some((row) => row.filled > 0)) {
        job.haltReason = addBackPartText(rows);
        deps.jobs.write(job);
      } else if (plan.legs.every((row) => row.filled === 0 && row.order === null)) {
        step.addBack = null;
        deps.jobs.write(job);
      }
      throw err;
    }
    job.borosLeftYu = 0;
    job.borosGapYu = 0;
    step.status = 'done';
    step.doneAt = deps.now();
    await endJob(deps, job);
    deps.jobs.write(job);
    return job;
  }
  return null;
}

export function deleverSlices(ctx: RunCtx, L: LegSlices) {
  const { job, deps, halt, finish } = ctx;

  const borosAfterSlice = async (): Promise<boolean> => {
    try {
      const usdPerYu = new Map<number, number>();
      for (const row of job.delever?.boros ?? []) {
        const price = await deps.boros?.collateralUsd?.(row.marketId).catch(() => null);
        usdPerYu.set(row.marketId, price && price > 0 ? price : Number.POSITIVE_INFINITY);
      }
      const short = await closeBorosRest(deps, job, usdPerYu);
      if (short > 0) {
        halt(borosPartText(short), 'boros');
        return false;
      }
      return true;
    } catch (err) {
      halt(err instanceof BorosWaitError || (err instanceof Error && err.message === BOROS_MISSING_TEXT) ? (err as Error).message : haltReasonFor(err), 'boros');
      return false;
    }
  };

  const runBoros = async (step: Step): Promise<void> => {
    try {
      const left = await closeBorosRest(deps, job);
      if (left > 0) return halt(borosPartText(left), 'boros');
      finish(step, 0, step.from);
    } catch (err) {
      halt(err instanceof BorosWaitError || (err instanceof Error && err.message === BOROS_MISSING_TEXT) ? (err as Error).message : haltReasonFor(err), 'boros');
    }
  };

  /** The Delever legs of a slice step as a `LegKind`. */
  const kindOf = (step: Step, perp: StepPerp, follow: StepPerp): LegKind => {
    const closes = closesOf((job.delever?.legs ?? []).map((row) => ({ symbol: row.symbol, side: row.side === 'LONG' ? ('SELL' as const) : ('BUY' as const) })));
    return {
      closes,
      firstQty: () => 0,
      onHalted: async (child) => {
        if (ctx.resumeHalted) return L.resumeChild(step, child);
        L.haltOnChild(child);
      },
      afterCost: async (): Promise<Gate> => {
        job.imUsedNow = (await readImUsed(deps)) ?? job.imUsedNow;
        if (L.twap && job.delever && !(await borosAfterSlice())) return 'stop';
        return 'go';
      },
      pairLeftOf: (left) => Math.min(left.leadLeft, left.followLeft),
      excess: async (left, rule, followRule): Promise<Gate> => {
        const excessLead = left.followWhole !== null && wholeLegOf(job, perp.symbol) !== null && left.leadLive > 0;
        const excessFollow = left.followWhole !== null && lotsDownOf(left.followLeft, followRule.lot) > 0;
        if (!excessLead && !excessFollow) return 'go';
        return L.sendExcess(step, perp, excessLead ? perp : follow, excessLead ? rule : followRule, excessLead ? left.leadLeft : left.followLeft, closes);
      },
    };
  };

  return { kindOf, runBoros };
}
