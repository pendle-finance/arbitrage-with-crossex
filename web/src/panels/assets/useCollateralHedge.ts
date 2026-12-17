import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useActiveDeals,
  useAssetPrefs,
  useBorosMargin,
  usePositions,
  useRebalance,
  useSymbolDetail,
  useSymbolsByBase,
} from '../../api/queries';
import type { SymbolDetail } from '../../api/types';
import { parseSymbol } from '../../lib/fmt';
import { bookKey, useBookId } from '../bookId';
import { useActiveWallet, useTrackedAddress } from '../trackedAddress';
import { readLegacyPrefs } from './assetPrefsStore';
import {
  hedgeOffOf,
  hedgeSizeOf,
  hedgeStateOf,
  hedgeVenueOf,
  liveHedgeIdsOf,
  runBlockOf,
  type HedgeOff,
  type HedgeRead,
  type HedgeSize,
  type HedgeState,
  type HedgeVenue,
} from './collateralHedge';

export interface CollateralHedgeView {
  state: HedgeState | null;
  venue: HedgeVenue | null;
  rule: SymbolDetail | null;
  size: HedgeSize | null;
  priceUsd: number | null;
  sending: boolean;
  off: HedgeOff | null;
  readMarks: () => Promise<HedgeState | null>;
}

export function useCollateralHedge(coin: string): CollateralHedgeView {
  const { address } = useTrackedAddress();
  const watched = useActiveWallet().viewOnly;
  const book = bookKey(useBookId(address));
  const prefs = useAssetPrefs(book, address !== null && readLegacyPrefs() === null);
  const positions = usePositions();
  const margin = useBorosMargin(address);
  const rules = useSymbolsByBase(coin);
  const deals = useActiveDeals();
  const job = useRebalance().data?.job ?? null;

  const positionRows = positions.data?.positions ?? null;
  const exclusions = prefs.data && !prefs.data.unreadable ? prefs.data.exclusions : null;
  const marginRows = margin.data?.borosMargin ?? null;

  const state = useMemo(
    () =>
      positionRows && exclusions
        ? hedgeStateOf({ coin, borosMargin: marginRows, positions: positionRows, exclusions })
        : null,
    [coin, positionRows, exclusions, marginRows],
  );
  const venue = useMemo(
    () => (positionRows ? hedgeVenueOf(coin, positionRows, rules.data ?? []) : null),
    [coin, positionRows, rules.data],
  );
  const rule = useSymbolDetail(venue?.symbol ?? null).data ?? null;

  const priceUsd = useMemo(() => {
    const coinRows = (positionRows ?? []).filter((p) => parseSymbol(p.symbol).base.toUpperCase() === coin.toUpperCase());
    const row = coinRows.find((p) => p.symbol === venue?.symbol) ?? coinRows[0];
    const price = Number(row?.markPrice);
    return Number.isFinite(price) && price > 0 ? price : null;
  }, [coin, positionRows, venue?.symbol]);

  const size = useMemo(
    () => (rule && state?.left != null ? hedgeSizeOf(state.left, state.left, rule, priceUsd) : null),
    [rule, state?.left, priceUsd],
  );

  const ids = liveHedgeIdsOf(coin, deals.data ?? []).join(',');
  const lastIds = useRef(ids);
  const [rereading, setRereading] = useState(false);
  const refetchPrefs = prefs.refetch;
  const refetchPositions = positions.refetch;
  useEffect(() => {
    const before = lastIds.current;
    lastIds.current = ids;
    if (before === '') return;
    const now = new Set(ids.split(',').filter(Boolean));
    if (!before.split(',').some((id) => !now.has(id))) return;
    setRereading(true);
    void Promise.all([refetchPrefs(), refetchPositions()]).finally(() => setRereading(false));
  }, [ids, refetchPrefs, refetchPositions]);
  const sending = ids !== '' || rereading;

  const readMarks = useCallback(async (): Promise<HedgeState | null> => {
    const [freshPrefs, freshPositions] = await Promise.all([refetchPrefs(), refetchPositions()]);
    const rows = freshPositions.data?.positions;
    if (freshPrefs.isError || freshPositions.isError || !freshPrefs.data || freshPrefs.data.unreadable || !rows) return null;
    return hedgeStateOf({ coin, borosMargin: marginRows, positions: rows, exclusions: freshPrefs.data.exclusions });
  }, [coin, marginRows, refetchPrefs, refetchPositions]);

  const unread: HedgeRead | null = !positionRows
    ? 'positions'
    : !exclusions
      ? 'marks'
      : marginRows === null
        ? 'boros'
        : !venue && !rules.data
          ? 'rule'
          : null;
  const off = hedgeOffOf({ watched, sending, run: runBlockOf(coin, job), unread, state, venue, size });

  return { state, venue, rule, size, priceUsd, sending, off, readMarks };
}
