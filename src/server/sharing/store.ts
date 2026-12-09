/**
 * The two owner-only files behind data sharing: the switch (which Telegram
 * accounts turned it on, plus a salt made once), and the queue of events not
 * yet sent with the cursor they were read up to.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readOwnerJson, writeOwnerOnlyJson } from '../secretFile';
import type { Cursor } from './events';
import type { SharingEvent } from './types';

const SWITCH_FILE = 'sharing.json';
const QUEUE_FILE = 'sharing-queue.json';
/** Past this many unsent events the oldest are dropped. */
export const QUEUE_CAP = 2_000;

const TELEGRAM_ID = /^\d{1,20}$/;
export const isTelegramId = (v: unknown): v is string => typeof v === 'string' && TELEGRAM_ID.test(v);

interface SwitchData {
  salt: string;
  on: string[];
}

export class SharingSwitch {
  private readonly file: string;
  private data: SwitchData;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, SWITCH_FILE);
    const stored = readOwnerJson(this.file, (raw): SwitchData | null => {
      const r = raw as { salt?: unknown; on?: unknown } | null;
      if (typeof r?.salt !== 'string' || !/^[0-9a-f]{32,}$/.test(r.salt)) return null;
      return { salt: r.salt, on: Array.isArray(r.on) ? r.on.filter(isTelegramId) : [] };
    });
    this.data = stored ?? { salt: randomBytes(32).toString('hex'), on: [] };
    if (!stored) writeOwnerOnlyJson(this.file, this.data);
  }

  isOn(telegramId: string): boolean {
    return this.data.on.includes(telegramId);
  }

  set(telegramId: string, on: boolean): void {
    if (this.isOn(telegramId) === on) return;
    const ids = on ? [...this.data.on, telegramId] : this.data.on.filter((id) => id !== telegramId);
    this.data = { ...this.data, on: ids };
    writeOwnerOnlyJson(this.file, this.data);
  }

  /** The id the chat service sees: stable per Telegram account, and not the
   * Telegram ID itself. */
  userId(telegramId: string): string {
    return `arb_${createHash('sha256').update(telegramId + this.data.salt).digest('hex').slice(0, 24)}`;
  }
}

export interface QueueData {
  wallet: string;
  telegramId: string;
  cursor: Cursor | null;
  events: SharingEvent[];
}

export class SharingQueue {
  private readonly file: string;
  private data: QueueData | null;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, QUEUE_FILE);
    this.data = readOwnerJson(this.file, (raw): QueueData | null => {
      const r = raw as Partial<QueueData> | null;
      if (typeof r?.wallet !== 'string' || !isTelegramId(r.telegramId) || !Array.isArray(r.events)) return null;
      return { wallet: r.wallet, telegramId: r.telegramId, cursor: r.cursor ?? null, events: r.events };
    });
  }

  /** The queue for this wallet and Telegram account. One kept for another
   * is dropped: its events belong to someone else's switch. */
  for(wallet: string, telegramId: string): QueueData {
    if (this.data?.wallet !== wallet || this.data.telegramId !== telegramId) {
      this.data = { wallet, telegramId, cursor: null, events: [] };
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

  drop(owner: QueueData, ids: ReadonlySet<string>): void {
    if (this.data !== owner) return;
    owner.events = owner.events.filter((e) => !ids.has(e.id));
    this.save();
  }

  clear(): void {
    this.data = null;
    fs.rmSync(this.file, { force: true });
  }

  private save(): void {
    if (this.data) writeOwnerOnlyJson(this.file, this.data);
  }
}
