import type { CrossexPosition, PerpSize, RebalanceJob, RebalanceStep } from '../api/types';
import { parseSymbol } from '../lib/fmt';
import { floorCents } from '../lib/ticks';
import type { StepState } from './RebalanceBits';

const LANDING_STEPS: readonly string[] = ['To Hyperliquid', 'To Lighter', 'Convert', 'Convert to USDC'];
const SHORT_FLOOR_USD = 1;
const SHORT_SHARE = 0.005;

export const lots = (qty: number): number => Math.round(qty * 1e9) / 1e9;

const qtyOf = (steps: RebalanceStep[]): number => floorCents(steps.reduce((total, step) => total + (step.qty ?? 0), 0));
const moveOf = (step: RebalanceStep): string => `${step.round}:${step.from}:${step.to}`;

function soldOf(done: RebalanceStep[]): number {
  const moves = new Set(done.filter((step) => step.name === 'Sell USDC' && step.round !== null).map(moveOf));
  return [...moves].reduce((total, move) => {
    const round = done.filter((step) => moveOf(step) === move);
    const sold = qtyOf(round.filter((step) => step.name === 'Sell USDC'));
    const toGate = round.find((step) => step.name === 'To Gate');
    if (!toGate) return total + sold;
    return total + Math.min(Math.max(0, sold - (toGate.cashBefore ?? 0)), floorCents(toGate.qty ?? 0));
  }, 0);
}

const landedIn = (steps: RebalanceStep[]): number => qtyOf(steps.filter((step) => LANDING_STEPS.includes(step.name))) + soldOf(steps);

export const lastRealizeIndex = (job: RebalanceJob): number => job.steps.map((step) => step.phase).lastIndexOf('realize');

const routeDone = (job: RebalanceJob): RebalanceStep[] => job.steps.slice(lastRealizeIndex(job) + 1).filter((step) => step.status === 'done');

export const landedOf = (job: RebalanceJob): number => landedIn(routeDone(job));

/** True once a Realize has handed on to its transfer and is on its steps. */
export const inRoutePart = (job: RebalanceJob): boolean => job.then?.state === 'started' && job.stepIndex > lastRealizeIndex(job);

/** True once a Realize is done and its transfer is being planned or run:
 * from then on the job reads as the Move it has become, not as a Realize. */
export const inTransferPart = (job: RebalanceJob): boolean => job.kind === 'realize' && (job.then?.state === 'planning' || inRoutePart(job));

/** The transfer a Realize handed on to, as the Move job it runs like: its
 * steps, its route, what it moves and what it cost. */
export function routePartOf(job: RebalanceJob): RebalanceJob {
  const at = lastRealizeIndex(job) + 1;
  return {
    ...job,
    kind: 'move',
    goal: job.then?.goal ?? 'repay',
    route: job.then?.route ?? job.route,
    steps: job.steps.slice(at),
    stepIndex: Math.max(0, job.stepIndex - at),
    amount: job.then?.amount ?? 0,
    costUsd: job.then?.costUsd ?? null,
    priceGainUsd: job.then?.priceGainUsd,
    totalCostUsd: job.routeCostUsd ?? null,
    realize: null,
    createdAt: job.steps[at]?.startedAt ?? job.createdAt,
  };
}

export function isShortDone(job: RebalanceJob): boolean {
  const routeAmount = job.amount;
  const routeCost = (job.costUsd ?? 0) - (job.realize?.costUsd ?? 0);
  return landedOf(job) < routeAmount - routeCost - Math.max(SHORT_FLOOR_USD, SHORT_SHARE * routeAmount);
}

export function stateOf(job: RebalanceJob, steps: RebalanceStep[]): StepState {
  if (steps.length > 0 && steps.every((step) => step.status === 'done')) return 'done';
  const current = job.steps[job.stepIndex];
  if (!current || !steps.includes(current)) return 'pending';
  return job.status === 'running' ? 'running' : 'stopped';
}

export function perpsOf(positions: readonly CrossexPosition[]): PerpSize[] {
  return positions.flatMap((position) => {
    const signed = Number(position.positionQty);
    const qty = Math.abs(signed);
    if (!(qty > 0)) return [];
    const side = position.positionSide === 'LONG' || position.positionSide === 'SHORT' ? position.positionSide : signed < 0 ? 'SHORT' : 'LONG';
    return [{ symbol: position.symbol, exchange: parseSymbol(position.symbol).exchange, side, qty }];
  });
}
