/**
 * The `submit` event: one per hold or submit press, with what the screen
 * showed at that moment. Sent only while data sharing is on, never awaited,
 * so a press is never slowed by it. The send that follows names the press in
 * a header, which is how the server links the outcome back to it.
 */
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useEffect } from 'react';
import { ApiError } from '../api/client';
import {
  BLOCKED_DEDUPE_MS,
  type BlockedStage,
  type SharingLeg,
  type ShownUnit,
  type SubmitAction,
  type SubmitOption,
  type SubmitShown,
} from '../api/sharing';
import type { BorosPairFunding, BorosPairSimulation, PreviewResult } from '../api/types';
import { isSharingOn, postSharingEvent } from '../chat/sharingApi';
import { armSubmit } from '../api/submitHeader';
import { parseSymbol } from './fmt';
import { uuid } from './uuid';

/** `{ feesUsd: [12.5, 'usd'] }`: the screen's numbers by a stable camelCase name. */
export type ShownMap = Record<string, readonly [value: number | null | undefined, unit: ShownUnit]>;

export interface SubmitPress {
  action: SubmitAction;
  /** Which control was pressed, e.g. `boros-pair`. */
  button: string;
  coin?: string | null;
  legs?: SharingLeg[];
  shown?: ShownMap;
  options?: Record<string, string | number | boolean | null | undefined>;
  warnings?: ReadonlyArray<string | null | undefined | false>;
}

const finiteOrNull = (v: number | null | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function shownOf(map: ShownMap | undefined): SubmitShown[] {
  return Object.entries(map ?? {}).map(([key, [value, unit]]) => ({ key, value: finiteOrNull(value), unit }));
}

function optionsOf(map: SubmitPress['options']): SubmitOption[] {
  const out: SubmitOption[] = [];
  for (const [key, value] of Object.entries(map ?? {})) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'boolean') out.push({ key, value: value ? 'on' : 'off' });
    else if (typeof value === 'string' || Number.isFinite(value)) out.push({ key, value });
  }
  return out;
}

/** A value, or a function that builds it. Callers on a send path pass the
 * function: it runs inside the try, so a builder that throws on odd data
 * cannot stop the send, and it never runs while sharing is off. */
export type Lazy<T> = T | (() => T);

/** Records the press and returns its id, or null while sharing is off. Never
 * throws: a press goes ahead even when its event cannot be built. */
export function trackSubmit(qc: QueryClient, pressed: Lazy<SubmitPress>): string | null {
  try {
    armSubmit(null);
    if (!isSharingOn(qc)) return null;
    const press = typeof pressed === 'function' ? pressed() : pressed;
    const id = `sb-${uuid()}`;
    const event = {
      type: 'submit' as const,
      id,
      action: press.action,
      button: press.button,
      coin: press.coin ?? null,
      legs: press.legs ?? [],
      shown: shownOf(press.shown),
      options: optionsOf(press.options),
      warnings: (press.warnings ?? []).filter((w): w is string => typeof w === 'string' && w.trim() !== ''),
      pressedAt: new Date().toISOString(),
    };
    armSubmit(id);
    postSharingEvent(event);
    return id;
  } catch {
    armSubmit(null);
    return null;
  }
}

export function useTrackSubmit(): (press: Lazy<SubmitPress>) => string | null {
  const qc = useQueryClient();
  return useCallback((press: Lazy<SubmitPress>) => trackSubmit(qc, press), [qc]);
}

/** A blocker the trader met, read from the ticket's own blocker objects. */
export interface BlockedPress {
  button: string;
  stage: BlockedStage;
  code: string | null | undefined;
  message?: string | null;
  coin?: string | null;
  marginRequired?: number | null;
  availableMargin?: number | null;
  acknowledged?: boolean | null;
}

const blockedSeen = new Map<string, number>();

/** Records a blocker once per button, stage and code in five minutes, while
 * sharing is on. Never throws. */
export function trackBlocked(qc: QueryClient, blocked: Lazy<BlockedPress | null>, now = Date.now()): void {
  try {
    if (!isSharingOn(qc)) return;
    const b = typeof blocked === 'function' ? blocked() : blocked;
    if (b === null) return;
    const key = `${b.button}|${b.stage}|${b.code ?? ''}|${b.coin ?? ''}`;
    const last = blockedSeen.get(key);
    if (last !== undefined && now - last < BLOCKED_DEDUPE_MS) return;
    for (const [k, at] of blockedSeen) if (now - at >= BLOCKED_DEDUPE_MS) blockedSeen.delete(k);
    blockedSeen.set(key, now);
    postSharingEvent({
      type: 'blocked',
      button: b.button,
      stage: b.stage,
      code: b.code ?? null,
      message: b.message ?? null,
      coin: b.coin ?? null,
      marginRequired: finiteOrNull(b.marginRequired),
      availableMargin: finiteOrNull(b.availableMargin),
      acknowledged: b.acknowledged ?? null,
      pressedAt: new Date(now).toISOString(),
    });
  } catch {
    // A blocked press is recorded best effort.
  }
}

/** Forgets the dedupe window; for tests. */
export const resetBlockedSeen = (): void => blockedSeen.clear();

export function useTrackBlocked(): (b: Lazy<BlockedPress | null>) => void {
  const qc = useQueryClient();
  return useCallback((b: Lazy<BlockedPress | null>) => trackBlocked(qc, b), [qc]);
}

/** Records a quote that failed on an open ticket, once per error; `trackBlocked`
 * dedupes repeats of the same code. */
export function useTrackSimulationError(button: string, error: Error | null, opts: { coin: string | null | undefined; active: boolean; fallbackCode: string }): void {
  const trackBlocked = useTrackBlocked();
  useEffect(() => {
    if (!error || !opts.active) return;
    trackBlocked(() => ({
      button,
      stage: 'simulate',
      code: error instanceof ApiError ? error.category : opts.fallbackCode,
      message: error.message,
      coin: opts.coin ?? null,
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [error]);
}

/** A number a venue sent as text, or null. */
export const numberOrNull = (v: string | number | null | undefined): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

/** The side of the position an order opens or closes: a reduce-only buy closes a short. */
export function positionSideOf(orderSide: string | null | undefined, reduceOnly: boolean): 'long' | 'short' | null {
  const side = typeof orderSide === 'string' ? orderSide.toUpperCase() : '';
  if (side !== 'BUY' && side !== 'SELL') return null;
  return (side === 'BUY') !== reduceOnly ? 'long' : 'short';
}

/** A venue's order side, `BUY` or a Boros `long`, as `buy` or `sell`. */
export function orderSideOf(side: string | null | undefined): 'buy' | 'sell' | null {
  const s = typeof side === 'string' ? side.toUpperCase() : '';
  return s === 'BUY' || s === 'LONG' ? 'buy' : s === 'SELL' || s === 'SHORT' ? 'sell' : null;
}

/** The legs a close shows: the position each closes, and the order that closes it. */
export const closingSides = (position: 'LONG' | 'SHORT' | 'long' | 'short'): Pick<SharingLeg, 'positionSide' | 'orderSide'> => {
  const long = position.toUpperCase() === 'LONG';
  return { positionSide: long ? 'long' : 'short', orderSide: long ? 'sell' : 'buy' };
};

const usdOf = (size: number | null | undefined, priceUsd: number | null | undefined): number | null =>
  typeof size === 'number' && typeof priceUsd === 'number' && Number.isFinite(size) && priceUsd > 0 ? Math.abs(size) * priceUsd : null;

/** The position a traded Boros leg builds or closes: a trade against the
 * held position closes it (selling 0.15 of a 0.3 long closes a long). */
function borosPositionSide(sizing: { currentSize: number; deltaSize: number }): 'long' | 'short' {
  const held = Number.isFinite(sizing.currentSize) ? sizing.currentSize : 0;
  if (held !== 0 && Math.sign(sizing.deltaSize) !== Math.sign(held)) return held > 0 ? 'long' : 'short';
  return sizing.deltaSize > 0 ? 'long' : 'short';
}

/** The Boros legs a ticket shows, from its quote. Untraded legs (a Single's partner) are left out. */
export function borosSimLegs(sim: BorosPairSimulation | null | undefined, maturity?: number | null): SharingLeg[] {
  if (!sim) return [];
  return sim.legs
    .filter((leg) => leg.sizing.deltaSize !== 0)
    .map((leg) => ({
      kind: 'boros',
      venue: leg.venue,
      positionSide: borosPositionSide(leg.sizing),
      orderSide: orderSideOf(leg.sizing.orderSide),
      marketId: leg.marketId,
      maturity: maturity ?? null,
      size: Math.abs(leg.sizing.deltaSize),
      notionalUsd: usdOf(leg.sizing.deltaSize, sim.collateralPriceUsd),
      apr: leg.execApr,
      estimatedFeesUsd: usdOf(leg.takerFeeCost, sim.collateralPriceUsd),
    }));
}

/** The pair-level numbers a Boros quote puts on screen. */
export function borosSimShown(sim: BorosPairSimulation | null | undefined): ShownMap {
  if (!sim) return {};
  const traded = sim.legs.filter((leg) => leg.sizing.deltaSize !== 0);
  const out: Record<string, readonly [number | null | undefined, ShownUnit]> = {
    estSpreadApr: [sim.estSpreadApr, 'apr'],
    worstSpreadApr: [sim.worstSpreadApr, 'apr'],
    slippageApr: [sim.slippageApr, 'apr'],
    feeDragApr: [sim.feeDragApr, 'apr'],
    takerDragApr: [sim.takerDragApr, 'apr'],
    feesUsd: [usdOf(sim.costToCrossSize, sim.collateralPriceUsd), 'usd'],
    feesCoin: [sim.costToCrossSize, 'coin'],
    marginRequired: [sim.marginRequiredTotal, 'coin'],
    marginReleased: [sim.marginReleasedTotal, 'coin'],
    suggestedMargin: [sim.suggestedMarginTotal, 'coin'],
    unhedgedSize: [sim.unhedgedSize, 'coin'],
    collateralPriceUsd: [sim.collateralPriceUsd, 'usd'],
  };
  traded.forEach((leg, i) => {
    const n = traded.length > 1 ? String(i + 1) : '';
    out[`liquidationApr${n}`] = [leg.liquidationApr, 'apr'];
    out[`worstApr${n}`] = [leg.worstApr, 'apr'];
    // The "Position before → after" line, in size, as the screen prints it.
    out[`positionBefore${n}`] = [Math.abs(leg.sizing.currentSize), 'coin'];
    out[`positionAfter${n}`] = [Math.abs(leg.sizing.resultingSize), 'coin'];
  });
  return out;
}

/** The "Available margin before → after" lines: one per account the quote
 * funds, or one unknown line while the quote has none. */
export function fundingShown(funding: ReadonlyArray<Pick<BorosPairFunding, 'availableBefore' | 'availableAfter'>> | null | undefined): ShownMap {
  if (!funding || funding.length === 0) return { availableBefore: [null, 'coin'], availableAfter: [null, 'coin'] };
  const out: Record<string, readonly [number | null | undefined, ShownUnit]> = {};
  funding.forEach((f, i, all) => {
    const n = all.length > 1 ? String(i + 1) : '';
    out[`availableBefore${n}`] = [f.availableBefore, 'coin'];
    out[`availableAfter${n}`] = [f.availableAfter, 'coin'];
  });
  return out;
}

/** The perp legs a ticket shows, from its preview. */
export function perpPreviewLegs(previews: PreviewResult[] | null | undefined): SharingLeg[] {
  return (previews ?? []).map((p) => {
    return {
      kind: 'perp',
      venue: parseSymbol(p.symbol).exchange || null,
      symbol: p.symbol,
      positionSide: positionSideOf(p.side, p.reduceOnly),
      orderSide: orderSideOf(p.side),
      size: finiteOrNull(Number(p.qty)),
      price: finiteOrNull(p.fillEstimate?.avgPrice ?? (p.price !== undefined ? Number(p.price) : p.refPrice?.value)),
      notionalUsd: finiteOrNull(p.estNotional),
      estimatedFeesUsd: finiteOrNull(p.fees?.est.taker ?? p.fees?.est.maker),
      reduceOnly: p.reduceOnly,
    };
  });
}
