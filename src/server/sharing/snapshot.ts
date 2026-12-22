/**
 * Builds the shared snapshot. Every field is constructed by name from a typed
 * source: no venue object is spread or copied, so a key, a secret or an
 * account ID a venue adds to its answer can never ride along.
 */
import * as os from 'node:os';
import type { AssetGroup, AssetPerpOpen, CrossexAccount, CrossexPosition, PositionsResponse, Rebate } from '../../../web/src/api/types';
import { deriveAsset, entryAprOf, exclusionQty, perpKey, shortMarksOnly, type Exclusions } from '../../../web/src/panels/assets/assetModel';
import { gateNumber, liquidationLines, liquidationSides, type MarginTiers } from '../../../web/src/lib/liquidation';
import { rememberMarks } from '../../core/marks';
import { parseSymbol } from '../../core/numbers';
import { direction } from '../../core/orders';
import { computeExposure } from '../../core/positions';
import type { AppDeps } from '../app';
import { AssetPrefsFile } from '../assetPrefs';
import { TTL } from '../cache';
import { assetViewBuilderFor, type AssetViewOut, type AssetViewReads } from '../routes/assetView';
import { marginTiersFor } from '../routes/positions';
import { compareVersions, type RemoteVersion } from '../version';
import { wireVenue } from './events';
import type {
  Snapshot,
  SnapshotApp,
  SnapshotBalance,
  SnapshotBoros,
  SnapshotBorosAccount,
  SnapshotDeal,
  SnapshotLiquidation,
  SnapshotLiquidationSide,
  SnapshotPerp,
} from './types';

const BOROS_EXCHANGE = 'BOROS';
/** A read slower than this is left out of the snapshot rather than holding it. */
const READ_TIMEOUT_MS = 20_000;
/** The Positions read pages through every Boros payment on its first run after a
 * start, which takes about a minute, so it gets a wait of its own. The scheduled
 * send can wait out a whole first run inside its 5-minute cycle. */
export const VIEW_TIMEOUT_MS = 120_000;
/** A chat question reads the snapshot before its answer starts, and the page
 * gives up on an answer after 60 s with no data. */
export const CHAT_VIEW_TIMEOUT_MS = 45_000;

export type SnapshotReader = (wallet: string, viewTimeoutMs?: number) => Promise<Snapshot>;

export interface SnapshotInput {
  now: number;
  app: SnapshotApp;
  account: CrossexAccount | null;
  positions: CrossexPosition[] | null;
  tiers: MarginTiers;
  view: AssetViewOut | null;
  exclusions: Exclusions;
  rebate: Rebate | null;
}

const lower = (side: 'LONG' | 'SHORT'): 'long' | 'short' => (side === 'LONG' ? 'long' : 'short');
const isoOfSec = (sec: number | null): string | null => (sec !== null && sec > 0 ? new Date(sec * 1000).toISOString() : null);

function perpsOf(positions: CrossexPosition[], view: AssetViewOut | null): SnapshotPerp[] {
  const opens = new Map((view?.assets ?? []).flatMap((g) => g.perpOpen.map((p) => [p.symbol, p] as const)));
  const out: SnapshotPerp[] = [];
  for (const p of positions) {
    const symbol = typeof p.symbol === 'string' ? p.symbol : '';
    const { exchange, base } = parseSymbol(symbol);
    const qty = gateNumber(p.positionQty);
    if (symbol === '' || exchange === BOROS_EXCHANGE || qty === null || qty === 0) continue;
    const mark = gateNumber(p.markPrice);
    const value = gateNumber(p.positionValue);
    const open = opens.get(symbol);
    out.push({
      symbol,
      coin: base,
      venue: exchange,
      side: lower(direction(p.positionSide, qty)),
      qty: Math.abs(qty),
      notionalUsd: value !== null && value !== 0 ? Math.abs(value) : mark !== null ? Math.abs(qty) * mark : null,
      entryPrice: gateNumber(p.entryPrice),
      markPrice: mark,
      leverage: gateNumber(p.leverage),
      initialMarginUsd: gateNumber(p.initialMargin),
      maintenanceMarginUsd: gateNumber(p.maintenanceMargin),
      upnlUsd: gateNumber(p.upnl),
      takenPnlUsd: open?.held ? open.held.bookedUsd : null,
      fundingUsd: open ? open.fundingUsd : null,
      feesUsd: open ? open.feesUsd : null,
      openedAt: open ? isoOfSec(open.openedAt) : null,
    });
  }
  return out;
}

function liquidationOf(acc: CrossexAccount, positions: CrossexPosition[], tiers: MarginTiers, now: number): SnapshotLiquidation[] {
  const { rows, unknown } = rememberMarks(positions, now);
  const exposure = computeExposure(rows as unknown as Parameters<typeof computeExposure>[0]).map((g) => ({
    ...g,
    legs: g.legs.filter((l) => l.exchange !== BOROS_EXCHANGE),
  }));
  const crossex: PositionsResponse = { positions: rows, exposure };
  const sideOf = (s: { price: number; move: number; exchange: string } | null): SnapshotLiquidationSide | null =>
    s === null ? null : { price: s.price, move: s.move, venue: s.exchange };
  const unpriced = new Set(liquidationLines(acc, crossex, {}, tiers)?.unknown.map((u) => u.base.toUpperCase()));
  const out: SnapshotLiquidation[] = [];
  for (const group of exposure) {
    const legs = group.legs.filter((l) => l.value > 0);
    if (legs.length === 0) continue;
    const sides = liquidationSides(acc, crossex, group.base, tiers);
    const known = sides !== null && !unpriced.has(group.base.toUpperCase()) && !legs.some((l) => unknown.has(l.symbol));
    out.push({
      coin: group.base,
      known,
      down: known ? sideOf(sides.down) : null,
      up: known ? sideOf(sides.up) : null,
    });
  }
  return out;
}

function borosOf(view: AssetViewOut): SnapshotBoros[] {
  return view.assets.flatMap((g) =>
    g.borosOpen.map(
      (b): SnapshotBoros => ({
        marketId: b.marketId,
        coin: g.base,
        venues: b.spreadVenues ? [b.spreadVenues[0], b.spreadVenues[1]] : [b.venue],
        side: lower(b.side),
        maturity: b.maturity,
        collateral: b.collateral,
        size: b.sizeToken,
        notionalUsd: b.notionalUsd,
        entryApr: b.entryApr,
        markApr: b.markApr,
        liquidationApr: b.liquidationApr,
        suggestedLiquidationApr: b.suggestedLiquidationApr,
        marginMode: b.marginMode,
        initialMarginUsd: b.imUsd,
      }),
    ),
  );
}

const COIN = /^[A-Za-z0-9]{1,20}$/;

/** A row with no readable coin or venue names nothing, and the backend
 * refuses the whole snapshot for it, so it is left out. */
function balancesOf(acc: CrossexAccount): SnapshotBalance[] {
  const out: SnapshotBalance[] = [];
  for (const a of Array.isArray(acc.assets) ? acc.assets : []) {
    const coin = typeof a.coin === 'string' ? a.coin.trim() : '';
    const venue = wireVenue(typeof a.exchangeType === 'string' ? a.exchangeType : null);
    if (!COIN.test(coin) || !venue) continue;
    out.push({
      coin,
      venue,
      cash: gateNumber(a.balance),
      equity: gateNumber(a.equity),
      upnl: gateNumber(a.upnl),
      borrowed: gateNumber(a.liability),
    });
  }
  return out;
}

function borosAccountsOf(view: AssetViewOut): SnapshotBorosAccount[] | null {
  if (!view.borosMargin) return null;
  return view.borosMargin.map((m) => ({
    collateral: m.collateral,
    marketId: m.isCross ? null : (m.marketId ?? m.accountMarketId ?? null),
    equity: m.equityToken,
    available: m.availableToken,
    equityUsd: m.equityUsd,
    maintenanceMarginUsd: m.maintMarginUsd,
    healthFactor: m.healthFactor,
  }));
}

/** The deals as the Positions page groups them: each 4-leg unit with its
 * share of every position, under the trader's saved exclusions. */
function dealsOf(view: AssetViewOut, exclusions: Exclusions, rebate: Rebate | null, nowSec: number): { deals: SnapshotDeal[]; perpPairs: SnapshotDeal[] } {
  const deals: SnapshotDeal[] = [];
  const perpPairs: SnapshotDeal[] = [];
  for (const group of view.assets) {
    const derived = deriveAsset(group as unknown as AssetGroup, exclusions, view.sinceSec, nowSec, undefined, rebate);
    for (const pair of derived.pairs) {
      deals.push({
        coin: group.base,
        longVenue: pair.longVenue,
        shortVenue: pair.shortVenue,
        notionalUsd: pair.notionalUsd,
        maturity: pair.soonestMaturitySec,
        fixedApr: pair.lockedAprFwd,
        perps: pair.legs.flatMap((l) =>
          l.kind === 'perp' && l.symbol ? [{ symbol: l.symbol, qty: l.sizeToken, notionalUsd: l.notionalUsd }] : [],
        ),
        boros: pair.legs
          .filter((l): l is typeof l & { marketId: number } => l.kind === 'yu' && typeof l.marketId === 'number')
          .map((l) => ({
            marketId: l.marketId,
            size: l.sizeToken,
            notionalUsd: l.notionalUsd,
            entryApr: l.lockedApr === null ? null : entryAprOf(l.side, l.lockedApr),
          })),
      });
    }
    for (const pair of derived.perpOnly) {
      const held = pair.longYu ?? pair.shortYu;
      perpPairs.push({
        coin: group.base,
        longVenue: pair.longVenue,
        shortVenue: pair.shortVenue,
        notionalUsd: pair.notionalUsd,
        maturity: held?.maturity ?? 0,
        fixedApr: null,
        perps: [pair.long, pair.short].map((p) => ({ symbol: p.symbol, qty: p.sizeBase, notionalUsd: p.notionalUsd })),
        boros: held
          ? [{
              marketId: held.marketId,
              size: held.rowSizeToken,
              notionalUsd: held.notionalUsd,
              entryApr: held.lockedApr === null ? null : entryAprOf(held.side, held.lockedApr),
            }]
          : [],
      });
    }
  }
  return { deals, perpPairs };
}

const perpPairsBySnapshot = new WeakMap<Snapshot, SnapshotDeal[]>();

export const perpPairsOf = (snapshot: Snapshot): SnapshotDeal[] => perpPairsBySnapshot.get(snapshot) ?? [];

const hedgesBySnapshot = new WeakMap<Snapshot, Map<string, number>>();

/** Per symbol, how many coins of a short hedge Boros collateral. */
export const collateralHedgesOf = (snapshot: Snapshot): ReadonlyMap<string, number> => hedgesBySnapshot.get(snapshot) ?? new Map();

function hedgesOf(perps: SnapshotPerp[], exclusions: Exclusions): Map<string, number> {
  const out = new Map<string, number>();
  for (const p of perps) {
    const marked = p.side === 'short' ? exclusionQty(exclusions[perpKey(p.symbol)]) : null;
    if (marked !== null) out.set(p.symbol, Math.min(marked, p.qty));
  }
  return out;
}

/** Null unless every source was read in full: a partial sum would read as a loss. */
function realisedOf(view: AssetViewOut, nowSec: number): number | null {
  const { coverage, interest, convertLoss, sinceSec } = view;
  const whole =
    view.warnings.length === 0 &&
    interest.available &&
    convertLoss.available &&
    coverage.borosTxnsComplete &&
    !coverage.backfilling &&
    Math.max(coverage.settlementsFromSec, coverage.perpClosedFromSec, interest.coversFromSec, convertLoss.coversFromSec) <= sinceSec;
  if (!whole) return null;
  const coins = view.assets.reduce((sum, group) => {
    const { totals } = deriveAsset(group as unknown as AssetGroup, {}, sinceSec, nowSec);
    return sum + totals.pnlUsd - totals.breakdown.perpUpnlUsd;
  }, 0);
  return coins - interest.paidUsd - convertLoss.lossUsd;
}

export function buildSnapshot(input: SnapshotInput): Snapshot {
  const { account, positions, view } = input;
  const nowSec = Math.floor(input.now / 1000);
  let deals: SnapshotDeal[] | null = null;
  let perpPairs: SnapshotDeal[] = [];
  if (view && view.perpAvailable !== false) {
    try {
      ({ deals, perpPairs } = dealsOf(view, shortMarksOnly(input.exclusions, view.assets.flatMap((g) => g.perpOpen) as unknown as AssetPerpOpen[]), input.rebate, nowSec));
    } catch {
      deals = null;
    }
  }
  const perps = positions ? perpsOf(positions, view) : null;
  let liquidation: SnapshotLiquidation[] | null = null;
  if (account && positions) {
    try {
      liquidation = liquidationOf(account, positions, input.tiers, input.now);
    } catch {
      liquidation = null;
    }
  }
  let realisedUsd: number | null = null;
  if (view) {
    try {
      realisedUsd = realisedOf(view, nowSec);
    } catch {
      realisedUsd = null;
    }
  }
  const snapshot: Snapshot = {
    takenAt: new Date(input.now).toISOString(),
    app: {
      version: input.app.version,
      platform: input.app.platform,
      osRelease: input.app.osRelease,
      uptimeSec: input.app.uptimeSec,
      updateAvailable: input.app.updateAvailable,
      latestVersion: input.app.latestVersion,
    },
    deals,
    perps,
    boros: view ? borosOf(view) : null,
    liquidation,
    account: account
      ? {
          equityUsd: gateNumber(account.marginBalance),
          availableMarginUsd: gateNumber(account.availableMargin),
          initialMarginUsd: gateNumber(account.initialMargin),
          maintenanceMarginUsd: gateNumber(account.maintenanceMargin),
        }
      : null,
    balances: account ? balancesOf(account) : null,
    borosAccounts: view ? borosAccountsOf(view) : null,
    pnl: {
      unrealisedUsd: perps && perps.every((p) => p.upnlUsd !== null) ? perps.reduce((sum, p) => sum + (p.upnlUsd ?? 0), 0) : null,
      realisedUsd,
      since: view && realisedUsd !== null ? isoOfSec(view.sinceSec) : null,
    },
  };
  perpPairsBySnapshot.set(snapshot, perpPairs);
  hedgesBySnapshot.set(snapshot, hedgesOf(perps ?? [], input.exclusions));
  return snapshot;
}

/** Resolves to null when the read fails or takes longer than `ms`. */
function within<T>(read: () => Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
    read().then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

interface TimedRead<T> {
  value: T;
  readAt: number;
}

export interface SnapshotReads extends AssetViewReads {
  account: number | null;
  borosLeftOut: number;
}

const readsBySnapshot = new WeakMap<Snapshot, SnapshotReads>();

export const readsOf = (snapshot: Snapshot): SnapshotReads | undefined => readsBySnapshot.get(snapshot);

const oldest = (...times: Array<number | null | undefined>): number | null => {
  const known = times.filter((t): t is number => typeof t === 'number');
  return known.length > 0 ? Math.min(...known) : null;
};

export interface SnapshotSources {
  app: () => SnapshotApp;
  readAccount: () => Promise<TimedRead<CrossexAccount>>;
  readPositions: () => Promise<TimedRead<CrossexPosition[]>>;
  readTiers: (symbols: string[]) => Promise<MarginTiers>;
  readView: (wallet: string) => Promise<AssetViewOut>;
  readExclusions: (wallet: string) => Exclusions;
  readRebate: () => Promise<Rebate | null>;
  now: () => number;
  timeoutMs?: number;
}

export function createSnapshotReader(src: SnapshotSources): SnapshotReader {
  return async (wallet, viewTimeoutMs = VIEW_TIMEOUT_MS) => {
    const ms = src.timeoutMs ?? READ_TIMEOUT_MS;
    const [accountRead, positionsRead, view, rebate] = await Promise.all([
      within(src.readAccount, ms),
      within(src.readPositions, ms),
      within(() => src.readView(wallet), src.timeoutMs ?? viewTimeoutMs),
      within(src.readRebate, ms),
    ]);
    const account = accountRead?.value ?? null;
    const positions = positionsRead?.value ?? null;
    const tiers = positions ? ((await within(() => src.readTiers(positions.map((p) => p.symbol ?? '')), ms)) ?? {}) : {};
    let exclusions: Exclusions = {};
    try {
      exclusions = src.readExclusions(wallet);
    } catch {
      exclusions = {};
    }
    const snapshot = buildSnapshot({ now: src.now(), app: src.app(), account, positions, tiers, view, exclusions, rebate });
    readsBySnapshot.set(snapshot, {
      account: accountRead?.readAt ?? null,
      positions: oldest(positionsRead?.readAt, view?.reads?.positions),
      closedPositions: view?.reads?.closedPositions ?? null,
      fundingWindow: view?.reads?.fundingWindow ?? null,
      feesWindow: view?.reads?.feesWindow ?? null,
      interest: view?.reads?.interest ?? null,
      convertLoss: view?.reads?.convertLoss ?? null,
      borosMarkets: view?.reads?.borosMarkets ?? null,
      borosCollaterals: view?.reads?.borosCollaterals ?? null,
      borosLeftOut: (view?.unpricedZones ?? 0) + (view?.unlistedBoros ?? 0),
    });
    return snapshot;
  };
}

/** The Positions page keys exclusions by wallet and the masked Gate key. */
export function bookKeyOf(wallet: string): string {
  const key = process.env.GATE_API_KEY;
  const masked = key ? `${key.slice(0, 4)}…${key.slice(-4)}` : 'none';
  return `${wallet}|${masked}`.toLowerCase();
}

function legSinceOf(raw: Record<string, number>): Map<number, number> {
  const out = new Map<number, number>();
  for (const [key, sec] of Object.entries(raw)) {
    const id = Number(key.replace(/^boros:/, ''));
    if (Number.isInteger(id) && id > 0 && sec > 0) out.set(id, sec);
  }
  return out;
}

export function snapshotReaderFor(deps: AppDeps, readRebate: () => Promise<Rebate | null>): SnapshotReader {
  const prefs = new AssetPrefsFile(deps.dataDir);
  return createSnapshotReader({
    app: () => {
      const current = deps.updateCheck?.current ?? null;
      const latest = deps.cache.peek<RemoteVersion | null>('version:latest') ?? null;
      return {
        version: current,
        platform: process.platform,
        osRelease: os.release(),
        uptimeSec: Math.floor(process.uptime()),
        updateAvailable: latest && current ? (compareVersions(latest.version, current) ?? 0) > 0 : null,
        latestVersion: latest?.version ?? null,
      };
    },
    readAccount: async () => {
      const { value, readAt } = await deps.cache.get('account', TTL.live, async () => (await deps.getClients().crossEx.getCrossexAccount()).body);
      return { value: value as unknown as CrossexAccount, readAt };
    },
    readPositions: async () => {
      const { value, readAt } = await deps.cache.get('positions', TTL.live, async () => (await deps.getClients().crossEx.listCrossexPositions()).body);
      return { value: value as unknown as CrossexPosition[], readAt };
    },
    readTiers: (symbols) => marginTiersFor(deps.cache, symbols, false),
    readView: (wallet) =>
      assetViewBuilderFor(deps)({
        address: wallet,
        requestedSinceSec: null,
        legSince: legSinceOf(prefs.get(bookKeyOf(wallet)).legSince),
        fresh: false,
      }),
    readExclusions: (wallet) => prefs.get(bookKeyOf(wallet)).exclusions,
    readRebate,
    now: Date.now,
  });
}
