import { type Job, type RealizeJobLeg, SLICE_STEP, type Step } from '../rebalanceJob';

/** Reads of a Realize or Delever job's legs that the slices, the fixes and
 * the Boros catch-up share. */

export const legFor = (job: Job, step: Step | undefined): RealizeJobLeg | undefined =>
  job.realize?.legs.find((leg) => leg.symbol === step?.perp?.symbol);

export const wholeLegOf = (job: Job, symbol: string): NonNullable<Job['delever']>['legs'][number] | null =>
  job.delever?.legs.find((row) => row.symbol === symbol && row.closeAll === true) ?? null;

export function followPlannedOf(job: Job, step: Step, leg: RealizeJobLeg): number {
  const whole = job.kind === 'delever' && step.follow ? wholeLegOf(job, step.follow.symbol) : null;
  return whole ? whole.before : leg.qty;
}

/** The Boros size to close for the perps closed so far: the smaller leg's
 * fill ratio of the planned Boros close. */
export function borosShareOf(input: { closeSize: number; legFilled: [number, number]; legPlanned: [number, number] }): number {
  const { closeSize, legFilled, legPlanned } = input;
  if (!(closeSize > 0)) return 0;
  const legs = [0, 1].filter((leg) => legPlanned[leg] > 0 && Number.isFinite(legFilled[leg]));
  if (legs.length === 0) return 0;
  const smaller = legs.reduce((a, b) =>
    legPlanned[b] < legPlanned[a] || (legPlanned[b] === legPlanned[a] && legFilled[b] < legFilled[a]) ? b : a,
  );
  const ratio = Math.min(1, Math.max(0, legFilled[smaller] / legPlanned[smaller]));
  return closeSize * ratio;
}

export function borosTargets(job: Job): { row: NonNullable<Job['delever']>['boros'][number]; target: number }[] {
  const leg = job.realize?.legs[0];
  const step = job.steps.find((candidate) => candidate.name === SLICE_STEP);
  if (!job.delever || !leg || !step) return [];
  const legFilled: [number, number] = [leg.filledQty, step.qty ?? 0];
  const legPlanned: [number, number] = [leg.qty, followPlannedOf(job, step, leg)];
  return job.delever.boros.map((row) => {
    const closeSize = Math.abs(row.before - row.after);
    return { row, target: Math.min(closeSize, borosShareOf({ closeSize, legFilled, legPlanned })) };
  });
}

/** At or under this, what is left of a Boros close is rounding, not a position. */
export const BOROS_DUST_YU = 1e-9;

export function setBorosGap(job: Job): void {
  if (!job.delever) return;
  const gap = borosTargets(job).reduce((total, { row, target }) => total + Math.max(0, target - row.closed), 0);
  job.borosGapYu = gap > BOROS_DUST_YU ? gap : 0;
}
