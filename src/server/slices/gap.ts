import { parseSymbol } from '../../core/numbers';
import type { DealRequest } from '../../engine/create';
import type { Store } from '../../engine/db';
import { project } from '../../engine/decide';
import { FX_ZERO, fx, fxMax, fxStr } from '../../engine/fx';
import type { PairRow, Side } from '../../engine/types';
import { hedgeBeforeOf, type HaltKind, type Job, type JobFollow, type JobStatus, SLICE_STEP, type Step } from '../rebalanceJob';
import { addQty, type ChildLeg, engineOf, type FixDeps, filledOf, lotsDownOf, lotsOf, qtyText, sendOneLeg } from './child';

/** The run fields a hedge gap lives in. A TWAP and a rebalance job both
 * carry them under the same names. */
export interface GapHost {
  status: JobStatus;
  notHedgedQty: number;
  follow?: JobFollow | null;
  unwindTarget?: JobFollow | null;
  paused: boolean;
  pauseRequested: boolean;
  haltReason: string | null;
  haltKind?: HaltKind | null;
}

/** A gap one leg filled past the other: what follows it and what unwinds it. */
export interface Gap {
  qty: number;
  follow: JobFollow;
  unwind: JobFollow | null;
}

export const opposite = (side: Side): Side => (side === 'BUY' ? 'SELL' : 'BUY');

/** Settles a gap a fix closed `done` of. A rest of a lot or more keeps the
 * run halted on it and returns false. */
export function settleGap(host: GapHost, gap: number, done: number, lot: number): boolean {
  const rest = Math.max(0, addQty(gap, -done));
  if (rest >= lot) {
    host.status = 'halted';
    host.notHedgedQty = rest;
    if (host.follow) host.follow = { ...host.follow, qty: rest };
    if (host.unwindTarget) host.unwindTarget = { ...host.unwindTarget, qty: rest };
    return false;
  }
  host.notHedgedQty = 0;
  host.follow = null;
  host.unwindTarget = null;
  return true;
}

/** Settles the gap; a rest under one lot leaves the run paused. */
export function holdOrPause<H extends GapHost>(host: H, gap: number, done: number, lot: number, write: (host: H) => void): H {
  if (settleGap(host, gap, done, lot)) {
    host.paused = true;
    host.pauseRequested = false;
    host.haltReason = null;
    host.haltKind = null;
  }
  write(host);
  return host;
}

/** Closes `qty` of a gap with one-leg taker (or `limit`) orders, at most
 * `capLots` lots each. A part that fills short ends the close. */
export async function closeInParts(
  deps: FixDeps,
  target: ChildLeg,
  qty: number,
  o: {
    lot: string;
    capLots: number;
    idOf: () => string;
    /** Read right before each send: false sends nothing more (the run halted
     * or slept while a part was out). */
    mayStart?: () => boolean;
    sent?: () => void;
    limit?: Partial<DealRequest> | null;
    onPart?: (filled: number, part: PairRow) => Promise<void> | void;
  },
): Promise<{ done: number; lot: number }> {
  let left = lotsDownOf(qty, o.lot);
  const partLots = Math.ceil(left / Math.max(1, Math.ceil(left / o.capLots)));
  let done = 0;
  while (left > 0) {
    const lots = Math.min(left, partLots);
    if (o.mayStart && !o.mayStart()) break;
    const ended = await sendOneLeg(deps, o.idOf(), { symbol: target.symbol, side: target.side, reduceOnly: target.reduceOnly }, qtyText(lots, o.lot), o.limit ?? null);
    const filled = filledOf(engineOf(deps).store, ended).a;
    o.sent?.();
    await o.onPart?.(filled, ended);
    done = addQty(done, filled);
    if (lotsOf(filled, o.lot) < lots) break;
    left -= lots;
  }
  return { done, lot: Number(o.lot) };
}

/** The slice step a run is on, or the slice its retry Converts lead to. */
export function sliceStepBehind(job: Job): Step | null {
  const step = job.steps[job.stepIndex];
  if (!step || step.name === SLICE_STEP) return step ?? null;
  if (!step.retry) return null;
  const next = job.steps.slice(job.stepIndex + 1).find((later) => !later.name.startsWith('Convert'));
  return next?.name === SLICE_STEP ? next : null;
}

export function unwindTargetOf(job: Job, step: Step, child: PairRow | null, qty: number): JobFollow | null {
  if (job.kind !== 'realize') {
    if (!child) return null;
    return { symbol: child.a.contract, exchange: parseSymbol(child.a.contract).exchange, side: child.a.side === 'BUY' ? 'SELL' : 'BUY', qty, reduceOnly: child.a.reduceOnly !== true };
  }
  const leg = job.realize?.legs.find((row) => row.symbol === step.perp?.symbol);
  const hedge = leg ? hedgeBeforeOf(job, leg) : undefined;
  return hedge ? { symbol: hedge.symbol, exchange: hedge.exchange, side: hedge.side === 'LONG' ? 'SELL' : 'BUY', qty, reduceOnly: true } : null;
}

export function openGapOf(store: Store, job: Job): Gap | null {
  const step = sliceStepBehind(job);
  const child = step?.lead ? store.getPair(step.lead.text) : null;
  if (!step?.follow || !child?.b) return null;
  // A Delever fix ends the halted child, then closes its gap in `-g` parts:
  // the job keeps what is left of that gap.
  const fixing = job.kind !== 'realize' && child.mode === 'DONE';
  if (child.mode !== 'HALTED' && child.mode !== 'STOPPING' && !fixing) return null;
  if (job.kind !== 'realize' && child.mode === 'HALTED' && child.haltKind !== 'hedge-margin') return null;
  const proj = project(child, store.listOrders(child.id));
  const childGap = Number(fxStr(fxMax(FX_ZERO, fx(proj.aFilled) - fx(proj.bFilled))));
  const qty = fixing ? Math.min(job.notHedgedQty, childGap) : childGap;
  if (!(qty > 0)) return null;
  const { symbol, exchange, side, reduceOnly } = step.follow;
  const unwind = fixing && job.unwindTarget ? { ...job.unwindTarget, qty } : unwindTargetOf(job, step, child, qty);
  return { qty, follow: { symbol, exchange, side, qty, reduceOnly }, unwind };
}

function realizeGapOf(store: Store, job: Job): Gap | null {
  if (job.kind !== 'realize') return null;
  const step = sliceStepBehind(job);
  const leg = job.realize?.legs.find((row) => row.symbol === step?.perp?.symbol);
  if (!step?.follow || !step.perp || !leg) return null;
  const child = step.lead ? store.getPair(step.lead.text) : null;
  let open = leg.filledQty - (step.qty ?? 0);
  if (child && step.lead) {
    const proj = project(child, store.listOrders(child.id));
    const onLead = child.a.contract === step.perp.symbol && child.a.side === step.perp.side;
    const lead = onLead ? Number(proj.aFilled) : 0;
    const follow = Number(onLead ? proj.bFilled : proj.aFilled);
    open += lead - step.lead.credited - (follow - (step.hedge?.credited ?? 0));
  }
  for (let tag = job.tagCount, part = store.getPair(`${job.id}-g${tag}`); part; tag += 1, part = store.getPair(`${job.id}-g${tag}`)) {
    open -= Number(project(part, store.listOrders(part.id)).aFilled);
  }
  const qty = Math.max(0, Math.round(open * 1e8) / 1e8);
  if (!(qty > 0)) return null;
  const { symbol, exchange, side, reduceOnly } = step.follow;
  return { qty, follow: { symbol, exchange, side, qty, reduceOnly }, unwind: unwindTargetOf(job, step, child, qty) };
}

/** Saves the gap a Realize or Delever has open, read from its children. */
export function markOpenGap(store: Store, job: Job): void {
  const gap = openGapOf(store, job) ?? realizeGapOf(store, job);
  job.notHedgedQty = gap?.qty ?? 0;
  job.follow = gap?.follow ?? null;
  job.unwindTarget = gap?.unwind ?? null;
}
