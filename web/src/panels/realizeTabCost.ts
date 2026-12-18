import type { RealizeEstimate, RealizeExec, RealizeLeg, RealizePlan, SliceOption, TwapInput } from '../api/types';

export interface Slice {
  count: number;
  qty: number;
  usd: number;
  impactUsd: number;
  reopenImpactUsd: number;
  seconds: { maker: number; market: number };
}

export interface Cost {
  feeUsd: number;
  convertUsd: number;
  impactUsd: number;
  driftUsd: number;
  totalUsd: number;
}

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);

function estimateOf(plan: RealizePlan, exec: RealizeExec): RealizeEstimate {
  const shipped = plan.estimates?.[exec];
  if (shipped) return shipped;
  const feeUsd = sum(plan.legs.map((leg) => leg.closeFeeUsd + leg.reopenFeeUsd + (leg.convert?.feeUsd ?? 0)));
  const impactUsd = sum(plan.legs.map((leg) => leadWalkUsd(leg, exec)));
  return { feeUsd, impactUsd, totalUsd: feeUsd + impactUsd };
}

function leadWalkUsd(leg: RealizeLeg, exec: RealizeExec): number {
  return (exec === 'market' ? leg.closeImpactUsd : 0) + leg.reopenImpactUsd;
}

const legDriftUsd = (leg: RealizeLeg, exec: RealizeExec): number => (exec === 'maker' ? (leg.driftUsd ?? 0) : 0);

export const sliceOf = (option: SliceOption | null): Slice | null =>
  option
    ? { count: option.count, qty: option.notHedgedMaxQty, usd: option.notHedgedMaxUsd, impactUsd: option.impactUsd, reopenImpactUsd: option.reopenImpactUsd, seconds: option.seconds }
    : null;

export function costOf(plan: RealizePlan, exec: RealizeExec, slice: Slice | null): Cost {
  const estimate = estimateOf(plan, exec);
  const convertUsd = sum(plan.legs.map((leg) => leg.convert?.feeUsd ?? 0));
  const lead = plan.legs[0];
  const impactUsd =
    slice && lead
      ? Math.max(0, estimate.impactUsd - leadWalkUsd(lead, exec) + slicesWalkUsd(lead, exec, slice, (exec === 'market' ? slice.impactUsd : 0) + slice.reopenImpactUsd))
      : estimate.impactUsd;
  const driftUsd = sum(plan.legs.map((leg) => legDriftUsd(leg, exec)));
  return { feeUsd: estimate.feeUsd - convertUsd, convertUsd, impactUsd, driftUsd, totalUsd: estimate.feeUsd + impactUsd + driftUsd };
}

function slicesWalkUsd(lead: RealizeLeg, exec: RealizeExec, slice: Slice, evenUsd: number): number {
  const margin = lead.margin;
  if (margin?.at !== 'gap' || margin.reopenWalkUsd === undefined || !(slice.count > 0) || !(slice.qty > 0)) return evenUsd;
  const first = Math.min(margin.firstQty, lead.qty);
  const firstUsd = (exec === 'market' ? (margin.closeWalkUsd ?? 0) : 0) + margin.reopenWalkUsd;
  return firstUsd + (evenUsd / slice.count) * (Math.max(0, lead.qty - first) / slice.qty);
}

export const netOf = (plan: RealizePlan, cost: Cost): number => sum(plan.legs.map((leg) => leg.realizedUsd)) - cost.totalUsd;

/** The most a Custom amount can ask for. The server sizes an order without
 * price drift, so a cap that counted it would leave part of the position out. */
export const capOf = (plan: RealizePlan, live: Cost): number => Math.max(0, netOf(plan, live) + live.driftUsd);

export const withImpact = (cost: Cost, impactUsd: number): Cost => ({ ...cost, impactUsd, totalUsd: cost.totalUsd - cost.impactUsd + impactUsd });

const FAR_ABOVE = 0.25;
const FAR_ABOVE_MIN_USD = 10;

/** The averaged cost, unless the book has thinned so much that a start now
 * would cost far more than it: then the live one. */
export function shownCostOf(live: Cost, meanImpactUsd: number): Cost {
  const mean = withImpact(live, meanImpactUsd);
  const above = live.totalUsd - mean.totalUsd;
  return above > FAR_ABOVE_MIN_USD && above > FAR_ABOVE * mean.totalUsd ? live : mean;
}

/** Each leg takes its share of the run's price impact, by what its whole order would walk. */
export function legCostsOf(plan: RealizePlan, exec: RealizeExec, cost: Cost): number[] {
  const walkedUsd = sum(plan.legs.map((leg) => leadWalkUsd(leg, exec)));
  const scale = walkedUsd > 0 ? cost.impactUsd / walkedUsd : 0;
  const own = plan.legs.map((leg) => (exec === 'maker' ? (leg.closeMakerFeeUsd ?? leg.closeFeeUsd) : leg.closeFeeUsd) + leg.reopenFeeUsd + scale * leadWalkUsd(leg, exec) + legDriftUsd(leg, exec));
  const rest = sum(own.slice(1)) + sum(plan.legs.map((leg) => leg.convert?.feeUsd ?? 0));
  return [cost.totalUsd - rest, ...own.slice(1)];
}

export const hasPlan = (plan: RealizePlan | null): plan is RealizePlan => plan !== null && (plan.legs.length > 0 || plan.refused !== null);

export interface TwapQuery {
  durationSec: number;
  slices: number;
}

const countAtSize = (leadQty: number, sliceQty: string | undefined): number | undefined => {
  const size = Number(sliceQty);
  if (!(size > 0) || !(leadQty > 0)) return undefined;
  const ratio = leadQty / size;
  return Math.ceil(ratio - ratio * 1e-12);
};

export function twapQueryOf(input: TwapInput, leadQty: number): TwapQuery | null {
  const { durationSec, intervalSec } = input;
  const spanned = durationSec !== undefined && intervalSec !== undefined ? (intervalSec > 0 ? Math.floor(durationSec / intervalSec) : 0) : undefined;
  const slices = input.slices ?? spanned ?? countAtSize(leadQty, input.sliceQty);
  if (slices === undefined) return null;
  const duration = durationSec ?? (intervalSec !== undefined ? slices * intervalSec : undefined);
  if (duration === undefined) return null;
  return { durationSec: Math.max(1, Math.round(duration)), slices: Math.max(1, slices) };
}
