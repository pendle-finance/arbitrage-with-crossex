/**
 * Funding a venue's perps settled while no Boros position covered them.
 *
 * Read at each funding tick: the perp size then (today's size minus the fills
 * since), the Boros size then (every position change up to it), and the share
 * of the perp left uncovered. A gap that grew midway counts only what was open
 * at each tick.
 */
import { normalizeVenue } from '../core/boros/venue';

/** A past gap under this share of today's gap, or of the perp, counts as
 * hedged. Boros sizes held in dollars are turned into coins at today's price,
 * so a full hedge in the past can look this far off. */
const DUST_OF_GAP = 0.2;
const DUST_OF_PERP = 0.02;
/** The settlement at maturity can post a little after it. */
const MATURITY_GRACE_SEC = 300;

export interface VenueHistory {
  side: 'LONG' | 'SHORT';
  /** Signed coins held now, LONG +. */
  perpNow: number;
  /** Coins the trader keeps out of the pairs, such as a collateral hedge. */
  excluded: number;
  /** Signed coins, BUY +. */
  fills: readonly { sec: number; qty: number }[];
  /** Every Boros position change at this venue, signed coins, LONG +. */
  boros: readonly { maturity: number; sec: number; qty: number }[];
  ticks: readonly { sec: number; usd: number }[];
  /** Where the fills and the ticks start. */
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
  const at = (sec: number): { perp: number; gap: number } => {
    const perp = dir * h.fills.reduce((q, f) => (f.sec > sec ? q - f.qty : q), h.perpNow);
    const boros = h.boros.reduce((q, b) => (b.sec <= sec && sec <= b.maturity + MATURITY_GRACE_SEC ? q + b.qty : q), 0);
    return { perp, gap: perp - h.excluded - dir * boros };
  };
  const now = at(h.nowSec);
  if (!(now.gap > DUST_OF_PERP * now.perp)) return null;
  const isHedged = (s: { perp: number; gap: number }) => s.gap <= Math.max(DUST_OF_GAP * now.gap, DUST_OF_PERP * s.perp);

  let fundingUsd = 0;
  let firstSec = h.nowSec;
  for (const tick of [...h.ticks].sort((a, b) => b.sec - a.sec)) {
    const then = at(tick.sec);
    if (isHedged(then)) break;
    fundingUsd += tick.usd * (then.perp > 0 ? Math.min(1, then.gap / then.perp) : 0);
    firstSec = tick.sec;
  }
  const turns = [...h.fills.map((f) => f.sec), ...h.boros.flatMap((b) => [b.maturity, b.sec])]
    .filter((sec) => sec <= firstSec && sec > h.fromSec)
    .sort((a, b) => b - a);
  const opened = turns.find((sec) => isHedged(at(sec - 1)));
  if (opened === undefined && h.capped) return null;
  return { sinceSec: opened ?? h.fromSec, gapQty: now.gap, fundingUsd };
}

type FundingMarket = { base: string; venue: string; spreadVenues: [string, string] | null; floatingApr: number };

/**
 * A venue's funding rate now, longs-pay sign, from the listed Boros markets.
 * A spread floats at its first venue's rate minus its second's, so a venue
 * with no market of its own is read from a spread and the other venue.
 */
export function venueFundingNow(markets: readonly FundingMarket[], base: string, venue: string): number | null {
  const listed = markets.filter((m) => m.base.toUpperCase() === base && Number.isFinite(m.floatingApr));
  const single = (v: string) => listed.find((m) => !m.spreadVenues && normalizeVenue(m.venue) === v)?.floatingApr ?? null;
  const own = single(venue);
  if (own !== null) return own;
  for (const m of listed) {
    if (!m.spreadVenues) continue;
    const [first, second] = m.spreadVenues.map(normalizeVenue);
    if (first !== venue && second !== venue) continue;
    const other = single(first === venue ? second : first);
    if (other !== null) return first === venue ? other + m.floatingApr : other - m.floatingApr;
  }
  return null;
}
