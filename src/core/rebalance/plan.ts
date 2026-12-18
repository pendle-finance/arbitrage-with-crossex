import { type NormalizedBook, parseBinanceBook, touchOf } from '../estimate/books';
import type { VenueFeeRow } from '../estimate/fees';
import { walkBook } from '../estimate/fill';
import { floorDecimalString, floorToStep, parseSymbol, roundToStep } from '../numbers';
import { splitSlices, TWAP_LIMITS } from '../twap';
import {
  borrowImRateOf,
  convertMinOf,
  driftUsdOf,
  lotOf,
  MARGIN_CONVERT_FEE,
  marketCapUsd,
  minQtyOf,
  type PerpRule,
  planRealize,
  paysOn,
  positiveOf,
  profitPoolOf,
  type RealizeEstimate,
  type RealizeExec,
  type RealizeLeg,
  type RealizePerp,
  type RealizePlan,
  realizePlanOf,
  type RealizeRefusal,
  realizedNetUsd,
  slicedEstimateOf,
  twapEstimateOf,
  USDT_CONVERT_MIN,
} from './realize';
import {
  impactOf,
  needsTwap,
  type SliceOption,
  sliceOptions,
  twapCountOf,
  type TwapDefault,
  twapDefaultOf,
  twapQtysFor,
  twapRunSecOf,
  twapSlicesOf,
  type WholeOrder,
} from './slices';

export const USDC_WALLET = { coin: 'USDC', venue: 'HYPERLIQUID' } as const;
export const LIGHTER_WALLET = { coin: 'USDC', venue: 'LIGHTER' } as const;
export const USDT_WALLET = { coin: 'USDT', venue: 'CROSSEX' } as const;
export const SPOT_SYMBOL = 'GATE_SPOT_USDC_USDT';
export const SPOT_PAIR = 'USDC_USDT';
export const HYPERLIQUID_FREE_BORROW_USDC = 10_000;
export const CONVERT_RATE = 0.002;
export const CONVERT_MAX = 500_000;
/** A pair's USDT half is its USDC half x bid x 0.998, so 495,000 keeps that half under Gate's 500,000 Convert cap while the USDC bid is at most 1.0121. */
export const PAIR_CONVERT_MAX = 495_000;
export const HYPERLIQUID_DEPOSIT_FEE_USD = 0.05;
export const HYPERLIQUID_WITHDRAW_FEE_USD = 1;
export const HYPERLIQUID_MIN_USDC = 11;
export const LIGHTER_DEPOSIT_FEE_USD = 1.03;
export const APP_FLOOR = 1.12;
export const BORROW_INITIAL_MARGIN = 0.2;
export const MIN_TRANSFER = 0.00001;
export const SPOT_MIN_QUOTE_USDT = 3;
export const SPOT_ORDER_MAX_USDC = 4_900_000;
export const SPOT_MARKET_MAX_USDT = 5_000_000;
const SPOT_ORDER_SHARE = 0.98;
/** How long the mix's rounds may run before it Converts the rest. */
const MIX_MAX_SECONDS = 900;
/** Rounds a Spot loop may take before it stops being a route: 100 rounds is
 * over three hours at the fastest hop. Past it the row stays, closed, with
 * the reason, so the trader still sees what the loop would have cost. */
const LOOP_ROUND_CAP = 100;
const LOOP_CAP_REASON = `Spot loop would take more than ${LOOP_ROUND_CAP} rounds.`;
export const DUST_USDC = 1;
/** Clear debt works to the cent. A borrow under a dollar is still a borrow,
 * and Gate quotes a Convert down to 0.01 USDT (probed 2026-09-20), so the
 * dollar floor that stops a pointless rebalance would only strand the debt. */
export const REPAY_DUST_USDC = 0.01;
const dustOf = (goal: { kind: string }): number => (goal.kind === 'repay' ? REPAY_DUST_USDC : DUST_USDC);
const GATE_HOP_SECONDS = 5;

export type Pool = 'CROSSEX' | 'HYPERLIQUID' | 'LIGHTER';
export type Venue = Exclude<Pool, 'CROSSEX'>;
export const POOLS: readonly Pool[] = ['CROSSEX', 'HYPERLIQUID', 'LIGHTER'];

export const CONVERT_TO: Record<Pool, Pool> = { CROSSEX: 'HYPERLIQUID', HYPERLIQUID: 'CROSSEX', LIGHTER: 'CROSSEX' };
const VENUES: readonly Venue[] = ['HYPERLIQUID', 'LIGHTER'];

interface VenueRule {
  inFeeUsd: number;
  outFeeUsd: number;
  inSeconds: number;
  outSeconds: number;
}

const VENUE: Record<Venue, VenueRule> = {
  HYPERLIQUID: {
    inFeeUsd: HYPERLIQUID_DEPOSIT_FEE_USD,
    outFeeUsd: HYPERLIQUID_WITHDRAW_FEE_USD,
    inSeconds: 125,
    outSeconds: 395,
  },
  LIGHTER: { inFeeUsd: LIGHTER_DEPOSIT_FEE_USD, outFeeUsd: 0, inSeconds: 230, outSeconds: 180 },
};

export const walletKey = (coin: string, venue: string): string => `${coin}/${venue}`;

export const GATE_WALLET = { coin: 'USDC', venue: 'GATE' } as const;

export const poolWallet = (pool: Pool): { coin: string; venue: string } =>
  pool === 'CROSSEX' ? USDT_WALLET : { coin: 'USDC', venue: pool };

export const isVenue = (value: string): value is Venue => (VENUES as readonly string[]).includes(value);

const PAUSED_REASON = 'Gate paused USDC transfers.';
const CLOSED_REASON = 'The spot market for USDC is closed.';
const NO_ROUND_REASON = 'Not enough free margin for an 11 USDC round.';
const NO_CASH_REASON = 'Not enough cash for an 11 USDC round.';
const USDT_SHORT_REASON = 'A Convert between Hyperliquid and Lighter needs USDT · CrossEx cash of -1 or more.';
const underMinimumReason = (minimum: number): string => `The move is under the ${minimum} USDC minimum.`;

export type GateAccount = 'SPOT' | 'CROSSEX' | 'CROSSEX_GATE' | 'CROSSEX_HYPERLIQUID' | 'CROSSEX_LIGHTER';
export type TransferCoin = 'USDT' | 'USDC';
export type RouteName = 'mix' | 'loop' | 'convert';

/**
 * What the plan is for. Every stage downstream — gaps, moves, the solve,
 * routes, costs, the after-picture — reads one thing: a target equity per
 * pool. The goal is how that target is chosen.
 * - `even`: each pool's share of total equity, by position size. Needs legs.
 * - `repay`: every negative pool to 0, funded by the largest positive pool
 *   first, each capped by its CASH (equity holds unrealised PnL that cannot
 *   move), then the next.
 * - `custom`: send exactly `amount` from one pool to another.
 */
export type Goal =
  | { kind: 'even' }
  | { kind: 'repay' }
  | { kind: 'custom'; from: Pool; to: Pool; amount: number };
export type GoalKind = Goal['kind'];
export const EVEN_GOAL: Goal = { kind: 'even' };
export const REPAY_GOAL: Goal = { kind: 'repay' };

export interface WalletTarget {
  coin: string;
  venue: string;
  equity: number;
}

export interface AssetLike {
  coin?: string;
  exchangeType?: string;
  balance?: string;
  availableBalance?: string;
  upnl?: string;
  equity?: string;
  liability?: string;
  borrowingInitialMargin: string;
  borrowingMaintenanceMargin: string;
}

export interface AccountLike {
  availableMargin: string;
  marginBalance: string;
  initialMargin: string;
  assets?: AssetLike[];
}

export interface RateLike {
  coin: string;
  exchangeType: string;
  hourInterestRate: string;
}

/** Interest paid since Gate's history floor, by wallet key. See interestLedger.ts. */
export type InterestPaidLike = Record<string, number>;

export interface Bucket {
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

export interface CoinRuleLike {
  coin: string;
  minTransAmount: number | string;
  estFee: number | string;
  isDisabled: number | string;
}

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
  /** Everything the route costs: fees plus price impact. Routes are picked on it. */
  costUsd: number;
  /** The part of `costUsd` that is price, not fee: USDC bought above $1 or
   * sold below it, and depth walked past the top of the book. Shown apart so
   * the fee reads as what Gate and the venues charge. */
  priceImpactUsd: number;
  /** What a USDC price on the route's side of $1 earns. `costUsd` leaves it
   * out, so a small price move never fails the start check; what the trader
   * sees is `netCostUsd`. */
  priceGainUsd: number;
  seconds: number;
  rounds: number;
  oneMoreRoundCostUsd: number | null;
  beyondBook: boolean;
  marginFreedUsd: number;
  savesPerDayUsd: number;
  after: WalletAfter[];
  steps: PlannedStep[];
  idleSale: IdleSale | null;
}

export interface IdleSale {
  usdc: number;
  at: number;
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
  realize: RealizePlan | null;
  customMaxUsd: number | null;
  customMinUsd?: number;
}

export interface PlanInputs {
  coins: CoinRuleLike[];
  spotRule: { state: string; maxMarketSize?: string | null } | null;
  spotTakerRate: number;
  ask: number | null;
  bid: number | null;
  asks?: BookLevel[];
  bids?: BookLevel[];
  notional: Readonly<Record<string, number>>;
  perps?: RealizePerp[];
  books?: Record<string, NormalizedBook | null>;
  feeRows?: VenueFeeRow[];
  perpRules?: Record<string, PerpRule>;
  driftBp?: Record<string, number>;
  availableMargin?: number;
  twapSlices?: number;
  twapSliceSec?: number;
  realizeExec?: RealizeExec;
  realizeTakerAfterSec?: number | null;
  /** The exchange a realize closes on; unset, any with a winning leg. */
  realizeExchange?: string;
}

export type BookLevel = [price: number, size: number];

export interface SpotDepth {
  ask: number;
  bid: number;
  asks: BookLevel[];
  bids: BookLevel[];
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

type PathRule = Omit<TransferPath, 'max'>;

const PATHS: PathRule[] = [
  { coin: 'USDT', from: 'SPOT', to: 'CROSSEX', min: MIN_TRANSFER, feeUsd: 0, seconds: 3 },
  { coin: 'USDT', from: 'CROSSEX', to: 'SPOT', min: MIN_TRANSFER, feeUsd: 0, seconds: 3 },
  { coin: 'USDC', from: 'SPOT', to: 'CROSSEX_GATE', min: MIN_TRANSFER, feeUsd: 0, seconds: 5 },
  { coin: 'USDC', from: 'CROSSEX_GATE', to: 'SPOT', min: MIN_TRANSFER, feeUsd: 0, seconds: 5 },
  {
    coin: 'USDC',
    from: 'SPOT',
    to: 'CROSSEX_HYPERLIQUID',
    min: HYPERLIQUID_MIN_USDC,
    feeUsd: HYPERLIQUID_DEPOSIT_FEE_USD,
    seconds: 120,
  },
  {
    coin: 'USDC',
    from: 'CROSSEX_HYPERLIQUID',
    to: 'SPOT',
    min: HYPERLIQUID_MIN_USDC,
    feeUsd: HYPERLIQUID_WITHDRAW_FEE_USD,
    seconds: 400,
  },
  { coin: 'USDC', from: 'SPOT', to: 'CROSSEX_LIGHTER', min: HYPERLIQUID_MIN_USDC, feeUsd: LIGHTER_DEPOSIT_FEE_USD, seconds: 230 },
  { coin: 'USDC', from: 'CROSSEX_LIGHTER', to: 'SPOT', min: HYPERLIQUID_MIN_USDC, feeUsd: 0, seconds: 180 },
];

const CROSSEX_VENUE: Record<Exclude<GateAccount, 'SPOT'>, string> = {
  CROSSEX: USDT_WALLET.venue,
  CROSSEX_GATE: GATE_WALLET.venue,
  CROSSEX_HYPERLIQUID: USDC_WALLET.venue,
  CROSSEX_LIGHTER: LIGHTER_WALLET.venue,
};

const VENUE_WALLETS: readonly GateAccount[] = ['CROSSEX_HYPERLIQUID', 'CROSSEX_LIGHTER'];

function num(s: string | undefined): number {
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

export function floorCents(value: number): number {
  return Number(roundToStep(value, '0.01', 'down'));
}

export function nearestCents(value: number): number {
  return Number(roundToStep(value, '0.01', 'nearest'));
}

export function ceilCents(value: number): number {
  return Number(roundToStep(value, '0.01', 'up'));
}

function positive(value: number | null): number | null {
  return value !== null && value > 0 ? value : null;
}

export function spotOrderMax(price: number, maxMarketSize?: number | null): number {
  const quoted = Number.isFinite(price) && price > 0 ? price : 1;
  const ruled =
    typeof maxMarketSize === 'number' && Number.isFinite(maxMarketSize) && maxMarketSize > 0
      ? SPOT_ORDER_SHARE * maxMarketSize
      : Infinity;
  return floorCents(Math.min(SPOT_ORDER_MAX_USDC, (SPOT_ORDER_SHARE * SPOT_MARKET_MAX_USDT) / quoted, ruled));
}

export function bookLevels(body: unknown): Pick<SpotDepth, 'asks' | 'bids'> {
  const book = parseBinanceBook(body);
  return { asks: book?.asks ?? [], bids: book?.bids ?? [] };
}

function priced(levels: BookLevel[], usdc: number, top: number): { usdt: number; beyond: boolean } {
  const walked = levels.length > 0 ? walkBook(levels, usdc) : null;
  return walked ? { usdt: walked.avgPrice * usdc, beyond: walked.exhausted } : { usdt: usdc * top, beyond: false };
}

export const buyCostUsdt = (usdc: number, depth: Pick<SpotDepth, 'ask' | 'asks'>): number =>
  priced(depth.asks, usdc, depth.ask).usdt;

export const sellProceedsUsdt = (usdc: number, depth: Pick<SpotDepth, 'bid' | 'bids'>): number =>
  priced(depth.bids, usdc, depth.bid).usdt;

export function buyableUsdc(usdt: number, depth: Pick<SpotDepth, 'ask' | 'asks'>): number {
  let left = usdt;
  let usdc = 0;
  let last = 0;
  for (const [price, size] of depth.asks) {
    if (left <= 0) break;
    if (!(price > 0) || !(size > 0)) continue;
    const take = Math.min(size, left / price);
    usdc += take;
    left -= take * price;
    last = price;
  }
  if (last === 0) return usdt / depth.ask;
  return left > 0 ? usdc + left / last : usdc;
}

const outFee = (pool: Pool): number => (pool === 'CROSSEX' ? 0 : VENUE[pool].outFeeUsd);
const inFee = (pool: Pool): number => (pool === 'CROSSEX' ? 0 : VENUE[pool].inFeeUsd);

export const roundSeconds = (from: Pool, to: Pool): number =>
  (from === 'CROSSEX' ? GATE_HOP_SECONDS : VENUE[from].outSeconds) +
  (to === 'CROSSEX' ? GATE_HOP_SECONDS : VENUE[to].inSeconds);

export const spotArrivalFor = (from: Pool, move: number): number => floorCents(move - outFee(from));

export const arrivesFor = (from: Pool, to: Pool, move: number): number => floorCents(move - outFee(from) - inFee(to));

export const roundMinimum = (from: Pool, to: Pool, minimum = HYPERLIQUID_MIN_USDC): number =>
  from !== 'CROSSEX' && to !== 'CROSSEX' ? minimum + outFee(from) : minimum;

export function notionalByWallet(legs: readonly { exchange: string; value: number }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const leg of legs) {
    const wallet = isVenue(leg.exchange) ? poolWallet(leg.exchange) : USDT_WALLET;
    const key = walletKey(wallet.coin, wallet.venue);
    out[key] = (out[key] ?? 0) + Math.abs(leg.value);
  }
  return out;
}

export function bucketsFrom(account: AccountLike, rates: RateLike[], interestPaid: InterestPaidLike): Bucket[] {
  return (account.assets ?? []).map((asset) => {
    const coin = asset.coin ?? '';
    const venue = asset.exchangeType ?? '';
    const equity = num(asset.equity);
    const borrow = num(asset.liability);
    const rate = rates.find((r) => r.coin === coin && r.exchangeType === venue);
    const hourly = rate ? num(rate.hourInterestRate) : 0;
    const paid = interestPaid[walletKey(coin, venue)];
    const interestPaidUsd = Number.isFinite(paid) ? paid : 0;
    return {
      coin,
      venue,
      cash: num(asset.balance),
      upnl: num(asset.upnl),
      equity,
      borrow,
      imHeldUsd: num(asset.borrowingInitialMargin),
      mmHeldUsd: num(asset.borrowingMaintenanceMargin),
      interestPaidUsd,
      interestPerDayUsd: chargedBorrow({ coin, venue }, borrow) * hourly * 24,
      ratePerYear: rate ? hourly * 24 * 365 : null,
    };
  });
}

function chargedBorrow(wallet: { coin: string; venue: string }, borrow: number): number {
  const free = isWallet(USDC_WALLET)(wallet) ? HYPERLIQUID_FREE_BORROW_USDC : 0;
  return Math.max(0, borrow - free);
}

export function fit(account: { marginBalance: number; initialMargin: number }, cash: number, equity = Infinity): number {
  const free = account.marginBalance - APP_FLOOR * account.initialMargin;
  const unborrowed = Math.max(0, equity);
  const borrowFloor = APP_FLOOR * BORROW_INITIAL_MARGIN;
  const room = free <= unborrowed ? free : (free + borrowFloor * unborrowed) / (1 + borrowFloor);
  return Number(floorToStep(Math.max(0, Math.min(cash, room)), '0.01'));
}

function repayment(
  bucket: Bucket | undefined,
  receives: number,
): Pick<RoutePlan, 'savesPerDayUsd' | 'marginFreedUsd'> {
  if (!bucket || bucket.borrow <= 0) return { savesPerDayUsd: 0, marginFreedUsd: 0 };
  const repaid = Math.min(receives, bucket.borrow);
  const chargedBefore = chargedBorrow(bucket, bucket.borrow);
  const perDayAfter =
    chargedBefore > 0 ? (bucket.interestPerDayUsd * chargedBorrow(bucket, bucket.borrow - repaid)) / chargedBefore : 0;
  return {
    savesPerDayUsd: Math.max(0, bucket.interestPerDayUsd - perDayAfter),
    marginFreedUsd: (repaid * bucket.imHeldUsd) / bucket.borrow,
  };
}

const isWallet = (w: { coin: string; venue: string }) => (b: { coin?: string; venue?: string; exchangeType?: string }) =>
  b.coin === w.coin && (b.venue ?? b.exchangeType) === w.venue;

interface CoinRule {
  min: number | null;
  fee: number | null;
  isDisabled: boolean;
}

function finiteOrNull(value: number | string): number | null {
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function coinRule(coins: CoinRuleLike[], coin: TransferCoin): CoinRule | null {
  const rule = coins.find((c) => c.coin === coin);
  if (!rule) return null;
  return {
    min: positive(finiteOrNull(rule.minTransAmount)),
    fee: finiteOrNull(rule.estFee),
    isDisabled: Number(rule.isDisabled) === 1,
  };
}

interface Holding {
  cash: number;
  equity: number;
}

interface Move {
  from: Pool;
  to: Pool;
  check: Pool;
}

interface Wallets {
  usdt: Holding;
  gate: Holding;
  venues: Record<Venue, Holding>;
}

interface Book extends Wallets, SpotDepth {
  gateMovable: number;
  buckets: Partial<Record<Pool, Bucket>>;
  pools: Pool[];
  notional: Record<Pool, number>;
  shares: Record<Pool, number>;
  goal: Goal;
  /** Fixed target equity per pool for `repay` and `custom`. The `even` goal
   * re-derives its target from the run, so fees are shared by position size. */
  targets: Record<Pool, number>;
  marginBalance: number;
  initialMargin: number;
  takerRate: number;
  minimum: number;
  buyMax: number;
  sellMax: number;
}

interface Run extends Wallets {
  gateMovable: number;
  received: Record<Pool, number>;
  costUsd: number;
  /** The share of costUsd that is price impact, not fee. */
  impactUsd: number;
  gainUsd: number;
  steps: PlannedStep[];
  idleSale: IdleSale | null;
  cashLimited: boolean;
  usdtShort: boolean;
  beyondBook: boolean;
}

type Sizer = (cap: number, left: number, minimum: number) => number;

const holdingOf = (bucket: Bucket | undefined): Holding => ({ cash: bucket?.cash ?? 0, equity: bucket?.equity ?? 0 });

const shifted = (holding: Holding, delta: number): Holding => ({
  cash: holding.cash + delta,
  equity: holding.equity + delta,
});

const fillCap: Sizer = (cap, left) => floorCents(Math.min(cap, left));

const leaveMinimum: Sizer = (cap, left, minimum) => {
  const size = fillCap(cap, left, minimum);
  const rest = floorCents(left - size);
  const shrunk = floorCents(left - minimum);
  return rest > 0 && rest < minimum && shrunk >= minimum ? shrunk : size;
};

const equityOf = (wallets: Wallets, pool: Pool): number =>
  pool === 'CROSSEX' ? wallets.usdt.equity + wallets.gate.cash : wallets.venues[pool].equity;

function shiftPool(run: Run, pool: Pool, delta: number): void {
  if (pool === 'CROSSEX') run.usdt = shifted(run.usdt, delta);
  else run.venues[pool] = shifted(run.venues[pool], delta);
}

/** Cash a pool can send. Equity is not the limit: unrealised PnL cannot move. */
function sendableCash(wallets: Wallets & { gateMovable: number }, from: Pool): number {
  if (from === 'CROSSEX') return Math.max(0, wallets.usdt.cash) + wallets.gateMovable;
  return Math.max(0, wallets.venues[from].cash);
}

/** What a move may take from its sender. Repay stops at the sender's equity
 * as well: cash past it is cover for an open loss, and sending it would make
 * the sender the borrower, so the debt would only change wallets. */
function sendingCash(book: Book, run: Run, move: Move): number {
  const cash = sendableCash(run, move.from);
  return book.goal.kind === 'repay' ? Math.min(cash, Math.max(0, equityOf(run, move.from))) : cash;
}

function roundCash(book: Book, run: Run, move: Move): number {
  if (move.from !== 'CROSSEX') return sendingCash(book, run, move);
  const cash = Math.max(0, run.usdt.cash);
  const buyable =
    book.asks.length === 0
      ? cash / Math.max(1, book.ask * (1 + book.takerRate))
      : Math.min(cash, buyableUsdc(cash / (1 + book.takerRate), book));
  return Math.min(buyable + run.gateMovable, sendingCash(book, run, move));
}

const orderMaxOf = (book: Book, move: Move): number =>
  move.from === 'CROSSEX' ? book.buyMax : move.to === 'CROSSEX' ? book.sellMax : Infinity;

function sendingEquity(run: Run, move: Move): number {
  if (move.from === 'CROSSEX') return Math.max(0, run.usdt.equity) + run.gateMovable;
  return run.venues[move.from].equity;
}

const borrowOf = (holding: Holding): number => Math.max(0, -holding.equity);

function marginsOf(book: Book, run: Run): { marginBalance: number; initialMargin: number } {
  const moved =
    VENUES.reduce(
      (total, venue) => total + (run.venues[venue].equity - book.venues[venue].equity),
      run.usdt.equity - book.usdt.equity,
    ) +
    (run.gate.equity - book.gate.equity);
  const borrowed = VENUES.reduce(
    (total, venue) => total + Math.max(0, borrowOf(run.venues[venue]) - borrowOf(book.venues[venue])),
    Math.max(0, borrowOf(run.usdt) - borrowOf(book.usdt)),
  );
  const freed = POOLS.reduce(
    (total, pool) => total + repayment(book.buckets[pool], run.received[pool]).marginFreedUsd,
    0,
  );
  return {
    marginBalance: book.marginBalance + moved,
    initialMargin: book.initialMargin - freed + borrowed * BORROW_INITIAL_MARGIN,
  };
}

const borrowLeftOf = (book: Book, run: Run, pool: Pool): number =>
  floorCents(Math.max(0, (book.buckets[pool]?.borrow ?? 0) - run.received[pool]));

function pushRound(book: Book, run: Run, move: Move, figures: Pick<PlannedStep, 'buy' | 'move' | 'arrives'>): void {
  run.steps.push({
    round: run.steps.filter((step) => step.kind === 'round').length + 1,
    kind: 'round',
    ...figures,
    borrowLeft: borrowLeftOf(book, run, move.to),
    seconds: roundSeconds(move.from, move.to),
    from: move.from,
    to: move.to,
  });
}

function roundInto(book: Book, run: Run, move: Move, size: number): void {
  const venue = move.to as Venue;
  const fromGate = Math.min(run.gateMovable, size);
  const buy = floorCents(size - fromGate);
  const arrives = arrivesFor(move.from, venue, size);
  const paid = priced(book.asks, buy, book.ask);
  run.usdt = shifted(run.usdt, -paid.usdt * (1 + book.takerRate));
  run.gate = shifted(run.gate, -fromGate);
  run.gateMovable -= fromGate;
  run.venues[venue] = shifted(run.venues[venue], arrives);
  run.received[venue] += arrives;
  run.beyondBook ||= paid.beyond;
  const impact = buy * Math.max(0, book.ask - 1) + Math.max(0, paid.usdt - buy * book.ask);
  run.costUsd += VENUE[venue].inFeeUsd + impact + paid.usdt * book.takerRate;
  run.impactUsd += impact;
  run.gainUsd += Math.max(0, impact - (paid.usdt - buy));
  pushRound(book, run, move, { buy, move: size, arrives });
}

function sellUsdc(book: Book, run: Run, move: Move, arrived: number): void {
  const sold = arrived + run.gateMovable;
  if (run.gateMovable > 0 && run.idleSale === null) run.idleSale = { usdc: floorCents(run.gateMovable), at: run.steps.length + (arrived > 0 ? 1 : 0) };
  const sale = priced(book.bids, sold, book.bid);
  const gained = sale.usdt * (1 - book.takerRate);
  run.usdt = shifted(run.usdt, gained);
  run.gate = shifted(run.gate, -run.gateMovable);
  run.gateMovable = 0;
  if (move.to === 'CROSSEX') run.received.CROSSEX += gained;
  run.beyondBook ||= sale.beyond;
  const impact = sold * Math.max(0, 1 - book.bid) + Math.max(0, sold * book.bid - sale.usdt);
  run.costUsd += impact + sale.usdt * book.takerRate;
  run.impactUsd += impact;
  run.gainUsd += Math.max(0, impact - (sold - sale.usdt));
}

function roundOut(book: Book, run: Run, move: Move, size: number): void {
  const venue = move.from as Venue;
  const arrives = arrivesFor(venue, move.to, size);
  run.venues[venue] = shifted(run.venues[venue], -size);
  run.costUsd += VENUE[venue].outFeeUsd;
  sellUsdc(book, run, move, arrives);
  pushRound(book, run, move, { buy: 0, move: size, arrives });
}

function roundAcross(book: Book, run: Run, move: Move, size: number): void {
  const from = move.from as Venue;
  const to = move.to as Venue;
  const arrives = arrivesFor(from, to, size);
  run.venues[from] = shifted(run.venues[from], -size);
  run.venues[to] = shifted(run.venues[to], arrives);
  run.received[to] += arrives;
  run.costUsd += VENUE[from].outFeeUsd + VENUE[to].inFeeUsd;
  pushRound(book, run, move, { buy: 0, move: size, arrives });
}

const touchesUsdt = (move: { from: Pool; to: Pool }): boolean => move.from === 'CROSSEX' || move.to === 'CROSSEX';

export const priceOrOne = (price: number | null | undefined): number =>
  typeof price === 'number' && Number.isFinite(price) && price > 0 ? price : 1;

function convertPrice(move: Move, ask: number, bid: number): number {
  if (move.from === 'CROSSEX') return 1 / ask;
  return move.to === 'CROSSEX' ? bid : bid / ask;
}

function convertRest(book: Book, run: Run, move: Move, left: number): void {
  if (touchesUsdt(move) && run.gateMovable * book.bid >= SPOT_MIN_QUOTE_USDT) sellUsdc(book, run, move, 0);
  const holding = move.from === 'CROSSEX' ? run.usdt : run.venues[move.from];
  const room = book.goal.kind === 'repay' ? Math.min(holding.cash, holding.equity) : holding.cash;
  const size = floorCents(Math.min(left, Math.max(0, room)));
  const ask = priceOrOne(book.ask);
  const bid = priceOrOne(book.bid);
  if (size <= 0) return;
  if (!touchesUsdt(move) && floorCents(size * (1 - CONVERT_RATE) * bid + Math.min(0, run.usdt.cash)) < USDT_CONVERT_MIN) return;
  if (!touchesUsdt(move) && run.usdt.cash < -DUST_USDC) run.usdtShort = true;
  const kept = touchesUsdt(move) ? 1 - CONVERT_RATE : (1 - CONVERT_RATE) ** 2;
  const arrives = floorCents(size * kept * convertPrice(move, ask, bid));
  const fee = touchesUsdt(move) ? size * CONVERT_RATE : size - size * kept;
  shiftPool(run, move.from, -size);
  shiftPool(run, move.to, arrives);
  run.received[move.to] += arrives;
  const impact = size * kept * (1 - convertPrice(move, Math.max(1, ask), Math.min(1, bid)));
  run.costUsd += fee + impact;
  run.impactUsd += impact;
  run.gainUsd += Math.max(0, impact - size * kept * (1 - convertPrice(move, ask, bid)));
  run.steps.push({
    round: null,
    kind: 'convert',
    buy: 0,
    move: size,
    arrives,
    borrowLeft: borrowLeftOf(book, run, move.to),
    seconds: 0,
    from: move.from,
    to: move.to,
  });
}

function startRun(book: Book): Run {
  return {
    usdt: book.usdt,
    gate: book.gate,
    venues: { ...book.venues },
    gateMovable: book.gateMovable,
    received: { CROSSEX: 0, HYPERLIQUID: 0, LIGHTER: 0 },
    costUsd: 0,
    impactUsd: 0,
    gainUsd: 0,
    steps: [],
    idleSale: null,
    cashLimited: false,
    usdtShort: false,
    beyondBook: false,
  };
}

function simulate(book: Book, moves: Move[], amounts: number[], maxRounds: number[], size: Sizer): Run {
  const run = startRun(book);
  moves.forEach((move, index) => {
    const round = move.from === 'CROSSEX' ? roundInto : move.to === 'CROSSEX' ? roundOut : roundAcross;
    const minimum = roundMinimum(move.from, move.to, book.minimum);
    const orderMax = orderMaxOf(book, move);
    let left = amounts[index];
    let rounds = 0;
    while (left > 0 && rounds < maxRounds[index]) {
      const room = fit(marginsOf(book, run), roundCash(book, run, move), sendingEquity(run, move));
      const next = size(Math.min(room, orderMax), left, minimum);
      if (next <= 0 || next < minimum) break;
      round(book, run, move, next);
      rounds += 1;
      left = floorCents(left - next);
    }
    if (left > 0) convertRest(book, run, move, left);
  });
  return run;
}

function targetOf(book: Book, run: Run, pool: Pool): number {
  if (book.goal.kind !== 'even') return book.targets[pool];
  const total = book.pools.reduce((sum, pool) => sum + floorCents(equityOf(run, pool)), 0);
  return total * book.shares[pool];
}

function stillShort(book: Book, run: Run, move: Move): boolean {
  const own = floorCents(equityOf(run, move.check));
  const target = targetOf(book, run, move.check);
  return move.check === move.to ? own < target : own > target;
}

function solve(book: Book, moves: Move[], start: number[], maxRounds: number[], size: Sizer): Run {
  const amounts = [...start];
  const limited = moves.map(() => false);
  for (let pass = 0; pass < moves.length; pass += 1) {
    moves.forEach((move, index) => {
      const attempt = (cents: number): Run => {
        amounts[index] = cents / 100;
        return simulate(book, moves, amounts, maxRounds, size);
      };
      let lo = 0;
      let hi = Math.round(floorCents(sendingCash(book, startRun(book), move)) * 100);
      limited[index] = stillShort(book, attempt(hi), move);
      if (limited[index]) return;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (stillShort(book, attempt(mid), move)) lo = mid;
        else hi = mid;
      }
      // `lo` is the last cent still short of the target, `hi` the first at or
      // past it. Even stops short so no pool overshoots its share. Repay must
      // clear the borrow, and a cent left over is still a borrow, so it takes
      // the first cent that does.
      amounts[index] = (book.goal.kind === 'repay' ? hi : lo) / 100;
    });
  }
  return { ...simulate(book, moves, amounts, maxRounds, size), cashLimited: limited.some(Boolean) };
}

function afterOf(book: Book, run: Run): WalletAfter[] {
  const wallet = (w: { coin: string; venue: string }, holding: Holding): WalletAfter => ({
    coin: w.coin,
    venue: w.venue,
    cash: floorCents(holding.cash),
    equity: floorCents(holding.equity),
  });
  const venues = VENUES.filter((venue) => book.pools.includes(venue) || book.buckets[venue] !== undefined);
  return [
    wallet(USDT_WALLET, run.usdt),
    ...venues.map((venue) => wallet(poolWallet(venue), run.venues[venue])),
    wallet(GATE_WALLET, run.gate),
  ];
}

function routePlan(book: Book, run: Run, reason: string | null): RoutePlan {
  const freed = POOLS.reduce(
    (total, pool) => {
      const repaid = repayment(book.buckets[pool], run.received[pool]);
      return {
        savesPerDayUsd: total.savesPerDayUsd + repaid.savesPerDayUsd,
        marginFreedUsd: total.marginFreedUsd + repaid.marginFreedUsd,
      };
    },
    { savesPerDayUsd: 0, marginFreedUsd: 0 },
  );
  return {
    available: reason === null,
    reason,
    costUsd: nearestCents(run.costUsd),
    priceImpactUsd: Math.min(nearestCents(run.costUsd), nearestCents(run.impactUsd)),
    priceGainUsd: nearestCents(run.gainUsd),
    seconds: run.steps.reduce((total, step) => total + step.seconds, 0),
    rounds: run.steps.filter((step) => step.kind === 'round').length,
    oneMoreRoundCostUsd: null,
    beyondBook: run.beyondBook,
    marginFreedUsd: nearestCents(freed.marginFreedUsd),
    savesPerDayUsd: nearestCents(freed.savesPerDayUsd),
    after: afterOf(book, run),
    steps: run.steps,
    idleSale: run.idleSale,
  };
}

/** What the route is expected to cost once the USDC price counts both ways;
 * below 0, the route is expected to gain. */
export const netCostUsd = (route: Pick<RoutePlan, 'costUsd' | 'priceGainUsd'>): number => nearestCents(route.costUsd - route.priceGainUsd);

const cheaper = (best: RoutePlan, next: RoutePlan): RoutePlan =>
  next.costUsd < best.costUsd || (next.costUsd === best.costUsd && next.seconds < best.seconds) ? next : best;

function blockedReason(inputs: PlanInputs, moves: Move[]): string | null {
  if (coinRule(inputs.coins, 'USDC')?.isDisabled) return PAUSED_REASON;
  if (!moves.some(touchesUsdt)) return null;
  if (inputs.spotRule?.state !== 'live') return CLOSED_REASON;
  if (positive(inputs.ask) === null || positive(inputs.bid) === null) return CLOSED_REASON;
  return null;
}

/**
 * What waiting costs, in dollars: TIME_COST_USD × (e^(seconds / TIME_SCALE) − 1).
 * Exponential so a long route has to save more the longer it runs:
 * 10 min ≈ $0.18, 20 min ≈ $0.40, 1 h ≈ $1.72, 2 h ≈ $6.39,
 * 3 h ≈ $19, 5 h ≈ $147. A 5 h route at $0 loses to a 10 min one at $50.
 */
const TIME_COST_USD = 1;
const TIME_SCALE_SECONDS = 3600;
export const timeCostUsd = (seconds: number): number => TIME_COST_USD * Math.expm1(Math.max(0, seconds) / TIME_SCALE_SECONDS);

/** A route's cost with its time priced in: what the recommendation ranks. */
export const routeScore = (route: Pick<RoutePlan, 'costUsd' | 'seconds'>): number => route.costUsd + timeCostUsd(route.seconds);

/** The open route with the lowest fee-plus-time score. It replaced
 * "cheapest within 15 min", which put a $125 route over a $5 one that took
 * 20 min; pure cheapest would put a 5 h route over a 10 min one. */
function recommend(routes: EvenPlan['routes']): RouteName | null {
  const open = (['mix', 'loop', 'convert'] as const).flatMap((name) => {
    const route = routes[name];
    return route?.available ? [{ name, route }] : [];
  });
  if (open.length === 0) return null;
  return open.reduce((best, next) => {
    const a = routeScore(best.route);
    const b = routeScore(next.route);
    return b < a || (b === a && next.route.seconds < best.route.seconds) ? next : best;
  }).name;
}

function loopReason(book: Book, moves: Move[], loopRun: Run): string | null {
  const stepsOf = (move: Move) => loopRun.steps.filter((step) => step.from === move.from && step.to === move.to);
  const onlyConverts = (move: Move) => stepsOf(move).length > 0 && stepsOf(move).every((step) => step.kind === 'convert');
  const roundsOf = (move: Move) => stepsOf(move).filter((step) => step.kind === 'round').length;
  // A move that used every round it may take and still had cash to Convert
  // is not the route the row names.
  if (moves.some((move) => roundsOf(move) >= LOOP_ROUND_CAP)) return LOOP_CAP_REASON;
  const move = loopRun.steps.some((step) => step.kind === 'round') ? moves.find(onlyConverts) : moves[0];
  if (!move) return null;
  const start = startRun(book);
  const cash = sendingCash(book, start, move);
  const minimum = roundMinimum(move.from, move.to, book.minimum);
  if (fit(marginsOf(book, start), cash, sendingEquity(start, move)) >= minimum) {
    return underMinimumReason(minimum);
  }
  if (cash < minimum) return NO_CASH_REASON;
  return NO_ROUND_REASON;
}

function splitOf(book: Book): WalletShare[] {
  return book.pools.map((pool) => ({
    ...poolWallet(pool),
    notionalUsd: nearestCents(book.notional[pool]),
    share: book.shares[pool],
  }));
}

export const DEBT_STAYS_REASON = 'Clear debt cannot move cash now. The debt is still open.';

const debtStays = (book: Book): boolean => book.goal.kind === 'repay' && sum(POOLS.map((pool) => book.buckets[pool]?.borrow ?? 0)) >= DUST_USDC;

const idleRoute = (book: Book): RoutePlan => ({ ...routePlan(book, startRun(book), debtStays(book) ? DEBT_STAYS_REASON : null), available: false });

const targetRows = (book: Book): WalletTarget[] =>
  book.pools.map((pool) => ({ ...poolWallet(pool), equity: nearestCents(book.targets[pool]) }));

const balancedPlan = (book: Book, shortOfEven: number, noLegs: boolean): EvenPlan => ({
  goal: book.goal,
  balanced: true,
  noLegs,
  moves: 0,
  shortOfEven,
  roundCap: 0,
  split: splitOf(book),
  targets: targetRows(book),
  routes: { mix: null, loop: idleRoute(book), convert: idleRoute(book) },
  recommended: null,
  realize: null,
  customMaxUsd: null,
});

const equityTargets = (wallets: Wallets, pools: Pool[]): Record<Pool, number> => ({
  CROSSEX: pools.includes('CROSSEX') ? equityOf(wallets, 'CROSSEX') : 0,
  HYPERLIQUID: pools.includes('HYPERLIQUID') ? equityOf(wallets, 'HYPERLIQUID') : 0,
  LIGHTER: pools.includes('LIGHTER') ? equityOf(wallets, 'LIGHTER') : 0,
});

/** Every negative pool to 0. The largest positive pool pays first, up to its
 * cash and its equity (see `sendingCash`); what it cannot cover moves to the
 * next. Debt past that stays, and the solve reports it as the short. */
function repayTargets(
  wallets: Wallets & { gateMovable: number },
  pools: Pool[],
  realizable: ReadonlySet<Pool>,
): Record<Pool, number> {
  const targets = equityTargets(wallets, pools);
  let debt = 0;
  for (const pool of pools) {
    if (targets[pool] < 0) {
      debt += -targets[pool];
      targets[pool] = 0;
    }
  }
  const senders = pools.filter((pool) => targets[pool] > 0).sort((a, b) => targets[b] - targets[a]);
  for (const pool of senders) {
    if (debt <= 0) break;
    const gives = floorCents(Math.min(debt, sendableCash(wallets, pool), targets[pool]));
    targets[pool] -= gives;
    debt -= gives;
  }
  for (const pool of senders.filter((sender) => realizable.has(sender))) {
    if (debt <= 0) break;
    const gives = floorCents(Math.min(debt, targets[pool]));
    targets[pool] -= gives;
    debt -= gives;
  }
  return targets;
}

function customTargets(wallets: Wallets, pools: Pool[], goal: Extract<Goal, { kind: 'custom' }>): Record<Pool, number> {
  const targets = equityTargets(wallets, pools);
  targets[goal.from] -= goal.amount;
  targets[goal.to] += goal.amount;
  return targets;
}

function movesFor(pools: Pool[], gaps: Record<Pool, number>, dust: number): Move[] {
  const bySize = (a: Pool, b: Pool): number => Math.abs(gaps[b]) - Math.abs(gaps[a]);
  const senders = pools.filter((pool) => gaps[pool] <= -dust).sort(bySize);
  const receivers = pools.filter((pool) => gaps[pool] >= dust).sort(bySize);
  if (senders.length === 0 || receivers.length === 0) return [];
  if (senders.length === 1) return receivers.map((to) => ({ from: senders[0], to, check: to }));
  return senders.map((from) => ({ from, to: receivers[0], check: from }));
}

function roundBudgets(moves: Move[]): number[][] {
  const seconds = moves.map((move) => roundSeconds(move.from, move.to));
  const budgets: number[][] = [];
  const walk = (index: number, used: number, picked: number[]): void => {
    if (index === moves.length) {
      budgets.push(picked);
      return;
    }
    for (let rounds = 0; used + rounds * seconds[index] <= MIX_MAX_SECONDS; rounds += 1) {
      walk(index + 1, used + rounds * seconds[index], [...picked, rounds]);
    }
  };
  walk(0, 0, []);
  return budgets;
}

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);

export interface Paying {
  from: Pool;
  moveUsd: number;
  cashUsd: number;
}

function payingOf(book: Book, moves: Move[], start: number[], realizable: ReadonlySet<Pool>): Paying | null {
  const senders = [...new Set(moves.map((move) => move.from))].filter((from) => realizable.has(from)).map((from): Paying & { gap: number } => {
    const moveUsd = sum(moves.flatMap((move, index) => (move.from === from ? [start[index]] : [])));
    const cashUsd = sendableCash(book, from);
    return { from, moveUsd, cashUsd, gap: moveUsd - cashUsd };
  });
  const widest = senders.sort((a, b) => b.gap - a.gap)[0];
  return widest && widest.gap >= DUST_USDC ? widest : null;
}

const hasChargedBorrow = (buckets: Bucket[]): boolean =>
  buckets.some((bucket) => isPoolBucket(bucket) && chargedBorrow(bucket, bucket.borrow) > 0);

const isPoolBucket = (bucket: Bucket): boolean => POOLS.some((pool) => isWallet(poolWallet(pool))(bucket));

export function realizeInput(
  buckets: Bucket[],
  account: AccountLike,
  inputs: PlanInputs,
  paying: Paying,
): Parameters<typeof planRealize>[0] {
  const receiver = buckets.find(isWallet(poolWallet(CONVERT_TO[paying.from])));
  const payer = buckets.find(isWallet(poolWallet(paying.from)));
  return {
    pool: paying.from,
    ...(inputs.realizeExchange === undefined ? {} : { exchange: inputs.realizeExchange }),
    moveUsd: paying.moveUsd,
    cashUsd: paying.cashUsd,
    borrowUsd: receiver?.borrow ?? 0,
    availableMargin: inputs.availableMargin ?? num(account.availableMargin),
    ...(payer ? { equityUsd: payer.equity, convertCashUsd: payer.cash } : {}),
    marginBalance: num(account.marginBalance),
    initialMargin: num(account.initialMargin),
    borrowImRate: borrowImRateOf(receiver?.imHeldUsd ?? 0, receiver?.borrow ?? 0),
    perps: inputs.perps ?? [],
    books: inputs.books ?? {},
    feeRows: inputs.feeRows ?? [],
    rules: inputs.perpRules ?? {},
    driftBp: inputs.driftBp,
    twapSlices: inputs.twapSlices,
    twapSliceSec: inputs.twapSliceSec,
    exec: inputs.realizeExec,
    takerAfterSec: inputs.realizeTakerAfterSec,
  };
}

function scaledBorrow(bucket: Bucket, repaid: number): Bucket {
  const borrow = Math.max(0, bucket.borrow - repaid);
  const share = bucket.borrow > 0 ? borrow / bucket.borrow : 1;
  const chargedBefore = chargedBorrow(bucket, bucket.borrow);
  return {
    ...bucket,
    borrow,
    imHeldUsd: bucket.imHeldUsd * share,
    mmHeldUsd: bucket.mmHeldUsd * share,
    interestPerDayUsd: chargedBefore > 0 ? (bucket.interestPerDayUsd * chargedBorrow(bucket, borrow)) / chargedBefore : 0,
  };
}

function afterStepOne(buckets: Bucket[], account: AccountLike, paying: Paying, realize: RealizePlan) {
  const legs = realize.legs;
  const cashIn = sum(legs.map((leg) => leg.realizedUsd - leg.closeFeeUsd - leg.reopenFeeUsd - leg.closeImpactUsd));
  const upnlOut = sum(legs.map((leg) => leg.realizedUsd + leg.reopenImpactUsd));
  const converted = sum(legs.map((leg) => leg.convert?.amount ?? 0));
  const arrives = converted * (1 - CONVERT_RATE);
  const payer = isWallet(poolWallet(paying.from));
  // The job sends every realize Convert to CONVERT_TO, not to the move's receiver.
  const receiver = isWallet(poolWallet(CONVERT_TO[paying.from]));
  const freed = repayment(buckets.find(receiver), arrives).marginFreedUsd;
  const adjusted = buckets.map((bucket): Bucket => {
    if (payer(bucket)) {
      const gained = cashIn - converted;
      return {
        ...scaledBorrow(bucket, Math.max(0, gained)),
        cash: bucket.cash + gained,
        upnl: bucket.upnl - upnlOut,
        equity: bucket.equity + gained - upnlOut,
      };
    }
    if (!receiver(bucket)) return bucket;
    return { ...scaledBorrow(bucket, arrives), cash: bucket.cash + arrives, equity: bucket.equity + arrives };
  });
  const costs = sum(legs.map((leg) => leg.realizedUsd - realizedNetUsd(leg)));
  const marginBalance = num(account.marginBalance) - costs;
  const initialMargin = num(account.initialMargin) - freed;
  return {
    buckets: adjusted,
    account: {
      ...account,
      marginBalance: String(marginBalance),
      initialMargin: String(initialMargin),
      availableMargin: String(marginBalance - initialMargin),
    },
  };
}

function repaidBy(route: RoutePlan, buckets: Bucket[]) {
  return POOLS.reduce(
    (total, pool) => {
      const wallet = poolWallet(pool);
      const bucket = buckets.find(isWallet(wallet));
      if (!bucket) return total;
      const receives = Math.max(0, (route.after.find(isWallet(wallet))?.cash ?? bucket.cash) - bucket.cash);
      const repaid = repayment(bucket, receives);
      const left = Math.max(0, bucket.borrow - receives);
      return {
        savesPerDayUsd: total.savesPerDayUsd + repaid.savesPerDayUsd,
        marginFreedUsd: total.marginFreedUsd + repaid.marginFreedUsd,
        leftUsd: total.leftUsd + left,
        chargedLeftUsd: total.chargedLeftUsd + chargedBorrow(bucket, left),
      };
    },
    { savesPerDayUsd: 0, marginFreedUsd: 0, leftUsd: 0, chargedLeftUsd: 0 },
  );
}

function restated(route: RoutePlan, buckets: Bucket[]): RoutePlan {
  const saved = repaidBy(route, buckets);
  return {
    ...route,
    savesPerDayUsd: nearestCents(saved.savesPerDayUsd),
    marginFreedUsd: nearestCents(saved.marginFreedUsd),
  };
}

function planAfterRealize(
  buckets: Bucket[],
  account: AccountLike,
  inputs: PlanInputs,
  paying: Paying,
  realize: RealizePlan,
): EvenPlan {
  const next = afterStepOne(buckets, account, paying, realize);
  // One realize run covers one cash wallet, so the rest after it moves by
  // route only: no second realize in another wallet is planned on top.
  const plan = planMoves(next.buckets, next.account, { ...inputs, perps: [], availableMargin: num(next.account.availableMargin) }, REPAY_GOAL);
  const restOf = (route: RoutePlan): RoutePlan =>
    restated(plan.balanced ? { ...route, available: true, reason: null, costUsd: 0, priceGainUsd: 0, steps: [], idleSale: null } : route, buckets);
  const routes = {
    mix: plan.routes.mix && restOf(plan.routes.mix),
    loop: plan.routes.loop && restOf(plan.routes.loop),
    convert: restOf(plan.routes.convert),
  };
  return {
    ...plan,
    balanced: false,
    routes,
    recommended: plan.balanced ? recommend(routes) : plan.recommended,
    realize: { ...realize, ...realizePlanOf(realize.legs, realize.refused) },
  };
}

const REALIZE_PASSES = 4;

function debtLeftOf(after: WalletAfter[]): number {
  const walletOf = (wallet: { coin: string; venue: string }) => after.find(isWallet(wallet));
  const equityOfPool = (pool: Pool): number =>
    (walletOf(poolWallet(pool))?.equity ?? 0) + (pool === 'CROSSEX' ? (walletOf(GATE_WALLET)?.cash ?? 0) : 0);
  return sum(POOLS.map((pool) => Math.max(0, -equityOfPool(pool))));
}

function leftoverOf(plan: EvenPlan): number {
  const route = plan.routes[plan.recommended ?? 'convert'];
  return Math.max(plan.shortOfEven, debtLeftOf(route?.after ?? []));
}

function flooredRealize(buckets: Bucket[], account: AccountLike, paying: Paying, realize: RealizePlan, wholeDebt: boolean): RealizePlan {
  const last = realize.legs.filter((leg) => leg.pool === paying.from).at(-1);
  if (!last) return realize;
  const next = afterStepOne(buckets, account, paying, realize);
  const receiver = next.buckets.find(isWallet(poolWallet(CONVERT_TO[paying.from])));
  const payer = next.buckets.find(isWallet(poolWallet(paying.from)));
  if (!receiver || !payer || !(receiver.borrow > 0)) return realize;
  const lift = APP_FLOOR * borrowImRateOf(receiver.imHeldUsd, receiver.borrow) * (1 - CONVERT_RATE) - MARGIN_CONVERT_FEE;
  const short = APP_FLOOR * num(next.account.initialMargin) - num(next.account.marginBalance);
  if ((!wholeDebt && !(short > 0)) || !(lift > 0)) return realize;
  const debt = floorCents(receiver.borrow / (1 - CONVERT_RATE));
  const extra = Math.min(wholeDebt ? debt : ceilCents(short / lift), debt, floorCents(Math.max(0, payer.cash)));
  const amount = (last.convert?.amount ?? 0) + extra;
  if (!(amount >= convertMinOf(paying.from)) || !(extra > 0)) return realize;
  const convert = { amount, count: Math.ceil(amount / CONVERT_MAX), feeUsd: amount * MARGIN_CONVERT_FEE };
  return { ...realize, ...realizePlanOf(realize.legs.map((leg) => (leg === last ? { ...leg, convert } : leg)), realize.refused) };
}

function routedAfterRealize(buckets: Bucket[], account: AccountLike, inputs: PlanInputs, paying: Paying, realize: RealizePlan): EvenPlan {
  let plan = planAfterRealize(buckets, account, inputs, paying, realize);
  for (const wholeDebt of [false, true]) {
    if (leftoverOf(plan) < REPAY_DUST_USDC) return plan;
    const floored = flooredRealize(buckets, account, paying, realize, wholeDebt);
    const next = floored === realize ? plan : planAfterRealize(buckets, account, inputs, paying, floored);
    if (leftoverOf(next) < leftoverOf(plan)) plan = next;
  }
  return plan;
}

function realizedPlan(
  buckets: Bucket[],
  account: AccountLike,
  inputs: PlanInputs,
  paying: Paying,
  first: RealizePlan,
): EvenPlan {
  let plan = routedAfterRealize(buckets, account, inputs, paying, first);
  let moveUsd = paying.moveUsd;
  for (let pass = 1; pass < REALIZE_PASSES && leftoverOf(plan) >= REPAY_DUST_USDC; pass += 1) {
    moveUsd += leftoverOf(plan) / (1 - CONVERT_RATE);
    const grown = planRealize(realizeInput(buckets, account, inputs, { ...paying, moveUsd }));
    const ownLegs = plan.realize?.legs.filter((leg) => leg.pool === paying.from) ?? [];
    const sameSize = grown?.legs.map((leg) => leg.qty).join() === ownLegs.map((leg) => leg.qty).join();
    if (!grown || grown.refused !== null || sameSize) return plan;
    plan = routedAfterRealize(buckets, account, inputs, paying, grown);
  }
  return plan;
}

function cashOf(buckets: Bucket[], pool: Pool): number {
  const holding = (wallet: { coin: string; venue: string }): Holding => holdingOf(buckets.find(isWallet(wallet)));
  const gateCash = holding(GATE_WALLET).cash;
  return sendableCash(
    {
      usdt: holding(USDT_WALLET),
      gate: holding(GATE_WALLET),
      venues: { HYPERLIQUID: holding(USDC_WALLET), LIGHTER: holding(LIGHTER_WALLET) },
      gateMovable: gateCash >= DUST_USDC ? gateCash : 0,
    },
    pool,
  );
}

function customMinOf(inputs: PlanInputs, from: Pool, to: Pool): number {
  const pair = from !== 'CROSSEX' && to !== 'CROSSEX';
  const convert = pair ? Math.max(convertMinOf(from), ceilCents(USDT_CONVERT_MIN / ((1 - CONVERT_RATE) * priceOrOne(inputs.bid)))) : convertMinOf(from);
  return Math.min(convert, roundMinimum(from, to, coinRule(inputs.coins, 'USDC')?.min ?? HYPERLIQUID_MIN_USDC));
}

export function planFor(buckets: Bucket[], account: AccountLike, inputs: PlanInputs, goal: Goal = EVEN_GOAL): EvenPlan {
  const plan = planMoves(buckets, account, { ...inputs, perps: [] }, goal);
  if (goal.kind !== 'custom') return plan;
  return { ...plan, customMaxUsd: floorCents(cashOf(buckets, goal.from)), customMinUsd: customMinOf(inputs, goal.from, goal.to) };
}

const MONTH_DAYS = 30;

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
  route: RouteName;
  /** The same realize, then each route on its own: what it costs in all and
   * the debt it leaves. */
  routes: Partial<Record<RouteName, { costUsd: number; debtLeftUsd: number; days: number | null }>>;
}

export type RealizeTarget = 'clearDebt' | 'all' | 'custom';

export interface RealizeTransfer {
  recommended: RouteName | null;
  routes: Partial<Record<RouteName, { costUsd: number; priceGainUsd: number; moveUsd: number }>>;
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
  /** Each amount's own one-order option, from its own lead leg: what the
   * run sends when the amount goes as one order. */
  slices: Record<RealizeTarget, SliceOption | null>;
  twapDefault: Record<RealizeTarget, TwapDefault>;
  transfers: Record<RealizeTarget, RealizeTransfer | null>;
  /** Clear debt's best run at Maker + taker: its TWAP slices, null for one
   * order. The debt plan prices this same run, so the form's default costs
   * what the plan says. Absent when no run is usable. */
  clearDebtSlices?: number | null;
}

export interface ImUsedRow {
  account: Pool;
  pct: number;
}

/**
 * The debt plan: realize what it takes, then move the cash. `pick` is the
 * realize form's own best run (its TWAP slices, null for one order); given,
 * the plan prices that run, so the form opens on what the plan shows.
 */
export function fullPlanOf(buckets: Bucket[], account: AccountLike, inputs: PlanInputs, search?: TwapSearch, pick?: number | null): FullPlan | null {
  if (!hasChargedBorrow(buckets)) return null;
  const plain: PlanInputs = { ...oneOrderOf(inputs), realizeExec: 'maker' };
  const scoring: Scoring = { exec: 'maker', inputs: plain, interestPerHourUsd: interestPerHourOf(buckets), hasTarget: true };
  const searched = () => {
    const at: SearchAt = { search, key: 'full', mode: search?.panel ? 'serve' : 'window', fingerprint: () => fingerprintOf(buckets, account, plain, search?.user ?? '') };
    const runs = clearsMostOf(debtRunsOf(buckets, account, plain, (moves) => moves.realize, scoring, at));
    const best = bestRunOf(runs, scoring);
    return runs.find((run) => run === best) ?? runs[0];
  };
  const chosen =
    pick === undefined
      ? searched()
      : { slices: pick, moves: planMoves(buckets, account, pick === null ? plain : slicedInputsOf(plain, pick), REPAY_GOAL) };
  const plan = chosen.moves;
  if (plan.balanced && plan.realize === null) return null;
  const routeName: RouteName = plan.routes[plan.recommended ?? 'convert'] ? (plan.recommended ?? 'convert') : 'convert';
  const route = plan.routes[routeName] ?? plan.routes.convert;
  const refused = plan.realize?.refused ?? null;
  const realizeLegs = refused === null ? (plan.realize?.legs ?? []) : [];
  const moveCostUsd = netCostUsd(route);
  const realizePlan = realizePlanOf(realizeLegs, null);
  const realizeCostUsd = nearestCents(realizeCostOf(realizePlan, 'maker', plain, chosen.slices).totalUsd + driftUsdOf(realizePlan, 'maker'));
  const costUsd = nearestCents(moveCostUsd + realizeCostUsd);
  const repaid = repaidBy(route, buckets);
  const perDayUsd = sum(buckets.filter(isPoolBucket).map((bucket) => bucket.interestPerDayUsd));
  return {
    costUsd,
    days: interestDaysOf(costUsd, repaid.savesPerDayUsd),
    clearsBorrow: route.available && refused === null && repaid.chargedLeftUsd < DUST_USDC,
    needsRealize: plan.realize !== null,
    moveCostUsd,
    realizeCostUsd,
    interestPerMonthUsd: nearestCents(perDayUsd * MONTH_DAYS),
    refused,
    route: routeName,
    routes: Object.fromEntries(
      ROUTE_ORDER.flatMap((name) => {
        const each = plan.routes[name];
        if (!each?.available) return [];
        const pays = repaidBy(each, buckets);
        const eachCostUsd = nearestCents(netCostUsd(each) + realizeCostUsd);
        return [[name, { costUsd: eachCostUsd, debtLeftUsd: nearestCents(pays.leftUsd), days: interestDaysOf(eachCostUsd, pays.savesPerDayUsd) }]];
      }),
    ),
  };
}

const interestDaysOf = (costUsd: number, savesPerDayUsd: number): number | null =>
  savesPerDayUsd > 0 ? Math.max(0, Math.ceil(Math.round((costUsd / savesPerDayUsd) * 1e6) / 1e6)) : null;

const ROUTE_ORDER: readonly RouteName[] = ['loop', 'mix', 'convert'];

/** Each exchange with a winning leg, the winning wallets' first, the most uPnL first within. */
function profitAccountsOf(buckets: Bucket[], perps: RealizePerp[]): RealizeAccount[] {
  const walletUpnl = (pool: Pool): number => buckets.find(isWallet(poolWallet(pool)))?.upnl ?? 0;
  const byExchange = new Map<string, RealizeAccount>();
  for (const perp of perps) {
    const pool = profitPoolOf(perp);
    if (pool === null) continue;
    const { exchange } = parseSymbol(perp.symbol ?? '');
    const qty = Number(perp.positionQty);
    const upnlUsd = qty * (Number(perp.markPrice) - Number(perp.entryPrice));
    const row = byExchange.get(exchange) ?? { exchange, pool, upnlUsd: 0 };
    byExchange.set(exchange, { ...row, upnlUsd: row.upnlUsd + upnlUsd });
  }
  return [...byExchange.values()].sort((a, b) => walletUpnl(b.pool) - walletUpnl(a.pool) || b.upnlUsd - a.upnlUsd);
}

export function realizeTwapNeedOf(plan: RealizePlan | null, books: PlanInputs['books']): { on: boolean; slices: number } {
  if (plan?.twapCheaperAt !== undefined) return { on: true, slices: plan.twapCheaperAt };
  const ordersOf = (leg: RealizeLeg): WholeOrder[] => {
    const book = books?.[leg.symbol] ?? null;
    const mid = touchOf(book)?.mid ?? null;
    const close = leg.side === 'SHORT' ? 'BUY' : 'SELL';
    return [
      { book, side: close, mid, qty: leg.qty },
      { book, side: close === 'BUY' ? 'SELL' : 'BUY', mid, qty: leg.qty },
    ];
  };
  const legs = (plan?.legs ?? []).map(ordersOf);
  const on = plan?.refused?.reason === 'past-book' || legs.some((orders) => orders.some(needsTwap));
  return { on, slices: legs.reduce((total, orders) => total + Math.max(...orders.map(twapSlicesOf)), 0) };
}

interface TwapRun {
  slices: number | null;
  plan: RealizePlan | null;
  reached: boolean;
}

export interface TwapSearch {
  memo: Map<string, TwapWarm>;
  frozen: boolean;
  user?: string;
  panel?: boolean;
  now?: () => number;
  jobs?: TwapJobs;
}

export interface TwapFingerprint {
  exact: string;
  marks: (number | null)[];
  margins: number[];
  spot: (number | null)[];
}

export interface TwapScan {
  fingerprint: TwapFingerprint;
  at: number;
  best: number;
  bestOn: number | null;
  most: number | null;
  shortfall: { best: number; on: number | null };
}

interface TwapWarm {
  user: string;
  sizeUsd: number;
  slices: number | null;
  fingerprint: TwapFingerprint;
  scan: TwapScan | null;
  pending: { fingerprint: TwapFingerprint; at: number } | null;
}

export interface TwapJobs {
  add(key: string, steps: Iterator<unknown>): boolean;
  has(key: string): boolean;
  delete(key: string): void;
  clear(): void;
}

export function twapJobsOf(defer: (run: () => void) => void, paused: () => boolean): TwapJobs {
  const queue = new Map<string, Iterator<unknown>>();
  let running = false;
  const pausedNow = (): boolean => {
    try {
      return paused();
    } catch {
      return true;
    }
  };
  const step = (): void => {
    const next = queue.entries().next();
    if (next.done || pausedNow()) {
      queue.clear();
      running = false;
      return;
    }
    const [key, steps] = next.value;
    let done: boolean;
    try {
      done = steps.next().done === true;
    } catch {
      done = true;
    }
    if (done) queue.delete(key);
    defer(step);
  };
  return {
    add(key, steps) {
      if (!queue.has(key) && queue.size >= MEMO_KEYS) return false;
      queue.set(key, steps);
      if (!running) {
        running = true;
        defer(step);
      }
      return true;
    },
    has: (key) => queue.has(key),
    delete: (key) => {
      queue.delete(key);
    },
    clear: () => queue.clear(),
  };
}

type SearchMode = 'window' | 'serve';

interface Scoring {
  exec: RealizeExec;
  inputs: PlanInputs;
  interestPerHourUsd: number;
  hasTarget: boolean;
}

interface SearchAt {
  search?: TwapSearch;
  key: string;
  mode: SearchMode;
  fingerprint: () => TwapFingerprint;
}

type SliceKey = readonly [number, number];

const REFUSED_KEY: SliceKey = [Infinity, Infinity];
const REACH_TOLERANCE_USD = 1;
const WARM_MOVE = 0.05;
const COLD_MOVE = 0.25;
const SCAN_MAX_AGE_MS = 60_000;
const MEMO_KEYS = 64;
const MARK_STEP = 0.001;
const SPOT_STEP = 0.0001;
const MARGIN_STEP = 0.005;
const MARGIN_FLOOR_USD = 100;
const NO_ROUTE_USD = 1e12;
const GOLDEN = (Math.sqrt(5) - 1) / 2;

const oneOrderOf = (inputs: PlanInputs): PlanInputs => ({ ...inputs, twapSlices: undefined, twapSliceSec: undefined });

const slicedInputsOf = (inputs: PlanInputs, slices: number): PlanInputs => ({
  ...inputs,
  twapSlices: slices,
  twapSliceSec: twapRunSecOf(slices, inputs.realizeExec ?? 'maker') / twapCountOf(slices),
});

const interestPerHourOf = (buckets: Bucket[]): number => sum(buckets.filter(isPoolBucket).map((bucket) => bucket.interestPerDayUsd)) / 24;

function bookFitOf(book: NormalizedBook | null, side: 'BUY' | 'SELL', mid: number, qty: number): number {
  if (!book || !(mid > 0) || !(qty > 0)) return 1;
  const ways: ('BUY' | 'SELL')[] = [side, side === 'BUY' ? 'SELL' : 'BUY'];
  const fits = (count: number): boolean =>
    ways.every((way) => {
      const impact = impactOf(book, way, mid, qty / count);
      return impact !== null && !impact.pastBook;
    });
  if (fits(1)) return 1;
  let lo = 1;
  let hi: number = TWAP_LIMITS.maxSlices;
  if (!fits(hi)) return hi;
  while (hi - lo > 1) {
    const half = Math.floor((lo + hi) / 2);
    if (fits(half)) hi = half;
    else lo = half;
  }
  return hi;
}

function sliceFloorOf(plan: RealizePlan, inputs: PlanInputs): number {
  const markets = plan.legs.map((leg) => legMarketOf(leg, inputs));
  const needs = plan.legs.map((leg, index) => {
    const { book, side, mid, mark, maxUsd } = markets[index];
    const capCount = maxUsd > 0 && Number.isFinite(maxUsd) ? Math.ceil((leg.qty * mark) / maxUsd - 1e-9) : 1;
    return Math.max(capCount, bookFitOf(book, side, mid, leg.qty));
  });
  for (let slices = Math.max(TWAP_LIMITS.minSlices, ...needs); slices < TWAP_LIMITS.maxSlices; slices += 1) {
    if (legCountsOf(plan, markets, slices).every((count, index) => count >= needs[index])) return slices;
  }
  return TWAP_LIMITS.maxSlices;
}

const REALIZE_SLICE_SIZES_USD = [25_000, 50_000, 100_000, 250_000];

function sizeCountsOf(plan: RealizePlan, inputs: PlanInputs): number[] {
  const legs = plan.legs.flatMap((leg) => {
    const { mark, maxUsd } = legMarketOf(leg, inputs);
    const usd = leg.qty * mark;
    return usd > 0 ? [{ usd, capUsd: maxUsd > 0 ? maxUsd : Infinity }] : [];
  });
  if (legs.length === 0) return [];
  const sizes = [...REALIZE_SLICE_SIZES_USD, ...legs.map((leg) => leg.capUsd).filter(Number.isFinite)];
  const counts = sizes.map((sizeUsd) =>
    twapCountOf(Math.max(legs.length, sum(legs.map((leg) => Math.ceil(leg.usd / Math.min(sizeUsd, leg.capUsd) - 1e-9))))),
  );
  const need = realizeTwapNeedOf(plan, inputs.books);
  return need.on ? [...counts, twapCountOf(need.slices)] : counts;
}

const slackOf = (shortfallUsd: number): number => (shortfallUsd <= REPAY_DUST_USDC ? REPAY_DUST_USDC : REACH_TOLERANCE_USD);

const below = (a: SliceKey, b: SliceKey): boolean => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);

function sliceCountsOf(
  floor: number,
  keyAt: (slices: number) => SliceKey,
  warm: { slices: number; reach: number } | null,
  sizeCounts: () => number[],
): { counts: number[]; best: number } {
  const keys = new Map<number, SliceKey>();
  const keyOf = (slices: number): SliceKey => {
    const known = keys.get(slices);
    if (known) return known;
    const key = keyAt(slices);
    keys.set(slices, key);
    return key;
  };
  const visit = (from: number, to: number): void => {
    for (let slices = Math.max(floor, from); slices <= Math.min(TWAP_LIMITS.maxSlices, to); slices += 1) keyOf(slices);
  };
  const bestOf = (): number => [...keys.entries()].reduce((pick, entry) => (below(entry[1], pick[1]) || (!below(pick[1], entry[1]) && entry[0] < pick[0]) ? entry : pick))[0];
  visit(floor, floor + 2);
  if (warm !== null) {
    visit(warm.slices - warm.reach, warm.slices + warm.reach);
    const best = bestOf();
    if (Number.isFinite(keyOf(best)[0]) && (best === warm.slices || best <= floor + 1)) return { counts: [...keys.keys()], best };
  }
  let lo = floor;
  let hi: number = TWAP_LIMITS.maxSlices;
  let left = Math.round(hi - GOLDEN * (hi - lo));
  let right = Math.round(lo + GOLDEN * (hi - lo));
  while (hi - lo > 3) {
    if (left >= right) {
      left = lo + 1;
      right = hi - 1;
    }
    const a = keyOf(left);
    const b = keyOf(right);
    if ((a[1] === Infinity && b[1] === Infinity) || below(b, a)) {
      lo = left;
      left = right;
      right = Math.round(lo + GOLDEN * (hi - lo));
    } else {
      hi = right;
      right = left;
      left = Math.round(hi - GOLDEN * (hi - lo));
    }
  }
  visit(lo, hi);
  for (const slices of sizeCounts()) keyOf(slices);
  const best = bestOf();
  visit(best - 2, best + 2);
  return { counts: [...keys.keys()], best: bestOf() };
}

function searchRunsOf<T extends { slices: number | null; plan: RealizePlan | null }>(
  off: T,
  runAt: (slices: number) => T,
  shortfallOf: (run: T) => number,
  scoring: Scoring,
  at: SearchAt,
  onOf: (runs: T[]) => number | null,
  reachOf: (runs: T[]) => boolean[],
): T[] {
  const plan = off.plan;
  if (!plan || plan.legs.length === 0) return [off];
  const search = at.search;
  const memo = search?.memo;
  const floor = sliceFloorOf(plan, scoring.inputs);
  const runs = new Map<number, T>();
  const runOf = (slices: number): T => {
    const known = runs.get(slices);
    if (known) return known;
    const run = runAt(slices);
    runs.set(slices, run);
    return run;
  };
  const keys = new Map<number, SliceKey>();
  const keyOf = (slices: number): SliceKey => {
    const known = keys.get(slices);
    if (known) return known;
    const run = runOf(slices);
    const key: SliceKey = run.plan && isUsable(run.plan) ? [Math.round(shortfallOf(run) / REACH_TOLERANCE_USD), scoreOf(run.plan, slices, scoring).score] : REFUSED_KEY;
    keys.set(slices, key);
    return key;
  };
  const these = (...counts: (number | null)[]): T[] => [off, ...[...new Set(counts.filter((count) => count !== null))].map(runOf)];
  const sizeCounts = (): number[] => sizeCountsOf(plan, scoring.inputs);
  const sizeUsd = sum(plan.legs.map((leg) => leg.qty * legMarketOf(leg, scoring.inputs).mark));
  if (!memo || !search) return [off, ...sliceCountsOf(floor, keyOf, null, sizeCounts).counts.map(runOf)];
  const fingerprint = at.fingerprint();
  const entry = heldOf(memo, at.key, fingerprint, sizeUsd, search.user ?? '', search.jobs);
  const scan = entry.scan;
  if (search.frozen && entry.slices !== null) return these(Math.max(floor, entry.slices), scan?.bestOn ?? null, scan?.most ?? null);
  const now = search.now ?? Date.now;
  const rawOf = (slices: number): number => (isUsable(runOf(slices).plan) ? shortfallOf(runOf(slices)) : Infinity);
  const queue = (): void => {
    const jobs = search.jobs;
    const pending = entry.pending;
    if (search.frozen || !jobs) return;
    if (pending && jobs.has(at.key) && sameFingerprint(pending.fingerprint, fingerprint) && now() - pending.at <= SCAN_MAX_AGE_MS) return;
    const done = (best: number, scanned: number[]): void => {
      const held = memo.get(at.key);
      if (!held || !sameFingerprint(held.fingerprint, fingerprint)) return;
      const counts = scanned.filter((count) => Number.isFinite(rawOf(count)));
      const most = counts.length === 0 ? null : counts.reduce((pick, count) => (rawOf(count) < rawOf(pick) ? count : pick));
      const bestOn = onOf([off, ...scanned.map(runOf)]);
      held.scan = { fingerprint, at: now(), best, bestOn, most, shortfall: { best: rawOf(best), on: bestOn === null ? null : rawOf(bestOn) } };
      held.slices = best;
      held.sizeUsd = sizeUsd;
      held.pending = null;
    };
    if (jobs.add(at.key, scanOf(floor, keyOf, sizeCounts, done))) entry.pending = { fingerprint, at: now() };
  };
  const fresh = scan !== null && sameFingerprint(scan.fingerprint, fingerprint);
  if (!fresh || now() - (scan?.at ?? -Infinity) > SCAN_MAX_AGE_MS) queue();
  if (at.mode === 'serve' && (scan || entry.slices !== null)) {
    const fit = (count: number | null): number | null => (count === null || fresh ? count : Math.max(floor, count));
    return scan ? these(fit(scan.best), fit(scan.bestOn), fit(scan.most)) : these(fit(entry.slices));
  }
  if (fresh && !search.frozen) {
    const window = [...range(floor, floor + 2), ...[scan.best, scan.bestOn, scan.most].flatMap((count) => (count === null ? [] : range(count - 1, count + 1)))];
    const picks = [scan.best, scan.bestOn, scan.most].filter((count) => count !== null);
    const shown = [...new Set([...window.filter((count) => count >= floor && count <= TWAP_LIMITS.maxSlices), ...picks])];
    const near = pickOf(shown, keyOf);
    const flags = reachOf([off, ...shown.map(runOf)]);
    const reachedAt = (count: number): boolean => flags[shown.indexOf(count) + 1] === true;
    const close = (a: number | null, b: number | null): boolean =>
      a === b ||
      (a !== null &&
        b !== null &&
        Math.abs(a - b) === 1 &&
        keyOf(a)[0] === keyOf(b)[0] &&
        Math.abs(keyOf(a)[1] - keyOf(b)[1]) < REACH_TOLERANCE_USD &&
        reachedAt(a) === reachedAt(b));
    const kept = (count: number | null, was: number | null): boolean =>
      count === null ? was === null : was !== null && Number.isFinite(was) && rawOf(count) <= was + slackOf(was);
    const on = onOf([off, ...shown.map(runOf)]);
    const holds =
      Number.isFinite(rawOf(scan.best)) &&
      kept(scan.best, scan.shortfall.best) &&
      kept(scan.bestOn, scan.shortfall.on) &&
      (scan.bestOn === null || reachedAt(scan.bestOn) || !shown.some(reachedAt));
    if (holds && close(near, scan.best) && close(on, scan.bestOn)) return these(...shown);
    queue();
  }
  const moved = Math.abs(sizeUsd - entry.sizeUsd);
  const warm = !fresh && entry.slices !== null && moved <= COLD_MOVE * entry.sizeUsd ? { slices: entry.slices, reach: moved <= WARM_MOVE * entry.sizeUsd ? 1 : 2 } : null;
  const found = sliceCountsOf(floor, keyOf, warm, sizeCounts);
  entry.slices = found.best;
  entry.sizeUsd = sizeUsd;
  return [off, ...found.counts.map(runOf)];
}

const once = <T>(make: () => T): (() => T) => {
  let made: { value: T } | null = null;
  return () => (made ??= { value: make() }).value;
};

function fingerprintOf(buckets: Bucket[], account: AccountLike, inputs: PlanInputs, user: string): TwapFingerprint {
  const cents = (value: number | string | undefined): number => Math.round(Number(value ?? 0) * 100);
  const perps = inputs.perps ?? [];
  const symbols = new Set(perps.map((perp) => perp.symbol));
  const exact = JSON.stringify([
    user,
    buckets.map((b) => [b.coin, b.venue, cents(b.cash), cents(b.borrow), b.ratePerYear]),
    (account.assets ?? []).map((a) => [a.coin, a.exchangeType, cents(a.balance), cents(a.liability)]),
    perps.map((p) => [p.symbol, p.positionQty, p.entryPrice, p.maxLeverage]),
    Object.entries(inputs.perpRules ?? {}).filter(([symbol]) => symbols.has(symbol)),
    inputs.coins,
    inputs.spotRule,
    inputs.spotTakerRate,
    inputs.feeRows ?? null,
  ]);
  const margins = [
    num(account.availableMargin),
    num(account.marginBalance),
    num(account.initialMargin),
    inputs.availableMargin ?? 0,
    ...perps.map((perp) => num(perp.initialMargin)),
    ...buckets.flatMap((b) => [b.imHeldUsd, b.mmHeldUsd]),
    ...(account.assets ?? []).map((a) => num(a.borrowingInitialMargin)),
  ].map((usd) => (Number.isFinite(usd) ? usd : 0));
  return { exact, marks: perps.map((perp) => finiteOf(Number(perp.markPrice))), margins, spot: [finiteOf(inputs.ask), finiteOf(inputs.bid)] };
}

const finiteOf = (value: number | null | undefined): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

const within = (a: number | null, b: number | null, step: number): boolean =>
  a === b || (a !== null && b !== null && a > 0 && b > 0 && Math.abs(Math.log(a / b)) < Math.log1p(step));

const nearUsd = (a: number, b: number): boolean => Math.abs(a - b) <= Math.max(MARGIN_FLOOR_USD, MARGIN_STEP * Math.max(Math.abs(a), Math.abs(b)));

const sameFingerprint = (a: TwapFingerprint, b: TwapFingerprint): boolean =>
  a.exact === b.exact &&
  a.marks.length === b.marks.length &&
  a.marks.every((mark, index) => within(mark, b.marks[index], MARK_STEP)) &&
  a.margins.length === b.margins.length &&
  a.margins.every((margin, index) => nearUsd(margin, b.margins[index])) &&
  a.spot.every((price, index) => within(price, b.spot[index], SPOT_STEP));

const range = (from: number, to: number): number[] => Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index);

function pickOf(counts: number[], keyOf: (slices: number) => SliceKey): number {
  return counts.reduce((pick, count) => {
    const a = keyOf(count);
    const b = keyOf(pick);
    return below(a, b) || (!below(b, a) && count < pick) ? count : pick;
  });
}

function heldOf(memo: Map<string, TwapWarm>, key: string, fingerprint: TwapFingerprint, sizeUsd: number, user: string, jobs?: TwapJobs): TwapWarm {
  const known = memo.get(key);
  const held = known && known.user === user ? known : { user, sizeUsd, slices: null, fingerprint, scan: null, pending: null };
  held.fingerprint = fingerprint;
  memo.delete(key);
  memo.set(key, held);
  for (const old of memo.keys()) {
    if (memo.size <= MEMO_KEYS) break;
    memo.delete(old);
    jobs?.delete(old);
  }
  return held;
}

function* scanOf(
  floor: number,
  keyOf: (slices: number) => SliceKey,
  sizeCounts: () => number[],
  done: (best: number, scanned: number[]) => void,
): Generator<void> {
  const counts = range(floor, TWAP_LIMITS.maxSlices);
  for (const slices of counts) {
    keyOf(slices);
    yield;
  }
  for (const slices of sizeCounts()) {
    if (counts.includes(slices)) continue;
    counts.push(slices);
    keyOf(slices);
    yield;
  }
  done(pickOf(counts, keyOf), counts);
}

const isUsable = (plan: RealizePlan | null): boolean => plan !== null && plan.refused === null && plan.legs.length > 0;

const runnableOf = (moves: EvenPlan): boolean => (moves.routes[moves.recommended ?? 'convert'] ?? moves.routes.convert)?.available === true;

function clearsMostOf<T extends { moves: EvenPlan; plan: RealizePlan | null }>(runs: T[]): (T & { reached: boolean })[] {
  const runnable = runs.map((run) => runnableOf(run.moves));
  const anyRunnable = runs.some((run, index) => runnable[index] && isUsable(run.plan));
  const left = runs.map((run, index) => (runnable[index] || !anyRunnable ? leftoverOf(run.moves) : Infinity));
  const least = Math.min(...runs.flatMap((run, index) => (isUsable(run.plan) ? [left[index]] : [])));
  const tolerance = least <= REPAY_DUST_USDC ? REPAY_DUST_USDC : REACH_TOLERANCE_USD;
  return runs.map((run, index) => ({ ...run, reached: left[index] <= least + tolerance }));
}

function debtRunsOf(
  buckets: Bucket[],
  account: AccountLike,
  plain: PlanInputs,
  planOf: (moves: EvenPlan) => RealizePlan | null,
  scoring: Scoring,
  at: SearchAt,
  offMoves: EvenPlan = planMoves(buckets, account, plain, REPAY_GOAL),
): { slices: number | null; moves: EvenPlan; plan: RealizePlan | null }[] {
  const runAt = (slices: number): { slices: number | null; moves: EvenPlan; plan: RealizePlan | null } => {
    const moves = planMoves(buckets, account, slicedInputsOf(plain, slices), REPAY_GOAL);
    return { slices, moves, plan: planOf(moves) };
  };
  const shortfallOf = (run: { moves: EvenPlan }): number => leftoverOf(run.moves) + (runnableOf(run.moves) ? 0 : NO_ROUTE_USD);
  const off: { slices: number | null; moves: EvenPlan; plan: RealizePlan | null } = { slices: null, moves: offMoves, plan: planOf(offMoves) };
  const onOf = (runs: (typeof off)[]): number | null =>
    bestRunOf(
      clearsMostOf(runs).filter((run) => run.slices !== null),
      scoring,
    )?.slices ?? null;
  return searchRunsOf(off, runAt, shortfallOf, scoring, at, onOf, (runs) => clearsMostOf(runs).map((run) => run.reached));
}

function legCountsOf(plan: RealizePlan, markets: { mark: number }[], slices: number): number[] {
  if (plan.legs.length === 1) return [slices];
  return splitSlices(slices, plan.legs.map((leg, index) => leg.qty * markets[index].mark)).map((count) => Math.max(2, count));
}

function twapQtysOf(plan: RealizePlan, inputs: PlanInputs, slices: number): Record<string, number[]> {
  const markets = plan.legs.map((leg) => legMarketOf(leg, inputs));
  const counts = legCountsOf(plan, markets, slices);
  return Object.fromEntries(
    plan.legs.map((leg, index) => {
      const { lot, mark, minQty, maxUsd } = markets[index];
      return [leg.symbol, twapQtysFor(leg.qty, counts[index], lot, minQty, mark > 0 ? maxUsd / mark : Infinity)];
    }),
  );
}

export function realizeCostOf(plan: RealizePlan, exec: RealizeExec, inputs: PlanInputs, slices: number | null): RealizeEstimate {
  if (slices === null) return slicedEstimateOf(plan, exec, leadSliceOf(plan, inputs));
  return twapEstimateOf(plan, exec, inputs.books ?? {}, twapQtysOf(plan, inputs, slices));
}

function runSecOf(plan: RealizePlan, inputs: PlanInputs, slices: number, exec: RealizeExec): number {
  const count = twapCountOf(slices);
  const joined = sum(legCountsOf(plan, plan.legs.map((leg) => legMarketOf(leg, inputs)), count));
  return joined * Math.floor(twapRunSecOf(count, exec) / count);
}

const scores = new WeakMap<RealizePlan, { scoring: Scoring; slices: number | null; netUsd: number; score: number }>();

function scoreOf(plan: RealizePlan, slices: number | null, scoring: Scoring): { netUsd: number; score: number } {
  const known = scores.get(plan);
  if (known && known.scoring === scoring && known.slices === slices) return known;
  const { exec, inputs, interestPerHourUsd, hasTarget } = scoring;
  const seconds = slices === null ? 0 : runSecOf(plan, inputs, slices, exec);
  const waitUsd = timeCostUsd(seconds) + (interestPerHourUsd * seconds) / 3600;
  const costUsd = realizeCostOf(plan, exec, inputs, slices).totalUsd;
  const netUsd = sum(plan.legs.map((leg) => leg.realizedUsd)) - costUsd;
  const score = { scoring, slices, netUsd, score: hasTarget ? costUsd + waitUsd : waitUsd - netUsd };
  scores.set(plan, score);
  return score;
}

function bestRunOf<T extends TwapRun>(runs: T[], scoring: Scoring): T | null {
  const hasTarget = scoring.hasTarget;
  const scored = runs.flatMap((run) => {
    const plan = run.plan;
    if (!plan || !isUsable(plan)) return [];
    const { netUsd, score } = scoreOf(plan, run.slices, scoring);
    return [{ run, cents: Math.round(netUsd * 100), score }];
  });
  const reached = hasTarget ? scored.filter(({ run }) => run.reached) : scored;
  const byNet = hasTarget && reached.length === 0;
  const ranked = (reached.length > 0 ? reached : scored).sort(
    (a, b) => (byNet ? b.cents - a.cents : 0) || a.score - b.score || (a.run.slices ?? 0) - (b.run.slices ?? 0),
  );
  return ranked[0]?.run ?? null;
}

function realizeTwapPickOf(runsBy: Record<RealizeExec, TwapRun[]>, scoringOf: (exec: RealizeExec) => Scoring): TwapDefault {
  const pick = (exec: RealizeExec) => {
    const runs = runsBy[exec];
    const scoring = scoringOf(exec);
    const off = runs.find((run) => run.slices === null)?.plan ?? null;
    const best = bestRunOf(runs, scoring);
    const sliced = bestRunOf(
      runs.filter((run) => run.slices !== null),
      scoring,
    );
    return { on: best ? best.slices !== null : off?.refused?.reason === 'past-book', slices: sliced?.slices ?? realizeTwapNeedOf(off, scoring.inputs.books).slices };
  };
  const maker = pick('maker');
  const market = pick('market');
  return twapDefaultOf({ maker: maker.on, market: market.on }, { maker: maker.slices, market: market.slices });
}

function legMarketOf(leg: RealizeLeg, inputs: PlanInputs) {
  const book = inputs.books?.[leg.symbol] ?? null;
  const mid = touchOf(book)?.mid ?? 0;
  const side: 'BUY' | 'SELL' = leg.side === 'SHORT' ? 'BUY' : 'SELL';
  const rule = inputs.perpRules?.[leg.symbol] ?? {};
  const lot = lotOf(rule);
  const perp = (inputs.perps ?? []).find((row) => row.symbol === leg.symbol) ?? {};
  const mark = positiveOf(perp.markPrice) || mid;
  return { book, mid, side, lot, mark, minQty: minQtyOf(rule, lot, mark), maxUsd: marketCapUsd(perp, rule, leg.exchange, mark) };
}

function leadSliceOf(plan: RealizePlan | null, inputs: PlanInputs): SliceOption | null {
  const leg = plan?.legs[0];
  if (!leg) return null;
  const { book, mid, side, lot, minQty, maxUsd } = legMarketOf(leg, inputs);
  return sliceOptions({ book, side, mid, totalQty: leg.qty, minQty, lot, maxUsd, reopenSide: side === 'BUY' ? 'SELL' : 'BUY' })[0] ?? null;
}

export function realizeTabOf(
  buckets: Bucket[],
  account: AccountLike,
  given: PlanInputs,
  customUsd: number | null,
  pickedExchange?: string,
  search?: TwapSearch,
): RealizeTab | null {
  const accounts = profitAccountsOf(buckets, given.perps ?? []);
  // With debt, the tab opens on the exchange the debt plan realizes on, so
  // Clear debt, its price and step 1 all run on one exchange.
  const debtExchange = (): string | undefined =>
    hasChargedBorrow(buckets) ? planMoves(buckets, account, { ...oneOrderOf(given), realizeExchange: undefined }, REPAY_GOAL).realize?.legs[0]?.exchange : undefined;
  const picked = accounts.find((row) => row.exchange === (pickedExchange ?? debtExchange())) ?? accounts[0];
  if (picked === undefined) return null;
  const { exchange, pool } = picked;
  const pools = [...new Set(accounts.map((row) => row.pool))];
  const inputs: PlanInputs = { ...given, realizeExchange: exchange };
  const plain = oneOrderOf(inputs);
  const twapIn = inputs.twapSlices !== undefined;
  const shownExec = plain.realizeExec;
  const asExec = (exec: RealizeExec): PlanInputs => (exec === shownExec ? plain : { ...plain, realizeExec: exec });
  const debtOff = hasChargedBorrow(buckets) ? planMoves(buckets, account, plain, REPAY_GOAL) : null;
  const folded = twapIn ? (debtOff ? planMoves(buckets, account, inputs, REPAY_GOAL).realize : null) : (debtOff?.realize ?? null);
  const foldedPool = folded?.legs[0]?.pool ?? pool;
  const ownLegs = (folded?.legs ?? []).filter((leg) => leg.pool === pool);
  const clearDebt =
    folded && pool === foldedPool && (ownLegs.length > 0 || folded.refused !== null) ? { ...folded, ...realizePlanOf(ownLegs, folded.refused) } : null;
  const cashUsd = cashOf(buckets, pool);
  const realizeAt = (at: PlanInputs, moveUsd: number): RealizePlan | null => planRealize(realizeInput(buckets, account, at, { from: pool, moveUsd, cashUsd }));
  const realizeUpTo = (moveUsd: number): RealizePlan | null => realizeAt(inputs, moveUsd);
  const all = realizeUpTo(Infinity);
  const allUsd = sum((all?.legs ?? []).map((leg) => Math.max(0, realizedNetUsd(leg))));
  const customAmount = customUsd !== null && customUsd > 0 ? (all ? Math.min(customUsd, allUsd) : customUsd) : 0;
  const custom = customAmount > 0 ? realizeUpTo(cashUsd + customAmount) : null;
  const interest = interestPerHourOf(buckets);
  const ownOf = (plan: RealizePlan | null): RealizePlan | null => {
    const legs = (plan?.legs ?? []).filter((leg) => leg.pool === pool);
    return plan && (legs.length > 0 || plan.refused !== null) ? { ...plan, ...realizePlanOf(legs, plan.refused) } : null;
  };
  const scoringBy = (hasTarget: boolean): Record<RealizeExec, Scoring> => ({
    maker: { exec: 'maker', inputs: plain, interestPerHourUsd: interest, hasTarget },
    market: { exec: 'market', inputs: plain, interestPerHourUsd: interest, hasTarget },
  });
  const targeted = scoringBy(true);
  const untargeted = scoringBy(false);
  const takerAfter = plain.realizeTakerAfterSec === undefined ? '' : plain.realizeTakerAfterSec === null ? 'never' : String(plain.realizeTakerAfterSec);
  const fingerprint = once(() => fingerprintOf(buckets, account, plain, search?.user ?? ''));
  const customFingerprint = once(() => ({ ...fingerprint(), margins: [...fingerprint().margins, customAmount] }));
  const searchAt = (target: RealizeTarget, exec: RealizeExec): SearchAt => ({
    search,
    key: [`${target}:${exec}:${exchange}`, exec === 'maker' ? takerAfter : ''].join('|'),
    mode: search?.panel === undefined || (search.panel && exec === shownExec) ? 'window' : 'serve',
    fingerprint: target === 'custom' ? customFingerprint : fingerprint,
  });
  const byExec = (runsOf: (exec: RealizeExec) => TwapRun[]): Record<RealizeExec, TwapRun[]> => ({ maker: runsOf('maker'), market: runsOf('market') });
  const clearRunsOf = (exec: RealizeExec): TwapRun[] => {
    const at = asExec(exec);
    const offMoves = exec === shownExec && debtOff ? debtOff : planMoves(buckets, account, at, REPAY_GOAL);
    return clearsMostOf(debtRunsOf(buckets, account, at, (moves) => ownOf(moves.realize), targeted[exec], searchAt('clearDebt', exec), offMoves));
  };
  const runsUpTo = (target: RealizeTarget, exec: RealizeExec, moveUsd: number, off: RealizePlan | null, shortfallOf: (plan: RealizePlan | null) => number): TwapRun[] => {
    const at = asExec(exec);
    const offPlan = twapIn || exec !== shownExec ? realizeAt(at, moveUsd) : off;
    const runOf = (slices: number | null, plan: RealizePlan | null): TwapRun => ({ slices, plan, reached: shortfallOf(plan) <= REPAY_DUST_USDC });
    const runAt = (slices: number): TwapRun => runOf(slices, realizeAt(slicedInputsOf(at, slices), moveUsd));
    const scoring = target === 'all' ? untargeted : targeted;
    const onOf = (runs: TwapRun[]): number | null =>
      bestRunOf(
        runs.filter((run) => run.slices !== null),
        scoring[exec],
      )?.slices ?? null;
    return searchRunsOf(runOf(null, offPlan), runAt, (run) => shortfallOf(run.plan), scoring[exec], searchAt(target, exec), onOf, (runs) => runs.map((run) => run.reached));
  };
  const netOf = (plan: RealizePlan | null): number => sum((plan?.legs ?? []).map(realizedNetUsd));
  const transferAfter = (plan: RealizePlan | null): RealizeTransfer | null => {
    if (!debtOff || !plan || plan.refused !== null || plan.legs.length === 0) return null;
    const after = planAfterRealize(buckets, account, inputs, { from: pool, moveUsd: 0, cashUsd }, plan);
    if (after.moves === 0 && leftoverOf(after) >= DUST_USDC) return null;
    const { recommended, routes } = after;
    return {
      recommended,
      routes: Object.fromEntries(
        ROUTE_ORDER.flatMap((name) => {
          const route = routes[name];
          return route?.available ? [[name, { costUsd: nearestCents(route.costUsd), priceGainUsd: route.priceGainUsd, moveUsd: floorCents(sum(route.steps.map((step) => step.move))) }]] : [];
        }),
      ),
    };
  };
  const none = { maker: [], market: [] };
  const clearRuns = clearDebt ? byExec(clearRunsOf) : none;
  const allRuns = all || twapIn ? byExec((exec) => runsUpTo('all', exec, Infinity, all, () => 0)) : none;
  const customRuns = custom ? byExec((exec) => runsUpTo('custom', exec, cashUsd + customAmount, custom, (plan) => Math.max(0, customAmount - netOf(plan)))) : none;
  return {
    exchange,
    pool,
    pools,
    accounts,
    clearDebt,
    all,
    custom,
    slices: { clearDebt: leadSliceOf(clearDebt, inputs), all: leadSliceOf(all, inputs), custom: leadSliceOf(custom, inputs) },
    transfers: { clearDebt: transferAfter(clearDebt), all: transferAfter(all), custom: transferAfter(custom) },
    ...(clearDebt ? { clearDebtSlices: bestRunOf(clearRuns.maker, targeted.maker)?.slices } : {}),
    twapDefault: {
      clearDebt: realizeTwapPickOf(clearRuns, (exec) => targeted[exec]),
      all: realizeTwapPickOf(allRuns, (exec) => untargeted[exec]),
      custom: realizeTwapPickOf(customRuns, (exec) => targeted[exec]),
    },
  };
}

export function realizeTabEstimateOf(tab: Pick<RealizeTab, 'slices'>, target: RealizeTarget, plan: RealizePlan, exec: RealizeExec): RealizeEstimate {
  return slicedEstimateOf(plan, exec, tab.slices[target]);
}

export function imUsedOf(account: AccountLike): ImUsedRow[] {
  const marginBalance = num(account.marginBalance);
  const initialMargin = Math.max(0, num(account.initialMargin));
  if (marginBalance > 0) return [{ account: 'CROSSEX', pct: initialMargin / marginBalance }];
  return [{ account: 'CROSSEX', pct: initialMargin > 0 ? 1 : 0 }];
}

function planMoves(buckets: Bucket[], account: AccountLike, inputs: PlanInputs, goal: Goal): EvenPlan {
  const bucketOf = (wallet: { coin: string; venue: string }) => buckets.find(isWallet(wallet));
  const poolBuckets: Partial<Record<Pool, Bucket>> = {
    CROSSEX: bucketOf(USDT_WALLET),
    HYPERLIQUID: bucketOf(USDC_WALLET),
    LIGHTER: bucketOf(LIGHTER_WALLET),
  };
  const gateBucket = bucketOf(GATE_WALLET);
  const gateCash = gateBucket?.cash ?? 0;
  const ask = positive(inputs.ask) ?? 1;
  const bid = positive(inputs.bid) ?? 1;
  const ruleMax = finiteOrNull(inputs.spotRule?.maxMarketSize ?? '');
  const wallets: Wallets = {
    usdt: holdingOf(poolBuckets.CROSSEX),
    gate: holdingOf(gateBucket),
    venues: { HYPERLIQUID: holdingOf(poolBuckets.HYPERLIQUID), LIGHTER: holdingOf(poolBuckets.LIGHTER) },
  };
  const notionalOf = (pool: Pool): number => {
    const wallet = poolWallet(pool);
    const value = Number(inputs.notional[walletKey(wallet.coin, wallet.venue)] ?? 0);
    return Number.isFinite(value) ? Math.max(0, value) : 0;
  };
  const notional = { CROSSEX: notionalOf('CROSSEX'), HYPERLIQUID: notionalOf('HYPERLIQUID'), LIGHTER: notionalOf('LIGHTER') };
  // A custom move may open an empty wallet, so its two ends are always pools.
  const touched = (pool: Pool): boolean => goal.kind === 'custom' && (goal.from === pool || goal.to === pool);
  const dust = dustOf(goal);
  const pools = POOLS.filter((pool) => notional[pool] > 0 || Math.abs(equityOf(wallets, pool)) >= dust || touched(pool));
  const totalNotional = sum(pools.map((pool) => notional[pool]));
  const noLegs = totalNotional <= 0;
  const shareOf = (pool: Pool): number => (totalNotional > 0 && pools.includes(pool) ? notional[pool] / totalNotional : 0);
  const shares = { CROSSEX: shareOf('CROSSEX'), HYPERLIQUID: shareOf('HYPERLIQUID'), LIGHTER: shareOf('LIGHTER') };
  const gateMovable = gateCash >= DUST_USDC ? gateCash : 0;
  const equity = sum(pools.map((pool) => equityOf(wallets, pool)));
  const mayRealize = goal.kind === 'repay' && hasChargedBorrow(buckets);
  const realizable = new Set(mayRealize ? (inputs.perps ?? []).flatMap((perp) => (paysOn(perp, inputs.realizeExchange) ? (profitPoolOf(perp) ?? []) : [])) : []);
  const targets: Record<Pool, number> =
    goal.kind === 'repay'
      ? repayTargets({ ...wallets, gateMovable }, pools, realizable)
      : goal.kind === 'custom'
        ? customTargets(wallets, pools, goal)
        : { CROSSEX: equity * shares.CROSSEX, HYPERLIQUID: equity * shares.HYPERLIQUID, LIGHTER: equity * shares.LIGHTER };
  const book: Book = {
    ...wallets,
    gateMovable,
    buckets: poolBuckets,
    pools,
    notional,
    shares,
    goal,
    targets,
    marginBalance: num(account.marginBalance),
    initialMargin: num(account.initialMargin),
    ask,
    bid,
    asks: inputs.asks ?? [],
    bids: inputs.bids ?? [],
    takerRate: inputs.spotTakerRate,
    minimum: coinRule(inputs.coins, 'USDC')?.min ?? HYPERLIQUID_MIN_USDC,
    buyMax: spotOrderMax(ask, ruleMax),
    sellMax: spotOrderMax(Math.max(ask, bid), ruleMax),
  };

  if (goal.kind === 'even' && noLegs) return balancedPlan(book, 0, true);
  if (goal.kind === 'custom' && (goal.from === goal.to || !(goal.amount >= DUST_USDC))) return balancedPlan(book, 0, noLegs);

  const gapOf = (pool: Pool): number => (pools.includes(pool) ? targets[pool] - equityOf(wallets, pool) : 0);
  const gaps = { CROSSEX: gapOf('CROSSEX'), HYPERLIQUID: gapOf('HYPERLIQUID'), LIGHTER: gapOf('LIGHTER') };
  const moves = movesFor(pools, gaps, dust);
  if (moves.length === 0) return balancedPlan(book, 0, noLegs);

  const start = moves.map((move) => floorCents(Math.abs(gaps[move.check])));
  const need = sum(moves.map((move) => Math.abs(gaps[move.check])));
  const paying = payingOf(book, moves, start, realizable);
  const realize = paying ? planRealize(realizeInput(buckets, account, inputs, paying)) : null;
  if (paying && realize && realize.refused === null) {
    return realizedPlan(buckets, account, inputs, paying, realize);
  }
  // A custom amount is sent as given, not searched for: the run moves it, or
  // as much of it as cash allows, and the rest is the short.
  const run = (maxRounds: number[], size: Sizer): Run => {
    if (goal.kind !== 'custom') return solve(book, moves, start, maxRounds, size);
    const fixed = simulate(book, moves, start, maxRounds, size);
    const moved = floorCents(sum(fixed.steps.map((step) => step.move)));
    return { ...fixed, cashLimited: floorCents(start[0] - moved) >= DUST_USDC };
  };
  const blocked = blockedReason(inputs, moves);
  const budgets = roundBudgets(moves);
  const roundCap = Math.max(...budgets.map(sum));
  const mixRuns = budgets.map((budget) => run(budget, fillCap));
  const shortReason = (run: Run): string | null => (run.usdtShort ? USDT_SHORT_REASON : null);
  const mixPlans = mixRuns.map((run) => routePlan(book, run, blocked ?? shortReason(run)));
  const openMixes = mixPlans.filter((plan) => plan.available);
  const closedLoops = mixPlans.filter((plan) => plan.rounds > 0 && plan.steps.some((step) => step.kind === 'convert'));
  const bestMix = (openMixes.length > 0 ? openMixes : closedLoops.length > 0 ? closedLoops : mixPlans).reduce(cheaper);
  const mixConverts = bestMix.steps.some((step) => step.kind === 'convert');
  const oneMore = moves.length === 1 && bestMix.rounds < roundCap ? mixPlans[bestMix.rounds + 1].costUsd : null;
  const mix = { ...bestMix, oneMoreRoundCostUsd: oneMore };

  // The pure Spot loop runs to completion, however many rounds that takes
  // (his call 2026-09-19): the trader sees its time beside its fee and picks.
  // The cap only guards against a round that never shrinks the remainder.
  const loopRounds = moves.map(() => LOOP_ROUND_CAP);
  const loopRun = run(loopRounds, leaveMinimum);
  const loop = routePlan(book, loopRun, blocked ?? shortReason(loopRun) ?? loopReason(book, moves, loopRun));
  const convert = routePlan(book, mixRuns[0], shortReason(mixRuns[0]));

  // All three routes are offered. The mix drops out only when it is one of
  // the others in disguise: no rounds is Convert, no Convert is the loop.
  const routes = {
    mix: bestMix.rounds > 0 && mixConverts ? mix : null,
    loop,
    convert,
  };
  const runs: Record<RouteName, Run> = { mix: mixRuns[mixPlans.indexOf(bestMix)], loop: loopRun, convert: mixRuns[0] };
  const recommended = recommend(routes);
  const firstOpen = (['mix', 'loop', 'convert'] as const).find((name) => routes[name]?.available);
  const picked = runs[recommended ?? firstOpen ?? 'convert'];
  const moved = floorCents(sum(picked.steps.map((step) => step.move)));
  if (moved < dust) return { ...balancedPlan(book, picked.cashLimited ? floorCents(need) : 0, noLegs), realize };
  return {
    goal,
    balanced: false,
    noLegs,
    moves: moved,
    shortOfEven: picked.cashLimited ? floorCents(Math.max(0, need - moved)) : 0,
    roundCap,
    split: splitOf(book),
    targets: targetRows(book),
    routes,
    recommended,
    realize,
    customMaxUsd: null,
  };
}

export function pathRule(coin: string, from: string, to: string): PathRule | null {
  const rule = PATHS.find((path) => path.coin === coin && path.from === from && path.to === to);
  return rule ? { ...rule } : null;
}

function pathMax(path: PathRule, account: AccountLike, spot: SpotBalance[] | null): number | null {
  if (path.from !== 'SPOT') {
    const marginBalance = finiteOrNull(account.marginBalance);
    const initialMargin = finiteOrNull(account.initialMargin);
    if (marginBalance === null || initialMargin === null) return 0;
    const asset = (account.assets ?? []).find(isWallet({ coin: path.coin, venue: CROSSEX_VENUE[path.from] }));
    const cash = Number(floorDecimalString(asset?.balance, String(MIN_TRANSFER)));
    return fit({ marginBalance, initialMargin }, cash, num(asset?.equity));
  }
  if (spot === null) return null;
  return floorCents(Math.max(0, spot.find((row) => row.coin === path.coin)?.available ?? 0));
}

function pathMin(path: PathRule, coins: CoinRuleLike[]): number {
  const touchesVenueWallet = VENUE_WALLETS.includes(path.from) || VENUE_WALLETS.includes(path.to);
  if (path.coin === 'USDC' && !touchesVenueWallet) return path.min;
  return Math.max(MIN_TRANSFER, coinRule(coins, path.coin)?.min ?? path.min);
}

function pathFee(path: PathRule, coins: CoinRuleLike[]): number {
  if (path.from !== 'CROSSEX_HYPERLIQUID') return path.feeUsd;
  return coinRule(coins, path.coin)?.fee ?? path.feeUsd;
}

export function transferPaths(input: {
  account: AccountLike;
  spot: SpotBalance[] | null;
  coins: CoinRuleLike[];
}): TransferPath[] {
  return PATHS.map((path) => ({
    ...path,
    max: pathMax(path, input.account, input.spot),
    min: pathMin(path, input.coins),
    feeUsd: pathFee(path, input.coins),
  }));
}
