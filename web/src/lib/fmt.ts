/** Number/format helpers. `num`, `sig`, `parseSymbol` are FAITHFUL PORTS of
 * src/core/numbers.ts (and `direction` of src/core/orders.ts) — keep behavior
 * identical; the fmt tests pin them to the core test expectations. */

import { dateLocale, t } from '../i18n';

/** Format a number to a fixed number of decimals with thousands separators. */
export function num(value: number | string, dp = 2): string {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return String(value);
  return n.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
}

/** Compact significant-figure formatting for prices/quantities of any scale. */
export function sig(value: number | string, maxDp = 8): string {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return String(value);
  if (n === 0) return '0';
  const abs = Math.abs(n);
  const dp = abs >= 1000 ? 2 : abs >= 1 ? 4 : maxDp;
  return n.toFixed(dp).replace(/\.?0+$/, '');
}

/**
 * `sig` with thousands separators — for TABLE columns showing account-scale
 * magnitudes (balances, quantities, realized PnL), where an ungrouped
 * "1019333.92" is unreadable at a glance.
 *
 * Kept separate from `sig` rather than folded into it: `sig` also formats
 * prices, tick-scale sizes and values that get echoed back into forms, and
 * grouping separators there would be noise at best and unparseable at worst.
 */
export function sigGrouped(value: number | string, maxDp = 8): string {
  const out = sig(value, maxDp);
  const n = Number(out);
  if (!Number.isFinite(n)) return out;
  const [whole, frac] = out.split('.');
  const grouped = Number(whole).toLocaleString('en-US', { maximumFractionDigits: 0 });
  return frac === undefined ? grouped : `${grouped}.${frac}`;
}

export function qtyGrouped(value: number | string, maxDp = 8): string {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return String(value);
  const abs = Number(Math.abs(n).toPrecision(12));
  const dp = abs >= 1000 ? 3 : abs >= 1 ? 4 : maxDp;
  const plain = String(abs);
  const [whole = '0', frac = ''] = (/e/i.test(plain) ? abs.toFixed(20) : plain).split('.');
  const kept = frac.slice(0, dp).replace(/0+$/, '');
  const body = groupedExact(kept ? `${whole}.${kept}` : whole);
  return n < 0 && /[1-9]/.test(body) ? `-${body}` : body;
}

export function groupedExact(text: string): string {
  const m = /^(-?)(\d+)(\.\d+)?$/.exec(text);
  if (!m) return text;
  return `${m[1]}${m[2].replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${m[3] ?? ''}`;
}

export function padTwo(text: string): string {
  const [whole = '', frac = ''] = text.split('.');
  return frac.length >= 2 ? text : `${whole}.${frac.padEnd(2, '0')}`;
}

export const FIELD_SIG_FIGS = 8;

export function fieldValue(value: number, sigFigs: number = FIELD_SIG_FIGS): string {
  if (!Number.isFinite(value)) return '';
  return String(Number(value.toPrecision(sigFigs)));
}

/** Parse `{EXCHANGE}_{BUSINESS}_{BASE}_{QUOTE}` into parts. */
export function parseSymbol(symbol: string): {
  exchange: string;
  business: string;
  base: string;
  quote: string;
  pair: string; // BASE_QUOTE
} {
  const parts = symbol.split('_');
  const exchange = parts[0] ?? '';
  const business = parts[1] ?? '';
  const quote = parts[parts.length - 1] ?? '';
  const base = parts.slice(2, -1).join('_');
  return { exchange, business, base, quote, pair: `${base}_${quote}` };
}

/** Venue key → display casing: "GATE" → "Gate", "HYPERLIQUID" → "Hyperliquid";
 * short keys (≤3 chars, e.g. "OKX") stay upper-case. */
export function prettyVenue(v: string): string {
  return v.length <= 3 ? v : v.charAt(0).toUpperCase() + v.slice(1).toLowerCase();
}

export function orderTypeLabel(type: string, tif: string): string {
  const kind = type.toUpperCase();
  const force = tif.toUpperCase();
  if (force === 'POC') return t('opportunities.orders.postOnly');
  if (kind === 'MARKET') return t('opportunities.trades.typeMarket');
  const base = kind === 'LIMIT' ? t('opportunities.trades.typeLimit') : kind || '—';
  return force ? `${base} ${force}` : base;
}

export const WALLET_SHORT: Readonly<Record<string, string>> = {
  'USDT/CROSSEX': 'CrossEx',
  'USDC/HYPERLIQUID': 'Hyperliquid',
  'USDC/LIGHTER': 'Lighter',
  'USDC/GATE': 'Gate',
};

// ---------------------------------------------------------------------------
// Web-only additions
// ---------------------------------------------------------------------------

/**
 * "$1,234.50" (negative → "-$1,234.50").
 *
 * ⚠ `dp` is a MAXIMUM-magnitude preference, not a promise to round a real
 * balance away. Callers pass `dp = 0` to keep wide columns tidy, which is right
 * for $1,234 and wrong for $0.07 — that rendered as "$0", a number the user
 * holds printed as nothing. So a value that would round to zero at the
 * requested precision falls back to 2dp and shows its cents. Only an exact 0
 * prints as "$0".
 */
export function fmtUsd(value: number | string, dp = 2): string {
  const n = typeof value === 'number' ? value : Number(value);
  // A dash, not "NaN"/"Infinity": these are dollar figures on a trading
  // screen, and a feed hiccup must read as "unknown", never as a number.
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  const effectiveDp = dp < 2 && abs > 0 && abs < 0.5 * 10 ** -dp ? 2 : dp;
  const body = num(abs, effectiveDp);
  // No "-$0.00": a value that rounds away at the shown precision has no sign
  // worth printing (and −0 itself must match +0).
  const isZero = /^0(\.0+)?$/.test(body);
  return `${n < 0 && !isZero ? '-' : ''}$${body}`;
}

export function fmtPrice(value: number): string {
  if (!Number.isFinite(value) || value === 0 || Math.abs(value) >= 1) return fmtUsd(value);
  return `$${padTwo(sigGrouped(Number(value.toPrecision(4))))}`;
}

/** Compact notionals ("$2.58M") so tight numeric columns never clip. */
export function fmtUsdCompact(n: number): string {
  if (!Number.isFinite(n)) return '—';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (abs >= 1e6 || +(abs / 1e3).toFixed(1) >= 1000) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e4) return `${sign}$${(abs / 1e3).toFixed(1)}k`;
  return fmtUsd(n, 0);
}

/** Headline notionals ("$10k", "$14.7k", "$1.5M") — drops the trailing ".0". */
export function fmtNotionalShort(n: number): string {
  if (!Number.isFinite(n)) return '—';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  const k = +(abs / 1e3).toFixed(abs >= 1e5 ? 0 : 1);
  if (abs >= 1e6 || k >= 1000) return `${sign}$${+(abs / 1e6).toFixed(abs >= 1e7 ? 0 : 1)}M`;
  if (abs >= 1e3) return `${sign}$${k}k`;
  return fmtUsd(n, 0);
}

/** Token quantities for notional brackets: "2.63 ETH", "142.7 ETH",
 * "1.2k HYPE", "1.5M HYPE". Compact ≥1k (fmtNotionalShort's tiers), 2 dp
 * for 1–100, 1 dp for 100–1000, 3 sig figs below 1; trailing zeros dropped.
 * Rounding that carries INTO the next tier promotes with it (999.96 → "1k",
 * never a separator-less "1000"); dust under a millionth reads "<0.000001"
 * rather than leaking exponential notation. */
export function fmtTokenQty(amount: number, symbol: string): string {
  return Number.isFinite(amount) ? `${fmtTokenAmount(amount)} ${symbol}` : '—';
}

/** `fmtTokenQty` without the symbol, for text that names the coin once. */
export function fmtTokenAmount(amount: number): string {
  if (!Number.isFinite(amount)) return '—';
  const sign = amount < 0 ? '-' : '';
  const abs = Math.abs(amount);
  if (abs > 0 && abs < 1e-6) return `${sign}<0.000001`;
  const tier = (v: number): string => {
    if (v >= 1e6) return `${+(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M`;
    if (v >= 1e3) {
      const k = +(v / 1e3).toFixed(v >= 1e5 ? 0 : 1);
      return k >= 1e3 ? tier(k * 1e3) : `${k}k`;
    }
    if (v >= 100) {
      const r = +v.toFixed(1);
      return r >= 1e3 ? tier(r) : `${r}`;
    }
    if (v >= 1) {
      const r = +v.toFixed(2);
      return r >= 100 ? tier(r) : `${r}`;
    }
    const r = +v.toPrecision(3);
    return r >= 1 ? tier(r) : `${r}`;
  };
  return `${sign}${tier(abs)}`;
}

/** `fmtTokenAmount` for a size the trader sets against another size: where
 * the k and M tiers would round ("1.9k of 1.9k ETH" hides 98 ETH), the digits. */
export function fmtTokenSize(amount: number): string {
  const short = fmtTokenAmount(amount);
  return /[kM]$/.test(short) ? qtyGrouped(amount) : short;
}

/** Ratio → percent: fmtPct(0.1234) → "12.34%". */
export function fmtPct(ratio: number | string, dp = 2): string {
  const n = typeof ratio === 'number' ? ratio : Number(ratio);
  if (!Number.isFinite(n)) return '—';
  return `${num(n * 100, dp)}%`;
}

export function fmtPctTrim(ratio: number | string, maxDp = 2): string {
  const n = typeof ratio === 'number' ? ratio : Number(ratio);
  if (!Number.isFinite(n)) return '—';
  const text = n.toLocaleString('en-US', { style: 'percent', minimumFractionDigits: 0, maximumFractionDigits: maxDp });
  if (/[1-9]/.test(text)) return text;
  return n === 0 ? '0%' : `${n < 0 ? '>-' : '<'}${(10 ** -maxDp).toFixed(maxDp)}%`;
}

/** Fee fraction → basis points: bps(0.0002) → "2.0 bps". */
export function bps(rate: number | string): string {
  const n = typeof rate === 'number' ? rate : Number(rate);
  if (!Number.isFinite(n)) return '—';
  return `${(n * 10000).toFixed(1)} bps`;
}

/** Ratio → numeric basis points: bpsOf(0.0002) → 2 (caller formats). */
export function bpsOf(ratio: number): number {
  return ratio * 10_000;
}

/** Fee fraction → percent with fee precision: feePct(0.0002) → "0.0200%". */
export function feePct(rate: number | string): string {
  const n = typeof rate === 'number' ? rate : Number(rate);
  if (!Number.isFinite(n)) return '—';
  return `${(n * 100).toFixed(4)}%`;
}

/** Signed color class for PnL-like values. */
export function signedClass(value: number | string): string {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n === 0) return 'text-ink-300';
  return n > 0 ? 'text-emerald-400' : 'text-rose-400';
}

/** Defensive epoch parser: createTime may be seconds OR milliseconds
 * (value < 1e12 ⇒ seconds). */
export function toDate(epoch: number | string | undefined | null): Date | null {
  const n = Number(epoch ?? NaN);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n < 1e12 ? n * 1000 : n);
}

/** Compact age: "3s", "4m 12s", "2h 5m", "3d". */
export function fmtAge(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  const { value, unit, rest } = ageBucket(ms);
  return t(`app.age.${unit}`, { n: value, rest });
}

function ageBucket(ms: number): { value: number; unit: 's' | 'm' | 'h' | 'd'; rest: number } {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (s < 60) return { value: s, unit: 's', rest: 0 };
  if (m < 60) return { value: m, unit: 'm', rest: s % 60 };
  if (h < 24) return { value: h, unit: 'h', rest: m % 60 };
  return { value: Math.floor(h / 24), unit: 'd', rest: 0 };
}

type SpanKey = 'seconds' | 'minutes' | 'hours' | 'hoursMinutes';

function spanOf(seconds: number, say: (key: SpanKey, values: Record<string, number>) => string): string {
  if (seconds < 60) return say('seconds', { n: Math.round(seconds) });
  if (seconds < 600) return say('minutes', { n: Math.round(seconds / 30) / 2 });
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return say('minutes', { n: minutes });
  const rest = minutes % 60;
  return rest === 0 ? say('hours', { n: minutes / 60 }) : say('hoursMinutes', { h: Math.floor(minutes / 60), m: rest });
}

export const fmtAbout = (seconds: number): string => spanOf(seconds, (key, values) => t(`app.about.${key}`, values));

export const fmtApprox = (seconds: number): string => spanOf(seconds, (key, values) => t(`app.approx.${key}`, values));

/** Unix seconds → UTC "YYYY-MM-DD" (maturities are quoted in UTC). */
export function fmtDateUtc(unixSec: number): string {
  return unixSec > 0 ? new Date(unixSec * 1000).toISOString().slice(0, 10) : '—';
}

/** Unix seconds → local "YYYY-MM-DD" (the clock-basis / maturity date form). */
export function fmtDateLocal(unixSec: number | null | undefined): string {
  if (unixSec === null || unixSec === undefined || !Number.isFinite(unixSec) || unixSec <= 0)
    return '—';
  const d = new Date(unixSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function parseDateLocal(value: string): number {
  return Math.floor(new Date(`${value}T00:00`).getTime() / 1000);
}

export function fmtDateShort(
  unixSec: number,
  options: { year?: 'numeric'; timeZone?: 'UTC' } = {},
): string {
  return new Date(unixSec * 1000).toLocaleDateString(dateLocale(), {
    day: 'numeric',
    month: 'short',
    year: options.year,
    timeZone: options.timeZone,
  });
}

/** "HH:MM:SS" today, "MM-DD HH:MM:SS" otherwise. */
export function fmtTime(d: Date | null): string {
  if (!d) return '—';
  const pad = (n: number) => String(n).padStart(2, '0');
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  return sameDay ? hms : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms}`;
}

export function fmtClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const SYNC_AGE_KEY = {
  s: 'app.syncAge.s',
  m: 'app.syncAge.m',
  h: 'app.syncAge.h',
  d: 'app.syncAge.d',
} as const;

export function fmtSyncAge(ms: number): string {
  const { value, unit } = ageBucket(ms);
  return t(SYNC_AGE_KEY[unit], { n: value });
}
