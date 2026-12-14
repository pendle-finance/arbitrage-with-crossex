/**
 * Data sharing and the AI chat.
 *
 *   GET  /api/sharing          — the switch, what locks it, the last send
 *   PUT  /api/sharing          — { on } (On refused while locked; Off always works)
 *   POST /api/sharing/events   — events only the page sees (dropped while Off)
 *   POST /api/chat             — one answer as text/event-stream (refused while Off)
 *   POST /api/chat/vote        — a vote on an answer (refused while Off)
 *
 * The chat routes only return text: nothing in an answer is read as an action.
 */
import { PassThrough } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { FetchLike } from '../../core/boros/client';
import { CoreError } from '../../core/errors';
import type { AppDeps } from '../app';
import { refuse } from '../errorReply';
import {
  CHAT_HEADERS,
  CHAT_VOTE_URL,
  chatUpstreamBody,
  parseChatRequest,
  parseChatVote,
  runChat,
  type StreamFetch,
} from '../sharing/chat';
import { SUBMIT_HEADER, SUBMIT_ID } from '../../../web/src/api/sharing';
import { resolveCollateralPricesUsd, type BorosMarket } from '../../core/boros/client';
import type { TtlCache } from '../cache';
import {
  borosEvent,
  borosPreviewEvent,
  commandAcceptedEvent,
  isCommandRoute,
  jobRunOf,
  orderCancelEvent,
  refusedSendEvent,
  type BorosMarketLookup,
  type BorosRoute,
  type JobRoute,
} from '../sharing/borosEvents';
import { pageEvent, parsePageEvent, previewEvent } from '../sharing/events';
import { LOCKED_MESSAGE, type SharingService } from '../sharing/service';
import { renderSnapshotForChat } from '../sharing/snapshot';

const TURN_ON_FIRST = 'Turn on data sharing first.';
const NO_SNAPSHOT = "The trader's terminal could not read its data just now.";
const VOTE_TIMEOUT_MS = 10_000;

const BOROS_ROUTES: Record<string, BorosRoute> = {
  '/api/boros/pair/execute': 'pair',
  '/api/boros/roll/execute': 'roll',
  '/api/boros/pair/market/:marketId/cancel-and-close': 'close-market',
};

const BOROS_PREVIEWS: Record<string, 'pair' | 'roll'> = {
  '/api/boros/pair/simulate': 'pair',
  '/api/boros/roll/simulate': 'roll',
};

/** Sends a press can name, other than the Boros sends. */
const JOB_ROUTES: Array<[RegExp, JobRoute]> = [
  [/^\/api\/deals$/, 'deals'],
  [/^\/api\/deals\/:id\/\w+$/, 'deal-command'],
  [/^\/api\/rebalance$/, 'rebalance'],
  [/^\/api\/rebalance\/:id\/\w+$/, 'rebalance-command'],
  [/^\/api\/twap$/, 'twap'],
  [/^\/api\/twap\/:id\/\w+$/, 'twap-command'],
  [/^\/api\/transfer$/, 'transfer'],
];

/** Market facts from the market list the Boros routes keep cached; never fetches. */
export function borosMarketLookup(cache: TtlCache): BorosMarketLookup {
  return (marketId) => {
    const markets = cache.peek<BorosMarket[]>('boros:markets:quote') ?? cache.peek<BorosMarket[]>('boros:markets');
    const market = markets?.find((m) => m.marketId === marketId);
    if (!markets || !market) return null;
    return {
      maturity: Number.isInteger(market.maturity) ? market.maturity : null,
      venue: market.venue,
      base: market.base,
      priceUsd: resolveCollateralPricesUsd(markets).get(market.tokenId) ?? null,
    };
  };
}

const submitIdOf = (header: unknown): string | null => (typeof header === 'string' && SUBMIT_ID.test(header) ? header : null);

/** Open Orders' cancel: the only send a press names that is not a POST. */
const ORDER_CANCEL_ROUTE = '/api/orders/:id';

/** Routes that start or change a trade, a job or a transfer: a send follows soon after. */
const ACTION_ROUTES =
  /^\/api\/(deals|deals\/:id\/\w+|rebalance|rebalance\/:id\/\w+|twap|twap\/:id\/\w+|transfer|boros\/(pair|roll)\/execute|boros\/pair\/market\/:marketId\/cancel-and-close)$/;

/** An open ticket posts the same preview every 3 s; one is recorded per window. */
const PREVIEW_REPEAT_MS = 300_000;

/** Body keys that move with the book: a maker leg's price, an auto slippage
 * tolerance, a fee. A quote re-sent as they move is the same ticket. A
 * tolerance the trader typed is left out too; it cannot be told apart. */
const BOOK_KEYS = /price|apr|slippage|fee/i;

/** When each request reached the server. Fastify's `reply.elapsedTime` reads 0
 * inside `onSend`, so the send's start is stamped here. */
const startedAt = new WeakMap<object, number>();

/** Register as an `onRequest` hook beside `sharingHook`. */
export async function sharingRequestStart(req: FastifyRequest): Promise<void> {
  startedAt.set(req, Date.now());
}

/**
 * Records the preview and send events from the routes' own answers, so those
 * routes stay as they are, and links a send to the press named in its
 * `x-sharing-submit` header. Never changes or delays the answer: recording
 * only changes the queue in memory, and the queue file is written later.
 */
export function sharingHook(sharing: SharingService, opts: { borosMarket?: BorosMarketLookup } = {}) {
  const previewsSeen = new Map<string, number>();
  const firstPreview = (route: string, body: unknown, now: number): boolean => {
    for (const [key, at] of previewsSeen) if (now - at >= PREVIEW_REPEAT_MS) previewsSeen.delete(key);
    const key = `${route} ${JSON.stringify(body ?? null, (k, v: unknown) => (BOOK_KEYS.test(k) ? undefined : v))}`;
    if (previewsSeen.has(key)) return false;
    previewsSeen.set(key, now);
    return true;
  };
  return async (req: FastifyRequest, reply: FastifyReply, payload: unknown): Promise<unknown> => {
    try {
      const route = req.routeOptions.url ?? '';
      const orderCancel = req.method === 'DELETE' && route === ORDER_CANCEL_ROUTE;
      if ((req.method !== 'POST' && !orderCancel) || !route.startsWith('/api/')) return payload;
      if (orderCancel || ACTION_ROUTES.test(route)) sharing.nudge();
      if (typeof payload !== 'string' || sharing.context() === null) return payload;
      const now = Date.now();
      const status = reply.statusCode;
      const submitId = submitIdOf(req.headers?.[SUBMIT_HEADER]);
      let event = null;
      if (route === '/api/preview' && status < 300 && firstPreview(route, req.body, now)) {
        event = previewEvent(req.body, JSON.parse(payload), now);
      }
      const quote = BOROS_PREVIEWS[route];
      if (quote && status < 300 && firstPreview(route, req.body, now)) {
        event = borosPreviewEvent(quote, req.body, JSON.parse(payload), now, opts.borosMarket);
      }
      // When the send reached the server, which is before any record it changed.
      const sentAt = Math.min(now, startedAt.get(req) ?? now);
      const boros = BOROS_ROUTES[route];
      if (boros) event = borosEvent(boros, req.body, req.params, status, JSON.parse(payload), now, { submitId, market: opts.borosMarket, sentAt });
      const job = submitId === null ? undefined : orderCancel ? 'order-cancel' : JOB_ROUTES.find(([pattern]) => pattern.test(route))?.[1];
      if (job && submitId !== null) {
        const answer: unknown = JSON.parse(payload);
        if (status >= 400) event = refusedSendEvent(job, route, req.body, req.params, status, answer, submitId, now);
        else {
          if (job === 'order-cancel') event = orderCancelEvent(answer, submitId, now);
          else event = commandAcceptedEvent(job, route, req.body, req.params, status, answer, submitId, now);
          const runId = jobRunOf(job, req.params, req.body, answer);
          if (runId !== null) sharing.link(runId, submitId, sentAt, job === 'order-cancel' || isCommandRoute(job) ? 'command' : 'start');
        }
      }
      if (event) sharing.record(event);
    } catch {
      // Recording is best effort; the route's answer goes out unchanged.
    }
    return payload;
  };
}

export function sharingRoutes(deps: AppDeps) {
  const sharing = (): SharingService => {
    if (!deps.sharing) throw new CoreError('Data sharing is not set up on this server.', 'not-configured');
    return deps.sharing.service;
  };
  const streamFetch: StreamFetch = deps.sharing?.chatFetch ?? ((url, init) => fetch(url, init));
  const voteFetch: FetchLike = deps.sharing?.voteFetch ?? (globalThis.fetch as unknown as FetchLike);
  const offRefusal = (reply: FastifyReply) =>
    refuse(reply, { code: 403, category: 'validation', message: TURN_ON_FIRST, retryable: false });

  return async function plugin(app: FastifyInstance): Promise<void> {
    app.get('/sharing', async (_req, reply) => {
      const service = sharing();
      await service.checkLogin();
      return reply.ok(service.state());
    });

    app.put('/sharing', async (req, reply) => {
      const on = (req.body as { on?: unknown } | null)?.on;
      if (typeof on !== 'boolean') throw new CoreError('on must be true or false', 'validation');
      const service = sharing();
      await service.checkLogin();
      const { locked } = service.state();
      if (on && locked) return refuse(reply, { code: 409, category: 'validation', message: LOCKED_MESSAGE[locked], retryable: false });
      return reply.ok(service.setOn(on));
    });

    app.post('/sharing/asked', async (_req, reply) => reply.ok(sharing().markAsked()));

    app.post('/sharing/events', async (req, reply) => {
      const service = sharing();
      if (service.context() === null) return reply.code(204).send();
      service.record(pageEvent(parsePageEvent(req.body), Date.now()));
      return reply.code(204).send();
    });

    app.post('/chat', async (req, reply) => {
      const service = sharing();
      const body = parseChatRequest(req.body);
      const ctx = service.context();
      if (!ctx && service.state().saved)
        return refuse(reply, { code: 403, category: 'validation', message: LOCKED_MESSAGE.login, retryable: false });
      if (!ctx) return offRefusal(reply);
      const snapshot = await service.snapshot(ctx).catch(() => null);
      if (!service.isLive(ctx)) return offRefusal(reply);
      const context = snapshot ? renderSnapshotForChat(snapshot) : NO_SNAPSHOT;

      const ctrl = new AbortController();
      const unwatch = service.watch(ctrl);
      const stream = new PassThrough();
      reply.raw.on('close', () => {
        if (!reply.raw.writableFinished) ctrl.abort('closed');
      });
      void runChat({
        fetchImpl: streamFetch,
        body: chatUpstreamBody(body, context, ctx.userId, Date.now()),
        signal: ctrl.signal,
        write: (chunk) => stream.write(chunk),
        isLive: () => service.isLive(ctx),
        ...deps.sharing?.chatTimeouts,
      })
        .catch(() => undefined)
        .finally(() => {
          unwatch();
          stream.end();
        });
      return reply
        .code(200)
        .header('content-type', 'text/event-stream; charset=utf-8')
        .header('cache-control', 'no-cache, no-transform')
        .header('x-accel-buffering', 'no')
        .send(stream);
    });

    app.post('/chat/vote', async (req, reply) => {
      const service = sharing();
      const vote = parseChatVote(req.body);
      if (!service.context()) return offRefusal(reply);
      let ok = false;
      try {
        const res = await voteFetch(CHAT_VOTE_URL, {
          method: 'POST',
          headers: { ...CHAT_HEADERS, 'content-type': 'application/json' },
          body: JSON.stringify({ request_id: vote.requestId, interaction_type: vote.kind }),
          signal: AbortSignal.timeout(VOTE_TIMEOUT_MS),
        });
        ok = res.ok;
      } catch {
        ok = false;
      }
      if (!ok) return refuse(reply, { code: 502, category: 'network', message: 'The chat service did not take the vote.', retryable: true });
      return reply.code(204).send();
    });
  };
}
