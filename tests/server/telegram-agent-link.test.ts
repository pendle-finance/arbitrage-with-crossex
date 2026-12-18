import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { recoverTypedDataAddress } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type LinkAgent, newAgentLink, type SignedAgentLink, signAgentLink } from '../../src/server/telegram/agentLink';
import { BotAuthError, BotUnavailableError } from '../../src/server/telegram/botClient';
import { hashKey, newTelegramKey, readTelegramKey, type TelegramKey, writeTelegramKey } from '../../src/server/telegram/keyFile';
import { createTelegramLink } from '../../src/server/telegram/link';
import { TelegramStatus } from '../../src/server/telegram/status';
import { createTelegramSync } from '../../src/server/telegram/sync';
import { HOST, makeTestApp } from './helpers/gate-nock';
import { BOT_URL, ETH, makeBotStub, VIEW, type BotAnswer, type BotCall } from './helpers/telegram';

const fixture = JSON.parse(
  fs.readFileSync(new URL('../fixtures/crossex-alerts-link.fixture.json', import.meta.url), 'utf8'),
);
const ROOT_A = '0xAbCd00000000000000000000000000000000Ef12';
const ROOT_B = '0x1111000000000000000000000000000000002222';
const CODE = 'q0Yx1dQ0bB8m8rP3nV2m4w';
const LINKED = { url: null, expiresAt: null };
const START_URL = 'https://t.me/boros_bot?start=ABC123';
const TEN_MIN = 600_000;
const POLL_MS = 5_000;

type Reply = Awaited<ReturnType<BotAnswer>>;
type SignedBody = SignedAgentLink & { waiting: boolean };

let dataDir: string;
let now: number;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(tmpdir(), 'telegram-agent-link-'));
  now = Date.UTC(2026, 11, 18, 10, 0, 0);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const linked: Reply = { status: 200, body: { status: 'linked' } };
const waiting: Reply = { status: 200, body: { status: 'waiting' } };
const NO_ROUTE: Reply = { status: 404, body: { message: 'Cannot POST /noti/boros/crossex/agent-links', error: 'Not Found', statusCode: 404 } };
const refused = (reason: string): Reply => ({ status: 401, body: { reason } });
const pressStart = (): Reply => ({
  status: 200,
  body: { status: 'press_start', url: START_URL, expiresAt: new Date(now + TEN_MIN).toISOString() },
});
const lost = (): never => {
  throw new Error('The operation timed out.');
};

function gate(): { opened: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

const agentOf = (root: string): LinkAgent => ({ root: root as `0x${string}`, agentPrivateKey: fixture.privateKey });
const bodyOf = (call: BotCall): SignedBody => call.body as SignedBody;

function boot(agentLinks: (call: BotCall, n: number) => Reply | Promise<Reply>) {
  const login = { root: ROOT_A as string | null };
  /** Keys the bot has linked, so GET /terminal answers as the real one. */
  const bound = new Set<string>();
  const bot = makeBotStub(
    async (call) => {
      const key = call.headers['x-terminal-key'];
      if (call.url.endsWith('/agent-links')) return agentLinks(call, bot.to('POST', '/agent-links').length);
      if (call.url.endsWith('/link-requests')) {
        return { status: 201, body: { code: CODE, expiresAt: new Date(now + TEN_MIN).toISOString() } };
      }
      return bound.has(key) ? { status: 200, body: VIEW } : refused('unknown');
    },
    { wallet: () => login.root },
  );
  const status = new TelegramStatus();
  const sync = createTelegramSync({
    dataDir, bot: bot.bot, status, readCoins: async () => [ETH], port: 7788, version: '1.9.0', now: () => now, wallet: () => login.root,
  });
  const onConfirmed = vi.fn(() => {
    status.setAuth('ok');
    sync.requestSync('linked');
  });
  const link = createTelegramLink({
    dataDir,
    bot: bot.bot,
    pageUrl: `${BOT_URL}/alerts`,
    version: '1.9.0',
    now: () => now,
    status,
    onConfirmed,
    agent: () => (login.root === null ? null : agentOf(login.root)),
    retryMs: 0,
  });
  const app = makeTestApp({ dataDir, telegram: { link, sync, status, bot: bot.bot, wallet: () => login.root } });
  cleanups.push(async () => {
    link.stop();
    sync.stop();
    await app.close();
  });
  const asks = () => bot.to('POST', '/agent-links');
  return { app, asks, bot, bound, link, login, onConfirmed, status };
}

function storeKey(): TelegramKey {
  const key = newTelegramKey(now);
  writeTelegramKey(dataDir, key);
  return key;
}

const swapFile = () => fs.existsSync(path.join(dataDir, 'telegram-link'));
const tick = () => vi.advanceTimersByTimeAsync(POLL_MS);

describe('agent link signature', () => {
  it('matches the vector the bot verifies', async () => {
    expect(await signAgentLink(fixture.privateKey, fixture.message)).toBe(fixture.signature);
  });

  it('signs unix seconds and a new nonce each time', async () => {
    const sign = () => newAgentLink(agentOf(ROOT_A), hashKey('k'), 1_797_500_000_900);
    const [a, b] = [await sign(), await sign()];

    expect(a.message).toMatchObject({
      root: ROOT_A.toLowerCase(),
      keyHash: `0x${hashKey('k')}`,
      issuedAt: 1_797_500_000,
    });
    expect(a.message.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    expect(b.message.nonce).not.toBe(a.message.nonce);
    const signer = await recoverTypedDataAddress({
      domain: fixture.domain,
      types: fixture.types,
      primaryType: 'CrossexAlertsLink',
      message: a.message as unknown as Record<string, unknown>,
      signature: a.signature,
    });
    expect(signer).toBe(a.message.agent);
    expect(signer.toLowerCase()).toBe(fixture.message.agent);
  });
});

describe('requestAgentLink', () => {
  const ask = async (reply: () => Reply) => {
    const signed = await newAgentLink(agentOf(ROOT_A), hashKey('k'), now);
    return makeBotStub(async () => reply()).bot.requestAgentLink({ ...signed, version: '1', waiting: false }, 'k');
  };

  it('reads each answer', async () => {
    expect(await ask(() => linked)).toEqual({ status: 'linked' });
    expect(await ask(() => waiting)).toEqual({ status: 'waiting' });
    expect(await ask(pressStart)).toEqual({ status: 'press_start', url: START_URL, expiresAt: now + TEN_MIN });
  });

  it('refuses a Start link that does not open Telegram', async () => {
    const bad = { status: 'press_start', url: 'https://t.me.evil.test/x', expiresAt: new Date(now).toISOString() };
    await expect(ask(() => ({ status: 200, body: bad }))).rejects.toBeInstanceOf(BotUnavailableError);
  });

  it('tells a missing route, a refusal and an unknown outcome apart', async () => {
    expect(await ask(() => NO_ROUTE)).toBeNull();
    await expect(ask(() => refused('stale'))).rejects.toMatchObject({ name: 'BotAuthError', reason: 'stale' });
    await expect(ask(() => ({ status: 503, body: null }))).rejects.toBeInstanceOf(BotUnavailableError);
    await expect(ask(lost)).rejects.toBeInstanceOf(BotUnavailableError);
    await expect(ask(() => ({ status: 429, body: null }))).rejects.not.toBeInstanceOf(BotAuthError);
  });
});

describe('Telegram link signed by the agent', () => {
  it('refuses a stale wallet before replacing a key or signing', async () => {
    const before = storeKey();
    const { app, asks } = boot(() => linked);
    const res = await app.inject({
      method: 'POST', url: '/api/telegram/link', headers: HOST, payload: { wallet: ROOT_B },
    });

    expect(res.statusCode).toBe(409);
    expect(asks()).toHaveLength(0);
    expect(readTelegramKey(dataDir)).toEqual(before);
  });

  it('a wallet with a chat is linked at once, with no polling', async () => {
    const { app, asks, bot, bound, link, onConfirmed } = boot((call) => {
      bound.add(call.headers['x-terminal-key']);
      return linked;
    });

    const res = await app.inject({ method: 'POST', url: '/api/telegram/link', headers: HOST, payload: { wallet: ROOT_A.toLowerCase() } });

    expect(res.json().data).toEqual(LINKED);
    const key = readTelegramKey(dataDir);
    expect(asks()).toHaveLength(1);
    expect(asks()[0].headers['x-terminal-key']).toBe(key?.key);
    expect(asks()[0].headers).not.toHaveProperty('x-terminal-wallet');
    expect(bodyOf(asks()[0])).toMatchObject({ waiting: false, message: { root: ROOT_A.toLowerCase(), keyHash: `0x${key?.keyHash}` } });
    expect(JSON.stringify(bot.calls)).not.toContain(fixture.privateKey.slice(2));
    expect(swapFile()).toBe(false);
    expect(link.status().status).toBe('none');
    const info = await app.inject({ method: 'GET', url: '/api/telegram', headers: HOST });
    expect(info.json().data).toMatchObject({ connected: true, settings: VIEW.settings });
    await tick();
    expect(asks()).toHaveLength(1);
    expect(bot.to('GET', '/terminal')).toHaveLength(0);
    expect(onConfirmed).toHaveBeenCalledTimes(1);
  });

  it('press Start: asks again with `waiting` and a new signature until the bot says linked', async () => {
    let hasChat = false;
    const { asks, bot, link, onConfirmed } = boot((call) => {
      if (hasChat) return linked;
      return bodyOf(call).waiting ? waiting : pressStart();
    });

    const start = await link.start();
    expect(start).toEqual({ url: START_URL, expiresAt: now + TEN_MIN });
    await tick();
    await vi.waitFor(() => expect(asks()).toHaveLength(2));
    expect(link.status().status).toBe('pending');
    expect(await link.start()).toEqual(start);
    hasChat = true;
    await vi.waitFor(async () => {
      await tick();
      expect(link.status().status).toBe('confirmed');
    });

    expect(asks().slice(1).every((c) => bodyOf(c).waiting === true)).toBe(true);
    const key = readTelegramKey(dataDir)?.key;
    expect(asks().every((c) => c.headers['x-terminal-key'] === key)).toBe(true);
    expect(new Set(asks().map((c) => bodyOf(c).message.nonce)).size).toBe(asks().length);
    expect(bot.to('GET', '/terminal')).toHaveLength(0);
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(swapFile()).toBe(false);
  });

  it('a repeat the bot refuses expires the link and restores the key', async () => {
    const before = storeKey();
    const { link } = boot((_call, n) => (n === 1 ? pressStart() : refused('agent-not-approved')));
    await link.start();

    await tick();

    await vi.waitFor(() => expect(link.status().status).toBe('expired'));
    expect(readTelegramKey(dataDir)).toEqual(before);
  });

  it('asks once more at the expiry: linked still confirms', async () => {
    const { asks, link } = boot((_call, n) => (n === 1 ? pressStart() : linked));
    await link.start();
    now += TEN_MIN;
    expect(link.status().status).toBe('pending');

    await tick();

    await vi.waitFor(() => expect(link.status().status).toBe('confirmed'));
    expect(asks()).toHaveLength(2);
  });

  it('asks once more at the expiry: still waiting expires and restores the key', async () => {
    const before = storeKey();
    const { link } = boot((_call, n) => (n === 1 ? pressStart() : waiting));
    await link.start();
    now += TEN_MIN;

    await tick();

    await vi.waitFor(() => expect(link.status().status).toBe('expired'));
    expect(readTelegramKey(dataDir)).toEqual(before);
  });

  it.each([true, false])('a last answer that is lost is settled by the key, linked: %s', async (isBound) => {
    const { bound, link } = boot((call, n) => {
      if (n === 1) return pressStart();
      if (isBound) bound.add(call.headers['x-terminal-key']);
      return lost();
    });
    await link.start();
    now += TEN_MIN;

    await tick();

    await vi.waitFor(() => expect(link.status().status).toBe(isBound ? 'confirmed' : 'expired'));
    expect(readTelegramKey(dataDir) !== null).toBe(isBound);
  });

  it('Set up after the expiry asks for the old link first: linked in the meantime confirms', async () => {
    const { asks, link } = boot((_call, n) => (n === 1 ? pressStart() : linked));
    await link.start();
    now += TEN_MIN;

    expect(await link.start()).toEqual(LINKED);
    expect(asks()).toHaveLength(2);
  });

  it('an old bot without the route gets the website flow', async () => {
    const { asks, bot, link } = boot(() => NO_ROUTE);

    const start = await link.start();

    expect(start).toEqual({ url: `${BOT_URL}/alerts?crossex=${CODE}`, expiresAt: now + TEN_MIN });
    await tick();
    await vi.waitFor(() => expect(bot.to('GET', '/terminal')).toHaveLength(1));
    expect(asks()).toHaveLength(1);
  });

  it('with no Boros login, only the website flow runs', async () => {
    const { asks, link, login } = boot(() => linked);
    login.root = null;

    expect(await link.start()).toMatchObject({ url: `${BOT_URL}/alerts?crossex=${CODE}` });
    expect(asks()).toHaveLength(0);
  });

  it('adds a wallet to the key in place', async () => {
    const key = storeKey();
    const { asks, link, onConfirmed, status } = boot(() => linked);
    status.setSynced(now - 14_000, { liquidation: true, interest: true, maturity: true, rollover: true }, '0xother');
    status.setUnlinkedWallet(ROOT_A.toLowerCase());
    onConfirmed.mockImplementationOnce(() => status.setAuth('ok'));

    expect(await link.start({ addWallet: true })).toEqual(LINKED);

    expect(asks()[0].headers['x-terminal-key']).toBe(key.key);
    expect(status).toMatchObject({ auth: 'ok', unlinkedWallet: null, alertWallet: null, lastSyncAt: null });
    expect(readTelegramKey(dataDir)).toEqual(key);
  });

  it('signs again while the bot does not see the approval yet', async () => {
    const { asks, link } = boot((_call, n) => (n < 3 ? refused('agent-not-approved') : linked));

    expect(await link.start()).toEqual(LINKED);

    expect(new Set(asks().map((c) => bodyOf(c).message.nonce)).size).toBe(3);
  });

  it.each([
    ['agent-not-approved', 409, 'Log in again, then set up Telegram.', 4],
    ['stale', 409, "Check this computer's clock, then set up Telegram again.", 1],
    ['key-mismatch', 503, 'Telegram alerts are not available yet. Try again later.', 1],
  ])('refused as %s: restores the key and answers %i', async (reason, code, message, sends) => {
    const before = storeKey();
    const { app, asks, bot } = boot(() => refused(reason));

    const res = await app.inject({ method: 'POST', url: '/api/telegram/link', headers: HOST });

    expect(res.statusCode).toBe(code);
    expect(res.json().error.message).toBe(message);
    expect(asks()).toHaveLength(sends);
    expect(readTelegramKey(dataDir)).toEqual(before);
    expect(bot.to('GET', '/terminal')).toHaveLength(1);
  });

  it('asks again with the same key when the answer is lost', async () => {
    const { asks, bot, link, onConfirmed } = boot((_call, n) => (n === 1 ? lost() : linked));

    expect(await link.start()).toEqual(LINKED);

    expect(new Set(asks().map((c) => c.headers['x-terminal-key']))).toEqual(new Set([readTelegramKey(dataDir)?.key]));
    expect(asks()).toHaveLength(2);
    expect(bot.to('GET', '/terminal')).toHaveLength(0);
    expect(onConfirmed).toHaveBeenCalledTimes(1);
  });

  it.each(['agent-not-approved', 'stale'])('keeps a key linked by a lost answer when a later poll is refused as %s', async (reason) => {
    storeKey();
    const { bound, link, onConfirmed } = boot((call, n) => {
      if (n === 1) return pressStart();
      if (n > 2) return refused(reason);
      bound.add(call.headers['x-terminal-key']);
      return lost();
    });
    await link.start();
    const key = readTelegramKey(dataDir);

    await tick();
    await tick();
    await vi.waitFor(() => expect(link.status().status).toBe('confirmed'));

    expect(readTelegramKey(dataDir)).toEqual(key);
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(swapFile()).toBe(false);
  });

  it('keeps the new key when the bot linked it but the answer was lost', async () => {
    const before = storeKey();
    const { bound, link, onConfirmed } = boot((call) => {
      bound.add(call.headers['x-terminal-key']);
      return lost();
    });

    expect(await link.start()).toEqual(LINKED);

    expect(readTelegramKey(dataDir)?.keyHash).not.toBe(before.keyHash);
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(swapFile()).toBe(false);
  });

  it('restores the key after a lost answer only once the bot says it has no such key', async () => {
    const before = storeKey();
    const { bot, link } = boot(lost);

    await expect(link.start()).rejects.toBeInstanceOf(BotUnavailableError);

    expect(bot.to('GET', '/terminal')).toHaveLength(1);
    expect(readTelegramKey(dataDir)).toEqual(before);
  });

  it.each([true, false])('keeps both keys through an outage until the bot answers, linked=%s', async (accepted) => {
    vi.useFakeTimers();
    const before = storeKey();
    const { bot, bound, link, onConfirmed } = boot((call) => {
      if (accepted) bound.add(call.headers['x-terminal-key']);
      return lost();
    });
    vi.spyOn(bot.bot, 'getTerminal').mockRejectedValueOnce(new BotUnavailableError('offline'));

    const failed = expect(link.start()).rejects.toBeInstanceOf(BotUnavailableError);
    await vi.advanceTimersByTimeAsync(100);
    await failed;
    const candidate = readTelegramKey(dataDir);
    expect(candidate).not.toEqual(before);
    expect(candidate).not.toBeNull();
    expect(swapFile()).toBe(true);
    expect(onConfirmed).not.toHaveBeenCalled();
    await expect(link.start()).rejects.toBeInstanceOf(BotUnavailableError);
    expect(readTelegramKey(dataDir)).toEqual(candidate);

    await tick();
    await link.settled();
    expect(readTelegramKey(dataDir)).toEqual(accepted ? candidate : before);
    expect(onConfirmed).toHaveBeenCalledTimes(accepted ? 1 : 0);
    expect(swapFile()).toBe(false);
  });
});

describe('dropping an agent link', () => {
  it('a login change cancels a pending link', async () => {
    const before = storeKey();
    const { asks, link, login } = boot(pressStart);
    await link.start();

    login.root = ROOT_B;
    await link.cancel();
    await tick();

    expect(link.status().status).toBe('none');
    expect(asks()).toHaveLength(1);
    expect(readTelegramKey(dataDir)).toEqual(before);
  });

  it('a login change during a start drops its late answer, and the next start is for the new wallet', async () => {
    const held = gate();
    const { asks, link, login } = boot(async (_call, n) => {
      if (n === 1) await held.opened;
      return pressStart();
    });
    const first = link.start();
    const firstFails = expect(first).rejects.toThrow('cancelled');
    await vi.waitFor(() => expect(asks()).toHaveLength(1));

    login.root = ROOT_B;
    const cancelled = link.cancel();
    const second = link.start();
    expect(second).not.toBe(first);
    expect(asks()).toHaveLength(1);
    held.open();

    await firstFails;
    await cancelled;
    expect(await second).toMatchObject({ url: START_URL });
    expect(asks().map((c) => bodyOf(c).message.root)).toEqual([ROOT_A.toLowerCase(), ROOT_B.toLowerCase()]);
    expect(asks()[1].headers['x-terminal-key']).toBe(readTelegramKey(dataDir)?.key);
  });

  it('a new link drops what the last key left on the status', async () => {
    storeKey();
    const { link, onConfirmed, status } = boot(() => linked);
    status.setSynced(now - 14_000, { liquidation: true, interest: true, maturity: true, rollover: true }, '0xold');
    status.setAuth('replaced');
    status.setSyncError(now - 5_000, 'replaced');
    onConfirmed.mockImplementationOnce(() => status.setAuth('ok'));

    await link.start();

    expect(status).toMatchObject({ auth: 'ok', settings: null, lastSyncAt: null, lastSyncError: null, alertWallet: null });
  });

  it('a login change during a start keeps a key the bot linked for the old wallet', async () => {
    const held = gate();
    const { asks, bound, link, login } = boot(async (call) => {
      await held.opened;
      bound.add(call.headers['x-terminal-key']);
      return linked;
    });
    const startFails = expect(link.start()).rejects.toThrow('cancelled');
    await vi.waitFor(() => expect(asks()).toHaveLength(1));

    login.root = ROOT_B;
    const cancelled = link.cancel();
    held.open();
    await startFails;
    await cancelled;

    expect(readTelegramKey(dataDir)?.key).toBe(asks()[0].headers['x-terminal-key']);
    expect(swapFile()).toBe(false);
    expect(link.status().status).toBe('none');
  });

  it('a cancel waits for the request in flight, then keeps a key the bot linked', async () => {
    const held = gate();
    const { asks, bot, bound, link, onConfirmed } = boot(async (call, n) => {
      if (n === 1) return pressStart();
      await held.opened;
      bound.add(call.headers['x-terminal-key']);
      return linked;
    });
    await link.start();
    const key = readTelegramKey(dataDir);
    await tick();
    await vi.waitFor(() => expect(asks()).toHaveLength(2));

    const cancelled = link.cancel();
    await new Promise((resolve) => setImmediate(resolve));
    expect(bot.to('GET', '/terminal')).toHaveLength(0);
    held.open();
    await cancelled;

    expect(bot.to('GET', '/terminal')).toHaveLength(1);
    expect(readTelegramKey(dataDir)).toEqual(key);
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(link.status().status).toBe('none');
  });
});
