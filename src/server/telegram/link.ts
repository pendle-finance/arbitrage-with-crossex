import * as fs from 'node:fs';
import * as path from 'node:path';
import type { TelegramLinkStart, TelegramLinkStatus } from '../../../web/src/api/types';
import type { BorosAgentConfig } from '../borosAgent';
import type { AgentApproval } from '../borosAgentApproval';
import { readOwnerJson, writeOwnerOnlyJson } from '../secretFile';
import { newAgentLink } from './agentLink';
import {
  AgentLinkError,
  type AgentLinkAnswer,
  BotAuthError,
  type BotClient,
  BotRouteMissingError,
  BotUnavailableError,
} from './botClient';
import { deleteTelegramKey, newTelegramKey, readTelegramKey, writeTelegramKey, type TelegramKey } from './keyFile';
import type { TelegramStatus } from './status';

const POLL_EVERY_MS = 5_000;
const SWAP_FILE = 'telegram-link';
const RETRIES = 3;
const RETRY_MS = 2_000;
const CONFIRMED: TelegramLinkStart = { status: 'confirmed', url: null, expiresAt: null };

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

/** Signs the link request with the Boros agent key, so the trader signs nothing. */
export interface LinkSigner {
  /** Null when no Boros login is stored here. */
  agent: () => BorosAgentConfig | null;
  approval: (agent: BorosAgentConfig) => Promise<AgentApproval['state']>;
  botHost: () => string;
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
  signer?: LinkSigner;
  pollMs?: number;
  retryMs?: number;
}

interface KeySwap {
  key: Pick<TelegramKey, 'keyHash'>;
  previous: TelegramKey | null;
  previousStatus?: Pick<TelegramStatus, 'auth' | 'lastSyncError'>;
}

interface LinkAttempt extends KeySwap {
  key: TelegramKey;
  adding: boolean;
}

/** Sends one signed link request, for the login that started the link. */
type AskBot = (key: TelegramKey, waiting: boolean) => Promise<AgentLinkAnswer>;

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
  return { key: { keyHash: raw.key.keyHash }, previous: raw.previous ?? null };
}

const startOf = (link: PendingLink): TelegramLinkStart => ({
  status: 'pending',
  destination: link.ask === null ? 'website' : 'telegram',
  url: link.url,
  expiresAt: link.expiresAt,
});

export function createTelegramLink(opts: TelegramLinkOptions): TelegramLink {
  let link: PendingLink | null = null;
  let starting: Promise<TelegramLinkStart> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let unsettled: KeySwap | null = null;
  /** Goes up when a link is dropped. A start that began before then is stale. */
  let generation = 0;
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

  const keepNewKey = (): void => {
    fs.rmSync(swapFile, { force: true });
    opts.status.clearSync();
  };

  const keepIfConfirmed = async (swap: KeySwap): Promise<void> => {
    const key = readTelegramKey(opts.dataDir);
    const confirmed =
      key !== null &&
      key.keyHash === swap.key.keyHash &&
      (await opts.bot.getTerminal(key.key).then(
        () => true,
        (err: unknown) => err instanceof BotAuthError && err.reason === 'wallet-unlinked',
      ));
    if (!confirmed) {
      restoreKey(swap);
      return;
    }
    keepNewKey();
    opts.onConfirmed();
  };

  const check = (swap: KeySwap, after: Promise<void>): Promise<void> => {
    unsettled = swap;
    return after
      .then(() => keepIfConfirmed(swap))
      .catch(() => undefined)
      .finally(() => {
        if (unsettled === swap) unsettled = null;
      });
  };

  const unconfirmed = readOwnerJson(swapFile, parseSwap);
  let settling: Promise<void> = unconfirmed === null ? Promise.resolve() : check(unconfirmed, Promise.resolve());

  const complete = (attempt: LinkAttempt): void => {
    if (attempt.adding) {
      opts.status.setUnlinkedWallet(null);
      opts.status.clearSync();
    } else keepNewKey();
    opts.onConfirmed();
  };

  /** The bot may have linked the key although an answer was lost, even when a
   * later request was refused: ask it before the key goes. */
  const landed = async (attempt: LinkAttempt): Promise<boolean> => {
    if (!attempt.adding) {
      await check(attempt, Promise.resolve());
      return readTelegramKey(opts.dataDir)?.keyHash === attempt.key.keyHash;
    }
    const isLinked = await opts.bot.getTerminal(attempt.key.key).then(() => true, () => false);
    if (isLinked) complete(attempt);
    return isLinked;
  };

  const settle = (current: PendingLink, state: 'confirmed' | 'expired'): void => {
    if (link !== current || current.state !== 'pending') return;
    current.state = state;
    stopPolling();
    if (state === 'confirmed') complete(current);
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
      if (answer.status === 'linked') settle(current, 'confirmed');
      else if (isLast) settle(current, 'expired');
    } catch (err) {
      if (!(err instanceof AgentLinkError) && !isLast) return;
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
    return startOf(current);
  };

  const askWebsite = async (attempt: LinkAttempt): Promise<{ url: string; expiresAt: number }> => {
    const answer = await opts.bot.requestLink(
      { keyHash: attempt.key.keyHash, version: opts.version },
      attempt.adding ? attempt.key.key : undefined,
    );
    const expiresAt = Date.parse(answer.expiresAt);
    if (!Number.isFinite(expiresAt)) {
      throw new BotUnavailableError('The Telegram bot answered a link request with no expiry.');
    }
    return { url: `${opts.pageUrl}?crossex=${encodeURIComponent(answer.code)}`, expiresAt };
  };

  const askerFor = (signer: LinkSigner, agent: BorosAgentConfig): AskBot => async (key, waiting) => {
    const signed = await newAgentLink(agent, { keyHash: key.keyHash, botHost: signer.botHost(), nowMs: opts.now() });
    const body = { ...signed, version: opts.version };
    return opts.bot.requestAgentLink(waiting ? { ...body, waiting } : body, key.key);
  };

  const begin = async (
    addWallet: boolean,
    signer: LinkSigner | undefined,
    agent: BorosAgentConfig | null,
    started: number,
  ): Promise<TelegramLinkStart> => {
    const assertCurrent = (): void => {
      if (generation !== started) throw new Error('This Telegram link was cancelled.');
    };
    const waitToRetry = async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, opts.retryMs ?? RETRY_MS));
      assertCurrent();
    };

    // Right after a login the approval may not be on chain yet. The bot checks
    // it too, so an unreadable or missing approval is left for it to refuse.
    if (signer !== undefined && agent !== null) {
      for (let left = RETRIES; left > 0 && (await signer.approval(agent)) === 'not-approved'; left -= 1) await waitToRetry();
    }
    assertCurrent();

    const ask = signer !== undefined && agent !== null ? askerFor(signer, agent) : null;
    const askFirst = async (send: AskBot, key: TelegramKey): Promise<AgentLinkAnswer> => {
      // The bot's read of the approval can trail the one above. A lost answer is
      // asked for again: the bot takes a repeat for a key it already linked.
      for (let left = RETRIES; ; left -= 1) {
        try {
          return await send(key, false);
        } catch (err) {
          const isLate = err instanceof AgentLinkError && err.reason === 'agent-not-approved';
          if (left === 0 || !(isLate || err instanceof BotUnavailableError)) throw err;
        }
        await waitToRetry();
      }
    };

    const existing = addWallet ? readTelegramKey(opts.dataDir) : null;
    const attempt: LinkAttempt =
      existing !== null
        ? { key: existing, previous: existing, adding: true }
        : {
            key: newTelegramKey(opts.now()),
            previous: readTelegramKey(opts.dataDir),
            previousStatus: { auth: opts.status.auth, lastSyncError: opts.status.lastSyncError },
            adding: false,
          };
    if (!attempt.adding) {
      writeOwnerOnlyJson(swapFile, { key: { keyHash: attempt.key.keyHash }, previous: attempt.previous });
      writeTelegramKey(opts.dataDir, attempt.key);
    }

    if (ask !== null) {
      if (!attempt.adding) unsettled = attempt;
      try {
        const answer = await askFirst(ask, attempt.key);
        assertCurrent();
        if (answer.status === 'press_start') return follow(attempt, answer.url, answer.expiresAt, ask);
        if (answer.status === 'waiting') throw new BotUnavailableError('The Telegram bot sent no Start link.');
        link = null;
        complete(attempt);
        return CONFIRMED;
      } catch (err) {
        if (!(err instanceof BotRouteMissingError)) {
          const isLinked = await landed(attempt);
          assertCurrent();
          if (!isLinked) throw err;
          link = null;
          return CONFIRMED;
        }
      } finally {
        if (unsettled === attempt) unsettled = null;
      }
    }

    try {
      assertCurrent();
      const page = await askWebsite(attempt);
      assertCurrent();
      return follow(attempt, page.url, page.expiresAt, null);
    } catch (err) {
      if (!attempt.adding) restoreKey(attempt);
      throw err;
    }
  };

  /** Forgets the link and any start in flight. `busy` ends once no request of
   * theirs is left, so nothing lands on the bot after it. */
  const drop = (): { current: PendingLink | null; busy: Promise<void> } => {
    const current = link;
    const busy = Promise.all([settling, starting?.then(noop, noop), current?.inFlight]).then(noop);
    generation += 1;
    starting = null;
    stopPolling();
    link = null;
    return { current, busy };
  };

  return {
    start(options) {
      if (starting !== null) return starting;
      const expiring = link?.state === 'pending' ? link : null;
      if (expiring !== null && opts.now() < expiring.expiresAt) return Promise.resolve(startOf(expiring));
      const started = generation;
      const agent = opts.signer?.agent() ?? null;
      const run = async (): Promise<TelegramLinkStart> => {
        await settling;
        if (expiring !== null) {
          while (link === expiring && expiring.state === 'pending') await poll(expiring);
          if (link === expiring && expiring.state === 'confirmed') return CONFIRMED;
        }
        return begin(options?.addWallet === true, opts.signer, agent, started);
      };
      const mine = run().finally(() => {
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
      settling = drop().busy;
    },
  };
}
