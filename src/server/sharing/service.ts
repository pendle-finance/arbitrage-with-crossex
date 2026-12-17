/**
 * Opt-in data sharing: the switch, the 5-minute sender and the event queue.
 *
 * The switch belongs to the terminal: once On, it covers every Boros wallet
 * logged in here, and each send is signed by the wallet logged in at the time
 * and carries the terminal ID. Turning it On needs the logged-in wallet's
 * Telegram alerts to sync; a lost Telegram link later does not turn it Off.
 * While On with no login nothing is sent. Nothing is read, queued or sent
 * while it is Off, and turning it Off needs no network or login. Off, a logout
 * and a login change abort every send and chat answer in flight.
 */
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Hex } from 'viem';
import type { SharingLock, SharingState } from '../../../web/src/api/sharing';
import { BOROS_NETWORK } from '../../../web/src/lib/borosNetwork';
import type { FetchLike } from '../../core/boros/client';
import { signAgentAuth } from '../../core/boros/rebateApi';
import { CoreError } from '../../core/errors';
import { readBorosAgentConfig } from '../borosAgent';
import { writePrivateJson } from '../recordFile';
import { readTelegramKey } from '../telegram/keyFile';
import type { TelegramStatus } from '../telegram/status';
import { baselineCursor, diffRecords, wireId, type LinkKind, type RecordSources } from './events';
import { fitSnapshot, SNAPSHOT_BUDGET_BYTES } from './fit';
import { maskFreeText } from './mask';
import { CHAT_VIEW_TIMEOUT_MS } from './snapshot';
import { SharingQueue, SharingSwitch, type QueueData } from './store';
import { SCHEMA_VERSION, type SharingEvent, type Snapshot } from './types';

const SEND_EVERY_MS = 300_000;
const AFTER_ACTION_MS = 10_000;
const SEND_TIMEOUT_MS = 15_000;
const LOGIN_CHECK_MS = 30_000;
const BATCH_MAX = 50;
const PRODUCTION_BOROS_API = 'https://api-boros.pendle.finance/apis';

const isTestTerminal = (): boolean =>
  process.env.ARB_TEST_TERMINAL === '1' || process.env.npm_lifecycle_event === 'dev' || BOROS_NETWORK.apiBase !== PRODUCTION_BOROS_API;
/** The events array's share of the backend's 100 KB body limit, like a snapshot's. */
export const EVENTS_BUDGET_BYTES = SNAPSHOT_BUDGET_BYTES;
/** The backend refuses one event longer than this, in JSON characters. */
export const EVENT_MAX_CHARS = 16_384;

/**
 * The next `/events` batch from the front of the queue: at most `BATCH_MAX`
 * events and `EVENTS_BUDGET_BYTES` of JSON. An event over `EVENT_MAX_CHARS`
 * can never be sent, so it comes back as `oversized` instead.
 */
export function nextBatch(events: readonly SharingEvent[]): { batch: SharingEvent[]; oversized: { event: SharingEvent; bytes: number } | null } {
  const batch: SharingEvent[] = [];
  let bytes = 2;
  for (const event of events.slice(0, BATCH_MAX)) {
    const json = JSON.stringify(event);
    if (json.length > EVENT_MAX_CHARS) {
      if (batch.length === 0) return { batch, oversized: { event, bytes: Buffer.byteLength(json) } };
      break;
    }
    const size = Buffer.byteLength(json) + (batch.length > 0 ? 1 : 0);
    if (bytes + size > EVENTS_BUDGET_BYTES) break;
    batch.push(event);
    bytes += size;
  }
  return { batch, oversized: null };
}
const TRIM_REPORT_MS = 86_400_000;
/** How the backend's agent guard refuses a revoked key or a stale signature. */
const LOGIN_REFUSED = /invalid agent|request expired/i;

export const SHARING_BASE_URL = `${BOROS_NETWORK.apiBase}/v1/crossex-sharing`;
export const LOCKED_MESSAGE: Record<SharingLock, string> = {
  login: 'Log in to Boros first.',
  telegram: 'Set up Telegram alerts for the logged-in wallet first.',
  checking: 'Checking Telegram alerts for this wallet. Try again in a moment.',
};

export type AbortReason = 'off' | 'login';

export interface SharingLogin {
  wallet: string;
  root: Hex;
  agentPrivateKey: Hex;
}

export function currentBorosLogin(): SharingLogin | null {
  try {
    const config = readBorosAgentConfig();
    return config ? { wallet: config.root.toLowerCase(), root: config.root, agentPrivateKey: config.agentPrivateKey } : null;
  } catch {
    return null;
  }
}

/** Who a chat answer or a send is for. A change in either ends it. */
export interface SharingContext {
  wallet: string;
  loginKey: string;
  terminalId: string;
  userId: string;
  login: SharingLogin;
}

export interface SharingServiceOptions {
  dataDir: string;
  status: TelegramStatus | undefined;
  readSnapshot: (wallet: string, viewTimeoutMs?: number) => Promise<Snapshot>;
  records: RecordSources;
  fetchImpl: FetchLike;
  login?: () => SharingLogin | null;
  baseUrl?: string;
  now?: () => number;
  everyMs?: number;
  afterActionMs?: number;
  /** Whether Boros accepts the login's agent key: false when it was never
   * approved or has expired. Absent, every stored key counts. */
  checkLogin?: (login: SharingLogin) => Promise<boolean>;
  /** The installed version, stamped on every event. */
  appVersion?: string | null;
  /** Sees each event as it is queued, e.g. to reconcile an outcome's fills later. */
  onOutcome?: (event: SharingEvent) => void;
  platform?: string;
}

const APP_FILE = 'sharing-app.json';

/** The `app` events of this start: `started`, and `updated` when the version
 * differs from the last start's. Notes this start for the next one. */
export function appStartEvents(dataDir: string, version: string | null, platform: string, at: number): SharingEvent[] {
  const file = path.join(dataDir, APP_FILE);
  let last: { version: string | null; startedAt: number | null } = { version: null, startedAt: null };
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw !== null && typeof raw === 'object') {
      const r = raw as Record<string, unknown>;
      last = {
        version: typeof r.version === 'string' ? r.version : null,
        startedAt: typeof r.startedAt === 'number' && Number.isFinite(r.startedAt) ? r.startedAt : null,
      };
    }
  } catch {}
  try {
    writePrivateJson(file, { version, startedAt: at });
  } catch {}
  const gapSec = last.startedAt !== null && last.startedAt <= at ? Math.round((at - last.startedAt) / 1000) : null;
  const iso = new Date(at).toISOString();
  // Two terminals on one wallet may start in the same millisecond.
  const tag = `${at}-${randomUUID().slice(0, 8)}`;
  const events: SharingEvent[] = [{ id: `ap-${tag}-started`, at: iso, type: 'app', change: 'started', version, platform, gapSec }];
  if (last.version !== null && version !== null && last.version !== version) {
    events.push({ id: `ap-${tag}-updated`, at: iso, type: 'app', change: 'updated', version, fromVersion: last.version, gapSec });
  }
  return events;
}

export interface SharingService {
  state(): SharingState;
  /** Throws a validation error when turning On while locked. */
  setOn(on: boolean): SharingState;
  /** Records a Not now, so the page stops offering sharing on this terminal. */
  markAsked(): SharingState;
  /** Queues an event while On; drops it while Off. */
  record(event: SharingEvent): void;
  /** Sends soon after an action. */
  nudge(): void;
  /** Links a run to the press whose send reached the server at `sentAt`; dropped while Off. */
  link(runId: string, submitId: string, sentAt: number, kind: LinkKind): void;
  /** Called after the Boros login was saved or removed. */
  loginChanged(): void;
  /** Null while Off or logged out. */
  context(): SharingContext | null;
  isLive(ctx: SharingContext): boolean;
  /** Ends `ctrl` on Off or a login change, until the returned call. */
  watch(ctrl: AbortController): () => void;
  /** The snapshot for a chat question, with the shorter Positions wait. */
  snapshot(ctx: SharingContext): Promise<Snapshot>;
  readonly appVersion: string | null;
  tick(): Promise<void>;
  /** Asks Boros whether the stored agent key works; a refused one locks to login. */
  checkLogin(): Promise<void>;
  start(): void;
  /** Stops the timers and saves the queue file now. */
  stop(): void;
  /** Waits until the queue file holds every change so far. */
  flush(): Promise<void>;
}

type PostResult = 'sent' | 'bad' | 'stop' | 'error' | 'aborted';

function messageOf(body: unknown): string {
  const message = (body as { message?: unknown } | null)?.message;
  if (typeof message === 'string') return message;
  if (Array.isArray(message)) return message.filter((m) => typeof m === 'string').join('; ');
  return '';
}

export function createSharingService(opts: SharingServiceOptions): SharingService {
  const now = opts.now ?? Date.now;
  const loginOf = opts.login ?? currentBorosLogin;
  const baseUrl = (opts.baseUrl ?? SHARING_BASE_URL).replace(/\/+$/, '');
  const toggle = new SharingSwitch(opts.dataDir);
  const queue = new SharingQueue(opts.dataDir);
  // A new id at each server start: events of one run of the app share it.
  const sessionId = `ss-${randomUUID()}`;
  const appVersion = opts.appVersion ?? null;
  const push = (owner: QueueData, events: SharingEvent[], cursor?: Parameters<SharingQueue['push']>[2]): void => {
    const stamped = events.map((e) => ({ ...e, appVersion, sessionId, schemaVersion: SCHEMA_VERSION }));
    queue.push(owner, stamped, cursor);
    for (const e of stamped) {
      try {
        opts.onOutcome?.(e);
      } catch {
        // A follow-up read never stops the queue.
      }
    }
  };
  // This start's `app` events wait for the first read that can queue them.
  let pendingApp: SharingEvent[] = [];
  const running = new Set<AbortController>();
  let lastSentAt: number | null = null;
  let lastError: SharingState['lastError'] = null;
  let haltedFor: string | null = null;
  // The last trim reported to the backend: a book stays large for days, so it
  // is reported again only when the book's position count changes, or once a
  // day. The kept count is left out: it shifts by one as prices change length.
  let lastTrim: { kept: number; total: number; at: number } | null = null;
  // Set on every read that cannot send (Off or no login), also right after a
  // restart, since the saved cursor outlives the process. When it can send
  // again the record cursor restarts from then, so records made while nothing
  // could be sent are never sent.
  let rebase = false;
  let refusedLogin: string | null = null;
  let loginChecked: { key: string; at: number } | null = null;
  let seenLoginKey: string | null | undefined;
  let ticking: Promise<void> | null = null;
  let again = false;
  let soon: ReturnType<typeof setTimeout> | null = null;
  let every: ReturnType<typeof setInterval> | null = null;

  const abortAll = (reason: AbortReason): void => {
    for (const ctrl of running) ctrl.abort(reason);
    running.clear();
  };

  const loginKeyOf = (login: SharingLogin | null): string | null =>
    login ? createHash('sha256').update(`${login.wallet}|${login.agentPrivateKey}`).digest('hex') : null;

  const noticeLogin = (key: string | null): void => {
    if (seenLoginKey !== undefined && key !== seenLoginKey) abortAll('login');
    seenLoginKey = key;
  };

  const telegramSyncs = (wallet: string): boolean => {
    const s = opts.status;
    return s !== undefined && s.auth === 'ok' && s.unlinkedWallet !== wallet && s.alertWallet === wallet;
  };

  // Telegram is linked on this machine, but no sync has answered since the app
  // started: the first one runs at start, so this is a wait, not a missing link.
  const telegramChecking = (): boolean => {
    const s = opts.status;
    if (s === undefined || s.auth !== null || s.lastSyncAt !== null) return false;
    try {
      return readTelegramKey(opts.dataDir) !== null;
    } catch {
      return false;
    }
  };

  // `login` is null for no login and for a key Boros refuses. Telegram gates
  // only Turn on: once saved On, a wallet without Telegram still sends.
  const lockOf = (login: SharingLogin | null, saved: boolean): SharingLock | null => {
    if (!login) return 'login';
    if (saved || telegramSyncs(login.wallet)) return null;
    return telegramChecking() ? 'checking' : 'telegram';
  };

  const read = (): { login: SharingLogin | null; ctx: SharingContext | null } => {
    const login = loginOf();
    const loginKey = loginKeyOf(login);
    noticeLogin(loginKey);
    // A key Boros refuses (never approved, expired) is not a login.
    if (!login || !loginKey || refusedLogin === loginKey) {
      rebase = true;
      return { login: null, ctx: null };
    }
    const terminalId = toggle.terminalId();
    const ctx = toggle.isOn() ? { wallet: login.wallet, loginKey, terminalId, userId: isTestTerminal() ? `synth_${terminalId}` : terminalId, login } : null;
    if (!ctx) rebase = true;
    else if (rebase) {
      rebase = false;
      try {
        push(queue.for(ctx.wallet), [], baselineCursor(opts.records, now()));
      } catch {
        // The next send's read sets the cursor if this one could not.
      }
    }
    return { login, ctx };
  };

  // The login key hashes the wallet too, so a new wallet or agent ends the context.
  const isLive = (ctx: SharingContext): boolean => read().ctx?.loginKey === ctx.loginKey;

  const state = (): SharingState => {
    const { login } = read();
    const saved = toggle.isOn();
    const locked = lockOf(login, saved);
    // Saved On but paused by a lock (no login): the page shows it On, and Off still works.
    return { on: saved && locked === null, saved, locked, asked: toggle.wasAsked(), lastSentAt, lastError };
  };

  const post = async (route: string, ctx: SharingContext, payload: object, signal: AbortSignal): Promise<PostResult> => {
    const auth = await signAgentAuth({ root: ctx.login.root, accountId: 0, agentPrivateKey: ctx.login.agentPrivateKey });
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await opts.fetchImpl(`${baseUrl}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...auth, terminalId: ctx.terminalId, ...payload }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(SEND_TIMEOUT_MS)]),
      });
    } catch {
      if (signal.aborted) return 'aborted';
      lastError = { at: now(), message: 'Could not reach the Boros backend.' };
      return 'error';
    }
    if (signal.aborted || !isLive(ctx)) return 'aborted';
    if (res.ok) {
      lastSentAt = now();
      lastError = null;
      return 'sent';
    }
    const message = messageOf(await res.json().catch(() => null));
    if (LOGIN_REFUSED.test(message)) {
      haltedFor = ctx.loginKey;
      lastError = { at: now(), message: 'Boros refused this login. Sharing stops until you log in again.' };
      return 'stop';
    }
    lastError = { at: now(), message: maskFreeText(`The Boros backend answered ${res.status}${message ? `: ${message}` : '.'}`) };
    // 413: a snapshot over the backend's body limit (a very large book). It is
    // dropped like a malformed one, so the events behind it still go out.
    return res.status === 400 || res.status === 413 ? 'bad' : 'error';
  };

  const readRecords = (ctx: SharingContext): void => {
    const owner = queue.for(ctx.wallet);
    if (pendingApp.length > 0) {
      push(owner, pendingApp);
      pendingApp = [];
    }
    try {
      if (!owner.cursor) {
        push(owner, [], baselineCursor(opts.records, now()));
        return;
      }
      const { events, cursor } = diffRecords(opts.records, owner.cursor, now(), owner.links);
      push(owner, events, cursor);
    } catch (err) {
      console.warn(`Data sharing could not read the terminal's records: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const reportTrim = (ctx: SharingContext, fitted: { bytes: number; kept: number; total: number }): void => {
    const at = now();
    if (lastTrim && lastTrim.total === fitted.total && at - lastTrim.at < TRIM_REPORT_MS) return;
    lastTrim = { kept: fitted.kept, total: fitted.total, at };
    const kb = (n: number) => Math.round(n / 1000);
    push(queue.for(ctx.wallet), [
      {
        id: wireId(`st-${at}`),
        at: new Date(at).toISOString(),
        type: 'error',
        source: 'terminal',
        venue: null,
        coin: null,
        runId: null,
        reasonCode: 'snapshot-trimmed',
        reason: `Snapshot of ${kb(fitted.bytes)} KB is over the ${kb(SNAPSHOT_BUDGET_BYTES)} KB budget: sent the ${fitted.kept} largest of ${fitted.total} positions.`,
      },
    ]);
  };

  const sendOnce = async (): Promise<void> => {
    const ctx = read().ctx;
    if (!ctx) return;
    readRecords(ctx);
    if (haltedFor === ctx.loginKey) return;
    const ctrl = new AbortController();
    running.add(ctrl);
    try {
      const fitted = fitSnapshot(await opts.readSnapshot(ctx.wallet));
      if (ctrl.signal.aborted || !isLive(ctx)) return;
      if (fitted.kept < fitted.total) reportTrim(ctx, fitted);
      const sent = await post('/snapshots', ctx, { snapshot: fitted.snapshot }, ctrl.signal);
      if (sent !== 'sent' && sent !== 'bad') return;
      const owner = queue.for(ctx.wallet);
      let dropped: SharingState['lastError'] = null;
      // A refused batch is split in halves down to single events, so one bad
      // event costs only itself; a refused single event would block every
      // later one, so it is dropped.
      const sendBatch = async (batch: SharingEvent[]): Promise<boolean> => {
        const result = await post('/events', ctx, { events: batch }, ctrl.signal);
        if (result === 'bad' && batch.length > 1) {
          const half = Math.ceil(batch.length / 2);
          return (await sendBatch(batch.slice(0, half))) && sendBatch(batch.slice(half));
        }
        if (result !== 'sent' && result !== 'bad') return false;
        if (result === 'bad') dropped = lastError;
        queue.drop(owner, new Set(batch.map((e) => e.id)));
        return true;
      };
      while (owner.events.length > 0) {
        // Off empties the queue but not `owner`, so a drop no longer changes it.
        if (ctrl.signal.aborted) return;
        const { batch, oversized } = nextBatch(owner.events);
        if (oversized) {
          dropped = { at: now(), message: `Dropped a ${Math.round(oversized.bytes / 1000)} KB event over the 16 KB limit.` };
          queue.drop(owner, new Set([oversized.event.id]));
          continue;
        }
        if (!(await sendBatch(batch))) return;
      }
      // A later batch that went out clears the status line; a drop stays on it.
      if (dropped) lastError = dropped;
    } finally {
      running.delete(ctrl);
    }
  };

  const checkLogin = async (): Promise<void> => {
    const login = loginOf();
    if (!login || !opts.checkLogin) return;
    const key = loginKeyOf(login);
    // The page polls every 30 s; one answer serves them all.
    if (key !== null && loginChecked?.key === key && now() - loginChecked.at < LOGIN_CHECK_MS) return;
    const ok = await opts.checkLogin(login).catch(() => true);
    refusedLogin = ok ? null : key;
    loginChecked = key === null ? null : { key, at: now() };
  };

  const tick = (): Promise<void> => {
    if (ticking) {
      again = true;
      return ticking;
    }
    // Off: no Boros approval lookup either, since nothing will be sent.
    ticking = (toggle.isOn() ? checkLogin() : Promise.resolve())
      .then(sendOnce)
      .catch((err: unknown) => {
        lastError = { at: now(), message: maskFreeText(err instanceof Error ? err.message : String(err)) };
      })
      .finally(() => {
        ticking = null;
        if (again) {
          again = false;
          void tick();
        }
      });
    return ticking;
  };

  const nudge = (): void => {
    if (soon !== null || read().ctx === null) return;
    soon = setTimeout(() => {
      soon = null;
      void tick();
    }, opts.afterActionMs ?? AFTER_ACTION_MS);
    soon.unref?.();
  };

  return {
    state,
    checkLogin,
    setOn(on) {
      if (on) {
        const { login } = read();
        const locked = lockOf(login, toggle.isOn());
        if (locked) throw new CoreError(LOCKED_MESSAGE[locked], 'validation');
        // A queue left from before this Turn on holds records made while Off.
        if (!toggle.isOn()) queue.clear();
        toggle.set(true);
        nudge();
        return state();
      }
      toggle.set(false);
      abortAll('off');
      if (soon !== null) clearTimeout(soon);
      soon = null;
      queue.clear();
      pendingApp = [];
      lastError = null;
      return state();
    },
    markAsked() {
      toggle.markAsked();
      return state();
    },
    record(event) {
      const ctx = read().ctx;
      if (!ctx) return;
      push(queue.for(ctx.wallet), [event]);
    },
    nudge,
    link(runId, submitId, sentAt, kind) {
      const ctx = read().ctx;
      if (!ctx) return;
      queue.link(queue.for(ctx.wallet), runId, submitId, sentAt, kind);
    },
    loginChanged() {
      lastError = null;
      // A new or newly approved key is checked again on the next read.
      loginChecked = null;
      refusedLogin = null;
      read();
    },
    context: () => read().ctx,
    isLive,
    watch(ctrl) {
      running.add(ctrl);
      return () => running.delete(ctrl);
    },
    snapshot: (ctx) => opts.readSnapshot(ctx.wallet, CHAT_VIEW_TIMEOUT_MS),
    appVersion,
    tick,
    start() {
      if (every !== null) return;
      const started = appStartEvents(opts.dataDir, appVersion, opts.platform ?? process.platform, now());
      // Saved Off at start: this start is never reported.
      pendingApp = toggle.isOn() ? started : [];
      every = setInterval(() => void tick(), opts.everyMs ?? SEND_EVERY_MS);
      every.unref?.();
      nudge();
    },
    stop() {
      if (every !== null) clearInterval(every);
      if (soon !== null) clearTimeout(soon);
      every = null;
      soon = null;
      abortAll('off');
      queue.flushSync();
    },
    flush: () => queue.flush(),
  };
}
