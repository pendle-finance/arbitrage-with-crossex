import type { DealReport, DealView, SliceRunJob } from '../api/types';
import type { ResultTone } from '../components/ResultBox';
import { fieldValue } from '../lib/fmt';
import { dealSlippage } from './dealSlippage';

export type Outcome = 'done' | 'part' | 'stopped';

export type RunLeg = { side: 'LONG' | 'SHORT'; asked: number; filled: number };

interface FinishedLeg {
  symbol: string;
  side: RunLeg['side'];
  filled: number;
  avgPrice: number | null;
}

export interface FinishedRun {
  legs: FinishedLeg[];
  feesUsd: number;
  slippageUsd: number | null;
}

export type LegsLeft = Record<RunLeg['side'], number>;

export const OUTCOME_TONE: Record<Outcome, ResultTone> = { done: 'done', part: 'part', stopped: 'stop' };

const FIELD_ROUNDING = 1e-7;

const floatNoise = (qty: number): number => Math.max(1e-9, 4 * Number.EPSILON * Math.abs(qty));

export const sameQty = (a: number, b: number): boolean => Math.abs(a - b) <= floatNoise(Math.max(Math.abs(a), Math.abs(b)));

const isFull = (leg: RunLeg): boolean => leg.filled >= leg.asked - floatNoise(leg.asked);

export function outcomeOf(legs: readonly RunLeg[]): Outcome {
  if (!legs.some((leg) => leg.filled > 0)) return 'stopped';
  return legs.every(isFull) ? 'done' : 'part';
}

export const reportOf = (reportJson: string | null | undefined): DealReport | null => (reportJson ? (JSON.parse(reportJson) as DealReport) : null);

export const positionSide = (leg: { side: 'BUY' | 'SELL'; reduceOnly?: boolean }): RunLeg['side'] =>
  (leg.side === 'BUY') !== (leg.reduceOnly === true) ? 'LONG' : 'SHORT';

export function dealLegs({ pair, projection }: Pick<DealView, 'pair' | 'projection'>): RunLeg[] {
  const asked = Number(pair.targetQty);
  return [
    { side: positionSide(pair.a), asked, filled: Number(projection.aFilled) },
    ...(pair.b ? [{ side: positionSide(pair.b), asked, filled: Number(projection.bFilled) }] : []),
  ];
}

export function twapLegs(job: Pick<SliceRunJob, 'status' | 'legs'>): RunLeg[] {
  const legs = (job.legs ?? []).map((leg) => ({ side: leg.side, asked: Number(leg.plannedQty), filled: Number(leg.filledQty) }));
  if (job.status !== 'done') return legs;
  const sent = Math.max(0, ...legs.map((leg) => leg.filled));
  return legs.map((leg) => ({ ...leg, asked: sent }));
}

export function leftAfter(left: LegsLeft, size: number, sent: number, legs: readonly RunLeg[]): LegsLeft {
  const restOf = (side: RunLeg['side']): number => {
    const leg = legs.find((l) => l.side === side);
    if (!leg) return left[side];
    const rest = left[side] - (isFull(leg) ? sent : (sent * leg.filled) / leg.asked);
    return rest <= size * FIELD_ROUNDING ? 0 : rest;
  };
  return { LONG: restOf('LONG'), SHORT: restOf('SHORT') };
}

export const nextSizeOf = (left: LegsLeft): number => Number(fieldValue(Math.min(left.LONG, left.SHORT)));

const priceOf = (raw: string | null | undefined): number | null => {
  const price = Number(raw);
  return raw != null && raw !== '' && Number.isFinite(price) && price > 0 ? price : null;
};

function slippageUsdOf(longAvg: number | null, shortAvg: number | null, qty: number, close: boolean): number | null {
  if (longAvg === null || shortAvg === null) return null;
  return dealSlippage({ longAvg, shortAvg, qty, close })?.usd ?? null;
}

export function finishedDeal(
  view: Pick<DealView, 'pair' | 'projection' | 'fees' | 'avgPrice'>,
  report: Pick<DealReport, 'aAvgFill' | 'bAvgFill'> | null,
): FinishedRun {
  const { pair, projection } = view;
  const a: FinishedLeg = {
    symbol: pair.a.contract,
    side: positionSide(pair.a),
    filled: Number(projection.aFilled),
    avgPrice: priceOf(report?.aAvgFill ?? view.avgPrice.a),
  };
  const b: FinishedLeg | null = pair.b
    ? { symbol: pair.b.contract, side: positionSide(pair.b), filled: Number(projection.bFilled), avgPrice: priceOf(report?.bAvgFill ?? view.avgPrice.b) }
    : null;
  const feesUsd = view.fees.readUsd + view.fees.estUsd;
  if (!b) return { legs: [a], feesUsd, slippageUsd: null };
  const [long, short] = a.side === 'LONG' ? [a, b] : [b, a];
  return { legs: [a, b], feesUsd, slippageUsd: slippageUsdOf(long.avgPrice, short.avgPrice, Math.min(a.filled, b.filled), pair.a.reduceOnly === true) };
}

export function finishedTwap(job: Pick<SliceRunJob, 'legs' | 'fees'>): FinishedRun {
  const legs = (job.legs ?? []).map((leg): FinishedLeg => ({ symbol: leg.symbol, side: leg.side, filled: Number(leg.filledQty), avgPrice: priceOf(leg.avgPrice) }));
  const feesUsd = job.fees ? job.fees.readUsd + job.fees.estUsd : 0;
  const long = legs.find((leg) => leg.side === 'LONG');
  const short = legs.find((leg) => leg.side === 'SHORT');
  if (legs.length < 2 || !long || !short) return { legs, feesUsd, slippageUsd: null };
  const close = (job.legs ?? []).some((leg) => leg.reduceOnly);
  return { legs, feesUsd, slippageUsd: slippageUsdOf(long.avgPrice, short.avgPrice, Math.min(long.filled, short.filled), close) };
}

export const sumOrUnknown = (values: ReadonlyArray<number | null>): number | null =>
  values.length > 0 && values.every((value) => value !== null && Number.isFinite(value))
    ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0)
    : null;

export function joinFinished(runs: readonly FinishedRun[]): FinishedRun {
  return {
    legs: runs.flatMap((run) => run.legs),
    feesUsd: runs.reduce((sum, run) => sum + run.feesUsd, 0),
    slippageUsd: sumOrUnknown(runs.map((run) => run.slippageUsd)),
  };
}
