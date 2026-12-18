import { useMemo } from 'react';
import { useAssetPrefs, useAssetView } from '../../api/queries';
import type { AssetGroup } from '../../api/types';
import { t } from '../../i18n';
import type { PairPickerRow } from '../../components/PairPicker';
import { daysToMaturity } from '../../lib/boros';
import { fmtDateLocal, fmtUsdCompact, parseSymbol, qtyGrouped } from '../../lib/fmt';
import { bookKey, useBookId } from '../bookId';
import { useTrackedAddress } from '../trackedAddress';
import { deriveAsset, shortMarksOnly, type Exclusions, type PairEstimate, type PerpOnlyPair } from './assetModel';
import { legacyExclusionsFor, legSinceParam } from './assetPrefsStore';

type PairKeyParts = Pick<PairEstimate, 'longVenue' | 'shortVenue' | 'soonestMaturitySec' | 'kind'>;

export const pairKey = (p: PairKeyParts): string =>
  `${p.longVenue}:${p.shortVenue}:${p.soonestMaturitySec}:${p.kind}`;

export const openPairKey = (base: string, p: PairKeyParts): string => `${base}:${pairKey(p)}`;

export interface OpenPair {
  key: string;
  base: string;
  longVenue: string;
  shortVenue: string;
  maturitySec: number;
  unit: 'base' | 'usd';
  size: number;
  imUsd: number;
  perps: { symbol: string; exchange: string; side: 'LONG' | 'SHORT'; qty: number }[];
  boros: { marketId: number; size: number }[];
  /** The Boros spread market the pair holds, named as one market. */
  spread?: PairPickerRow['spread'];
}

function spreadOfPair(pair: PairEstimate): PairPickerRow['spread'] {
  const leg = pair.kind === 'spread' ? pair.legs.find((l) => l.kind === 'yu' && l.spreadVenues) : undefined;
  return leg?.spreadVenues ? { venues: leg.spreadVenues, side: leg.side } : null;
}

export function openPairOf(base: string, pair: PairEstimate): OpenPair {
  return {
    key: openPairKey(base, pair),
    base,
    longVenue: pair.longVenue,
    shortVenue: pair.shortVenue,
    maturitySec: pair.soonestMaturitySec,
    unit: pair.unit,
    size: pair.size,
    imUsd: pair.capitalUsd,
    spread: spreadOfPair(pair),
    perps: pair.legs.flatMap((l) =>
      l.kind === 'perp' && l.symbol !== undefined
        ? [{ symbol: l.symbol, exchange: parseSymbol(l.symbol).exchange, side: l.side, qty: l.sizeToken }]
        : [],
    ),
    boros: pair.legs.flatMap((l) =>
      l.kind === 'yu' && l.marketId !== undefined ? [{ marketId: l.marketId, size: l.sizeToken }] : [],
    ),
  };
}

export interface PairEntry {
  open: OpenPair;
  pair: PairEstimate;
  group: AssetGroup;
}

export interface PerpOnlyEntry {
  key: string;
  pair: PerpOnlyPair;
  group: AssetGroup;
}

export const perpOnlyKey = (base: string, p: Pick<PerpOnlyPair, 'partKey'>): string => `${base}:perps:${p.partKey}`;

function entriesOf(
  groups: readonly AssetGroup[],
  view: { exclusions: Exclusions; sinceSec: number; nowSec: number },
): { entries: PairEntry[]; perpOnly: PerpOnlyEntry[] } {
  const derived = groups.map((group) => ({ group, asset: deriveAsset(group, view.exclusions, view.sinceSec, view.nowSec) }));
  return {
    entries: derived.flatMap(({ group, asset }) => asset.pairs.map((pair) => ({ open: openPairOf(group.base, pair), pair, group }))),
    perpOnly: derived.flatMap(({ group, asset }) => asset.perpOnly.map((pair) => ({ key: perpOnlyKey(group.base, pair), pair, group }))),
  };
}

export function pairEntriesOf(
  groups: readonly AssetGroup[],
  view: { exclusions: Exclusions; sinceSec: number; nowSec: number },
): PairEntry[] {
  return entriesOf(groups, view).entries;
}

export function openPairsOf(
  groups: readonly AssetGroup[],
  view: { exclusions: Exclusions; sinceSec: number; nowSec: number },
): OpenPair[] {
  return pairEntriesOf(groups, view).map((e) => e.open);
}

export const daysLeftText = (maturitySec: number, nowSec: number): string => {
  const days = daysToMaturity(maturitySec, nowSec);
  return days > 0 ? t('assetCard.daysLeft', { days }) : t('assetCard.matured');
};

const pairSizeText = (unit: 'base' | 'usd', size: number, base: string): string =>
  unit === 'usd' ? fmtUsdCompact(size) : t('accounts.deleverTab.pairSize', { qty: qtyGrouped(size), coin: base });

/**
 * `boros`: name the pair by its Boros market (a spread reads "ETH Spread
 * HL-GATE"), for the forms that trade the Boros side — Close Boros and Roll
 * over. A perp or whole-pair form keeps the two venues: perps have no spread
 * market.
 */
export function pairPickerRowOf(pair: OpenPair, nowSec: number, boros = false): PairPickerRow {
  return {
    key: pair.key,
    longVenue: pair.longVenue,
    shortVenue: pair.shortVenue,
    base: pair.base,
    maturityText: t('assetCard.maturesLeft', { date: fmtDateLocal(pair.maturitySec), left: daysLeftText(pair.maturitySec, nowSec) }),
    sizeText: pairSizeText(pair.unit, pair.size, pair.base),
    imText: fmtUsdCompact(pair.imUsd),
    spread: boros ? pair.spread : null,
  };
}

export function perpOnlyPickerRowOf(e: PerpOnlyEntry, nowSec: number): PairPickerRow {
  const yu = e.pair.longYu ?? e.pair.shortYu;
  return {
    key: e.key,
    longVenue: e.pair.longVenue,
    shortVenue: e.pair.shortVenue,
    base: e.group.base,
    maturityText: yu
      ? t('assetCard.maturesLeft', { date: fmtDateLocal(yu.maturity), left: daysLeftText(yu.maturity, nowSec) })
      : t('accounts.closePair.noBorosLegs'),
    sizeText: pairSizeText(e.pair.unit, e.pair.size, e.group.base),
    imText: fmtUsdCompact(e.pair.imUsd),
  };
}

export function useOpenPairs(): {
  pairs: OpenPair[];
  entries: PairEntry[];
  perpOnly: PerpOnlyEntry[];
  loading: boolean;
  failed: boolean;
  retry: () => void;
} {
  const { address } = useTrackedAddress();
  const book = bookKey(useBookId(address));
  const prefsQuery = useAssetPrefs(book, address !== null);
  const saved = prefsQuery.data;
  const exclusions = useMemo(
    () => ({ ...legacyExclusionsFor(book), ...(saved?.exclusions ?? {}) }),
    [book, saved],
  );
  const query = useAssetView(address, undefined, legSinceParam(saved?.legSince ?? {}));
  const data = query.data;
  const { entries, perpOnly } = useMemo(
    () => (data ? entriesOf(data.assets, { exclusions: shortMarksOnly(exclusions, data.assets.flatMap((g) => g.perpOpen)), sinceSec: data.sinceSec, nowSec: data.nowSec }) : { entries: [], perpOnly: [] }),
    [data, exclusions],
  );
  const pairs = useMemo(() => entries.map((e) => e.open), [entries]);
  const loading = address !== null && !query.isError && (prefsQuery.isPending || query.isPending);
  const failed = query.isError && data === undefined;
  return { pairs, entries, perpOnly, loading, failed, retry: () => void query.refetch() };
}
