import type { NormalizedBook } from '../../../src/core/estimate/books';
import type { VenueFeeRow } from '../../../src/core/estimate/fees';
import {
  type AccountLike,
  type AssetLike,
  type Bucket,
  bucketsFrom,
  type PlanInputs,
  type RateLike,
} from '../../../src/core/rebalance/plan';
import type { PerpRule, RealizePerp } from '../../../src/core/rebalance/realize';
import gateBtc from './gate-btc.json';
import gateEth from './gate-eth.json';
import hlBtc from './hl-btc.json';
import hlEth from './hl-eth.json';
import ownerHlEth from './owner-hl-eth.json';

export const OWNER_HL_ETH = { ...ownerHlEth, ts: 0 } as NormalizedBook;
export const HL_ETH = { ...hlEth, ts: 0 } as NormalizedBook;
export const HL_BTC = { ...hlBtc, ts: 0 } as NormalizedBook;
export const GATE_ETH = { ...gateEth, ts: 0 } as NormalizedBook;
export const GATE_BTC = { ...gateBtc, ts: 0 } as NormalizedBook;

export const ETH_MARK = 1821.7;
export const BTC_MARK = 64394.5;
const IM_RATE = 0.05;

export const FEE_ROWS: VenueFeeRow[] = [
  { exchangeType: 'HYPERLIQUID', futureMakerFee: '0.00018', futureTakerFee: '0.00042' },
  { exchangeType: 'GATE', futureMakerFee: '0.0002', futureTakerFee: '0.0005' },
];

export const PERP_RULES: Record<string, PerpRule> = {
  HYPERLIQUID_FUTURE_ETH_USDC: { lotSize: '0.0001', minSize: '0.0001', minNotional: '10' },
  HYPERLIQUID_FUTURE_BTC_USDC: { lotSize: '0.00001', minSize: '0.00001', minNotional: '10' },
  GATE_FUTURE_ETH_USDT: { lotSize: '0.001', minSize: '0.001', minNotional: '0' },
  GATE_FUTURE_BTC_USDT: { lotSize: '0.0001', minSize: '0.0001', minNotional: '0' },
};

const RATES: RateLike[] = [
  { coin: 'USDT', exchangeType: 'CROSSEX', hourInterestRate: String(0.0596 / 8760) },
  { coin: 'USDC', exchangeType: 'HYPERLIQUID', hourInterestRate: String(0.05 / 8760) },
];

export function perp(symbol: string, qty: number, entry: number, mark: number): RealizePerp {
  return {
    symbol,
    positionQty: String(qty),
    entryPrice: String(entry),
    markPrice: String(mark),
    initialMargin: String(Math.abs(qty) * mark * IM_RATE),
  };
}

interface Wallet {
  cash: number;
  upnl: number;
}

export interface BookSpec {
  usdt: Wallet;
  usdc: Wallet;
  availableMargin: number;
  perps: RealizePerp[];
  books: Record<string, NormalizedBook | null>;
  notionalUsd: number;
}

export interface RealizeBook {
  spec: BookSpec;
  account: AccountLike;
  buckets: Bucket[];
  inputs: PlanInputs;
}

function walletAsset(coin: string, venue: string, wallet: Wallet): AssetLike {
  const borrow = Math.max(0, -wallet.cash);
  return {
    coin,
    exchangeType: venue,
    balance: String(wallet.cash),
    availableBalance: String(Math.max(0, wallet.cash)),
    upnl: String(wallet.upnl),
    equity: String(wallet.cash + wallet.upnl),
    liability: String(borrow),
    borrowingInitialMargin: String(borrow * 0.2),
    borrowingMaintenanceMargin: String(borrow * 0.1),
  };
}

export function realizeBook(spec: BookSpec): RealizeBook {
  const marginBalance = spec.usdt.cash + spec.usdt.upnl + spec.usdc.cash + spec.usdc.upnl;
  const account: AccountLike = {
    availableMargin: String(spec.availableMargin),
    marginBalance: String(marginBalance),
    initialMargin: String(marginBalance - spec.availableMargin),
    assets: [
      walletAsset('USDT', 'CROSSEX', spec.usdt),
      walletAsset('USDC', 'HYPERLIQUID', spec.usdc),
      walletAsset('USDC', 'GATE', { cash: 0, upnl: 0 }),
    ],
  };
  return {
    spec,
    account,
    buckets: bucketsFrom(account, RATES, {}),
    inputs: {
      coins: [{ coin: 'USDC', minTransAmount: 11, estFee: 1, isDisabled: 0 }],
      spotRule: { state: 'live' },
      spotTakerRate: 0,
      ask: 1.0001,
      bid: 0.9999,
      notional: { 'USDT/CROSSEX': spec.notionalUsd, 'USDC/HYPERLIQUID': spec.notionalUsd },
      perps: spec.perps,
      books: spec.books,
      feeRows: FEE_ROWS,
      perpRules: PERP_RULES,
      availableMargin: spec.availableMargin,
    },
  };
}

export const ownerBook = (): RealizeBook =>
  realizeBook({
    usdt: { cash: -29_812, upnl: 0 },
    usdc: { cash: 3_140, upnl: 42_174 },
    availableMargin: -1_284,
    perps: [perp('HYPERLIQUID_FUTURE_ETH_USDC', -66, 2_460, 1_821), perp('GATE_FUTURE_ETH_USDT', 66, 1_821, 1_821)],
    books: { HYPERLIQUID_FUTURE_ETH_USDC: OWNER_HL_ETH, GATE_FUTURE_ETH_USDT: GATE_ETH },
    notionalUsd: 66 * 1_821,
  });

export const twoLegs = (): RealizeBook =>
  realizeBook({
    usdt: { cash: -38_000, upnl: 0 },
    usdc: { cash: 1_000, upnl: 40_000 },
    availableMargin: -500,
    perps: [
      perp('HYPERLIQUID_FUTURE_ETH_USDC', -20, ETH_MARK + 1_000, ETH_MARK),
      perp('HYPERLIQUID_FUTURE_BTC_USDC', -2, BTC_MARK + 10_000, BTC_MARK),
      perp('GATE_FUTURE_ETH_USDT', 20, ETH_MARK, ETH_MARK),
      perp('GATE_FUTURE_BTC_USDT', 2, BTC_MARK, BTC_MARK),
    ],
    books: {
      HYPERLIQUID_FUTURE_ETH_USDC: HL_ETH,
      HYPERLIQUID_FUTURE_BTC_USDC: HL_BTC,
      GATE_FUTURE_ETH_USDT: GATE_ETH,
      GATE_FUTURE_BTC_USDT: GATE_BTC,
    },
    notionalUsd: 20 * ETH_MARK + 2 * BTC_MARK,
  });

export const bookBb43 = (): RealizeBook =>
  realizeBook({
    usdt: { cash: -1_652_242.85, upnl: 0 },
    usdc: { cash: 387_901.5, upnl: 2_040_144.35 },
    availableMargin: -160_741.66,
    perps: [
      perp('HYPERLIQUID_FUTURE_BTC_USDC', -92.7005, 85_917, BTC_MARK),
      perp('HYPERLIQUID_FUTURE_ETH_USDC', -50.2602, 2_717, ETH_MARK),
      perp('GATE_FUTURE_BTC_USDT', 92.7005, BTC_MARK, BTC_MARK),
      perp('GATE_FUTURE_ETH_USDT', 50.2602, ETH_MARK, ETH_MARK),
    ],
    books: {
      HYPERLIQUID_FUTURE_ETH_USDC: HL_ETH,
      HYPERLIQUID_FUTURE_BTC_USDC: HL_BTC,
      GATE_FUTURE_ETH_USDT: GATE_ETH,
      GATE_FUTURE_BTC_USDT: GATE_BTC,
    },
    notionalUsd: 3_030_480,
  });

export const bookC0df = (): RealizeBook =>
  realizeBook({
    usdt: { cash: 1_914_502.66, upnl: 13_238_967.45 },
    usdc: { cash: -11_324_464.79, upnl: 0 },
    availableMargin: -1_427_298.05,
    perps: [
      perp('GATE_FUTURE_ETH_USDT', 11_314.2856, ETH_MARK - 895.3, ETH_MARK),
      perp('GATE_FUTURE_BTC_USDT', 144.4668, BTC_MARK - 21_522.5, BTC_MARK),
      perp('HYPERLIQUID_FUTURE_ETH_USDC', -11_314.2856, ETH_MARK, ETH_MARK),
      perp('HYPERLIQUID_FUTURE_BTC_USDC', -144.4668, BTC_MARK, BTC_MARK),
    ],
    books: {
      HYPERLIQUID_FUTURE_ETH_USDC: HL_ETH,
      HYPERLIQUID_FUTURE_BTC_USDC: HL_BTC,
      GATE_FUTURE_ETH_USDT: GATE_ETH,
      GATE_FUTURE_BTC_USDT: GATE_BTC,
    },
    notionalUsd: 14_957_052,
  });

export const ethUp = (hyperliquidBorrow = 18_400): RealizeBook =>
  realizeBook({
    usdt: { cash: 0, upnl: 42_900 },
    usdc: { cash: -hyperliquidBorrow, upnl: 0 },
    availableMargin: 5_000,
    perps: [perp('GATE_FUTURE_ETH_USDT', 66, 2_190, 2_840), perp('HYPERLIQUID_FUTURE_ETH_USDC', -66, 2_840, 2_840)],
    books: { HYPERLIQUID_FUTURE_ETH_USDC: HL_ETH, GATE_FUTURE_ETH_USDT: GATE_ETH },
    notionalUsd: 66 * 2_840,
  });
