import { prettyVenue } from '../../../web/src/lib/fmt';
import { symbolBook } from '../../core/estimate/books';
import { walkBook } from '../../core/estimate/fill';
import { parseSymbol } from '../../core/numbers';
import { isRefusedOpen } from '../../core/openCheck';
import { restPlan, sliceBoundsOf, takerAfterCapSec, TWAP_LIMITS } from '../../core/twap';
import type { DealRequest } from '../../engine/create';
import type { Store } from '../../engine/db';
import { project } from '../../engine/decide';
import { type Fx, FX_ZERO, fx, fxFloorToStep, fxMax, fxStr } from '../../engine/fx';
import { commands } from '../../engine/loop';
import type { PairRow, Side } from '../../engine/types';
import { childIdFor, haltReasonFor, type HaltKind, isChildOf, type SizeRefusal, type TwapDealTemplate } from '../rebalanceJob';
import { closeKey, type SliceEngine, sendWithIntent, stopLiveChild } from '../slices/child';
import { childHaltOf, isMarginRefusal, isRefusedForMargin, isRetryable } from '../slices/halt';
import type { SlicePlugin } from '../slices/pass';
import type { SleepWatch } from '../slices/schedule';
import { type Breach, breachOf, carryQtyOf, minRefusalOf } from '../slices/size';
import type { TwapJob, TwapStore } from './twapJob';

/** The TWAP plug-in for the shared slice pass: a TWAP's progress lives in
 * `job.twap`; its rest is read from the fills of its children. */

export interface TwapEngineDeps extends SliceEngine {
  jobs: TwapStore;
  watch: SleepWatch;
  readBook?: typeof symbolBook;
}

// Only fresh, full-depth quotes can release a slice. Never use the preview's
// cached book, reference price or extrapolated tail for this decision.
async function closeSpreadOf(deps: TwapEngineDeps, deal: TwapDealTemplate, qty: number): Promise<number | null> {
  const { a, b } = deal;
  if (!b || !a.reduceOnly || !b.reduceOnly || a.side === b.side) return null;
  const [buy, sell] = a.side === 'BUY' ? [a, b] : [b, a];
  const read = deps.readBook ?? symbolBook;
  const start = deps.now();
  const books = await Promise.all([buy, sell].map(async (leg) => read(leg.symbol))).catch(() => null);
  const now = deps.now();
  if (!books || now < start || now - start > 2500) return null;
  const [buyBook, sellBook] = books;
  if (!buyBook || !sellBook || !books.every((book) => book && book.ts >= start && book.ts <= now)) return null;
  const ask = walkBook(buyBook.asks, qty);
  const bid = walkBook(sellBook.bids, qty);
  if (!ask || !bid || ask.exhausted || bid.exhausted) return null;
  const spread = ask.avgPrice - bid.avgPrice;
  // Remove floating point dust at an inclusive decimal limit.
  return Number.isFinite(spread) ? Number(spread.toFixed(10)) : null;
}

/** The rest a TWAP leaves when it is under one lot every leg can trade. */
export const restBelowLotText = (rest: string, coin: string, legs: number): string =>
  `${rest} ${coin} left: below one lot of ${legs > 1 ? 'both markets' : 'the market'}`;

const sliceMisses = new Map<string, number>();
const SLICE_MISS_HALT = 3;
const SLICE_MISS_WAIT_MS = 20_000;

export const childOf = (store: Store, job: TwapJob, slice: number): PairRow | null =>
  slice > 0 ? store.getPair(childIdFor(job.id, slice, 1)) : null;

const childrenOf = (store: Store, job: TwapJob): PairRow[] => store.listPairs().filter((pair) => isChildOf(job.id, pair.id));

const makerOf = (job: TwapJob): { symbol: string; side: Side } => (job.twap.makerLeg === 'b' && job.twap.deal.b ? job.twap.deal.b : job.twap.deal.a);

function netFilledOn(store: Store, pair: PairRow, leg: { symbol: string; side: Side }): Fx {
  return store.listOrders(pair.id).reduce((sum, order) => {
    const contract = order.leg === 'A' ? pair.a.contract : pair.b?.contract;
    if (contract !== leg.symbol) return sum;
    return order.side === leg.side ? sum + fx(order.cumQty) : sum - fx(order.cumQty);
  }, FX_ZERO);
}

const filledAll = (store: Store, job: TwapJob): Fx => childrenOf(store, job).reduce((sum, pair) => sum + netFilledOn(store, pair, makerOf(job)), FX_ZERO);

const exchangeOf = (symbol: string): string => parseSymbol(symbol).exchange;

function markOf(store: Store, job: TwapJob): number | null {
  for (let slice = job.twap.sliceIndex; slice > 0; slice -= 1) {
    const pair = childOf(store, job, slice);
    if (!pair) continue;
    const price = Number(store.avgFillPrice(pair.id, 'A') ?? pair.limitPrice ?? NaN);
    if (Number.isFinite(price) && price > 0) return price;
  }
  return null;
}

/** The legs a TWAP closes: a close ticket's legs are reduce-only. */
const closesOf = (deal: TwapDealTemplate): ReadonlySet<string> =>
  new Set([deal.a, ...(deal.b ? [deal.b] : [])].filter((leg) => leg.reduceOnly === true).map(closeKey));

export function haltTwap(deps: TwapEngineDeps, job: TwapJob, kind: HaltKind | null, reason: string | null, sizeRefusal: SizeRefusal | null = null): void {
  job.status = 'halted';
  job.haltKind = kind;
  job.haltReason = reason;
  job.sizeRefusal = sizeRefusal;
  job.twap.nextAt = null;
  delete job.twap.spreadWait;
  job.twap.replan = true;
  replanOf(deps, job);
  deps.jobs.write(job);
  deps.watch.forget(job.id);
  sliceMisses.delete(job.id);
}

function haltSize(deps: TwapEngineDeps, job: TwapJob, breach: Breach, at: { slice: number; qty: Fx; rest: Fx; coin: string }): void {
  const wholeRest = breach.bound === 'min' && at.qty >= at.rest;
  const reason = wholeRest
    ? `Rest ${fxStr(at.qty)} ${at.coin} is under ${breach.venue}'s ${breach.limit} minimum. Resume cannot send it. Stop ends the run.`
    : breach.line;
  haltTwap(deps, job, 'refused', reason, { slice: at.slice, venue: breach.venue, limit: breach.limit, bound: breach.bound, wholeRest });
}

/** Ends a TWAP done. A rest under one lot of every leg cannot be sent, so it
 * is stated rather than counted as filled. */
function finishTwap(deps: TwapEngineDeps, job: TwapJob): void {
  const rest = restOf(deps.store, job);
  job.status = 'done';
  job.haltKind = null;
  job.haltReason = null;
  job.sizeRefusal = null;
  job.endNote = rest > FX_ZERO ? restBelowLotText(fxStr(rest), job.twap.deal.coin, job.twap.deal.b ? 2 : 1) : null;
  job.twap.nextAt = null;
  delete job.twap.spreadWait;
  job.twap.carryQty = '0';
  job.twap.behindQty = '0';
  deps.jobs.write(job);
  deps.watch.forget(job.id);
  sliceMisses.delete(job.id);
}

function pauseTwap(deps: TwapEngineDeps, job: TwapJob): void {
  job.paused = true;
  job.pauseRequested = false;
  haltTwap(deps, job, null, null);
}

const restOf = (store: Store, job: TwapJob): Fx => fxMax(FX_ZERO, fx(job.twap.deal.totalQty) - filledAll(store, job));

/** The next slice time on a Resume. A pause or halt clears nextAt; the next
 * slice still waits one interval from when the current slice's order went
 * out, so a quick Pause and Resume cannot send two slices back to back. With
 * nothing left to send, or past that time, the run goes on at once: a run
 * that only has to end must not hold the run lock for an interval. */
export function resumeNextAt(store: Store, job: TwapJob, now: number): number | null {
  const { twap } = job;
  if (twap.sliceIndex >= twap.slices) return null;
  if (fxFloorToStep(restOf(store, job), sliceBoundsOf(twap.deal.rules).lot) <= FX_ZERO) return null;
  const sent = childOf(store, job, twap.sliceIndex)?.createdAt;
  const due = sent === undefined ? null : sent + twap.intervalSec * 1000;
  return due !== null && due > now ? due : null;
}

function replanOf(deps: TwapEngineDeps, job: TwapJob): void {
  const { twap } = job;
  const rest = restOf(deps.store, job);
  if (rest <= FX_ZERO) return;
  if (twap.singleClose) {
    // A manual resume checks the entire remaining quantity again, with no schedule.
    twap.slices = twap.sliceIndex + 1;
    twap.sliceQty = fxStr(rest);
    return;
  }
  const left = Math.max(1, twap.slices - twap.sliceIndex);
  const mark = markOf(deps.store, job);
  const plan = mark === null ? null : restPlan(fxStr(rest), left, twap.intervalSec, twap.deal.rules, mark);
  twap.slices = twap.sliceIndex + (plan?.slices ?? left);
  if (plan) twap.sliceQty = plan.sliceQty;
  else if (left === 1) twap.sliceQty = fxStr(rest);
}

function childRequest(job: TwapJob, slice: number, qty: Fx): DealRequest {
  const { deal, makerLeg, repegBehindBp, takerAfterSec, intervalSec } = job.twap;
  return {
    a: deal.a,
    b: deal.b,
    execution: deal.execution,
    maxClip: deal.maxClip,
    clipBandPct: deal.clipBandPct,
    leverage: deal.leverage,
    id: childIdFor(job.id, slice, 1),
    qty: fxStr(qty),
    pricePolicy: 'touch',
    timeoutSec: takerAfterSec,
    deadlineCapSec: job.twap.singleClose ? undefined : takerAfterCapSec(intervalSec),
    repegBehindBp,
    makerLeg,
  };
}

async function startSlice(deps: TwapEngineDeps, job: TwapJob, now: number): Promise<void> {
  const { twap } = job;
  const slice = twap.sliceIndex + 1;
  if (twap.replan) {
    replanOf(deps, job);
    twap.carryQty = '0';
    twap.replan = false;
  }
  const { lot, maxQty } = sliceBoundsOf(twap.deal.rules);
  const rest = fxFloorToStep(restOf(deps.store, job), lot);
  if (!twap.singleClose && slice >= twap.slices && slice < TWAP_LIMITS.maxSlices && maxQty !== null && rest > maxQty) twap.slices = slice + 1;
  const qty = twap.singleClose ? rest : carryQtyOf(rest, lot, { sliceQty: fx(twap.sliceQty), carryQty: fx(twap.carryQty), last: slice >= twap.slices, maxQty });
  if (qty <= FX_ZERO) return finishTwap(deps, job);
  const breach = breachOf(qty, twap.deal.rules, markOf(deps.store, job), slice);
  const at = { slice, qty, rest, coin: twap.deal.coin };
  if (breach !== null) return haltSize(deps, job, breach, at);
  if (twap.maxCloseSpread !== undefined) {
    const spread = await closeSpreadOf(deps, twap.deal, Number(fxStr(qty)));
    // A user can stop or pause while the two public reads are in flight.
    if (deps.jobs.read(job.id) !== job || job.status !== 'running') return;
    if (job.pauseRequested) return pauseTwap(deps, job);
    if (spread === null || spread > twap.maxCloseSpread) {
      // Poll in the same run, without consuming a slice or writing every tick.
      twap.spreadWait = { qty: fxStr(qty), spread };
      twap.nextAt = null;
      return;
    }
    delete twap.spreadWait;
    now = deps.now();
  }
  const before = { behindQty: twap.behindQty, carryQty: twap.carryQty, sliceIndex: twap.sliceIndex, nextAt: twap.nextAt };
  try {
    // A missed send is taken back below, on the TWAP's own count of misses.
    const intent = {
      mark: () => {
        twap.behindQty = twap.carryQty;
        twap.carryQty = '0';
        twap.sliceIndex = slice;
        twap.nextAt = slice >= twap.slices ? null : now + twap.intervalSec * 1000;
      },
      rollback: () => undefined,
      write: () => deps.jobs.write(job),
    };
    await sendWithIntent(deps, childRequest(job, slice, qty), intent, closesOf(twap.deal));
  } catch (err) {
    const target = deps.jobs.read(job.id) ?? job;
    void stopLiveChild(deps, target);
    if (target.status !== 'running') return;
    const misses = (sliceMisses.get(job.id) ?? 0) + 1;
    const unsent = !childOf(deps.store, target, slice);
    if (unsent && (isRefusedOpen(err) || isRetryable(err)) && misses < SLICE_MISS_HALT) {
      sliceMisses.set(job.id, misses);
      Object.assign(target.twap, before, { nextAt: now + SLICE_MISS_WAIT_MS });
      deps.jobs.write(target);
      return;
    }
    if (unsent) Object.assign(target.twap, before);
    if (isMarginRefusal(err)) {
      return haltTwap(deps, target, 'refused', `${prettyVenue(exchangeOf(makerOf(job).symbol))} refused slice ${slice}: not enough margin`);
    }
    const under = minRefusalOf(err, slice, twap.deal.coin);
    if (under !== null) return haltSize(deps, target, under, at);
    const reason = haltReasonFor(err);
    deps.store.alert('error', childIdFor(job.id, slice, 1), reason, deps.now());
    return haltTwap(deps, target, 'error', reason);
  }
  sliceMisses.delete(job.id);
  const after = deps.jobs.read(job.id);
  if (after?.status !== 'running' || after.pauseRequested) await stopLiveChild(deps, job);
  deps.engineWake();
}

function haltOnHalted(deps: TwapEngineDeps, job: TwapJob, child: PairRow): void {
  const halt = childHaltOf(child, job.twap.sliceIndex);
  if (halt.kind === 'error') deps.store.alert('error', child.id, halt.reason, deps.now());
  haltTwap(deps, job, halt.kind, halt.reason);
}

function settleEnded(deps: TwapEngineDeps, job: TwapJob, child: PairRow): 'next' | 'stop' {
  const { twap } = job;
  if (twap.replan || twap.spreadWait) return 'next';
  const orders = deps.store.listOrders(child.id);
  if (isRefusedForMargin(orders)) {
    haltTwap(deps, job, 'refused', `${prettyVenue(exchangeOf(child.a.contract))} refused slice ${twap.sliceIndex}: not enough margin`);
    return 'stop';
  }
  const filled = fx(project(child, orders).aFilled);
  if (twap.sliceIndex >= twap.slices) {
    const left = restOf(deps.store, job);
    if (fxFloorToStep(left, sliceBoundsOf(twap.deal.rules).lot) <= FX_ZERO) {
      finishTwap(deps, job);
      return 'stop';
    }
    twap.carryQty = fxStr(left);
    twap.behindQty = fxStr(left);
    if (job.pauseRequested) return 'next';
    const word = child.a.reduceOnly ? 'closed' : 'opened';
    haltTwap(deps, job, 'capped-rest', `${fxStr(left)} ${twap.deal.coin} not ${word}`);
    return 'stop';
  }
  const carry = fxStr(fxMax(FX_ZERO, fx(twap.sliceQty) + fx(twap.behindQty) - filled));
  if (twap.carryQty !== carry) {
    twap.carryQty = carry;
    deps.jobs.write(job);
  }
  return 'next';
}

/** The TWAP as a slice plug-in. */
export function twapPluginOf(deps: TwapEngineDeps, job: TwapJob): SlicePlugin {
  const { twap } = job;
  return {
    child: () => childOf(deps.store, job, twap.sliceIndex),
    pauseRequested: () => job.pauseRequested,
    pauseLive: async (child) => {
      if (child.mode === 'OPENING' || child.mode === 'CONVERTING') await stopLiveChild(deps, job);
    },
    // With "never" go taker, the slice rests until the next one is due; then
    // it stops and its rest carries into the next slice.
    whileLive: async (_child, now) => {
      if (twap.nextAt === null || now < twap.nextAt) return;
      const resting = twap.takerAfterSec === null && twap.sliceIndex < twap.slices;
      twap.nextAt = null;
      deps.jobs.write(job);
      if (resting) await stopLiveChild(deps, job);
    },
    // A walled hedge always halts the TWAP, even on a slice a Resume let go on.
    onWalled: async (child) => haltOnHalted(deps, job, child),
    onHalted: async (child) => {
      if (!twap.replan) return haltOnHalted(deps, job, child);
      commands.resumeAfterHalt(deps.store, child.id);
      deps.engineWake();
    },
    afterSlice: async (child) => (settleEnded(deps, job, child) === 'stop' ? 'stop' : 'go'),
    pause: () => pauseTwap(deps, job),
    next: async (now) => {
      if (twap.nextAt !== null && now < twap.nextAt) return;
      await startSlice(deps, job, now);
    },
  };
}
