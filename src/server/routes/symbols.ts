import type { FastifyInstance } from 'fastify';
import type { TaggedRule } from '../../core/clients';
import { CoreError } from '../../core/errors';
import { BOOK_VENUES, hyperliquidDex } from '../../core/estimate/books';
import { isQuoteTwin, parseSymbol } from '../../core/numbers';
import type { AppDeps } from '../app';
import { TTL } from '../cache';
import { positionLimitFor } from './leverage';

interface SymbolInfo {
  symbol: string;
  exchange: string;
  base: string;
  quote: string;
  tickSize: string;
  lotSize: string;
  minSize: string;
  /** Live-API truth: Gate returns null on symbols without the limit (the SDK's
   * `string` typing lies) — null means "no limit" everywhere downstream. */
  minNotional: string | null;
  maxMarketSize: string | null;
  maxLimitSize: string | null;
  contractSize: string | null;
  state: string;
  tag: string;
}

interface SymbolsQuery {
  q?: string;
  base?: string;
  exchange?: string;
  multiOnly?: string;
  fresh?: string;
}

function toInfo(rule: TaggedRule): SymbolInfo {
  const { exchange, base, quote } = parseSymbol(rule.symbol);
  return {
    symbol: rule.symbol,
    exchange,
    base,
    quote,
    tickSize: rule.tickSize,
    lotSize: rule.lotSize,
    minSize: rule.minSize,
    minNotional: rule.minNotional,
    maxMarketSize: rule.maxMarketSize,
    maxLimitSize: rule.maxLimitSize,
    contractSize: rule.contractSize,
    state: rule.state,
    tag: rule.tag ?? '',
  };
}

function hasReadableBook(s: SymbolInfo): boolean {
  if (!BOOK_VENUES.has(s.exchange) || s.symbol !== s.symbol.toUpperCase()) return false;
  const expectedTag = s.exchange === 'HYPERLIQUID' ? hyperliquidDex(s.base, s.quote) : '';
  return s.tag === expectedTag;
}

/** Cached full rule list mapped to SymbolInfo, filtered to live FUTURE perps
 * (minus the excluded USDC twins). Every coin CrossEx lists: the perp tickets
 * trade any of them. Boros markets, alerts and Opportunities keep their own
 * SUPPORTED_COINS gate (src/core/coins.ts). */
export async function livePerps(
  deps: AppDeps,
  fresh: boolean,
): Promise<{ list: SymbolInfo[]; stale: boolean }> {
  const { value, stale } = await deps.cache.get(
    'rules:all',
    TTL.static,
    async () => (await deps.getClients().crossEx.listCrossexRuleSymbols()).body,
    { fresh },
  );
  const list = value
    .filter((r) => r.businessType === 'FUTURE' && r.state === 'live' && Number(r.delistTime ?? '0') === 0)
    .map(toInfo)
    .filter((s) => !isQuoteTwin(s.exchange, s.quote));
  return { list, stale };
}

export function symbolsRoutes(deps: AppDeps) {
  return async function plugin(app: FastifyInstance): Promise<void> {
    app.get('/symbols', async (req, reply) => {
      const q = req.query as SymbolsQuery;
      const fresh = q.fresh === '1';
      const { list: live, stale } = await livePerps(deps, fresh);
      const list = live.filter(hasReadableBook);

      // Venue counts come from the whole tradable list so ?q= etc. don't skew multiOnly.
      const venuesByBase = new Map<string, Set<string>>();
      for (const s of list) {
        const set = venuesByBase.get(s.base) ?? new Set<string>();
        set.add(s.exchange);
        venuesByBase.set(s.base, set);
      }

      let out = list;
      if (q.q) {
        const needle = q.q.toUpperCase();
        out = out.filter((s) => s.base.includes(needle) || s.symbol.includes(needle));
      }
      if (q.base) {
        const base = q.base.toUpperCase();
        out = out.filter((s) => s.base === base);
      }
      if (q.exchange) {
        const exchange = q.exchange.toUpperCase();
        out = out.filter((s) => s.exchange === exchange);
      }
      if (q.multiOnly === '1') {
        out = out.filter((s) => (venuesByBase.get(s.base)?.size ?? 0) >= 2);
      }
      return reply.ok(out, { stale });
    });

    app.get('/symbols/:symbol', async (req, reply) => {
      const symbol = (req.params as { symbol: string }).symbol.toUpperCase();
      const fresh = (req.query as { fresh?: string }).fresh === '1';
      const { list, stale } = await livePerps(deps, fresh);
      const info = list.find((s) => s.symbol === symbol);
      if (!info) throw new CoreError(`${symbol} is not on CrossEx`, 'symbol-invalid');
      const limit = await positionLimitFor(deps, symbol, fresh).catch((err: unknown) => {
        if (err instanceof CoreError && err.category === 'leverage') return null;
        throw err;
      });
      return reply.ok({ ...info, leverageMax: limit?.leverage ?? 0, positionMaxUsd: limit?.maxUsd ?? 0 }, { stale });
    });
  };
}
