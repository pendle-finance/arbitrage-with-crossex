import nock from 'nock';
import type { NormalizedBook } from '../../src/core/estimate/books';
import type { AccountLike } from '../../src/core/rebalance/plan';
import type { RealizePerp } from '../../src/core/rebalance/realize';
import { FEE_ROWS, GATE_ETH, OWNER_HL_ETH, perp, PERP_RULES, realizeBook, type RealizeBook } from '../unit/fixtures/realize-books';
import { gate } from './helpers/gate-nock';
import { accountA, asset } from './helpers/rebalance';

const API = '/api/v4';
const HL_ETH = 'HYPERLIQUID_FUTURE_ETH_USDC';

export const REFUSAL = { label: 'INVALID_PARAM_VALUE', message: 'refused by the test' };
export const OWNER_MARK = 1_821;

export const HEDGED_POSITIONS = [
  { symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', position_side: 'NONE', position_qty: '-0.1', position_value: '250', mark_price: '2500' },
  { symbol: 'GATE_FUTURE_ETH_USDT', position_side: 'NONE', position_qty: '0.1', position_value: '250', mark_price: '2500' },
];

export const PERP_RULE_ROWS = Object.entries(PERP_RULES).map(([symbol, rule]) => ({
  symbol,
  exchange_type: symbol.split('_')[0],
  business_type: 'FUTURE',
  state: 'live',
  lot_size: rule.lotSize,
  min_size: rule.minSize,
  min_notional: rule.minNotional,
}));

export const FEE_WIRE_ROWS = FEE_ROWS.map((row) => ({
  exchange_type: row.exchangeType,
  future_maker_fee: row.futureMakerFee,
  future_taker_fee: row.futureTakerFee,
  ...(row.exchangeType === 'GATE' ? { spot_maker_fee: '0', spot_taker_fee: '0' } : {}),
  special_fee_list: [],
}));

export const wireAccount = (account: AccountLike) => ({
  user_id: '1',
  available_margin: account.availableMargin,
  margin_balance: account.marginBalance,
  initial_margin: account.initialMargin,
  account_mode: 'CROSS_EXCHANGE',
  assets: (account.assets ?? []).map((a) =>
    asset(a.coin ?? '', a.exchangeType ?? '', {
      balance: a.balance ?? '0',
      available_balance: a.availableBalance ?? '0',
      upnl: a.upnl ?? '0',
      equity: a.equity ?? '0',
      liability: a.liability ?? '0',
      borrowing_initial_margin: a.borrowingInitialMargin,
      borrowing_maintenance_margin: a.borrowingMaintenanceMargin,
    }),
  ),
});

export const wirePosition = (row: RealizePerp) => ({
  symbol: row.symbol,
  position_side: 'NONE',
  position_qty: row.positionQty,
  position_value: String(Math.abs(Number(row.positionQty)) * Number(row.markPrice)),
  entry_price: row.entryPrice,
  mark_price: row.markPrice,
  initial_margin: row.initialMargin,
  upnl: String(Number(row.positionQty) * (Number(row.markPrice) - Number(row.entryPrice))),
  ...(row.maxLeverage ? { max_leverage: row.maxLeverage } : {}),
});

export const OWNER_RATES = [
  { coin: 'USDT', exchange_type: 'CROSSEX', hour_interest_rate: String(0.0596 / 8760), time: String(Date.now()) },
  { coin: 'USDC', exchange_type: 'HYPERLIQUID', hour_interest_rate: String(0.05 / 8760), time: String(Date.now()) },
];

export const ownerAccount = (): RealizeBook =>
  realizeBook({
    usdt: { cash: -7_169.33, upnl: 0 },
    usdc: { cash: 55.98, upnl: 66 * (2_100 - OWNER_MARK) },
    availableMargin: 2_000,
    perps: [perp(HL_ETH, -66, 2_100, OWNER_MARK), perp('GATE_FUTURE_ETH_USDT', 66, OWNER_MARK, OWNER_MARK)],
    books: { [HL_ETH]: OWNER_HL_ETH, GATE_FUTURE_ETH_USDT: GATE_ETH },
    notionalUsd: 66 * OWNER_MARK,
  });

export type ViewOpts = {
  account?: unknown;
  disabled?: string;
  accountDelayMs?: number;
  positions?: unknown[];
  rates?: unknown[];
  now?: number;
  transferReads?: boolean;
};

export function mockView(opts: ViewOpts = {}): void {
  const accounts = gate().persist().get(`${API}/crossex/accounts`).query(true);
  if (opts.accountDelayMs) accounts.delay(opts.accountDelayMs);
  accounts.reply(200, opts.account ?? accountA);
  gate()
    .persist()
    .get(`${API}/crossex/interest_rate`)
    .query(true)
    .reply(200, opts.rates ?? [{ coin: 'USDC', exchange_type: 'HYPERLIQUID', hour_interest_rate: '0.000005', time: String(opts.now ?? Date.now()) }]);
  gate().persist().get(`${API}/crossex/history_margin_interests`).query(true).reply(200, []);
  gate().persist().get(`${API}/crossex/positions`).query(true).reply(200, opts.positions ?? HEDGED_POSITIONS);
  if (opts.transferReads !== false) {
    gate()
      .persist()
      .get(`${API}/crossex/transfers/coin`)
      .query(true)
      .reply(200, [{ coin: 'USDC', min_trans_amount: '11', est_fee: '1', precision: 5, is_disabled: opts.disabled ?? '0' }]);
  }
  gate()
    .persist()
    .get(`${API}/crossex/rule/symbols`)
    .query(true)
    .reply(200, [{ symbol: 'GATE_SPOT_USDC_USDT', exchange_type: 'GATE', business_type: 'SPOT', state: 'live' }, ...PERP_RULE_ROWS]);
  gate().persist().get(`${API}/crossex/fee`).query(true).reply(200, FEE_WIRE_ROWS);
  if (opts.transferReads !== false) {
    gate()
      .persist()
      .get(`${API}/spot/tickers`)
      .query(true)
      .reply(200, [{ currency_pair: 'USDC_USDT', lowest_ask: '1.0001', highest_bid: '0.9999', last: '1' }]);
  }
}

export function mockRealizeAccount(
  book: RealizeBook,
  hl: Partial<Record<'ETH' | 'BTC', NormalizedBook>> = { ETH: OWNER_HL_ETH },
  view: Pick<ViewOpts, 'accountDelayMs' | 'transferReads'> = {},
): void {
  mockView({ account: wireAccount(book.account), positions: book.spec.perps.map(wirePosition), rates: OWNER_RATES, ...view });
  const levels = (side: Array<[number, number]>) => side.map(([px, sz]) => ({ px: String(px), sz: String(sz), n: 1 }));
  for (const [coin, levelBook] of Object.entries(hl)) {
    if (!levelBook) continue;
    nock('https://api.hyperliquid.xyz')
      .persist()
      .post('/info', (body) => body.type === 'l2Book' && body.coin === coin)
      .reply(200, { coin, levels: [levels(levelBook.bids), levels(levelBook.asks)] });
  }
}

export function mockGateEthBook(): void {
  nock('https://api.gateio.ws')
    .persist()
    .get('/api/v4/futures/usdt/contracts/ETH_USDT')
    .query(true)
    .reply(200, { name: 'ETH_USDT', quanto_multiplier: '0.01', order_price_round: '0.01' });
  nock('https://api.gateio.ws')
    .persist()
    .get('/api/v4/futures/usdt/order_book')
    .query(true)
    .reply(200, { bids: [{ p: '1820.9', s: 1_000_000 }], asks: [{ p: '1821.1', s: 1_000_000 }] });
}

export function refuseSends(): void {
  gate().persist().post(`${API}/crossex/transfers`).query(true).reply(400, REFUSAL);
  gate().persist().post(`${API}/crossex/orders`).query(true).reply(400, REFUSAL);
}
