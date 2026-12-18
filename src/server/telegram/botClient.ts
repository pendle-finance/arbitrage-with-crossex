import type { TriggerCoin } from '../../core/alerts/triggers';
import type { FetchLike } from '../../core/boros/client';
import type { SignedAgentLink } from './agentLink';

const DEFAULT_BOT_URL = 'https://boros-bot-notification.pendle.finance';
const BOT_PATH = '/noti/boros/crossex';
const BOT_TIMEOUT_MS = 5_000;
/** The bot reads the agent approval from Boros before it answers. Giving up
 * first would roll back a key the bot then links. */
const AGENT_LINK_TIMEOUT_MS = 10_000;
const TELEGRAM_URL = 'https://t.me/';
const AUTH_REASONS = ['pending', 'replaced', 'removed', 'wallet-unlinked', 'unknown'] as const;
const AGENT_LINK_REASONS = ['bad-signature', 'key-mismatch', 'wrong-host', 'stale', 'replayed', 'agent-not-approved'] as const;

export type BotAuthReason = (typeof AUTH_REASONS)[number];
export type AgentLinkReason = (typeof AGENT_LINK_REASONS)[number] | 'unknown';

export interface TelegramSettings {
  liquidation: boolean;
  interest: boolean;
  maturity: boolean;
  rollover: boolean;
}

export interface TerminalView {
  wallet: string;
  version: string;
  connectedAt: string;
  lastSyncAt: string | null;
  port: number | null;
  settings: TelegramSettings;
  coins: Array<TriggerCoin & { priceNow: number | null }>;
  active: boolean;
  alertTo: string | null;
}

export interface TriggerSync {
  syncedAt: string;
  port: number;
  version: string;
  coins: TriggerCoin[];
}

export type AgentLinkAnswer =
  | { status: 'linked'; replaced: boolean }
  /** `expiresAt` is epoch ms. */
  | { status: 'press_start'; url: string; expiresAt: number }
  | { status: 'waiting' };

export interface BotClient {
  /** The bot links the code only for the wallet on screen, so the link names it. */
  requestLink(body: { keyHash: string; version: string }, key?: string): Promise<{ code: string; expiresAt: string }>;
  /** `waiting`: ask whether the wallet has a chat yet, without a new Start link. */
  requestAgentLink(body: SignedAgentLink & { version: string; waiting?: true }, key: string): Promise<AgentLinkAnswer>;
  getTerminal(key: string): Promise<void>;
  /** `wallet` is the wallet the bot sends alerts for, when its reply names one. */
  putTriggers(key: string, body: TriggerSync): Promise<{ settings: TelegramSettings; wallet: string | null }>;
  patchSettings(key: string, body: Partial<TelegramSettings>): Promise<TelegramSettings>;
  deleteTerminal(key: string): Promise<void>;
}

/** How a bot without the link wallet check refuses the field (Nest's whitelist). */
const OLD_BOT_NO_WALLET = /property wallet should not exist/;
/** How a bot older than the roll kind refuses it. */
const OLD_BOT_NO_ROLL_KIND = /property kind should not exist/;

export class BotAuthError extends Error {
  constructor(readonly reason: BotAuthReason) {
    super(`The Telegram bot refused this terminal's key (${reason}).`);
    this.name = 'BotAuthError';
  }
}

export class BotUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BotUnavailableError';
  }
}

/** The bot is older than the route. */
export class BotRouteMissingError extends Error {
  constructor() {
    super('The Telegram bot does not have this route.');
    this.name = 'BotRouteMissingError';
  }
}

/** The bot refused the signed link request, so it linked nothing. */
export class AgentLinkError extends Error {
  constructor(readonly reason: AgentLinkReason) {
    super(`The Telegram bot refused the link request (${reason}).`);
    this.name = 'AgentLinkError';
  }
}

export function botBaseUrl(env: NodeJS.ProcessEnv): string {
  const url = env.CROSSEX_BOT_URL?.trim();
  return (url ? url : DEFAULT_BOT_URL).replace(/\/+$/, '');
}

function reasonOf(body: unknown): BotAuthReason {
  const reason = (body as { reason?: unknown } | null)?.reason;
  return AUTH_REASONS.find((r) => r === reason) ?? 'unknown';
}

/** Null leaves the answer to the shared mapping: those errors do not say
 * whether the bot linked the key. */
function agentLinkRefusal(status: number, body: unknown): Error | null {
  if (status === 404) return new BotRouteMissingError();
  const reason = (body as { reason?: unknown } | null)?.reason;
  const isRefusal = status === 400 || status === 409 || (status === 401 && typeof reason === 'string');
  return isRefusal ? new AgentLinkError(AGENT_LINK_REASONS.find((r) => r === reason) ?? 'unknown') : null;
}

function agentLinkAnswer(body: unknown): AgentLinkAnswer {
  const answer = body as { status?: unknown; replaced?: unknown; url?: unknown; expiresAt?: unknown } | null;
  if (answer?.status === 'linked') return { status: 'linked', replaced: answer.replaced === true };
  if (answer?.status === 'waiting') return { status: 'waiting' };
  if (answer?.status === 'press_start' && typeof answer.url === 'string' && answer.url.startsWith(TELEGRAM_URL)) {
    const expiresAt = typeof answer.expiresAt === 'string' ? Date.parse(answer.expiresAt) : NaN;
    if (Number.isFinite(expiresAt)) return { status: 'press_start', url: answer.url, expiresAt };
  }
  throw new BotUnavailableError('The Telegram bot answered a link request with no usable link.');
}

function messageOf(body: unknown, status: number): string {
  const message = (body as { message?: unknown } | null)?.message;
  if (typeof message === 'string') return message;
  if (Array.isArray(message)) return message.join('; ');
  return `The Telegram bot answered ${status}.`;
}

type SettingsBody = { liquidation?: unknown; interest?: unknown; maturity?: unknown; rollover?: unknown };

const flagOf = (value: unknown): boolean => (typeof value === 'boolean' ? value : false);

function settingsOf(body: unknown): TelegramSettings {
  const settings = (body as { settings?: SettingsBody } | null)?.settings;
  if (typeof settings?.liquidation !== 'boolean' || typeof settings.interest !== 'boolean') {
    throw new BotUnavailableError('The Telegram bot answered with no alert settings.');
  }
  return {
    liquidation: settings.liquidation,
    interest: settings.interest,
    maturity: flagOf(settings.maturity),
    rollover: flagOf(settings.rollover),
  };
}

function walletOf(body: unknown): string | null {
  const wallet = (body as { wallet?: unknown } | null)?.wallet;
  return typeof wallet === 'string' && wallet !== '' ? wallet.toLowerCase() : null;
}

export interface BotClientOptions {
  baseUrl: string;
  fetchImpl: FetchLike;
  wallet?: () => string | null;
}

export function createBotClient(opts: BotClientOptions): BotClient {
  type Init = {
    key?: string;
    body?: unknown;
    withoutWallet?: boolean;
    timeoutMs?: number;
    refusal?: (status: number, body: unknown) => Error | null;
  };
  const call = async (method: string, route: string, init: Init = {}): Promise<unknown> => {
    const headers: Record<string, string> = {};
    if (init.key !== undefined) {
      headers['x-terminal-key'] = init.key;
      const wallet = init.withoutWallet ? null : (opts.wallet?.() ?? null);
      if (wallet !== null) headers['x-terminal-wallet'] = wallet.toLowerCase();
    }
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await opts.fetchImpl(`${opts.baseUrl}${BOT_PATH}${route}`, {
        method,
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(init.timeoutMs ?? BOT_TIMEOUT_MS),
      });
    } catch (err) {
      throw new BotUnavailableError(`The Telegram bot did not answer: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (res.status >= 500) throw new BotUnavailableError(`The Telegram bot answered ${res.status}.`);
    const body = await res.json().catch(() => null);
    const refusal = init.refusal?.(res.status, body) ?? null;
    if (refusal !== null) throw refusal;
    if (res.status === 401) throw new BotAuthError(reasonOf(body));
    if (!res.ok) throw new Error(messageOf(body, res.status));
    return body;
  };

  return {
    async requestLink(body, key) {
      const wallet = opts.wallet?.() ?? null;
      const send = (withWallet: boolean) =>
        call('POST', '/link-requests', {
          body: withWallet && wallet !== null ? { ...body, wallet: wallet.toLowerCase() } : body,
          key,
          withoutWallet: true,
        });
      // A bot older than the wallet check refuses the unknown field. Linking
      // without it still works there; that bot just does not check the wallet.
      const answer = await send(true).catch((err: unknown) => {
        if (wallet !== null && err instanceof Error && OLD_BOT_NO_WALLET.test(err.message)) return send(false);
        throw err;
      });
      const link = answer as { code?: unknown; expiresAt?: unknown } | null;
      if (typeof link?.code !== 'string' || typeof link.expiresAt !== 'string') {
        throw new BotUnavailableError('The Telegram bot answered a link request with no code.');
      }
      return { code: link.code, expiresAt: link.expiresAt };
    },
    async requestAgentLink(body, key) {
      return agentLinkAnswer(
        await call('POST', '/agent-links', {
          body,
          key,
          withoutWallet: true,
          timeoutMs: AGENT_LINK_TIMEOUT_MS,
          refusal: agentLinkRefusal,
        }),
      );
    },
    async getTerminal(key) {
      await call('GET', '/terminal', { key });
    },
    async putTriggers(key, body) {
      // A bot older than the roll kind refuses the field. That bot keys spread
      // and singles twins as one alert, so it gets the first twin only, as
      // before 1.7.6.
      const reply = await call('PUT', '/terminal/triggers', { key, body }).catch((err: unknown) => {
        if (!(err instanceof Error && OLD_BOT_NO_ROLL_KIND.test(err.message))) throw err;
        const coins = body.coins.map((c) => {
          const seen = new Set<string>();
          const rolls = c.rolls.flatMap(({ kind: _kind, ...roll }) => {
            const twin = `${roll.longVenue}:${roll.shortVenue}:${roll.maturity}`;
            if (seen.has(twin)) return [];
            seen.add(twin);
            return [roll];
          });
          return { ...c, rolls };
        });
        return call('PUT', '/terminal/triggers', { key, body: { ...body, coins } });
      });
      return { settings: settingsOf(reply), wallet: walletOf(reply) };
    },
    async patchSettings(key, body) {
      return settingsOf(await call('PATCH', '/terminal/settings', { key, body }));
    },
    async deleteTerminal(key) {
      try {
        await call('DELETE', '/terminal', { key });
      } catch (err) {
        if (!(err instanceof BotAuthError) || err.reason !== 'wallet-unlinked') throw err;
        await call('DELETE', '/terminal', { key, withoutWallet: true });
      }
    },
  };
}
