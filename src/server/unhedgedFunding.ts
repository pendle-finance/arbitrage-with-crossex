/**
 * Funding a venue's perps settled while no Boros position covered them.
 *
 * Read at each funding tick: the perp size then (today's size minus the fills
 * since), the Boros size then (every position change up to it), and the share
 * of the perp left uncovered. A gap that grew midway counts only what was open
 * at each tick.
 */
import type { BorosIndicators } from '../core/boros/client';
import { normalizeVenue } from '../core/boros/venue';

/** A past gap under this share of today's gap and of the perp then, or under
 * the smaller share of the perp, counts as hedged. Boros sizes held in dollars
 * become coins at one price, so a full hedge in the past can look this far off. */
const DUST_OF_GAP = 0.2;
const DUST_OF_PERP = 0.02;
/** The settlement at maturity can post a little after it. */
export const MATURITY_GRACE_SEC = 300;

export interface VenueHistory {
  side: 'LONG' | 'SHORT';
  /** Signed coins held now, LONG +. */
  perpNow: number;
  /** Coins the trader keeps out of the pairs, such as a collateral hedge. */
  excluded: number;
  /** Signed coins, BUY +. */
  fills: readonly { sec: number; qty: number }[];
  /** Every Boros position change at this venue, signed coins, LONG +.
   * `qtyNow` is the same change at today's price. */
  boros: readonly { maturity: number; sec: number; qty: number; qtyNow?: number }[];
  ticks: readonly { sec: number; usd: number }[];
  /** Where the count starts: the first open of this position, or later when
   * the card or the read starts later. */
  fromSec: number;
  /** Older fills or ticks exist than were read. */
  capped: boolean;
  nowSec: number;
}

export interface UnhedgedFunding {
  /** When the gap opened, or `fromSec` when it is older. */
  sinceSec: number;
  /** Coins with no Boros position behind them now. */
  gapQty: number;
  /** Signed, + = received. */
  fundingUsd: number;
}

export function unhedgedFunding(h: VenueHistory): UnhedgedFunding | null {
  const dir = h.side === 'LONG' ? 1 : -1;
  const at = (sec: number, today = false): { perp: number; gap: number } => {
    const perp = dir * h.fills.reduce((q, f) => (f.sec > sec ? q - f.qty : q), h.perpNow);
    const boros = h.boros.reduce((q, b) => (b.sec <= sec && sec <= b.maturity + MATURITY_GRACE_SEC ? q + (today ? (b.qtyNow ?? b.qty) : b.qty) : q), 0);
    // A Boros leg on the wrong side covers nothing, and adds no coins either.
    return { perp, gap: perp - h.excluded - Math.max(0, dir * boros) };
  };
  const now = at(h.nowSec, true);
  if (!(now.gap > DUST_OF_PERP * now.perp)) return null;
  const isHedged = (s: { perp: number; gap: number }) => s.gap <= Math.max(DUST_OF_GAP * Math.min(now.gap, s.perp), DUST_OF_PERP * s.perp);

  let fundingUsd = 0;
  let firstSec = h.nowSec;
  let hedgedSec: number | null = null;
  for (const tick of h.ticks.filter((r) => r.sec >= h.fromSec).sort((a, b) => b.sec - a.sec)) {
    const then = at(tick.sec);
    if (isHedged(then)) {
      hedgedSec = tick.sec;
      break;
    }
    fundingUsd += tick.usd * (then.perp > 0 ? Math.min(1, then.gap / then.perp) : 0);
    firstSec = tick.sec;
  }
  const turns = [...h.fills.map((f) => f.sec), ...h.boros.flatMap((b) => [b.maturity, b.sec])]
    .filter((sec) => sec <= firstSec && sec > h.fromSec && sec >= (hedgedSec ?? 0) - MATURITY_GRACE_SEC)
    .sort((a, b) => b - a);
  const opened = turns.find((sec) => isHedged(at(sec - 1)));
  // Hedged at a tick and no change since: the gap came from the price alone.
  if (opened === undefined && (h.capped || hedgedSec !== null)) return null;
  return { sinceSec: opened ?? h.fromSec, gapQty: now.gap, fundingUsd };
}

type FundingMarket = { marketId: number; base: string; venue: string; spreadVenues: [string, string] | null };

const singleOf = (markets: readonly FundingMarket[], base: string, venue: string): FundingMarket | undefined =>
  markets.find((m) => m.base.toUpperCase() === base && !m.spreadVenues && normalizeVenue(m.venue) === venue);

/** The hour of the last settlement. Boros repeats both averages in every later
 * hour. One of them alone can also stay flat across a settlement. */
const lastSettled = (hours: readonly BorosIndicators[]): BorosIndicators | undefined => {
  const newest = hours.at(-1)?.udma;
  return newest && hours.find((h) => h.udma?.['1'] === newest['1'] && h.udma?.['7'] === newest['7']);
};

/**
 * A venue's funding, longs-pay sign: its averages over 24 hours and
 * 7 days. A venue with only a spread market gets its average from the other
 * venue at the hour the spread last settled, so both cover the same
 * time. Undefined when no Boros market tells it.
 */
export async function venueFunding(
  markets: readonly FundingMarket[],
  base: string,
  venue: string,
  hoursOf: (marketId: number) => Promise<readonly BorosIndicators[]>,
): Promise<{ avg24h: number | null; avg7d: number | null } | undefined> {
  const own = singleOf(markets, base, venue);
  if (own) {
    const settled = lastSettled(await hoursOf(own.marketId));
    return { avg24h: settled?.udma?.['1'] ?? null, avg7d: settled?.udma?.['7'] ?? null };
  }
  for (const m of markets) {
    if (m.base.toUpperCase() !== base || !m.spreadVenues) continue;
    const [first, second] = m.spreadVenues.map(normalizeVenue);
    if (first !== venue && second !== venue) continue;
    const other = singleOf(markets, base, first === venue ? second : first);
    if (!other) continue;
    const [spread, others] = await Promise.all([hoursOf(m.marketId), hoursOf(other.marketId)]);
    const settled = lastSettled(spread);
    const otherThen = others.find((h) => h.ts === settled?.ts);
    const average = (days: string): number | null => {
      const gap = settled?.udma?.[days];
      const rate = otherThen?.udma?.[days];
      return gap === undefined || rate === undefined ? null : first === venue ? rate + gap : rate - gap;
    };
    return { avg24h: average('1'), avg7d: average('7') };
  }
  return undefined;
}
