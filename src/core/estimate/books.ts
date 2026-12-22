/**
 * Per-venue PUBLIC orderbook fetch + normalization. CrossEx has no market-data
 * endpoints, so pre-trade fill estimation reads each venue's own public book.
 * Everything here degrades to `null` (never throws) — a missing book just moves
 * `estimateFill` down its fallback chain.
 */
import axios from 'axios';
import type { FetchLike } from '../boros/client';
import { parseSymbol } from '../numbers';

export interface NormalizedBook {
  /** [price, baseQty], sorted best-first: bids desc, asks asc. */
  bids: Array<[number, number]>;
  asks: Array<[number, number]>;
  ts: number;
  cut?: { bids: boolean; asks: boolean };
}

type Level = [number, number];

export const TIMEOUT_MS = 2500;

export const NEAR_MID = 0.02;

/** The venue's own instrument id for a CrossEx BASE/QUOTE; null = venue unsupported. */
export function nativeSymbol(exchange: string, base: string, quote: string): string | null {
  switch (exchange.toUpperCase()) {
    // Gate v4 futures only settle in USDT — always BASE_USDT regardless of the target quote.
    case 'GATE':
      return `${base}_USDT`;
    case 'BINANCE':
    case 'BYBIT':
    case 'ASTER':
      return `${base}${quote}`;
    case 'OKX':
      return `${base}-${quote}-SWAP`;
    case 'HYPERLIQUID':
    case 'LIGHTER':
      return base;
    // Kraken linear perps are PF_<BASE>USD regardless of the CrossEx quote label.
    case 'KRAKEN':
      return `PF_${base === 'BTC' ? 'XBT' : base}USD`;
    default:
      return null;
  }
}

/** Coerce raw rows into positive [price, qty] levels, scaling qty by `mult`; bad rows dropped. */
function toLevels(rows: unknown, pick: (row: unknown) => [unknown, unknown] | null, mult: number): Level[] {
  if (!Array.isArray(rows)) return [];
  const out: Level[] = [];
  for (const row of rows) {
    const picked = pick(row);
    if (!picked) continue;
    const price = Number(picked[0]);
    const qty = Number(picked[1]) * mult;
    if (Number.isFinite(price) && price > 0 && Number.isFinite(qty) && qty > 0) out.push([price, qty]);
  }
  return out;
}

/** Sort best-first and reject books with no usable levels on either side. */
function assemble(bids: Level[], asks: Level[]): NormalizedBook | null {
  if (!bids.length && !asks.length) return null;
  return {
    bids: [...bids].sort((a, b) => b[0] - a[0]),
    asks: [...asks].sort((a, b) => a[0] - b[0]),
    ts: Date.now(),
  };
}

const pickTuple = (row: unknown): [unknown, unknown] | null =>
  Array.isArray(row) && row.length >= 2 ? [row[0], row[1]] : null;

/** Gate futures order_book: {bids:[{p,s}],asks:[...]}; s = CONTRACT count, so qty
 * must be scaled by the contract's quanto_multiplier (base per contract). */
export function parseGateBook(json: unknown, multiplier: number): NormalizedBook | null {
  const j = json as { bids?: unknown; asks?: unknown } | null;
  const pick = (row: unknown): [unknown, unknown] | null => {
    const o = row as { p?: unknown; s?: unknown } | null;
    return o && o.p != null && o.s != null ? [o.p, o.s] : null;
  };
  return assemble(toLevels(j?.bids, pick, multiplier), toLevels(j?.asks, pick, multiplier));
}

/** Binance fapi depth: {bids:[["px","qty"]],asks:[...]} — qty already in base. */
export function parseBinanceBook(json: unknown): NormalizedBook | null {
  const j = json as { bids?: unknown; asks?: unknown } | null;
  return assemble(toLevels(j?.bids, pickTuple, 1), toLevels(j?.asks, pickTuple, 1));
}

/** Bybit v5 orderbook: {result:{b:[[px,qty]],a:[...]}} — qty in base. */
export function parseBybitBook(json: unknown): NormalizedBook | null {
  const r = (json as { result?: { a?: unknown; b?: unknown } } | null)?.result;
  return assemble(toLevels(r?.b, pickTuple, 1), toLevels(r?.a, pickTuple, 1));
}

/** OKX books: {data:[{bids:[[px,qty,_,_]],asks:[...]}]}; qty = CONTRACTS, scaled by
 * the instrument's ctVal (base per contract). */
export function parseOkxBook(json: unknown, ctVal: number): NormalizedBook | null {
  const d = (json as { data?: Array<{ bids?: unknown; asks?: unknown }> } | null)?.data?.[0];
  return assemble(toLevels(d?.bids, pickTuple, ctVal), toLevels(d?.asks, pickTuple, ctVal));
}

/** Hyperliquid l2Book: {levels:[[{px,sz,n}],[...]]} — levels[0]=bids, levels[1]=asks, sz in base. */
export function parseHlBook(json: unknown): NormalizedBook | null {
  const levels = (json as { levels?: unknown } | null)?.levels;
  if (!Array.isArray(levels) || levels.length < 2) return null;
  const pick = (row: unknown): [unknown, unknown] | null => {
    const o = row as { px?: unknown; sz?: unknown } | null;
    return o && o.px != null && o.sz != null ? [o.px, o.sz] : null;
  };
  return assemble(toLevels(levels[0], pick, 1), toLevels(levels[1], pick, 1));
}

/** Kraken futures orderbook: {orderBook:{bids:[[px,qty]],asks:[...]}} — qty in base. */
export function parseKrakenBook(json: unknown): NormalizedBook | null {
  const ob = (json as { orderBook?: { bids?: unknown; asks?: unknown } } | null)?.orderBook;
  return assemble(toLevels(ob?.bids, pickTuple, 1), toLevels(ob?.asks, pickTuple, 1));
}

export function parseLighterBook(json: unknown): NormalizedBook | null {
  const j = json as { bids?: unknown; asks?: unknown } | null;
  const pick = (row: unknown): [unknown, unknown] | null => {
    const o = row as { price?: unknown; remaining_base_amount?: unknown } | null;
    return o && o.price != null && o.remaining_base_amount != null ? [o.price, o.remaining_base_amount] : null;
  };
  const merged = (levels: Level[]): Level[] => {
    const byPrice = new Map<number, number>();
    for (const [price, qty] of levels) byPrice.set(price, (byPrice.get(price) ?? 0) + qty);
    return [...byPrice];
  };
  return assemble(merged(toLevels(j?.bids, pick, 1)), merged(toLevels(j?.asks, pick, 1)));
}

export function lighterMarketId(json: unknown, base: string): string | null {
  const books = (json as { order_books?: unknown } | null)?.order_books;
  if (!Array.isArray(books)) return null;
  const row = books.find((b) => {
    const o = b as { symbol?: unknown; market_type?: unknown; status?: unknown };
    return o.symbol === base && o.market_type === 'perp' && o.status === 'active';
  }) as { market_id?: unknown } | undefined;
  return typeof row?.market_id === 'number' ? String(row.market_id) : null;
}

/** Best bid/ask/mid of a normalized book; null unless BOTH sides have a level
 * (a one-sided book has no mid to quote — callers that can work from a single
 * side, like the POC same-side reprice, read the level directly instead). */
export function touchOf(book: NormalizedBook | null): { bestBid: number; bestAsk: number; mid: number } | null {
  const bestBid = book?.bids?.[0]?.[0];
  const bestAsk = book?.asks?.[0]?.[0];
  if (!Number.isFinite(bestBid) || !Number.isFinite(bestAsk)) return null;
  return { bestBid: bestBid as number, bestAsk: bestAsk as number, mid: ((bestBid as number) + (bestAsk as number)) / 2 };
}

export function depthOf(leg: { book: NormalizedBook | null; side: 'BUY' | 'SELL' }): number | null {
  if (!leg.book) return null;
  const levels = leg.side === 'BUY' ? leg.book.asks : leg.book.bids;
  return levels.reduce((total, [, size]) => (size > 0 ? total + size : total), 0);
}

type BookSide = 'bids' | 'asks';

const sideTaken = (side: 'BUY' | 'SELL'): BookSide => (side === 'BUY' ? 'asks' : 'bids');

const distanceOf = (price: number, mid: number): number => Math.abs(price / mid - 1);

export function visibleNearMid(leg: { book: NormalizedBook | null; side: 'BUY' | 'SELL' }): number | null {
  const mid = touchOf(leg.book)?.mid;
  if (!leg.book || !mid) return null;
  return leg.book[sideTaken(leg.side)].reduce((total, [price, size]) => (distanceOf(price, mid) <= NEAR_MID ? total + size : total), 0);
}

export function estimatedNearMid(leg: { book: NormalizedBook | null; side: 'BUY' | 'SELL' }): number | null {
  const visible = visibleNearMid(leg);
  const mid = touchOf(leg.book)?.mid;
  if (visible === null || !leg.book || !mid) return null;
  const side = sideTaken(leg.side);
  const reach = distanceOf(leg.book[side][leg.book[side].length - 1][0], mid);
  return leg.book.cut?.[side] && reach > 0 && reach < NEAR_MID ? visible * (NEAR_MID / reach) : visible;
}

interface BookSource {
  method: 'GET' | 'POST';
  levels?: number;
  wideLevels?: number;
  url: (base: string, quote: string, marketId: string | null, levels: number) => string;
  body?: (base: string, quote: string) => unknown;
  /** sizeMult scales venue sizes to base qty (1 where sizes are already base). */
  parse: (json: unknown, sizeMult: number) => NormalizedBook | null;
  rows?: (json: unknown) => Record<BookSide, number>;
  /** Instrument-metadata lookup yielding sizeMult (contract → base); memoized per symbol. */
  meta?: {
    url: (base: string, quote: string) => string;
    extract: (json: unknown) => number | null;
  };
  market?: {
    url: string;
    extract: (json: unknown, base: string) => string | null;
  };
}

const HL_LEVELS = 20;
const OKX_BOOKS_MAX_LEVELS = 400;

/** Table-driven venue config — the venue set is open-ended; unknown venues just miss here. */
const BOOK_SOURCES: Record<string, BookSource> = {
  GATE: {
    method: 'GET',
    levels: 50,
    url: (base, quote, _marketId, levels) =>
      `https://api.gateio.ws/api/v4/futures/usdt/order_book?contract=${nativeSymbol('GATE', base, quote)}&limit=${levels}`,
    parse: parseGateBook,
    meta: {
      url: (base, quote) => `https://api.gateio.ws/api/v4/futures/usdt/contracts/${nativeSymbol('GATE', base, quote)}`,
      extract: (json) => {
        const m = Number((json as { quanto_multiplier?: string } | null)?.quanto_multiplier);
        return Number.isFinite(m) && m > 0 ? m : null;
      },
    },
  },
  BINANCE: {
    method: 'GET',
    levels: 100,
    wideLevels: 1000,
    url: (base, quote, _marketId, levels) =>
      `https://fapi.binance.com/fapi/v1/depth?symbol=${nativeSymbol('BINANCE', base, quote)}&limit=${levels}`,
    parse: parseBinanceBook,
  },
  // Aster's futures API is a copy of Binance's: same path, same depth shape.
  ASTER: {
    method: 'GET',
    levels: 100,
    wideLevels: 1000,
    url: (base, quote, _marketId, levels) =>
      `https://fapi.asterdex.com/fapi/v1/depth?symbol=${nativeSymbol('ASTER', base, quote)}&limit=${levels}`,
    parse: parseBinanceBook,
  },
  BYBIT: {
    method: 'GET',
    levels: 100,
    wideLevels: 1000,
    url: (base, quote, _marketId, levels) =>
      `https://api.bybit.com/v5/market/orderbook?category=linear&symbol=${nativeSymbol('BYBIT', base, quote)}&limit=${levels}`,
    parse: parseBybitBook,
  },
  OKX: {
    method: 'GET',
    levels: 100,
    wideLevels: 1000,
    url: (base, quote, _marketId, levels) =>
      `https://www.okx.com/api/v5/market/${levels > OKX_BOOKS_MAX_LEVELS ? 'books-full' : 'books'}?instId=${nativeSymbol('OKX', base, quote)}&sz=${levels}`,
    parse: parseOkxBook,
    meta: {
      url: (base, quote) =>
        `https://www.okx.com/api/v5/public/instruments?instType=SWAP&instId=${nativeSymbol('OKX', base, quote)}`,
      extract: (json) => {
        const m = Number((json as { data?: Array<{ ctVal?: string }> } | null)?.data?.[0]?.ctVal);
        return Number.isFinite(m) && m > 0 ? m : null;
      },
    },
  },
  HYPERLIQUID: {
    method: 'POST',
    levels: HL_LEVELS,
    url: () => 'https://api.hyperliquid.xyz/info',
    body: (base) => ({ type: 'l2Book', coin: base }),
    parse: parseHlBook,
  },
  KRAKEN: {
    method: 'GET',
    url: (base, quote) => `https://futures.kraken.com/derivatives/api/v3/orderbook?symbol=${nativeSymbol('KRAKEN', base, quote)}`,
    parse: parseKrakenBook,
  },
  LIGHTER: {
    method: 'GET',
    levels: 250,
    url: (_base, _quote, marketId, levels) =>
      `https://mainnet.zklighter.elliot.ai/api/v1/orderBookOrders?market_id=${marketId}&limit=${levels}`,
    parse: parseLighterBook,
    rows: (json) => {
      const j = json as { bids?: unknown[]; asks?: unknown[] } | null;
      return { bids: j?.bids?.length ?? 0, asks: j?.asks?.length ?? 0 };
    },
    market: {
      url: 'https://mainnet.zklighter.elliot.ai/api/v1/orderBooks',
      extract: lighterMarketId,
    },
  },
};

function withCut(book: NormalizedBook | null, levels: number | undefined, rows?: Record<BookSide, number>): NormalizedBook | null {
  if (!book || levels === undefined) return book;
  const cut = { bids: (rows?.bids ?? book.bids.length) >= levels, asks: (rows?.asks ?? book.asks.length) >= levels };
  return cut.bids || cut.asks ? { ...book, cut } : book;
}

export const BOOK_VENUES: ReadonlySet<string> = new Set(Object.keys(BOOK_SOURCES));

/** Contract-size multipliers (gate quanto_multiplier, okx ctVal) — instrument specs
 * are effectively immutable, so a process-lifetime memo avoids a second call per fetch. */
const sizeMultCache = new Map<string, number>();
const marketIdCache = new Map<string, string>();

export const HL_INFO_URL = 'https://api.hyperliquid.xyz/info';
const HL_COARSE_SIG_FIGS = [4, 3];
const GATE_DEPTH_LEVELS = 300;
const GATE_COARSE_TICKS = 10;
const BUCKET_EPSILON = 1e-6;

export const sigFigsWidth =
  (sigFigs: number) =>
  (price: number): number =>
    10 ** (Math.floor(Math.log10(price)) - sigFigs + 1);

function beyondSide(fine: Level[], coarse: Level[], width: (price: number) => number, side: 'bid' | 'ask'): Level[] {
  const last = fine.at(-1)?.[0];
  if (last === undefined) return fine;
  const extra = coarse.flatMap(([price, qty]): Level[] => {
    const step = width(price);
    const edge =
      side === 'ask'
        ? Math.ceil(price / step - BUCKET_EPSILON) * step
        : Math.floor(price / step + BUCKET_EPSILON) * step;
    const clear = side === 'ask' ? edge - step >= last : edge + step <= last;
    return clear && edge > 0 ? [[edge, qty]] : [];
  });
  return [...fine, ...extra];
}

export function deepenBook(
  fine: NormalizedBook,
  coarse: NormalizedBook | null,
  width: (price: number) => number,
): NormalizedBook {
  if (!coarse) return fine;
  return {
    bids: beyondSide(fine.bids, coarse.bids, width, 'bid'),
    asks: beyondSide(fine.asks, coarse.asks, width, 'ask'),
    ts: fine.ts,
    ...(coarse.cut ? { cut: coarse.cut } : {}),
  };
}

const orNull = <T>(read: Promise<T>): Promise<T | null> => read.catch(() => null);

const gateContracts = new Map<string, { multiplier: number; tick: number }>();

async function gateContract(contract: string): Promise<{ multiplier: number; tick: number } | null> {
  const cached = gateContracts.get(contract);
  if (cached) return cached;
  const { data } = await axios.get(`https://api.gateio.ws/api/v4/futures/usdt/contracts/${contract}`, {
    timeout: TIMEOUT_MS,
  });
  const spec = data as { quanto_multiplier?: string; order_price_round?: string } | null;
  const multiplier = Number(spec?.quanto_multiplier);
  const tick = Number(spec?.order_price_round);
  if (!(Number.isFinite(multiplier) && multiplier > 0 && Number.isFinite(tick) && tick > 0)) return null;
  const found = { multiplier, tick };
  gateContracts.set(contract, found);
  return found;
}

async function deepHlBook(base: string): Promise<NormalizedBook | null> {
  const read = (sigFigs?: number): Promise<NormalizedBook | null> =>
    orNull(
      axios
        .post(HL_INFO_URL, { type: 'l2Book', coin: base, ...(sigFigs ? { nSigFigs: sigFigs } : {}) }, { timeout: TIMEOUT_MS })
        .then(({ data }) => withCut(parseHlBook(data), HL_LEVELS)),
    );
  const [fine, ...coarse] = await Promise.all([read(), ...HL_COARSE_SIG_FIGS.map((sigFigs) => read(sigFigs))]);
  if (!fine) return null;
  return coarse.reduce<NormalizedBook>(
    (book, next, index) => deepenBook(book, next, sigFigsWidth(HL_COARSE_SIG_FIGS[index])),
    fine,
  );
}

async function deepGateBook(base: string, quote: string): Promise<NormalizedBook | null> {
  const contract = nativeSymbol('GATE', base, quote);
  const spec = contract ? await gateContract(contract) : null;
  if (!contract || !spec) return null;
  const url = `https://api.gateio.ws/api/v4/futures/usdt/order_book?contract=${contract}&limit=${GATE_DEPTH_LEVELS}`;
  const interval = Number((spec.tick * GATE_COARSE_TICKS).toPrecision(12));
  const read = (address: string): Promise<NormalizedBook | null> =>
    orNull(axios.get(address, { timeout: TIMEOUT_MS }).then(({ data }) => withCut(parseGateBook(data, spec.multiplier), GATE_DEPTH_LEVELS)));
  const [fine, coarse] = await Promise.all([read(url), read(`${url}&interval=${interval}`)]);
  return fine && deepenBook(fine, coarse, () => interval);
}

export async function fetchDeepBook(exchange: string, base: string, quote: string): Promise<NormalizedBook | null> {
  try {
    switch (exchange.toUpperCase()) {
      case 'HYPERLIQUID':
        return await deepHlBook(base);
      case 'GATE':
        return await deepGateBook(base, quote);
      default:
        return await fetchVenueBook(exchange, base, quote);
    }
  } catch {
    return null;
  }
}

export async function fetchWideBook(exchange: string, base: string, quote: string): Promise<NormalizedBook | null> {
  const levels = BOOK_SOURCES[exchange.toUpperCase()]?.wideLevels;
  return levels ? fetchVenueBook(exchange, base, quote, levels) : null;
}

/**
 * Fetch + normalize a venue's public book. Unknown venue (e.g. DERIBIT), HTTP error,
 * missing instrument, or an unparseable/empty book all return null — NEVER throws.
 */
export async function fetchVenueBook(
  exchange: string,
  base: string,
  quote: string,
  asked?: number,
): Promise<NormalizedBook | null> {
  const src = BOOK_SOURCES[exchange.toUpperCase()];
  if (!src) return null;
  const levels = asked ?? src.levels;
  const startedAt = Date.now();
  try {
    let sizeMult = 1;
    if (src.meta) {
      const key = `${exchange.toUpperCase()}:${nativeSymbol(exchange, base, quote)}`;
      const cached = sizeMultCache.get(key);
      if (cached != null) {
        sizeMult = cached;
      } else {
        const { data } = await axios.get(src.meta.url(base, quote), { timeout: TIMEOUT_MS });
        const m = src.meta.extract(data);
        // Without the multiplier the sizes would be off by orders of magnitude — bail.
        if (m == null) return null;
        sizeMultCache.set(key, m);
        sizeMult = m;
      }
    }
    let marketId: string | null = null;
    if (src.market) {
      const key = `${exchange.toUpperCase()}:${base}`;
      marketId = marketIdCache.get(key) ?? null;
      if (marketId === null) {
        const { data } = await axios.get(src.market.url, { timeout: TIMEOUT_MS });
        marketId = src.market.extract(data, base);
        if (marketId === null) return null;
        marketIdCache.set(key, marketId);
      }
    }
    const url = src.url(base, quote, marketId, levels ?? 0);
    const { data } =
      src.method === 'POST'
        ? await axios.post(url, src.body?.(base, quote), { timeout: TIMEOUT_MS })
        : await axios.get(url, { timeout: TIMEOUT_MS });
    const book = withCut(src.parse(data, sizeMult), levels, src.rows?.(data));
    if (!book) console.warn(`[books] ${exchange.toUpperCase()} ${base}/${quote} book came back empty or unreadable`);
    return book;
  } catch (err) {
    const e = err as { code?: string; response?: { status?: number }; message?: string };
    console.warn(
      `[books] ${exchange.toUpperCase()} ${base}/${quote} book read failed after ${Date.now() - startedAt} ms: ` +
        `${e.response?.status ?? e.code ?? ''} ${e.message ?? String(err)}`,
    );
    return null;
  }
}

export const symbolBook = (symbol: string): Promise<NormalizedBook | null> => {
  const { exchange, base, quote } = parseSymbol(symbol);
  return fetchVenueBook(exchange, base, quote);
};

/** Bybit's last settled funding rate, a year, longs-pay sign. Read from Bybit
 * because Boros lists only spreads for some of its coins. */
export async function fetchBybitLastFunding(fetchImpl: FetchLike, base: string, quote: string): Promise<number | null> {
  const resp = await fetchImpl(`https://api.bybit.com/v5/market/funding/history?category=linear&symbol=${nativeSymbol('BYBIT', base, quote)}&limit=2`, {
    signal: AbortSignal.timeout(2_000),
  });
  const [last, before] = ((await resp.json()) as { result?: { list?: Array<{ fundingRate: string; fundingRateTimestamp: string }> } } | null)?.result?.list ?? [];
  if (!last || !before) return null;
  const perYear = (Number(last.fundingRate) * 365 * 86_400_000) / (Number(last.fundingRateTimestamp) - Number(before.fundingRateTimestamp));
  return Number.isFinite(perYear) ? perYear : null;
}
