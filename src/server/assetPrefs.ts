import * as fs from 'node:fs';
import * as path from 'node:path';
import { CoreError } from '../core/errors';
import { writeOwnerOnlyJson } from './secretFile';

export interface HedgeMark {
  qty: number;
  at?: number;
}

export type ExclusionEntry = number | HedgeMark | 'all';

export interface AssetPrefs {
  sinceByAsset: Record<string, number>;
  exclusions: Record<string, ExclusionEntry>;
  legSince: Record<string, number>;
}

const SECTIONS = ['sinceByAsset', 'exclusions', 'legSince'] as const;

type Section = (typeof SECTIONS)[number];

type StoredBook = AssetPrefs & { restored?: Partial<Record<Section, string[]>>; hedgeDeals?: string[] };

const PERP_PREFIX = 'perp:';

const perpMarkKey = (symbol: string): string => `${PERP_PREFIX}${symbol}`;

const touches = new Map<string, number>();

type AllBooks = Record<string, StoredBook>;

export const BOOK_KEY_PATTERN = /^(0x[0-9a-f]{40}|none)\|.{1,40}$/;

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const emptyPrefs = (): AssetPrefs => ({ sinceByAsset: {}, exclusions: {}, legSince: {} });

function cleanSince(q: unknown): number | null {
  const n = Number(q);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function cleanLegSince(key: string, q: unknown): number | null {
  const n = Number(q);
  return key.startsWith('boros:') && Number.isFinite(n) && n > 0 ? n : null;
}

const isQty = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

function cleanMark(q: unknown): HedgeMark | null {
  if (!isObject(q) || !isQty(q.qty)) return null;
  return typeof q.at === 'number' && Number.isFinite(q.at) ? { qty: q.qty, at: q.at } : { qty: q.qty };
}

function cleanExclusion(key: string, q: unknown): ExclusionEntry | null {
  if (key.startsWith(PERP_PREFIX)) return cleanMark(q);
  if (!key.startsWith('boros:')) return null;
  if (q === 'all') return 'all';
  if (isObject(q)) return cleanMark(q);
  return isQty(q) ? q : null;
}

const markOf = (entry: ExclusionEntry | undefined): HedgeMark | null => (isObject(entry) ? (entry as HedgeMark) : null);

function cleanEntry(section: Section, key: string, q: unknown): [string, unknown] | null {
  if (section === 'sinceByAsset') {
    const n = cleanSince(q);
    return n === null ? null : [key.toUpperCase(), n];
  }
  const cleaned = section === 'exclusions' ? cleanExclusion(key, q) : cleanLegSince(key, q);
  return cleaned === null ? null : [key, cleaned];
}

function validatePrefs(raw: unknown): AssetPrefs {
  const out = emptyPrefs();
  if (!isObject(raw)) return out;
  for (const section of SECTIONS) {
    const body = raw[section];
    if (!isObject(body)) continue;
    for (const [key, q] of Object.entries(body)) {
      const entry = cleanEntry(section, key, q);
      if (entry) (out[section] as Record<string, unknown>)[entry[0]] = entry[1];
    }
  }
  return out;
}

function validateRestored(raw: unknown): StoredBook['restored'] {
  if (!isObject(raw) || !isObject(raw.restored)) return undefined;
  const out: StoredBook['restored'] = {};
  for (const section of SECTIONS) {
    const keys = raw.restored[section];
    if (Array.isArray(keys)) out[section] = keys.filter((k): k is string => typeof k === 'string');
  }
  return out;
}

function validateHedgeDeals(raw: unknown): string[] | undefined {
  if (!isObject(raw) || !Array.isArray(raw.hedgeDeals)) return undefined;
  return raw.hedgeDeals.filter((id): id is string => typeof id === 'string');
}

const publicPrefs = ({ sinceByAsset, exclusions, legSince }: StoredBook): AssetPrefs => ({
  sinceByAsset,
  exclusions,
  legSince,
});

/** The Positions page keys exclusions by wallet and the masked Gate key. */
export function bookKeyOf(wallet: string): string {
  const key = process.env.GATE_API_KEY;
  const masked = key ? `${key.slice(0, 4)}…${key.slice(-4)}` : 'none';
  return `${wallet}|${masked}`.toLowerCase();
}

export class AssetPrefsFile {
  private readonly file: string;
  private readonly marker: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'asset-prefs.json');
    this.marker = `${this.file}.unreadable`;
  }

  get wasUnreadable(): boolean {
    return fs.existsSync(this.marker) || (!fs.existsSync(this.file) && fs.existsSync(`${this.file}.bad`));
  }

  private keepBadCopy(): void {
    let target = `${this.file}.bad`;
    for (let n = 1; fs.existsSync(target); n++) target = `${this.file}.bad.${n}`;
    fs.renameSync(this.file, target);
    fs.writeFileSync(this.marker, '');
  }

  private readBooks(): AllBooks | null {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!isObject(parsed)) {
      this.keepBadCopy();
      return null;
    }
    const books: AllBooks = {};
    for (const [book, prefs] of Object.entries(parsed)) {
      books[book] = { ...validatePrefs(prefs), restored: validateRestored(prefs), hedgeDeals: validateHedgeDeals(prefs) };
    }
    return books;
  }

  private readAll(): AllBooks {
    return this.readBooks() ?? {};
  }

  private save(books: AllBooks): void {
    writeOwnerOnlyJson(this.file, books);
  }

  touch(symbols: readonly string[]): void {
    for (const symbol of symbols) touches.set(`${this.file}|${symbol}`, Date.now());
  }

  touchedAt(symbol: string): number {
    return touches.get(`${this.file}|${symbol}`) ?? 0;
  }

  marks(book: string): Map<string, HedgeMark> {
    const out = new Map<string, HedgeMark>();
    for (const [key, entry] of Object.entries(this.get(book).exclusions)) {
      const mark = markOf(entry);
      if (key.startsWith(PERP_PREFIX) && mark) out.set(key.slice(PERP_PREFIX.length), mark);
    }
    return out;
  }

  settledHedgeDeals(): Set<string> | null {
    const books = this.readBooks();
    return books && new Set(Object.values(books).flatMap((book) => book.hedgeDeals ?? []));
  }

  recordHedgeDeals(book: string, dealIds: string[]): void {
    const books = this.readAll();
    if (dealIds.length > 0) {
      const prefs: StoredBook = books[book] ?? emptyPrefs();
      prefs.hedgeDeals = [...(prefs.hedgeDeals ?? []), ...dealIds];
      books[book] = prefs;
    }
    this.save(books);
  }

  updateMark(book: string, symbol: string, next: (prev: HedgeMark | null) => HedgeMark | null): void {
    this.writeMark(book, symbol, next, []);
  }

  settleHedgeDeal(book: string, dealId: string, symbol: string, next: (prev: HedgeMark | null) => HedgeMark | null): void {
    this.writeMark(book, symbol, next, [dealId]);
  }

  private writeMark(book: string, symbol: string, next: (prev: HedgeMark | null) => HedgeMark | null, dealIds: string[]): void {
    const books = this.readAll();
    const prefs: StoredBook = books[book] ?? emptyPrefs();
    const key = perpMarkKey(symbol);
    const mark = next(markOf(prefs.exclusions[key]));
    if (mark) prefs.exclusions[key] = mark;
    else delete prefs.exclusions[key];
    if (dealIds.length > 0) prefs.hedgeDeals = [...(prefs.hedgeDeals ?? []), ...dealIds];
    books[book] = prefs;
    this.save(books);
    this.touch([symbol]);
  }

  get(book: string): AssetPrefs {
    return publicPrefs(this.readAll()[book] ?? emptyPrefs());
  }

  patch(book: string, body: unknown): AssetPrefs {
    if (!isObject(body)) throw new CoreError('body must be an object');
    for (const section of SECTIONS) {
      if (body[section] !== undefined && !isObject(body[section])) {
        throw new CoreError(`${section} must be an object`);
      }
    }
    const books = this.readAll();
    const prefs: StoredBook = books[book] ?? emptyPrefs();
    for (const section of SECTIONS) {
      const changes = body[section];
      if (!isObject(changes)) continue;
      const target = prefs[section] as Record<string, unknown>;
      const restored = new Set(prefs.restored?.[section]);
      for (const [key, q] of Object.entries(changes)) {
        if (q === null) {
          const name = section === 'sinceByAsset' ? key.toUpperCase() : key;
          delete target[name];
          restored.add(name);
          continue;
        }
        const entry = cleanEntry(section, key, q);
        if (!entry) continue;
        target[entry[0]] = entry[1];
        restored.delete(entry[0]);
      }
      prefs.restored = { ...prefs.restored, [section]: [...restored] };
    }
    books[book] = prefs;
    this.save(books);
    if (isObject(body.exclusions)) {
      this.touch(
        Object.keys(body.exclusions)
          .filter((key) => key.startsWith(PERP_PREFIX))
          .map((key) => key.slice(PERP_PREFIX.length)),
      );
    }
    fs.rmSync(this.marker, { force: true });
    return publicPrefs(prefs);
  }

  importAll(raw: unknown): void {
    if (!isObject(raw)) return;
    const books = this.readAll();
    let changed = false;
    for (const [book, prefs] of Object.entries(raw)) {
      if (!BOOK_KEY_PATTERN.test(book) || !isObject(prefs)) continue;
      const mine = (books[book] ??= emptyPrefs());
      const incoming = validatePrefs(prefs);
      for (const section of SECTIONS) {
        const target = mine[section] as Record<string, unknown>;
        const restored = mine.restored?.[section] ?? [];
        for (const [key, value] of Object.entries(incoming[section])) {
          if (key in target || restored.includes(key) || key.startsWith(PERP_PREFIX)) continue;
          target[key] = value;
          changed = true;
        }
      }
    }
    if (changed) this.save(books);
  }
}
