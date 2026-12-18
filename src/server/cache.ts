/**
 * In-memory TTL cache for Gate reads. Coalesces concurrent callers onto one
 * inflight fetch, and on a 429 enters a short PER-KEY cooldown during which cached
 * values (even expired) are served as `stale` instead of hammering the API again.
 * Uses Date.now() directly so tests can drive it with fake time.
 */
import { classifyGateError } from '../core/errors';

interface Entry {
  value?: unknown;
  /** Only meaningful once a fetch has succeeded (`has` true). */
  expiresAt: number;
  readAt: number;
  has: boolean;
  /** Per-key rate-limit cooldown — a 429 on one key must not stall unrelated keys. */
  cooldownUntil: number;
  inflight?: Promise<{ value: unknown; readAt: number }>;
  /** Bumped per fetch start; a fetch only writes back if it is still the
   * latest, so a slow stale fetch cannot overwrite a fresher value. */
  gen?: number;
}

const COOLDOWN_MS = 2000;
const MAX_ENTRIES = 500;

/** Cache TTLs per data class — the single source of truth for how long each Gate
 * read is reused. Live account state is short; static rule/fee data is long. */
export const TTL = {
  /** Account, positions, open orders — fast-moving live state. */
  live: 2_000,
  /** Recent trades. */
  trades: 5_000,
  /** History-orders page used only to label trades. */
  historyOrders: 30_000,
  /** Boros backend reads (markets, collaterals, txn history) — settlement
   * cadence is hourly at the fastest; 30s keeps the card feeling live. */
  boros: 30_000,
  /** Fills of Boros markets the account no longer holds — they take no new
   * fills, so there is nothing to refresh every 30s. */
  borosHistory: 600_000,
  borosBook: 90_000,
  borosBookTrade: 3_000,
  /** The markets list AS A QUOTE READS IT. Every rate bound and "Est."
   * slippage is measured from the market's mid, which rides on this list —
   * at 30s it was up to ten times older than the 3s book walked beside it,
   * and the execute (always a fresh read) could price a different bound
   * than the one shown. */
  borosQuote: 5_000,
  /** Public venue-book touch for the re-peg UI — price display, not a feed. */
  book: 2_000,
  /** How fast a coin's price moves: one-minute prices, so nothing new sooner. */
  priceSpeed: 60_000,
  /** Fee rates, symbol rules, risk limits — effectively static. */
  static: 600_000,
  /** Executed fills, read to split a shared venue leg between strategies. A
   * past fill never changes and a new one only matters once its position
   * shows up, so re-paginating this on the 30s strategy poll is pure waste —
   * at 10 pages a tick it is also the fastest way into a 429 cooldown. */
  fills: 300_000,
  /** GitHub version.json update check — hours, not minutes: releases are
   * hand-bumped and rare, and a FAILED plain fetch is cached as null for the
   * same window (one quiet retry per window, silent by design). A press of
   * Check for updates stores only a good answer. */
  version: 21_600_000,
  /** Short-link creation for the share modal. The backend is idempotent per
   * payload (content-addressed), so reopening the modal within the window
   * reuses the code without another round-trip. */
  shareLink: 300_000,
} as const;

export class TtlCache {
  private entries = new Map<string, Entry>();

  async get<T>(
    key: string,
    ttlMs: number,
    fetch: () => Promise<T>,
    opts?: { fresh?: boolean },
  ): Promise<{ value: T; stale: boolean; readAt: number }> {
    const now = Date.now();
    let entry = this.entries.get(key);

    if (entry?.has && !opts?.fresh && now < entry.expiresAt) {
      this.touch(key, entry);
      return { value: entry.value as T, stale: false, readAt: entry.readAt };
    }
    // Rate-limit cooldown (per key): serve whatever we have rather than refetch.
    // A `fresh` request bypasses this and attempts a live read anyway.
    if (entry?.has && !opts?.fresh && now < entry.cooldownUntil) {
      return { value: entry.value as T, stale: true, readAt: entry.readAt };
    }
    if (entry?.inflight && !opts?.fresh) {
      try {
        const read = await entry.inflight;
        return { value: read.value as T, stale: false, readAt: read.readAt };
      } catch (err) {
        if (entry.has && classifyGateError(err).category === 'rate-limited') {
          return { value: entry.value as T, stale: true, readAt: entry.readAt };
        }
        throw err;
      }
    }

    if (!entry) {
      entry = { expiresAt: 0, readAt: 0, has: false, cooldownUntil: 0 };
      this.entries.set(key, entry);
    }
    const inflight = fetch().then((value) => ({ value: value as unknown, readAt: Date.now() }));
    entry.inflight = inflight;
    const gen = (entry.gen = (entry.gen ?? 0) + 1);
    try {
      const read = await inflight;
      const value = read.value as T;
      // Superseded by a fresher fetch (a `fresh` read started after this one):
      // serve this caller its own answer, but leave the cache to the newer one.
      if (entry.gen !== gen) return { value, stale: false, readAt: read.readAt };
      entry.value = value;
      entry.has = true;
      entry.readAt = read.readAt;
      entry.expiresAt = read.readAt + ttlMs;
      if (this.entries.get(key) === entry) {
        this.touch(key, entry);
        this.evictIfNeeded();
      }
      return { value, stale: false, readAt: read.readAt };
    } catch (err) {
      if (classifyGateError(err).category === 'rate-limited') {
        entry.cooldownUntil = Date.now() + COOLDOWN_MS;
        if (!opts?.fresh && entry.has) return { value: entry.value as T, stale: true, readAt: entry.readAt };
      }
      throw err;
    } finally {
      if (entry.inflight === inflight) entry.inflight = undefined;
    }
  }

  /** The last value stored for `key`, expired or not, without fetching. */
  peek<T>(key: string): T | undefined {
    const entry = this.entries.get(key);
    return entry?.has ? (entry.value as T) : undefined;
  }

  /** Invalidate every key starting with `prefix` (e.g. after a cancel/leverage write). */
  bust(prefix: string): void {
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }

  /** Invalidate every key `match` accepts. */
  bustWhere(match: (key: string) => boolean): void {
    for (const key of [...this.entries.keys()]) {
      if (match(key)) this.entries.delete(key);
    }
  }

  /** Move a key to the most-recently-used end (Map preserves insertion order). */
  private touch(key: string, entry: Entry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  /** Bound memory: drop the oldest entries with no inflight fetch once over the cap. */
  private evictIfNeeded(): void {
    if (this.entries.size <= MAX_ENTRIES) return;
    for (const [key, e] of this.entries) {
      if (this.entries.size <= MAX_ENTRIES) break;
      if (!e.inflight) this.entries.delete(key);
    }
  }
}
