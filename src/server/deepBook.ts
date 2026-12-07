import { fetchDeepBook, fetchWideBook, type NormalizedBook } from '../core/estimate/books';
import { parseSymbol } from '../core/numbers';
import type { AppDeps } from './app';
import { TTL } from './cache';

export const deepBookOf = (deps: Pick<AppDeps, 'cache'>, symbol: string): Promise<NormalizedBook | null> => {
  const { exchange, base, quote } = parseSymbol(symbol);
  return deps.cache.get(`book:deep:${symbol}`, TTL.live, () => fetchDeepBook(exchange, base, quote)).then(
    ({ value }) => value,
    () => null,
  );
};

export const checkBookOf = async (deps: Pick<AppDeps, 'cache'>, symbol: string): Promise<NormalizedBook | null> => {
  const { exchange, base, quote } = parseSymbol(symbol);
  const wide = await deps.cache.get(`book:check:${symbol}`, TTL.live, () => fetchWideBook(exchange, base, quote)).catch(() => null);
  return wide?.value ?? deepBookOf(deps, symbol);
};
