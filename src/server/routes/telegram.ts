import type { FastifyInstance } from 'fastify';
import { interestFloors } from '../../core/alerts/interestPrice';
import type { TelegramInfo } from '../../../web/src/api/types';
import { CoreError } from '../../core/errors';
import type { AppDeps } from '../app';
import { refuse } from '../errorReply';
import { BotAuthError, type BotAuthReason, botBaseUrl, type TelegramSettings } from '../telegram/botClient';
import { deleteTelegramKey, readTelegramKey } from '../telegram/keyFile';
import type { TelegramAuth } from '../telegram/status';

const BOT_NOT_AVAILABLE = 'Telegram alerts are not available yet. Try again later.';
const BOT_SILENT = 'The Telegram bot did not answer. Try again later.';
const NOT_CONNECTED = 'This terminal is not connected to Telegram alerts. Click Set up to connect it.';
const BOT_UNREACHABLE = 'Could not reach the bot. Try again, or remove this terminal on the Boros alerts page.';
const LINK_REFUSALS: Partial<Record<BotAuthReason, string>> = {
  'agent-not-approved': 'Log in again, then set up Telegram.',
  stale: "Check this computer's clock, then set up Telegram again.",
};
const SETTING_NAMES = ['liquidation', 'interest', 'maturity', 'rollover'] as const;
const FIRST_SYNC_WAIT_MS = 5_000;

type Telegram = NonNullable<AppDeps['telegram']>;

function stateOf(hasKey: boolean, linkPending: boolean, auth: TelegramAuth | null): TelegramInfo['state'] {
  if (!hasKey || linkPending || auth === 'pending') return 'none';
  if (auth === 'replaced') return 'replaced';
  if (auth === 'removed') return 'removed';
  return 'connected';
}

function parseSettings(body: unknown): Partial<TelegramSettings> {
  const raw = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const settings: Partial<TelegramSettings> = {};
  for (const name of SETTING_NAMES) {
    const value = raw[name];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw new CoreError(`${name} must be true or false`, 'validation');
    settings[name] = value;
  }
  if (Object.keys(settings).length === 0) {
    throw new CoreError('Send liquidation, interest, maturity or rollover as true or false.', 'validation');
  }
  return settings;
}

export function telegramRoutes(deps: AppDeps) {
  const telegram = (): Telegram => {
    if (!deps.telegram) throw new CoreError('Telegram alerts are not set up on this server.', 'not-configured');
    return deps.telegram;
  };

  const hasKey = (t: Telegram): boolean => {
    const check = t.link.checking();
    return check === null ? readTelegramKey(deps.dataDir) !== null : check.hadKey;
  };

  const awaitFirstSync = async (t: Telegram): Promise<void> => {
    if (t.status.auth !== null || t.status.lastSyncError !== null || !hasKey(t)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, FIRST_SYNC_WAIT_MS);
    });
    await Promise.race([t.sync.idle(), cap]);
    clearTimeout(timer);
  };

  const syncNow = async (t: Telegram): Promise<void> => {
    t.sync.requestSync('settings');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, FIRST_SYNC_WAIT_MS);
    });
    await Promise.race([t.sync.idle(), cap]);
    clearTimeout(timer);
  };

  const info = (t: Telegram): TelegramInfo => {
    const linkPending = t.link.status().status === 'pending' && t.status.unlinkedWallet === null;
    const keyed = hasKey(t);
    const state = stateOf(keyed, linkPending, t.status.auth);
    const alertsPageUrl = `${botBaseUrl(process.env)}/alerts`;
    const floors = interestFloors();
    if (!keyed) return { connected: false, state, settings: null, lastSyncAt: null, lastSyncError: null, alertsPageUrl, floors };
    return {
      connected: state === 'connected',
      state,
      settings: state === 'connected' ? t.status.settings : null,
      lastSyncAt: t.status.lastSyncAt,
      lastSyncError: t.status.lastSyncError,
      ...(t.status.alertWallet ? { alertWallet: t.status.alertWallet } : {}),
      ...(t.status.unlinkedWallet ? { unlinkedWallet: t.status.unlinkedWallet } : {}),
      alertsPageUrl,
      floors,
    };
  };

  return async function plugin(app: FastifyInstance): Promise<void> {
    app.get('/telegram', async (req, reply) => {
      const t = telegram();
      // ?fresh=1 (the Telegram row opening): ask the bot now, not at the next
      // 5-minute sync, so a wallet stopped on the bot page shows here at once.
      if ((req.query as { fresh?: string } | undefined)?.fresh === '1' && hasKey(t)) await syncNow(t);
      else await awaitFirstSync(t);
      return reply.ok(info(t));
    });

    app.post('/telegram/link', async (req, reply) => {
      const t = telegram();
      const body = req.body as { addWallet?: unknown; wallet?: unknown } | null;
      const wallet = t.wallet?.();
      if (wallet && body?.wallet !== undefined &&
          (typeof body.wallet !== 'string' || body.wallet.toLowerCase() !== wallet.toLowerCase())) {
        return refuse(reply, { code: 409, category: 'validation', message: 'Log in again, then set up Telegram.', retryable: false });
      }
      try {
        return reply.ok(await t.link.start({ addWallet: body?.addWallet === true }));
      } catch (err) {
        const message = err instanceof BotAuthError ? LINK_REFUSALS[err.reason] : undefined;
        if (message !== undefined) return refuse(reply, { code: 409, category: 'validation', message, retryable: false });
        return refuse(reply, { code: 503, category: 'network', message: BOT_NOT_AVAILABLE, retryable: true });
      }
    });

    app.get('/telegram/link', async (_req, reply) => reply.ok(telegram().link.status()));

    app.delete('/telegram/link', async (_req, reply) => {
      const t = telegram();
      await t.link.cancel();
      return reply.ok(t.link.status());
    });

    app.patch('/telegram/settings', async (req, reply) => {
      const t = telegram();
      const settings = parseSettings(req.body);
      const key = readTelegramKey(deps.dataDir);
      if (key === null) return refuse(reply, {
        code: 409,
        category: 'validation',
        message: NOT_CONNECTED,
        retryable: false,
      });
      try {
        t.status.setSettings(await t.bot.patchSettings(key.key, settings));
      } catch (err) {
        if (!(err instanceof BotAuthError)) return refuse(reply, {
          code: 503,
          category: 'network',
          message: BOT_SILENT,
          retryable: true,
        });
        const wallet = t.wallet?.()?.toLowerCase() ?? null;
        if (err.reason === 'wallet-unlinked' && wallet !== null) t.status.setUnlinkedWallet(wallet);
        else t.status.setAuth(err.reason);
        return refuse(reply, { code: 409, category: 'validation', message: NOT_CONNECTED, retryable: false });
      }
      return reply.ok(info(t));
    });

    app.delete('/telegram', async (_req, reply) => {
      const t = telegram();
      t.link.stop();
      await t.link.settled();
      const key = readTelegramKey(deps.dataDir);
      if (key !== null) {
        try {
          await t.bot.deleteTerminal(key.key);
        } catch (err) {
          if (!(err instanceof BotAuthError)) return refuse(reply, {
            code: 503,
            category: 'network',
            message: BOT_UNREACHABLE,
            retryable: true,
          });
        }
      }
      deleteTelegramKey(deps.dataDir);
      t.status.setAuth(null);
      t.status.clearSync();
      t.status.setUnlinkedWallet(null);
      return reply.ok(info(t));
    });
  };
}
