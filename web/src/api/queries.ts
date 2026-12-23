/** react-query hooks for every monitoring endpoint. All list/table queries use
 * `placeholderData: keepPreviousData` so background refetches never blank tables. */
import {
  keepPreviousData,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { t } from '../i18n';
import { del, fetchJson, patchJson, postJson, putJson } from './client';
import { submitHeader } from './submitHeader';
import { useTabActive } from '../components/TabBar';
import { useToast } from '../components/Toast';
import { uuid } from '../lib/uuid';
import { stoppingTwap } from '../trade/twapJob';
import type {
  AssetBorosMargin,
  AssetViewPrefs,
  AssetViewResponse,
  BorosCancelAndCloseResult,
  DealAlert,
  DealView,
  BookTouch,
  BorosEntryMode,
  BorosAgentInput,
  BorosAgentStatus,
  BorosPairContext,
  BorosPairExecuteResponse,
  BorosPairRequest,
  BorosPairSimulateResponse,
  BorosRollExecuteResponse,
  BorosRollRequest,
  BorosRollSimulateResponse,
  CredentialsInfo,
  CredentialsInput,
  DisclaimerStatus,
  CrossexAccount,
  DeleverPlan,
  DeleverRequest,
  EntryMode,
  ExitMode,
  OpenOrder,
  OpportunitiesResult,
  PositionsResponse,
  Rebate,
  GoalKind,
  Pool,
  RealizeExec,
  RebalanceFixAction,
  RebalanceJob,
  RebalanceView,
  SliceRunJob,
  TwapListView,
  TwapRunView,
  RouteName,
  StartTransferBody,
  SymbolDetail,
  SymbolRule,
  TelegramInfo,
  TelegramLinkStart,
  TelegramLinkStatus,
  TradesResponse,
  TransferView,
  TwapStartBody,
  VenueFees,
  UpdateStatus,
  RunUpdateResponse,
  UpdateProgress,
} from './types';

export const qk = {
  credentials: ['credentials'] as const,
  disclaimer: ['disclaimer'] as const,
  version: ['version'] as const,
  account: ['account'] as const,
  positions: ['positions'] as const,
  openOrders: ['orders', 'open'] as const,
  trades: ['trades'] as const,
  fees: ['fees'] as const,
  symbols: (q: string) => ['symbols', q] as const,
  symbolsByBase: (base: string) => ['symbols', 'base', base] as const,
  symbolDetail: (symbol: string) => ['symbolDetail', symbol] as const,
  assetView: (address: string, since: number | undefined, legSince = '') =>
    ['assetView', address, since, legSince] as const,
  assetPrefs: (book: string) => ['assetPrefs', book] as const,
  borosMargin: (address: string) => ['borosMargin', address] as const,
  borosAgent: ['boros', 'agent'] as const,
  rebate: ['boros', 'rebate'] as const,
  borosPairContext: (address: string) => ['boros', 'pair', 'context', address] as const,
  opportunities: (
    sizeBy: OpportunitySizeBy,
    sizeUsd: number,
    borosEntry: BorosEntryMode,
    entryMode: EntryMode,
    exitMode: ExitMode,
    leverageShare: number,
    feeTier: OpportunityFeeTier | null,
  ) => ['opportunities', sizeBy, sizeUsd, borosEntry, entryMode, exitMode, leverageShare, feeTier] as const,
  deal: (id: string) => ['deal', id] as const,
  activeDeals: ['deals', 'active'] as const,
  alerts: ['alerts'] as const,
  rebalance: ['rebalance'] as const,
  twap: ['twap'] as const,
  transfer: ['transfer'] as const,
  telegram: ['telegram'] as const,
  telegramLink: ['telegram', 'link'] as const,
};

export function canFetch(shown: boolean, query: { state: { data: unknown } }): boolean {
  return shown || query.state.data === undefined;
}

export function useCredentials() {
  return useQuery({
    queryKey: qk.credentials,
    queryFn: () => fetchJson<CredentialsInfo>('/credentials'),
    staleTime: Infinity, // fetch once; invalidated explicitly after a PUT
    // When the query is in an error state (no data), a NEW observer mounting
    // retries it by default (`retryOnMount`), and each retry flips `isPending`
    // back to true — App would bounce between the skeleton and the first-run
    // view for as long as the error persists. Recovery is explicit (PUT
    // invalidation / manual refetch), matching the "fetch once" contract.
    retryOnMount: false,
  });
}

/**
 * After a trade ends, the venue can take a few seconds to book it, and the
 * server caches positions: one re-read at the end can still see the old book,
 * and the list would then wait for its next poll (30s on Positions). So the
 * position feeds re-read now and again over the next 10s, bypassing the
 * server cache while they do.
 *
 * Called when a deal's own poll sees it end (a fast close can start and end
 * between two polls of the working list), when a deal leaves the working list
 * (a ticket closed early, a run's child order), and after a Boros trade.
 * Calling it again just restarts the schedule.
 */
const SETTLE_READS_MS = [0, 3_000, 10_000];
/** Past this, a read still older than the trade is a read that failed, not
 * one on its way. */
const SETTLE_MARK_MS = 30_000;
let freshUntil = 0;
let tradedAt = 0;
let settleTimers: ReturnType<typeof setTimeout>[] = [];
let borosTimers: ReturnType<typeof setTimeout>[] = [];
const settling = (): boolean => Date.now() < freshUntil;

/** A trade's figures are still on their way: what a query holds is from before
 * the last trade, or a re-read after it is running. For an "Updating" mark; a
 * failed re-read ends it, as does the cap. */
export const isSettling = (query: { dataUpdatedAt: number; isFetching: boolean; isError: boolean }): boolean => {
  if (query.isError) return false;
  const waiting = tradedAt > 0 && query.dataUpdatedAt < tradedAt && Date.now() < tradedAt + SETTLE_MARK_MS;
  return waiting || (query.isFetching && settling());
};
const freshQuery = (): string => (settling() ? '?fresh=1' : '');

export function refreshAfterTrade(qc: QueryClient, boros = false): void {
  tradedAt = Date.now();
  freshUntil = Date.now() + SETTLE_READS_MS[SETTLE_READS_MS.length - 1] + 1_000;
  for (const timer of settleTimers) clearTimeout(timer);
  settleTimers = SETTLE_READS_MS.map((ms) =>
    setTimeout(() => {
      void qc.invalidateQueries({ queryKey: qk.positions });
      // A poll still in flight was asked before the trade: replace it. The
      // server shares builds, so the dropped one adds no second build.
      void qc.invalidateQueries({ queryKey: ['assetView'] });
      void qc.invalidateQueries({ queryKey: qk.account });
      void qc.invalidateQueries({ queryKey: qk.openOrders });
    }, ms),
  );
  if (!boros) return;
  for (const timer of borosTimers) clearTimeout(timer);
  borosTimers = SETTLE_READS_MS.map((ms) => setTimeout(() => void qc.invalidateQueries({ queryKey: ['boros', 'pair', 'context'] }), ms));
}

export function useAccount() {
  const shown = useTabActive();
  return useQuery({
    queryKey: qk.account,
    queryFn: () => fetchJson<CrossexAccount>(`/account${freshQuery()}`),
    enabled: (query) => canFetch(shown, query),
    refetchInterval: shown ? 5_000 : false,
    placeholderData: keepPreviousData,
  });
}

export function usePositions(enabled = true) {
  const shown = useTabActive();
  return useQuery({
    queryKey: qk.positions,
    queryFn: () => fetchJson<PositionsResponse>(`/positions${freshQuery()}`),
    enabled: (query) => enabled && canFetch(shown, query),
    refetchInterval: shown ? 4_000 : false,
    placeholderData: keepPreviousData,
  });
}

export function useOpenOrders(symbol?: string) {
  const search = symbol ? `?symbol=${encodeURIComponent(symbol)}` : '';
  const shown = useTabActive();
  return useQuery({
    queryKey: [...qk.openOrders, symbol ?? ''] as const,
    queryFn: () => fetchJson<OpenOrder[]>(`/orders/open${search}`),
    enabled: (query) => canFetch(shown, query),
    refetchInterval: shown ? 4_000 : false,
    placeholderData: keepPreviousData,
  });
}

export function useTrades(limit = 100) {
  const shown = useTabActive();
  return useInfiniteQuery({
    queryKey: [...qk.trades, limit] as const,
    queryFn: ({ pageParam }) =>
      fetchJson<TradesResponse>(`/trades?limit=${limit}&page=${pageParam}&join=1`),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.hasMore ? last.page + 1 : undefined),
    enabled: (query) => canFetch(shown, query),
    refetchInterval: shown ? 30_000 : false,
    placeholderData: keepPreviousData,
  });
}

/** 4-leg strategy returns for the tracked EVM address (Boros legs + perp overlay).
/** `?since=…&legSince=…` for the asset view; `legSince` is the encoded
 * per-market "counted from" list (see assetPrefsStore.legSinceParam). */
function assetViewSearch(since: number | undefined, legSince: string): string {
  const p = new URLSearchParams();
  if (since !== undefined) p.set('since', String(since));
  if (legSince) p.set('legSince', legSince);
  // Settling after a trade: re-read the live position reads only. The Boros
  // history reads share a 30-a-minute pacer and stay on their cache.
  if (settling()) p.set('fresh', 'live');
  const s = p.toString();
  return s ? `?${s}` : '';
}

/** Asset-grouped tracking view: venue-reported lifetime sums per asset since
 * `since` (0 = all time). Same address-switch doctrine as useStrategy:
 * deliberately NO keepPreviousData across keys. */
/**
 * Just the Boros accounts' margin, for the header's account status on every
 * tab — the asset view carries the same rows but is far heavier to poll.
 */
export function fetchBorosMargin(address: string, fresh = false) {
  return fetchJson<{ borosMargin: AssetBorosMargin[]; stale?: boolean }>(
    `/boros/margin/${encodeURIComponent(address)}${fresh ? '?fresh=1' : ''}`,
  );
}

export function useBorosMargin(address: string | null) {
  return useQuery({
    queryKey: qk.borosMargin(address ?? ''),
    queryFn: () => fetchBorosMargin(address ?? ''),
    enabled: Boolean(address),
    refetchInterval: 30_000,
  });
}

export function useAssetView(address: string | null, since?: number, legSince = '') {
  const shown = useTabActive();
  return useQuery({
    queryKey: qk.assetView(address ?? '', since, legSince),
    queryFn: () =>
      fetchJson<AssetViewResponse>(
        `/asset-view/${encodeURIComponent(address ?? '')}${assetViewSearch(since, legSince)}`,
      ),
    enabled: (query) => Boolean(address) && canFetch(shown, query),
    refetchInterval: shown ? 30_000 : false,
  });
}

export type AssetPrefsPatch = {
  [K in keyof AssetViewPrefs]?: Record<string, AssetViewPrefs[K][string] | null>;
};

const PREFS_SECTIONS = ['sinceByAsset', 'exclusions', 'legSince'] as const;

const assetPrefsPath = (book: string): string => `/asset-prefs/${encodeURIComponent(book)}`;

function mergeAssetPrefs(prev: AssetViewPrefs, patch: AssetPrefsPatch): AssetViewPrefs {
  const next: AssetViewPrefs = {
    ...prev,
    sinceByAsset: { ...prev.sinceByAsset },
    exclusions: { ...prev.exclusions },
    legSince: { ...prev.legSince },
  };
  for (const section of PREFS_SECTIONS) {
    const target: Record<string, unknown> = next[section];
    for (const [key, value] of Object.entries(patch[section] ?? {})) {
      if (value === null) delete target[key];
      else target[key] = value;
    }
  }
  return next;
}

export function useAssetPrefs(book: string, enabled = true) {
  return useQuery({
    queryKey: qk.assetPrefs(book),
    queryFn: () => fetchJson<AssetViewPrefs & { unreadable?: true }>(assetPrefsPath(book)),
    enabled,
    refetchOnWindowFocus: true,
  });
}

export function usePatchAssetPrefs(book: string) {
  const qc = useQueryClient();
  const toast = useToast();
  const key = qk.assetPrefs(book);
  return useMutation({
    mutationKey: key,
    mutationFn: async (patch: AssetPrefsPatch) => {
      await importSettled;
      return patchJson<AssetViewPrefs>(assetPrefsPath(book), patch);
    },
    onMutate: async (patch) => {
      await qc.cancelQueries({ queryKey: key });
      qc.setQueryData<AssetViewPrefs>(key, (prev) => (prev ? mergeAssetPrefs(prev, patch) : prev));
    },
    onSuccess: (saved) => {
      if (qc.isMutating({ mutationKey: key }) !== 1) return;
      qc.setQueryData<AssetViewPrefs & { unreadable?: true }>(key, (prev) =>
        prev?.unreadable ? { ...saved, unreadable: true } : saved,
      );
    },
    onError: () => {
      toast.push('error', t('app.api.saveFailed'), { key: 'asset-prefs-save' });
      void qc.invalidateQueries({ queryKey: key });
    },
  });
}

const IMPORT_TIMEOUT_MS = 10_000;

let importSettled: Promise<void> = Promise.resolve();

export function importAssetPrefs(raw: unknown): Promise<void> {
  const run = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(t('app.api.importTimeout'))), IMPORT_TIMEOUT_MS);
    postJson<unknown>('/asset-prefs/import', raw)
      .then(() => resolve(), reject)
      .finally(() => clearTimeout(timer));
  });
  importSettled = run.catch(() => undefined);
  return run;
}

/** One asset-view fetch per DISTINCT window — the start date is per asset,
 * but the server windows a whole response at once, so assets sharing a date
 * share a request (usually one or two in practice). Returns since → data. */
export function useAssetViewWindows(
  address: string | null,
  sinces: readonly (number | undefined)[],
  legSince = '',
) {
  const shown = useTabActive();
  const refetchInterval: number | false = shown ? 30_000 : false;
  const distinct = [...new Set(sinces)].sort((a, b) =>
    a === undefined ? -1 : b === undefined ? 1 : a - b,
  );
  const results = useQueries({
    queries: distinct.map((since) => ({
      queryKey: qk.assetView(address ?? '', since, legSince),
      queryFn: () =>
        fetchJson<AssetViewResponse>(
          `/asset-view/${encodeURIComponent(address ?? '')}${assetViewSearch(since, legSince)}`,
        ),
      enabled: (query: { state: { data: unknown } }) => Boolean(address) && canFetch(shown, query),
      refetchInterval,
    })),
  });
  const bySince = new Map<number | undefined, AssetViewResponse>();
  // A window whose fetch FAILED (no data, not loading). Without this the
  // caller cannot tell "still fetching" from "never coming".
  const errorBySince = new Map<number | undefined, unknown>();
  distinct.forEach((since, i) => {
    const r = results[i];
    const d = r?.data;
    if (d) bySince.set(since, d);
    else if (r?.isError) errorBySince.set(since, r.error);
  });
  return { bySince, errorBySince, results, distinct };
}

/** What the size knob sets: each leg's notional, or the capital every pair
 * is sized to (the server solves each pair's own notional from it). */
export type OpportunitySizeBy = 'capital' | 'notional';

export interface OpportunitiesParams {
  sizeBy: OpportunitySizeBy;
  sizeUsd: number;
  borosEntry: BorosEntryMode;
  entryMode: EntryMode;
  exitMode: ExitMode;
  /** Share of each venue's max perp leverage the capital is sized at, (0, 1].
   * Absent = max leverage. */
  leverageShare?: number;
  /** A simulated CrossEx fee tier; absent/null = the account's own schedule
   * (VIP 0 when there is no account). */
  feeTier?: OpportunityFeeTier | null;
}

/** Route bounds (src/server/routes/opportunities.ts): anything outside them is
 * a 400, so the hook must not send it. */
export const OPPORTUNITY_NOTIONAL_MIN = 1_000;
export const OPPORTUNITY_NOTIONAL_MAX = 100_000_000;
export const OPPORTUNITY_CAPITAL_MIN = 100;
export const OPPORTUNITY_CAPITAL_MAX = 100_000_000;

/** Mirror of PERP_SLIPPAGE_CLIP_USD (src/core/boros/opportunities.ts): above
 * this per-leg notional, perp slippage is priced at this order size's rate. */
export const PERP_SLIPPAGE_CLIP_USD = 1_000_000;

/** Mirror of the server's simulated CrossEx fee tiers
 * (src/core/estimate/crossexFeeTiers.ts) — anything else is a 400. */
export const OPPORTUNITY_FEE_TIERS = Array.from(
  { length: 17 },
  (_, i) => `vip${i}` as const,
) as readonly `vip${number}`[];
export type OpportunityFeeTier = (typeof OPPORTUNITY_FEE_TIERS)[number];

export const opportunitySizeBounds = (sizeBy: OpportunitySizeBy): { min: number; max: number } =>
  sizeBy === 'capital'
    ? { min: OPPORTUNITY_CAPITAL_MIN, max: OPPORTUNITY_CAPITAL_MAX }
    : { min: OPPORTUNITY_NOTIONAL_MIN, max: OPPORTUNITY_NOTIONAL_MAX };

export function isValidOpportunitySize(sizeBy: OpportunitySizeBy, usd: number): boolean {
  const { min, max } = opportunitySizeBounds(sizeBy);
  return Number.isFinite(usd) && usd >= min && usd <= max;
}

/** Forward-looking fixed-return opportunities across the Boros arb groups.
 * The size and the three modes are all part of the key — every combination is
 * a different computation. `keepPreviousData` covers both the 12s poll and a
 * size/mode switch, so the cards never blank out mid-recompute (read
 * `isPlaceholderData` to dim them). */
export function useOpportunities(params: OpportunitiesParams) {
  // Defaults filled in, so the list and a what-if at the same settings share
  // one cache entry.
  const p = { ...params, leverageShare: params.leverageShare ?? 1, feeTier: params.feeTier ?? null };
  const search =
    `?${p.sizeBy === 'capital' ? 'capitalUsd' : 'notionalUsd'}=${p.sizeUsd}&borosEntry=${p.borosEntry}` +
    `&entryMode=${p.entryMode}&exitMode=${p.exitMode}` +
    (p.leverageShare === 1 ? '' : `&leverageShare=${p.leverageShare}`) +
    (p.feeTier === null ? '' : `&feeTier=${p.feeTier}`);
  const shown = useTabActive();
  return useQuery({
    queryKey: qk.opportunities(p.sizeBy, p.sizeUsd, p.borosEntry, p.entryMode, p.exitMode, p.leverageShare, p.feeTier),
    queryFn: () => fetchJson<OpportunitiesResult>(`/opportunities${search}`),
    enabled: (query) => isValidOpportunitySize(p.sizeBy, p.sizeUsd) && canFetch(shown, query),
    refetchInterval: shown ? 12_000 : false,
    placeholderData: keepPreviousData,
  });
}

export function useFees() {
  const shown = useTabActive();
  return useQuery({
    queryKey: qk.fees,
    queryFn: () => fetchJson<VenueFees[]>('/fees'),
    enabled: (query) => canFetch(shown, query),
    refetchInterval: shown ? 600_000 : false,
    placeholderData: keepPreviousData,
  });
}

export function useCancelOrder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (orderId: string) => del<unknown>(`/orders/${encodeURIComponent(orderId)}`, submitHeader()),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.openOrders }),
  });
}

/** First-run disclaimer acceptance state (fetch once; the accept mutation updates
 * it in place). Not registered in public mode, where it resolves 404 → treated as
 * not-required by the gate (which only mounts in the terminal build). */
export function useDisclaimer() {
  return useQuery({
    queryKey: qk.disclaimer,
    queryFn: () => fetchJson<DisclaimerStatus>('/disclaimer'),
    staleTime: Infinity,
    retryOnMount: false,
  });
}

/** Server-side update check — the server caches the GitHub read for hours, so
 * the client mirrors that cadence. Never retries: silent on failure by design
 * (an errored query leaves data undefined, so the update pill simply doesn't
 * render). */
export function useVersion() {
  const shown = useTabActive();
  return useQuery({
    queryKey: qk.version,
    queryFn: () => fetchJson<UpdateStatus>('/version'),
    staleTime: 21_600_000,
    enabled: (query) => canFetch(shown, query),
    refetchInterval: shown ? 21_600_000 : false,
    retry: false,
    retryOnMount: false,
  });
}

/** Re-reads GitHub now instead of waiting out the six-hour cache. The answer
 * goes under `qk.version`, so the header's update pill sees it at once. */
export function useCheckForUpdate() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => fetchJson<UpdateStatus>('/version?fresh=1'),
    onSuccess: (data) => qc.setQueryData(qk.version, data),
  });
}

/**
 * Watches the installed commit while an update runs, so the page can reload
 * onto the new bundle.
 *
 * A separate key from `qk.version` on purpose: that one is cached for six
 * hours and would keep answering from the pre-update snapshot, which is the
 * whole reason the badge went on offering an update the machine already had.
 * Errors are expected here — the server is stopped for part of the swap — so
 * the interval keeps polling through them.
 *
 * ⚠ `refetchIntervalInBackground` IS LOAD-BEARING. An update takes about a
 * minute, and nobody watches a progress line for a minute — the tab is hidden
 * for most of it. React Query pauses a plain interval on a hidden tab, so
 * without this flag the watch fetches once and then stops, and the page never
 * learns that the swap happened. Measured on a real update: the watch made one
 * request, while `/api/deals` and `/api/alerts`, which set this flag, made 19
 * and 11.
 */
export function useInstallWatch(enabled: boolean) {
  const shown = useTabActive();
  return useQuery({
    queryKey: [...qk.version, 'watch'] as const,
    queryFn: () => fetchJson<UpdateStatus>('/version'),
    enabled: (query) => enabled && canFetch(shown, query),
    refetchInterval: shown ? 2_500 : false,
    refetchIntervalInBackground: true,
    staleTime: 0,
    retry: false,
  });
}

export function useAcceptDisclaimer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (version: string) => postJson<DisclaimerStatus>('/disclaimer/accept', { version }),
    onSuccess: (data) => qc.setQueryData(qk.disclaimer, data),
  });
}

// ---------------------------------------------------------------------------
// Trading hooks
// ---------------------------------------------------------------------------

/** Symbols filtered to one base coin (pair-ticket venue rows). */
export function useSymbolsByBase(base: string | null) {
  return useQuery({
    queryKey: qk.symbolsByBase(base ?? ''),
    queryFn: () => fetchJson<SymbolRule[]>(`/symbols?base=${encodeURIComponent(base ?? '')}`),
    enabled: Boolean(base),
    staleTime: 300_000,
    placeholderData: keepPreviousData,
  });
}

/**
 * Every live CrossEx perp, every coin — the coin pickers' "Other" search.
 * Fetched once the search opens, then kept: the listing changes rarely, and a
 * client-side list is what lets the search filter as fast as the trader types.
 */
export function useAllPerps(enabled: boolean) {
  return useQuery({
    queryKey: qk.symbols(''),
    queryFn: () => fetchJson<SymbolRule[]>('/symbols'),
    enabled,
    staleTime: 300_000,
  });
}

/** One symbol's rule + leverageMax (ticket leverage cap, tick snapping). */
export function useSymbolDetail(symbol: string | null) {
  return useQuery({
    queryKey: qk.symbolDetail(symbol ?? ''),
    queryFn: () => fetchJson<SymbolDetail>(`/symbols/${encodeURIComponent(symbol ?? '')}`),
    enabled: Boolean(symbol),
    staleTime: 300_000,
    refetchInterval: (q) => (q.state.data && !(q.state.data.leverageMax > 0) ? 10_000 : false),
  });
}

/** Poll one deal every second while it works; stop at DONE (kept for review). */
export function useDealView(id: string | null) {
  const qc = useQueryClient();
  const settled = useRef<string | null>(null);
  const shown = useTabActive();
  const query = useQuery({
    queryKey: qk.deal(id ?? ''),
    queryFn: () => fetchJson<DealView>(`/deals/${encodeURIComponent(id ?? '')}`),
    enabled: (q) => Boolean(id) && canFetch(shown, q),
    refetchInterval: shown ? (q) => (q.state.data?.pair.mode === 'DONE' ? false : 1_000) : false,
    refetchIntervalInBackground: true,
  });

  /**
   * ⚠ A finished deal must refresh the POSITION feeds.
   *
   * The poll stops at DONE and nothing else asked the position or asset-view
   * queries to re-read — so an order could fill, the modal could say it had,
   * and the cards behind it would still show the pre-trade book until their
   * own 4s/30s interval came round (or the user reloaded). The deal is the
   * only thing that knows when the fill actually landed.
   *
   * Guarded by id so this fires ONCE per deal, not on every poll after DONE.
   */
  const mode = query.data?.pair.mode;
  useEffect(() => {
    if (!id || mode !== 'DONE' || settled.current === id) return;
    settled.current = id;
    refreshAfterTrade(qc);
  }, [id, mode, qc]);

  return query;
}

/** Venue touch for the re-peg decision UI — polls only while enabled. */
export function useVenueBook(symbol: string | null, enabled: boolean) {
  const shown = useTabActive();
  return useQuery({
    queryKey: ['book', symbol ?? ''] as const,
    queryFn: () => fetchJson<BookTouch>(`/books/${encodeURIComponent(symbol ?? '')}`),
    enabled: (query) => enabled && Boolean(symbol) && canFetch(shown, query),
    refetchInterval: shown ? 2_500 : false,
    placeholderData: keepPreviousData,
  });
}

/** Deal commands: one-row intent edits the reconcile loop reads on its next tick. */
export function useDealCommand(command: 'convert' | 'repeg' | 'stop' | 'resume') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body?: Record<string, unknown> }) =>
      postJson<{ id: string }>(`/deals/${encodeURIComponent(id)}/${command}`, body ?? {}, submitHeader()),
    onSuccess: (_r, { id }) => void qc.invalidateQueries({ queryKey: qk.deal(id) }),
  });
}

/** Deals still working (the recovery banner + a tab-reload's way back in). */
export function useActiveDeals() {
  const qc = useQueryClient();
  const shown = useTabActive();
  const query = useQuery({
    queryKey: qk.activeDeals,
    queryFn: () => fetchJson<DealView[]>('/deals?active=1'),
    enabled: (query) => canFetch(shown, query),
    refetchInterval: shown ? 5_000 : false,
    refetchIntervalInBackground: true,
  });
  // A deal that leaves the working list has ended: refresh the position feeds
  // even when its ticket was closed before the end, or it was a run's child.
  const ids = (query.data ?? []).map((deal) => deal.pair.id).join(',');
  const lastIds = useRef<string | null>(null);
  useEffect(() => {
    const before = lastIds.current;
    lastIds.current = ids;
    if (before === null || before === '') return;
    const now = new Set(ids ? ids.split(',') : []);
    if (before.split(',').some((id) => !now.has(id))) refreshAfterTrade(qc);
  }, [ids, qc]);
  return query;
}

/** Standing engine alerts (walls, quarantines, unresolved orders). */
export function useAlerts() {
  const shown = useTabActive();
  return useQuery({
    queryKey: qk.alerts,
    queryFn: async () => {
      const rows = await fetchJson<(DealAlert & { pair_id?: string | null })[]>('/alerts?unacked=1');
      return rows.map((row) => ({ ...row, pairId: row.pairId ?? row.pair_id ?? null }));
    },
    enabled: (query) => canFetch(shown, query),
    refetchInterval: shown ? 10_000 : false,
    refetchIntervalInBackground: true,
  });
}

export function useRebalance() {
  const shown = useTabActive();
  return useQuery({
    queryKey: qk.rebalance,
    queryFn: () => fetchJson<RebalanceView>('/rebalance'),
    enabled: (query) => canFetch(shown, query),
    // 10 s between quotes while idle: at 4 s the routes moved before a
    // trader could pick one. The server re-prices at send
    // and refuses a fee that rose past its tolerance, so a slower quote
    // cannot send a worse move than the one shown.
    refetchInterval: shown ? (q) => rebalancePollMs(q.state.data?.job ?? null, Date.now()) : false,
    refetchIntervalInBackground: true,
  });
}

export function rebalancePollMs(job: SliceRunJob | null, now: number): number {
  if (stoppingTwap(job)) return 1_000;
  if (job?.status !== 'running') return 10_000;
  const twap = job.twap;
  const childLive = job.child != null && job.child.mode !== 'DONE';
  if (!twap || childLive || job.pauseRequested || twap.nextAt == null) return 1_000;
  return Math.min(10_000, Math.max(1_000, twap.nextAt - now));
}

/** How soon to read the TWAPs again: the soonest any running one needs, by
 * the same rule as a sliced rebalance; 10 s when none runs. */
export function twapPollMs(jobs: readonly TwapRunView[], now: number): number {
  return jobs.reduce((soonest, job) => Math.min(soonest, rebalancePollMs(job, now)), 10_000);
}

export function useTwaps() {
  const shown = useTabActive();
  return useQuery({
    queryKey: qk.twap,
    queryFn: () => fetchJson<TwapListView>('/twap'),
    enabled: (query) => canFetch(shown, query),
    refetchInterval: shown ? (q) => twapPollMs(q.state.data?.jobs ?? [], Date.now()) : false,
    refetchIntervalInBackground: true,
  });
}

/** One TWAP, by id: the run a form or a View link shows. */
export function useTwap(id: string) {
  const shown = useTabActive();
  return useQuery({
    queryKey: [...qk.twap, id] as const,
    queryFn: () => fetchJson<TwapRunView>(`/twap/${encodeURIComponent(id)}`),
    enabled: (query) => canFetch(shown, query),
    refetchInterval: shown ? (q) => rebalancePollMs(q.state.data ?? null, Date.now()) : false,
    refetchIntervalInBackground: true,
  });
}

/** The running and halted TWAPs. */
export const liveTwapsOf = (view: TwapListView | undefined): TwapRunView[] =>
  (view?.jobs ?? []).filter((job) => job.status === 'running' || job.status === 'halted');

export interface CustomMove {
  from: Pool;
  to: Pool;
  amount: number;
}

/** The plan for a custom move, priced off the same read as the presets.
 * Off until the move is complete, and the last quote stays while the next
 * one loads so the dialog does not blank between keystrokes. */
export function useCustomPlan(custom: CustomMove | null) {
  const live = custom !== null && custom.amount > 0 && custom.from !== custom.to;
  return useQuery({
    queryKey: [...qk.rebalance, 'custom', custom?.from ?? '', custom?.to ?? '', custom?.amount ?? 0] as const,
    queryFn: () =>
      fetchJson<RebalanceView>(
        `/rebalance?from=${encodeURIComponent(custom!.from)}&to=${encodeURIComponent(custom!.to)}&amount=${custom!.amount}`,
      ),
    enabled: live,
    placeholderData: keepPreviousData,
    refetchInterval: 10_000,
  });
}

export interface RealizeClose {
  exec: RealizeExec;
  takerAfterSec?: number | null;
}

export function useRealizeCustom(
  usd: number | null,
  exchange: string | null = null,
  twap: { durationSec: number; slices: number } | null = null,
  close: RealizeClose | null = null,
) {
  const query = [
    usd !== null && usd > 0 ? `realizeUsd=${usd}` : null,
    exchange !== null ? `realizeExchange=${exchange}` : null,
    twap !== null ? `twapDurationSec=${twap.durationSec}&twapSlices=${twap.slices}` : null,
    close !== null ? `realizeExec=${close.exec}` : null,
    close?.takerAfterSec !== undefined ? `realizeTakerAfterSec=${close.takerAfterSec ?? 'never'}` : null,
  ]
    .filter((part) => part !== null)
    .join('&');
  return useQuery({
    queryKey: [...qk.rebalance, 'realize', usd ?? 0, exchange ?? '', twap?.durationSec ?? 0, twap?.slices ?? 0, close?.exec ?? '', close?.takerAfterSec === null ? 'never' : (close?.takerAfterSec ?? 0)] as const,
    queryFn: () => fetchJson<RebalanceView>(`/rebalance?${query}`),
    enabled: query !== '',
    placeholderData: keepPreviousData,
    refetchInterval: 10_000,
  });
}

export function useDeleverPlan(request: DeleverRequest | null) {
  return useQuery({
    queryKey: [...qk.rebalance, 'delever', request] as const,
    queryFn: () => postJson<DeleverPlan>('/rebalance/delever/plan', request),
    enabled: request !== null,
    placeholderData: keepPreviousData,
    refetchInterval: 10_000,
  });
}

export interface StartRebalanceBody extends Partial<CustomMove> {
  kind?: 'move' | 'realize' | 'delever';
  goal?: GoalKind;
  route?: RouteName;
  exec?: RealizeExec;
  realizeUsd?: number;
  realizeTarget?: 'clear-debt' | 'all' | 'custom';
  realizeExchange?: string;
  realizeShown?: { symbol: string; at: 'before' | 'gap' | null; firstQty: number | null }[];
  delever?: DeleverRequest;
  maker?: { takerAfterSec: number | null; repegBehindBp: number | null };
  twap?: { durationSec: number; slices: number; takerAfterSec?: number | null; repegBehindBp?: number | null };
  costUsd: number;
  /** The route-only cost the Realize form showed for the transfer after it. */
  thenCostUsd?: number;
}

export function useStartRebalance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: StartRebalanceBody) => postJson<{ id: string }>('/rebalance', body, submitHeader()),
    onSuccess: () =>
      Promise.all([qc.invalidateQueries({ queryKey: qk.rebalance }), qc.invalidateQueries({ queryKey: qk.transfer })]),
    onError: () => {
      void qc.invalidateQueries({ queryKey: qk.rebalance });
    },
  });
}

export function useRebalanceCommand(cmd: 'resume' | 'abandon' | 'pause') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => postJson<RebalanceJob>(`/rebalance/${encodeURIComponent(id)}/${cmd}`, {}, submitHeader()),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.rebalance });
      void qc.invalidateQueries({ queryKey: qk.transfer });
    },
  });
}

export function useRebalanceFix() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, action }: { id: string; action: RebalanceFixAction | 'unwind' }) =>
      postJson<RebalanceJob>(`/rebalance/${encodeURIComponent(id)}/fix`, { action }, submitHeader()),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.rebalance });
      void qc.invalidateQueries({ queryKey: qk.transfer });
    },
  });
}

type SingleCloseBody = Pick<TwapStartBody, 'clientId' | 'deal'> & { maxCloseSpread: number };

export function useStartTwap() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: TwapStartBody | SingleCloseBody) => {
      const url = !('slices' in body) ? '/twap/close-once' : body.maxCloseSpread === undefined ? '/twap' : '/twap/close-spread';
      return postJson<{ id: string }>(url, body, submitHeader());
    },
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: qk.twap }),
        qc.invalidateQueries({ queryKey: qk.rebalance }),
        qc.invalidateQueries({ queryKey: qk.transfer }),
      ]),
    onError: () => {
      void qc.invalidateQueries({ queryKey: qk.twap });
    },
  });
}

export function useTwapCommand(cmd: 'resume' | 'stop' | 'pause') {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => postJson<TwapRunView>(`/twap/${encodeURIComponent(id)}/${cmd}`, {}, submitHeader()),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.twap });
      void qc.invalidateQueries({ queryKey: qk.rebalance });
      void qc.invalidateQueries({ queryKey: qk.transfer });
    },
  });
}

export function useTwapFix() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'market' | 'unwind' }) =>
      postJson<TwapRunView>(`/twap/${encodeURIComponent(id)}/fix`, { action }, submitHeader()),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.twap });
      void qc.invalidateQueries({ queryKey: qk.transfer });
    },
  });
}

export function useTransfer() {
  const shown = useTabActive();
  return useQuery({
    queryKey: qk.transfer,
    queryFn: () => fetchJson<TransferView>('/transfer'),
    enabled: (query) => canFetch(shown, query),
    refetchInterval: shown ? (q) => (q.state.data?.transfer?.status === 'moving' ? 1_000 : 4_000) : false,
    refetchIntervalInBackground: true,
  });
}

export function useStartTransfer() {
  const qc = useQueryClient();
  const heldRef = useRef<{ id: string; body: Omit<StartTransferBody, 'id'> } | null>(null);
  return useMutation({
    mutationFn: (body: Omit<StartTransferBody, 'id'>) => {
      const held = heldRef.current;
      const sameHold =
        held !== null &&
        held.body.coin === body.coin &&
        held.body.from === body.from &&
        held.body.to === body.to &&
        held.body.amount === body.amount;
      // Dashes kept: 16 hex digits in a row read as a key to the data-sharing
      // mask, which would hide the run id that links a transfer to its press.
      const id = sameHold ? held.id : uuid().slice(0, 18);
      heldRef.current = { id, body };
      return postJson<{ id: string }>('/transfer', { ...body, id }, submitHeader());
    },
    onSuccess: () => {
      heldRef.current = null;
      void qc.invalidateQueries({ queryKey: qk.transfer });
      void qc.invalidateQueries({ queryKey: qk.account });
      void qc.invalidateQueries({ queryKey: qk.rebalance });
    },
  });
}

export function useAckAlert() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => postJson<{ acked: boolean }>(`/alerts/${id}/ack`, {}),
    onSuccess: () => void qc.invalidateQueries({ queryKey: qk.alerts }),
  });
}

/** PUT /api/credentials — the backend route ships later; callers must handle
 * 404/network errors gracefully ("credentials service not available yet"). */
export function usePutCredentials() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CredentialsInput) => putJson<CredentialsInfo>('/credentials', body),
    onSuccess: () => qc.invalidateQueries(), // credentials changed — everything is suspect
  });
}

// ---------------------------------------------------------------------------
// Boros two-leg market entry
// ---------------------------------------------------------------------------

/** The pairable Boros universe plus this address's per-market state. Keyed by
 * address: two addresses must never share positions or margin buckets. */
export function useBorosPairContext(address: string | null, active = true) {
  const tabShown = useTabActive();
  const shown = tabShown && active;
  return useQuery({
    queryKey: qk.borosPairContext(address ?? ''),
    queryFn: () =>
      fetchJson<BorosPairContext>(
        `/boros/pair/context?address=${encodeURIComponent(address ?? '')}${settling() ? '&fresh=1' : ''}`,
      ),
    enabled: (query) => Boolean(address) && canFetch(shown, query),
    placeholderData: keepPreviousData,
    refetchInterval: shown ? 15_000 : false,
  });
}

/**
 * Live pair simulation. `refetchInterval` is deliberately well inside the
 * server's `SIMULATION_MAX_AGE_MS`: a quote that ages out blocks confirm, so
 * the panel must replace it before that happens rather than after.
 *
 * A POST behind useQuery rather than useMutation on purpose — this is a pure
 * read that happens to need a body, and it has to poll.
 */
export function useBorosPairSimulation(
  req: BorosPairRequest | null,
  enabled = true,
  /** A slower poll for a caller that reads a signal rather than backing a
   * confirm (the asset card's roll probes). */
  opts: { refetchInterval?: number } = {},
) {
  const shown = useTabActive();
  return useQuery({
    // The whole request is the key: any field change is a different quote.
    queryKey: ['boros', 'pair', 'simulate', JSON.stringify(req)] as const,
    queryFn: () => postJson<BorosPairSimulateResponse>('/boros/pair/simulate', req),
    enabled: (query) => Boolean(req) && enabled && canFetch(shown, query),
    placeholderData: keepPreviousData,
    refetchInterval: shown ? (opts.refetchInterval ?? 4_000) : false,
    // A stale quote must never back a confirm, so don't serve one from cache
    // across a remount.
    gcTime: 0,
  });
}

export function useExecuteBorosPair() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (req: BorosPairRequest) =>
      postJson<BorosPairExecuteResponse>('/boros/pair/execute', req, submitHeader()),
    // ⚠ Same contract as the close below: the CARD reads the ASSET VIEW,
    // not the pair context. Without ['assetView'] a leg that had just been
    // opened did not appear until some other refetch happened to pull it in.
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['boros', 'pair', 'context'] });
      // Boros can take a few seconds to show the trade: re-read over the next 10s.
      refreshAfterTrade(qc, true);
      // The header margin reads the same server entry the trade just refreshed.
      void qc.invalidateQueries({ queryKey: ['borosMargin'] });
    },
  });
}

/**
 * Live roll simulation — the pair simulation's twin, for the atomic roll
 * (close a pair here, re-open it at a later maturity, as one batch). A POST
 * behind useQuery: a pure read that happens to need a body and has to poll.
 * The whole request is the key, so any field change is a different quote, and
 * a stale quote never survives a remount (gcTime 0).
 */
export function useBorosRollSimulation(req: BorosRollRequest | null, enabled = true, refetchInterval = 4_000) {
  return useQuery({
    queryKey: ['boros', 'roll', 'simulate', JSON.stringify(req)] as const,
    queryFn: () => postJson<BorosRollSimulateResponse>('/boros/roll/simulate', req),
    enabled: Boolean(req) && enabled,
    placeholderData: keepPreviousData,
    refetchInterval,
    gcTime: 0,
  });
}

export function useExecuteBorosRoll() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (req: BorosRollRequest) =>
      postJson<BorosRollExecuteResponse>('/boros/roll/execute', req, submitHeader()),
    // Same contract as useExecuteBorosPair: the CARD reads the ASSET VIEW, not
    // the pair context, so a rolled leg only appears once ['assetView'] is
    // invalidated too.
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['boros', 'pair', 'context'] });
      // Boros can take a few seconds to show the trade: re-read over the next 10s.
      refreshAfterTrade(qc, true);
      // The header margin reads the same server entry the trade just refreshed.
      void qc.invalidateQueries({ queryKey: ['borosMargin'] });
    },
  });
}

export function useRunUpdate() {
  return useMutation({
    mutationFn: () => postJson<RunUpdateResponse>('/version/update', {}),
  });
}

/**
 * The installer's output while an update runs.
 *
 * Errors are the normal case for part of it — the installer stops this server
 * before it swaps the new copy in — so this never retries and never treats a
 * failure as final. Background refetch for the same reason `useInstallWatch`
 * needs it: nobody keeps the tab in front of them for a whole install.
 */
export function useUpdateLog(enabled: boolean) {
  const shown = useTabActive();
  return useQuery({
    queryKey: [...qk.version, 'log'] as const,
    queryFn: () => fetchJson<UpdateProgress>('/version/update/log'),
    enabled: (query) => enabled && canFetch(shown, query),
    refetchInterval: shown ? 1_500 : false,
    refetchIntervalInBackground: true,
    staleTime: 0,
    retry: false,
  });
}

/**
 * §6A remediation: cancel every resting order on a market, then close it.
 *
 * The account is NOT sent — the server derives it from the agent key it signs
 * with, because this route takes the close size from whatever position it
 * reads. The id is minted per attempt: this route has no replay memo, and a
 * retry after a failure is a genuinely new order.
 */
export function useBorosCancelAndClose() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      marketId,
      size,
      slippageApr,
      address,
    }: {
      marketId: number;
      /** Omitted = close whatever is open. The server clamps to it either way. */
      size?: number;
      /** APR fraction; omitted = the server's default bound. */
      slippageApr?: number;
      /** The account whose leg this close was sized against. The server
       * always closes the account it signs for; naming this one lets it
       * REFUSE when they differ instead of closing the wrong book. */
      address?: string;
    }) =>
      postJson<BorosCancelAndCloseResult>(`/boros/pair/market/${marketId}/cancel-and-close`, {
        clientOrderId: `cx-${uuid()}`.slice(0, 64),
        ...(size === undefined ? {} : { size }),
        ...(slippageApr === undefined ? {} : { slippageApr }),
        ...(address === undefined ? {} : { address }),
      }, submitHeader()),
    // ⚠ The CARD reads the asset view, not the pair context. Invalidating
    // only the context left a closed leg on screen at its old size until the
    // user reloaded — the close had happened, the page just never re-asked.
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['boros', 'pair', 'context'] });
      // Boros can take a few seconds to show the trade: re-read over the next 10s.
      refreshAfterTrade(qc, true);
      // The header margin reads the same server entry the trade just refreshed.
      void qc.invalidateQueries({ queryKey: ['borosMargin'] });
    },
  });
}

/** The delegated Boros trading key's status. Cheap and read often — the ticket
 * gates its confirm on it. */
export function useBorosAgent() {
  return useQuery({
    queryKey: qk.borosAgent,
    queryFn: () => fetchJson<BorosAgentStatus>('/boros/agent'),
    staleTime: 10_000,
  });
}

/** The logged-in account's settlement-fee rebate config — null when this install
 * holds no agent key or the account is not rebated. Drives the forward rate math
 * and the opportunity badge/toggle; the realized amounts ride on the asset view. */
export function useRebate() {
  return useQuery({
    queryKey: qk.rebate,
    queryFn: () => fetchJson<Rebate | null>('/boros/rebate'),
    staleTime: 30_000,
  });
}

export function useProvisionBorosAgent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: BorosAgentInput) => putJson<BorosAgentStatus>('/boros/agent', body),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.borosAgent }),
  });
}

/** Forgets the key on THIS machine. Does not revoke the on-chain approval —
 * the server's response says so and the UI repeats it. */
export function useForgetBorosAgent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => del<{ configured: boolean; note: string }>('/boros/agent'),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.borosAgent }),
  });
}

/** A stored key the bot has not answered for yet (just linked, or the server
 * just started): not "connected", which would read as a green tick and "None on". */
export const isTelegramChecking = (info: TelegramInfo | undefined): boolean =>
  info?.state === 'connected' &&
  !info.unlinkedWallet &&
  info.settings === null &&
  info.lastSyncAt === null &&
  info.lastSyncError === null;

export function useTelegram() {
  const shown = useTabActive();
  return useQuery({
    queryKey: qk.telegram,
    queryFn: () => fetchJson<TelegramInfo>('/telegram'),
    enabled: (query) => canFetch(shown, query),
    refetchInterval: (query) => {
      if (!shown) return false;
      return isTelegramChecking(query.state.data) ? 2_000 : 30_000;
    },
  });
}

/** Asks the bot now (GET /telegram?fresh=1). The answer can take seconds, so
 * it is dropped when the cache changed meanwhile (a toggle saved, a poll). */
export async function refreshTelegramFresh(qc: QueryClient): Promise<void> {
  const before = qc.getQueryState(qk.telegram)?.dataUpdatedAt;
  const fresh = await fetchJson<TelegramInfo>('/telegram?fresh=1');
  if (qc.getQueryState(qk.telegram)?.dataUpdatedAt === before) qc.setQueryData(qk.telegram, fresh);
}

/** Is Telegram linked? Read from the cache only, never fetched: for copy that
 * mentions alerts when the Telegram row has already loaded them. */
export function useTelegramLinked(): boolean {
  const { data } = useQuery({
    queryKey: qk.telegram,
    queryFn: () => fetchJson<TelegramInfo>('/telegram'),
    enabled: false,
  });
  return data?.connected === true;
}

export function useTelegramLink(enabled: boolean) {
  const shown = useTabActive();
  return useQuery({
    queryKey: qk.telegramLink,
    queryFn: () => fetchJson<TelegramLinkStatus>('/telegram/link'),
    enabled: (query) => enabled && canFetch(shown, query),
    refetchInterval: shown ? 2_000 : false,
  });
}

export function useStartTelegramLink() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { wallet: string | null; addWallet: boolean }) => postJson<TelegramLinkStart>('/telegram/link', body),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.telegram }),
  });
}

export function useTelegramSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { liquidation?: boolean; interest?: boolean; maturity?: boolean; rollover?: boolean }) =>
      patchJson<TelegramInfo>('/telegram/settings', body),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.telegram }),
  });
}

export function useDisconnectTelegram() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => del<TelegramInfo>('/telegram'),
    onSuccess: () => qc.invalidateQueries({ queryKey: qk.telegram }),
  });
}

export function useCancelTelegramLink() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => del<TelegramLinkStatus>('/telegram/link'),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: qk.telegram });
      qc.invalidateQueries({ queryKey: qk.telegramLink });
    },
  });
}
