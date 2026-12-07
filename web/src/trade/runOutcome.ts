import type { DealView, SliceRunJob } from '../api/types';
import type { ResultTone } from '../components/ResultBox';
import { fieldValue } from '../lib/fmt';

export type Outcome = 'done' | 'part' | 'stopped';

export type RunLeg = { side: 'LONG' | 'SHORT'; asked: number; filled: number };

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
