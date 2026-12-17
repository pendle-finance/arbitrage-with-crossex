import { describe, expect, it } from 'vitest';
import type { AssetBorosMargin, CrossexPosition, SymbolRule } from '../../api/types';
import { qtyGrouped } from '../../lib/fmt';
import { roundToStep } from '../../lib/ticks';
import { perpKey } from './assetModel';
import {
  addToMark,
  collateralOf,
  hedgeOffOf,
  hedgeSizeOf,
  hedgeStateOf,
  hedgeVenueOf,
  liveHedgeIdsOf,
  runBlockOf,
  shareText,
  type HedgeOffInput,
  type HedgeState,
} from './collateralHedge';

const position = (symbol: string, qty: number, over: Partial<CrossexPosition> = {}): CrossexPosition => ({
  symbol,
  positionSide: qty < 0 ? 'SHORT' : 'LONG',
  positionQty: String(qty),
  positionValue: String(Math.abs(qty) * 81_000),
  entryPrice: '100000',
  markPrice: '81000',
  leverage: '10',
  maxLeverage: '100',
  upnl: '0',
  upnlRate: '0',
  fundingFee: '0',
  fee: '0',
  initialMargin: '0',
  maintenanceMargin: '0',
  ...over,
});

const account = (collateral: string, equityToken: number | undefined, isCross = true): AssetBorosMargin => ({
  tokenId: 1,
  collateral,
  isCross,
  healthFactor: null,
  availableToken: 0,
  equityToken,
  availableUsd: null,
  equityUsd: null,
  maintMarginUsd: null,
});

const rule = (exchange: string, base: string, over: Partial<SymbolRule> = {}): SymbolRule => ({
  symbol: `${exchange}_FUTURE_${base}_USDT`,
  exchange,
  base,
  quote: 'USDT',
  tickSize: '0.1',
  lotSize: '0.0001',
  minSize: '0.0001',
  minNotional: null,
  maxMarketSize: null,
  maxLimitSize: null,
  state: 'live',
  ...over,
});

const GATE = 'GATE_FUTURE_BTC_USDT';
const HL = 'HYPERLIQUID_FUTURE_BTC_USDC';

describe('Boros collateral', () => {
  it('adds cross and isolated accounts of the coin, matched without case', () => {
    expect(collateralOf('BTC', [account('BTC', 0.5), account('btc', 0.12, false), account('USDT', 9_000)])).toBeCloseTo(0.62, 12);
  });

  it('never counts a USDT account for BTC', () => {
    expect(collateralOf('BTC', [account('USDT', 50_000)])).toBe(0);
  });

  it('is not read when the server gives no equity', () => {
    expect(collateralOf('BTC', [account('BTC', 0.5), account('BTC', undefined, false)])).toBeNull();
    expect(collateralOf('BTC', null)).toBeNull();
  });
});

describe('hedgeStateOf', () => {
  const base = { coin: 'BTC', borosMargin: [account('BTC', 0.62)] };

  it('the PnL uses the hedge own price', () => {
    const s = hedgeStateOf({
      ...base,
      positions: [position(GATE, -4.62, { entryPrice: '98658', initialMargin: '18480' })],
      exclusions: { [perpKey(GATE)]: { qty: 0.62, at: 90_000 } },
    });
    expect(s.marks).toHaveLength(1);
    expect(s.marks[0]).toMatchObject({ symbol: GATE, exchange: 'GATE', size: 0.62, positionQty: 4.62, at: 90_000, markPrice: 81_000 });
    expect(s.marks[0].pricePnlUsd).toBeCloseTo(5_580, 9);
    expect(s.marks[0].initialMarginUsd).toBeCloseTo(18_480 * (0.62 / 4.62), 9);
    expect(s).toMatchObject({ collateral: 0.62, hedged: 0.62, share: 1, left: 0, over: 0, level: 'even' });
  });

  it('counts the smaller of the mark and the live short', () => {
    const s = hedgeStateOf({ ...base, positions: [position(GATE, -0.3)], exclusions: { [perpKey(GATE)]: { qty: 0.62, at: 90_000 } } });
    expect(s.hedged).toBe(0.3);
    expect(s.left).toBeCloseTo(0.32, 12);
  });

  it('a mark on a long or on no position is no hedge', () => {
    const s = hedgeStateOf({
      ...base,
      positions: [position(GATE, 1)],
      exclusions: { [perpKey(GATE)]: { qty: 0.62, at: 90_000 }, [perpKey(HL)]: { qty: 0.2 } },
    });
    expect(s.marks).toEqual([]);
    expect(s).toMatchObject({ hedged: 0, share: 0, left: 0.62, level: 'under' });
  });

  it('a mark with no price uses the average entry price', () => {
    const s = hedgeStateOf({ ...base, positions: [position(HL, -1, { entryPrice: '95000' })], exclusions: { [perpKey(HL)]: { qty: 0.2 } } });
    expect(s.marks[0].at).toBe(95_000);
    expect(s.marks[0].pricePnlUsd).toBeCloseTo(0.2 * 14_000, 9);
  });

  it('has one row per exchange', () => {
    const s = hedgeStateOf({
      ...base,
      positions: [position(GATE, -4.3), position(HL, -4.32), position('GATE_FUTURE_ETH_USDT', -1)],
      exclusions: { [perpKey(GATE)]: { qty: 0.3, at: 90_000 }, [perpKey(HL)]: { qty: 0.32, at: 91_000 }, [perpKey('GATE_FUTURE_ETH_USDT')]: { qty: 1 } },
    });
    expect(s.marks.map((m) => m.exchange)).toEqual(['GATE', 'HYPERLIQUID']);
    expect(s.hedged).toBeCloseTo(0.62, 12);
  });

  it('above 101% the share is a warning', () => {
    const s = hedgeStateOf({ ...base, borosMargin: [account('BTC', 0.57)], positions: [position(GATE, -0.62)], exclusions: { [perpKey(GATE)]: { qty: 0.62, at: 90_000 } } });
    expect(s.level).toBe('over');
    expect(s.over).toBeCloseTo(0.05, 12);
    expect(shareText(s.share ?? 0)).toBe('109%');
  });

  it('a hedge with nothing on Boros is over, and a hedge with Boros not read has no share', () => {
    const marked = { positions: [position(GATE, -0.62)], exclusions: { [perpKey(GATE)]: { qty: 0.62, at: 90_000 } } };
    expect(hedgeStateOf({ coin: 'BTC', borosMargin: [], ...marked })).toMatchObject({ collateral: 0, share: null, left: 0, over: 0.62, level: 'over' });
    expect(hedgeStateOf({ coin: 'BTC', borosMargin: null, ...marked })).toMatchObject({ collateral: null, hedged: 0.62, share: null, left: null, level: null });
  });

  it('no collateral and no hedge has no level', () => {
    expect(hedgeStateOf({ coin: 'BTC', borosMargin: [], positions: [], exclusions: {} }).level).toBeNull();
  });

  it('the thresholds use the exact share, not the text', () => {
    const at = (share: number) =>
      hedgeStateOf({ coin: 'BTC', borosMargin: [account('BTC', 1)], positions: [position(GATE, -2)], exclusions: { [perpKey(GATE)]: { qty: share } } });
    expect(at(0.98999).level).toBe('under');
    expect(shareText(0.98999)).toBe('99%');
    expect(at(0.99).level).toBe('even');
    expect(at(1.01).level).toBe('even');
    expect(at(1.0101).level).toBe('over');
  });

  it('less than one lot on Boros is nothing to hedge', () => {
    const dust = hedgeStateOf({ ...base, borosMargin: [account('BTC', 0.00000003)], lot: 0.0001, positions: [position(GATE, -4.62)], exclusions: { [perpKey(GATE)]: { qty: 0.62, at: 90_000 } } });
    expect(dust).toMatchObject({ collateral: 0, share: null, left: 0, level: 'over' });
    const bare = hedgeStateOf({ ...base, borosMargin: [account('BTC', 0.00000003)], lot: 0.0001, positions: [], exclusions: {} });
    expect(bare).toMatchObject({ collateral: 0, level: null });
    const oneLot = hedgeStateOf({ ...base, borosMargin: [account('BTC', 0.0001)], lot: 0.0001, positions: [], exclusions: {} });
    expect(oneLot).toMatchObject({ collateral: 0.0001, left: 0.0001, level: 'under' });
  });

  it('a Boros equity below 0 is nothing to hedge', () => {
    const s = hedgeStateOf({ ...base, borosMargin: [account('BTC', -0.001)], positions: [position(GATE, -4.62)], exclusions: { [perpKey(GATE)]: { qty: 0.62, at: 90_000 } } });
    expect(s).toMatchObject({ collateral: 0, share: null, left: 0, level: 'over' });
  });

  it('what is left prints as the exact size', () => {
    const s = hedgeStateOf({ ...base, borosMargin: [account('BTC', 0.6201)], positions: [position(GATE, -4.62)], exclusions: { [perpKey(GATE)]: { qty: 0.62, at: 90_000 } } });
    expect(s.left).toBe(0.0001);
    expect(qtyGrouped(s.left ?? 0)).toBe('0.0001');
  });

  it('holds from a $50 hedge to a $6M one', () => {
    for (const qty of [0.000617, 74.07]) {
      const s = hedgeStateOf({ coin: 'BTC', borosMargin: [account('BTC', qty)], positions: [position(GATE, -qty * 2)], exclusions: { [perpKey(GATE)]: { qty: qty / 2, at: 90_000 } } });
      expect(s.share).toBeCloseTo(0.5, 12);
      expect(s.left).toBeCloseTo(qty / 2, 12);
      expect(s.marks[0].pricePnlUsd).toBeCloseTo((qty / 2) * 9_000, 6);
    }
  });
});

describe('shareText', () => {
  it('is a whole % with one decimal under 1% and from 98% to 102%', () => {
    expect(shareText(0)).toBe('0%');
    expect(shareText(0.05)).toBe('5%');
    expect(shareText(0.004)).toBe('0.4%');
    expect(shareText(0.0004)).toBe('<0.1%');
    expect(shareText(0.654)).toBe('65%');
    expect(shareText(0.985)).toBe('98.5%');
    expect(shareText(1)).toBe('100%');
    expect(shareText(1.015)).toBe('101.5%');
    expect(shareText(1.0877)).toBe('109%');
  });
});

describe('hedgeVenueOf', () => {
  const rules = ['GATE', 'HYPERLIQUID', 'BINANCE', 'OKX', 'LIGHTER'].map((ex) => rule(ex, 'BTC'));

  it('uses the largest short', () => {
    expect(hedgeVenueOf('BTC', [position(GATE, -1), position(HL, -4)], rules)).toEqual({ symbol: HL, exchange: 'HYPERLIQUID' });
  });

  it('never shorts where the coin is long', () => {
    expect(hedgeVenueOf('BTC', [position(GATE, 1)], rules)).toEqual({ symbol: 'HYPERLIQUID_FUTURE_BTC_USDT', exchange: 'HYPERLIQUID' });
  });

  it('takes Gate first with no position', () => {
    expect(hedgeVenueOf('BTC', [], rules)?.exchange).toBe('GATE');
  });

  it('skips an exchange that does not list the coin', () => {
    expect(hedgeVenueOf('BTC', [position(GATE, 1)], [rule('GATE', 'BTC'), rule('BINANCE', 'BTC')])?.exchange).toBe('BINANCE');
  });

  it('never picks an exchange where the coin is both short and long', () => {
    const gateUsdc = 'GATE_FUTURE_BTC_USDC';
    expect(hedgeVenueOf('BTC', [position(GATE, -4), position(gateUsdc, 1)], rules)).toEqual({ symbol: 'HYPERLIQUID_FUTURE_BTC_USDT', exchange: 'HYPERLIQUID' });
    expect(hedgeVenueOf('BTC', [position(GATE, -4), position(gateUsdc, 1), position(HL, -0.5)], rules)).toEqual({ symbol: HL, exchange: 'HYPERLIQUID' });
    expect(hedgeVenueOf('BTC', [position(GATE, -4), position(gateUsdc, 1)], [rule('GATE', 'BTC')])).toBeNull();
  });

  it('has none when the coin is long on every exchange', () => {
    const longs = rules.map((r) => position(r.symbol, 1));
    expect(hedgeVenueOf('BTC', longs, rules)).toBeNull();
  });
});

describe('hedgeSizeOf', () => {
  it("rounds the hedge down to the exchange's lot", () => {
    expect(hedgeSizeOf(0.6200000001, 0.6200000001, rule('GATE', 'BTC'), 81_000)).toMatchObject({ size: 0.62, text: '0.6200', belowMin: false });
    expect(hedgeSizeOf(0.1 + 0.2, 1, rule('GATE', 'BTC'), 81_000).size).toBe(0.3);
    expect(hedgeSizeOf(0.62999, 1, rule('BINANCE', 'BTC', { lotSize: '0.001', minSize: '0.001' }), 81_000).size).toBe(0.629);
  });

  it('takes the smaller of the two sizes', () => {
    expect(hedgeSizeOf(0.8, 0.62, rule('GATE', 'BTC'), 81_000).size).toBe(0.62);
    expect(hedgeSizeOf(0.3, 0.62, rule('GATE', 'BTC'), 81_000).size).toBe(0.3);
  });

  it('a size under the smallest order says the smallest size', () => {
    const binance = rule('BINANCE', 'BTC', { lotSize: '0.001', minSize: '0.001', minNotional: '50' });
    expect(hedgeSizeOf(0.0004, 0.0004, binance, 81_000)).toMatchObject({ size: 0, minSize: 0.001, belowMin: true });
  });

  it('the smallest value in dollars sets the smallest size', () => {
    const hl = rule('HYPERLIQUID', 'BTC', { lotSize: '0.00001', minSize: '0.00001', minNotional: '10' });
    expect(hedgeSizeOf(0.0001, 1, hl, 81_000)).toMatchObject({ minSize: 0.00013, belowMin: true });
    expect(hedgeSizeOf(0.00013, 1, hl, 81_000).belowMin).toBe(false);
    expect(hedgeSizeOf(0.0001, 1, hl, null)).toMatchObject({ minSize: 0.00001, belowMin: false });
  });

  it('a smallest size off the lot still counts', () => {
    const lighter = rule('LIGHTER', 'BTC', { lotSize: '0.00001', minSize: '0.00007', minNotional: '10' });
    expect(hedgeSizeOf(0.00007, 1, lighter, 200_000).belowMin).toBe(false);
    expect(hedgeSizeOf(0.00006, 1, lighter, 200_000).belowMin).toBe(true);
  });

  it('an empty size is under the smallest order', () => {
    expect(hedgeSizeOf(0, 0.62, rule('GATE', 'BTC'), 81_000).belowMin).toBe(true);
    expect(hedgeSizeOf(Number.NaN, 0.62, rule('GATE', 'BTC'), 81_000).belowMin).toBe(true);
  });

  it('keeps a $6M hedge whole to the lot', () => {
    expect(hedgeSizeOf(74.0741234, 74.0741234, rule('GATE', 'BTC'), 81_000)).toMatchObject({ size: 74.0741, text: '74.0741' });
  });
});

describe('runBlockOf', () => {
  const realize = (status: 'running' | 'halted' | 'done' | 'abandoned', base = 'BTC', paused = false) => ({
    status,
    paused,
    kind: 'realize' as const,
    goal: 'even' as const,
    realize: { legs: [{ base }] },
  });

  it('no hedge while a run is stopped on this coin', () => {
    expect(runBlockOf('BTC', realize('halted'))).toEqual({ run: 'realize', stopped: true });
    expect(runBlockOf('btc', { status: 'halted', kind: 'delever', goal: 'even', delever: { legs: [{ base: 'BTC' }] } })).toEqual({ run: 'delever', stopped: true });
    expect(runBlockOf('BTC', { ...realize('halted'), goal: 'repay' })).toEqual({ run: 'clearDebt', stopped: true });
  });

  it('a run stopped on another coin does not block', () => {
    expect(runBlockOf('BTC', realize('halted', 'ETH'))).toBeNull();
  });

  it('a running or paused run blocks every coin', () => {
    expect(runBlockOf('BTC', realize('running', 'ETH'))).toEqual({ run: 'realize', stopped: false });
    expect(runBlockOf('BTC', realize('halted', 'ETH', true))).toEqual({ run: 'realize', stopped: false });
    expect(runBlockOf('BTC', { status: 'running', goal: 'repay' })).toEqual({ run: 'clearDebt', stopped: false });
  });

  it('an ended or abandoned run does not block', () => {
    expect(runBlockOf('BTC', realize('done'))).toBeNull();
    expect(runBlockOf('BTC', realize('abandoned'))).toBeNull();
    expect(runBlockOf('BTC', null)).toBeNull();
  });
});

describe('liveHedgeIdsOf', () => {
  it('lists the live hedge deals of the coin only', () => {
    const deal = (id: string, contract: string) => ({ pair: { id, a: { contract } } });
    expect(
      liveHedgeIdsOf('BTC', [deal('hx-2', GATE), deal('hc-1', HL), deal('plain', GATE), deal('hc-3', 'GATE_FUTURE_ETH_USDT')]),
    ).toEqual(['hc-1', 'hx-2']);
  });
});

describe('hedgeOffOf', () => {
  const state = (over: Partial<HedgeState> = {}): HedgeState => ({
    coin: 'BTC',
    collateral: 0.62,
    hedged: 0,
    share: 0,
    left: 0.62,
    over: 0,
    level: 'under',
    marks: [],
    ...over,
  });
  const input = (over: Partial<HedgeOffInput> = {}): HedgeOffInput => ({
    watched: false,
    sending: false,
    closing: false,
    run: null,
    unread: null,
    failed: { positions: false, marks: false, boros: false, rule: false },
    state: state(),
    venue: { symbol: GATE, exchange: 'GATE' },
    size: { size: 0.62, text: '0.6200', minSize: 0.0001, belowMin: false },
    ...over,
  });

  it('is on when everything is read and something is left', () => {
    expect(hedgeOffOf(input())).toBeNull();
  });

  it('gives the first reason in order', () => {
    expect(hedgeOffOf(input({ watched: true, sending: true }))).toEqual({ code: 'watched' });
    expect(hedgeOffOf(input({ sending: true, run: { run: 'realize', stopped: true } }))).toEqual({ code: 'sending' });
    expect(hedgeOffOf(input({ run: { run: 'realize', stopped: true }, unread: 'boros' }))).toEqual({ code: 'run', run: 'realize', stopped: true });
    expect(hedgeOffOf(input({ unread: 'boros' }))).toEqual({ code: 'not-read', what: 'boros', failed: false });
    expect(hedgeOffOf(input({ state: null }))).toEqual({ code: 'not-read', what: 'positions', failed: false });
  });

  it('a hedge being closed is not a hedge being sent', () => {
    expect(hedgeOffOf(input({ closing: true }))).toEqual({ code: 'closing' });
    expect(hedgeOffOf(input({ sending: true, closing: true }))).toEqual({ code: 'sending' });
  });

  it('says which read failed, and only after it failed', () => {
    const failed = { positions: false, marks: false, boros: true, rule: true };
    expect(hedgeOffOf(input({ unread: 'boros', failed }))).toEqual({ code: 'not-read', what: 'boros', failed: true });
    expect(hedgeOffOf(input({ size: null, failed }))).toEqual({ code: 'not-read', what: 'rule', failed: true });
    expect(hedgeOffOf(input({ size: null }))).toEqual({ code: 'not-read', what: 'rule', failed: false });
  });

  it('says why nothing can be hedged', () => {
    expect(hedgeOffOf(input({ state: state({ collateral: 0, left: 0 }) }))).toEqual({ code: 'no-collateral' });
    expect(hedgeOffOf(input({ state: state({ hedged: 0.62, share: 1, left: 0, level: 'even' }) }))).toEqual({ code: 'all-hedged' });
    expect(hedgeOffOf(input({ venue: null }))).toEqual({ code: 'long-everywhere', coin: 'BTC' });
    expect(hedgeOffOf(input({ size: null }))).toEqual({ code: 'not-read', what: 'rule', failed: false });
  });

  it('too small to hedge says so', () => {
    expect(
      hedgeOffOf(input({ venue: { symbol: 'BINANCE_FUTURE_BTC_USDT', exchange: 'BINANCE' }, size: { size: 0, text: '0.000', minSize: 0.001, belowMin: true } })),
    ).toEqual({ code: 'below-min', exchange: 'BINANCE', coin: 'BTC', minSize: 0.001 });
  });
});

describe('addToMark', () => {
  const short = (qty: number, entry: number) => ({ qty, entry });

  it('prices the added part at the average of the part not yet marked', () => {
    const saved = addToMark({ size: 0.2, at: 90_000 }, 0.3, short(4.5, 91_000), '0.00001');
    expect(saved?.qty).toBeCloseTo(0.5, 12);
    expect(saved?.at).toBeCloseTo(90_627.907, 3);
  });

  it('a marked part bought dearer does not count twice', () => {
    const whole = (0.3 * 110_000 + 0.32 * 90_000) / 0.62;
    const saved = addToMark({ size: 0.3, at: 110_000 }, 0.32, short(0.62, whole), '0.0001');
    expect(saved?.qty).toBeCloseTo(0.62, 12);
    expect(saved?.at).toBeCloseTo(whole, 6);
  });

  it('uses the entry when nothing is left unmarked or the average is not a price', () => {
    expect(addToMark({ size: 4.5, at: 90_000 }, 0.1, short(4.5, 91_000), '0.0001')?.at).toBeCloseTo((4.5 * 90_000 + 0.1 * 91_000) / 4.6, 6);
    expect(addToMark({ size: 1, at: 200_000 }, 0.5, short(2, 91_000), '0.0001')?.at).toBeCloseTo((200_000 + 0.5 * 91_000) / 1.5, 6);
    expect(addToMark(undefined, 0.62, short(0.62, 91_000), '0.0001')).toEqual({ qty: 0.62, at: 91_000 });
  });

  it("floors the mark to the exchange's lot", () => {
    expect(addToMark(undefined, 0.123456789, short(1, 91_000), '0.0001')).toEqual({ qty: 0.1234, at: 91_000 });
    expect(addToMark({ size: 0.1, at: 90_000 }, 0.00005, short(1, 91_000), '0.0001')).toBeNull();
    expect(addToMark(undefined, 0.00005, short(1, 91_000), '0.0001')).toBeNull();
  });

  it.each([
    ['$50', 50],
    ['$5,000', 5_000],
    ['$100,000', 100_000],
    ['$1,000,000', 1_000_000],
    ['$6,000,000', 6_000_000],
  ])('a hand mark of %s can be closed at its own Max', (_rung, usd) => {
    for (const lot of ['0.0001', '0.00001', '0.001']) {
      const onLot = Number(roundToStep(usd / 90_000, lot, 'down'));
      for (const take of [onLot, onLot - Number(lot) * 1e-6, onLot + Number(lot) * 0.37, usd / 90_000]) {
        if (!(take > 0)) continue;
        const before = Number(roundToStep(take / 3, lot, 'down'));
        for (const mark of [undefined, before > 0 ? { size: before, at: 88_000 } : undefined]) {
          const saved = addToMark(mark, take, short(take * 4, 91_000), lot);
          const want = Number(roundToStep((mark?.size ?? 0) + take, lot, 'down'));
          if (want <= (mark?.size ?? 0)) {
            expect(saved).toBeNull();
            continue;
          }
          expect(saved?.qty).toBe(want);
          expect(roundToStep(saved?.qty ?? 0, lot, 'down')).toBe(roundToStep(want, lot, 'down'));
          expect((mark?.size ?? 0) + take - (saved?.qty ?? 0)).toBeLessThan(Number(lot));
          expect(saved?.at).toBeGreaterThan(87_999);
          expect(saved?.at).toBeLessThan(91_001);
        }
      }
    }
  });
});
