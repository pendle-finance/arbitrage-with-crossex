import { floorDecimalString, parseSymbol } from '../../core/numbers';
import type { Clients } from '../../core/clients';
import { fetchDeepBook, touchOf, type NormalizedBook } from '../../core/estimate/books';
import type { BorosCloseCost, BorosCloseCostInput } from '../../core/rebalance/delever';
import { bucketsFrom, CONVERT_RATE, imUsedOf, MIN_TRANSFER, type PlannedStep, poolWallet, type Pool, type WalletAfter } from '../../core/rebalance/plan';
import { borrowImRateOf, imRatioOf, MIN_CONVERT_RATIO } from '../../core/rebalance/realize';
import type { PairRow } from '../../engine/types';
import type { BorosCloseDeps } from '../borosClose';
import { TTL, type TtlCache } from '../cache';
import { type FundsAt, HALT_TEXT, type HaltKind, type ImUsedRow, type Job, type JobFile, REOPEN_HALT, type RealizeJobLeg, SLICE_STEP, type Step } from '../rebalanceJob';
import { HEDGE_HELD, type SliceEngine } from '../slices/child';
import { markOpenGap, sliceStepBehind } from '../slices/gap';
import { setBorosGap } from './legs';

/** What a rebalance run reads, sends and saves with, and the state its steps
 * share while it runs. */

/** The engine the rebalance runner slices with, and its job file. */
export interface TwapRunDeps extends SliceEngine {
  jobs: JobFile;
}

export interface RunnerDeps {
  clients: () => Clients;
  jobs: JobFile;
  cache: TtlCache;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  onHalt: (job: Job) => void;
  onDone?: () => void;
  pollOnly?: boolean;
  book?: (symbol: string) => Promise<NormalizedBook | null>;
  boros?: BorosRunnerDeps;
  twap?: TwapRunDeps;
  /** The TWAP with a slice or fix order live or on its way, or null: a step
   * that takes cash out of CrossEx margin waits until none, and halts at
   * once on a halted one. */
  moneyGate?: () => { market: string; halted: boolean } | null;
  /** Plans the transfer a Realize hands on to, on fresh reads. Throws when
   * a read fails; the runner tries again for a while. */
  planNext?: (job: Job) => Promise<PlanNext>;
}

/** The transfer after a Realize: its steps, or why it does not start, or
 * nothing left to move. */
export type PlanNext =
  | { kind: 'steps'; steps: PlannedStep[]; costUsd: number; amount: number; target: WalletAfter[]; routeImpactUsd: number; idleSaleUsd: number }
  | { kind: 'refused'; reason: string }
  | { kind: 'nothing' };

export interface BorosRunnerDeps {
  deps: BorosCloseDeps;
  address: string;
  slippagePct?: (marketId: number) => Promise<number | null>;
  collateralUsd?: (marketId: number) => Promise<number | null>;
  closeCostUsd?: (input: BorosCloseCostInput) => Promise<BorosCloseCost | null>;
}

export const TRANSFER_STEP = String(MIN_TRANSFER);
export const MARGIN_BALANCE_MISSING = 'Gate did not send the margin balance. Press Resume to try again.';

export type CrossEx = Clients['crossEx'];
export type Margins = { marginBalance: number; initialMargin: number };
type WalletRef = { coin: string; venue: string };

export async function readAccount(
  crossEx: CrossEx,
): Promise<{
  margins: Margins;
  available: number;
  cash: (wallet: WalletRef) => number;
  equity: (wallet: WalletRef) => number;
  borrow: (wallet: WalletRef) => number;
  imRate: (wallet: WalletRef) => number;
}> {
  const { body } = await crossEx.getCrossexAccount();
  const margins = { marginBalance: Number(body.marginBalance), initialMargin: Number(body.initialMargin) };
  const available = Number(body.availableMargin);
  if (!Number.isFinite(margins.marginBalance) || !Number.isFinite(margins.initialMargin)) {
    throw new Error(MARGIN_BALANCE_MISSING);
  }
  const buckets = bucketsFrom(body, [], {});
  const bucketOf = (wallet: WalletRef) =>
    buckets.find((bucket) => bucket.coin === wallet.coin && bucket.venue === wallet.venue);
  const cash = (wallet: WalletRef): number => {
    const raw = body.assets?.find((asset) => asset.coin === wallet.coin && asset.exchangeType === wallet.venue)?.balance;
    const floored = Number(floorDecimalString(raw ?? '', TRANSFER_STEP));
    return Number.isFinite(floored) ? floored : 0;
  };
  return {
    margins,
    available: Number.isFinite(available) ? available : 0,
    cash,
    equity: (wallet) => bucketOf(wallet)?.equity ?? 0,
    imRate: (wallet) => borrowImRateOf(bucketOf(wallet)?.imHeldUsd ?? 0, bucketOf(wallet)?.borrow ?? 0),
    borrow: (wallet) => {
      const raw = body.assets?.find((asset) => asset.coin === wallet.coin && asset.exchangeType === wallet.venue)?.liability;
      const liability = Math.abs(Number(raw ?? 0));
      return Number.isFinite(liability) ? liability : 0;
    },
  };
}

export type AccountRead = Awaited<ReturnType<typeof readAccount>>;

export const isRatioLow = (account: AccountRead): boolean => imRatioOf(account.margins.marginBalance, account.margins.initialMargin) < MIN_CONVERT_RATIO;

export function convertCapOf(account: AccountRead, from: Pool, to: Pool): number {
  const owed = account.borrow(poolWallet(to));
  const sender = poolWallet(from);
  return Math.min(Math.max(0, account.cash(sender)), account.equity(sender), owed / (1 - CONVERT_RATE));
}

export async function bookOf(deps: Pick<RunnerDeps, 'book'>, symbol: string): Promise<NormalizedBook | null> {
  if (deps.book) return deps.book(symbol);
  const { exchange, base, quote } = parseSymbol(symbol);
  return fetchDeepBook(exchange, base, quote);
}

export async function midOf(deps: Pick<RunnerDeps, 'book'>, symbol: string): Promise<number | null> {
  const touch = touchOf(await bookOf(deps, symbol).catch(() => null));
  return touch && touch.mid > 0 ? touch.mid : null;
}

export async function readImUsed(deps: Pick<RunnerDeps, 'clients' | 'cache'>): Promise<ImUsedRow[] | null> {
  const read = async () => (await deps.clients().crossEx.getCrossexAccount()).body;
  const { value } = await deps.cache.get('account', TTL.live, read, { fresh: true }).catch(() => ({ value: null }));
  return value ? imUsedOf(value) : null;
}

export async function endJob(deps: RunnerDeps, job: Job): Promise<void> {
  job.status = 'done';
  job.haltReason = null;
  job.haltKind = null;
  if (job.kind === 'delever') job.imUsedEnd = (await readImUsed(deps)) ?? job.imUsedEnd;
}

export function haltedChildOf(deps: RunnerDeps, job: Job): PairRow | null {
  if (!deps.twap) return null;
  const step = sliceStepBehind(job);
  const id = step?.lead?.text ?? null;
  const pair = id !== null ? deps.twap.store.getPair(id) : null;
  return pair?.mode === 'HALTED' ? pair : null;
}

export function holdHaltedHedge(deps: RunnerDeps, job: Job): void {
  const child = haltedChildOf(deps, job);
  if (child && child.hedgeNotBefore !== HEDGE_HELD) deps.twap?.store.updatePair(child.id, { hedgeNotBefore: HEDGE_HELD });
}

/** One pass of a rebalance run: the job, what it runs with, and the state
 * its steps share between calls (the Convert pace, the last slice tried, a
 * resume after a halt). */
export interface RunCtx {
  job: Job;
  deps: RunnerDeps;
  crossEx: () => CrossEx;
  lastQuoteAt: number;
  quoting: boolean;
  quoteNotedAt: number;
  triedQty: number | null;
  resumeHalted: boolean;
  reopenOf: (index: number) => Step | null;
  legOf: (step: Step) => RealizeJobLeg | undefined;
  openOf: (leg: RealizeJobLeg, reopen: Step) => number;
  isSent: (step: Step) => boolean;
  reopenAhead: (reason: string) => Step | null;
  hedgeOpen: () => boolean;
  halt: (reason: string, kind?: HaltKind) => void;
  haltDead: (step: Step, reason: string) => void;
  finish: (step: Step, qty: number, fundsAt: FundsAt) => void;
  pauseNow: () => void;
}

export function runCtxOf(deps: RunnerDeps, job: Job): RunCtx {
  const crossEx = () => deps.clients().crossEx;

  const reopenOf = (index: number): Step | null => {
    if (!job.steps[index]?.name.startsWith('Convert')) return null;
    const next = job.steps.slice(index + 1).find((later) => !later.name.startsWith('Convert'));
    return next?.name === SLICE_STEP && job.steps[index].retry ? next : null;
  };

  const legOf = (step: Step): RealizeJobLeg | undefined =>
    job.realize?.legs.find((leg) => leg.symbol === step.perp?.symbol);

  const openOf = (leg: RealizeJobLeg, reopen: Step): number => leg.filledQty - (reopen.qty ?? 0);

  const isSent = (step: Step): boolean => step.quoteId !== null || step.venueId !== null;

  const skipToReopen = (reopen: Step): void => {
    const current = job.steps[job.stepIndex];
    if (isSent(current)) {
      current.status = 'pending';
      current.startedAt = null;
      job.steps.splice(job.stepIndex, 1);
      job.steps.splice(job.steps.indexOf(reopen) + 1, 0, current);
    }
    const at = job.steps.indexOf(reopen);
    for (const step of job.steps.slice(job.stepIndex, at)) {
      step.status = 'done';
      step.qty ??= 0;
      step.doneAt = deps.now();
      delete step.sentAt;
    }
    job.stepIndex = at;
    deps.jobs.write(job);
  };

  const reopenAhead = (reason: string): Step | null => {
    const reopen = reopenOf(job.stepIndex);
    if (!reopen || !legOf(reopen)) return null;
    if (reopen.cut?.gap === 'convert' && !reopen.cut.failed) {
      reopen.cut.failed = reason;
      return reopen;
    }
    if (reason !== HALT_TEXT.quotesUsed && reason !== HALT_TEXT.poorQuote) return reopen;
    return reopen.retry ? null : reopen;
  };

  const hedgeOpen = (): boolean => {
    const reopen = reopenOf(job.stepIndex);
    const leg = reopen ? legOf(reopen) : undefined;
    return (reopen !== null && leg !== undefined && openOf(leg, reopen) > 0);
  };

  const halt = (reason: string, kind?: HaltKind): void => {
    const ahead = reopenAhead(reason);
    if (ahead) {
      skipToReopen(ahead);
      return;
    }
    setBorosGap(job);
    const current = job.steps[job.stepIndex];
    const reopen = reopenOf(job.stepIndex) ?? (current?.name === SLICE_STEP ? current : null);
    const leg = reopen ? legOf(reopen) : undefined;
    const open = reopen && leg ? openOf(leg, reopen) : 0;
    job.status = 'halted';
    job.haltKind = kind ?? (hedgeOpen() ? 'not-hedged' : 'other');
    const legOpen = leg && open > 0 ? leg : null;
    job.haltReason =
      legOpen && reason === HALT_TEXT.quotesUsed
        ? REOPEN_HALT.quotesUsedLegOpen(legOpen, open)
        : legOpen && reason === HALT_TEXT.poorQuote
          ? REOPEN_HALT.poorQuoteLegOpen(legOpen, open)
          : legOpen && job.haltKind === 'margin'
            ? REOPEN_HALT.marginLegOpen(reason === REOPEN_HALT.marginLow || reason === REOPEN_HALT.gapNoFit(legOpen) ? REOPEN_HALT.marginShort : reason, legOpen, open)
            : reason;
    if (deps.twap) markOpenGap(deps.twap.store, job);
    holdHaltedHedge(deps, job);
    deps.jobs.write(job);
    deps.onHalt(job);
    deps.onDone?.();
  };

  const haltDead = (step: Step, reason: string): void => {
    step.venueId = null;
    step.text = null;
    step.quoteId = null;
    delete step.sentAt;
    delete step.cashBefore;
    step.attempt += 1;
    halt(reason);
  };

  const finish = (step: Step, qty: number, fundsAt: FundsAt): void => {
    step.qty = qty;
    step.status = 'done';
    step.doneAt = deps.now();
    job.fundsAt = fundsAt;
    if (fundsAt !== 'GATE' && fundsAt !== 'SPOT') deps.cache.bust('account');
    // The last Realize step hands on to the transfer the trader picked: the
    // job stays running while the runner plans it.
    if (job.stepIndex === job.steps.length - 1 && job.then?.state === 'pending' && deps.planNext) job.then = { ...job.then, state: 'planning', since: deps.now() };
    else if (job.stepIndex === job.steps.length - 1) job.status = 'done';
    else job.stepIndex += 1;
    deps.jobs.write(job);
    if (job.status === 'done') deps.onDone?.();
  };

  const pauseNow = (): void => {
    job.status = 'halted';
    job.paused = true;
    job.pauseRequested = false;
    job.haltReason = null;
    job.haltKind = null;
    setBorosGap(job);
    deps.jobs.write(job);
    deps.onDone?.();
  };

  return {
    job,
    deps,
    crossEx,
    lastQuoteAt: Number.NEGATIVE_INFINITY,
    quoting: false,
    quoteNotedAt: 0,
    triedQty: null,
    resumeHalted: job.status === 'running' && Boolean(job.haltKind),
    reopenOf,
    legOf,
    openOf,
    isSent,
    reopenAhead,
    hedgeOpen,
    halt,
    haltDead,
    finish,
    pauseNow,
  };
}
