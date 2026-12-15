/**
 * The two owner-only files behind data sharing: the switch (On or Off for this
 * terminal, plus a salt made once that seeds the terminal ID), and the queue of
 * events not yet sent with the cursor they were read up to.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readOwnerJson, writeOwnerOnlyJson, writeOwnerOnlyJsonAsync } from '../secretFile';
import { isCommandLink, type Cursor, type LinkKind, type RunLink, type RunLinks } from './events';
import type { SharingEvent } from './types';

const SWITCH_FILE = 'sharing.json';
const QUEUE_FILE = 'sharing-queue.json';
/** Past this many unsent events the oldest are dropped. */
export const QUEUE_CAP = 2_000;
/** A press links to its run's records for this long, as long as finished deals stay in the cursor. */
export const LINK_KEEP_MS = 3 * 86_400_000;
const LINKS_PER_RUN = 10;
/** The queue file is written at most this often. */
export const FLUSH_MS = 1_000;

const WALLET = /^0x[0-9a-f]{40}$/;
/** Lowercase wallets only, as `currentBorosLogin` gives them. */
const isWallet = (v: unknown): v is string => typeof v === 'string' && WALLET.test(v);

interface SwitchData {
  salt: string;
  on: boolean;
  /** The trader answered the offer to turn sharing on (On, Off, or Not now),
   * so the page does not offer it again on this terminal. */
  asked: boolean;
}

export class SharingSwitch {
  private readonly file: string;
  private data: SwitchData;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, SWITCH_FILE);
    const stored = readOwnerJson(this.file, (raw): SwitchData | null => {
      const r = raw as { salt?: unknown; on?: unknown; asked?: unknown } | null;
      if (typeof r?.salt !== 'string' || !/^[0-9a-f]{32,}$/.test(r.salt)) return null;
      // An older file holds a list of wallets here; that consent covered one
      // wallet only, so it reads as Off.
      const on = r.on === true;
      return { salt: r.salt, on, asked: r.asked === true || on };
    });
    this.data = stored ?? { salt: randomBytes(32).toString('hex'), on: false, asked: false };
    if (!stored) writeOwnerOnlyJson(this.file, this.data);
  }

  isOn(): boolean {
    return this.data.on;
  }

  wasAsked(): boolean {
    return this.data.asked;
  }

  /** Either answer also counts as asked. */
  set(on: boolean): void {
    if (this.data.on === on && this.data.asked) return;
    // File first: a failed write must not show Off while the file still says On.
    const next = { ...this.data, on, asked: true };
    writeOwnerOnlyJson(this.file, next);
    this.data = next;
  }

  markAsked(): void {
    if (this.data.asked) return;
    const next = { ...this.data, asked: true };
    writeOwnerOnlyJson(this.file, next);
    this.data = next;
  }

  /** Stable for this data dir across wallets, restarts and updates, and not
   * reversible to the salt. */
  terminalId(): string {
    return `arb_${createHash('sha256').update(`terminal:${this.data.salt}`).digest('hex').slice(0, 32)}`;
  }
}

export interface QueueData {
  wallet: string;
  cursor: Cursor | null;
  events: SharingEvent[];
  /** The presses behind each run, so its record events name them after a restart too. */
  links: RunLinks;
}

/**
 * The queue lives in memory; a change marks it dirty and one writer saves it
 * at most once per `FLUSH_MS`, so a route that records an event never waits
 * on the disk. A crash loses at most the last `FLUSH_MS` of changes: record
 * events come back from the records on the next read, page and send events
 * from that window are lost. `flushSync` saves before the process exits.
 */
export class SharingQueue {
  private readonly file: string;
  private data: QueueData | null;
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writing: Promise<void> | null = null;
  /** Counts clears, so a write that started before one never outlives it. */
  private cleared = 0;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, QUEUE_FILE);
    this.data = readOwnerJson(this.file, (raw): QueueData | null => {
      const r = raw as Partial<QueueData> | null;
      if (!r || !isWallet(r.wallet) || !Array.isArray(r.events)) return null;
      const links = r.links !== null && typeof r.links === 'object' && !Array.isArray(r.links) ? r.links : {};
      return { wallet: r.wallet, cursor: r.cursor ?? null, events: r.events, links };
    });
  }

  /** The queue for this wallet. One kept for another wallet is dropped: its
   * events belong to that wallet's switch. */
  for(wallet: string): QueueData {
    if (this.data?.wallet !== wallet) {
      this.data = { wallet, cursor: null, events: [], links: {} };
      this.save();
    }
    return this.data;
  }

  push(owner: QueueData, events: SharingEvent[], cursor?: Cursor): void {
    if (this.data !== owner) return;
    owner.events = [...owner.events, ...events].slice(-QUEUE_CAP);
    if (cursor) owner.cursor = cursor;
    this.save();
  }

  /** Notes that the press `submitId` started or commanded `runId`, at `at`. */
  link(owner: QueueData, runId: string, submitId: string, at: number, kind: LinkKind): void {
    if (this.data !== owner) return;
    const links: RunLinks = {};
    for (const [run, rows] of Object.entries(owner.links)) {
      const kept = rows.filter(([t]) => at - t < LINK_KEEP_MS);
      if (kept.length > 0) links[run] = kept;
    }
    // The press that started the run stays however many commands follow it.
    const rows: RunLink[] = [...(links[runId] ?? []), [at, submitId, kind]];
    const start = rows.find((l) => !isCommandLink(l));
    const commands = rows.filter((l) => l !== start).slice(-(LINKS_PER_RUN - 1));
    links[runId] = start ? [start, ...commands] : commands;
    owner.links = links;
    this.save();
  }

  drop(owner: QueueData, ids: ReadonlySet<string>): void {
    if (this.data !== owner) return;
    owner.events = owner.events.filter((e) => !ids.has(e.id));
    this.save();
  }

  /** Forgets the queue and removes its file now: Off must not leave events on disk. */
  clear(): void {
    this.data = null;
    this.cleared += 1;
    this.dirty = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    fs.rmSync(this.file, { force: true });
  }

  /** Waits for every change so far to be on disk. */
  async flush(): Promise<void> {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    while (this.writing) await this.writing;
    if (!this.dirty) return;
    this.dirty = false;
    const data = this.data;
    const cleared = this.cleared;
    this.writing = (async () => {
      try {
        if (data) await writeOwnerOnlyJsonAsync(this.file, data);
        // A clear while the write ran: the file it wrote must not stay. A
        // queue made after the clear is dirty and is written next.
        if (this.cleared !== cleared) await fs.promises.rm(this.file, { force: true });
      } catch (err) {
        console.warn(`Data sharing could not save its queue: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
    try {
      await this.writing;
    } finally {
      this.writing = null;
      if (this.dirty) this.schedule();
    }
  }

  /** Saves now, blocking: for process exit only. */
  flushSync(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty) return;
    this.dirty = false;
    if (this.data) writeOwnerOnlyJson(this.file, this.data);
  }

  private save(): void {
    this.dirty = true;
    this.schedule();
  }

  private schedule(): void {
    if (this.timer !== null || this.writing) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, FLUSH_MS);
    this.timer.unref?.();
  }
}
