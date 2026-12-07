import { describe, expect, it, vi } from 'vitest';
import type { NormalizedBook } from '../../src/core/estimate/books';
import { isRefusedOpen, noPriceError, type OpenLeg, openRefusal, refusalError, shrinksHeld } from '../../src/core/openCheck';

const BYBIT = 'BYBIT_FUTURE_QNT_USDT';
const OKX = 'OKX_FUTURE_QNT_USDT';

const bookAt = (mid: number, qty = 1_000): NormalizedBook => ({ bids: [[mid * 0.9999, qty]], asks: [[mid * 1.0001, qty]], ts: 0 });

const leg = (symbol: string, side: 'BUY' | 'SELL', over: Partial<OpenLeg> = {}): OpenLeg => ({ symbol, side, qty: 10, canGoToMarket: true, ...over });
const pair = (over: Partial<OpenLeg> = {}) => [leg(BYBIT, 'BUY', over), leg(OKX, 'SELL', over)];

function check(books: Record<string, NormalizedBook | null>, legs: OpenLeg[], shrinking: string[] = []) {
  const onlyShrinks = vi.fn(async (l: OpenLeg) => shrinking.includes(l.symbol));
  return { onlyShrinks, refusal: openRefusal({ book: async (symbol) => books[symbol] ?? null, onlyShrinks }, legs) };
}

describe('openRefusal', () => {
  it('passes a pair that is priced alike and fits, and reads no position', async () => {
    const { refusal, onlyShrinks } = check({ [BYBIT]: bookAt(100), [OKX]: bookAt(101.9) }, pair());
    expect(await refusal).toBeNull();
    expect(onlyShrinks).not.toHaveBeenCalled();
  });

  it('refuses two assets under one ticker', async () => {
    const { refusal } = check({ [BYBIT]: bookAt(120.9), [OKX]: bookAt(53.16) }, pair());
    expect(await refusal).toEqual({
      code: 'pair-price-gap',
      message: 'QNT is $120.9 on Bybit but $53.16 on OKX. A pair needs both prices within 2%.',
      advice: 'Pick another venue.',
    });
  });

  it('refuses a leg with no price', async () => {
    const { refusal } = check({ [BYBIT]: bookAt(100) }, pair());
    expect(await refusal).toMatchObject({ code: 'ref-price-unavailable', message: 'No QNT price on OKX right now.' });
  });

  it('refuses an order larger than the orders within 2% of mid, on the side it takes', async () => {
    const thin: NormalizedBook = { bids: [[99.99, 1_000]], asks: [[100.01, 5], [101.9, 4], [102.5, 1_000]], ts: 0 };
    const buy = check({ [BYBIT]: thin }, [leg(BYBIT, 'BUY')]);
    expect(await buy.refusal).toEqual({
      code: 'exceeds-book-depth',
      message: 'Bybit has about $900 of QNT orders within 2% of the price, less than this order.',
      advice: 'Lower the size or use a TWAP.',
    });
    expect(await check({ [BYBIT]: thin }, [leg(BYBIT, 'BUY', { qty: 9 })]).refusal).toBeNull();
    expect(await check({ [BYBIT]: thin }, [leg(BYBIT, 'SELL')]).refusal).toBeNull();
  });

  it('does not judge the size of an order that never goes to market', async () => {
    const books = { [BYBIT]: bookAt(100, 1), [OKX]: bookAt(100) };
    const [a, b] = pair();
    expect(await check(books, [{ ...a, canGoToMarket: false }, b]).refusal).toBeNull();
    expect(await check(books, [a, b]).refusal).toMatchObject({ code: 'exceeds-book-depth' });
  });

  it('never refuses legs that only shrink a held position', async () => {
    expect(await check({}, pair(), [BYBIT, OKX]).refusal).toBeNull();
    expect(await check({ [BYBIT]: bookAt(120.9), [OKX]: bookAt(53.16) }, pair(), [BYBIT, OKX]).refusal).toBeNull();
    expect(await check({ [BYBIT]: bookAt(100, 1) }, [leg(BYBIT, 'BUY')], [BYBIT]).refusal).toBeNull();
  });

  it('still judges the leg that opens beside one that shrinks', async () => {
    expect(await check({ [BYBIT]: bookAt(100) }, pair(), [BYBIT]).refusal).toMatchObject({ code: 'ref-price-unavailable' });
    expect(await check({ [OKX]: bookAt(100) }, pair(), [BYBIT]).refusal).toBeNull();
  });
});

describe('shrinksHeld', () => {
  const held = [{ symbol: BYBIT, positionQty: '-10' }];
  it('is true only toward flat and not past it', () => {
    expect(shrinksHeld(held, leg(BYBIT, 'BUY'))).toBe(true);
    expect(shrinksHeld(held, leg(BYBIT, 'BUY', { qty: 10.1 }))).toBe(false);
    expect(shrinksHeld(held, leg(BYBIT, 'SELL'))).toBe(false);
    expect(shrinksHeld(held, leg(OKX, 'BUY'))).toBe(false);
  });
});

describe('the error a send throws', () => {
  const thin = { code: 'exceeds-book-depth' as const, message: 'Thin.', advice: 'Lower the size or use a TWAP.' };
  it('tells a plain deal what to do, and a TWAP slice only why', () => {
    expect(refusalError(thin, false).message).toBe('Thin. Nothing was sent. Lower the size or use a TWAP.');
    expect(refusalError(thin, true).message).toBe('Thin. Nothing was sent.');
    expect(isRefusedOpen(refusalError(thin, true))).toBe(true);
    expect(isRefusedOpen(noPriceError(BYBIT))).toBe(true);
    expect(isRefusedOpen(new Error('x'))).toBe(false);
  });
});
