import type { CrossexAccount, PositionsResponse } from '../api/types';
import { roundToStep, stripZeros } from '../lib/ticks';
import type { OpenPair } from './assets/pairs';
import { HYPERLIQUID_INTEREST_FREE_USDC } from './RebalanceHovers';
import { IM_STOP } from './rebalanceImStop';

/**
 * The user guide's buffer on top of the margin at max leverage ("How much
 * buffer should you keep?"): BTC at least 10%, ETH at least 25%, other coins
 * more than ETH.
 */
export const GUIDE_BUFFER: Readonly<Record<string, number>> = { BTC: 0.1, ETH: 0.25 };
export const OTHER_BUFFER = 0.35;

export const DEBT_TARGET = Math.floor(IM_STOP * 100 - 1) / 100;

const paysInterest = (asset: CrossexAccount['assets'][number]): boolean =>
  Math.abs(Number(asset.liability)) >= 1 + (asset.coin === 'USDC' && asset.exchangeType === 'HYPERLIQUID' ? HYPERLIQUID_INTEREST_FREE_USDC : 0);

export const bufferOf = (base: string): number => GUIDE_BUFFER[base] ?? OTHER_BUFFER;

/**
 * CrossEx leverage as a share of max: initial margin over margin balance
 * (the perps are opened at max leverage, so IM used is leverage ÷ max).
 */
export interface Leverage {
  imUsed: number;
  imUsd: number;
  marginUsd: number;
  availableUsd: number;
  /** IM used the guide's buffers leave: the margin at max leverage over that
   * margin plus each coin's buffer, or `DEBT_TARGET` when a debt pays interest and
   * that is lower (`forDebt`). Null with no positions. */
  guideTarget: number | null;
  forDebt: boolean;
}

export function leverageOf(account: CrossexAccount | undefined, positions: PositionsResponse | undefined): Leverage | null {
  const marginUsd = Number(account?.marginBalance);
  const imUsd = Math.max(0, Number(account?.initialMargin) || 0);
  if (!(marginUsd > 0)) return null;
  const baseOf = new Map((positions?.exposure ?? []).flatMap((group) => group.legs.map((leg) => [leg.symbol, group.base] as const)));
  let held = 0;
  let needed = 0;
  for (const p of positions?.positions ?? []) {
    const im = Math.max(0, Number(p.initialMargin) || 0);
    held += im;
    needed += im * (1 + bufferOf(baseOf.get(p.symbol) ?? ''));
  }
  const guide = needed > 0 ? held / needed : null;
  const forDebt = guide !== null && guide > DEBT_TARGET && (account?.assets ?? []).some(paysInterest);
  return {
    imUsed: imUsd / marginUsd,
    imUsd,
    marginUsd,
    availableUsd: Math.max(0, Number(account?.availableMargin) || 0),
    guideTarget: forDebt ? DEBT_TARGET : guide,
    forDebt,
  };
}

/** The IM one coin of the pair holds: each perp leg's IM per coin, summed. */
export function imPerCoinOf(pair: OpenPair, positions: PositionsResponse | undefined): number {
  return pair.perps.reduce((sum, leg) => {
    const p = positions?.positions.find((row) => row.symbol === leg.symbol);
    const qty = Math.abs(Number(p?.positionQty) || 0);
    return sum + (p && qty > 0 ? Math.max(0, Number(p.initialMargin) || 0) / qty : 0);
  }, 0);
}

/**
 * The coins to close on one pair to bring IM used down to the target,
 * capped at the pair's size (`capped` when the whole pair is not enough).
 * Null when IM used is at or under the target, or the pair holds no IM to
 * move it by.
 */
export function sizeToTarget(lev: Leverage, target: number, perCoin: number, pair: OpenPair): { qty: number; capped: boolean } | null {
  const gapUsd = lev.imUsd - target * lev.marginUsd;
  if (!(perCoin > 0) || !(gapUsd > 0)) return null;
  const need = gapUsd / perCoin;
  return { qty: Math.min(pair.size, need), capped: need > pair.size };
}

/**
 * The size box's text for a close of `qty` coins: floored to the coarser
 * lot of the pair's perps (what the venues take), never above the pair, and
 * the whole pair as its exact size. Under one lot it is one lot. Without the
 * lots yet, floored at the box's own precision.
 */
export function closeTextOf(qty: number, size: number, lots: readonly (string | undefined)[]): string {
  if (qty >= size) return String(size);
  const lot = lots.reduce<string | undefined>((coarse, l) => (l !== undefined && Number(l) > 0 && (coarse === undefined || Number(l) > Number(coarse)) ? l : coarse), undefined);
  if (lot === undefined) {
    const dp = qty >= 1000 ? 2 : qty >= 1 ? 4 : 8;
    return stripZeros(String(Math.floor(qty * 10 ** dp + 1e-9) / 10 ** dp));
  }
  const floored = Number(roundToStep(qty, lot, 'down'));
  return stripZeros(String(Math.min(size, floored > 0 ? floored : Number(lot))));
}

/** IM used after closing `qty` coins of the pair. */
export const imUsedAfter = (lev: Leverage, perCoin: number, qty: number): number => Math.max(0, lev.imUsd - qty * perCoin) / lev.marginUsd;
