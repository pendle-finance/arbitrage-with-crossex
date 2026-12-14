/**
 * What the terminal sends to the Boros backend while data sharing is on. Every
 * field is named here: the backend stores only the fields it lists, so a key
 * or an account ID has no field to travel in. `null` means the terminal could
 * not read it; `0` and `[]` mean it read none.
 */

export type LegSide = 'long' | 'short';

export interface SnapshotApp {
  version: string | null;
  platform: string;
  osRelease: string;
  uptimeSec: number;
  updateAvailable: boolean | null;
  latestVersion: string | null;
}

export interface SnapshotDeal {
  coin: string;
  longVenue: string;
  shortVenue: string;
  notionalUsd: number;
  maturity: number;
  fixedApr: number | null;
  perps: Array<{ symbol: string; qty: number; notionalUsd: number }>;
  boros: Array<{ marketId: number; size: number; notionalUsd: number; entryApr: number | null }>;
}

export interface SnapshotPerp {
  symbol: string;
  coin: string;
  venue: string;
  side: LegSide;
  qty: number;
  notionalUsd: number;
  entryPrice: number | null;
  markPrice: number | null;
  leverage: number | null;
  initialMarginUsd: number | null;
  maintenanceMarginUsd: number | null;
  upnlUsd: number | null;
  fundingUsd: number | null;
  feesUsd: number | null;
  openedAt: string | null;
}

export interface SnapshotBoros {
  marketId: number;
  coin: string;
  venues: string[];
  side: LegSide;
  maturity: number;
  collateral: string;
  size: number;
  notionalUsd: number;
  entryApr: number | null;
  markApr: number;
  liquidationApr: number | null;
  suggestedLiquidationApr: number | null;
  marginMode: 'cross' | 'isolated';
  initialMarginUsd: number;
}

export interface SnapshotLiquidationSide {
  price: number;
  move: number;
  venue: string;
}

export interface SnapshotLiquidation {
  coin: string;
  known: boolean;
  down: SnapshotLiquidationSide | null;
  up: SnapshotLiquidationSide | null;
}

export interface SnapshotAccount {
  equityUsd: number | null;
  availableMarginUsd: number | null;
  initialMarginUsd: number | null;
  maintenanceMarginUsd: number | null;
}

export interface SnapshotBalance {
  coin: string;
  venue: string;
  cash: number | null;
  equity: number | null;
  upnl: number | null;
  borrowed: number | null;
}

export interface SnapshotBorosAccount {
  collateral: string;
  marketId: number | null;
  equity: number;
  available: number;
  equityUsd: number | null;
  maintenanceMarginUsd: number | null;
  healthFactor: number | null;
}

export interface SnapshotPnl {
  unrealisedUsd: number | null;
  realisedUsd: number | null;
  since: string | null;
}

export interface Snapshot {
  takenAt: string;
  app: SnapshotApp;
  deals: SnapshotDeal[] | null;
  perps: SnapshotPerp[] | null;
  boros: SnapshotBoros[] | null;
  liquidation: SnapshotLiquidation[] | null;
  account: SnapshotAccount | null;
  balances: SnapshotBalance[] | null;
  borosAccounts: SnapshotBorosAccount[] | null;
  pnl: SnapshotPnl;
}

export interface EventLeg {
  kind: 'perp' | 'boros';
  venue: string | null;
  side: LegSide | null;
  notionalUsd: number | null;
  marketId: number | null;
  maturity: number | null;
}

export interface EventExecution {
  slippageBp: number | null;
  feesUsd: number | null;
  makerFillRate: number | null;
  makerRejects: number;
  hedgeRejectStreak: number;
  unhedgedSec: number | null;
  durationSec: number | null;
}

/** What a deal, job or Boros send was. */
export type ActionKind =
  | 'open'
  | 'close'
  | 'roll'
  | 'twap'
  | 'rebalance'
  | 'realize'
  | 'clear-debt'
  | 'delever'
  | 'transfer';

export type ActionStatus = 'started' | 'resumed' | 'halted' | 'done' | 'partial' | 'failed' | 'abandoned';

interface EventBase {
  /** Made by the terminal, unique per wallet, so a batch sent twice is stored once. */
  id: string;
  at: string;
}

export type SharingEvent =
  | (EventBase & {
      type: 'opportunity-viewed';
      coin: string;
      longVenue: string;
      shortVenue: string;
      maturity: number | null;
      capitalUsd: number | null;
      fixedApr: number | null;
    })
  | (EventBase & { type: 'contact-clicked' })
  | (EventBase & {
      type: 'preview';
      action: 'open' | 'close';
      runId: string | null;
      coin: string | null;
      legs: EventLeg[];
      sizeUsd: number | null;
      slippageBp: number | null;
      feesUsd: number | null;
      fixedApr: number | null;
    })
  | (EventBase & {
      type: 'action';
      action: ActionKind;
      status: ActionStatus;
      runId: string | null;
      mode: 'maker' | 'taker' | null;
      coin: string | null;
      legs: EventLeg[];
      from: string | null;
      to: string | null;
      sizeUsd: number | null;
      filledUsd: number | null;
      reasonCode: string | null;
      reason: string | null;
      execution: EventExecution | null;
    })
  | (EventBase & {
      type: 'error';
      source: 'gate' | 'boros' | 'terminal';
      venue: string | null;
      coin: string | null;
      runId: string | null;
      reasonCode: string | null;
      reason: string | null;
    })
  | (EventBase & { type: 'alert'; level: 'info' | 'warn' | 'error'; runId: string | null; message: string });

export type EventType = SharingEvent['type'];
