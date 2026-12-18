import * as fs from 'node:fs';
import * as path from 'node:path';
import type { TelegramLinkStart, TelegramLinkStatus } from '../../../web/src/api/types';
import { readOwnerJson, writeOwnerOnlyJson } from '../secretFile';
import { type LinkAgent, newAgentLink } from './agentLink';
import { type AgentLinkAnswer, BotAuthError, BotUnavailableError, type BotClient } from './botClient';
import { deleteTelegramKey, newTelegramKey, readTelegramKey, writeTelegramKey, type TelegramKey } from './keyFile';
import type { TelegramStatus } from './status';

const POLL_EVERY_MS = 5_000;
const SWAP_FILE = 'telegram-link';
const RETRIES = 3;
const RETRY_MS = 2_000;
const LINKED: TelegramLinkStart = { url: null, expiresAt: null };

const noop = (): void => undefined;

export interface TelegramLink {
  start(options?: { addWallet?: boolean }): Promise<TelegramLinkStart>;
  status(): TelegramLinkStatus;
  checking(): { hadKey: boolean } | null;
  /** Drops the pending link, or the start still in flight. Also for a login
   * change: a link belongs to the wallet that started it. */
  cancel(): Promise<void>;
  settled(): Promise<void>;
  stop(): void;
}

export interface TelegramLinkOptions {
  dataDir: string;
  bot: BotClient;
  pageUrl: string;
  version: string;
  now: () => number;
  status: TelegramStatus;
  onConfirmed: () => void;
  onRestored?: () => void;
  /** Signs the link request, so the trader signs nothing. Null with no Boros login: the website links instead. */
  agent?: () => LinkAgent | null;
  pollMs?: number;
  retryMs?: number;
}

interface KeySwap {
  key: Pick<TelegramKey, 'keyHash'>;
  previous: TelegramKey | null;
  signed?: boolean;
  previousStatus?: Pick<TelegramStatus, 'auth' | 'lastSyncError'>;
}

interface LinkAttempt extends KeySwap {
  key: TelegramKey;
  adding: boolean;
}

/** Sends one signed link request, for the login that started the link. */
type AskBot = (key: TelegramKey, waiting: boolean) => Promise<AgentLinkAnswer | null>;

interface PendingLink extends LinkAttempt {
  url: string;
  expiresAt: number;
  state: 'pending' | 'confirmed' | 'expired';
  /** Set on a Telegram link: polls by asking again. A website link polls its key. */
  ask: AskBot | null;
  inFlight: Promise<void> | null;
}

function parseSwap(value: unknown): KeySwap | null {
  const raw = value as Partial<KeySwap> | null;
  if (typeof raw?.key?.keyHash !== 'string') return null;
  return { key: { keyHash: raw.key.keyHash }, previous: raw.previous ?? null, signed: raw.signed === true };
}

export function createTelegramLink(opts: TelegramLinkOptions): TelegramLink {
  let link: PendingLink | null = null;
  let starting: Promise<TelegramLinkStart> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let recovery: ReturnType<typeof setTimeout> | null = null;
  let unsettled: KeySwap | null = null;
  const swapFile = path.join(opts.dataDir, SWAP_FILE);

  const stopPolling = (): void => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };

  const restoreKey = (swap: KeySwap): void => {
    const isHeld = readTelegramKey(opts.dataDir)?.keyHash === swap.key.keyHash;
    if (isHeld && swap.previous === null) deleteTelegramKey(opts.dataDir);
    if (isHeld && swap.previous !== null) writeTelegramKey(opts.dataDir, swap.previous);
    // Last: until the previous key is back, this file is its only copy.
    fs.rmSync(swapFile, { force: true });
    if (!isHeld || swap.previous === null || swap.previousStatus === undefined) return;
    opts.status.setAuth(swap.previousStatus.auth);
    opts.status.lastSyncError = swap.previousStatus.lastSyncError;
    opts.onRestored?.();
  };

  const complete = (adding: boolean): void => {
    if (adding) opts.status.setUnlinkedWallet(null);
    else fs.rmSync(swapFile, { force: true });
    opts.status.clearSync();
    opts.onConfirmed();
  };

  const keepIfConfirmed = async (swap: KeySwap): Promise<void> => {
    const key = readTelegramKey(opts.dataDir);
    const confirmed =
      key !== null &&
      key.keyHash === swap.key.keyHash &&
      (await opts.bot.getTerminal(key.key).then(
        () => true,
        (err: unknown) => {
          if (err instanceof BotAuthError) return err.reason === 'wallet-unlinked';
          // A signed request can bind immediately. A timeout leaves both keys possible.
          return swap.signed ? null : false;
        },
      ));
    if (confirmed === null) {
      recovery ??= setTimeout(() => {
        recovery = null;
        settling = check(swap, Promise.resolve());
      }, opts.pollMs ?? POLL_EVERY_MS);
      return;
    }
    if (confirmed) complete(false);
    else restoreKey(swap);
  };

  const check = (swap: KeySwap, after: Promise<void>): Promise<void> => {
    unsettled = swap;
    return after
      .then(() => keepIfConfirmed(swap))
      .catch(() => undefined)
      .finally(() => {
        if (unsettled === swap && recovery === null) unsettled = null;
      });
  };

  const unconfirmed = readOwnerJson(swapFile, parseSwap);
  let settling: Promise<void> = unconfirmed === null ? Promise.resolve() : check(unconfirmed, Promise.resolve());

  /** The bot may have linked the key although an answer was lost, even when a
   * later request was refused: ask it before the key goes. */
  const landed = async (attempt: LinkAttempt): Promise<boolean> => {
    if (!attempt.adding) {
      await check(attempt, Promise.resolve());
      return !fs.existsSync(swapFile) && readTelegramKey(opts.dataDir)?.keyHash === attempt.key.keyHash;
    }
    const isLinked = await opts.bot.getTerminal(attempt.key.key).then(() => true, () => false);
    if (isLinked) complete(true);
    return isLinked;
  };

  const settle = (current: PendingLink, state: 'confirmed' | 'expired'): void => {
    if (link !== current || current.state !== 'pending') return;
    current.state = state;
    stopPolling();
    if (state === 'confirmed') complete(current.adding);
    else if (!current.adding) restoreKey(current);
  };

  const pollWebsite = async (current: PendingLink): Promise<void> => {
    if (opts.now() >= current.expiresAt) {
      settle(current, 'expired');
      return;
    }
    try {
      await opts.bot.getTerminal(current.key.key);
      settle(current, 'confirmed');
    } catch (err) {
      if (!(err instanceof BotAuthError) || err.reason === 'pending') return;
      if (err.reason !== 'wallet-unlinked') settle(current, 'expired');
      else if (!current.adding) settle(current, 'confirmed');
    }
  };

  const pollTelegram = async (current: PendingLink, ask: AskBot): Promise<void> => {
    // A Start pressed just before the expiry still counts, so the poll that
    // finds the link expired asks once more.
    const isLast = opts.now() >= current.expiresAt;
    try {
      const answer = await ask(current.key, true);
      if (answer?.status === 'linked') settle(current, 'confirmed');
      else if (isLast) settle(current, 'expired');
    } catch (err) {
      if (!(err instanceof BotAuthError) && !isLast) return;
      if (link !== current) return;
      stopPolling();
      const isLinked = await landed(current);
      current.state = isLinked ? 'confirmed' : 'expired';
    }
  };

  const poll = (current: PendingLink): Promise<void> => {
    if (link !== current || current.state !== 'pending') return Promise.resolve();
    current.inFlight ??= (current.ask === null ? pollWebsite(current) : pollTelegram(current, current.ask))
      .catch(noop)
      .finally(() => {
        current.inFlight = null;
      });
    return current.inFlight;
  };

  const follow = (attempt: LinkAttempt, url: string, expiresAt: number, ask: AskBot | null): TelegramLinkStart => {
    const current: PendingLink = { ...attempt, url, expiresAt, ask, state: 'pending', inFlight: null };
    stopPolling();
    link = current;
    timer = setInterval(() => void poll(current), opts.pollMs ?? POLL_EVERY_MS);
    return { url, expiresAt };
  };

  const begin = async (
    addWallet: boolean,
    agent: LinkAgent | null,
    assertCurrent: () => void,
  ): Promise<TelegramLinkStart> => {
    const ask: AskBot = async (key, waiting) => {
      if (agent === null) return null;
      const signed = await newAgentLink(agent, key.keyHash, opts.now());
      return opts.bot.requestAgentLink({ ...signed, version: opts.version, waiting }, key.key);
    };
    // Right after a login the bot may not see the approval yet. A lost answer is
    // asked for again: the bot takes a repeat for a key it already linked.
    const askFirst = async (key: TelegramKey): Promise<AgentLinkAnswer | null> => {
      for (let left = RETRIES; ; left -= 1) {
        try {
          return await ask(key, false);
        } catch (err) {
          const isLate = err instanceof BotAuthError && err.reason === 'agent-not-approved';
          if (left === 0 || !(isLate || err instanceof BotUnavailableError)) throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, opts.retryMs ?? RETRY_MS));
        assertCurrent();
      }
    };

    assertCurrent();
    const previous = readTelegramKey(opts.dataDir);
    const adding = addWallet && previous !== null;
    const attempt: LinkAttempt = {
      key: adding ? previous : newTelegramKey(opts.now()),
      previous,
      signed: agent !== null,
      previousStatus: { auth: opts.status.auth, lastSyncError: opts.status.lastSyncError },
      adding,
    };
    if (!adding) {
      writeOwnerOnlyJson(swapFile, { key: { keyHash: attempt.key.keyHash }, previous, signed: attempt.signed });
      writeTelegramKey(opts.dataDir, attempt.key);
      unsettled = attempt;
    }

    try {
      const answer = await askFirst(attempt.key);
      assertCurrent();
      if (answer?.status === 'press_start') return follow(attempt, answer.url, answer.expiresAt, ask);
      if (answer?.status === 'linked') {
        link = null;
        complete(adding);
        return LINKED;
      }
    } catch (err) {
      const isLinked = await landed(attempt);
      assertCurrent();
      if (!isLinked) throw err;
      link = null;
      return LINKED;
    } finally {
      if (unsettled === attempt && recovery === null) unsettled = null;
    }

    try {
      const page = await opts.bot.requestLink(
        { keyHash: attempt.key.keyHash, version: opts.version },
        adding ? attempt.key.key : undefined,
      );
      assertCurrent();
      const expiresAt = Date.parse(page.expiresAt);
      if (!Number.isFinite(expiresAt)) {
        throw new BotUnavailableError('The Telegram bot answered a link request with no expiry.');
      }
      return follow(attempt, `${opts.pageUrl}?crossex=${encodeURIComponent(page.code)}`, expiresAt, null);
    } catch (err) {
      if (!adding) restoreKey(attempt);
      throw err;
    }
  };

  /** Forgets the link and any start in flight. `busy` ends once no request of
   * theirs is left, so nothing lands on the bot after it. */
  const drop = (): { current: PendingLink | null; busy: Promise<void> } => {
    const current = link;
    const busy = Promise.all([settling, starting?.then(noop, noop), current?.inFlight]).then(noop);
    starting = null;
    stopPolling();
    link = null;
    return { current, busy };
  };

  return {
    start(options) {
      if (starting !== null) return starting;
      const expiring = link?.state === 'pending' ? link : null;
      if (expiring !== null && opts.now() < expiring.expiresAt) {
        return Promise.resolve({ url: expiring.url, expiresAt: expiring.expiresAt });
      }
      const agent = opts.agent?.() ?? null;
      const run = async (): Promise<TelegramLinkStart> => {
        await settling;
        if (expiring !== null) {
          while (link === expiring && expiring.state === 'pending') await poll(expiring);
          if (link === expiring && expiring.state === 'confirmed') return LINKED;
        }
        if (recovery !== null) throw new BotUnavailableError('Waiting for the Telegram bot to confirm this terminal.');
        return begin(options?.addWallet === true, agent, () => {
          if (starting !== mine) throw new Error('This Telegram link was cancelled.');
        });
      };
      const mine: Promise<TelegramLinkStart> = run().finally(() => {
        if (starting === mine) starting = null;
      });
      starting = mine;
      return mine;
    },
    status() {
      if (link === null) return { status: 'none', url: null, expiresAt: null };
      // An expired Telegram link stays pending until its last poll has asked.
      if (link.state === 'pending' && link.ask === null && opts.now() >= link.expiresAt) settle(link, 'expired');
      return { status: link.state, url: link.url, expiresAt: link.expiresAt };
    },
    checking() {
      return unsettled === null ? null : { hadKey: unsettled.previous !== null };
    },
    cancel() {
      const { current, busy } = drop();
      if (current?.state !== 'pending') settling = busy;
      else if (!current.adding) settling = check(current, busy);
      // Adding a wallet changes no key here, but a request in flight may have
      // linked the wallet.
      else if (current.ask !== null && current.inFlight !== null) settling = busy.then(() => landed(current)).then(noop, noop);
      else settling = busy;
      return settling;
    },
    settled() {
      return settling;
    },
    stop() {
      settling = drop().busy.then(() => {
        if (recovery !== null) clearTimeout(recovery);
        recovery = null;
        unsettled = null;
      });
    },
  };
}
