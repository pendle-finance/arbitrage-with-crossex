import type { SliceRunJob, TwapRunView } from '../api/types';

const CHILD_SUFFIX = /^(s[1-9]\d*-[1-9]\d*|f[1-9]\d*(-[1-9]\d*)?|g\d+)$/;

/** A TWAP, or a sliced Realize or Delever, while it runs or is halted. */
export function liveTwapJob<T extends SliceRunJob>(job: T | null | undefined): T | null {
  if (!job || (job.kind !== 'twap' && job.kind !== 'delever' && job.kind !== 'realize') || !job.twap) return null;
  return job.status === 'running' || job.status === 'halted' ? job : null;
}

/** A stopped TWAP whose last slice still hedges what filled: it ends once
 * that slice has ended. */
export const stoppingTwap = (job: SliceRunJob | null | undefined): boolean =>
  job?.kind === 'twap' && job.status === 'abandoned' && job.child != null;

export function liveRunJob<T extends SliceRunJob>(job: T | null | undefined): T | null {
  if (!job) return null;
  return job.status === 'running' || job.status === 'halted' ? job : null;
}

/** The contracts a TWAP trades, from its run view's legs. */
export const twapSymbolsOf = (job: TwapRunView): string[] => (job.legs ?? []).map((leg) => leg.symbol);

export function isTwapChildId(id: string, jobId: string): boolean {
  return jobId !== '' && id.startsWith(`${jobId}-`) && CHILD_SUFFIX.test(id.slice(jobId.length + 1));
}
