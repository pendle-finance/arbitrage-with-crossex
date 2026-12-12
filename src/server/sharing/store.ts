/**
 * The two owner-only files behind data sharing: the switch (On or Off for this
 * terminal, plus a salt made once that seeds the terminal ID), and the queue of
 * events not yet sent with the cursor they were read up to.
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

const WALLET = /^0x[0-9a-f]{40}$/;
/** Lowercase wallets only, as `currentBorosLogin` gives them. */
const isWallet = (v: unknown): v is string => typeof v === 'string' && WALLET.test(v);

interface SwitchData {
  salt: string;
  on: boolean;
}

export class SharingSwitch {
  private readonly file: string;
  private data: SwitchData;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, SWITCH_FILE);
    const stored = readOwnerJson(this.file, (raw): SwitchData | null => {
      const r = raw as { salt?: unknown; on?: unknown } | null;
      if (typeof r?.salt !== 'string' || !/^[0-9a-f]{32,}$/.test(r.salt)) return null;
      // An older file holds a list of wallets here; that consent covered one
      // wallet only, so it reads as Off.
      return { salt: r.salt, on: r.on === true };
    });
    this.data = stored ?? { salt: randomBytes(32).toString('hex'), on: false };
    if (!stored) writeOwnerOnlyJson(this.file, this.data);
  }

  isOn(): boolean {
    return this.data.on;
  }

  set(on: boolean): void {
    if (this.data.on === on) return;
    // File first: a failed write must not show Off while the file still says On.
    const next = { ...this.data, on };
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
}

export class SharingQueue {
  private readonly file: string;
  private data: QueueData | null;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, QUEUE_FILE);
    this.data = readOwnerJson(this.file, (raw): QueueData | null => {
      const r = raw as Partial<QueueData> | null;
      if (!r || !isWallet(r.wallet) || !Array.isArray(r.events)) return null;
      return { wallet: r.wallet, cursor: r.cursor ?? null, events: r.events };
    });
  }

  /** The queue for this wallet. One kept for another wallet is dropped: its
   * events belong to that wallet's switch. */
  for(wallet: string): QueueData {
    if (this.data?.wallet !== wallet) {
      this.data = { wallet, cursor: null, events: [] };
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
