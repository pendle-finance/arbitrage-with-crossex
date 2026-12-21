import * as fs from 'node:fs';
import * as path from 'node:path';
import type { TwapPlan } from '../../core/twap';
import { writePrivateJson } from '../recordFile';
import { restrictToOwner } from '../secretFile';
import {
  type HaltKind,
  isHaltKind,
  type Job,
  type JobFile,
  type JobFollow,
  type JobStatus,
  type JobTwap,
  type SizeRefusal,
  type TwapDealTemplate,
} from '../rebalanceJob';

/** A TWAP run. It keeps only the fields the TWAP runner reads; it lives in
 * `twaps.json`, apart from the rebalance job. */
export interface TwapJob {
  id: string;
  /** Gate user id the TWAP was started on; null on a file from before it. */
  userId: string | null;
  kind: 'twap';
  status: JobStatus;
  haltKind: HaltKind | null;
  haltReason: string | null;
  sizeRefusal: SizeRefusal | null;
  paused: boolean;
  pauseRequested: boolean;
  notHedgedQty: number;
  follow: JobFollow | null;
  unwindTarget: JobFollow | null;
  sleptFrom: number | null;
  sleptTo: number | null;
  createdAt: number;
  updatedAt: number;
  twap: JobTwap;
  /** What a TWAP that ended done left unfilled, or null when it filled all. */
  endNote: string | null;
}

/** How many ended TWAPs the file keeps for the history list. */
export const TWAP_HISTORY = 20;

export const TWAP_ID_PREFIX = 'tw';

const twapIdAt = (at: number): string => `${TWAP_ID_PREFIX}${at.toString(36)}`;

export function newTwapJob(
  input: {
    userId: string | null;
    deal: TwapDealTemplate;
    plan: TwapPlan;
    singleClose?: boolean;
    maxCloseSpread?: number;
    makerLeg: 'a' | 'b';
    repegBehindBp: JobTwap['repegBehindBp'];
    takerAfterSec: number | null;
    clientId: string;
  },
  now: number,
  id: string = twapIdAt(now),
): TwapJob {
  const { plan } = input;
  return {
    id,
    userId: input.userId,
    kind: 'twap',
    status: 'running',
    haltKind: null,
    haltReason: null,
    sizeRefusal: null,
    paused: false,
    pauseRequested: false,
    notHedgedQty: 0,
    follow: null,
    unwindTarget: null,
    sleptFrom: null,
    sleptTo: null,
    createdAt: now,
    updatedAt: now,
    endNote: null,
    twap: {
      deal: input.deal,
      durationSec: plan.durationSec,
      intervalSec: plan.intervalSec,
      slices: plan.slices,
      sliceQty: plan.sliceQty,
      sliceIndex: 0,
      nextAt: now,
      singleClose: input.singleClose,
      maxCloseSpread: input.maxCloseSpread,
      carryQty: '0',
      behindQty: '0',
      replan: false,
      makerLeg: input.makerLeg,
      repegBehindBp: input.repegBehindBp,
      takerAfterSec: input.takerAfterSec,
      clientId: input.clientId,
      startedAt: now,
    },
  };
}

const STATUSES: readonly string[] = ['running', 'halted', 'done', 'abandoned'];
const isLiveStatus = (status: JobStatus): boolean => status === 'running' || status === 'halted';
const finiteOr = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
const timeOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const objectOrNull = <T>(value: unknown): T | null => (typeof value === 'object' && value !== null ? (value as T) : null);

const isDealLeg = (leg: unknown): boolean => {
  const { symbol, side } = (leg ?? {}) as { symbol?: unknown; side?: unknown };
  return typeof leg === 'object' && leg !== null && typeof symbol === 'string' && symbol !== '' && (side === 'BUY' || side === 'SELL');
};

/** A deal leg a TWAP start may carry: a symbol, a side, and reduce-only as a
 * boolean when it is given. */
export const isDealLegInput = (leg: unknown): boolean => {
  const { reduceOnly } = (leg ?? {}) as { reduceOnly?: unknown };
  return isDealLeg(leg) && (reduceOnly === undefined || typeof reduceOnly === 'boolean');
};

function isTwapState(twap: unknown): twap is JobTwap {
  const state = twap as Partial<JobTwap> | null | undefined;
  return (
    typeof state === 'object' &&
    state !== null &&
    (state.singleClose === undefined || (state.singleClose === true && Number.isFinite(state.maxCloseSpread))) &&
    (state.maxCloseSpread === undefined || Number.isFinite(state.maxCloseSpread)) &&
    Number.isInteger(state.slices) &&
    Number.isInteger(state.sliceIndex) &&
    typeof state.deal?.totalQty === 'string' &&
    Array.isArray(state.deal.rules) &&
    isDealLeg(state.deal.a) &&
    (state.deal.b === null || state.deal.b === undefined || isDealLeg(state.deal.b))
  );
}

/** A TWAP from disk, or null when it cannot run or show. */
export function parseTwapJob(value: unknown): TwapJob | null {
  const raw = objectOrNull<Partial<Record<keyof TwapJob, unknown>>>(value);
  if (!raw || typeof raw.id !== 'string' || raw.id === '' || !STATUSES.includes(String(raw.status)) || !isTwapState(raw.twap)) return null;
  const createdAt = finiteOr(raw.createdAt, raw.twap.startedAt);
  return {
    id: raw.id,
    userId: typeof raw.userId === 'string' ? raw.userId : null,
    kind: 'twap',
    status: raw.status as JobStatus,
    haltKind: isHaltKind(raw.haltKind) ? raw.haltKind : null,
    haltReason: typeof raw.haltReason === 'string' ? raw.haltReason : null,
    sizeRefusal: objectOrNull<SizeRefusal>(raw.sizeRefusal),
    paused: raw.paused === true,
    pauseRequested: raw.pauseRequested === true,
    notHedgedQty: finiteOr(raw.notHedgedQty, 0),
    follow: objectOrNull<JobFollow>(raw.follow),
    unwindTarget: objectOrNull<JobFollow>(raw.unwindTarget),
    sleptFrom: timeOrNull(raw.sleptFrom),
    sleptTo: timeOrNull(raw.sleptTo),
    createdAt,
    updatedAt: finiteOr(raw.updatedAt, createdAt),
    twap: raw.twap,
    endNote: typeof raw.endNote === 'string' ? raw.endNote : null,
  };
}

/** The TWAP part of an old rebalance job, under the same id. */
export function twapJobOf(job: Job): TwapJob | null {
  if (job.kind !== 'twap') return null;
  return parseTwapJob({
    id: job.id,
    userId: job.userId,
    status: job.status,
    haltKind: job.haltKind ?? null,
    haltReason: job.haltReason,
    sizeRefusal: job.sizeRefusal ?? null,
    paused: job.paused,
    pauseRequested: job.pauseRequested,
    notHedgedQty: job.notHedgedQty,
    follow: job.follow,
    unwindTarget: job.unwindTarget ?? null,
    sleptFrom: job.sleptFrom ?? null,
    sleptTo: job.sleptTo ?? null,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    twap: job.twap,
  });
}

/**
 * Every TWAP, in `<dataDir>/twaps.json`. The file is read once; after that
 * `read(id)` returns the same object for an id each time, so a route and the
 * runner that read the same TWAP change one object, as the rebalance job file
 * does. Each write puts the whole file through a temp file and a rename.
 */
export class TwapStore {
  private readonly file: string;
  private jobs: Map<string, TwapJob> | null = null;
  /** Slice and fix orders on their way to the engine, by TWAP id. A send is
   * counted before its first await, so a money step sees it at once. */
  private readonly sends = new Map<string, number>();

  constructor(
    dataDir: string,
    private readonly now: () => number = Date.now,
  ) {
    this.file = path.join(dataDir, 'twaps.json');
  }

  private load(): Map<string, TwapJob> {
    if (this.jobs) return this.jobs;
    this.jobs = new Map();
    if (!fs.existsSync(this.file)) return this.jobs;
    let raw: unknown = null;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {}
    const rows = (raw as { jobs?: unknown } | null)?.jobs;
    if (!Array.isArray(rows)) {
      // Kept aside before any write, so the next write cannot overwrite the
      // TWAPs it may still hold.
      const aside = `${this.file}.bad-${this.now()}`;
      fs.renameSync(this.file, aside);
      restrictToOwner(aside);
      console.error(`twaps.json at ${this.file} is unreadable; moved it to ${aside} and treating as no TWAP`);
      return this.jobs;
    }
    for (const row of rows) {
      const job = parseTwapJob(row);
      if (job && !this.jobs.has(job.id)) this.jobs.set(job.id, job);
      else console.error(`twaps.json at ${this.file} has an unreadable TWAP; it was left out`);
    }
    return this.jobs;
  }

  read(id: string): TwapJob | null {
    return this.load().get(id) ?? null;
  }

  /** Every TWAP kept, newest first. */
  list(): TwapJob[] {
    return [...this.load().values()].sort((x, y) => y.createdAt - x.createdAt || (x.id < y.id ? 1 : -1));
  }

  /** The running and halted TWAPs, newest first. */
  live(): TwapJob[] {
    return this.list().filter((job) => isLiveStatus(job.status));
  }

  write(job: TwapJob): void {
    job.updatedAt = this.now();
    const jobs = this.load();
    jobs.set(job.id, job);
    const ended = [...jobs.values()].filter((row) => !isLiveStatus(row.status)).sort((x, y) => y.updatedAt - x.updatedAt);
    for (const old of ended.slice(TWAP_HISTORY)) jobs.delete(old.id);
    writePrivateJson(this.file, { v: 1, jobs: [...jobs.values()] }, 2);
  }

  /** A new TWAP id: the clock in base 36 after `tw`, moved on a millisecond
   * if a TWAP already has it. */
  freshId(at: number): string {
    let id = twapIdAt(at);
    for (let next = at + 1; this.load().has(id); next += 1) id = twapIdAt(next);
    return id;
  }

  sendStarted(id: string): void {
    this.sends.set(id, (this.sends.get(id) ?? 0) + 1);
  }

  sendEnded(id: string): void {
    const left = (this.sends.get(id) ?? 0) - 1;
    if (left > 0) this.sends.set(id, left);
    else this.sends.delete(id);
  }

  /** True while a slice or fix order of this TWAP is on its way to the engine. */
  sending(id: string): boolean {
    return this.sends.has(id);
  }
}

/**
 * Moves a TWAP saved as the rebalance job (builds before twaps.json) into the
 * TWAP store, under the same id and with every field it had, so its children
 * still match it. The TWAP is written first, then rebalance.json is removed:
 * a crash between the two finds the TWAP already moved and only removes the
 * file. Returns the moved TWAP, or null when there was none.
 */
export function migrateTwapOut(jobFile: JobFile, twaps: TwapStore): TwapJob | null {
  const job = jobFile.read();
  if (job?.kind !== 'twap') return null;
  const moved = twaps.read(job.id) ?? twapJobOf(job);
  if (!moved) return null;
  if (!twaps.read(job.id)) twaps.write(moved);
  jobFile.clear();
  return moved;
}
