import { prettyVenue } from '../../../web/src/lib/fmt';
import { classifyGateError, CoreError } from '../../core/errors';
import { parseSymbol } from '../../core/numbers';
import { hasMarginRefusalLabel } from '../../engine/decide';
import { fx, FX_ZERO } from '../../engine/fx';
import type { OrderRow, PairRow } from '../../engine/types';
import type { HaltKind } from '../rebalanceJob';

export const SLEEP_TEXT = 'This computer slept during the run. Nothing was sent while it slept. Press Resume.';

export const sliceErrorText = (slice: number): string => `Slice ${slice} stopped on an error. Check the orders, then resume or stop.`;

/** How a run halts on a halted child: a refused hedge, or an error. `reason`
 * is the child's own reason, when the run shows it. */
export function childHaltOf(child: PairRow, slice: number, reason: string | null = null): { kind: Extract<HaltKind, 'hedge-margin' | 'error'>; reason: string } {
  if (child.haltKind === 'hedge-margin') {
    const hedge = prettyVenue(parseSymbol((child.b ?? child.a).contract).exchange);
    return { kind: 'hedge-margin', reason: `${hedge} refused the hedge in slice ${slice}` };
  }
  return { kind: 'error', reason: reason ?? sliceErrorText(slice) };
}

export function isMarginRefusal(err: unknown): boolean {
  if (err instanceof CoreError) return err.category === 'insufficient-margin';
  return classifyGateError(err).category === 'insufficient-margin';
}

export function isRetryable(err: unknown): boolean {
  if (err instanceof CoreError) return err.category === 'network' || err.category === 'rate-limited';
  return classifyGateError(err).retryable;
}

/** True when Gate refused the first leg for margin before any of it filled. */
export function isRefusedForMargin(orders: OrderRow[]): boolean {
  const legA = orders.filter((order) => order.leg === 'A');
  if (legA.some((order) => fx(order.cumQty) > FX_ZERO)) return false;
  return legA.some(hasMarginRefusalLabel);
}
