import type { AssetBorosOpen, AssetGroup, BorosLegDirection, BorosPairContext, BorosPairMarketRow } from '../../api/types';
import type { PairEstimate, PairLegDetail } from './assetModel';

export interface SizeUpLeg {
  marketId: number;
  direction: BorosLegDirection;
}

export type SizeUpChoice =
  | { kind: 'on'; legs: SizeUpLeg[] }
  | { kind: 'off'; reason: 'coin'; coin: string }
  | { kind: 'off'; reason: 'two-on-one-side' | 'isolated' | 'markets-loading' | 'markets-failed' }
  | { kind: 'off'; reason: 'opposite' | 'no-orders'; maturity: number };

export interface SizeUpMarkets {
  data: BorosPairContext | undefined;
  isPending: boolean;
  failureCount: number;
}

export interface SizeUpInput {
  group: Pick<AssetGroup, 'base' | 'supported'> & { borosOpen: Pick<AssetBorosOpen, 'marketId' | 'marginMode'>[] };
  pair: Pick<PairEstimate, 'kind' | 'longVenue' | 'shortVenue' | 'soonestMaturitySec'> & {
    legs: Pick<PairLegDetail, 'kind' | 'side' | 'marketId' | 'spreadVenues'>[];
  };
  markets: SizeUpMarkets;
  nowSec: number;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function openSpreadsOf(
  ctx: Pick<BorosPairContext, 'spreadMarkets'> | undefined,
  pick: { base: string; longVenue: string; shortVenue: string },
  nowSec: number,
): BorosPairMarketRow[] {
  return (ctx?.spreadMarkets ?? [])
    .filter(
      (m) =>
        !m.closeOnly &&
        m.maturity > nowSec &&
        same(m.base, pick.base) &&
        (m.spreadVenues?.every((v) => same(v, pick.longVenue) || same(v, pick.shortVenue)) ?? false),
    )
    .sort((a, b) => a.maturity - b.maturity);
}

const takesOrders = (m: BorosPairMarketRow, nowSec: number) => !m.closeOnly && !m.paused && m.maturity > nowSec;

const mustSwitchMargin = (m: BorosPairMarketRow) => m.onIsolatedMargin && m.isolatedHasPositionOrOrders && !m.isolatedOnly;

const heldOpposite = (m: BorosPairMarketRow, direction: BorosLegDirection) =>
  direction === 'long' ? m.currentSize < 0 : m.currentSize > 0;

const countIds = (legs: SizeUpInput['pair']['legs']) => new Set(legs.map((l) => l.marketId)).size;

export function sizeUpOf({ group, pair, markets, nowSec }: SizeUpInput): SizeUpChoice {
  if (!group.supported) return { kind: 'off', reason: 'coin', coin: group.base };
  const yu = pair.legs.filter((l) => l.kind === 'yu' && l.marketId !== undefined);
  const twoOnOneSide =
    pair.kind === 'spread'
      ? countIds(yu) > 1
      : countIds(yu.filter((l) => l.side === 'LONG')) > 1 || countIds(yu.filter((l) => l.side === 'SHORT')) > 1;
  if (twoOnOneSide) return { kind: 'off', reason: 'two-on-one-side' };
  const heldIds = new Set(yu.map((l) => l.marketId));
  if (group.borosOpen.some((b) => heldIds.has(b.marketId) && b.marginMode === 'isolated')) {
    return { kind: 'off', reason: 'isolated' };
  }
  const ctx = markets.data;
  if (!ctx) {
    return { kind: 'off', reason: markets.isPending && markets.failureCount === 0 ? 'markets-loading' : 'markets-failed' };
  }
  const rows = [...ctx.markets, ...(ctx.spreadMarkets ?? [])];
  const rowOf = (id: number | undefined) => rows.find((m) => m.marketId === id);
  const heldRows = [...heldIds].map(rowOf).filter((m): m is BorosPairMarketRow => m !== undefined);
  if (heldRows.some(mustSwitchMargin)) return { kind: 'off', reason: 'isolated' };
  const heldToken = heldRows.length > 0 && heldRows.every((m) => m.tokenId === heldRows[0].tokenId) ? heldRows[0].tokenId : undefined;
  const fits = (m: BorosPairMarketRow) => heldToken === undefined || m.tokenId === heldToken;
  const maturity = pair.soonestMaturitySec;
  let sawIsolated = false;
  let sawOpposite = false;
  const tryLegs = (candidates: Array<{ row: BorosPairMarketRow; direction: BorosLegDirection }>): SizeUpLeg[] | null => {
    if (candidates.some((c) => mustSwitchMargin(c.row))) {
      sawIsolated = true;
      return null;
    }
    if (candidates.some((c) => heldOpposite(c.row, c.direction))) {
      sawOpposite = true;
      return null;
    }
    return candidates.map((c) => ({ marketId: c.row.marketId, direction: c.direction }));
  };

  const spreads = openSpreadsOf(ctx, { base: group.base, longVenue: pair.longVenue, shortVenue: pair.shortVenue }, nowSec).filter(
    (m) => m.maturity === maturity && !m.paused && fits(m),
  );
  for (const spread of spreads) {
    const direction: BorosLegDirection = spread.spreadVenues && same(spread.spreadVenues[0], pair.shortVenue) ? 'short' : 'long';
    const legs = tryLegs([{ row: spread, direction }]);
    if (legs) return { kind: 'on', legs };
  }

  if (pair.kind === 'singles') {
    const heldSingle = (side: 'LONG' | 'SHORT') => {
      const leg = yu.find((l) => l.side === side && !l.spreadVenues);
      const row = rowOf(leg?.marketId);
      return row && !row.spreadVenues && row.maturity === maturity && takesOrders(row, nowSec) ? row : undefined;
    };
    const long = heldSingle('LONG');
    const short = heldSingle('SHORT');
    if (long && short && long.tokenId === short.tokenId) {
      const legs = tryLegs([
        { row: long, direction: 'long' },
        { row: short, direction: 'short' },
      ]);
      if (legs) return { kind: 'on', legs };
    }
  }

  const singlesAt = (venue: string) =>
    ctx.markets.filter(
      (m) => !m.spreadVenues && same(m.base, group.base) && same(m.venue, venue) && m.maturity === maturity && takesOrders(m, nowSec) && fits(m),
    );
  const shorts = singlesAt(pair.shortVenue);
  for (const long of singlesAt(pair.longVenue)) {
    const short = shorts.find((m) => m.tokenId === long.tokenId);
    if (!short) continue;
    const legs = tryLegs([
      { row: long, direction: 'long' },
      { row: short, direction: 'short' },
    ]);
    if (legs) return { kind: 'on', legs };
  }

  if (sawIsolated) return { kind: 'off', reason: 'isolated' };
  return { kind: 'off', reason: sawOpposite ? 'opposite' : 'no-orders', maturity };
}
