import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrossexAccount, CrossexPosition } from '../../web/src/api/types';
import type { FetchLike } from '../../src/core/boros/client';
import { BOROS_NETWORK } from '../../web/src/lib/borosNetwork';
import { Store } from '../../src/engine/db';
import type { AssetViewOut } from '../../src/server/routes/assetView';
import { TTL, TtlCache } from '../../src/server/cache';
import {
  CHAT_BODY_BUDGET_BYTES,
  CHAT_CONTEXT_BUDGET_BYTES,
  CHAT_STREAM_URL,
  chatClientContext,
  chatUpstreamBody,
  type ChatAccount,
  type ChatClientContext,
  type StreamFetch,
} from '../../src/server/sharing/chat';
import { borosEvent } from '../../src/server/sharing/borosEvents';
import { baselineCursor, diffRecords, pageEvent, parsePageEvent, wireId, wireVenue } from '../../src/server/sharing/events';
import { sharingHook } from '../../src/server/routes/sharing';
import { fitSnapshot, SNAPSHOT_BUDGET_BYTES, sizeOf } from '../../src/server/sharing/fit';
import { maskFreeText } from '../../src/server/sharing/mask';
import type { SharingEvent } from '../../src/server/sharing/types';
import { createSharingService, type SharingLogin, type SharingService } from '../../src/server/sharing/service';
import { buildSnapshot, CHAT_VIEW_TIMEOUT_MS, createSnapshotReader, readsOf, type SnapshotReads, type SnapshotSources, VIEW_TIMEOUT_MS } from '../../src/server/sharing/snapshot';
import { SharingSwitch } from '../../src/server/sharing/store';
import type { Snapshot } from '../../src/server/sharing/types';
import { deleteTelegramKey, newTelegramKey, writeTelegramKey } from '../../src/server/telegram/keyFile';
import { TelegramStatus } from '../../src/server/telegram/status';
import { HOST, makeTestApp } from './helpers/gate-nock';

const WALLET = '0x1111111111111111111111111111111111111111';
const OTHER_WALLET = '0x2222222222222222222222222222222222222222';
const SETTINGS = { liquidation: true, interest: true, maturity: true, rollover: true };
const TELEGRAM_KEY = newTelegramKey(0);

let dataDir: string;
let login: SharingLogin | null;
let services: SharingService[] = [];

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(tmpdir(), 'sharing-'));
  login = { wallet: WALLET, root: WALLET, agentPrivateKey: generatePrivateKey() };
});

afterEach(() => {
  for (const s of services) s.stop();
  services = [];
});

function linkedStatus(wallet: string | null = WALLET): TelegramStatus {
  const status = new TelegramStatus();
  status.setSynced(Date.now(), SETTINGS, wallet);
  return status;
}

const emptySnapshot = (): Snapshot =>
  buildSnapshot({
    now: Date.parse('2026-12-08T08:20:00.000Z'),
    app: { version: '1.9.0', platform: 'darwin', osRelease: '27.2.0', uptimeSec: 60, updateAvailable: false, latestVersion: '1.9.0' },
    account: null,
    positions: null,
    tiers: {},
    view: null,
    exclusions: {},
    rebate: null,
  });

interface Sent {
  url: string;
  body: Record<string, unknown>;
}

function backend(answer: (call: Sent) => { status: number; body: unknown } = () => ({ status: 201, body: { ok: true } })) {
  const calls: Sent[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const call = { url, body: JSON.parse(init?.body ?? '{}') as Record<string, unknown> };
    calls.push(call);
    const res = answer(call);
    return { ok: res.status < 300, status: res.status, json: async () => res.body };
  };
  return { calls, fetchImpl };
}

function makeService(
  over: { status?: TelegramStatus; fetchImpl?: FetchLike; store?: Store; checkLogin?: () => Promise<boolean>; readSnapshot?: () => Promise<Snapshot>; appVersion?: string } = {},
) {
  const service = createSharingService({
    dataDir,
    appVersion: over.appVersion ?? null,
    status: over.status ?? linkedStatus(),
    readSnapshot: over.readSnapshot ?? (async () => emptySnapshot()),
    records: { store: over.store },
    fetchImpl: over.fetchImpl ?? backend().fetchImpl,
    login: () => login,
    baseUrl: 'https://boros.test/apis/v1/crossex-sharing',
    afterActionMs: 60_000,
    ...(over.checkLogin ? { checkLogin: over.checkLogin } : {}),
  });
  services.push(service);
  return service;
}

const encoder = new TextEncoder();
const frame = (obj: object): Uint8Array => encoder.encode(`data: ${JSON.stringify(obj)}\n\n`);
const SUMMARY = { type: 'summary', request_id: 'r1', answer: 'Hello', security_violation: false, suggested_action: 'respond', citations: [] };

/** A chat upstream the test drives: each call gets a stream the test writes to. */
function chatUpstream(respond?: (init: Parameters<StreamFetch>[1]) => Response) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  let push: ReadableStreamDefaultController<Uint8Array> | null = null;
  let called!: () => void;
  const started = new Promise<void>((resolve) => {
    called = resolve;
  });
  const chatFetch: StreamFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
    called();
    if (respond) return respond(init);
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          push = c;
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  };
  return { calls, chatFetch, started, push: (chunk: Uint8Array) => push?.enqueue(chunk), end: () => push?.close() };
}

function chatApp(service: SharingService, chatFetch: StreamFetch, chatTimeouts?: { idleMs?: number; ceilingMs?: number }) {
  return makeTestApp({ dataDir, sharing: { service, chatFetch, chatTimeouts } });
}

const errorFrames = (body: string): Array<Record<string, unknown>> =>
  body
    .split('\n\n')
    .filter((b) => b.startsWith('data:'))
    .map((b) => JSON.parse(b.slice(5)) as Record<string, unknown>)
    .filter((f) => f.type === 'error');

describe('switch and locks', () => {
  it('is Off by default and Off sends, queues and records nothing', async () => {
    const api = backend();
    const service = makeService({ fetchImpl: api.fetchImpl });
    expect(service.state()).toEqual({ on: false, saved: false, locked: null, asked: false, lastSentAt: null, lastError: null });
    service.record({ id: 'pg-1', at: new Date().toISOString(), type: 'contact-clicked' });
    await service.tick();
    expect(api.calls).toHaveLength(0);
    expect(fs.existsSync(path.join(dataDir, 'sharing-queue.json'))).toBe(false);
  });

  it('records a Not now through the route, leaving the switch Off', async () => {
    const service = makeService();
    const app = chatApp(service, chatUpstream().chatFetch);
    const res = await app.inject({ method: 'POST', url: '/api/sharing/asked', headers: HOST });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ on: false, saved: false, asked: true });
    expect(service.state().asked).toBe(true);
  });

  it('locks to telegram when Telegram alerts sync for another wallet', async () => {
    const service = makeService({ status: linkedStatus(OTHER_WALLET) });
    expect(service.state().locked).toBe('telegram');
    const app = chatApp(service, chatUpstream().chatFetch);
    const res = await app.inject({ method: 'PUT', url: '/api/sharing', headers: HOST, payload: { on: true } });
    expect(res.statusCode).toBe(409);
    expect(service.state().on).toBe(false);
  });

  it('locks Turn on to telegram when Telegram alerts never synced, and stays On when the bot drops the link later', () => {
    expect(makeService({ status: new TelegramStatus() }).state().locked).toBe('telegram');
    const status = linkedStatus();
    const service = makeService({ status });
    expect(service.setOn(true).on).toBe(true);
    status.setAuth('removed');
    expect(service.state()).toMatchObject({ on: true, locked: null });
    expect(service.context()).not.toBeNull();
  });

  it('a lost Telegram link keeps a saved switch sending, and Off then locks Turn on to telegram', () => {
    const status = linkedStatus();
    const service = makeService({ status });
    service.setOn(true);
    status.setAuth('removed');
    expect(service.state()).toMatchObject({ on: true, saved: true, locked: null });
    expect(service.setOn(false)).toMatchObject({ on: false, saved: false, locked: 'telegram' });
    status.setSynced(Date.now(), SETTINGS, WALLET);
    expect(service.state()).toMatchObject({ on: false, saved: false, locked: null });
  });

  it('right after a start, a Telegram link on this machine reads as checking until the first sync answers', () => {
    writeTelegramKey(dataDir, TELEGRAM_KEY);
    const status = new TelegramStatus();
    const service = makeService({ status });
    expect(service.state().locked).toBe('checking');
    status.setSynced(Date.now(), SETTINGS, WALLET);
    expect(service.state().locked).toBeNull();
    // No link on this machine: nothing to wait for, Telegram is simply not set up.
    deleteTelegramKey(dataDir);
    expect(makeService({ status: new TelegramStatus() }).state().locked).toBe('telegram');
  });

  it('a stored key Boros refuses locks to login and sends nothing; asked once per 30 s', async () => {
    const api = backend();
    let accepted = false;
    let asks = 0;
    const service = makeService({ fetchImpl: api.fetchImpl, checkLogin: async () => { asks++; return accepted; } });
    service.setOn(true);
    await service.checkLogin();
    // Consent stays saved: the switch reads paused until Boros accepts a key.
    expect(service.state()).toMatchObject({ on: false, saved: true, locked: 'login' });
    await service.tick();
    expect(api.calls).toHaveLength(0);
    expect(asks).toBe(1);
    accepted = true;
    service.loginChanged();
    await service.checkLogin();
    expect(service.state()).toMatchObject({ on: true, locked: null });
  });

  it('locks to login when there is no Boros login', () => {
    login = null;
    expect(makeService().state().locked).toBe('login');
  });

  it('belongs to the terminal: a second wallet with no Telegram keeps it On and sends signed by itself', async () => {
    const api = backend();
    const service = makeService({ fetchImpl: api.fetchImpl });
    expect(service.setOn(true).on).toBe(true);
    await service.tick();
    login = { wallet: OTHER_WALLET, root: OTHER_WALLET, agentPrivateKey: generatePrivateKey() };
    service.loginChanged();
    expect(service.state()).toMatchObject({ on: true, locked: null });
    await service.tick();
    const [a, b] = api.calls.filter((c) => c.url.endsWith('/snapshots'));
    expect(String(a.body.account).toLowerCase().startsWith(WALLET)).toBe(true);
    expect(String(b.body.account).toLowerCase().startsWith(OTHER_WALLET)).toBe(true);
    expect(a.body.terminalId).toMatch(/^arb_[0-9a-f]{32}$/);
    expect(b.body.terminalId).toBe(a.body.terminalId);
  });

  it('refuses Turn on while the logged-in wallet has no Telegram alerts, even after another wallet turned it on', () => {
    const service = makeService();
    service.setOn(true);
    service.setOn(false);
    login = { wallet: OTHER_WALLET, root: OTHER_WALLET, agentPrivateKey: generatePrivateKey() };
    expect(service.state()).toMatchObject({ on: false, locked: 'telegram' });
    expect(() => service.setOn(true)).toThrow('Set up Telegram alerts for the logged-in wallet first.');
    expect(service.state().on).toBe(false);
  });

  it('pauses while On and logged out: shows On, locked to login, and sends nothing', async () => {
    const api = backend();
    const service = makeService({ fetchImpl: api.fetchImpl });
    service.setOn(true);
    login = null;
    expect(service.state()).toEqual({ on: false, saved: true, locked: 'login', asked: true, lastSentAt: null, lastError: null });
    expect(service.context()).toBeNull();
    await service.tick();
    expect(api.calls).toHaveLength(0);
    expect(() => service.setOn(true)).toThrow('Log in to Boros first.');
  });

  it('stays On, in memory as on disk, when saving Off fails', () => {
    const service = makeService();
    service.setOn(true);
    fs.chmodSync(dataDir, 0o500);
    try {
      expect(() => service.setOn(false)).toThrow();
    } finally {
      fs.chmodSync(dataDir, 0o700);
    }
    expect(service.state().on).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'sharing.json'), 'utf8')).on).toBe(true);
  });

  it('turns Off while logged out, and Off is saved across a restart', () => {
    const service = makeService();
    service.setOn(true);
    login = null;
    expect(service.setOn(false)).toMatchObject({ on: false, locked: 'login' });
    expect(JSON.parse(fs.readFileSync(path.join(dataDir, 'sharing.json'), 'utf8')).on).toBe(false);
    login = { wallet: WALLET, root: WALLET, agentPrivateKey: generatePrivateKey() };
    expect(makeService().state()).toMatchObject({ on: false, locked: null });
  });

  it('starts a fresh queue on Turn on, so a leftover queue file is not sent', async () => {
    const stale = { wallet: WALLET, cursor: { at: '2026-01-01T00:00:00.000Z' }, events: [{ id: 'old', at: '2026-01-01T00:00:00.000Z', type: 'contact-clicked' }] };
    fs.writeFileSync(path.join(dataDir, 'sharing-queue.json'), JSON.stringify(stale));
    const service = makeService();
    service.setOn(true);
    service.record({ id: 'pg-1', at: new Date().toISOString(), type: 'contact-clicked' });
    await service.flush();
    const queued = JSON.parse(fs.readFileSync(path.join(dataDir, 'sharing-queue.json'), 'utf8'));
    expect(queued.events.map((e: { id: string }) => e.id)).toEqual(['pg-1']);
    expect(queued.cursor).not.toEqual(stale.cursor);
  });

  it('drops page events while Off and queues them while On', async () => {
    const service = makeService();
    const app = chatApp(service, chatUpstream().chatFetch);
    const event = { type: 'opportunity-viewed', coin: 'ETH', longVenue: 'HYPERLIQUID', shortVenue: 'BINANCE', maturity: 1798156800, capitalUsd: 100, fixedApr: 0.57 };
    const off = await app.inject({ method: 'POST', url: '/api/sharing/events', headers: HOST, payload: event });
    expect(off.statusCode).toBe(204);
    expect(fs.existsSync(path.join(dataDir, 'sharing-queue.json'))).toBe(false);

    service.setOn(true);
    const on = await app.inject({ method: 'POST', url: '/api/sharing/events', headers: HOST, payload: event });
    expect(on.statusCode).toBe(204);
    await service.flush();
    const queued = JSON.parse(fs.readFileSync(path.join(dataDir, 'sharing-queue.json'), 'utf8'));
    expect(queued.events).toHaveLength(1);
    expect(queued.events[0]).toMatchObject({ type: 'opportunity-viewed', coin: 'ETH', capitalUsd: 100, fixedApr: 0.57 });

    service.setOn(false);
    expect(fs.existsSync(path.join(dataDir, 'sharing-queue.json'))).toBe(false);
  });
});

describe('switch file', () => {
  const SALT = 'ab'.repeat(32);
  const file = () => path.join(dataDir, 'sharing.json');
  const expectedId = (salt: string) => `arb_${createHash('sha256').update(`terminal:${salt}`).digest('hex').slice(0, 32)}`;

  it('with no file makes a salt, starts Off and writes the file', () => {
    const toggle = new SharingSwitch(dataDir);
    expect(toggle.isOn()).toBe(false);
    const saved = JSON.parse(fs.readFileSync(file(), 'utf8'));
    expect(saved).toEqual({ salt: expect.stringMatching(/^[0-9a-f]{64}$/), on: false, asked: false });
    expect(toggle.terminalId()).toBe(expectedId(saved.salt));
    expect(toggle.terminalId()).toMatch(/^arb_[0-9a-f]{32}$/);
  });

  it('reads an older file that lists wallets as Off and keeps its salt, so the terminal ID is unchanged', () => {
    fs.writeFileSync(file(), JSON.stringify({ salt: SALT, on: [WALLET] }));
    const toggle = new SharingSwitch(dataDir);
    expect(toggle.isOn()).toBe(false);
    expect(toggle.terminalId()).toBe(expectedId(SALT));
  });

  it('reads on: true as On', () => {
    fs.writeFileSync(file(), JSON.stringify({ salt: SALT, on: true }));
    expect(new SharingSwitch(dataDir).isOn()).toBe(true);
  });

  it('keeps a Not now across a restart, and a file saved On counts as asked', () => {
    const toggle = new SharingSwitch(dataDir);
    expect(toggle.wasAsked()).toBe(false);
    toggle.markAsked();
    expect(new SharingSwitch(dataDir).wasAsked()).toBe(true);
    expect(new SharingSwitch(dataDir).isOn()).toBe(false);
    fs.writeFileSync(file(), JSON.stringify({ salt: SALT, on: true }));
    expect(new SharingSwitch(dataDir).wasAsked()).toBe(true);
  });

  it('counts turning Off as asked too', () => {
    const toggle = new SharingSwitch(dataDir);
    toggle.set(false);
    expect(new SharingSwitch(dataDir).wasAsked()).toBe(true);
  });

  it('gives the same terminal ID to every instance on the same data dir', () => {
    const first = new SharingSwitch(dataDir);
    first.set(true);
    expect(new SharingSwitch(dataDir).terminalId()).toBe(first.terminalId());
  });
});

describe('sender', () => {
  it('signs and sends a snapshot and the queued events while On', async () => {
    const api = backend();
    const service = makeService({ fetchImpl: api.fetchImpl });
    service.setOn(true);
    service.record({ id: 'pg-1', at: new Date().toISOString(), type: 'contact-clicked' });
    await service.tick();
    expect(api.calls.map((c) => c.url)).toEqual([
      'https://boros.test/apis/v1/crossex-sharing/snapshots',
      'https://boros.test/apis/v1/crossex-sharing/events',
    ]);
    const [snap, events] = api.calls;
    expect(Object.keys(snap.body).sort()).toEqual(['account', 'agent', 'signature', 'snapshot', 'terminalId', 'timestamp']);
    expect(typeof snap.body.timestamp).toBe('number');
    expect((events.body.events as unknown[]).length).toBe(1);
    expect(service.state().lastSentAt).not.toBeNull();
  });

  it('posts exactly the top-level keys the backend allows, with the types it checks', async () => {
    const api = backend();
    const service = makeService({ fetchImpl: api.fetchImpl });
    service.setOn(true);
    service.record({ id: 'pg-1', at: new Date().toISOString(), type: 'contact-clicked' });
    await service.tick();
    const auth = ['account', 'agent', 'signature', 'timestamp', 'terminalId'];
    const [snap, events] = api.calls;
    expect(Object.keys(snap.body).sort()).toEqual([...auth, 'snapshot'].sort());
    expect(Object.keys(events.body).sort()).toEqual([...auth, 'events'].sort());
    for (const { body } of api.calls) {
      expect(body.terminalId).toMatch(/^arb_[0-9a-f]{32}$/);
      expect(body.account).toMatch(/^0x[0-9a-f]{42}$/i);
      expect(body.agent).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(body.signature).toMatch(/^0x[0-9a-f]+$/i);
      expect(Number.isInteger(body.timestamp)).toBe(true);
    }
    expect(Object.keys(snap.body.snapshot as object).sort()).toEqual(
      ['takenAt', 'app', 'deals', 'perps', 'boros', 'liquidation', 'account', 'balances', 'borosAccounts', 'pnl'].sort(),
    );
    expect(events.body.events).toEqual([
      {
        id: 'pg-1',
        at: expect.any(String),
        type: 'contact-clicked',
        appVersion: null,
        sessionId: expect.stringMatching(/^ss-[0-9a-f-]{36}$/),
        schemaVersion: 2,
      },
    ]);
  });

  const padded = (id: string, bytes: number): SharingEvent =>
    ({ id, at: new Date().toISOString(), type: 'contact-clicked', pad: 'x'.repeat(bytes) }) as unknown as SharingEvent;
  const sentIds = (calls: Sent[]) => calls.filter((c) => c.url.endsWith('/events')).map((c) => (c.body.events as Array<{ id: string }>).map((e) => e.id));

  it('a queue over the byte budget goes out in two posts, each under the backend body limit', async () => {
    const api = backend();
    const service = makeService({ fetchImpl: api.fetchImpl });
    service.setOn(true);
    for (let i = 1; i <= 8; i++) service.record(padded(`pg-${i}`, 15_000));
    await service.tick();
    expect(sentIds(api.calls)).toEqual([['pg-1', 'pg-2', 'pg-3', 'pg-4', 'pg-5'], ['pg-6', 'pg-7', 'pg-8']]);
    for (const c of api.calls) expect(JSON.stringify(c.body).length).toBeLessThan(102_400);
    expect(service.state().lastError).toBeNull();
  });

  it('one bad event among 10 is the only one dropped', async () => {
    const api = backend((call) =>
      call.url.endsWith('/events') && (call.body.events as Array<{ id: string }>).some((e) => e.id === 'pg-7')
        ? { status: 400, body: { message: 'bad event' } }
        : { status: 201, body: { ok: true } },
    );
    const service = makeService({ fetchImpl: api.fetchImpl });
    service.setOn(true);
    for (let i = 1; i <= 10; i++) service.record(padded(`pg-${i}`, 10));
    await service.tick();
    const accepted = api.calls
      .filter((c) => c.url.endsWith('/events') && !(c.body.events as Array<{ id: string }>).some((e) => e.id === 'pg-7'))
      .flatMap((c) => (c.body.events as Array<{ id: string }>).map((e) => e.id));
    expect(accepted.sort()).toEqual(['pg-1', 'pg-10', 'pg-2', 'pg-3', 'pg-4', 'pg-5', 'pg-6', 'pg-8', 'pg-9']);
    expect(sentIds(api.calls).at(-1)).not.toContain('pg-7');
    expect(service.state().lastError?.message).toMatch(/400: bad event/);
    // Halving 10 → 5 → 3 → 2 → 1 tries pg-7 five times, then drops it for good.
    const tries = () => sentIds(api.calls).flat().filter((id) => id === 'pg-7').length;
    expect(tries()).toBe(5);
    await service.tick();
    expect(tries()).toBe(5);
  });

  it('an event over the 16 KB limit is dropped without blocking the rest', async () => {
    const api = backend();
    const service = makeService({ fetchImpl: api.fetchImpl });
    service.setOn(true);
    service.record(padded('pg-1', 10));
    service.record(padded('pg-big', 17_000));
    service.record(padded('pg-3', 10));
    service.record(padded('pg-4', 16_200));
    await service.tick();
    expect(sentIds(api.calls)).toEqual([['pg-1'], ['pg-3', 'pg-4']]);
    expect(service.state().lastError?.message).toMatch(/Dropped a 17 KB event over the 16 KB limit/);
  });

  it('stops sending on "Invalid agent" until the next login', async () => {
    const api = backend(() => ({ status: 401, body: { message: 'Invalid agent' } }));
    const service = makeService({ fetchImpl: api.fetchImpl });
    service.setOn(true);
    await service.tick();
    expect(api.calls).toHaveLength(1);
    expect(service.state().lastError?.message).toMatch(/log in again/);
    await service.tick();
    expect(api.calls).toHaveLength(1);

    login = { wallet: WALLET, root: WALLET, agentPrivateKey: generatePrivateKey() };
    service.loginChanged();
    await service.tick();
    expect(api.calls).toHaveLength(2);
  });

  it('turning Off aborts a send in flight and records nothing', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push(url);
      await held;
      if (init?.signal?.aborted) throw new Error('aborted');
      return { ok: true, status: 201, json: async () => ({ ok: true }) };
    };
    const service = makeService({ fetchImpl });
    service.setOn(true);
    const tick = service.tick();
    while (calls.length === 0) await new Promise((r) => setImmediate(r));
    service.setOn(false);
    release();
    await tick;
    expect(service.state().lastSentAt).toBeNull();
    expect(service.state().lastError).toBeNull();
  });

  it('never sends records made while logged out', async () => {
    const store = new Store(':memory:');
    const api = backend();
    const service = makeService({ store, fetchImpl: api.fetchImpl });
    service.setOn(true);
    await service.tick();
    const now = Date.now();
    const saved = login;
    login = null;
    expect(service.state()).toMatchObject({ on: false, saved: true, locked: 'login' });
    store.alert('error', 'p1', 'while logged out', now + 1);
    login = saved;
    expect(service.state().on).toBe(true);
    store.alert('error', 'p2', 'after login', Date.now() + 5);
    await service.tick();
    const sent = api.calls.filter((c) => c.url.endsWith('/events')).flatMap((c) => c.body.events as Array<Record<string, unknown>>);
    expect(sent.map((e) => e.runId)).toEqual(['p2']);
  });

  it('never sends records made while logged out across a restart', async () => {
    const store = new Store(':memory:');
    const api = backend();
    const first = makeService({ store, fetchImpl: api.fetchImpl });
    first.setOn(true);
    await first.tick();
    first.stop();
    const saved = login;
    login = null;
    const restarted = makeService({ store, fetchImpl: api.fetchImpl });
    expect(restarted.state()).toMatchObject({ on: false, saved: true, locked: 'login' });
    store.alert('error', 'p1', 'while logged out', Date.now() + 1);
    login = saved;
    expect(restarted.state()).toMatchObject({ on: true, locked: null });
    store.alert('error', 'p2', 'after login', Date.now() + 5);
    await restarted.tick();
    const sent = api.calls.filter((c) => c.url.endsWith('/events')).flatMap((c) => c.body.events as Array<Record<string, unknown>>);
    expect(sent.map((e) => e.runId)).toEqual(['p2']);
  });

  it('drops the first wallet\'s unsent events when another wallet logs in, so none go out signed by it', async () => {
    const api = backend();
    const service = makeService({ fetchImpl: api.fetchImpl });
    service.setOn(true);
    service.record({ id: 'pg-a', at: new Date().toISOString(), type: 'contact-clicked' });
    login = { wallet: OTHER_WALLET, root: OTHER_WALLET, agentPrivateKey: generatePrivateKey() };
    service.loginChanged();
    service.record({ id: 'pg-b', at: new Date().toISOString(), type: 'contact-clicked' });
    await service.tick();
    const events = api.calls.filter((c) => c.url.endsWith('/events'));
    expect(events.every((c) => String(c.body.account).toLowerCase().startsWith(OTHER_WALLET))).toBe(true);
    expect(events.flatMap((c) => (c.body.events as Array<{ id: string }>).map((e) => e.id))).toEqual(['pg-b']);
  });

  it('reads alerts past the cursor and masks their text', () => {
    const store = new Store(':memory:');
    const now = Date.now();
    store.alert('warn', null, 'old', now);
    const cursor = baselineCursor({ store }, now);
    store.alert('error', 'p1', 'Gate refused key 0xabcdef0123456789abcdef for account 123456789', now + 1);
    const { events } = diffRecords({ store }, cursor, now + 2);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'alert', level: 'error', runId: 'p1' });
    expect(JSON.stringify(events[0])).not.toMatch(/abcdef0123|123456789/);
  });

  it('names a rebalance alert by its job, like the job\'s other events', () => {
    const now = Date.now();
    const store = new Store(':memory:');
    const cursor = baselineCursor({ store }, now);
    store.alert('error', 'rebalance:mxo3woz6', 'Delever stopped.', now + 1);
    expect(diffRecords({ store }, cursor, now + 2).events).toEqual([expect.objectContaining({ type: 'alert', runId: 'mxo3woz6' })]);
  });

  it('gives the same alert the same id on every read, and two installs\' first alerts different ids', () => {
    const now = Date.now();
    const first = new Store(':memory:');
    const second = new Store(':memory:');
    const firstCursor = baselineCursor({ store: first }, now);
    const secondCursor = baselineCursor({ store: second }, now);
    first.alert('error', 'p1', 'one', now + 1);
    second.alert('error', 'p1', 'one', now + 7);
    const ids = (store: Store, cursor: typeof firstCursor) => diffRecords({ store }, cursor, now + 10).events.map((e) => e.id);
    expect(ids(first, firstCursor)).toHaveLength(1);
    expect(ids(first, firstCursor)).toEqual(ids(first, firstCursor));
    expect(ids(first, firstCursor)[0]).not.toEqual(ids(second, secondCursor)[0]);
  });
});

describe('preview events', () => {
  it('records an open ticket\'s repeated preview once, and a changed one again', async () => {
    const service = makeService();
    service.setOn(true);
    const hook = sharingHook(service);
    const preview = (qty: string) => {
      const req = { method: 'POST', routeOptions: { url: '/api/preview' }, body: { actions: [{ qty, a: { symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY' } }] } };
      const payload = JSON.stringify({ ok: true, data: { previews: [{ symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY', estNotional: 6000 }] } });
      return hook(req as never, { statusCode: 200 } as never, payload);
    };
    for (let i = 0; i < 5; i++) await preview('2');
    await preview('3');
    await service.flush();
    const queued = JSON.parse(fs.readFileSync(path.join(dataDir, 'sharing-queue.json'), 'utf8'));
    expect(queued.events.filter((e: { type: string }) => e.type === 'preview')).toHaveLength(2);
  });

  it('records a Maker + taker ticket once while its maker price follows the book', async () => {
    const service = makeService();
    service.setOn(true);
    const hook = sharingHook(service);
    const preview = (price: string) => {
      const body = { actions: [{ kind: 'open-limit', symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY', qty: '2', price, tif: 'POC', pairRole: 'maker' }] };
      const req = { method: 'POST', routeOptions: { url: '/api/preview' }, body };
      const payload = JSON.stringify({ ok: true, data: { previews: [{ symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY', estNotional: 6000 }] } });
      return hook(req as never, { statusCode: 200 } as never, payload);
    };
    for (let i = 0; i < 20; i++) await preview(String(3000 + i * 0.1));
    await service.flush();
    const queued = JSON.parse(fs.readFileSync(path.join(dataDir, 'sharing-queue.json'), 'utf8'));
    expect(queued.events.filter((e: { type: string }) => e.type === 'preview')).toHaveLength(1);
  });
});

/** A book of `n` perps, notional $1,000 to $n,000, each row about 300 bytes. */
const bigBook = (n: number): Snapshot => ({
  ...emptySnapshot(),
  perps: Array.from({ length: n }, (_, i) => ({
    symbol: `GATE_FUTURE_C${i}_USDT`,
    coin: `C${i}`,
    venue: 'GATE',
    side: 'short' as const,
    qty: 1.234567,
    notionalUsd: (i + 1) * 1_000,
    entryPrice: 3012.45,
    markPrice: 3020.11,
    leverage: 10,
    initialMarginUsd: 301.2,
    maintenanceMarginUsd: 15.06,
    upnlUsd: -7.66, takenPnlUsd: 0,
    fundingUsd: 1.23,
    feesUsd: 0.9,
    openedAt: '2026-12-01T00:00:00.000Z',
  })),
});

describe('snapshot over the budget', () => {
  it('keeps a book under the budget whole', () => {
    const fitted = fitSnapshot(bigBook(50));
    expect(fitted).toMatchObject({ kept: 50, total: 50 });
  });

  it('leaves out the smallest positions until the snapshot fits', () => {
    const fitted = fitSnapshot(bigBook(400));
    expect(fitted.bytes).toBeGreaterThan(SNAPSHOT_BUDGET_BYTES);
    expect(fitted.kept).toBeLessThan(400);
    expect(Buffer.byteLength(JSON.stringify(fitted.snapshot))).toBeLessThanOrEqual(SNAPSHOT_BUDGET_BYTES);
    const kept = fitted.snapshot.perps!.map((p) => p.notionalUsd ?? 0);
    expect(Math.min(...kept)).toBe((400 - fitted.kept + 1) * 1_000);
    expect(fitted.snapshot.perps).toHaveLength(fitted.kept);
  });

  it('sends the largest positions and reports the trim once while it does not change', async () => {
    const api = backend();
    // The second read keeps one row more, as a price change shortens the rows.
    const books = [bigBook(400), { ...bigBook(400), perps: bigBook(400).perps!.map((p) => ({ ...p, qty: 1 })) }];
    const service = makeService({ fetchImpl: api.fetchImpl, readSnapshot: async () => books.shift() ?? bigBook(400) });
    service.setOn(true);
    await service.tick();
    await service.tick();
    const snapshots = api.calls.filter((c) => c.url.endsWith('/snapshots'));
    expect(snapshots).toHaveLength(2);
    expect(JSON.stringify(snapshots[0].body).length).toBeLessThan(100 * 1024);
    const trims = api.calls
      .filter((c) => c.url.endsWith('/events'))
      .flatMap((c) => c.body.events as Array<Record<string, unknown>>)
      .filter((e) => e.reasonCode === 'snapshot-trimmed');
    expect(trims).toHaveLength(1);
    expect(trims[0]).toMatchObject({ type: 'error', source: 'terminal' });
    expect(trims[0].reason).toMatch(/^Snapshot of \d+ KB is over the 90 KB budget: sent the \d+ largest of 400 positions\.$/);
  });
});

describe('send failures', () => {
  it('still sends events when the snapshot is over the backend body limit', async () => {
    const api = backend((call) => (call.url.endsWith('/snapshots') ? { status: 413, body: { message: 'request entity too large' } } : { status: 201, body: { ok: true } }));
    const service = makeService({ fetchImpl: api.fetchImpl });
    service.setOn(true);
    await service.tick();
    service.record({ id: 'pg-1', at: new Date().toISOString(), type: 'contact-clicked' });
    await service.tick();
    const events = api.calls.filter((c) => c.url.endsWith('/events'));
    expect(events.flatMap((c) => (c.body.events as Array<{ id: string }>).map((e) => e.id))).toContain('pg-1');
  });

  it('asks Boros nothing while Off', async () => {
    let asks = 0;
    const service = makeService({ checkLogin: async () => { asks++; return true; } });
    await service.tick();
    await service.tick();
    expect(asks).toBe(0);
  });
});

describe('backend formats', () => {
  it('sends page venues in upper case and refuses a spread name', () => {
    const viewed = pageEvent(parsePageEvent({ type: 'opportunity-viewed', coin: 'ETH', longVenue: 'Hyperliquid', shortVenue: 'OKX', maturity: null }), 0);
    expect(viewed).toMatchObject({ longVenue: 'HYPERLIQUID', shortVenue: 'OKX', maturity: null });
    expect(() => parsePageEvent({ type: 'opportunity-viewed', coin: 'ETH', longVenue: 'HL-GATE', shortVenue: 'OKX' })).toThrow(/longVenue/);
  });

  it('names a Boros leg by venue key, and a spread leg by its venue pair', () => {
    const estimate = { legs: [{ marketId: 101, venue: 'Hyperliquid', base: 'ETH' }, { marketId: 205, venue: 'HL-GATE', base: 'ETH' }] };
    const body = { intent: 'open', legs: [{ marketId: 101, direction: 'short' }, { marketId: 205, direction: 'long' }] };
    const event = borosEvent('pair', body, {}, 200, { data: { estimate, result: {} } }, 0);
    expect(event).toMatchObject({ status: 'done', legs: [{ venue: 'HYPERLIQUID', marketId: 101 }, { venue: 'HL-GATE', marketId: 205 }] });
  });

  it('hashes an id the backend would refuse, the same way each time', () => {
    expect(wireId('pr-m4x9k2-s1-2-done-1796718000000')).toBe('pr-m4x9k2-s1-2-done-1796718000000');
    const long = `rb-${'x'.repeat(70)}-done`;
    expect(wireId(long)).toMatch(/^h-[0-9a-f]{40}$/);
    expect(wireId(long)).toBe(wireId(long));
    expect(wireId('tf-a b-done')).toMatch(/^h-[0-9a-f]{40}$/);
    expect(wireVenue(' gate ')).toBe('GATE');
    expect(wireVenue('')).toBeNull();
  });
});

describe('snapshot allow-list', () => {
  const SECRETS = ['AKIA-SECRET-KEY-VALUE-1', 'gate-secret-value', '77665544', 'acct-998877', '0x' + 'ab'.repeat(32)];

  const position = {
    symbol: 'HYPERLIQUID_FUTURE_ETH_USDC',
    positionSide: 'LONG',
    positionQty: '10',
    positionValue: '30000',
    entryPrice: '2990',
    markPrice: '3000',
    leverage: '20',
    upnl: '100',
    upnlRate: '0.003',
    fundingFee: '1',
    fee: '2',
    initialMargin: '1500',
    maintenanceMargin: '300',
    maxLeverage: '25',
    apiKey: SECRETS[0],
    secret: SECRETS[1],
    uid: SECRETS[2],
    accountId: SECRETS[3],
  } as unknown as CrossexPosition;

  const account = {
    marginBalance: '50000',
    availableMargin: '40000',
    initialMargin: '1500',
    maintenanceMargin: '300',
    initialMarginRate: '0.03',
    maintenanceMarginRate: '0.006',
    accountMode: 'CROSS_EXCHANGE',
    positionMode: 'SINGLE',
    uid: SECRETS[2],
    userId: SECRETS[2],
    apiKey: SECRETS[0],
    assets: [
      { coin: 'USDC', exchangeType: 'HYPERLIQUID', balance: '1000', equity: '1100', availableBalance: '900', upnl: '100', liability: '0', accountId: SECRETS[3], secret: SECRETS[1] },
      { exchangeType: 'CROSSEX', balance: '5' },
    ],
  } as unknown as CrossexAccount;

  const view = {
    sinceSec: 0,
    nowSec: 1_800_000_000,
    defaultSinceSec: null,
    supportedCoins: ['ETH'],
    earliestSec: null,
    coverage: { settlementsFromSec: 0, perpClosedFromSec: 0, borosTxnsComplete: true, backfilling: false },
    interest: { paidUsd: 0, byCoin: {}, coversFromSec: 0, available: true },
    convertLoss: { lossUsd: 0, count: 0, coversFromSec: 0, available: true },
    warnings: [],
    agentPrivateKey: SECRETS[4],
    borosMargin: [
      { tokenId: 1, collateral: 'WETH', isCross: true, healthFactor: 2.5, availableToken: 1, equityToken: 2, availableUsd: 3000, equityUsd: 6000, maintMarginUsd: 900, agentKey: SECRETS[4] },
    ],
    assets: [
      {
        base: 'ETH',
        supported: true,
        priceUsd: 3000,
        earliestSec: null,
        perpClosed: [],
        borosHistory: [],
        perpOpen: [
          { symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', venue: 'HYPERLIQUID', side: 'LONG', qty: 10, notionalUsd: 30000, entryPrice: 2990, markPrice: 3000, leverage: 20, upnlUsd: 100, fundingUsd: 5, feesUsd: 2, imUsd: 1500, openedAt: 1_790_000_000, fundingApr7d: null, quoteTwin: false, held: null, uid: SECRETS[2] },
        ],
        borosOpen: [
          { marketId: 101, venue: 'HYPERLIQUID', spreadVenues: null, maturity: 1_798_156_800, collateral: 'WETH', side: 'SHORT', sizeToken: 10, notionalUsd: 30000, entryApr: 0.06, markApr: 0.061, floatingApr: 0.05, liquidationApr: 0.2, suggestedLiquidationApr: 0.15, toSuggestedUsd: 0, toSuggestedToken: 0, marginMode: 'cross', settleUsd: 0, mtmUsd: 0, imUsd: 900, settleFeeApr: 0.001, apiKey: SECRETS[0] },
        ],
      },
    ],
  } as unknown as AssetViewOut;

  const ALLOWED = new Set([
    // top level
    'takenAt', 'app', 'deals', 'perps', 'boros', 'liquidation', 'account', 'balances', 'borosAccounts', 'pnl',
    // app
    'version', 'platform', 'osRelease', 'uptimeSec', 'updateAvailable', 'latestVersion',
    // deals
    'coin', 'longVenue', 'shortVenue', 'notionalUsd', 'maturity', 'fixedApr', 'symbol', 'qty', 'marketId', 'size', 'entryApr',
    // perps
    'venue', 'side', 'entryPrice', 'markPrice', 'leverage', 'initialMarginUsd', 'maintenanceMarginUsd', 'upnlUsd', 'takenPnlUsd', 'fundingUsd', 'feesUsd', 'openedAt',
    // boros
    'venues', 'collateral', 'markApr', 'liquidationApr', 'suggestedLiquidationApr', 'marginMode',
    // liquidation
    'known', 'down', 'up', 'price', 'move',
    // account and balances
    'equityUsd', 'availableMarginUsd', 'cash', 'equity', 'upnl', 'borrowed',
    // borosAccounts
    'available', 'healthFactor',
    // pnl
    'unrealisedUsd', 'realisedUsd', 'since',
  ]);

  const keysOf = (value: unknown, out = new Set<string>()): Set<string> => {
    if (Array.isArray(value)) value.forEach((v) => keysOf(v, out));
    else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        out.add(k);
        keysOf(v, out);
      }
    }
    return out;
  };

  it('carries only allow-listed fields, whatever extra keys a venue sends', () => {
    const snapshot = buildSnapshot({
      now: Date.now(),
      app: { version: '1.9.0', platform: 'darwin', osRelease: '27.2.0', uptimeSec: 1, updateAvailable: null, latestVersion: null },
      account,
      positions: [position],
      tiers: {},
      view,
      exclusions: {},
      rebate: null,
    });
    const json = JSON.stringify(snapshot);
    for (const secret of SECRETS) expect(json).not.toContain(secret);
    const extra = [...keysOf(snapshot)].filter((k) => !ALLOWED.has(k));
    expect(extra).toEqual([]);
    expect(snapshot.perps?.[0]).toMatchObject({ symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', side: 'long', qty: 10, fundingUsd: 5 });
    expect(snapshot.boros?.[0]).toMatchObject({ marketId: 101, side: 'short', venues: ['HYPERLIQUID'] });
    // A row with no coin names nothing, and the backend would refuse the whole snapshot for it.
    expect(snapshot.balances).toEqual([{ coin: 'USDC', venue: 'HYPERLIQUID', cash: 1000, equity: 1100, upnl: 100, borrowed: 0 }]);
  });

  it('ignores a hedge mark on a long, as the page does', () => {
    const app = { version: '1.9.0', platform: 'darwin', osRelease: '27.2.0', uptimeSec: 1, updateAvailable: null, latestVersion: null };
    const long = view.assets[0].perpOpen[0];
    const short = { ...long, symbol: 'GATE_FUTURE_ETH_USDT', venue: 'GATE', side: 'SHORT' };
    const yu = view.assets[0].borosOpen[0];
    const borosOpen = [{ ...yu, side: 'LONG' }, { ...yu, marketId: 102, venue: 'GATE', side: 'SHORT' }];
    const twoLegs = { ...view, assets: [{ ...view.assets[0], perpOpen: [long, short], borosOpen }] } as unknown as AssetViewOut;
    const dealsWith = (exclusions: Parameters<typeof buildSnapshot>[0]['exclusions']) =>
      buildSnapshot({ now: Date.now(), app, account, positions: [position], tiers: {}, view: twoLegs, exclusions, rebate: null }).deals;
    const plain = dealsWith({});
    expect(plain?.length).toBeGreaterThan(0);
    expect(dealsWith({ 'perp:HYPERLIQUID_FUTURE_ETH_USDC': { qty: 10, at: 2990 } })).toEqual(plain);
    expect(dealsWith({ 'perp:GATE_FUTURE_ETH_USDT': { qty: 10, at: 2990 } })).not.toEqual(plain);
  });

  describe('PnL already taken', () => {
    const SINCE = 1_792_044_289;
    const HL = 'HYPERLIQUID_FUTURE_ETH_USDC';
    const GATE = 'GATE_FUTURE_ETH_USDT';
    const openLeg = { ...view.assets[0].perpOpen[0], qty: 66, markPrice: 1386.19 };
    const hlShort = { ...openLeg, symbol: HL, side: 'SHORT', entryPrice: 1769.2, upnlUsd: 25_280, fundingUsd: 40, feesUsd: 25, held: { sinceSec: SINCE, bookedUsd: 45_618 } };
    const gateLong = { ...openLeg, symbol: GATE, venue: 'GATE', side: 'LONG', entryPrice: 2460.4, upnlUsd: -70_898, fundingUsd: 0, feesUsd: 30, held: { sinceSec: SINCE, bookedUsd: 0 } };
    // 50,000 of an older trade on the same perp, next to the 45,618 of the position held now.
    const hlClosed = { symbol: HL, venue: 'HYPERLIQUID', closedPnlUsd: 95_618, fundingUsd: 3, feesUsd: 10, count: 2, lastClosedAt: SINCE + 60, rows: [] };
    const bookOf = (over: object = {}, held: object = {}) =>
      ({
        ...view,
        sinceSec: SINCE,
        interest: { ...view.interest, paidUsd: 1_200 },
        convertLoss: { ...view.convertLoss, lossUsd: 500 },
        assets: [{ ...view.assets[0], perpOpen: [gateLong, { ...hlShort, ...held }], perpClosed: [hlClosed] }],
        ...over,
      }) as unknown as AssetViewOut;
    const rowOf = (symbol: string, side: string, upnl: string) => ({ symbol, positionSide: side, positionQty: '66', markPrice: '1386.19', upnl }) as unknown as CrossexPosition;
    const snapshotOf = (v: AssetViewOut | null) =>
      buildSnapshot({
        now: (SINCE + 86_400) * 1000,
        app: { version: '1.8.1', platform: 'darwin', osRelease: '27.2.0', uptimeSec: 1, updateAvailable: null, latestVersion: null },
        account: null,
        positions: [rowOf(GATE, 'LONG', '-70898'), rowOf(HL, 'SHORT', '25280')],
        tiers: {},
        view: v,
        exclusions: {},
        rebate: null,
      });

    it('carries what each open perp took, without an older trade on the same perp', () => {
      const { perps } = snapshotOf(bookOf());
      expect(perps?.map((p) => p.takenPnlUsd)).toEqual([0, 45_618]);
      expect(perps?.reduce((sum, p) => sum + (p.upnlUsd ?? 0) + (p.takenPnlUsd ?? 0), 0)).toBe(0);
    });

    it('leaves an unread amount null, never zero', () => {
      expect(snapshotOf(bookOf({}, { held: null })).perps?.[1].takenPnlUsd).toBeNull();
      expect(snapshotOf(null).perps?.[1].takenPnlUsd).toBeNull();
    });

    it('totals everything but uPnL, less interest and Convert loss', () => {
      // 95,618 + 3 - 10 closed, 40 - 55 open funding and fees, then 1,200 interest and 500 Convert loss.
      const { pnl } = snapshotOf(bookOf());
      expect(pnl.realisedUsd).toBeCloseTo(93_896, 6);
      expect(pnl.since).toBe(new Date(SINCE * 1000).toISOString());
      expect(snapshotOf(bookOf({ sinceSec: 0 })).pnl).toMatchObject({ realisedUsd: expect.any(Number), since: null });
    });

    it.each([
      ['a warning that rows were left out', { warnings: ['2 Boros history row(s) reference a market that is no longer listed'] }],
      ['unread interest', { interest: { ...view.interest, available: false } }],
      ['capped interest', { interest: { ...view.interest, coversFromSec: SINCE + 500 } }],
      ['unread Convert loss', { convertLoss: { ...view.convertLoss, available: false } }],
      ['a capped closed-position read', { coverage: { ...view.coverage, perpClosedFromSec: SINCE + 500 } }],
      ['a capped settlement read', { coverage: { ...view.coverage, settlementsFromSec: SINCE + 500 } }],
      ['missing Boros fills', { coverage: { ...view.coverage, borosTxnsComplete: false } }],
      ['a history still loading', { coverage: { ...view.coverage, backfilling: true } }],
    ])('gives no total on %s', (_name, over) => {
      expect(snapshotOf(bookOf(over)).pnl).toMatchObject({ realisedUsd: null, since: null });
    });
  });

  it('waits for a slow Positions read longer than for the other reads', async () => {
    vi.useFakeTimers();
    try {
      const after = <T,>(ms: number, value: T) => () => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
      const read = createSnapshotReader({
        app: () => ({ version: '1.9.0', platform: 'darwin', osRelease: '27.2.0', uptimeSec: 1, updateAvailable: null, latestVersion: null }),
        readAccount: after(70_000, { value: account, readAt: 0 }),
        readPositions: async () => ({ value: [position], readAt: 0 }),
        readTiers: async () => ({}),
        readView: after(70_000, view),
        readExclusions: () => ({}),
        readRebate: async () => null,
        now: Date.now,
      });
      const scheduled = read(WALLET);
      const chat = read(WALLET, CHAT_VIEW_TIMEOUT_MS);
      await vi.advanceTimersByTimeAsync(VIEW_TIMEOUT_MS);
      const [sent, asked] = await Promise.all([scheduled, chat]);
      expect(sent.boros).not.toBeNull();
      expect(sent.account).toBeNull();
      expect(asked.boros).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('masks long hex, long mixed runs and long numbers in free text', () => {
    const text = maskFreeText(`key 0x${'a1'.repeat(10)} token Ab12Cd34Ef56Gh78Ij90Kl12Mn uid 1234567 qty 12.5`);
    expect(text).toBe('key [masked] token [masked] uid [masked] qty 12.5');
    expect(maskFreeText('x'.repeat(400))).toHaveLength(300);
  });
});

describe('chat route', () => {
  it('refuses while Off', async () => {
    const upstream = chatUpstream();
    const app = chatApp(makeService(), upstream.chatFetch);
    const res = await app.inject({ method: 'POST', url: '/api/chat', headers: HOST, payload: { question: 'hi', history: [] } });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatchObject({ category: 'validation', message: 'Turn on data sharing first.' });
    const vote = await app.inject({ method: 'POST', url: '/api/chat/vote', headers: HOST, payload: { requestId: 'r1', kind: 'upvote' } });
    expect(vote.statusCode).toBe(403);
    expect(upstream.calls).toHaveLength(0);
  });

  it('asks for a login while On and logged out', async () => {
    const upstream = chatUpstream();
    const service = makeService();
    service.setOn(true);
    login = null;
    const res = await chatApp(service, upstream.chatFetch).inject({
      method: 'POST',
      url: '/api/chat',
      headers: HOST,
      payload: { question: 'hi', history: [] },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatchObject({ category: 'validation', message: 'Log in to Boros first.' });
    expect(upstream.calls).toHaveLength(0);
  });

  it('chat history holds only the conversation', async () => {
    const service = makeService();
    service.setOn(true);
    const upstream = chatUpstream();
    const app = chatApp(service, upstream.chatFetch);
    const chat = app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: HOST,
      payload: {
        question: 'What is my liquidation price?',
        history: [
          { author: 'user', content: 'hello', at: 1 },
          { author: 'bot', content: 'Hi, ask me about your book.', at: 2 },
        ],
      },
    });
    await upstream.started;
    upstream.push(frame({ type: 'start', request_id: 'r1' }));
    upstream.push(frame({ type: 'text', round: 1, content: 'Hello' }));
    upstream.push(frame(SUMMARY));
    const res = await chat;
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/event-stream/);
    expect(res.body).toContain('"type":"text"');
    expect(res.body).toContain('"type":"summary"');
    expect(errorFrames(res.body)).toEqual([]);

    const { url, body } = upstream.calls[0];
    expect(url).toBe(CHAT_STREAM_URL);
    expect(url).toContain('/chat-bot/arbitrage_tool/stream');
    expect(body.platform).toBe('arbitrage_tool');
    expect(body.question).toEqual([{ type: 'text', content: 'What is my liquidation price?' }]);
    expect(body.message_history).toEqual([
      { author: 'user', is_bot: false, content: 'hello', timestamp: new Date(1).toISOString() },
      { author: 'bot', is_bot: true, content: 'Hi, ask me about your book.', timestamp: new Date(2).toISOString() },
    ]);
    expect(String(body.user_id)).not.toContain(WALLET.slice(2, 12));
  });

  it('sends the terminal ID as the chat user_id, the same for every wallet, and the wallet logged in now', async () => {
    const api = backend();
    const service = makeService({ fetchImpl: api.fetchImpl });
    service.setOn(true);
    await service.tick();
    const terminalId = api.calls[0].body.terminalId;
    const ask = async () => {
      const upstream = chatUpstream(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(frame(SUMMARY));
                c.close();
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
      );
      const res = await chatApp(service, upstream.chatFetch).inject({ method: 'POST', url: '/api/chat', headers: HOST, payload: { question: 'hi', history: [] } });
      expect(res.statusCode).toBe(200);
      return upstream.calls[0].body;
    };
    expect(await ask()).toMatchObject({ user_id: terminalId, connected_wallet: WALLET });
    login = { wallet: OTHER_WALLET, root: OTHER_WALLET, agentPrivateKey: generatePrivateKey() };
    service.loginChanged();
    expect(await ask()).toMatchObject({ user_id: terminalId, connected_wallet: OTHER_WALLET });
  });

  it('ends a running answer with an error frame when sharing is turned Off', async () => {
    const service = makeService();
    service.setOn(true);
    const upstream = chatUpstream();
    const app = chatApp(service, upstream.chatFetch);
    const chat = app.inject({ method: 'POST', url: '/api/chat', headers: HOST, payload: { question: 'hi', history: [] } });
    await upstream.started;
    upstream.push(frame({ type: 'text', round: 1, content: 'Hel' }));
    const off = await app.inject({ method: 'PUT', url: '/api/sharing', headers: HOST, payload: { on: false } });
    expect(off.json().data.on).toBe(false);
    const res = await chat;
    const errors = errorFrames(res.body);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/Data sharing is off/);
  });

  it('times out a stalled stream', async () => {
    const service = makeService();
    service.setOn(true);
    const upstream = chatUpstream();
    const app = chatApp(service, upstream.chatFetch, { idleMs: 50 });
    const res = await app.inject({ method: 'POST', url: '/api/chat', headers: HOST, payload: { question: 'hi', history: [] } });
    expect(errorFrames(res.body)).toEqual([{ type: 'error', category: 'network', message: 'The answer stopped coming. Ask again.' }]);
  });

  it('gives an error frame when the stream ends without a summary', async () => {
    const service = makeService();
    service.setOn(true);
    const upstream = chatUpstream();
    const app = chatApp(service, upstream.chatFetch);
    const chat = app.inject({ method: 'POST', url: '/api/chat', headers: HOST, payload: { question: 'hi', history: [] } });
    await upstream.started;
    upstream.push(frame({ type: 'text', round: 1, content: 'Hel' }));
    upstream.end();
    const res = await chat;
    expect(res.body).toContain('"type":"text"');
    expect(errorFrames(res.body)).toEqual([{ type: 'error', category: 'network', message: 'The answer ended early. Ask again.' }]);
  });

  it('a connection dropped mid-answer gives an error frame and leaves no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const service = makeService();
      service.setOn(true);
      let ctl!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start: (c) => { ctl = c; } });
      const upstream = chatUpstream(() => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
      const app = chatApp(service, upstream.chatFetch);
      const chat = app.inject({ method: 'POST', url: '/api/chat', headers: HOST, payload: { question: 'hi', history: [] } });
      await upstream.started;
      ctl.enqueue(frame({ type: 'text', round: 1, content: 'Hel' }));
      ctl.error(new Error('ECONNRESET'));
      const res = await chat;
      await new Promise((r) => setTimeout(r, 20));
      expect(errorFrames(res.body)).toEqual([{ type: 'error', category: 'network', message: 'The answer stopped coming. Ask again.' }]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('turns an upstream 429 into an error frame with retryAfterSec', async () => {
    const service = makeService();
    service.setOn(true);
    const withHeader = chatApp(service, chatUpstream(() => new Response('', { status: 429, headers: { 'retry-after': '30' } })).chatFetch);
    const a = await withHeader.inject({ method: 'POST', url: '/api/chat', headers: HOST, payload: { question: 'hi', history: [] } });
    expect(errorFrames(a.body)).toEqual([expect.objectContaining({ category: 'rate_limited', retryAfterSec: 30 })]);

    const without = chatApp(service, chatUpstream(() => new Response('', { status: 429 })).chatFetch);
    const b = await without.inject({ method: 'POST', url: '/api/chat', headers: HOST, payload: { question: 'hi', history: [] } });
    expect(errorFrames(b.body)).toEqual([expect.objectContaining({ category: 'rate_limited', retryAfterSec: 60 })]);
  });
});

describe('Ask AI request body', () => {
  const NOW = Date.parse('2026-12-17T08:00:00.000Z');
  const APP = { version: '1.8.2', platform: 'darwin', osRelease: '27.2.0', uptimeSec: 1, updateAvailable: null, latestVersion: null };
  const FRESH: SnapshotReads = {
    account: NOW, positions: NOW, closedPositions: NOW, borosMarkets: NOW, borosCollaterals: NOW, borosLeftOut: 0,
    interest: NOW, convertLoss: NOW, fundingWindow: NOW, feesWindow: NOW,
  };
  const IDS = { userId: 'arb_test', wallet: WALLET };
  const ASK = { question: 'How many perps do I hold?', history: [] };
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  const down = async (): Promise<never> => {
    throw new Error('down');
  };
  const rateLimited = () => ({ response: { status: 429, data: { label: 'TOO_MANY_REQUESTS' } } });

  const accountOf = (snapshot: Snapshot | null, reads: Partial<SnapshotReads> = {}): ChatAccount => ({
    snapshot,
    reads: { ...FRESH, ...reads },
    readAt: NOW,
    appVersion: '1.8.2',
  });
  const contextOf = (body: object): ChatClientContext => (body as { client_context: ChatClientContext }).client_context;

  const readerWith = (over: Partial<SnapshotSources>) =>
    createSnapshotReader({
      app: () => APP,
      readAccount: down,
      readPositions: down,
      readTiers: async () => ({}),
      readView: down,
      readExclusions: () => ({}),
      readRebate: async () => null,
      now: Date.now,
      ...over,
    });

  const pairBook = (n = 60): Snapshot => {
    const ids = Array.from({ length: n }, (_, i) => i);
    const usd = (i: number) => 70_000 + i * 1_000;
    const coin = (i: number) => `C${i}`;
    const perp = (i: number, venue: string, side: 'long' | 'short') => ({
      symbol: `${venue}_FUTURE_${coin(i)}_USDT`, coin: coin(i), venue, side, qty: 23.4567, notionalUsd: usd(i),
      entryPrice: 3012.35, markPrice: 3001.23, leverage: 10, initialMarginUsd: usd(i) / 10, maintenanceMarginUsd: usd(i) / 20,
      upnlUsd: 12.3457, takenPnlUsd: 0, fundingUsd: 5.67891, feesUsd: 1.23457, openedAt: '2026-12-01T00:00:00.000Z',
    });
    return {
      ...emptySnapshot(),
      deals: ids.map((i) => ({
        coin: coin(i), longVenue: 'GATE', shortVenue: 'HYPERLIQUID', notionalUsd: usd(i), maturity: 1_800_000_000, fixedApr: 0.054321,
        perps: [
          { symbol: `GATE_FUTURE_${coin(i)}_USDT`, qty: 23.4567, notionalUsd: usd(i) },
          { symbol: `HYPERLIQUID_FUTURE_${coin(i)}_USDT`, qty: 23.4567, notionalUsd: usd(i) },
        ],
        boros: [{ marketId: 100 + i, size: 23.4567, notionalUsd: usd(i), entryApr: 0.071234 }],
      })),
      perps: ids.flatMap((i) => [perp(i, 'GATE', 'long'), perp(i, 'HYPERLIQUID', 'short')]),
      boros: ids.map((i) => ({
        marketId: 100 + i, coin: coin(i), venues: ['GATE', 'HYPERLIQUID'], side: 'short' as const, maturity: 1_800_000_000, collateral: 'USDT', size: 23.4567,
        notionalUsd: usd(i), entryApr: 0.071234, markApr: 0.069876, liquidationApr: 0.312345, suggestedLiquidationApr: 0.25, marginMode: 'cross' as const, initialMarginUsd: 1234.56,
      })),
      liquidation: ids.map((i) => ({ coin: coin(i), known: true, down: { price: 2100.5, move: -0.3, venue: 'GATE' }, up: { price: 4200.5, move: 0.4, venue: 'HYPERLIQUID' } })),
      account: { equityUsd: 6_000_000, availableMarginUsd: 4_000_000, initialMarginUsd: 600_000, maintenanceMarginUsd: 300_000 },
      balances: [
        { coin: 'USDT', venue: 'GATE', cash: 2_000_000, equity: 2_000_000, upnl: 0, borrowed: 0 },
        { coin: 'ZZZ', venue: 'GATE', cash: 0.5, equity: 0.5, upnl: 0, borrowed: 0 },
        ...ids.map((i) => ({ coin: coin(i), venue: 'GATE', cash: 1 + i, equity: 1 + i, upnl: 0.1, borrowed: 0 })),
      ],
      borosAccounts: [
        { collateral: 'USDT', marketId: null, equity: 500_000, available: 200_000, equityUsd: 500_000, maintenanceMarginUsd: 50_000, healthFactor: 10 },
        { collateral: 'BTC', marketId: null, equity: 0.5, available: 0.2, equityUsd: 45_000, maintenanceMarginUsd: 5_000, healthFactor: 9 },
      ],
      pnl: { unrealisedUsd: 740.5, realisedUsd: 12_345.5, since: null },
    } as Snapshot;
  };

  async function askRoute(service: SharingService, payload: object = { question: 'hi', history: [] }) {
    const upstream = chatUpstream(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(frame(SUMMARY));
              c.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const res = await chatApp(service, upstream.chatFetch).inject({ method: 'POST', url: '/api/chat', headers: HOST, payload });
    return { res, body: upstream.calls[0]?.body as Record<string, unknown>, calls: upstream.calls.length };
  }

  it('chat sends client_context v1', async () => {
    const service = makeService({ appVersion: '1.8.2' });
    service.setOn(true);
    const { res, body } = await askRoute(service);
    expect(res.statusCode).toBe(200);
    const context = body.client_context as Record<string, unknown>;
    expect(Object.keys(context).sort()).toEqual(['app_version', 'omitted', 'read_at', 'schema_version', 'snapshot', 'stale']);
    expect(context).toMatchObject({ schema_version: 1, app_version: '1.8.2', omitted: {}, stale: {} });
  });

  it('chat sends no instructions', async () => {
    const service = makeService({ appVersion: '1.8.2', readSnapshot: async () => pairBook(3) });
    service.setOn(true);
    const { body } = await askRoute(service, { question: 'hi', history: [{ author: 'user', content: 'hello', at: 1 }], conversationId: 'c-1' });
    expect(Object.keys(body).sort()).toEqual(['client_context', 'connected_wallet', 'conversation_id', 'message_history', 'mode', 'platform', 'question', 'user_id']);
    const strings: string[] = [];
    JSON.stringify(body.client_context, (_k, v: unknown) => (typeof v === 'string' ? (strings.push(v), v) : v));
    expect(strings.length).toBeGreaterThan(0);
    for (const s of strings) expect(s.length).toBeLessThanOrEqual(48);
    expect(JSON.stringify(body)).not.toMatch(/instruction|Answer in plain words|not instructions/i);
    expect(body.message_history).toEqual([{ author: 'user', is_bot: false, content: 'hello', timestamp: new Date(1).toISOString() }]);
  });

  it('chat names the Boros wallet at the top level', async () => {
    const service = makeService();
    service.setOn(true);
    const { body } = await askRoute(service);
    expect(body.connected_wallet).toBe(WALLET);
    expect(JSON.stringify(body.client_context)).not.toContain(WALLET);
  });

  it('read_at is when the question arrived', async () => {
    let readStarted = 0;
    const service = makeService({
      readSnapshot: async () => {
        readStarted = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 60));
        return emptySnapshot();
      },
    });
    service.setOn(true);
    const before = Date.now();
    const { body } = await askRoute(service);
    const readAt = Date.parse((body.client_context as { read_at: string }).read_at);
    expect(readAt).toBeGreaterThanOrEqual(before);
    expect(readAt).toBeLessThanOrEqual(readStarted);
  });

  it('fits client_context to 45,000 bytes', () => {
    const book = pairBook();
    expect(bytes(book)).toBeGreaterThan(CHAT_CONTEXT_BUDGET_BYTES);
    const context = contextOf(chatUpstreamBody(ASK, accountOf(book), IDS));
    expect(bytes(context)).toBeLessThanOrEqual(CHAT_CONTEXT_BUDGET_BYTES);
    expect(context.snapshot!.perps!.length).toBeGreaterThan(0);
  });

  it('leaves out the smallest rows first', () => {
    const book = pairBook();
    const sent = contextOf(chatUpstreamBody(ASK, accountOf(book), IDS)).snapshot!;
    const notionals = (s: Pick<ChatClientContext['snapshot'] & object, 'deals' | 'perps' | 'boros'>) =>
      [...(s.deals ?? []), ...(s.perps ?? []), ...(s.boros ?? [])].map((r) => r.notionalUsd ?? 0);
    const kept = notionals(sent);
    const left = notionals(book).sort((a, b) => a - b).slice(0, notionals(book).length - kept.length);
    expect(left.length).toBeGreaterThan(0);
    expect(Math.min(...kept)).toBeGreaterThanOrEqual(Math.max(...left));
    expect(sent.balances).toEqual(book.balances);
    expect(sent.borosAccounts).toEqual(book.borosAccounts);

    const noPositions = bytes({ ...book, deals: [], perps: [], boros: [] });
    const tight = chatClientContext(accountOf(book), noPositions - 600);
    expect(tight.snapshot).toMatchObject({ deals: null, perps: null, boros: null });
    const balances = tight.snapshot!.balances!.map((b) => b.coin);
    expect(balances.length).toBeLessThan(book.balances!.length);
    expect(balances).toContain('USDT');
    expect(balances).toContain('ZZZ');
    expect(balances).not.toContain('C0');
    expect(tight.snapshot!.borosAccounts).toEqual(book.borosAccounts);

    const bare = chatClientContext(accountOf(book), 0);
    expect(bare.snapshot!.balances).toBeNull();
    expect(bare.snapshot!.borosAccounts).toBeNull();
  });

  it('omitted counts each cut list', () => {
    const book = pairBook();
    const context = contextOf(chatUpstreamBody(ASK, accountOf(book), IDS));
    const sent = context.snapshot!;
    const lists = ['deals', 'perps', 'boros', 'balances', 'borosAccounts'] as const;
    for (const list of lists) {
      const had = book[list]!.length;
      const has = sent[list]?.length ?? 0;
      if (has < had) expect(context.omitted[list]).toEqual({ kept: has, total: had });
      else expect(context.omitted[list]).toBeUndefined();
    }
    expect(context.omitted.perps).toEqual({ kept: sent.perps!.length, total: 120 });
    expect(Object.keys(context.omitted).sort()).toEqual(['boros', 'deals', 'perps']);
  });

  it('totals cover the rows left out', () => {
    const book = pairBook();
    const context = contextOf(chatUpstreamBody(ASK, accountOf(book), IDS));
    expect(context.omitted.perps).toBeDefined();
    expect(context.snapshot!.pnl).toEqual(book.pnl);
  });

  it('never cuts account, pnl or liquidation', () => {
    const book = pairBook();
    const context = chatClientContext(accountOf(book), 0);
    expect(context.snapshot!.account).toEqual(book.account);
    expect(context.snapshot!.pnl).toEqual(book.pnl);
    expect(context.snapshot!.liquidation).toEqual(book.liquidation);
    for (const section of ['account', 'pnl', 'liquidation'] as const) expect(context.omitted[section]).toBeUndefined();
  });

  it('a list cut to nothing is null, not empty', () => {
    const context = chatClientContext(accountOf(pairBook()), 0);
    expect(context.snapshot!.deals).toBeNull();
    expect(context.omitted.deals).toEqual({ kept: 0, total: 60 });
    expect(context.snapshot!.perps).toBeNull();
    expect(context.omitted.perps).toEqual({ kept: 0, total: 120 });
  });

  it('drops the oldest pairs to stay under 95,000 bytes', () => {
    const history = Array.from({ length: 30 }, (_, i) => [
      { author: 'user' as const, content: `question ${i}`, at: i * 2 },
      { author: 'bot' as const, content: `answer ${i} `.padEnd(4_000, 'x'), at: i * 2 + 1 },
    ]).flat();
    const body = chatUpstreamBody({ question: 'hi', history }, accountOf(pairBook()), IDS) as { message_history: Array<{ content: string; author: string }> };
    expect(bytes(body)).toBeLessThan(CHAT_BODY_BUDGET_BYTES);
    const sent = body.message_history;
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.length).toBeLessThan(history.length);
    expect(sent.length % 2).toBe(0);
    expect(sent[0].author).toBe('user');
    expect(sent.map((h) => h.content)).toEqual(history.slice(history.length - sent.length).map((h) => h.content));
    expect(bytes(contextOf(body))).toBeLessThanOrEqual(CHAT_CONTEXT_BUDGET_BYTES);
    expect(contextOf(body).snapshot!.perps!.length).toBe(contextOf(chatUpstreamBody(ASK, accountOf(pairBook()), IDS)).snapshot!.perps!.length);
  });

  it('counts bytes, not characters', () => {
    const history = Array.from({ length: 20 }, (_, i) => [
      { author: 'user' as const, content: `Tiếng Việt ${i}`, at: i * 2 },
      { author: 'bot' as const, content: '🙂'.repeat(2_000), at: i * 2 + 1 },
    ]).flat();
    expect(JSON.stringify(history).length).toBeLessThan(CHAT_BODY_BUDGET_BYTES);
    expect(bytes(history)).toBeGreaterThan(CHAT_BODY_BUDGET_BYTES);
    const body = chatUpstreamBody({ question: 'Tôi có bao nhiêu vị thế? 🙂', history }, accountOf(emptySnapshot()), IDS) as { message_history: unknown[] };
    expect(bytes(body)).toBeLessThan(CHAT_BODY_BUDGET_BYTES);
    expect(body.message_history.length).toBeLessThan(history.length);
  });

  it('cuts more rows when no pair is left to drop', () => {
    const question = 'x'.repeat(60_000);
    const history = [
      { author: 'user' as const, content: 'hello', at: 1 },
      { author: 'bot' as const, content: 'hi', at: 2 },
    ];
    const body = chatUpstreamBody({ question, history }, accountOf(pairBook()), IDS) as { question: Array<{ content: string }>; message_history: unknown[] };
    expect(bytes(body)).toBeLessThan(CHAT_BODY_BUDGET_BYTES);
    expect(body.question[0].content).toBe(question);
    expect(body.message_history).toEqual([]);
    const usual = contextOf(chatUpstreamBody(ASK, accountOf(pairBook()), IDS));
    expect(contextOf(body).omitted.perps!.kept).toBeLessThan(usual.omitted.perps!.kept);
  });

  it('refuses a bad conversation id', async () => {
    const service = makeService();
    service.setOn(true);
    for (const conversationId of [42, 'a'.repeat(65), '']) {
      const { res, calls } = await askRoute(service, { question: 'hi', history: [], conversationId });
      expect(res.statusCode).toBe(400);
      expect(calls).toBe(0);
    }
    const { res, body } = await askRoute(service, { question: 'hi', history: [], conversationId: 'a'.repeat(64) });
    expect(res.statusCode).toBe(200);
    expect(body.conversation_id).toBe('a'.repeat(64));
  });

  it('lists a Gate section older than 2 s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(NOW);
      const cache = new TtlCache();
      await cache.get('account', TTL.live, async () => ({ marginBalance: '50000', availableMargin: '40000', initialMargin: '1500', maintenanceMargin: '300' }));
      vi.setSystemTime(NOW + 97_000);
      const read = readerWith({
        readAccount: async () => {
          const { value, readAt } = await cache.get('account', TTL.live, () => Promise.reject(rateLimited()));
          return { value: value as unknown as CrossexAccount, readAt };
        },
      });
      const service = makeService({ readSnapshot: () => read(WALLET) });
      service.setOn(true);
      const { body } = await askRoute(service);
      const context = body.client_context as ChatClientContext;
      expect(context.snapshot!.account).toMatchObject({ equityUsd: 50_000 });
      expect(context.stale.account).toEqual({ age_sec: 97 });
      expect(context.stale.balances).toEqual({ age_sec: 97 });
      expect(context.stale.perps).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a 25 s old Boros read is not stale', () => {
    const book = pairBook(3);
    const at25 = chatClientContext(accountOf(book, { borosMarkets: NOW - 25_000, borosCollaterals: NOW - 25_000 }));
    expect(at25.stale).toEqual({});
    const at31 = chatClientContext(accountOf(book, { borosMarkets: NOW - 31_000, borosCollaterals: NOW - 25_000 }));
    expect(at31.stale).toEqual({ boros: { age_sec: 31 }, borosAccounts: { age_sec: 31 }, deals: { age_sec: 31 }, pnl: { age_sec: 31 } });
    const closed31 = chatClientContext(accountOf(book, { closedPositions: NOW - 31_000 }));
    expect(closed31.stale).toEqual({ perps: { age_sec: 31 }, pnl: { age_sec: 31 } });
    const later = chatClientContext(accountOf(book, { account: NOW + 5_000, positions: NOW + 5_000 }));
    expect(later.stale).toEqual({});
  });

  it('a failed read is null and not omitted', async () => {
    const snapshot = await readerWith({ readPositions: async () => ({ value: [], readAt: NOW }) })(WALLET);
    const service = makeService({ readSnapshot: async () => snapshot });
    service.setOn(true);
    const { body } = await askRoute(service);
    const context = body.client_context as ChatClientContext;
    expect(context.snapshot!.account).toBeNull();
    expect(context.snapshot!.perps).toEqual([]);
    expect(context.omitted.account).toBeUndefined();
    expect(context.stale.account).toBeUndefined();
  });

  it('a part the app could not price is not shown as whole', async () => {
    const view = {
      sinceSec: 0, nowSec: 0, defaultSinceSec: null, assets: [], borosMargin: [], supportedCoins: [], earliestSec: null,
      coverage: { settlementsFromSec: 0, perpClosedFromSec: 0, borosTxnsComplete: true, backfilling: false },
      interest: { paidUsd: 0, byCoin: {}, coversFromSec: 0, available: true },
      convertLoss: { lossUsd: 0, count: 0, coversFromSec: 0, available: true },
      warnings: ['1 Boros collateral zone(s) hold positions in a token with no live USD price'],
      unpricedZones: 1,
      reads: FRESH,
    } as AssetViewOut;
    const read = readerWith({ readView: async () => view });
    const service = makeService({ readSnapshot: () => read(WALLET) });
    service.setOn(true);
    const { body } = await askRoute(service);
    const context = body.client_context as ChatClientContext;
    expect(context.omitted.boros).toEqual({ kept: 0, total: null });
    expect(context.omitted.deals).toEqual({ kept: 0, total: null });
    expect(context.omitted.borosAccounts).toBeUndefined();
    expect(context.snapshot!.boros).toBeNull();
    expect(context.snapshot!.deals).toBeNull();

    const priced = chatClientContext(accountOf(pairBook(3), { borosLeftOut: 1 }));
    expect(priced.omitted).toEqual({ boros: { kept: 3, total: null }, deals: { kept: 3, total: null } });
    expect(priced.snapshot!.boros).toHaveLength(3);

    const unlisted = await readerWith({ readView: async () => ({ ...view, warnings: [], unpricedZones: 0, unlistedBoros: 1 }) })(WALLET);
    const counted = chatClientContext(accountOf(unlisted, readsOf(unlisted)));
    expect(counted.omitted.boros).toEqual({ kept: 0, total: null });
    expect(counted.snapshot!.boros).toBeNull();
  });

  const viewOf = (over: Partial<AssetViewOut> = {}): AssetViewOut => ({
    sinceSec: 0, nowSec: 0, defaultSinceSec: null, assets: [], borosMargin: [], supportedCoins: [], earliestSec: null,
    coverage: { settlementsFromSec: 0, perpClosedFromSec: 0, borosTxnsComplete: true, backfilling: false },
    interest: { paidUsd: 0, byCoin: {}, coversFromSec: 0, available: true },
    convertLoss: { lossUsd: 0, count: 0, coversFromSec: 0, available: true },
    warnings: [],
    ...over,
  });
  it.each([
    ['interest', TTL.trades],
    ['convertLoss', TTL.trades],
    ['fundingWindow', TTL.boros],
    ['feesWindow', TTL.boros],
  ] as const)('reports the age of expired %s in Ask AI profit only after its own cache limit', async (source, ttl) => {
    const read = readerWith({ readView: async () => viewOf({ reads: { ...FRESH, [source]: NOW - ttl - 1000 } }) });
    const snapshot = await read(WALLET);
    const context = chatClientContext(accountOf(snapshot, readsOf(snapshot)));
    expect(context.snapshot!.pnl.realisedUsd).toBe(0);
    expect(context.stale).toEqual({ pnl: { age_sec: ttl / 1000 + 1 } });
    expect(context.snapshot).not.toHaveProperty('reads');
    expect(chatClientContext(accountOf(snapshot, { [source]: NOW - ttl })).stale).toEqual({});
  });

  it('marks the oldest expired read separately for profit and open positions', () => {
    const book = pairBook(3);
    const context = chatClientContext(accountOf(book, {
      fundingWindow: NOW - 35_000, feesWindow: NOW - 42_000, interest: NOW - 50_000,
    }));
    expect(context.stale).toEqual({ pnl: { age_sec: 50 }, perps: { age_sec: 42 } });
    const onlyInterest = chatClientContext(accountOf(book, { fundingWindow: NOW - 25_000, interest: NOW - 6_000 }));
    expect(onlyInterest.stale).toEqual({ pnl: { age_sec: 6 } });
  });

  const snapshotWith = (input: Partial<Parameters<typeof buildSnapshot>[0]>): Snapshot =>
    buildSnapshot({ now: NOW, app: APP, account: null, positions: null, tiers: {}, view: null, exclusions: {}, rebate: null, ...input });
  const gatePerp = (coin: string, qty: string, mark: string, mm = '30000'): CrossexPosition =>
    ({
      symbol: `GATE_FUTURE_${coin}_USDT`, positionSide: 'LONG', positionQty: qty, markPrice: mark, entryPrice: mark,
      positionValue: String(Number(qty) * Number(mark)), leverage: '10', initialMargin: '600000', maintenanceMargin: mm, upnl: '0',
    }) as unknown as CrossexPosition;

  it('a fee the trader paid goes to the chat as a negative number, and to the backend as a cost', () => {
    const open = (coin: string, feesUsd: number) => ({
      symbol: `GATE_FUTURE_${coin}_USDT`, venue: 'GATE', side: 'LONG', qty: 60, notionalUsd: 6_000_000, entryPrice: 100_000, markPrice: 100_000,
      leverage: 10, upnlUsd: 0, fundingUsd: -120, feesUsd, imUsd: 600_000, openedAt: 1_790_000_000, fundingApr7d: null, quoteTwin: false, held: null,
    });
    const group = (base: string, feesUsd: number) => ({ base, supported: true, priceUsd: 100_000, earliestSec: null, perpOpen: [open(base, feesUsd)], perpClosed: [], borosOpen: [], borosHistory: [] });
    const snapshot = snapshotWith({
      positions: [gatePerp('BTC', '60', '100000'), gatePerp('ETH', '2000', '3000'), gatePerp('SOL', '10', '200')],
      view: viewOf({ assets: [group('BTC', 3000), group('ETH', 0)] as unknown as AssetViewOut['assets'] }),
    });
    expect(snapshot.perps!.map((p) => p.feesUsd)).toEqual([3000, 0, null]);
    const sent = chatClientContext(accountOf(snapshot)).snapshot!.perps!.map((p) => p.feesUsd);
    expect(sent).toEqual([-3000, 0, null]);
    expect(Object.is(sent[1], 0)).toBe(true);
  });

  it('the part of a short that hedges Boros collateral goes to the chat, and not to the backend', () => {
    const short = (coin: string, qty: string) => ({ ...gatePerp(coin, qty, '3000'), positionSide: 'SHORT' }) as CrossexPosition;
    const snapshot = snapshotWith({
      positions: [short('ETH', '-0.258'), short('BTC', '-1'), short('SOL', '-5'), gatePerp('HYPE', '2', '60'), gatePerp('ETH', '0.05', '3000')],
      exclusions: {
        'perp:GATE_FUTURE_ETH_USDT': { qty: 0.1, at: 3000 },
        'perp:GATE_FUTURE_BTC_USDT': { qty: 4, at: 3000 },
        'perp:GATE_FUTURE_SOL_USDT': 'all',
        'perp:GATE_FUTURE_HYPE_USDT': { qty: 1, at: 60 },
      },
    });
    const sent = chatClientContext(accountOf(snapshot)).snapshot!.perps!;
    expect(sent.map((p) => [p.coin, p.qty, p.collateralHedgeQty])).toEqual([
      ['ETH', 0.258, 0.1],
      ['BTC', 1, 1],
      ['SOL', 5, undefined],
      ['HYPE', 2, undefined],
      ['ETH', 0.05, undefined],
    ]);
    expect(sent.map((p) => 'collateralHedgeQty' in p)).toEqual([true, true, false, false, false]);
    expect(JSON.stringify(snapshot)).not.toContain('collateralHedgeQty');
  });

  it('two perps grouped with no Boros leg go to the chat as a deal, and not to the backend', () => {
    const perp = (venue: string, side: 'LONG' | 'SHORT') => ({
      symbol: `${venue}_FUTURE_BTC_USDT`, venue, side, qty: 1, notionalUsd: 100_000, entryPrice: 100_000, markPrice: 100_000,
      leverage: 10, upnlUsd: 0, fundingUsd: 0, feesUsd: 0, imUsd: 10_000, openedAt: 1_790_000_000, fundingApr7d: null, quoteTwin: false, held: null,
    });
    const group = { base: 'BTC', supported: true, priceUsd: 100_000, earliestSec: null, perpOpen: [perp('GATE', 'LONG'), perp('OKX', 'SHORT')], perpClosed: [], borosOpen: [], borosHistory: [] };
    const snapshot = snapshotWith({ view: viewOf({ assets: [group] as unknown as AssetViewOut['assets'] }) });
    expect(snapshot.deals).toEqual([]);
    expect(chatClientContext(accountOf(snapshot)).snapshot!.deals).toEqual([
      {
        coin: 'BTC', longVenue: 'GATE', shortVenue: 'OKX', notionalUsd: 200_000, maturity: null, fixedApr: null,
        perps: [
          { symbol: 'GATE_FUTURE_BTC_USDT', qty: 1, notionalUsd: 100_000 },
          { symbol: 'OKX_FUTURE_BTC_USDT', qty: 1, notionalUsd: 100_000 },
        ],
        boros: [],
      },
    ]);
  });

  it('deals are null when the Gate positions read failed, and kept when old rows were served', () => {
    expect(snapshotWith({ view: viewOf({ perpAvailable: false }) }).deals).toBeNull();
    expect(snapshotWith({ view: viewOf({ perpAvailable: true }) }).deals).toEqual([]);
  });

  it('an isolated Boros account with cash and no position names its market', () => {
    const margin = { tokenId: 3, collateral: 'USDT', isCross: false, accountMarketId: 155, healthFactor: null, availableToken: 500, equityToken: 500, availableUsd: 500, equityUsd: 500, maintMarginUsd: 0 };
    const cross = { ...margin, isCross: true, accountMarketId: undefined };
    const snapshot = snapshotWith({ view: viewOf({ borosMargin: [margin, cross] }) });
    expect(snapshot.borosAccounts!.map((a) => a.marketId)).toEqual([155, null]);
  });

  it('a coin whose maintenance margin cannot be read has no known liquidation', () => {
    const account = { marginBalance: '2000000', availableMargin: '1000000', initialMargin: '700000', maintenanceMargin: '60000', assets: [] } as unknown as CrossexAccount;
    const snapshot = snapshotWith({ account, positions: [gatePerp('BTC', '60', '100000'), gatePerp('ETH', '100', '3000', 'n/a')] });
    const eth = snapshot.liquidation!.find((l) => l.coin === 'ETH');
    expect(eth).toEqual({ coin: 'ETH', known: false, down: null, up: null });
  });

  it('stops trimming when no row is left to cut', () => {
    const line = (i: number, pad = '') => ({ coin: `C${i}${pad}`, known: true, down: { price: 2100.12, move: -0.312345, venue: 'GATE' }, up: { price: 4200.12, move: 0.412345, venue: 'HYPERLIQUID' } });
    const bookOf = (pad: string): Snapshot => ({ ...emptySnapshot(), liquidation: Array.from({ length: 300 }, (_, i) => line(i, i === 0 ? pad : '')) });
    const base = bytes(chatClientContext(accountOf(bookOf(''))));
    const book = bookOf('X'.repeat(CHAT_CONTEXT_BUDGET_BYTES + 20 - base));
    expect(bytes(chatClientContext(accountOf(book)))).toBe(CHAT_CONTEXT_BUDGET_BYTES + 20);
    let reads = 0;
    const account = accountOf(book);
    const counted: ChatAccount = { ...account, get snapshot() { reads += 1; return book; } };
    chatUpstreamBody(ASK, counted, IDS);
    expect(reads).toBeLessThanOrEqual(10);
  });

  it('cuts a position or account with no readable dollar value after every priced one', () => {
    const book = pairBook(10);
    book.perps![19] = { ...book.perps![19], notionalUsd: null, markPrice: null };
    book.perps![18] = { ...book.perps![18], notionalUsd: 0, markPrice: 0 };
    book.boros![9] = { ...book.boros![9], notionalUsd: 0 };
    book.deals![9] = { ...book.deals![9], notionalUsd: 0 };
    const kept = fitSnapshot(book, sizeOf(book) - 50).snapshot;
    expect(kept.perps).toHaveLength(20);
    expect(kept.boros).toHaveLength(10);
    expect(kept.deals).toHaveLength(9);
    expect(kept.deals!.some((d) => d.notionalUsd === 0)).toBe(true);

    const usdt = { collateral: 'USDT', marketId: null, equity: 50, available: 50, equityUsd: 50, maintenanceMarginUsd: 0, healthFactor: null };
    const accounts = { ...emptySnapshot(), borosAccounts: [usdt, { ...usdt, collateral: 'BTC', equity: 60, equityUsd: null }, { ...usdt, collateral: 'ETH', equity: 2000, equityUsd: 0 }] };
    const fitted = fitSnapshot(accounts, sizeOf(accounts) - 10).snapshot;
    expect(fitted.borosAccounts!.map((a) => a.collateral)).toEqual(['BTC', 'ETH']);

    const perp = { ...book.perps![0], coin: 'ETH', markPrice: 0, notionalUsd: 0 };
    const balance = { coin: 'USDT', venue: 'GATE', cash: 10, equity: 10, upnl: 0, borrowed: 0 };
    const balances = { ...emptySnapshot(), perps: [perp], balances: [balance, { ...balance, coin: 'ETH', equity: 100 }] };
    const cut = fitSnapshot(balances, sizeOf(balances) - sizeOf(perp) - 2).snapshot;
    expect(cut.balances!.map((b) => b.coin)).toEqual(['ETH']);
  });

  it('no snapshot still sends the app version', async () => {
    const service = makeService({ appVersion: '1.8.2', readSnapshot: down });
    service.setOn(true);
    const { body } = await askRoute(service);
    expect(body.client_context).toMatchObject({ schema_version: 1, app_version: '1.8.2', snapshot: null, omitted: {}, stale: {} });
  });

  it('leaves the machine details out of the chat', async () => {
    const service = makeService();
    service.setOn(true);
    const { body } = await askRoute(service);
    const app = (body.client_context as ChatClientContext).snapshot!.app;
    expect(Object.keys(app).sort()).toEqual(['latestVersion', 'updateAvailable', 'version']);
  });

  it('no Boros leg sends a null maturity', () => {
    const book = pairBook(2);
    book.deals![0] = { ...book.deals![0], maturity: 0, boros: [] };
    const sent = chatClientContext(accountOf(book)).snapshot!;
    expect(sent.deals![0].maturity).toBeNull();
    expect(sent.deals![1].maturity).toBe(1_800_000_000);
  });

  it.each([
    ['ARB_TEST_TERMINAL', '1'],
    ['npm_lifecycle_event', 'dev'],
  ])('a test terminal asks as synth_ (%s)', async (name, value) => {
    vi.stubEnv(name, value);
    try {
      const api = backend();
      const service = makeService({ fetchImpl: api.fetchImpl });
      service.setOn(true);
      await service.tick();
      const terminalId = String(api.calls[0].body.terminalId);
      const { body } = await askRoute(service);
      expect(body.user_id).toBe(`synth_${terminalId}`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a build on a non-production Boros host asks as synth_', async () => {
    const network: { apiBase: string } = BOROS_NETWORK;
    const production = network.apiBase;
    network.apiBase = 'https://api-staging.boros.test/apis';
    try {
      const api = backend();
      const service = makeService({ fetchImpl: api.fetchImpl });
      service.setOn(true);
      await service.tick();
      const terminalId = String(api.calls[0].body.terminalId);
      const { body } = await askRoute(service);
      expect(body.user_id).toBe(`synth_${terminalId}`);
    } finally {
      network.apiBase = production;
    }
  });

  it('the synth_ prefix stays out of the backend', async () => {
    vi.stubEnv('ARB_TEST_TERMINAL', '1');
    try {
      const api = backend();
      const service = makeService({ fetchImpl: api.fetchImpl });
      service.setOn(true);
      service.record(pageEvent(parsePageEvent({ type: 'contact-clicked' }), Date.now()));
      await service.tick();
      expect(api.calls.length).toBeGreaterThan(0);
      for (const call of api.calls) expect(String(call.body.terminalId)).toMatch(/^arb_[0-9a-f]{32}$/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('queue file', () => {
  const queueFile = () => path.join(dataDir, 'sharing-queue.json');
  const queuedIds = (): string[] =>
    fs.existsSync(queueFile()) ? (JSON.parse(fs.readFileSync(queueFile(), 'utf8')).events as Array<{ id: string }>).map((e) => e.id) : [];
  const event = (id: string) => ({ id, at: new Date().toISOString(), type: 'contact-clicked' as const });

  it('records in memory and writes the file later, so a route never waits on the disk; stop writes what is left', async () => {
    const service = makeService();
    service.setOn(true);
    service.record(event('pg-1'));
    expect(queuedIds()).not.toContain('pg-1');
    await service.flush();
    expect(queuedIds()).toContain('pg-1');
    service.record(event('pg-2'));
    service.stop();
    expect(queuedIds()).toEqual(expect.arrayContaining(['pg-1', 'pg-2']));
  });

  it('sends nothing more once Off lands while a refused events batch is read', async () => {
    let service: SharingService | null = null;
    const routes: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      routes.push(url.slice(url.lastIndexOf('/')));
      if (url.endsWith('/snapshots')) return { ok: true, status: 201, json: async () => ({ ok: true }) };
      return {
        ok: false,
        status: 400,
        json: async () => {
          service?.setOn(false);
          return { message: 'bad event' };
        },
      };
    };
    service = makeService({ fetchImpl });
    service.setOn(true);
    await service.tick();
    service.record(event('pg-1'));
    service.record({ ...event('pg-big'), pad: 'x'.repeat(120_000) } as never);
    routes.length = 0;
    await service.tick();
    expect(routes).toEqual(['/snapshots', '/events']);
    expect(service.state().on).toBe(false);
    expect(fs.existsSync(queueFile())).toBe(false);
  });
});
