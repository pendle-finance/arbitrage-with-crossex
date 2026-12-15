/**
 * What the terminal sends to the Boros backend while data sharing is on. The
 * snapshot has a shape the backend checks. Events are loose: the backend
 * checks only `id`, `at`, `type` and 16 KB per event, and stores the rest as
 * sent. So the terminal alone keeps keys, addresses, account ids and raw
 * request bodies out: only the fields named here may be built, and free text
 * goes through `maskFreeText`. `null` means the terminal could not read it;
 * `0` and `[]` mean it read none.
 */

import type { BlockedStage, ShownUnit, SubmitAction } from '../../../web/src/api/sharing';

export type { BlockedStage, ShownUnit, SubmitAction };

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
  /** Null when Gate sent neither the position value nor a mark. */
  notionalUsd: number | null;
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

/** What closes on one perp already took, in full or in part. A reopen starts a
 * new entry price, so this PnL is no longer in the open position's uPnL. */
export interface SnapshotClosedPerp {
  symbol: string;
  coin: string;
  venue: string;
  /** Price PnL only, before fees and funding. */
  pricePnlUsd: number;
}

export interface SnapshotPnl {
  /** The perps' uPnL summed; null when any perp's is unknown. Boros
   * positions carry their own numbers in `boros`. */
  unrealisedUsd: number | null;
  /** The Positions page's total PnL without the open perps' uPnL, over the whole
   * book: closed perps, perp funding and Boros payments, after fees. Null while
   * any part of that history is missing. */
  realisedUsd: number | null;
  /** The start of the history both figures cover; null when it is not bounded. */
  since: string | null;
  /** Null when the closed positions could not be read. */
  closedPerps: SnapshotClosedPerp[] | null;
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

/** The side an order takes. A Boros order that goes long on the rate is a buy. */
export type OrderSide = 'buy' | 'sell';

/** A leg as a screen showed it or a send reported it. Perp sizes are in the
 * coin; Boros sizes in the market's own size units. Every APR and percent in
 * an event is a fraction: 0.05 is 5%. */
export interface EventLeg {
  kind: 'perp' | 'boros';
  venue: string | null;
  /** The position the leg opens or closes: closing a long perp is `long`. */
  positionSide: LegSide | null;
  /** The side the order takes, when known: closing a long perp is `sell`. */
  orderSide?: OrderSide | null;
  notionalUsd: number | null;
  marketId: number | null;
  maturity: number | null;
  symbol?: string | null;
  size?: number | null;
  filledSize?: number | null;
  /** Perp price shown, or the limit. */
  price?: number | null;
  avgPrice?: number | null;
  /** Boros APR shown, or the limit. */
  apr?: number | null;
  avgApr?: number | null;
  /** The quote's fee estimate for this leg. Never a fill's fee. */
  estimatedFeesUsd?: number | null;
  /** The fee the venue reported for this leg's fills; null when no fill reports one. */
  actualFeesUsd?: number | null;
  reduceOnly?: boolean | null;
}

/**
 * How a run or send executed. One definition per field:
 * - `priceSlippageBp` (perp): the worst leg's adverse distance of its average
 *   fill from its reference price, in bp of the price. A deal's reference is
 *   the price its first maker order rested at; a leg with no reference is
 *   left out, so a deal that started as taker reads null.
 * - `aprSlippageBp` (Boros): the worst leg's adverse distance of its fill APR
 *   from the quoted APR, in bp of APR (0.0001 APR is 1 bp).
 * - `actualFeesUsd`: the sum of the sent legs' `actualFeesUsd`; null unless
 *   every sent leg reports one.
 */
export interface EventExecution {
  priceSlippageBp?: number | null;
  aprSlippageBp?: number | null;
  actualFeesUsd: number | null;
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

/** `unknown`: the send was answered but the answer says nothing of the fill.
 * `accepted`: a run command the route took; what it did shows in later events. */
export type ActionStatus = 'started' | 'resumed' | 'halted' | 'done' | 'partial' | 'failed' | 'abandoned' | 'unknown' | 'accepted';

export const SCHEMA_VERSION = 2;

/**
 * An event: the envelope the backend checks, then the terminal's own fields,
 * flat. The fields each event type carries are listed in the contract and set
 * by its builder; only the ones code here reads have a type below.
 */
export interface SharingEvent {
  /** Made by the terminal, unique per wallet, so a batch sent twice is stored once. */
  id: string;
  /** Server time the event happened or was seen. */
  at: string;
  type: string;
  /** Stamped by the queue on every event: the app's version, this server
   * run's id (new at each start) and the shape version of these fields. */
  appVersion?: string | null;
  sessionId?: string;
  schemaVersion?: number;
  [field: string]: unknown;
}

/** An outcome: a deal, job or Boros send's status, as reconcile reads it. */
export interface ActionEvent extends SharingEvent {
  type: 'action';
  /** An action kind; a run command names the command (`resume`, `abandon`, ...). */
  action: SubmitAction;
  status: ActionStatus;
  runId: string | null;
  legs: EventLeg[];
  execution?: EventExecution | null;
  /** The `submit` event of the press that led here: for a run's events,
   * the press that started the run. A run's event also carries
   * `causeSubmitId`, the command press behind the change. */
  submitId?: string | null;
  /** Answered from an earlier send with the same key: its fills are counted there. */
  replayed?: true;
  /** A route's own answer to a pressed send or command. */
  httpStatus?: number;
}

/** One perp order of a run, as the per-run cap reads it. */
export interface OrderAttemptEvent extends SharingEvent {
  type: 'order-attempt';
  runId: string;
  /** Orders of this run left out of this read past the cap; set on the last one sent. */
  skipped?: number;
}

/** One leg of an `execution-reconciled` event: sizes in the coin (Boros: the
 * market's size units), fees and PnL in USD at the fill. */
export interface ReconciledLeg {
  kind: 'perp' | 'boros';
  venue: string | null;
  symbol?: string | null;
  marketId?: number | null;
  orderSide: OrderSide | null;
  filledSize: number;
  avgPrice?: number | null;
  avgApr?: number | null;
  actualFeesUsd: number | null;
  realizedPnlUsd: number | null;
  maker: boolean | 'mixed' | null;
  fills: number;
  /** Boros: the chain transactions that carried the fills, the first 20. */
  txHashes?: string[];
}
