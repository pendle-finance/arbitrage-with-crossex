/**
 * Hand-mirrored API contract for the Arbitrage with CrossEx backend
 * (Fastify on http://localhost:6688, proxied at /api).
 *
 * Monitoring route shapes mirror what the backend serializes from gate-api +
 * src/core/positions.ts. Trading types (ActionInput, deals) are copied
 * faithfully from src/core/actions.ts + src/core/errors.ts for the trading UI.
 *
 * Conventions:
 * - All Gate numerics are decimal STRINGS (qty, prices, balances, rates).
 * - Exposure groups are the one exception: they are computed server-side by
 *   core/positions.ts `computeExposure`, whose output uses plain NUMBERS.
 * - Margin rates are ratios (0..1); Gate returns a large sentinel (>= 9) when
 *   there are no positions — render "—" instead of a nonsensical percentage.
 * - createTime / create_time epoch units may be seconds OR milliseconds; use
 *   `toDate()` from lib/fmt.ts (value < 1e12 ⇒ seconds).
 */

// ---------------------------------------------------------------------------
// Envelope
// ---------------------------------------------------------------------------

import type { MarginTiers } from '../lib/liquidation';

export interface ApiMeta {
  ts: number;
  stale?: boolean;
}

/** Mirror of src/core/errors.ts ErrorCategory. */
export type ErrorCategory =
  | 'auth'
  | 'not-configured'
  | 'insufficient-margin'
  | 'size-too-small'
  | 'size-too-large'
  | 'price-limit'
  | 'post-only-would-cross'
  | 'leverage'
  | 'reduce-only-violation'
  | 'rate-limited'
  | 'symbol-invalid'
  | 'venue-rejected'
  | 'order-allowance'
  | 'validation'
  | 'network'
  | 'unknown';

/** Mirror of src/core/errors.ts ClassifiedError (the envelope's error shape). */
export interface ClassifiedError {
  category: ErrorCategory;
  label?: string;
  message: string;
  httpStatus?: number;
  retryable: boolean;
  hint?: string;
}

export type Envelope<T> =
  | { ok: true; data: T; meta: ApiMeta }
  | { ok: false; error: ClassifiedError };

// ---------------------------------------------------------------------------
// GET /api/credentials  (PUT /api/credentials { key, secret } ships later)
// ---------------------------------------------------------------------------

export interface CredentialsInfo {
  configured: boolean;
  keyMasked: string | null;
}

export interface CredentialsInput {
  key: string;
  secret: string;
}

// ---------------------------------------------------------------------------
// GET /api/disclaimer  (POST /api/disclaimer/accept { version })
// ---------------------------------------------------------------------------

export interface DisclaimerStatus {
  /** The disclaimer version this build ships. */
  version: string;
  /** True once the CURRENT version has been accepted (a stale acceptance is false). */
  accepted: boolean;
  /** The version the user last accepted, or null if never. */
  acceptedVersion: string | null;
}

/** GET /api/version — the server-side GitHub update check (silent on failure:
 * every error collapses to updateAvailable false). */
export interface UpdateStatus {
  /** The running copy's version (null = local version.json unreadable). */
  current: string | null;
  /** What the installer recorded about this tree; null in a source checkout. */
  install: {
    repo: string | null;
    requestedRef: string | null;
    commit: string | null;
    source: string | null;
    installedAt: string | null;
  } | null;
  /** The latest published version (null = remote unreadable / check disabled). */
  latest: string | null;
  latestCommit: string | null;
  updateAvailable: boolean;
  /** The latest version's feature list — only when updateAvailable. */
  highlights: string[];
  /** False when this copy never reads GitHub (UPDATE_CHECK=0 or no local version). */
  checkOn: boolean;
  /** Only on `?fresh=1`: the read ran, failed (the last good answer stands),
   * or was skipped because one ran in the last 5 minutes. */
  freshRead: 'ok' | 'failed' | 'skipped' | null;
}

// ---------------------------------------------------------------------------
// GET /api/account
// ---------------------------------------------------------------------------

export interface CrossexAsset {
  coin: string;
  exchangeType: string;
  balance: string;
  equity: string;
  availableBalance: string;
  upnl: string;
  liability: string;
}

export interface CrossexAccount {
  marginBalance: string;
  availableMargin: string;
  initialMargin: string;
  maintenanceMargin: string;
  /** Ratio (0..1); values >= 9 are a "no positions" sentinel → render "—". */
  initialMarginRate: string;
  /** Ratio (0..1); values >= 9 are a "no positions" sentinel → render "—". */
  maintenanceMarginRate: string;
  accountMode: string;
  positionMode: string;
  assets: CrossexAsset[];
}

// ---------------------------------------------------------------------------
// GET /api/rebalance · POST /api/rebalance · POST /api/rebalance/:id/{resume,abandon}
// ---------------------------------------------------------------------------

export type Pool = 'CROSSEX' | 'HYPERLIQUID' | 'LIGHTER';

export interface RebalanceBucket {
  coin: string;
  venue: string;
  cash: number;
  upnl: number;
  equity: number;
  borrow: number;
  imHeldUsd: number;
  mmHeldUsd: number;
  /** All time, or as far back as Gate's history reaches (2025-01-01). */
  interestPaidUsd: number;
  interestPerDayUsd: number;
  ratePerYear: number | null;
}

export type RouteName = 'mix' | 'loop' | 'convert';

/** What a rebalance plan is for. See `Goal` in src/core/rebalance/plan.ts. */
export type Goal =
  | { kind: 'even' }
  | { kind: 'repay' }
  | { kind: 'custom'; from: Pool; to: Pool; amount: number };
export type GoalKind = Goal['kind'];

export interface WalletTarget {
  coin: string;
  venue: string;
  equity: number;
}

export type GateAccount = 'SPOT' | 'CROSSEX' | 'CROSSEX_GATE' | 'CROSSEX_HYPERLIQUID' | 'CROSSEX_LIGHTER';

export type TransferCoin = 'USDT' | 'USDC';

export interface WalletAfter {
  coin: string;
  venue: string;
  cash: number;
  equity: number;
}

export interface WalletShare {
  coin: string;
  venue: string;
  notionalUsd: number;
  share: number;
}

export interface PlannedStep {
  round: number | null;
  kind: 'round' | 'convert';
  buy: number;
  move: number;
  arrives: number;
  borrowLeft: number;
  seconds: number;
  from: Pool;
  to: Pool;
}

export interface RoutePlan {
  available: boolean;
  reason: string | null;
  /** Fees plus price impact. */
  costUsd: number;
  /** The part of costUsd that is price impact (USDC above or below $1, book
   * depth), not a fee. Absent on older servers. */
  priceImpactUsd?: number;
  /** What a USDC price on the route's side of $1 earns; costUsd leaves it out. */
  priceGainUsd?: number;
  seconds: number;
  rounds: number;
  oneMoreRoundCostUsd: number | null;
  marginFreedUsd: number;
  savesPerDayUsd: number;
  after: WalletAfter[];
  steps: PlannedStep[];
  idleSale?: { usdc: number; at: number } | null;
}

export type PerpSide = 'LONG' | 'SHORT';

export interface RealizeConvert {
  amount: number;
  count: number;
  feeUsd: number;
}

export interface RealizeMargin {
  at: 'before' | 'gap';
  amount: number;
  firstQty: number;
  impactUsd?: number;
  impactBp?: number;
  closeWalkUsd?: number;
  reopenWalkUsd?: number;
}

export interface RealizeLeg {
  pool: Pool;
  symbol: string;
  exchange: string;
  base: string;
  side: PerpSide;
  positionQty: number;
  qty: number;
  realizedUsd: number;
  convert: RealizeConvert | null;
  margin?: RealizeMargin | null;
  closeFeeUsd: number;
  closeMakerFeeUsd?: number;
  reopenFeeUsd: number;
  closeImpactUsd: number;
  reopenImpactUsd: number;
  impactBp: number;
  driftUsd?: number;
}

export type RealizeExec = 'maker' | 'market';

export type RealizeRefusalReason = 'no-fee-rate' | 'no-margin' | 'past-book' | 'over-cap';

export interface RealizeRefusal {
  reason: RealizeRefusalReason;
  bp: number | null;
  capUsd?: number;
  margin?: { requiredUsd: number; availableUsd: number };
}

export interface RealizeEstimate {
  feeUsd: number;
  impactUsd: number;
  totalUsd: number;
}

export interface RealizePlan {
  legs: RealizeLeg[];
  refused: RealizeRefusal | null;
  estimates?: { maker: RealizeEstimate; market: RealizeEstimate };
}

export interface SliceOption {
  sizeUsd: number;
  custom: boolean;
  whole: boolean;
  count: number;
  impactBp: number;
  impactUsd: number;
  reopenImpactUsd: number;
  pastBook: boolean;
  notHedgedMaxQty: number;
  notHedgedMaxUsd: number;
  seconds: { maker: number; market: number };
}

/** An exchange with a winning leg: a realize closes on one at a time. */
export interface RealizeAccount {
  exchange: string;
  pool: Pool;
  upnlUsd: number;
}

export interface RealizeTab {
  exchange: string;
  pool: Pool;
  pools: Pool[];
  accounts: RealizeAccount[];
  clearDebt: RealizePlan | null;
  all: RealizePlan | null;
  custom: RealizePlan | null;
  slices: Record<'clearDebt' | 'all' | 'custom', SliceOption | null>;
  twapDefault: Record<'clearDebt' | 'all' | 'custom', TwapDefault>;
  transfers: Record<'clearDebt' | 'all' | 'custom', RealizeTransfer | null>;
}

export interface RealizeTransfer {
  recommended: RouteName | null;
  routes: Partial<Record<RouteName, { costUsd: number; priceGainUsd?: number; moveUsd: number }>>;
}

export interface RealizeTwap extends TwapPlanPreview {
  price: number;
  legs: { symbol: string; slices: number; plan: TwapPlanView | null }[];
  estimates: { maker: RealizeEstimate; market: RealizeEstimate } | null;
}

export interface RealizeTwapTargets {
  clearDebt: RealizeTwap | null;
  all: RealizeTwap | null;
  custom: RealizeTwap | null;
}

export interface ProfitStop {
  symbol: string;
  exchange: string;
  base: string;
  side: PerpSide;
  entry: number;
  mark: number;
  closedQty: number;
  plannedQty: number;
  at: number;
}

/** Every cost here counts the expected price gain; below 0 is a gain. */
export interface FullPlan {
  costUsd: number;
  days: number | null;
  clearsBorrow: boolean;
  needsRealize: boolean;
  moveCostUsd: number;
  realizeCostUsd: number;
  interestPerMonthUsd: number;
  refused: RealizeRefusal | null;
  /** The route the plan moves the cash by: the best one. */
  route?: RouteName;
  /** The same realize, then each route on its own. */
  routes?: Partial<Record<RouteName, { costUsd: number; debtLeftUsd: number; days: number | null }>>;
}

export interface ImUsedRow {
  account: Pool;
  pct: number;
}

export interface DeleverRequest {
  perps: { symbol: string; qty: number }[];
  boros: { marketId: number; size: number }[];
  exec: RealizeExec;
  twap?: {
    durationSec?: number;
    intervalSec?: number;
    slices?: number;
    sliceQty?: string;
    takerAfterSec?: number | null;
    repegBehindBp?: number | null;
  };
}

export interface DeleverEstimate {
  feePerpsUsd: number;
  feeBorosUsd: number;
  impactUsd: number;
  impactBorosUsd?: number;
  totalUsd: number;
}

export interface DeleverPlan {
  legs: { symbol: string; exchange: string; base: string; side: PerpSide; before: number; after: number; closeQty: number; closeAll?: boolean }[];
  boros: { marketId: number; before: number; after: number; closeSize: number; name?: string | null }[];
  imUsed: { account: Pool; before: number; after: number }[];
  makerLeg: 0 | 1;
  sliceOptions: SliceOption[];
  defaultSliceUsd: number;
  estimates: { maker: DeleverEstimate; market: DeleverEstimate };
  notHedgedMaxQty: number;
  notHedgedMaxUsd: number;
  refused: { reason: 'below-min'; venue: string; minQty: number; coin: string } | { reason: 'same-side'; coin: string } | null;
  twap?: (TwapPlanPreview & { price: number }) | null;
  priceImpact?: PriceImpactPreview | null;
  twapDefault?: TwapDefault | null;
  borosCloses?: number;
  borosGasUsd?: number | null;
}

export type RebalanceFixAction = 'market' | 'limit' | 'boros-retry' | 'add-back' | 'unwind';

export type HaltKind = 'margin' | 'not-hedged' | 'boros' | 'restart' | 'other';

export type JobHaltKind =
  | 'refused'
  | 'hedge-margin'
  | 'sleep'
  | 'restart'
  | 'error'
  | 'boros'
  | 'capped-rest'
  | 'margin'
  | 'not-hedged'
  | 'other';

export interface TwapPlanView {
  slices: number;
  sliceQty: string;
  lastQty: string;
  intervalSec: number;
  durationSec: number;
  takerAfterSec: number;
}

export interface TwapRefusalView {
  field: 'duration' | 'interval' | 'sliceSize';
  text: string;
  fix: { label: string; patch: { durationSec?: number; intervalSec?: number; sliceQty?: string } } | null;
}

export interface TwapView {
  singleClose?: boolean;
  maxCloseSpread?: number;
  spreadWait?: { qty: string; spread: number | null };
  slice: number;
  of: number;
  nextAt: number | null;
  durationSec: number;
  intervalSec: number;
  startedAt: number;
  carryQty: string;
  behindQty: string;
  makerLeg: 'a' | 'b';
  repegBehindBp: number | null;
  takerAfterSec: number | null;
}

export interface TwapChildView {
  id: string;
  mode: DealMode;
  slice: number;
  makerLeg: 'a' | 'b';
  side: Side;
  restPrice: string | null;
  bestPrice: string | null;
  behindPct: number | null;
  repegRefused: { kind: string; at: number } | null;
}

export interface RunLegView {
  name: string;
  exchange: string;
  symbol: string;
  reduceOnly: boolean;
  side: PerpSide;
  filledQty: string;
  plannedQty: string;
  avgPrice: string | null;
  beforeQty?: string;
  nowQty?: string;
}

export interface TwapBorosView {
  refused: boolean;
  slice: number;
  leftYu: number;
  beforeYu: number;
  nowYu: number;
}

export interface RunOrderView {
  venue: string;
  leg: 'A' | 'B';
  kind: 'maker' | 'taker';
  slice: number | null;
  price: string | null;
  qty: string;
  filledQty: string;
  state: DealOrderState;
  createdAt: number;
}

export interface MakerLegPreview {
  auto: 'a' | 'b';
  why: 'fees' | 'book';
}

export interface TwapSpan {
  durationSec: number;
  intervalSec: number;
}

export interface TwapDefault {
  on: boolean;
  onBy?: Record<'maker' | 'market', boolean>;
  maker: TwapSpan;
  market: TwapSpan;
}

export interface PriceImpactPreview {
  whole: number | null;
  sliced: number;
  slicedLegs: number[];
}

export interface TwapPlanPreview {
  plan: TwapPlanView | null;
  refusal: TwapRefusalView | null;
}

export interface EvenPlan {
  goal: Goal;
  /** Nothing to do for this goal. */
  balanced: boolean;
  /** No open legs. Only the `even` goal has nothing to do because of it. */
  noLegs: boolean;
  moves: number;
  /** What the goal still wants after the plan, when cash or margin capped it. */
  shortOfEven: number;
  roundCap: number;
  split: WalletShare[];
  /** Equity per pool the goal aims at, before fees. */
  targets: WalletTarget[];
  routes: { mix: RoutePlan | null; loop: RoutePlan | null; convert: RoutePlan };
  recommended: RouteName | null;
  realize?: RealizePlan | null;
  customMaxUsd?: number | null;
  customMinUsd?: number;
}

export interface RebalanceStep {
  name: string;
  text: string | null;
  quoteId: string | null;
  venueId: string | null;
  qty: number | null;
  attempt: number;
  status: 'pending' | 'running' | 'done';
  startedAt: number | null;
  doneAt: number | null;
  round: number | null;
  planned: number | null;
  arrives: number | null;
  borrowLeft: number | null;
  from: Pool;
  to: Pool;
  cashBefore?: number;
  sentAt?: number;
  perp?: { symbol: string; exchange: string; side: 'BUY' | 'SELL'; reduceOnly: boolean } | null;
  nextTryAt?: number | null;
  retry?: { reason: 'margin'; convertAmount: number } | null;
  phase?: 'realize' | 'route';
  addBack?: { qty: number; legs: { symbol: string; filled: number }[] } | null;
}

export interface RealizeJobLeg {
  symbol: string;
  base: string;
  exchange: string;
  pool: Pool;
  side: PerpSide;
  positionQty: number;
  qty: number;
  filledQty: number;
  realizedUsd: number;
  closeFeeUsd?: number;
  reopenFeeUsd?: number;
  closeImpactUsd?: number;
  reopenImpactUsd?: number;
  convert?: { amount: number; feeUsd: number } | null;
  hedge?: string | null;
  margin?: RealizeMargin | null;
}

export interface RebalanceJob {
  id: string;
  goal: GoalKind;
  route: RouteName;
  amount: number;
  costUsd: number | null;
  target: WalletAfter[] | null;
  status: 'running' | 'halted' | 'done' | 'abandoned';
  stepIndex: number;
  steps: RebalanceStep[];
  fundsAt: 'CROSSEX' | 'GATE' | 'SPOT' | 'HYPERLIQUID' | 'LIGHTER';
  haltReason: string | null;
  createdAt: number;
  updatedAt: number;
  inTransit: { coin: 'USDC'; qty: number; at: 'SPOT' | 'MOVING' } | null;
  realize?: { legs: RealizeJobLeg[]; costUsd?: number } | null;
  before?: RebalanceBefore | null;
  routeImpactUsd?: number;
  priceGainUsd?: number;
  openGaps?: RebalanceOpenGap[];
  kind?: 'move' | 'realize' | 'delever';
  exec?: RealizeExec;
  maker?: { takerAfterSec: number | null; repegBehindBp: number | null } | null;
  slice?: { index: number; count: number; sizeUsd: number; qty?: number } | null;
  notHedgedQty?: number;
  follow?: { symbol: string; exchange: string; side: 'BUY' | 'SELL'; qty: number; reduceOnly: boolean } | null;
  unwindTarget?: { symbol: string; exchange: string; side: 'BUY' | 'SELL'; qty: number; reduceOnly: boolean } | null;
  borosGapYu?: number;
  borosLeftYu?: number;
  feeSoFarUsd?: number;
  borosFeeUsd?: number;
  estimate?: RealizeEstimate | null;
  pauseRequested?: boolean;
  paused?: boolean;
  delever?: {
    pct: number;
    legs: { symbol: string; exchange: string; base: string; side: PerpSide; before: number; after: number; closeAll?: boolean }[];
    boros: { marketId: number; before: number; after: number; closed: number }[];
  } | null;
  imUsedNow?: ImUsedRow[] | null;
  imUsedEnd?: ImUsedRow[] | null;
  imUsedStart?: ImUsedRow[] | null;
  totalCostUsd?: number | null;
  priceCostUsd?: number;
  leftUsd?: number;
  haltKind?: JobHaltKind | null;
  sizeRefusal?: { slice: number; venue: string; limit: string; bound: 'min' | 'max'; wholeRest: boolean } | null;
  sleptFrom?: number | null;
  sleptTo?: number | null;
  profitStops?: ProfitStop[];
  then?: RebalanceThen | null;
  routeCostUsd?: number;
  twap?: TwapView | null;
  child?: TwapChildView | null;
  legs?: RunLegView[];
  fees?: { readUsd: number; estUsd: number; totalUsd: number; est: boolean };
  slippage?: { pct: number; usd: number } | null;
  orders?: RunOrderView[];
  boros?: TwapBorosView | null;
}

/** The transfer a Realize hands on to once done (Clear debt, realize first):
 * `planning` while the route is planned, also when the job halted there,
 * `started` once its steps are on the job, `nothing` when the debt was
 * already clear. */
export interface RebalanceThen {
  goal: 'repay';
  route: RouteName;
  shownCostUsd: number | null;
  state: 'pending' | 'planning' | 'started' | 'nothing';
  costUsd?: number;
  priceGainUsd?: number;
  amount?: number;
  debtLeftUsd?: number;
}

/** The run view the server puts on a TWAP and on a sliced Realize or Delever. */
export interface SliceRunView {
  twap?: TwapView | null;
  child?: TwapChildView | null;
  legs?: RunLegView[];
  fees?: { readUsd: number; estUsd: number; totalUsd: number; est: boolean };
  slippage?: { pct: number; usd: number } | null;
  orders?: RunOrderView[];
  boros?: TwapBorosView | null;
}

/** GET /api/twap(/:id): a TWAP with its run view. The view's `twap` is the
 * slice state the run shows; the deal it trades is in `legs`. */
export interface TwapRunView extends SliceRunView {
  id: string;
  userId?: string | null;
  kind: 'twap';
  status: 'running' | 'halted' | 'done' | 'abandoned';
  haltKind?: JobHaltKind | null;
  haltReason: string | null;
  sizeRefusal?: { slice: number; venue: string; limit: string; bound: 'min' | 'max'; wholeRest: boolean } | null;
  paused?: boolean;
  pauseRequested?: boolean;
  notHedgedQty?: number;
  follow?: RebalanceJob['follow'];
  unwindTarget?: RebalanceJob['unwindTarget'];
  sleptFrom?: number | null;
  sleptTo?: number | null;
  /** What a TWAP that ended done left unfilled (under one lot), or null. */
  endNote?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TwapListView {
  /** Live TWAPs first, newest first, then the ended ones. */
  jobs: TwapRunView[];
}

/** A run the run view shows: a TWAP, or a sliced Realize or Delever. */
export type SliceRunJob = TwapRunView | RebalanceJob;

export interface RebalanceOpenGap {
  leg: Pick<RealizeJobLeg, 'symbol' | 'base' | 'exchange' | 'side' | 'positionQty'> & { hedge?: string | null };
  qty: number;
  hedges: PerpSize[];
}

export interface PerpSize {
  symbol: string;
  exchange: string;
  side: PerpSide;
  qty: number;
}

export interface RebalanceBefore {
  buckets: RebalanceBucket[];
  perps: PerpSize[];
}

export interface RebalancePlans {
  even: EvenPlan;
  repay: EvenPlan;
  /** Only when the request carried a custom move. */
  custom: EvenPlan | null;
}

export interface RebalanceView {
  buckets: RebalanceBucket[];
  plans: RebalancePlans;
  realize?: RealizeTab | null;
  realizeTwap?: RealizeTwapTargets | null;
  realizeImpact?: RealizeTwapTargets | null;
  fullPlan?: FullPlan | null;
  imUsed?: ImUsedRow[];
  job: RebalanceJob | null;
}

export interface SpotBalance {
  coin: TransferCoin;
  available: number;
  locked: number;
}

export interface TransferPath {
  coin: TransferCoin;
  from: GateAccount;
  to: GateAccount;
  max: number | null;
  min: number;
  feeUsd: number;
  seconds: number;
}

export interface TransferJob {
  id: string;
  coin: TransferCoin;
  from: GateAccount;
  to: GateAccount;
  amount: number;
  status: 'moving' | 'done' | 'failed';
  received: number | null;
  failText: string | null;
  createdAt: number;
  doneAt: number | null;
}

export type TransferLock = 'rebalance' | 'halted' | 'deal' | 'twapRunning' | 'twapError' | 'twapPaused';

export interface TransferView {
  spot: SpotBalance[] | null;
  paths: TransferPath[];
  lock: TransferLock | null;
  transfer: TransferJob | null;
}

export interface StartTransferBody {
  id?: string;
  coin: TransferCoin;
  from: GateAccount;
  to: GateAccount;
  amount: string;
}

// ---------------------------------------------------------------------------
// GET /api/positions
// ---------------------------------------------------------------------------

export interface CrossexPosition {
  symbol: string;
  markStaleSinceMs?: number;
  markHeldSinceMs?: number;
  positionSide: string;
  positionQty: string;
  positionValue: string;
  entryPrice: string;
  markPrice: string;
  leverage: string;
  maxLeverage: string;
  upnl: string;
  upnlRate: string;
  fundingFee: string;
  fee: string;
  initialMargin: string;
  maintenanceMargin: string;
}

/** Mirror of src/core/positions.ts ExposureLeg (numbers, computed server-side). */
export interface ExposureLeg {
  symbol: string;
  exchange: string;
  quote: string;
  side: 'LONG' | 'SHORT';
  qty: number;
  value: number; // absolute notional (position_value)
}

/** Mirror of src/core/positions.ts ExposureGroup. */
export interface ExposureGroup {
  base: string;
  legs: ExposureLeg[];
  longValue: number;
  shortValue: number;
  netValue: number; // long - short
  grossValue: number; // long + short
  /** |net|/gross < 2% — the arb pair is effectively delta-neutral. */
  neutral: boolean;
  /** Only one direction present — an unhedged leg. */
  singleLeg: boolean;
}

export interface PositionsResponse {
  positions: CrossexPosition[];
  exposure: ExposureGroup[];
  marginTiers?: MarginTiers;
}

// ---------------------------------------------------------------------------
// A position leg as the close forms and the pairs table describe it. (The
// /api/strategy mirror that once surrounded it is gone with the strategy tab.)
// ---------------------------------------------------------------------------

export interface StrategyLeg {
  kind: 'perp' | 'boros';
  /** Normalized venue key (BINANCE / HYPERLIQUID / …). */
  venue: string;
  base: string;
  side: 'LONG' | 'SHORT';
  notionalUsd: number;
  /** Boros only: the collateral token the position is margined and sized in. */
  collateral?: string;
  /** |notional| in token units — Boros: |notionalSize| in the collateral token
   * (notionalUsd = notionalToken × its USD price); perp: |qty| in the base coin. */
  notionalToken?: number;
  /** Boros only: the venue's own market id — how a membership row names it. */
  marketId?: number;
  /** Boros only: entry fixed APR and current mark APR (fractions). */
  entryApr?: number;
  markApr?: number;
  /** Perp only: what THIS strategy's share of the leg entered at. Differs from
   * the live position's blended figure once a user has asserted what their
   * half paid — the other claims then take whatever conserves the venue
   * average, so the per-card number has to come from the payload, not from the
   * position. Absent when nothing is known; fall back to the position. */
  entryPrice?: number;
  /** The VENUE's own blended entry across every claim on this leg, present only
   * when a user assertion has moved this claim away from it. Without it the UI
   * would compare `entryApr`/`entryPrice` to itself and report the user's own
   * assertion as what the venue says. */
  venueEntry?: number;
  /** Boros only: the reference perp's live floating APR. */
  floatingApr?: number;
  /** Perp: funding since the STRATEGY CLOCK START (re-based via the CrossEx
   * funding ledger when the position predates it; a warning says when the
   * ledger couldn't cover the window). Boros: settlements net of settle fees. */
  cashFlowUsd: number;
  /** Boros only: settlement fees this leg has already paid — the per-leg share
   * of `feesUsd.paid.borosSettlementUsd`. `cashFlowUsd` is already net of it,
   * so a "before costs" reading adds it back. Never re-subtract. */
  settlementFeePaidUsd?: number;
  /** Perp: price MtM — DISPLAY ONLY, excluded from netUsd (the delta-neutral
   * pair's uPnLs cancel; the residual is accounted once as entry slippage).
   * Boros: mark value of the remaining rate stream — included in netUsd. */
  mtmUsd: number;
  /** Realized trade PnL NET of trade fees (0 for pure holds). */
  tradePnlUsd: number;
  /** Trading fees paid — a POSITIVE cost number. */
  feesUsd: number;
  /** Perp: cashFlowUsd − feesUsd. Boros: cashFlow + mtm + tradePnl. */
  netUsd: number;
  /** Unix seconds, null when unknown. */
  openedAt: number | null;
  /** When the VENUE position opened — never re-stamped to a tranche's own
   * open, so it can differ from `openedAt` on a DCA'd or previously-traded
   * leg. */
  venueOpenedAt?: number | null;
  /** Boros only: the opening fills that built the VENUE position (oldest
   * first) — token qty and the fixed APR each actually traded at. The blended
   * entryApr is the notional-weighted average of exactly these rows. */
  venueFills?: Array<{ timeSec: number; qty: number; apr: number }>;
  /** Boros only: the subset of venueFills the evidence split allocated to
   * THIS strategy's share. Absent when the leg was not split. */
  fills?: Array<{ timeSec: number; qty: number; apr: number }>;
  /** Boros only: unix-seconds maturity. */
  maturity?: number;
  /** Perp only: the exact CrossEx symbol — join key to the live position. */
  symbol?: string;
  /** The fraction of the venue position attributed to this strategy (1 = the
   * whole leg). Every shared number on the leg is already scaled by it. */
  share?: number;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// GET /api/opportunities?notionalUsd&borosEntry&entryMode&exitMode — mirror of
// src/core/boros/opportunities.ts. Every APR field is a decimal FRACTION (0.09
// = 9%), like StrategyReturns; every *Usd cost is a POSITIVE number. Nullable
// fields mean "not knowable at this size / with this data" — render "—".
// ---------------------------------------------------------------------------

/** How the Boros entry rate is established: taker VWAP of both books at the
 * chosen size, or each market's mark APR (assumes patient limit entry). */
export type BorosEntryMode = 'mark' | 'market';

/** How the two perp legs are executed: both crossing, or one resting maker
 * order hedged by a taker fill on the other venue. */
export type EntryMode = 'both-market' | 'maker-hedge';

/** Whether the perps are closed at maturity or rolled into the next cohort. */
export type ExitMode = 'close' | 'roll';

/** Whether a live strategy is charged the perp entry cost it paid, or not —
 * a perp rolled into this maturity paid its fees and crossed its spread in a
 * previous life. Client-side display only; the server never sees it. */

/** Why a market's exec APRs are what they are — drives the per-row badge. */
export type BookStatus = 'ok' | 'insufficient-depth' | 'unavailable' | 'not-fetched';

/** One member of an arb group, whether or not it can carry a perp leg. */
export interface OpportunityMarketRow {
  marketId: number;
  name: string;
  /** Boros platformName, verbatim. */
  venue: string;
  /** Mapped CrossEx exchange; null when the venue has no CrossEx perp. */
  crossexVenue: string | null;
  /** Live CrossEx symbol for (crossexVenue, base); null when none is listed. */
  crossexSymbol: string | null;
  base: string;
  midApr: number;
  markApr: number;
  floatingApr: number;
  /** Open interest in USD; null when the collateral can't be priced. */
  oiUsd: number | null;
  /** Rate achievable going SHORT fixed here (hitting bids) at the chosen size. */
  execShortApr: number | null;
  /** Rate achievable going LONG fixed here (lifting asks) at the chosen size. */
  execLongApr: number | null;
  bookStatus: BookStatus;
}

/** The pair's cost ledger. The four perp components are null when unknowable;
 * the two Boros components are always computable from the market config. */
export interface OpportunityCostBreakdown {
  /** (takerFeeRateA + takerFeeRateB) × N × T — charged on notional × duration. */
  borosTakerFeeUsd: number;
  /** (settleFeeAprA + settleFeeAprB) × N × T, accrued to maturity. */
  borosSettleFeeUsd: number;
  /** CLIENT-ONLY: the settlement-fee rebate credited back at the account's
   * current rate, when the "include rebate in APR" toggle is on. Set by
   * `applyRebate` (never by the server), which also reduces `totalUsd` by it. */
  borosSettleRebateUsd?: number;
  perpEntryFeesUsd: number | null;
  perpEntrySlippageUsd: number | null;
  /** 0 under `roll` — nothing is closed. */
  perpExitFeesUsd: number | null;
  perpExitSlippageUsd: number | null;
  /** What closing the perps at maturity costs (fees + slippage), priced under
   * EITHER exit mode — the spread-return scenarios need it under `roll` too. */
  perpCloseUsd: number | null;
  totalUsd: number | null;
  /** totalUsd / (N × T) — the cost expressed as an APR drag. */
  annualizedApr: number | null;
}

/** The MODELLED minimum capital a pair consumes, leg by leg: Boros initial
 * margin from the kIM formula plus perp initial margin at each venue's max
 * leverage. Each component is null when an input it needs is missing, and any
 * null nulls the pair's `capitalUsd`. */
export interface OpportunityCapitalBreakdown {
  borosIms: { marketId: number; imUsd: number | null }[];
  perpShortImUsd: number | null;
  perpLongImUsd: number | null;
  /** The venue's max leverage for the perp leg; null when unknown. */
  shortLeverageMax: number | null;
  longLeverageMax: number | null;
  /** The leverage the perp leg's margin is sized at: max × meta.leverageShare. */
  shortLeverage: number | null;
  longLeverage: number | null;
}

export interface OpportunityLeg {
  /** Boros platformName. */
  venue: string;
  crossexVenue: string;
  crossexSymbol: string;
  base: string;
}

export interface OpportunityBorosLeg {
  marketId: number;
  side: 'SHORT' | 'LONG';
  venue: string;
  spreadVenues: [string, string] | null;
  midApr: number;
  /** The rate this leg actually locks (receive-fixed on the short, pay-fixed on
   * the long); null when the book can't support the size. */
  execApr: number | null;
  /** This market's settlement-fee APR (a cost to either side). Exposed per leg
   * so the rebate overlay can discount it per market. */
  settleFeeApr: number;
  takerFeeRate: number;
}

export interface OpportunityPair {
  /** The legs' shared asset symbol, or the group underlying when they differ
   * (fungible groups like GOLD collapse XAU and GOLD markets). */
  base: string;
  /** Market A: Boros SHORT fixed + perp SHORT. */
  shortLeg: OpportunityLeg;
  /** Market B: Boros LONG fixed + perp LONG. */
  longLeg: OpportunityLeg;
  borosLegs: OpportunityBorosLeg[];
  /** midApr_A − midApr_B — the headline spread, before any execution cost. */
  grossSpreadApr: number;
  /** execApr_A − execApr_B — what the size actually locks. */
  execSpreadApr: number | null;
  /** grossSpreadApr − execSpreadApr: the Boros books' price impact. */
  borosImpactApr: number | null;
  /** Which leg rests as the maker order under `maker-hedge`; null otherwise. */
  makerLeg: 'short' | 'long' | null;
  /** The notional per leg THIS pair was priced at. Under a capital target each
   * pair solves its own, so every per-pair USD figure reads against this. */
  notionalUsd: number;
  costs: OpportunityCostBreakdown;
  capital: OpportunityCapitalBreakdown;
  /** Σ of the four capital components; null when any one of them is. */
  capitalUsd: number | null;
  /** Net fixed return annualized on the per-leg NOTIONAL — the secondary rate. */
  netFixedApr: number | null;
  /** The headline: the locked net fixed return over the capital consumed —
   * the same basis as StrategyRollup.lockedAprOnCapital, so an opportunity is
   * directly comparable to an open position. */
  netFixedAprOnCapital: number | null;
  /** notionalUsd / capitalUsd — the ratio between the two net APRs. */
  effectiveLeverage: number | null;
  estProfitUsd: number | null;
  /** The perp book's mid, USD per coin; null when no leg's book has one. */
  perpMidUsd: number | null;
  secondsToMaturity: number;
  /** Plain-language sentences: every null above, plus standing caveats. */
  reasons: string[];
}

export interface OpportunityGroup {
  tokenId: number;
  /** Collateral token symbol, e.g. "USDT". */
  collateral: string;
  /** USD price of the collateral token (1 for USDT); null = unpriceable. */
  collateralPriceUsd: number | null;
  /** Unix seconds. */
  maturity: number;
  secondsToMaturity: number;
  underlying: string;
  markets: OpportunityMarketRow[];
  pairs: OpportunityPair[];
  /** pairs[0] when its netFixedAprOnCapital is known; null otherwise. */
  bestPair: OpportunityPair | null;
  warnings: string[];
}

/** Groups arrive pre-ranked, and so do the `pairs` within each — on net fixed
 * APR on capital, then netFixedApr, execSpreadApr, grossSpreadApr. A view that
 * flattens the groups has to REPRODUCE that comparator (see
 * `panels/opportunityFilters.ts`), not just its first key: the flat array is
 * group-major, so sort stability alone would break a cross-group tie by group
 * rank and float a strictly worse pair to the top. */
export interface OpportunitiesResult {
  groups: OpportunityGroup[];
  meta: {
    asOfSec: number;
    /** Null under a capital target: every pair carries its own. */
    notionalUsd: number | null;
    capitalUsd?: number;
    borosEntry: BorosEntryMode;
    entryMode: EntryMode;
    exitMode: ExitMode;
    leverageShare: number;
  };
  warnings: string[];
}

// ---------------------------------------------------------------------------
// GET /api/fees
// ---------------------------------------------------------------------------

export interface SpecialFee {
  symbol: string;
  makerFeeRate: string;
  takerFeeRate: string;
}

/** Rates are fractions: 0.0002 = 2 bps. Negative maker = rebate (render green). */
export interface VenueFees {
  exchangeType: string;
  spotMakerFee: string;
  spotTakerFee: string;
  futureMakerFee: string;
  futureTakerFee: string;
  specialFeeList: SpecialFee[];
}

// ---------------------------------------------------------------------------
// GET /api/orders/open?symbol  ·  DELETE /api/orders/:id
// ---------------------------------------------------------------------------

export interface OpenOrder {
  orderId: string;
  text: string;
  /** Gate's literal state string — the enum is undocumented; render unknown values verbatim. */
  state: string;
  symbol: string;
  side: string;
  type: string;
  timeInForce: string;
  qty: string;
  price: string;
  executedQty: string;
  executedAvgPrice: string;
  reduceOnly: boolean;
  /** Epoch seconds OR milliseconds — use toDate(). */
  createTime: number | string;
}

// ---------------------------------------------------------------------------
// GET /api/trades?limit&page&join=1
// ---------------------------------------------------------------------------

export interface Trade {
  transactionId: string;
  orderId: string;
  symbol: string;
  exchangeType: string;
  side: string;
  qty: string;
  price: string;
  fee: string;
  feeCoin: string;
  /** Fraction: 0.0002 = 2 bps. */
  feeRate: string;
  /** The venue sends these UPPERCASE ("TAKER"); normalise before comparing. */
  matchRole: 'MAKER' | 'TAKER';
  rpnl: string;
  /** Epoch seconds OR milliseconds — use toDate(). */
  createTime: number | string;
  /** Present when join=1 matched the order. */
  orderType?: string;
  orderTif?: string;
  text?: string;
  kind: MarketKind;
  convert?: ConvertFill;
}

export type MarketKind = 'perp' | 'spot' | 'convert' | 'other';

export interface ConvertFill {
  from: string;
  to: string;
  sent: number;
  received: number;
  rate: number;
  costUsd: number;
}

export interface TradesResponse {
  trades: Trade[];
  page: number;
  limit: number;
  hasMore: boolean;
}

// ---------------------------------------------------------------------------
// GET /api/symbols?q=
// ---------------------------------------------------------------------------

export interface SymbolRule {
  symbol: string;
  exchange: string;
  base: string;
  quote: string;
  tickSize: string;
  lotSize: string;
  minSize: string;
  /** Live-API truth: null on symbols with no minimum notional. */
  minNotional: string | null;
  maxMarketSize: string | null;
  maxLimitSize: string | null;
  /** Serialized by the backend's SymbolInfo; optional here for fixture brevity. */
  contractSize?: string | null;
  state: string;
}

/** GET /api/symbols/:symbol — the rule plus the max settable leverage. */
export interface SymbolDetail extends SymbolRule {
  leverageMax: number;
  /** The largest position CrossEx takes in this symbol, in USD; 0 = unknown. */
  positionMaxUsd: number;
}

/** GET/PUT /api/leverage/:symbol. */
export interface LeverageInfo {
  symbol: string;
  leverage: number;
  leverageMax?: number;
}

// ---------------------------------------------------------------------------
// Trading contract — copied faithfully from src/core/actions.ts (the trading UI
// will need these next). `rule` uses our SymbolRule mirror instead of gate-api's
// RuleSymbol (same fields the backend serializes for /api/symbols).
// ---------------------------------------------------------------------------

export type Side = 'BUY' | 'SELL';

/** Maker-hedge pair roles: the maker leg rests post-only; the engine auto-fires
 * market orders on the hedge leg as the maker fills. */
export type PairRole = 'maker' | 'hedge';

export interface OpenMarketAction {
  kind: 'open-market';
  symbol: string;
  side: Side;
  /** Resolved base qty string — REQUIRED at execute time (never re-sized server-side). */
  qty?: string;
  /** Preview-only sizing; a violation at execute time. */
  notional?: string;
  leverage?: number;
  reduceOnly?: boolean;
  /** Links delta-neutral legs (open/open or close/close) for the unhedged guard. */
  pairGroupId?: string;
  /** Maker-hedge mode: this leg must be 'hedge'. */
  pairRole?: PairRole;
}

export interface OpenLimitAction {
  kind: 'open-limit';
  symbol: string;
  side: Side;
  qty?: string;
  notional?: string;
  /** Limit price; tick-snapped (and HL 5-sig-fig-capped) during resolution. */
  price: string;
  tif?: 'GTC' | 'IOC' | 'FOK' | 'POC';
  leverage?: number;
  reduceOnly?: boolean;
  pairGroupId?: string;
  /** Maker-hedge mode: this leg must be 'maker' (tif is forced to POC). */
  pairRole?: PairRole;
  /** Maker-hedge: unfilled remainder converts to taker after this many seconds. */
  makerTimeoutSec?: number;
  /** Maker-hedge maker leg only: re-peg the INITIAL submit price to the fresh
   * same-side touch at t=submit (`price` is the fallback reference). */
  pegToTouch?: boolean;
}

export interface ClosePositionAction {
  kind: 'close-position';
  symbol: string;
  /** Partial close qty; default = full position (re-derived from the live position). */
  qty?: string;
  /** Marketable-limit protection band, percent. Default 0.5, bounded (0, 10]. */
  slippagePct?: number;
  pairGroupId?: string;
  /**
   * Maker + hedge close, set at confirm only (never sent to /preview): the
   * 'maker' leg rests reduce-only post-only at the touch, the 'hedge' leg
   * closes at market as it fills. Both legs carry the role.
   */
  pairRole?: 'maker' | 'hedge';
  /** Starting price for the maker leg; the engine re-pegs it to the touch. */
  makerPrice?: string;
  /** Seconds before the rest closes at market. */
  makerTimeoutSec?: number;
  /** Largest single order on either leg, in base units. */
  maxClip?: string;
}

export type ActionInput = OpenMarketAction | OpenLimitAction | ClosePositionAction;

export interface FillEstimate {
  qty: string;
  avgPrice: number;
  worstPrice: number;
  midPrice?: number;
  /** avg vs mid (or reference when no book), percent, signed against the taker. */
  slippagePct: number;
  source: 'venue-orderbook' | 'reference+spread' | 'mark';
  confidence: 'high' | 'medium' | 'low';
  venue: string;
  /** Book was thinner than qty — the tail is extrapolated at the last level. */
  partialDepth?: boolean;
}

export interface FeeEstimate {
  makerRate: number;
  takerRate: number;
  specialOverride: boolean;
  /** Fee currency = the symbol's quote (USDT / USD / USDC — never assume USDT). */
  quote: string;
  /** MARKET/IOC ⇒ taker only; POC ⇒ maker only; resting-capable LIMIT ⇒ both (a range). */
  est: { taker?: number; maker?: number };
}

export interface Violation {
  code:
    | 'symbol-not-found'
    | 'symbol-not-live'
    | 'not-a-perp'
    | 'qty-missing'
    | 'qty-invalid'
    | 'notional-at-execute'
    | 'sizing-failed'
    | 'below-min-size'
    | 'below-min-notional'
    | 'lot-incompatible'
    | 'exceeds-max-market-size'
    | 'exceeds-max-limit-size'
    | 'price-missing'
    | 'price-invalid'
    | 'leverage-exceeds-max'
    | 'exceeds-max-position'
    | 'slippage-invalid'
    | 'ref-price-unavailable'
    | 'pair-price-gap'
    | 'exceeds-book-depth'
    | 'no-position'
    | 'qty-exceeds-position'
    | 'pair-legs-invalid'
    | 'pair-side-conflict'
    | 'pair-base-mismatch'
    | 'pair-qty-mismatch'
    | 'pair-type-restricted'
    | 'pair-role-invalid'
    | 'pair-mode-mixed-actions';
  message: string;
}

export interface ResolvedAction {
  index: number;
  input: ActionInput;
  symbol: string;
  side: Side;
  type: 'MARKET' | 'LIMIT';
  tif: 'GTC' | 'IOC' | 'FOK' | 'POC';
  reduceOnly: boolean;
  /** Final lot-floored base qty ('' when unresolvable — a violation explains why). */
  qty: string;
  price?: string;
  estNotional: number;
  refPrice?: { value: number; source: string };
  leverage?: { requested: number; max: number };
  rule?: SymbolRule;
  /** Present on close actions: what the close was derived from. */
  closing?: { positionQty: string; upnl: string; mark: number };
  violations: Violation[];
  warnings: string[];
}

/** Touch prices for a resting (POC) leg — used to price the maker order. */
export interface RestEstimate {
  bestBid: number;
  bestAsk: number;
  mid: number;
}

export interface PreviewResult extends ResolvedAction {
  fillEstimate?: FillEstimate;
  fees?: FeeEstimate;
  restEstimate?: RestEstimate;
}

/** POST /api/preview response body. */
export interface PreviewResponse {
  previews: PreviewResult[];
  makerLeg?: MakerLegPreview | null;
  priceImpact?: PriceImpactPreview | null;
  twapDefault?: TwapDefault | null;
  twap?: TwapPlanPreview | null;
}

/** POST /api/deals response (202; duplicate = idempotent replay). */
export interface DealResponse {
  id: string;
  duplicate?: boolean;
}

// ---------------------------------------------------------------------------
// Deals — mirrors src/engine/types.ts (the engine's wire shapes)
// ---------------------------------------------------------------------------

export type DealMode = 'OPENING' | 'CONVERTING' | 'STOPPING' | 'HALTED' | 'DONE';
export type DealOrderState = 'PENDING' | 'OPEN' | 'CLOSED' | 'DEAD';

export interface DealLegSpec {
  contract: string;
  side: Side;
  lot: string;
  minSize: string;
  minNotional: string;
  tick: string;
  reduceOnly?: boolean;
}

export interface DealPair {
  id: string;
  mode: DealMode;
  a: DealLegSpec;
  b: DealLegSpec | null;
  targetQty: string;
  limitPrice: string | null;
  pricePolicy: 'fixed' | 'touch';
  deadlineAt: number | null;
  makerNotBefore: number;
  hedgeNotBefore: number;
  pocRejects: number;
  hedgeRejectStreak: number;
  maxClip: string | null;
  clipBandBp: number | null;
  haltReason: string | null;
  reportJson: string | null;
  createdAt: number;
}

export interface DealOrder {
  pairId: string;
  leg: 'A' | 'B';
  seq: number;
  clientId: string;
  kind: 'maker' | 'taker';
  side: Side;
  qty: string;
  price: string | null;
  tif: 'poc' | 'ioc';
  state: DealOrderState;
  venueOrderId: string | null;
  cumQty: string;
  closeReason: string | null;
  cancelRequested: 0 | 1;
  quarantinedStatus: string | null;
  /** The venue's own explanation for the last status it reported. */
  venueReason: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

export interface DealProjection {
  aFilled: string;
  aReserved: string;
  bFilled: string;
  bReserved: string;
  unhedged: string;
  residualA: string;
  makerOrder: DealOrder | null;
  anyPending: boolean;
  anyQuarantined: boolean;
  allSettled: boolean;
}

/** GET /api/deals/:id */
export interface DealView {
  pair: DealPair;
  orders: DealOrder[];
  projection: DealProjection;
  fees: { readUsd: number; estUsd: number; totalUsd?: number; est: boolean };
  avgPrice: { a: string | null; b: string | null };
  endedAt: number | null;
  repegRefused?: string | null;
  refusal?: string | null;
}

export interface DealReport {
  aFilled: string;
  bFilled: string;
  unhedged: string;
  reason: string;
  /** Quantity-weighted average fill price per leg. Leg A = maker (limit) leg,
   * leg B = taker (hedge) leg. Null when the leg took no fills. */
  aAvgFill?: string | null;
  bAvgFill?: string | null;
}

export interface DealAlert {
  id: number;
  ts: number;
  level: 'info' | 'warn' | 'error';
  pairId: string | null;
  message: string;
  ack: 0 | 1;
}

/** POST /api/deals request (mirrors src/engine/create.ts DealRequest). */
export interface DealRequest {
  id: string;
  a: { symbol: string; side: Side; reduceOnly?: boolean };
  b?: { symbol: string; side: Side; reduceOnly?: boolean } | null;
  qty: string;
  execution: 'maker' | 'taker';
  price?: string;
  pricePolicy?: 'fixed' | 'touch';
  timeoutSec?: number | null;
  repegBehindBp?: 2 | 5 | 10 | null;
  makerLeg?: 'auto' | 'a' | 'b';
  maxClip?: string;
  clipBandPct?: number;
  leverage?: { a?: number; b?: number };
  collateral?: string;
}

export type DealBody = DealRequest;

export interface TwapStartBody {
  maxCloseSpread?: number;
  clientId: string;
  deal: Omit<DealBody, 'id'>;
  durationSec: number;
  slices: number;
  intervalSec?: number;
  sliceQty?: string;
}

/** GET /api/books/:symbol — the venue's live touch (re-peg decision data). */
export interface BookTouch {
  symbol: string;
  bestBid: number;
  bestAsk: number;
  mid: number;
}

// ---------------------------------------------------------------------------
// Boros two-leg market entry (mirrors src/core/boros/pair.ts + orders.ts)
// ---------------------------------------------------------------------------

/** 'short' RECEIVES fixed (hits bids); 'long' PAYS fixed (lifts asks). */
export type BorosLegDirection = 'long' | 'short';
/** See core PairIntent. */
export type BorosPairIntent = 'open' | 'close';

export interface BorosPairMarketRow {
  marketId: number;
  name: string;
  venue: string;
  base: string;
  tokenId: number;
  /** Symbol of the collateral token — the unit a size on this market is in.
   * Empty when the token is one this build has no symbol for. */
  collateral: string;
  maturity: number;
  midApr: number;
  markApr: number;
  /** The venue's cap on how far one trade may move the rate, as an APR
   * fraction (config.maxRateDeviationFactorBase1e4 / 1e4 × max(IM rate floor,
   * |markApr|)). Half of
   * it is the default close tolerance; wider than it can never fill. */
  maxRateDeviationApr: number;
  spreadVenues: [string, string] | null;
  isolatedOnly: boolean;
  onIsolatedMargin: boolean;
  isolatedHasPositionOrOrders: boolean;
  /** Signed netted position on this market, collateral units (+ long fixed). */
  currentSize: number;
  collateralPriceUsd: number | null;
  closeOnly: boolean;
  paused?: boolean;
  /** Collateral one unit of size takes to OPEN here: initial margin at the
   * current rate plus the taker fee, both linear in size. Null when the market
   * carries no margin inputs. Optional: an older server does not send it. */
  openCostPerSize?: number | null;
  settleFeeApr?: number;
}

/** GET /api/boros/pair/context */
export interface BorosPairContext {
  markets: BorosPairMarketRow[];
  spreadMarkets: BorosPairMarketRow[];
  crossByToken: Array<{ tokenId: number; available: number }>;
  isolatedByMarket: Array<{ marketId: number; available: number }>;
  defaultSlippageApr: number;
  maxSlippageApr: number;
}

export interface BorosLegSizing {
  currentSize: number;
  deltaSize: number;
  resultingSize: number;
  opposing: boolean;
  flips: boolean;
  clampedToClose: boolean;
  /** The side the ORDER takes — the sign of `deltaSize`, not the side held.
   * A reducing target sells a leg whose `direction` is still 'long'. */
  orderSide: BorosLegDirection;
}

export type BorosBookStatus = 'ok' | 'insufficient-depth' | 'unavailable' | 'not-fetched';

export interface BorosSimulatedLeg {
  marketId: number;
  marketName: string;
  venue: string;
  base: string;
  direction: BorosLegDirection;
  execApr: number | null;
  /** The book's mid — the anchor for Est. and Max alike. */
  midApr?: number;
  /** Adverse distance of the fill from mid (positive = worse than mid). */
  estSlippageApr?: number | null;
  /** The user's own bound, mid ± tolerance: what the ticket shows as the max. */
  worstApr: number | null;
  /** The limit the order is sent with: `worstApr`, clamped inside the venue's
   * band (core SimulatedLeg.limitApr). Optional for an older server. */
  limitApr?: number | null;
  /** Past the user's max slippage: widening it would help. */
  slippageExceeded?: boolean;
  /** Past Boros's band: only a smaller size helps. */
  bandExceeded?: boolean;
  /** The largest order size (collateral units) this side fills inside the
   * rate bound the order carries — the levels whose own rate sits inside it,
   * which is what the venue fills. A property of the book, not of the size
   * asked. Null without a book or a mid; optional for an older server. */
  sizeWithinTolerance?: number | null;
  /** The order's side of the book, cumulative and best-first:
   * `[adverse distance from mid (APR fraction), cumulative size]`. Answers
   * "what tolerance does size s need" for any s off one quote. */
  depth?: Array<[number, number]> | null;
  /** The widest tolerance whose rate bound stays inside the venue's max rate
   * deviation band; null when the market reports no cap. */
  maxToleranceApr?: number | null;
  estFillSize: number;
  shortfallSize: number;
  bookStatus: BorosBookStatus;
  marginRequired: number | null;
  /** Margin a reducing trade stops posting (the size it closes, at mark).
   * Optional only for test fixtures. */
  marginReleased?: number | null;
  /** The mark rate at which the resulting position, backed by exactly its
   * initial margin, is liquidated. Null when flat, unpriced, the market
   * carries no margin coefficients, or past the range the Boros app shows.
   * Optional only for an older server. */
  liquidationApr?: number | null;
  /** Suggested liquidation rate: 5% APR past the mark. Absent on an older server. */
  suggestedLiquidationApr?: number | null;
  /** Margin that puts the resulting position's liquidation at the suggested
   * rate, on its own; never below marginRequired. Absent on an older server. */
  suggestedMargin?: number | null;
  slippageApr: number;
  sizing: BorosLegSizing;
  /** This leg's taker fee at its traded size, collateral units (× the
   * simulation's collateralPriceUsd for dollars). Optional only for an
   * older server. */
  takerFeeCost?: number;
  /** What the fill costs against mark, collateral units; part of the margin
   * need with the fee. Absent on an older server. */
  fillVsMarkCost?: number;
}

export interface BorosPairSimulation {
  legs: BorosSimulatedLeg[];
  receiveLeg: number | null;
  /** Net of SETTLEMENT fees only — the taker fee is a one-off entry cost with
   * its own line (`costToCrossSize`), not part of the rate this locks. */
  estSpreadApr: number | null;
  worstSpreadApr: number | null;
  costToCrossSize: number;
  /** The settlement drag already subtracted from the spread figures. */
  feeDragApr: number;
  /** `costToCrossSize` as an APR, NOT subtracted above — optional only for an
   * older server. */
  takerDragApr?: number;
  /** The spread at MID, same composition as estSpreadApr. Null if unknown. */
  midSpreadApr?: number | null;
  /** |midSpread − estSpread| — what crossing the books costs at this size.
   * SLIPPAGE proper: distance from mid, not unused tolerance. */
  slippageApr?: number | null;
  marginRequiredTotal: number | null;
  /** Σ of the traded legs' suggestedMargin. Absent on an older server. */
  suggestedMarginTotal?: number | null;
  /** Σ of the legs' `marginReleased`. Optional only for test fixtures. */
  marginReleasedTotal?: number | null;
  hedgedSize: number;
  unhedgedSize: number;
  collateral: string;
  collateralPriceUsd: number | null;
  secondsToMaturity: number;
  reasons: string[];
}

export interface BorosPairBlocker {
  code: string;
  message: string;
  leg?: number;
  marketId?: number;
  /** Collateral units still needed — the shortfall, never the total. */
  shortfall?: number;
  /** The largest size that clears this blocker, in the ticket's own terms:
   * what fills whole (orders are fill-or-kill), or what the margin funds. */
  maxSize?: number;
  /** `rate-bound-out-of-range`: the furthest rate Boros fills this market to
   * right now. */
  limitApr?: number;
}

export interface BorosPairGate {
  blockers: BorosPairBlocker[];
  warnings: string[];
  requiresAcknowledgement: boolean;
  opposingLegs: number[];
  /** Each margin account the traded legs draw on. Absent on older servers. */
  funding?: BorosPairFunding[];
}

/** Mirrors src/core/boros/pair.ts PairFunding. Collateral units. */
export interface BorosPairFunding {
  /** null for the cross account; the market for an isolated-only leg's own. */
  marketId: number | null;
  availableBefore: number;
  availableAfter: number | null;
  /** Deposit that puts the account's legs at the suggested liquidation rate;
   * 0 when the free margin covers it. */
  suggestedTopUp: number | null;
}

export interface BorosPairEligibility {
  eligible: boolean;
  code: string | null;
  reason: string | null;
}

/** POST /api/boros/pair/simulate */
export interface BorosPairSimulateResponse {
  simulation: BorosPairSimulation;
  gate: BorosPairGate;
  eligibility: BorosPairEligibility;
  simulatedAtMs: number;
  /** Prepaid relayer gas in USD — a DIFFERENT pot from trading collateral.
   * null when the install cannot read it. */
  gasBalanceUsd: number | null;
  cancelOrdersOn?: number[];
}

export type BorosLegFailureCode =
  | 'insufficient-depth'
  | 'rate-deviation'
  | 'insufficient-margin'
  | 'no-gas'
  /** Mirrors src/core/boros/orders.ts: the venue's minimum cash to enter the
   * first market on a collateral token. Collateral, not gas. */
  | 'min-cash'
  /** Mirrors src/core/boros/orders.ts: the account is in the most markets
   * Boros allows, and none could be exited. */
  | 'market-limit'
  | 'rejected'
  | 'unknown';

export interface RunUpdateResponse {
  started: true;
  logPath: string;
  ref: string | null;
}

/** What the running installer has printed so far — drives the progress panel. */
export interface UpdateProgress {
  /** ms epoch, from the server that STARTED the update. Null once the NEW copy
   * is the one answering: a fresh process has no memory of the install that
   * replaced it. The dialog keeps its own start time for the clock. */
  startedAt: number | null;
  running: boolean;
  text: string;
}

export interface BorosLegFill {
  marketId: number;
  direction: BorosLegDirection;
  filledSize: number;
  shortfallSize: number;
  execApr: number | null;
  feeSize: number | null;
  failure: {
    code: BorosLegFailureCode;
    message: string;
    /** Under `requireSuccess` every leg fails together: `this-leg` marks the
     * leg the venue named, `batch` one that only went down with it. Absent on
     * a transport failure. Mirrors src/core/boros/orders.ts. */
    cause?: 'this-leg' | 'batch';
  } | null;
}

/**
 * POST /boros/pair/market/:id/cancel-and-close.
 *
 * ⚠ A 200 here does NOT mean the position closed. The route answers 200 for
 * "cancelled, but there was nothing to close" (`fill: null`) and for a close
 * that filled SHORT or failed at the venue (`fill.failure`). Callers must read
 * `closed` and `fill` — treating the HTTP status as the outcome reports a
 * success the user can then watch not happen.
 */
export interface BorosCancelAndCloseResult {
  marketId: number;
  cancelled: boolean;
  /** True only when the position is FLAT afterwards. */
  closed: boolean;
  fill: BorosLegFill | null;
  slippageApr?: number;
  /** What was open when the close was sized. */
  openSize?: number;
}

export interface BorosPairResult {
  legs: BorosLegFill[];
  /** False when only one leg was submitted (a completion). */
  allLegsSubmitted: boolean;
  hedgedSize: number;
  unhedgedSize: number;
  unhedgedLeg: number | null;
  realisedSpreadApr: number | null;
  partial: boolean;
  /** Nothing filled on any submitted leg. `partial` is true here too, so check
   * this one FIRST — see src/core/boros/orders.ts. */
  filledNothing: boolean;
}

/** POST /api/boros/pair/execute */
export interface BorosPairExecuteResponse {
  result: BorosPairResult;
  estimate: BorosPairSimulation;
  warnings: string[];
  /** True when this response replays an earlier submission with the same order
   * ids rather than a fresh trade. */
  replayed?: boolean;
}

export interface BorosPairLegBody {
  marketId: number;
  direction: BorosLegDirection;
  slippageApr: number;
  size: number;
  clientOrderId?: string;
}

/** Request body shared by simulate and execute. */
export interface BorosPairRequest {
  address: string;
  legs: BorosPairLegBody[];
  intent: BorosPairIntent;
  opposingAcknowledged?: boolean;
  onlyLeg?: number;
  hedge?: BorosPairHedge;
}

/** The CrossEx perps that will hedge a Boros open, by coin and venue. */
export interface BorosPairHedge {
  base: string;
  longVenue: string | null;
  shortVenue: string | null;
}

// ---------------------------------------------------------------------------
// Boros roll-over — close a pair at one maturity and re-open it at a later one
// as ONE all-or-nothing batch (mirrors src/core/boros/rollover.ts +
// src/server/routes/borosPair.ts). The web is a thin adapter: it builds the
// request, renders the one gate the server returns, and reads the verdict.
// ---------------------------------------------------------------------------

export type BorosRollLegKey = string;

/** Request body shared by roll simulate and execute. `size` is in collateral
 * units, same as the pair routes; the server prices the exit `close` and the
 * entry `open` off ONE read of the account. */
export interface BorosRollRequest {
  address: string;
  exit: { legs: BorosPairLegBody[] };
  entry: { legs: BorosPairLegBody[] };
  /** §4 acknowledgement for the ENTRY only — the exit is a close, acknowledged
   * by construction. */
  opposingAcknowledged?: boolean;
  /** Four replay keys, deduped as ONE (see recentRolls). Minted once per
   * review and reused for a retry — never re-minted. */
  clientOrderIds?: Record<string, string>;
}

/** A roll blocker. `code` is a pair blocker code OR one of the checks that
 * exist only because the two steps are one batch: 'maturity-not-later',
 * 'collateral-mismatch', 'market-mismatch', 'sides-mismatch', 'size-mismatch',
 * 'roll-unpriced' (the venue could not preview it), 'venue-refused' (its
 * preview says a leg cannot fill whole, or margin). */
export interface BorosRollBlocker {
  code: string;
  message: string;
  step?: 'exit' | 'entry';
  leg?: number;
  marketId?: number;
}

/** The account's margin around the batch, as the VENUE simulated it — the
 * closes run first, so this is the figure the batch is actually judged on.
 * Collateral units. */
export interface BorosRollMargin {
  /** Initial margin the opens require, with the account's leverage. */
  need: number | null;
  /** Initial margin spendable before the batch, as the venue simulated it… */
  availableBefore: number | null;
  /** …and after; negative means the venue refuses the batch for margin. */
  availableAfter: number | null;
  /** …and between the closes and the opens — what the opens are judged on;
   * the figure a refused batch still has. Absent on an older server. */
  availableAfterExit?: number | null;
  /** What the opens pay out of cash before their margin is checked. Absent on
   * an older server. */
  openFees?: number | null;
  /** How far short of the opens' margin the account is (−availableAfter, or
   * need + openFees − availableAfterExit on a batch refused for margin); 0 when unknown. */
  shortfall: number;
  /** Deposit that puts the new legs at the suggested liquidation rate after
   * the margin left free; null without an after. Absent on older servers. */
  suggestedTopUp?: number | null;
  marginRefused?: boolean;
}

export interface BorosRollGate {
  blockers: BorosRollBlocker[];
  warnings: string[];
  margin: BorosRollMargin;
}

/** POST /api/boros/roll/simulate — each step carries its own pair simulation
 * + gate, so the review reads each batch as the ticket reads a pair. */
export interface BorosRollSimulateResponse {
  exit: { simulation: BorosPairSimulation; gate: BorosPairGate };
  entry: { simulation: BorosPairSimulation; gate: BorosPairGate };
  gate: BorosRollGate;
  /** The old markets whose resting orders the batch cancels first. */
  cancelOrdersOn: number[];
  simulatedAtMs: number;
  gasBalanceUsd: number | null;
}

export interface BorosRollResult {
  /** `rolled`: every leg filled whole. `refused`: nothing traded, safe to
   * resend. `unknown`: no confirmation — check the position on Boros first. */
  status: 'rolled' | 'refused' | 'unknown';
  legs: Record<string, BorosLegFill>;
  /** Why, for `refused`/`unknown`; the leg the venue named, when it named one. */
  reason: { code: BorosLegFailureCode; message: string; leg: BorosRollLegKey | null } | null;
  /** Collateral units moved to the new maturity; 0 unless `rolled`. */
  rolledSize: number;
}

/** POST /api/boros/roll/execute */
export interface BorosRollExecuteResponse {
  result: BorosRollResult;
  exit: { simulation: BorosPairSimulation; gate: BorosPairGate };
  entry: { simulation: BorosPairSimulation; gate: BorosPairGate };
  gate: BorosRollGate;
  /** True when this replays an earlier submission with the same ids rather
   * than a fresh roll. */
  replayed: boolean;
}

/** GET /api/boros/agent — the delegated trading key's status. Never carries the
 * key itself, under any field name. */
export interface BorosAgentStatus {
  configured: boolean;
  root: string | null;
  rootMasked: string | null;
  accountId: number | null;
  /** Unix seconds the on-chain approval lapses; null when unknown. Past this,
   * every order fails with AuthAgentExpired(). */
  expiry: number | null;
  expired: boolean;
  /** What the chain says about the stored key. 'not-approved' covers a
   * rejected wallet prompt and a revoke in the Boros app. 'unknown' when Boros
   * could not be read. null when no key is stored. Absent on older servers. */
  approval?: 'approved' | 'expired' | 'not-approved' | 'unknown' | null;
  /** False on an install with no agent service (e.g. public mode). */
  canProvision: boolean;
}

/** PUT /api/boros/agent — a browser-generated agent key, already approved
 * on-chain by the connected root wallet. */
export interface BorosAgentInput {
  root: string;
  accountId: number;
  agentPrivateKey: string;
  /** Absolute unix seconds the approval was signed until. */
  expiry?: number;
  /** The root-signed approveAgent call. The server sends it to Boros. */
  approveAgentCalldata?: string;
}

/** How the account's settlement-fee rebate is priced. RELATIVE keeps a fraction
 * of the fee (`settlementFeePercentage` = fee still paid); ABSOLUTE caps the fee
 * at an annualized rate (`settlementFeePercentage` = the cap APR on notional). */
export type RebateMode = 'relative' | 'absolute';

/** GET /api/boros/rebate — the logged-in account's settlement-fee rebate config,
 * for the FORWARD numbers the terminal reprices client-side. null when this
 * install holds no agent key or the account is not rebated. One rate at a time
 * (no history — the config is the account's ActorAddress doc). */
export interface Rebate {
  mode: RebateMode;
  /** RELATIVE: the fraction of the settlement fee still PAID, in [0, 1).
   * ABSOLUTE: the cap APR on notional (> 0). */
  settlementFeePercentage: number;
  /** RELATIVE only: the rebated share as integer bps, round((1 − pct) × 1e4). */
  rebateBps: number | null;
  /** Window start (unix sec), null = from the beginning. */
  startTimestamp: number | null;
  /** Window end (unix sec, exclusive), null = still active. */
  endTimestamp: number | null;
  /** Covered markets, null = all markets. */
  marketIds: number[] | null;
  marketFeeOverrides?: RebateMarketOverride[];
  /** Whether the window contains now (the backend's own reading). */
  active: boolean;
}

export interface RebateMarketOverride {
  marketId: number;
  settlementFeePercentage: number;
  rebateBps: number | null;
}

// ---------------------------------------------------------------------------
// GET /api/asset-view/:address — mirror of src/server/routes/assetView.ts.
// The ASSET-GROUPED tracking view: every leg grouped by underlying asset,
// numbers are venue-reported lifetime sums since a caller-chosen start.
// ---------------------------------------------------------------------------

export interface AssetPerpOpen {
  symbol: string;
  venue: string;
  side: 'LONG' | 'SHORT';
  /** |qty| in the base coin. */
  qty: number;
  notionalUsd: number;
  entryPrice: number;
  markPrice: number;
  leverage: number;
  upnlUsd: number;
  /** Venue cumulative funding for the CURRENT position (signed, + = received). */
  fundingUsd: number;
  /** Cumulative trading fees, positive cost. */
  feesUsd: number;
  imUsd: number;
  openedAt: number | null;
  quoteTwin?: boolean;
  held?: { sinceSec: number; bookedUsd: number; feesUsd?: number } | null;
  /** The venue's average funding rate over 24 hours, signed for this position (+ = received).
   * Null when no Boros market tells it. */
  fundingApr24h?: number | null;
  /** This venue's perps with no Boros position behind them, in coins, and the
   * funding they settled since the gap opened. Null when covered or unknown. */
  unhedged?: { sinceSec: number; gapQty: number; fundingUsd: number } | null;
}

/** Closed positions since the start date, aggregated per symbol. */
export interface AssetPerpClosed {
  symbol: string;
  venue: string;
  closedPnlUsd: number;
  fundingUsd: number;
  feesUsd: number;
  count: number;
  lastClosedAt: number | null;
  /** Funding/fees zeroed here because the surviving open position's
   * cumulatives already carry them (split-position dedupe, by position id —
   * a reopen is a new id and keeps its own books). */
  dedupedIntoOpen?: boolean;
  rows: AssetPerpClosedRow[];
}

export interface AssetPerpClosedRow {
  closedAt: number | null;
  qty: number;
  openPx: number;
  closePx: number;
  priceUsd: number;
  fundingUsd: number;
  feesUsd: number;
  complete: boolean;
  dedupedIntoOpen: boolean;
}

export interface AssetBorosOpen {
  marketId: number;
  venue: string;
  spreadVenues: [string, string] | null;
  maturity: number;
  collateral: string;
  /** LONG = pays fixed, receives floating (hedges a LONG perp's funding). */
  side: 'LONG' | 'SHORT';
  /** |notionalSize| in the collateral token. */
  sizeToken: number;
  notionalUsd: number;
  entryApr: number | null;
  markApr: number;
  floatingApr: number;
  /** The mark rate at which the venue liquidates this leg, as it reports it
   * (a rate, unscaled). Null when none; absent only on an older server. */
  liquidationApr?: number | null;
  /** Suggested liquidation rate: 5% APR past the mark. Absent on an older server. */
  suggestedLiquidationApr?: number | null;
  /** USD of margin that moves the liquidation rate out to the suggested one;
   * 0 when already there. Absent on an older server. */
  toSuggestedUsd?: number | null;
  /** The same top-up in the collateral token. Absent on an older server. */
  toSuggestedToken?: number | null;
  /** The margin account this position draws on; cash added to a cross
   * account backs every position on it. Absent on an older server. */
  marginMode?: 'cross' | 'isolated';
  /** Cumulative settlement of the CURRENT position (display only — totals
   * come from borosHistory, which covers the same flows plus closed legs). */
  settleUsd: number;
  /** Mark value of the remaining rate stream (excluded from headline PnL). */
  mtmUsd: number;
  imUsd: number;
  /** Settlement fee as an APR fraction, charged on notional to maturity.
   * UNAVOIDABLE (it accrues however you enter or roll), so the locked rate
   * is quoted NET of it. Optional only for an older server. */
  settleFeeApr?: number;
}

/** Per-market history sums since the start date — open, closed and matured
 * positions uniformly (settlements and fills are account-level events). */
export interface AssetBorosHistory {
  marketId: number;
  venue: string;
  spreadVenues: [string, string] | null;
  maturity: number;
  /** Σ settlements, net of per-settlement fees. */
  settleUsd: number;
  /** Fees inside that net, positive (display; never re-subtract). */
  settleFeeUsd: number;
  /** Σ CrossEx settlement-fee rebate the backend attributed to this market's
   * windowed settlements — a positive credit ADDED to PnL. 0/absent when the
   * account is not rebated or on an older server. */
  rebateUsd?: number;
  /** Σ realized trade PnL, net of trade fees. */
  tradePnlUsd: number;
  /** Fees inside that net, positive (display; never re-subtract). */
  tradeFeeUsd: number;
  /** Largest |position| at any settlement in the window — the leg's
   * notional footprint (token units / USD at today's price). */
  peakSizeToken?: number;
  peakNotionalUsd?: number;
  /** Earliest settlement/trade in the window — proxy for when the leg
   * opened (hourly settlements ⇒ at most an hour late; clipped to the
   * window start). 0/absent = no events. */
  firstEventSec?: number;
  /** The fixed rate the position locked (size-weighted over its opening
   * fills, replayed from the fill feed) — survives maturity and closure.
   * Null/absent when no opening fill is in the window or an older server. */
  entryApr?: number | null;
  side?: 'LONG' | 'SHORT' | null;
}

/** One Boros margin bucket — the cross bucket of a collateral token, or one
 * isolated position's bucket. USD fields are null when the collateral token
 * has no live price; health is price-independent either way. */
export interface AssetBorosMargin {
  tokenId: number;
  collateral: string;
  isCross: boolean;
  /** The market an isolated bucket backs; absent for the cross bucket. */
  marketId?: number;
  /** equity / maintenance margin; above 1 is safe. Null when nothing is at
   * risk (no maintenance margin posted). */
  healthFactor: number | null;
  /** Free collateral in the bucket's token. */
  availableToken: number;
  /** The account's value in its own token. Absent from an older server. */
  equityToken?: number;
  availableUsd: number | null;
  equityUsd: number | null;
  maintMarginUsd: number | null;
  /** An isolated bucket's market venue and coin, for naming it. */
  marketVenue?: string;
  marketBase?: string;
}

export interface AssetGroup {
  base: string;
  supported: boolean;
  /** USD price of the underlying (0 = unknown). */
  priceUsd: number;
  /** Earliest activity instant in THIS asset's sums (APR clock floor). */
  earliestSec: number | null;
  /** Each held venue's 7-day average funding rate, longs-pay sign. */
  fundingApr7d?: Record<string, number>;
  perpOpen: AssetPerpOpen[];
  perpClosed: AssetPerpClosed[];
  borosOpen: AssetBorosOpen[];
  borosHistory: AssetBorosHistory[];
}

export interface AssetViewPrefs {
  sinceByAsset: Record<string, number>;
  exclusions: Record<string, number | { qty: number; at?: number } | 'all'>;
  legSince: Record<string, number>;
}

export interface AssetViewResponse {
  sinceSec: number;
  nowSec: number;
  defaultSinceSec: number | null;
  assets: AssetGroup[];
  /** One row per Boros margin bucket (cross + each isolated). Absent only on
   * an older server; empty when the account holds no Boros collateral. */
  borosMargin?: AssetBorosMargin[];
  supportedCoins: string[];
  /** Earliest activity instant in any sum — the APR clock floor. */
  earliestSec: number | null;
  coverage: {
    /** Oldest settlement row read when the page cap was hit; 0 = complete. */
    settlementsFromSec: number;
    /** Oldest closed-position row read when capped; 0 = complete. */
    perpClosedFromSec: number;
    borosTxnsComplete: boolean;
    backfilling: boolean;
  };
  /** Margin-borrow interest paid by the CrossEx account inside the window —
   * account-level, so it is charged on the total and not on any card.
   * Optional only for an older server: absent ⇒ not charged. */
  interest?: {
    paidUsd: number;
    byCoin: Record<string, number>;
    coversFromSec: number;
    available: boolean;
  };
  convertLoss?: {
    lossUsd: number;
    count: number;
    coversFromSec: number;
    available: boolean;
  };
  warnings: string[];
}

export interface InterestFloor {
  wallet: 'USDT' | 'HYPERLIQUID' | 'LIGHTER';
  coin: string;
  floorUsd: number;
}

export interface TelegramInfo {
  connected: boolean;
  state: 'none' | 'connected' | 'replaced' | 'removed';
  settings: { liquidation: boolean; interest: boolean; maturity: boolean; rollover: boolean } | null;
  lastSyncAt: number | null;
  lastSyncError: { at: number; message: string } | null;
  alertWallet?: string | null;
  unlinkedWallet?: string | null;
  alertsPageUrl?: string;
  floors?: InterestFloor[];
}

/** No url: the wallet already has a Telegram chat, so it is linked and nothing opens. */
export type TelegramLinkStart = { url: string; expiresAt: number } | { url: null; expiresAt: null };

export interface TelegramLinkStatus {
  status: 'none' | 'pending' | 'confirmed' | 'expired';
  url: string | null;
  expiresAt: number | null;
}

export interface TwapInput {
  durationSec?: number;
  intervalSec?: number;
  sliceQty?: string;
  slices?: number;
}
