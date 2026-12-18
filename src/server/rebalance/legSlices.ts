import { classifyGateError, type ClassifiedError } from '../../core/errors';
import { commonLotOf, parseSymbol } from '../../core/numbers';
import { minQtyOf, positiveOf, realizeFeePerCoin } from '../../core/rebalance/realize';
import { takerAfterCapSec } from '../../core/twap';
import { REPEG_DEFAULT_BP, type DealRequest } from '../../engine/create';
import type { Store } from '../../engine/db';
import { commands } from '../../engine/loop';
import type { PairRow } from '../../engine/types';
import {
  HALT_TEXT,
  haltReasonFor,
  type Job,
  type JobFollow,
  MAKER_REST_MS,
  type PerpOrder,
  type RealizeJobLeg,
  REOPEN_HALT,
  restGapOf,
  type SliceCut,
  SLICE_STEP,
  type Step,
  type StepPerp,
} from '../rebalanceJob';
import {
  addQty,
  type ChildLeg,
  childLeg,
  closeKey,
  engineOf,
  type FixDeps,
  filledOf,
  heldSettled,
  isBelowMinimum,
  isLive,
  lotsDownOf,
  lotsOf,
  nextChildId,
  oneLegChild,
  qtyText,
  refusedAsTooSmall,
  sendWithIntent,
  stopLiveChild,
  waitEnded,
} from '../slices/child';
import { chargeChildCost, type CostPolicy, MAKER_FEE_BP, TAKER_FEE_BP } from '../slices/cost';
import { closeInParts, markOpenGap, sliceStepBehind } from '../slices/gap';
import { childHaltOf, SLEEP_TEXT } from '../slices/halt';
import type { Gate, SlicePlugin } from '../slices/pass';
import { POLL_MS, waitsForInterval } from '../slices/schedule';
import { isSlicedTwap } from '../slices/view';
import { legCapOf, sliceQtyOf as sizeOf, sliceRule, type SliceRule } from '../slices/size';
import { followPlannedOf, legFor, setBorosGap, wholeLegOf } from './legs';
import { midOf, type RunCtx, type RunnerDeps, type TwapRunDeps } from './runCtx';

/** What the Realize and Delever slices share: the child of the slice step,
 * its request, its cost, its size and the pass that runs it. Each kind adds
 * what differs through a `LegKind`. */

/** Why a slice is not sent: the dollar cap or the venue's largest order is
 * under one lot every leg can trade. */
export const capUnderLotText = (lot: string, coin: string): string => `The size cap is under one lot (${lot} ${coin}). Nothing was sent.`;

export const costPolicyOf = (job: Job): CostPolicy => (job.kind === 'realize' ? 'matched' : 'signed-move');

/** Adds a child's fee and price cost to the job, priced the job's way. */
export const chargeJobCost = (deps: FixDeps, job: Job, pair: PairRow, mid: number, midB = mid): Promise<void> =>
  chargeChildCost(engineOf(deps), job, pair, costPolicyOf(job), mid, midB);

export function feePerCoinOf(job: Job, step: Step, leg: RealizeJobLeg, mark: number): number {
  const rate = leg.takerRate;
  if (typeof rate === 'number' && Number.isFinite(rate) && rate >= 0) return realizeFeePerCoin(mark, rate);
  const bp = job.exec === 'market' || step.cut?.taker === true ? 2 * TAKER_FEE_BP : MAKER_FEE_BP + TAKER_FEE_BP;
  return (mark * bp) / 10_000;
}

/** Books what the slice child filled on each leg into the step. */
export function creditSliceChild(job: Job, store: Store, pair: PairRow): void {
  const step = job.steps[job.stepIndex];
  const leg = legFor(job, step);
  const perp = step?.perp;
  if (!step || !leg || !perp || step.lead?.text !== pair.id) return;
  const filled = filledOf(store, pair);
  const onLead = pair.a.contract === perp.symbol && pair.a.side === perp.side;
  const leadNow = onLead ? filled.a : 0;
  const followNow = onLead ? filled.b : filled.a;
  leg.filledQty = addQty(leg.filledQty, leadNow - step.lead.credited);
  step.lead.credited = leadNow;
  const hedge = step.hedge ?? { ...step.lead, credited: 0 };
  step.hedge = hedge;
  step.qty = addQty(step.qty ?? 0, followNow - hedge.credited);
  hedge.credited = followNow;
}

/** Slice orders already charged, or being charged. A pass can still wait on
 * the fee read when a wake halts the job and the trader presses Abandon. */
const chargedLeads = new WeakSet<PerpOrder>();

/** Adds an ended slice child's fee, price cost and realized profit to the
 * job, once for each child. */
async function costSliceChild(deps: FixDeps, job: Job, step: Step, leg: RealizeJobLeg, pair: PairRow): Promise<void> {
  const { store } = engineOf(deps);
  const { lead } = step;
  if (!lead || chargedLeads.has(lead)) return;
  chargedLeads.add(lead);
  const mid = lead.mid ?? 0;
  await chargeJobCost(deps, job, pair, mid, step.hedge ? (step.hedge.mid ?? 0) : mid);
  const avgA = positiveOf(store.avgFillPrice(pair.id, 'A') ?? '');
  const entry = lead.entry ?? 0;
  if (avgA > 0 && entry > 0 && pair.a.contract === leg.symbol) {
    leg.realizedUsd += filledOf(store, pair).a * (leg.side === 'SHORT' ? entry - avgA : avgA - entry);
  }
}

/** Charges the slice child an abandoned run leaves behind: no pass runs
 * after an Abandon to charge it. */
export async function costLeftChild(deps: RunnerDeps, job: Job): Promise<void> {
  const step = sliceStepBehind(job);
  const leg = step ? legFor(job, step) : undefined;
  const child = deps.twap && step?.lead ? deps.twap.store.getPair(step.lead.text) : null;
  if (step && leg && child && !isLive(child)) await costSliceChild(deps, job, step, leg, child);
}

export function resumeRun(job: Job): void {
  job.status = 'running';
  job.paused = false;
  job.haltReason = null;
  job.haltKind = null;
  job.notHedgedQty = 0;
  job.follow = null;
  job.unwindTarget = null;
}

export async function settleHalted(deps: RunnerDeps, job: Job, halted: PairRow): Promise<{ settled: PairRow; gap: number }> {
  const store = engineOf(deps).store;
  const settled = await heldSettled(deps, halted);
  creditSliceChild(job, store, settled);
  const filled = filledOf(store, settled);
  return { settled, gap: Math.max(0, addQty(filled.a, -filled.b)) };
}

const LIMIT_FIX_BAND_PCT = 0.25;

const LIMIT_FIX_REST_SEC = MAKER_REST_MS / 1000;

function limitFixOf(job: Job): Pick<DealRequest, 'execution' | 'pricePolicy' | 'timeoutSec' | 'repegBehindBp' | 'clipBandPct'> {
  const twap = job.deleverTwap;
  const timing = twap
    ? { timeoutSec: twap.takerAfterSec === undefined ? takerAfterCapSec(twap.intervalSec) : twap.takerAfterSec, repegBehindBp: twap.repegBehindBp === undefined ? REPEG_DEFAULT_BP : twap.repegBehindBp }
    : job.maker
      ? { timeoutSec: job.maker.takerAfterSec, repegBehindBp: job.maker.repegBehindBp }
      : { timeoutSec: LIMIT_FIX_REST_SEC, repegBehindBp: REPEG_DEFAULT_BP };
  const timeoutSec = Math.min(timing.timeoutSec ?? LIMIT_FIX_REST_SEC, LIMIT_FIX_REST_SEC);
  return { execution: 'maker', pricePolicy: 'touch', clipBandPct: LIMIT_FIX_BAND_PCT, ...timing, timeoutSec };
}

/** Books one `-g` gap order into the slice step and takes what it filled off
 * the job's open gap. An order on the follow perp hedges the gap; any other
 * unwinds it: a Realize counts it hedged by shrinking the leg, a Delever
 * takes it off what the lead closed. */
export function creditGapPart(job: Job, step: Step, part: PairRow, filled: number): void {
  const leg = legFor(job, step);
  const onFollow = part.a.contract === step.follow?.symbol && part.a.side === step.follow?.side;
  if (onFollow || job.kind === 'realize') step.qty = addQty(step.qty ?? 0, filled);
  if (!onFollow && leg && job.kind === 'realize') leg.shrunkQty = addQty(leg.shrunkQty ?? 0, filled);
  if (!onFollow && leg && job.kind !== 'realize') leg.filledQty = Math.max(0, addQty(leg.filledQty, -filled));
  const rest = Math.max(0, addQty(job.notHedgedQty, -filled));
  job.notHedgedQty = rest;
  if (job.follow) job.follow = { ...job.follow, qty: rest };
  if (job.unwindTarget) job.unwindTarget = { ...job.unwindTarget, qty: rest };
}

/** Closes `qty` of a gap on `target` with `<job>-g<tag>` one-leg orders, in
 * parts no larger than the venue and dollar caps. Each part is booked and
 * saved with the tag past it once it ends, so a crash leaves at most the
 * part at `tagCount` to book (see `creditGapChild`). `credit` books the part
 * into the job; a reopen books its own. */
export async function closeGap(
  deps: RunnerDeps,
  job: Job,
  target: JobFollow,
  qty: number,
  o: { limit?: boolean; credit?: boolean; onPart?: (filled: number, part: PairRow) => Promise<void> | void } = {},
): Promise<{ done: number; lot: number }> {
  const limit = o.limit === true;
  const rule = await sliceRule(deps, target.symbol);
  const capUsd = job.slice?.capsUsd?.[target.symbol] ?? 0;
  const mid = capUsd > 0 ? ((await midOf(deps, target.symbol)) ?? 0) : 0;
  const capLots = Math.max(1, Math.floor(legCapOf(rule, { maker: limit, mid, capUsd }) / Number(rule.lot) + 1e-9));
  const step = sliceStepBehind(job);
  // A reopen runs inside a running pass: a halt (a sleep) that lands while a
  // part is out sends no more. A fix runs on a halted job.
  const running = job.status === 'running';
  return closeInParts(deps, target, qty, {
    lot: rule.lot,
    capLots,
    idOf: () => `${job.id}-g${job.tagCount}`,
    mayStart: () => !running || job.status === 'running',
    sent: () => {
      job.tagCount += 1;
    },
    limit: limit ? limitFixOf(job) : null,
    onPart: async (filled, part) => {
      if (o.credit && step) creditGapPart(job, step, part, filled);
      await o.onPart?.(filled, part);
      deps.jobs.write(job);
    },
  });
}

/** Books the `-g` gap orders a fix or reopen sent that the job has not
 * booked yet: the one at `tagCount` a crash left, and any after it. A halted
 * run then reads its open gap again, and a Delever its Boros share. */
export async function creditGapChild(deps: RunnerDeps, job: Job): Promise<void> {
  const store = engineOf(deps).store;
  const step = sliceStepBehind(job);
  if (!step?.follow) return;
  const credits = job.tagCount;
  for (let sent = store.getPair(`${job.id}-g${job.tagCount}`); sent; sent = store.getPair(`${job.id}-g${job.tagCount}`)) {
    const ended = await waitEnded(deps, store, sent.id);
    creditGapPart(job, step, ended, filledOf(store, ended).a);
    await chargeJobCost(deps, job, ended, 0);
    job.tagCount += 1;
    deps.jobs.write(job);
  }
  if (job.tagCount === credits) return;
  if (job.status === 'halted') markOpenGap(store, job);
  setBorosGap(job);
  deps.jobs.write(job);
}

/** A sleep stops a sliced Realize or Delever and halts it; during a Realize
 * gap it only marks the reopen to finish. */
export function sleepHaltSliced(deps: Pick<TwapRunDeps, 'store' | 'engineWake' | 'jobs'>, job: Job, gap: { fromMs: number; toMs: number }): Job {
  const gapCut = job.kind === 'realize' && job.status === 'running' ? sliceStepBehind(job)?.cut : null;
  if (gapCut?.gap) {
    void stopLiveChild(deps, job, true);
    gapCut.reopenOnly = true;
    deps.jobs.write(job);
    return job;
  }
  if (!isSlicedTwap(job) || job.status !== 'running') return job;
  void stopLiveChild(deps, job, true);
  markOpenGap(deps.store, job);
  job.sleptFrom = gap.fromMs;
  job.sleptTo = gap.toMs;
  job.pauseRequested = false;
  job.status = 'halted';
  job.haltKind = 'sleep';
  job.haltReason = SLEEP_TEXT;
  job.sizeRefusal = null;
  deps.jobs.write(job);
  return job;
}

/** What is left to slice on each leg of the step. */
export interface LegsLeft {
  leadLive: number;
  leadLeft: number;
  followLeft: number;
  followWhole: ReturnType<typeof wholeLegOf>;
}

/** How a slice starts for one kind: the gap a Realize slice 1 opens, the
 * entry it reads and the position it stores before the close. */
export interface StartHooks {
  firstQty(k: number): number;
  onStart?(): void;
  gapCut?(k: number, qty: number): Partial<SliceCut> | null;
  entry?(): Promise<number | null>;
  beforeSend?(): Promise<void>;
  afterSend?(inGap: boolean): void;
}

/** What one kind (Realize or Delever) brings to the shared leg slices. */
export interface LegKind extends StartHooks {
  /** The `symbol:side` legs whose orders must be reduce-only. */
  closes: ReadonlySet<string>;
  onHalted(child: PairRow): Promise<void>;
  afterCost?(child: PairRow): Promise<Gate>;
  afterWrite?(child: PairRow): Promise<Gate>;
  beforePause?(): Promise<Gate>;
  pairLeftOf(left: LegsLeft): number;
  beforeSlice?(o: { pairLeft: number; lot: string; rule: SliceRule; mid: number; capQty: number }): Promise<Gate>;
  excess?(left: LegsLeft, rule: SliceRule, followRule: SliceRule): Promise<Gate>;
  onMarginRefused?(): Promise<void>;
}

export const closesOf = (legs: Pick<ChildLeg, 'symbol' | 'side'>[]): ReadonlySet<string> => new Set(legs.map(closeKey));

export type LegSlices = ReturnType<typeof legSlices>;

export function legSlices(ctx: RunCtx) {
  const { job, deps, crossEx, halt, finish } = ctx;
  const twap = job.kind === 'delever' || job.kind === 'realize' ? (job.deleverTwap ?? null) : null;
  const longWait = !!job.maker && (job.maker.takerAfterSec === null || job.maker.takerAfterSec > MAKER_REST_MS / 1000);

  const liveQtyOf = async (symbol: string, side: RealizeJobLeg['side']): Promise<number> => {
    const signed = Number(((await crossEx().listCrossexPositions()).body ?? []).find((position) => position.symbol === symbol)?.positionQty ?? 0);
    if (!Number.isFinite(signed)) throw new Error(`Gate sent no position size for ${symbol}`);
    return Math.max(0, side === 'SHORT' ? -signed : signed);
  };

  const wholeLotsOf = async (leg: RealizeJobLeg, lot: string, planned: number): Promise<number> => {
    const live = lotsDownOf(await liveQtyOf(leg.symbol, leg.side), lot);
    if (live >= planned) return planned;
    leg.positionQty = addQty(leg.filledQty, Number(qtyText(live, lot)));
    leg.qty = leg.positionQty;
    deps.jobs.write(job);
    return live;
  };

  const sliceRequest = (id: string, perp: StepPerp, follow: StepPerp | null, qty: string): DealRequest => {
    const base = { id, a: childLeg(perp), b: follow ? childLeg(follow) : null, qty };
    if (job.exec === 'market') return { ...base, execution: 'taker' };
    return {
      ...base,
      execution: 'maker',
      pricePolicy: 'touch',
      timeoutSec: twap ? (twap.takerAfterSec === undefined ? takerAfterCapSec(twap.intervalSec) : twap.takerAfterSec) : job.maker ? job.maker.takerAfterSec : MAKER_REST_MS / 1000,
      ...(twap ? { deadlineCapSec: takerAfterCapSec(twap.intervalSec) } : {}),
      ...(twap ? (twap.repegBehindBp === undefined ? {} : { repegBehindBp: twap.repegBehindBp }) : job.maker ? { repegBehindBp: job.maker.repegBehindBp } : {}),
    };
  };

  /** A slice goes out only while the run runs and no pause waits: a halt (a
   * sleep) or a pause that lands while the run awaits a read sends nothing. */
  const maySend = (): boolean => job.status === 'running' && !job.pauseRequested;

  /** Sends one slice child; false when the run stopped running before the send. */
  const sendChild = async (step: Step, perp: StepPerp, req: DealRequest, mid: number, entry: number | null, closes: ReadonlySet<string>): Promise<boolean> => {
    const hedgeMid = job.kind === 'delever' && step.follow ? await midOf(deps, step.follow.symbol) : mid;
    const engine = engineOf(deps);
    const sentAt = deps.now();
    // Read with no await between it and the send.
    if (!maySend()) return false;
    await sendWithIntent(
      engine,
      req,
      {
        mark: () => {
          step.lead = { text: req.id, venueId: null, sentAt, credited: 0, poc: req.execution === 'maker', price: null, side: perp.side, mid, entry };
          step.hedge = { text: req.id, venueId: null, sentAt, credited: 0, poc: false, price: null, side: step.follow?.side, mid: hedgeMid };
        },
        rollback: () => {
          step.lead = null;
          step.hedge = null;
        },
        write: () => deps.jobs.write(job),
      },
      closes,
    );
    engine.engineWake();
    return true;
  };

  const chargeChild = (pair: PairRow, mid: number, midB = mid): Promise<void> => chargeJobCost(deps, job, pair, mid, midB);

  const costChild = async (step: Step, leg: RealizeJobLeg, pair: PairRow): Promise<void> => {
    await costSliceChild(deps, job, step, leg, pair);
    step.lead = null;
    step.hedge = null;
    deps.jobs.write(job);
  };

  const unsavedHalt = (): boolean => job.status === 'halted' && !job.haltReason;

  const haltRefused = (leg: RealizeJobLeg): void => {
    job.haltReason = REOPEN_HALT.refused(leg, job.notHedgedQty, '');
    job.haltKind = 'not-hedged';
    deps.jobs.write(job);
    deps.onHalt(job);
    deps.onDone?.();
  };

  const capQtyOf = (perp: StepPerp, follow: StepPerp, rule: SliceRule, followRule: SliceRule, mid: number): number =>
    Math.min(
      legCapOf(rule, { maker: job.exec === 'maker', mid, capUsd: job.slice?.capsUsd?.[perp.symbol] ?? 0 }),
      legCapOf(followRule, { maker: false, mid, capUsd: job.slice?.capsUsd?.[follow.symbol] ?? 0 }),
    );

  const sliceQtyOf = (step: Step, pairLeft: number, lot: string, rule: SliceRule, mid: number, capQty: number, hooks: Pick<StartHooks, 'firstQty'>): { n: number; k: number; qty: number } => {
    const slice = job.slice ?? { index: 1, count: 1, sizeUsd: 0 };
    const firstEver = !step.cut && job.steps.findIndex((candidate) => candidate.name === SLICE_STEP) === job.steps.indexOf(step);
    const n = firstEver ? slice.index : slice.index + 1;
    const k = step.cut ? (step.cut.n ?? slice.index) + 1 : 1;
    const minQty = minQtyOf(rule.limits, lot, mid);
    const first = hooks.firstQty(k);
    if (twap) {
      const total = twap.legs?.find((row) => row.symbol === step.perp?.symbol)?.slices ?? twap.slices;
      slice.count = Math.max(twap.slices, n);
      return { n, k, qty: first > 0 ? Math.min(first, pairLeft, capQty) : sizeOf(pairLeft, lot, { kind: 'even', k, slices: total, minQty, capQty }).qty };
    }
    if (first > 0) return { n, k, qty: Math.min(first, pairLeft, capQty) };
    const askedQty = Math.min(slice.sizeUsd > 0 ? slice.sizeUsd / mid : Infinity, capQty);
    const { qty, count } = sizeOf(pairLeft, lot, { kind: 'usd', sliceQty: Number.isFinite(askedQty) ? askedQty : 0, minQty, capQty });
    slice.count = Math.max(slice.count, n - 1 + (count ?? 0));
    return { n, k, qty };
  };

  const twapWaits = (step: Step): boolean => {
    if (!twap) return false;
    const last = step.cut ?? job.steps.slice(0, job.steps.indexOf(step)).filter((earlier) => earlier.name === SLICE_STEP && earlier.cut).at(-1)?.cut ?? null;
    return waitsForInterval(last?.at ?? null, twap.intervalSec, deps.now());
  };

  const startSlice = async (step: Step, perp: StepPerp, follow: StepPerp, leg: RealizeJobLeg, o: { pairLeft: number; lot: string; rule: SliceRule; mid: number; capQty: number }, kind: LegKind): Promise<void> => {
    const { pairLeft, lot, rule, mid, capQty } = o;
    const { n, k, qty } = sliceQtyOf(step, pairLeft, lot, rule, mid, capQty, kind);
    // Never past the cap (the dollar cap or the venue's largest order). A
    // slice sized under one lot sends what the rest and the cap allow; a cap
    // under one lot sends nothing.
    const capLots = lotsDownOf(Math.min(pairLeft, capQty), lot);
    const lots = Math.min(lotsDownOf(qty, lot) > 0 ? lotsDownOf(qty, lot) : capLots, capLots);
    if (lots <= 0) return halt(capUnderLotText(lot, parseSymbol(perp.symbol).base));
    const slice = job.slice ?? { index: n, count: 1, sizeUsd: 0 };
    kind.onStart?.();
    const before = { cut: step.cut ?? null, index: slice.index, qty: slice.qty };
    slice.index = n;
    if (!step.cut || slice.qty === undefined) slice.qty = qty;
    job.slice = slice;
    const gapCut = kind.gapCut?.(k, qty) ?? null;
    const inGap = gapCut !== null;
    step.cut = { qty, from: leg.filledQty, at: deps.now(), ioc: job.exec === 'market', n: k, ...(gapCut ?? {}) };
    const entry = kind.entry ? await kind.entry() : null;
    const id = nextChildId(engineOf(deps).store, job.id, n);
    const req = sliceRequest(id, perp, inGap ? null : follow, qtyText(lots, lot));
    ctx.triedQty = Number(qtyText(lots, lot));
    await kind.beforeSend?.();
    const undo = (): void => {
      step.cut = before.cut;
      slice.index = before.index;
      if (before.qty === undefined) delete slice.qty;
      else slice.qty = before.qty;
      deps.jobs.write(job);
    };
    try {
      if (!(await sendChild(step, perp, req, mid, entry, kind.closes))) return undo();
    } catch (err) {
      if (!step.lead) undo();
      throw err;
    }
    job.topUpPending = false;
    job.fallbackPending = false;
    kind.afterSend?.(inGap);
    if (step.retry) {
      step.retry = null;
      deps.jobs.write(job);
    }
  };

  const finishSlices = (step: Step, leg: RealizeJobLeg, follow: StepPerp): void => {
    const skew = Math.max(0, addQty(wholeLegOf(job, leg.symbol)?.before ?? leg.qty, -followPlannedOf(job, step, leg)));
    const rest = Math.max(0, addQty(addQty(leg.filledQty, -(step.qty ?? 0)), -skew));
    const gap = rest > 0 ? restGapOf(job, leg, follow.symbol, rest) : null;
    if (gap) job.openGaps = [...(job.openGaps ?? []), gap];
    finish(step, step.qty ?? 0, step.from);
  };

  /** Resumes a halted child as it is: the engine sends the rest of its hedge. */
  const resumeChild = (step: Step, child: PairRow): void => {
    const engine = engineOf(deps);
    ctx.resumeHalted = false;
    step.retry = null;
    commands.resumeAfterHalt(engine.store, child.id);
    engine.engineWake();
    deps.jobs.write(job);
  };

  /** Halts on a halted child: a refused hedge, or an error with an alert. */
  const haltOnChild = (child: PairRow): void => {
    const slice = job.slice?.index ?? 1;
    const halted = childHaltOf(child, slice, child.haltReason);
    if (halted.kind === 'error') engineOf(deps).store.alert('error', child.id, halted.reason, deps.now());
    halt(halted.reason, halted.kind);
  };

  /** The Realize or Delever slice step as a slice plug-in. */
  const pluginOf = (step: Step, perp: StepPerp, follow: StepPerp, leg: RealizeJobLeg, kind: LegKind): SlicePlugin => ({
    child: () => {
      // No engine, no slice: the run halts on it before it reads anything.
      const engine = engineOf(deps);
      const child = step.lead ? engine.store.getPair(step.lead.text) : null;
      if (step.lead && !child) {
        step.lead = null;
        step.hedge = null;
        deps.jobs.write(job);
      }
      return child;
    },
    credit: (child) => {
      creditSliceChild(job, engineOf(deps).store, child);
      deps.jobs.write(job);
    },
    pauseRequested: () => job.pauseRequested,
    whileLive: () => deps.sleep(POLL_MS),
    pauseLive: async (child) => {
      if (twap || longWait) {
        commands.stop(engineOf(deps).store, child.id);
        engineOf(deps).engineWake();
      }
      await deps.sleep(POLL_MS);
    },
    onHalted: (child) => kind.onHalted(child),
    afterSlice: async (child) => {
      const store = engineOf(deps).store;
      if (step.cut) step.cut.taker = store.listOrders(child.id).some((row) => row.leg === 'A' && row.kind === 'taker' && Number(row.cumQty) > 0);
      await costChild(step, leg, child);
      if (kind.afterCost && (await kind.afterCost(child)) === 'stop') return 'stop';
      deps.jobs.write(job);
      if (kind.afterWrite && (await kind.afterWrite(child)) === 'stop') return 'stop';
      if (refusedAsTooSmall(store, child)) {
        finishSlices(step, leg, follow);
        return 'stop';
      }
      return 'go';
    },
    beforePause: async () => {
      if (job.status !== 'running') return 'stop';
      if (kind.beforePause && (await kind.beforePause()) === 'stop') return 'stop';
      return 'go';
    },
    pause: () => ctx.pauseNow(),
    next: async () => {
      if (deps.pollOnly) return halt(HALT_TEXT.restart, 'restart');
      const rule = await sliceRule(deps, perp.symbol);
      const followRule = follow.symbol === perp.symbol ? rule : await sliceRule(deps, follow.symbol);
      const lot = commonLotOf([rule.lot, followRule.lot]);
      const leadLots = Math.min(lotsOf(addQty(leg.qty, -leg.filledQty), rule.lot), lotsOf(addQty(leg.positionQty, -leg.filledQty), rule.lot));
      const leadLive = leadLots > 0 && wholeLegOf(job, leg.symbol) ? await wholeLotsOf(leg, rule.lot, leadLots) : Math.max(0, leadLots);
      const leadLeft = Number(qtyText(leadLive, rule.lot));
      const followWhole = wholeLegOf(job, follow.symbol);
      const followPlanned = addQty(followPlannedOf(job, step, leg), -(step.qty ?? 0));
      const followLeft = followWhole ? Math.min(followPlanned, await liveQtyOf(follow.symbol, followWhole.side)) : followPlanned;
      const left: LegsLeft = { leadLive, leadLeft, followLeft, followWhole };
      const pairLeft = kind.pairLeftOf(left);
      if (lotsDownOf(pairLeft, lot) > 0) {
        if (twapWaits(step)) return deps.sleep(POLL_MS);
        const mid = await midOf(deps, perp.symbol);
        if (mid === null) return deps.sleep(POLL_MS);
        const o = { pairLeft, lot, rule, mid, capQty: capQtyOf(perp, follow, rule, followRule, mid) };
        if (kind.beforeSlice && (await kind.beforeSlice(o)) === 'stop') return;
        return await startSlice(step, perp, follow, leg, o, kind);
      }
      if (kind.excess && (await kind.excess(left, rule, followRule)) === 'stop') return;
      finishSlices(step, leg, follow);
    },
    onError: async (err) => {
      if (unsavedHalt()) return haltRefused(leg);
      const c: ClassifiedError = classifyGateError(err);
      if (c.retryable) return deps.sleep(POLL_MS);
      if (c.category === 'auth') return halt(REOPEN_HALT.tradePermission);
      if (c.category === 'insufficient-margin' && kind.onMarginRefused) return kind.onMarginRefused();
      halt(haltReasonFor(err));
    },
  });

  /** Sends a one-leg close of what one leg has left past the other. */
  const sendExcess = async (step: Step, perp: StepPerp, on: StepPerp, onRule: SliceRule, qty: number, closes: ReadonlySet<string>): Promise<Gate> => {
    const lots = lotsDownOf(qty, onRule.lot);
    const mid = (await midOf(deps, on.symbol)) ?? 0;
    const id = nextChildId(engineOf(deps).store, job.id, job.slice?.index ?? 1);
    const req = oneLegChild(id, on, qtyText(lots, onRule.lot));
    try {
      await sendChild(step, perp, req, mid, null, closes);
      // Sent, or the run stopped running: either way this pass ends.
      return 'stop';
    } catch (err) {
      if (!isBelowMinimum(err)) throw err;
      return 'go';
    }
  };

  return {
    twap,
    liveQtyOf,
    sliceRequest,
    sendChild,
    chargeChild,
    capQtyOf,
    sliceQtyOf,
    finishSlices,
    unsavedHalt,
    haltRefused,
    resumeChild,
    haltOnChild,
    sendExcess,
    pluginOf,
  };
}
