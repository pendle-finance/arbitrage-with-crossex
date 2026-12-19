import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  fetchBorosMargin,
  qk,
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
import { HEDGE_RESEND_MS, useHedgeLeaving } from '../../trade/useHedgeRun';
import { bookKey, useBookId } from '../bookId';
import { useActiveWallet, useTrackedAddress } from '../trackedAddress';
import { readLegacyPrefs } from './assetPrefsStore';
import {
  HEDGE_DEAL_PREFIXES,
  hedgeOffOf,
  hedgeSizeOf,
  hedgeStateOf,
  hedgeVenueOf,
  liveHedgeIdsOf,
  runBlockOf,
  sameCoin,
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
  closing: boolean;
  failed: Readonly<Record<HedgeRead, boolean>>;
  off: HedgeOff | null;
  readMarks: (mode?: 'before-send') => Promise<HedgeState | null>;
}

type Settle = 'opening' | 'closing';

const [OPEN_PREFIX, CLOSE_PREFIX] = HEDGE_DEAL_PREFIXES;

export function useWatchedWallet(): boolean {
  const { state } = useActiveWallet();
  return state === 'view-only' || state === 'not-logged-in';
}

export function useCollateralHedge(coin: string): CollateralHedgeView {
  const qc = useQueryClient();
  const { address } = useTrackedAddress();
  const watched = useWatchedWallet();
  const book = bookKey(useBookId(address));
  const prefs = useAssetPrefs(book, address !== null && readLegacyPrefs() === null);
  const positions = usePositions();
  const margin = useBorosMargin(address);
  const rules = useSymbolsByBase(coin);
  const deals = useActiveDeals();
  const job = useRebalance().data?.job ?? null;

  const positionRows = positions.data?.positions ?? null;
  const exclusions = prefs.data && !prefs.data.unreadable ? prefs.data.exclusions : null;
  const marginFailed = margin.isError || margin.data?.stale === true;
  const marginRows = marginFailed ? null : margin.data?.borosMargin ?? null;

  const venue = useMemo(
    () => (positionRows ? hedgeVenueOf(coin, positionRows, rules.data ?? []) : null),
    [coin, positionRows, rules.data],
  );
  const ruleRead = useSymbolDetail(venue?.symbol ?? null);
  const rule = ruleRead.data ?? null;
  const lots = (rules.data ?? []).filter((r) => !venue || r.symbol === venue.symbol).map((r) => Number(r.lotSize));
  const lot = Number(rule?.lotSize ?? (lots.length > 0 ? Math.min(...lots) : 0)) || 0;

  const state = useMemo(
    () =>
      positionRows && exclusions
        ? hedgeStateOf({ coin, borosMargin: marginRows, positions: positionRows, exclusions, lot })
        : null,
    [coin, positionRows, exclusions, marginRows, lot],
  );

  const priceUsd = useMemo(() => {
    const coinRows = (positionRows ?? []).filter((p) => sameCoin(parseSymbol(p.symbol).base, coin));
    const row = coinRows.find((p) => p.symbol === venue?.symbol) ?? coinRows[0];
    const price = Number(row?.markPrice);
    return Number.isFinite(price) && price > 0 ? price : null;
  }, [coin, positionRows, venue?.symbol]);

  const size = useMemo(
    () => (rule && state?.left != null ? hedgeSizeOf(state.left, state.left, rule, priceUsd) : null),
    [rule, state?.left, priceUsd],
  );

  const live = liveHedgeIdsOf(coin, deals.data ?? []);
  const ids = live.join(',');
  const lastIds = useRef(ids);
  const [settle, setSettle] = useState<Settle | null>(null);
  const refetchPrefs = prefs.refetch;
  const refetchPositions = positions.refetch;
  useEffect(() => {
    const before = lastIds.current;
    lastIds.current = ids;
    if (before === '') return;
    const now = new Set(live);
    const gone = before.split(',').filter((id) => !now.has(id));
    if (gone.length === 0) return;
    setSettle(gone.some((id) => id.startsWith(OPEN_PREFIX)) ? 'opening' : 'closing');
  }, [ids]);
  useEffect(() => {
    if (!settle) return;
    let left = false;
    const read = async () => {
      const [freshPrefs, freshPositions] = await Promise.all([refetchPrefs(), refetchPositions()]);
      const good = !freshPrefs.isError && !freshPositions.isError && freshPrefs.data && !freshPrefs.data.unreadable && freshPositions.data;
      if (!left && good) setSettle(null);
    };
    void read();
    const timer = setInterval(() => void read(), HEDGE_RESEND_MS);
    return () => {
      left = true;
      clearInterval(timer);
    };
  }, [settle, refetchPrefs, refetchPositions]);
  const leaving = useHedgeLeaving(coin);
  const sending = leaving || live.some((id) => id.startsWith(OPEN_PREFIX)) || settle === 'opening';
  const closing = live.some((id) => id.startsWith(CLOSE_PREFIX)) || settle === 'closing';

  const readMarks = useCallback(async (mode?: 'before-send'): Promise<HedgeState | null> => {
    const [freshPrefs, freshPositions, freshMargin] = await Promise.all([
      refetchPrefs(),
      refetchPositions(),
      mode === 'before-send' && address ? fetchBorosMargin(address, true).catch(() => null) : null,
    ]);
    const rows = freshPositions.data?.positions;
    if (freshPrefs.isError || freshPositions.isError || !freshPrefs.data || freshPrefs.data.unreadable || !rows) return null;
    if (address && freshMargin) qc.setQueryData(qk.borosMargin(address), freshMargin);
    let borosMargin = marginRows;
    if (mode === 'before-send') borosMargin = freshMargin && !freshMargin.stale ? freshMargin.borosMargin : null;
    return hedgeStateOf({ coin, borosMargin, positions: rows, exclusions: freshPrefs.data.exclusions, lot });
  }, [address, coin, marginRows, lot, qc, refetchPrefs, refetchPositions]);

  const failed = useMemo(
    () => ({
      positions: positions.isError,
      marks: prefs.isError || prefs.data?.unreadable === true,
      boros: marginFailed,
      rule: rules.isError || ruleRead.isError,
    }),
    [positions.isError, prefs.isError, prefs.data?.unreadable, marginFailed, rules.isError, ruleRead.isError],
  );
  const unread: HedgeRead | null = !positionRows
    ? 'positions'
    : !exclusions
      ? 'marks'
      : marginRows === null
        ? 'boros'
        : !venue && !rules.data
          ? 'rule'
          : null;
  const off = hedgeOffOf({ watched, sending, closing, run: runBlockOf(coin, job), unread, failed, state, venue, size });

  return { state, venue, rule, size, priceUsd, sending, closing, failed, off, readMarks };
}
