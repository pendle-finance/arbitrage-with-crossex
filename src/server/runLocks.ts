import { prettyVenue } from '../../web/src/lib/fmt';
import { parseSymbol } from '../core/numbers';
import { takerAfterCapSec } from '../core/twap';
import type { PairRow } from '../engine/types';
import type { AppDeps } from './app';
import {
  type HaltKind,
  hedgeBeforeOf,
  isChildOf,
  isGapChildOf,
  type Job,
  type JobStatus,
  LOCK_TEXT,
  MARGIN_OUT_STEPS,
  type MoneyLock,
} from './rebalanceJob';
import type { TwapJob } from './twap/twapJob';

/**
 * Every lock between runs, deals and transfers, read in one place over both
 * stores: the rebalance job and the TWAPs. Each read is synchronous, so a
 * start that checks here and then writes its job with no await between can
 * never race another start in this one process.
 */

export const TWAP_LOCK_TEXT = {
  running: 'A TWAP is running. Plain orders and transfers wait until it ends; another TWAP may run on other markets.',
  paused: 'A TWAP is paused. Orders wait until you resume or stop it.',
  /** A TWAP a restart or a sleep halted, its slice still ending. */
  pausedLive: 'A TWAP is paused and its slice is still ending. Transfers wait until it ends.',
  error: 'A TWAP stopped on an error. Orders and transfers wait until you resume or stop it.',
  errorOrders: 'A TWAP stopped on an error. Orders wait until you resume or stop it.',
} as const;

const TWAP_ERROR_KINDS: readonly (HaltKind | null)[] = ['error', 'hedge-margin'];

const isTwapError = (job: Pick<TwapJob, 'haltKind'>): boolean => TWAP_ERROR_KINDS.includes(job.haltKind);

/** What a live TWAP says to a plain deal it refuses. A TWAP stopped on an
 * error with its slice still live also holds transfers back. */
export function twapLockText(job: Pick<TwapJob, 'status' | 'haltKind'>, childLive: boolean): string | null {
  if (job.status === 'running') return TWAP_LOCK_TEXT.running;
  if (job.status !== 'halted') return null;
  if (!isTwapError(job)) return TWAP_LOCK_TEXT.paused;
  return childLive ? TWAP_LOCK_TEXT.error : TWAP_LOCK_TEXT.errorOrders;
}

/** How many TWAPs may be running or halted at once. */
export const MAX_LIVE_TWAPS = 10;

export interface LiveRun {
  store: 'twap' | 'rebalance';
  id: string;
  kind: 'twap' | 'move' | 'realize' | 'delever';
  status: JobStatus;
  paused: boolean;
  haltKind: HaltKind | null;
  /** The contracts the run trades while it is running or halted. */
  symbols: string[];
  /** A child of the run is not done yet, or one is on its way. */
  childLive: boolean;
}

const isLive = (status: JobStatus): boolean => status === 'running' || status === 'halted';

const activePairs = (deps: AppDeps): PairRow[] => deps.engine?.store.listPairs({ activeOnly: true }) ?? [];

const rebalanceJob = (deps: Pick<AppDeps, 'rebalance'>): Job | null => deps.rebalance?.jobs.read() ?? null;

const twapJobs = (deps: Pick<AppDeps, 'twaps'>): TwapJob[] => deps.twaps?.jobs.list() ?? [];

const unique = (symbols: string[]): string[] => [...new Set(symbols)];

/** The contracts a rebalance job trades: each Realize leg and the hedge perp
 * it reopens against, or each Delever leg. A Move trades none. */
export function rebalanceSymbolsOf(job: Job): string[] {
  if (job.kind === 'delever') return unique((job.delever?.legs ?? []).map((leg) => leg.symbol));
  if (job.kind !== 'realize') return [];
  return unique(
    (job.realize?.legs ?? []).flatMap((leg) => {
      const hedge = hedgeBeforeOf(job, leg);
      return hedge ? [leg.symbol, hedge.symbol] : [leg.symbol];
    }),
  );
}

export const twapSymbolsOf = (job: TwapJob): string[] => unique([job.twap.deal.a.symbol, ...(job.twap.deal.b ? [job.twap.deal.b.symbol] : [])]);

function twapRunOf(deps: AppDeps, job: TwapJob, pairs: PairRow[]): LiveRun {
  return {
    store: 'twap',
    id: job.id,
    kind: 'twap',
    status: job.status,
    paused: job.paused,
    haltKind: job.haltKind,
    symbols: isLive(job.status) ? twapSymbolsOf(job) : [],
    childLive: pairs.some((pair) => isChildOf(job.id, pair.id)) || deps.twaps?.jobs.sending(job.id) === true,
  };
}

function rebalanceRunOf(job: Job, pairs: PairRow[]): LiveRun {
  return {
    store: 'rebalance',
    id: job.id,
    kind: job.kind,
    status: job.status,
    paused: job.paused,
    haltKind: job.haltKind ?? null,
    symbols: isLive(job.status) ? rebalanceSymbolsOf(job) : [],
    childLive: pairs.some((pair) => isChildOf(job.id, pair.id) || isGapChildOf(job.id, pair.id)),
  };
}

/** Every TWAP and the rebalance job, any status; TWAPs first, newest first. */
function allRuns(deps: AppDeps): LiveRun[] {
  const pairs = activePairs(deps);
  const job = rebalanceJob(deps);
  // An old TWAP still in the rebalance file is moved out at boot; it is never
  // a rebalance run.
  const rebalance = job && job.kind !== 'twap' ? [rebalanceRunOf(job, pairs)] : [];
  return [...twapJobs(deps).map((twap) => twapRunOf(deps, twap, pairs)), ...rebalance];
}

/** The running and halted runs. */
export function liveRuns(deps: AppDeps): LiveRun[] {
  return allRuns(deps).filter((run) => isLive(run.status));
}

/** The run a deal is a child of, any status. */
export function ownerOf(deps: AppDeps, dealId: string): LiveRun | null {
  return (
    allRuns(deps).find((run) => isChildOf(run.id, dealId) || (run.store === 'rebalance' && isGapChildOf(run.id, dealId))) ?? null
  );
}

/** The first live run, other than `skipId`, that trades one of `symbols`. */
export function symbolClash(deps: AppDeps, symbols: string[], skipId?: string): { symbol: string; run: LiveRun } | null {
  for (const run of liveRuns(deps)) {
    if (run.id === skipId) continue;
    const symbol = symbols.find((candidate) => run.symbols.includes(candidate));
    if (symbol) return { symbol, run };
  }
  return null;
}

const RUN_NAME: Record<LiveRun['kind'], string> = { twap: 'A TWAP', realize: 'A Realize', delever: 'A Delever', move: 'A rebalance' };

export function clashText(clash: { symbol: string; run: LiveRun }): string {
  const { exchange, pair } = parseSymbol(clash.symbol);
  const end = clash.run.store === 'twap' ? 'stop it' : 'abandon it';
  return `${RUN_NAME[clash.run.kind]} is trading ${pair} on ${prettyVenue(exchange)}. Wait for it to end, or ${end}.`;
}

export const tooManyTwapsText = (max: number): string => `Up to ${max} TWAPs can run at once. Wait for one to end, or stop one.`;

const DEAL_WORKING = 'A deal is still running. Wait for it to finish.';

/** A working deal that no live run owns, or null. The child of a run that
 * ended, still stopping, counts as a plain deal, as it did before. */
function plainWorkingDeal(deps: AppDeps): string | null {
  const runs = liveRuns(deps);
  return activePairs(deps).find((pair) => !runs.some((run) => isChildOf(run.id, pair.id) || (run.store === 'rebalance' && isGapChildOf(run.id, pair.id))))?.id ?? null;
}

const transferMoving = (deps: AppDeps): boolean => deps.transfer?.jobs.read()?.status === 'moving';

/**
 * Why a new run cannot start now, or null. A TWAP waits only for a run on
 * one of its contracts; a rebalance keeps its one slot and also waits for a
 * TWAP on one of its contracts. Both wait for a plain deal and a transfer.
 */
export function startLock(deps: AppDeps, want: { kind: LiveRun['kind']; symbols: string[] }): string | null {
  const clash = symbolClash(deps, want.symbols);
  if (want.kind === 'twap') {
    if (clash) return clashText(clash);
    if (twapJobs(deps).filter((job) => isLive(job.status)).length >= MAX_LIVE_TWAPS) return tooManyTwapsText(MAX_LIVE_TWAPS);
  } else {
    const job = rebalanceJob(deps);
    if (job && job.kind !== 'twap' && isLive(job.status)) return `rebalance ${job.id} is ${job.status === 'halted' ? 'halted' : 'running'}`;
    if (clash) return clashText(clash);
  }
  if (plainWorkingDeal(deps) !== null) return DEAL_WORKING;
  return transferWaitOf(deps, want.kind === 'twap' ? 'twap' : 'rebalance');
}

const transferWaitOf = (deps: AppDeps, store: LiveRun['store']): string | null =>
  transferMoving(deps) ? (store === 'twap' ? LOCK_TEXT.twapWaits : LOCK_TEXT.rebalanceWaits) : null;

/** Why a halted run cannot resume or be fixed now: a deal no run owns, or a
 * transfer on the way. */
export function resumeLock(deps: AppDeps, store: LiveRun['store'] = 'rebalance'): string | null {
  if (plainWorkingDeal(deps) !== null) return DEAL_WORKING;
  return transferWaitOf(deps, store);
}

/** Why a plain deal cannot start or resume now, or null. Any run's own child
 * passes; any live TWAP blocks, and so does a running or paused rebalance. */
export function plainDealLock(deps: AppDeps, dealId: string, what: string): string | null {
  if (ownerOf(deps, dealId)) return null;
  const pairs = activePairs(deps);
  for (const job of twapJobs(deps).filter((twap) => isLive(twap.status))) {
    const text = twapLockText(job, pairs.some((pair) => isChildOf(job.id, pair.id)));
    if (text) return text;
  }
  const job = rebalanceJob(deps);
  if (!job || job.kind === 'twap') return null;
  const blocks = job.status === 'running' || (job.status === 'halted' && job.paused);
  return blocks ? `A rebalance is still running. Wait for it to finish, then ${what}.` : null;
}

/** What blocks a manual transfer, and what freezes the TWAP plan search. */
export function moneyLock(deps: AppDeps): MoneyLock | null {
  const runs = liveRuns(deps);
  const twapRunning = runs.find((run) => run.store === 'twap' && run.status === 'running');
  if (twapRunning) return { kind: 'twapRunning', id: twapRunning.id };
  // A halted TWAP whose slice is still live holds transfers; only an error
  // halt says it stopped on an error, as the deal lock does.
  const twapHalted = runs.find((run) => run.store === 'twap' && run.status === 'halted' && run.childLive);
  if (twapHalted) return { kind: isTwapError(twapHalted) ? 'twapError' : 'twapPaused', id: twapHalted.id };
  const job = runs.find((run) => run.store === 'rebalance');
  if (job) return { kind: job.status === 'halted' ? 'halted' : 'rebalance', id: job.id };
  const deal = activePairs(deps)[0];
  if (deal) return { kind: 'deal', id: deal.id };
  return transferMoving(deps) ? { kind: 'moving' } : null;
}

/** What a manual transfer says when a money lock holds it. */
export function moneyLockText(lock: MoneyLock): string {
  if (lock.kind === 'twapRunning') return TWAP_LOCK_TEXT.running;
  if (lock.kind === 'twapError') return TWAP_LOCK_TEXT.error;
  if (lock.kind === 'twapPaused') return TWAP_LOCK_TEXT.pausedLive;
  return LOCK_TEXT[lock.kind];
}

/** A TWAP that holds a step taking cash out of CrossEx margin: the market it
 * trades, and whether it is halted, so it will not end on its own. */
export interface MarginHold {
  market: string;
  halted: boolean;
}

/** Money gate, route side: the TWAP with a slice or fix order live or on its
 * way, so a step that takes cash out of margin waits; a halted one first,
 * since the step cannot wait it out. Null when none holds it. */
export function twapMarginHold(deps: AppDeps): MarginHold | null {
  const pairs = activePairs(deps);
  const holds = twapJobs(deps)
    .filter((job) => isLive(job.status))
    .flatMap((job): MarginHold[] => {
      const children = pairs.filter((pair) => isChildOf(job.id, pair.id));
      if (children.length === 0 && deps.twaps?.jobs.sending(job.id) !== true) return [];
      const halted = job.status === 'halted' || children.some((pair) => pair.mode === 'HALTED');
      return [{ market: parseSymbol(job.twap.deal.a.symbol).pair, halted }];
    });
  return holds.find((hold) => hold.halted) ?? holds[0] ?? null;
}

/** Money gate, TWAP side: the rebalance job has a step that takes cash out of
 * margin sent and not done, so a slice start waits. `halted` when that job
 * is halted, so the wait lasts until the trader resumes or abandons it. */
export function marginOutSent(deps: Pick<AppDeps, 'rebalance'>): 'running' | 'halted' | null {
  const job = rebalanceJob(deps);
  if (job?.status !== 'running' && job?.status !== 'halted') return null;
  const sent = job.steps.some((step) => MARGIN_OUT_STEPS.includes(step.name) && step.status !== 'done' && (step.venueId !== null || step.sentAt !== undefined));
  return sent ? job.status : null;
}

/** The TWAP a deal is a slice or fix child of, any status. */
function twapOwnerOf(deps: AppDeps, dealId: string): TwapJob | null {
  return twapJobs(deps).find((job) => isChildOf(job.id, dealId)) ?? null;
}

/** A TWAP child may not rest past the TWAP's own cap. */
export function childDeadlineCap(deps: AppDeps, dealId: string): number | null {
  const twap = twapOwnerOf(deps, dealId)?.twap;
  return twap ? takerAfterCapSec(twap.intervalSec) : null;
}

/** The re-peg a TWAP child goes back to, or undefined for a deal no TWAP owns. */
export function childRepegBp(deps: AppDeps, dealId: string): number | null | undefined {
  const twap = twapOwnerOf(deps, dealId)?.twap;
  return twap ? twap.repegBehindBp : undefined;
}

/** True while any run is running: an update or a key change waits. */
export function anyRunRunning(deps: AppDeps): boolean {
  return liveRuns(deps).some((run) => run.status === 'running');
}

/** The Gate user ids of the halted runs. A resume runs on the account it
 * started on, so a key for another account waits until these end. */
export function haltedRunUsers(deps: AppDeps): (string | null)[] {
  const job = rebalanceJob(deps);
  const twaps = twapJobs(deps).filter((twap) => twap.status === 'halted');
  return [...(job?.status === 'halted' && job.kind !== 'twap' ? [job.userId] : []), ...twaps.map((twap) => twap.userId)];
}

/** The runs that keep the machine awake: their statuses. */
export function runStatuses(deps: Pick<AppDeps, 'rebalance' | 'twaps'>): { status: string }[] {
  const job = rebalanceJob(deps);
  return [...(job ? [job] : []), ...twapJobs(deps)];
}
