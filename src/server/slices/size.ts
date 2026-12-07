import { prettyVenue } from '../../../web/src/lib/fmt';
import { DEFAULT_STEP, parseSymbol } from '../../core/numbers';
import { positiveOf, type PerpRule } from '../../core/rebalance/realize';
import { sliceQtys, twapSliceQty } from '../../core/rebalance/slices';
import { type TwapLegRule, usdText } from '../../core/twap';
import { type Fx, FX_ZERO, fx, fxFloorToStep, fxMin, fxStr } from '../../engine/fx';
import { TTL } from '../cache';
import type { SizeRefusal } from '../rebalanceJob';
import type { FixDeps } from './child';

/** One contract's order rules, as Gate states them. */
export type SliceRule = { lot: string; tick: string; limits: PerpRule & { maxMarketSize?: string; maxLimitSize?: string } };

export async function sliceRule(deps: Pick<FixDeps, 'cache' | 'clients'>, symbol: string): Promise<SliceRule> {
  const { value: rules } = await deps.cache.get('rules:all', TTL.static, async () => (await deps.clients().crossEx.listCrossexRuleSymbols()).body);
  const rule = rules?.find((candidate) => candidate.symbol === symbol);
  if (!rule || !(positiveOf(rule.lotSize) > 0)) throw new Error(`Gate has no order rules for ${symbol}`);
  return { lot: rule.lotSize, tick: positiveOf(rule.tickSize) > 0 ? rule.tickSize : DEFAULT_STEP, limits: rule };
}

const sizeCapOf = (size: string | undefined): number => (positiveOf(size) > 0 ? positiveOf(size) : Infinity);

/** The largest order one leg may send: Gate's market cap, its limit cap for
 * a resting order, and the dollar cap the start stored. */
export function legCapOf(rule: SliceRule, o: { maker: boolean; mid: number; capUsd: number }): number {
  return Math.min(sizeCapOf(rule.limits.maxMarketSize), o.maker ? sizeCapOf(rule.limits.maxLimitSize) : Infinity, o.capUsd > 0 && o.mid > 0 ? o.capUsd / o.mid : Infinity);
}

/** How a Realize or Delever sizes its next slice: an even share of the rest
 * over the slices left (TWAP), or a dollar size. */
export type SizePolicy =
  | { kind: 'even'; k: number; slices: number; minQty: number; capQty: number }
  | { kind: 'usd'; sliceQty: number; minQty: number; capQty: number };

/** The next slice and how many slices the rest takes; `count` is null for an
 * even split, which keeps its planned count. */
export function sliceQtyOf(rest: number, lot: string, policy: SizePolicy): { qty: number; count: number | null } {
  if (policy.kind === 'even') return { qty: twapSliceQty(rest, policy.k, policy.slices, lot, policy.minQty, policy.capQty), count: null };
  const qtys = sliceQtys(rest, policy.sliceQty, policy.minQty, lot, policy.capQty);
  return { qty: qtys[0] ?? 0, count: qtys.length };
}

/** A TWAP slice: its share plus what the last slice carried, the whole rest
 * on the last slice, never past the rest or the venue cap. */
export function carryQtyOf(rest: Fx, lot: Fx, policy: { sliceQty: Fx; carryQty: Fx; last: boolean; maxQty: Fx | null }): Fx {
  const asked = policy.last ? rest : fxMin(fxFloorToStep(policy.sliceQty + policy.carryQty, lot), rest);
  return policy.maxQty === null ? asked : fxMin(asked, policy.maxQty);
}

export interface Breach {
  line: string;
  venue: string;
  limit: string;
  bound: SizeRefusal['bound'];
}

const underOf = (slice: number, venue: string, limit: string): Breach => ({
  line: `Slice ${slice} is under ${venue}'s ${limit} minimum`,
  venue,
  limit,
  bound: 'min',
});

const MIN_REFUSAL = /is below (\S+?)'s minimum (?:size of ([\d.]+)|order value \(([\d.]+) at)/;

/** The venue minimum a refused send names, as a breach. */
export function minRefusalOf(err: unknown, slice: number, coin: string): Breach | null {
  const match = err instanceof Error ? MIN_REFUSAL.exec(err.message) : null;
  if (!match) return null;
  const venue = prettyVenue(parseSymbol(match[1]).exchange);
  return underOf(slice, venue, match[2] !== undefined ? `${match[2]} ${coin}` : usdText(Number(match[3])));
}

/** The first venue minimum or maximum a slice of `qty` breaks, or null. */
export function breachOf(qty: Fx, rules: TwapLegRule[], mark: number | null, slice: number): Breach | null {
  const amount = Number(fxStr(qty));
  for (const rule of rules) {
    const venue = prettyVenue(rule.venue);
    if (amount < Number(rule.minSize)) return underOf(slice, venue, `${rule.minSize} ${rule.coin}`);
    const minNotional = Number(rule.minNotional);
    if (mark !== null && minNotional > 0 && amount * mark < minNotional) return underOf(slice, venue, usdText(minNotional));
    const caps = [rule.maxMarketSize, rule.maxLimitSize].map(Number).filter((cap) => Number.isFinite(cap) && cap > 0);
    if (caps.length > 0 && amount > Math.min(...caps)) {
      const limit = `${Math.min(...caps).toLocaleString('en-US')} ${rule.coin}`;
      return { line: `Slice ${slice} is over ${venue}'s ${limit} maximum`, venue, limit, bound: 'max' };
    }
  }
  return null;
}
