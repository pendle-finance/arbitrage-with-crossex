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

export interface SnapshotPnl {
  /** The perps' uPnL summed; null when any perp's is unknown. Boros
   * positions carry their own numbers in `boros`. */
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

interface EventBase {
  /** Made by the terminal, unique per wallet, so a batch sent twice is stored once. */
  id: string;
  /** Server time the event happened or was seen. */
  at: string;
  /** Stamped by the queue on every event: the app's version, this server
   * run's id (new at each start) and the shape version of these fields. */
  appVersion?: string | null;
  sessionId?: string;
  schemaVersion?: number;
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
      action: 'open' | 'close' | 'roll';
      runId: string | null;
      coin: string | null;
      legs: EventLeg[];
      sizeUsd: number | null;
      /** As in `EventExecution`, from the quote's estimated fill. */
      priceSlippageBp?: number | null;
      aprSlippageBp?: number | null;
      estimatedFeesUsd: number | null;
      fixedApr: number | null;
    })
  | (EventBase & {
      type: 'action';
      /** An action kind; a run command names the command (`resume`, `abandon`, ...). */
      action: SubmitAction;
      status: ActionStatus;
      runId: string | null;
      mode: 'maker' | 'taker' | null;
      coin: string | null;
      legs: EventLeg[];
      from: string | null;
      to: string | null;
      sizeUsd: number | null;
      /** The USD value of the largest leg fill: max over legs of filled size
       * times its fill price. Read `unhedgedSize` and each leg's `filledSize`
       * for a hedge that filled less. Null while any sent leg's fill is unknown. */
      filledUsd: number | null;
      /** A pair, Boros pair or Delever: the filled size one leg holds over the
       * other, in the coin (Boros: the market's size units). */
      unhedgedSize?: number | null;
      reasonCode: string | null;
      reason: string | null;
      execution: EventExecution | null;
      /** The `submit` event of the press that led here: for a run's events,
       * the press that started the run. */
      submitId?: string | null;
      /** A run's event: the command press (pause, cancel, stop, ...) that
       * caused this change, when the latest send on the run was one. */
      causeSubmitId?: string | null;
      /** A Boros send answered from an earlier send with the same key: its fills are already counted there. */
      replayed?: true;
      /** A run command's route, command and HTTP status. */
      route?: string;
      command?: string | null;
      httpStatus?: number;
    })
  | (EventBase & {
      type: 'error';
      source: 'gate' | 'boros' | 'terminal';
      venue: string | null;
      coin: string | null;
      runId: string | null;
      reasonCode: string | null;
      reason: string | null;
      submitId?: string | null;
      causeSubmitId?: string | null;
    })
  | (EventBase & {
      type: 'submit';
      action: SubmitAction;
      /** Which control was pressed, e.g. `boros-pair`. */
      button: string;
      coin: string | null;
      legs: EventLeg[];
      /** Every number the confirm screen showed at the press. A `pct` or
       * `apr` value is a fraction: 0.05 is 5%. */
      shown: Array<{ key: string; value: number | null; unit: ShownUnit | null }>;
      /** The choices in force at the press. */
      options: Array<{ key: string; value: string | number }>;
      warnings: string[];
      /** The page's clock at the press; `at` is when the server got it. */
      pressedAt: string | null;
    })
  | (EventBase & {
      type: 'blocked';
      /** Which control, e.g. `pair-ticket`. */
      button: string;
      /** `press`: a press on a control a blocker held off. `send`: the page
       * refused the send before any request. `simulate`: a quote failed on an open ticket. */
      stage: BlockedStage;
      code: string | null;
      message: string | null;
      coin: string | null;
      marginRequired: number | null;
      availableMargin: number | null;
      acknowledged: boolean | null;
      pressedAt: string | null;
    })
  | (EventBase & {
      type: 'order-attempt';
      runId: string;
      pairId: string;
      leg: 'A' | 'B';
      /** The order's number on its leg: 1 is the first. */
      seq: number;
      kind: 'maker' | 'taker';
      orderSide: OrderSide;
      symbol: string | null;
      requestedQty: number | null;
      filledQty: number | null;
      avgPrice: number | null;
      limitPrice: number | null;
      /** How the order ended, e.g. `filled`, `poc-reject`, `rejected:<venue label>` (masked). */
      closeReason: string | null;
      venueReason: string | null;
      /** Leg A filled minus leg B filled over the pair's orders resolved so far, in the coin. */
      hedgeGap: number | null;
      /** Orders of this pair left out of this read past the cap; set on the last one sent. */
      skipped?: number;
    })
  | (EventBase & {
      type: 'app';
      /** `started` at each server start; `updated` when the version differs from the last start's. */
      change: 'started' | 'updated';
      version: string | null;
      fromVersion?: string | null;
      platform?: string;
      /** Seconds since the previous server start on this data dir; null on the first. */
      gapSec: number | null;
    })
  | (EventBase & {
      type: 'execution-reconciled';
      /** `matched`: every leg's fills were found. `unmatched`: `reason` says
       * why: fills still missing after the last try, `ambiguous` (two fills each
       * fit a leg), `read-budget`, `rate-limited`, `read-failed` or `too-many-pending`. */
      status: 'matched' | 'unmatched';
      reason: string | null;
      /** The outcome event this follows; it is never changed. */
      outcomeId: string;
      submitId: string | null;
      runId: string | null;
      /** One per leg the venue's fill history holds: sizes in the coin (Boros:
       * the market's size units), fees and PnL in USD at the fill. */
      legs: Array<{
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
      }>;
      actualFeesUsd: number | null;
      reconciledAt: string;
      tries: number;
    })
  | (EventBase & { type: 'alert'; level: 'info' | 'warn' | 'error'; runId: string | null; message: string });

export type EventType = SharingEvent['type'];
