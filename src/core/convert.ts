import { parseSymbol } from './numbers';

export type MarketKind = 'perp' | 'spot' | 'convert' | 'other';

export interface ConvertFill {
  from: string;
  to: string;
  sent: number;
  received: number;
  rate: number;
  costUsd: number;
}

const KIND_OF_BUSINESS: Record<string, MarketKind> = { FUTURE: 'perp', SPOT: 'spot', CONVERT: 'convert' };

const DOLLAR_COINS = new Set(['USDT', 'USDC']);

const positive = (n: number): boolean => Number.isFinite(n) && n > 0;

export const marketKind = (symbol: string): MarketKind => KIND_OF_BUSINESS[parseSymbol(symbol).business] ?? 'other';

export function convertFill(symbol: string, side: unknown, qty: unknown, price: unknown): ConvertFill | null {
  const { business, base, quote } = parseSymbol(symbol);
  const size = Number(qty);
  const px = Number(price);
  const dir = String(side ?? '').toUpperCase();
  if (business !== 'CONVERT' || !DOLLAR_COINS.has(base) || !DOLLAR_COINS.has(quote)) return null;
  if (!positive(size) || !positive(px) || (dir !== 'SELL' && dir !== 'BUY')) return null;
  const value = size * px;
  return dir === 'SELL'
    ? { from: base, to: quote, sent: size, received: value, rate: px, costUsd: size - value }
    : { from: quote, to: base, sent: value, received: size, rate: size / value, costUsd: value - size };
}
