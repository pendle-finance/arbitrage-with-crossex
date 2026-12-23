/**
 * The AI chat upstream. The local server is the only caller: the page's CSP
 * allows only its own origin. Answers are passed to the page as text frames
 * and never read as an instruction to act.
 */
import type { ChatErrorFrame, ChatRequest, ChatTurn, ChatVoteKind } from '../../../web/src/api/sharing';
import { CHAT_HISTORY_MAX, CHAT_QUESTION_MAX } from '../../../web/src/api/sharing';
import { CoreError } from '../../core/errors';
import { TTL } from '../cache';
import { FIT_SECTIONS, fitSnapshot, sizeOf } from './fit';
import type { AbortReason } from './service';
import { collateralHedgesOf, perpPairsOf, type SnapshotReads } from './snapshot';
import type { Snapshot, SnapshotDeal, SnapshotPerp } from './types';

/** The chat product the answers come from; the bot team set it up for this terminal, and it is also the platform. */
export const CHAT_PRODUCT = 'arbitrage_tool';
const CHAT_BASE = 'https://api-v2.pendle.finance/bff/v1/proxy-external';
export const CHAT_STREAM_URL = `${CHAT_BASE}/chat-bot/${CHAT_PRODUCT}/stream`;
export const CHAT_VOTE_URL = `${CHAT_BASE}/upvote-bot`;
export const CHAT_HEADERS: Record<string, string> = { 'x-sdk-ui-version': '0.0.0', 'x-peepo-app': 'boros' };

const IDLE_MS = 60_000;
const CEILING_MS = 180_000;
const RETRY_AFTER_DEFAULT_SEC = 60;
const PASSED_FRAMES = new Set(['start', 'status', 'text', 'clear', 'summary']);
const VOTE_KINDS: readonly ChatVoteKind[] = ['upvote', 'downvote', 'regenerate', 'copy'];
const TURN_MAX = 20_000;
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const APP_VERSION = /^[0-9A-Za-z.+-]{1,32}$/;

const CHAT_SCHEMA_VERSION = 1;
export const CHAT_CONTEXT_BUDGET_BYTES = 45_000;
const CONTEXT_ENVELOPE_BYTES = 1_000;
export const CHAT_BODY_BUDGET_BYTES = 95_000;

export type ChatAbortReason = AbortReason | 'ceiling' | 'closed';

export type StreamFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<Response>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

type ChatAsk = Omit<ChatRequest, 'conversationId'> & { conversationId?: string };

export function parseChatRequest(body: unknown): ChatAsk {
  if (!isRecord(body)) throw new CoreError('body must be an object', 'validation');
  const { question, history, conversationId } = body;
  if (conversationId !== undefined && (typeof conversationId !== 'string' || !CONVERSATION_ID.test(conversationId))) {
    throw new CoreError('conversationId is not valid', 'validation');
  }
  if (typeof question !== 'string' || question.trim() === '' || question.length > CHAT_QUESTION_MAX) {
    throw new CoreError(`question must be 1 to ${CHAT_QUESTION_MAX} characters`, 'validation');
  }
  if (history !== undefined && !Array.isArray(history)) throw new CoreError('history must be a list', 'validation');
  const turns: ChatTurn[] = (history ?? []).slice(-CHAT_HISTORY_MAX).map((raw: unknown) => {
    if (!isRecord(raw) || (raw.author !== 'user' && raw.author !== 'bot')) throw new CoreError('history author must be user or bot', 'validation');
    if (typeof raw.content !== 'string' || raw.content.length > TURN_MAX) throw new CoreError('history content is not valid', 'validation');
    if (typeof raw.at !== 'number' || !Number.isFinite(raw.at)) throw new CoreError('history at must be a time in ms', 'validation');
    return { author: raw.author, content: raw.content, at: raw.at };
  });
  return { question, history: turns, ...(conversationId === undefined ? {} : { conversationId }) };
}

export function parseChatVote(body: unknown): { requestId: string; kind: ChatVoteKind } {
  if (!isRecord(body)) throw new CoreError('body must be an object', 'validation');
  const { requestId, kind } = body;
  if (typeof requestId !== 'string' || requestId === '' || requestId.length > 200) throw new CoreError('requestId is not valid', 'validation');
  const found = VOTE_KINDS.find((k) => k === kind);
  if (!found) throw new CoreError(`kind must be ${VOTE_KINDS.join(', ')}`, 'validation');
  return { requestId, kind: found };
}

type ChatSection = 'deals' | 'perps' | 'boros' | 'liquidation' | 'balances' | 'borosAccounts' | 'account' | 'pnl';
type ChatStale = Partial<Record<ChatSection, { age_sec: number }>>;
type ChatOmitted = Partial<Record<ChatSection, { kept: number; total: number | null }>>;

type ReadName = Exclude<keyof SnapshotReads, 'borosLeftOut'>;

const REUSE_MS: Record<ReadName, number> = {
  account: TTL.live,
  positions: TTL.live,
  closedPositions: TTL.boros,
  fundingWindow: TTL.boros,
  feesWindow: TTL.boros,
  interest: TTL.trades,
  convertLoss: TTL.trades,
  borosMarkets: TTL.boros,
  borosCollaterals: TTL.boros,
};

const SECTION_READS: Record<ChatSection, readonly ReadName[]> = {
  account: ['account'],
  balances: ['account'],
  perps: ['positions', 'closedPositions', 'fundingWindow', 'feesWindow'],
  liquidation: ['account', 'positions'],
  boros: ['borosMarkets', 'borosCollaterals'],
  borosAccounts: ['borosMarkets', 'borosCollaterals'],
  deals: ['positions', 'borosMarkets', 'borosCollaterals'],
  pnl: ['positions', 'closedPositions', 'borosMarkets', 'fundingWindow', 'feesWindow', 'interest', 'convertLoss'],
};

function staleSections(reads: SnapshotReads, readAt: number): ChatStale {
  const out: ChatStale = {};
  for (const section of Object.keys(SECTION_READS) as ChatSection[]) {
    const ages = SECTION_READS[section].flatMap((read) => {
      const at = reads[read];
      return at !== null && readAt - at > REUSE_MS[read] ? [readAt - at] : [];
    });
    if (ages.length > 0) out[section] = { age_sec: Math.round(Math.max(...ages) / 1000) };
  }
  return out;
}

type ChatDeal = Omit<SnapshotDeal, 'maturity'> & { maturity: number | null };

/** `collateralHedgeQty`: the coins of this short that hedge Boros collateral. Absent when none do. */
type ChatPerp = SnapshotPerp & { collateralHedgeQty?: number };

type ChatSnapshot = Omit<Snapshot, 'app' | 'deals' | 'perps'> & {
  app: Pick<Snapshot['app'], 'version' | 'latestVersion' | 'updateAvailable'>;
  deals: ChatDeal[] | null;
  perps: ChatPerp[] | null;
};

export interface ChatClientContext {
  schema_version: number;
  app_version?: string;
  read_at: string;
  snapshot: ChatSnapshot | null;
  omitted: ChatOmitted;
  stale: ChatStale;
}

export interface ChatAccount {
  snapshot: Snapshot | null;
  reads?: SnapshotReads;
  readAt: number;
  appVersion: string | null;
}

const roundNumbers = (_key: string, value: unknown): unknown =>
  typeof value === 'number' && Number.isFinite(value) && !Number.isInteger(value) ? Number(value.toPrecision(6)) : value;

function leanOf(snapshot: Snapshot): ChatSnapshot {
  const { version, latestVersion, updateAvailable } = snapshot.app;
  const hedges = collateralHedgesOf(snapshot);
  const lean: ChatSnapshot = {
    ...snapshot,
    app: { version, latestVersion, updateAvailable },
    deals: snapshot.deals && [...snapshot.deals, ...perpPairsOf(snapshot)].map((d) => ({ ...d, maturity: d.maturity > 0 ? d.maturity : null })),
    perps: snapshot.perps && snapshot.perps.map((p) => ({
      ...p,
      feesUsd: p.feesUsd ? -p.feesUsd : p.feesUsd,
      collateralHedgeQty: p.side === 'short' ? hedges.get(p.symbol) : undefined,
    })),
  };
  return JSON.parse(JSON.stringify(lean, roundNumbers)) as ChatSnapshot;
}

export function chatClientContext(account: ChatAccount, snapshotBudget = CHAT_CONTEXT_BUDGET_BYTES - CONTEXT_ENVELOPE_BYTES): ChatClientContext {
  const envelope = {
    schema_version: CHAT_SCHEMA_VERSION,
    ...(account.appVersion !== null && APP_VERSION.test(account.appVersion) ? { app_version: account.appVersion } : {}),
    read_at: new Date(account.readAt).toISOString(),
  };
  if (!account.snapshot) return { ...envelope, snapshot: null, omitted: {}, stale: {} };
  const lean = leanOf(account.snapshot);
  const fitted = fitSnapshot(lean, snapshotBudget);
  const sent: ChatSnapshot = { ...fitted.snapshot };
  const omitted: ChatOmitted = { ...fitted.omitted };
  const { reads } = account;
  if (reads && reads.borosLeftOut > 0) {
    for (const section of ['boros', 'deals'] as const) {
      if (lean[section] !== null) omitted[section] = { kept: sent[section]?.length ?? 0, total: null };
    }
  }
  for (const section of FIT_SECTIONS) {
    if (omitted[section]?.kept === 0) sent[section] = null;
  }
  const stale: ChatStale = {};
  for (const [section, age] of Object.entries(reads ? staleSections(reads, account.readAt) : {}) as Array<[ChatSection, { age_sec: number }]>) {
    if (sent[section] !== null) stale[section] = age;
  }
  return { ...envelope, snapshot: sent, omitted, stale };
}

function contextWithin(account: ChatAccount, limit: number): ChatClientContext {
  let budget = limit - CONTEXT_ENVELOPE_BYTES;
  let context = chatClientContext(account, budget);
  while (sizeOf(context) > limit) {
    const rows = sizeOf(context.snapshot);
    budget = Math.min(budget, rows) - (sizeOf(context) - limit);
    const next = chatClientContext(account, budget);
    if (sizeOf(next.snapshot) >= rows) break;
    context = next;
  }
  return context;
}

export function chatUpstreamBody(req: ChatAsk, account: ChatAccount, ids: { userId: string; wallet: string }): object {
  const body = (history: ChatTurn[], context: ChatClientContext) => ({
    question: [{ type: 'text', content: req.question }],
    message_history: history.map((h) => ({
      author: h.author,
      is_bot: h.author === 'bot',
      content: h.content,
      timestamp: new Date(h.at).toISOString(),
    })),
    mode: 'command',
    platform: CHAT_PRODUCT,
    user_id: ids.userId,
    connected_wallet: ids.wallet,
    ...(req.conversationId === undefined ? {} : { conversation_id: req.conversationId }),
    client_context: context,
  });
  let context = contextWithin(account, CHAT_CONTEXT_BUDGET_BYTES);
  let history = req.history;
  while (history.length > 0 && sizeOf(body(history, context)) >= CHAT_BODY_BUDGET_BYTES) {
    history = history.slice(history[0].author === 'user' && history[1]?.author === 'bot' ? 2 : 1);
  }
  const over = sizeOf(body(history, context)) - CHAT_BODY_BUDGET_BYTES + 1;
  if (over > 0) context = contextWithin(account, sizeOf(context) - over);
  return body(history, context);
}

export function retryAfterSec(header: string | null, now: number): number {
  if (header === null) return RETRY_AFTER_DEFAULT_SEC;
  const text = header.trim();
  if (/^\d+$/.test(text)) return Math.max(1, Number(text));
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(1, Math.ceil((at - now) / 1000)) : RETRY_AFTER_DEFAULT_SEC;
}

const errorFrame = (frame: ChatErrorFrame): string => `data: ${JSON.stringify({ type: 'error', ...frame })}\n\n`;

function abortedFrame(reason: unknown): ChatErrorFrame | null {
  if (reason === 'off') return { category: 'validation', message: 'Data sharing is off, so the answer stopped.' };
  if (reason === 'login') return { category: 'validation', message: 'The Boros login changed, so the answer stopped.' };
  if (reason === 'ceiling') return { category: 'network', message: 'The answer took too long. Ask again.' };
  return null;
}

/** One SSE block: its `data:` lines as one parsed frame, or 'ping' for a
 * keepalive comment. */
function parseBlock(block: string): Record<string, unknown> | 'ping' | null {
  const lines = block.split(/\r?\n/);
  const data = lines
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim())
    .join('\n');
  if (!data) return lines.some((line) => line.startsWith(':')) ? 'ping' : null;
  try {
    const parsed: unknown = JSON.parse(data);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export interface ChatRun {
  fetchImpl: StreamFetch;
  body: object;
  /** Aborted with a ChatAbortReason. */
  signal: AbortSignal;
  write: (chunk: string) => void;
  /** Checked after each frame; false ends the answer as if sharing went Off. */
  isLive?: () => boolean;
  now?: () => number;
  idleMs?: number;
  ceilingMs?: number;
}

type Step = { done: boolean; value?: Uint8Array } | 'idle' | 'aborted';

/**
 * Streams one answer. Never throws. Every stream ends with the upstream's
 * `summary` frame or with a local `error` frame.
 */
export async function runChat(run: ChatRun): Promise<void> {
  const ctrl = new AbortController();
  const forward = (): void => ctrl.abort(run.signal.reason);
  if (run.signal.aborted) forward();
  else run.signal.addEventListener('abort', forward, { once: true });
  const ceiling = setTimeout(() => ctrl.abort('ceiling'), run.ceilingMs ?? CEILING_MS);
  const write = (chunk: string): void => {
    if (ctrl.signal.reason !== 'closed') run.write(chunk);
  };
  const failAborted = (): void => {
    const frame = abortedFrame(ctrl.signal.reason);
    if (frame) write(errorFrame(frame));
  };
  const aborted = new Promise<'aborted'>((resolve) => {
    if (ctrl.signal.aborted) resolve('aborted');
    else ctrl.signal.addEventListener('abort', () => resolve('aborted'), { once: true });
  });
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    let res: Response | 'aborted';
    try {
      res = await Promise.race([
        run.fetchImpl(CHAT_STREAM_URL, {
          method: 'POST',
          headers: { ...CHAT_HEADERS, 'content-type': 'application/json', accept: 'text/event-stream' },
          body: JSON.stringify(run.body),
          signal: ctrl.signal,
        }),
        aborted,
      ]);
    } catch {
      res = 'aborted';
      if (!ctrl.signal.aborted) {
        write(errorFrame({ category: 'network', message: 'Could not reach the chat service. Ask again.' }));
        return;
      }
    }
    if (res === 'aborted') return failAborted();
    if (res.status === 429) {
      void res.body?.cancel().catch(() => undefined);
      write(
        errorFrame({
          category: 'rate_limited',
          message: 'Too many questions in a minute. Wait, then ask again.',
          retryAfterSec: retryAfterSec(res.headers.get('retry-after'), (run.now ?? Date.now)()),
        }),
      );
      return;
    }
    if (!res.ok || !res.body) {
      void res.body?.cancel().catch(() => undefined);
      write(errorFrame({ category: 'network', message: `The chat service answered ${res.status}. Ask again.` }));
      return;
    }

    reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let sawSummary = false;
    const idleMs = run.idleMs ?? IDLE_MS;
    while (!sawSummary) {
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const idle = new Promise<'idle'>((resolve) => {
        idleTimer = setTimeout(() => resolve('idle'), idleMs);
      });
      const step: Step = await Promise.race([reader.read(), idle, aborted]);
      clearTimeout(idleTimer);
      if (step === 'aborted') return failAborted();
      if (step === 'idle') {
        write(errorFrame({ category: 'network', message: 'The answer stopped coming. Ask again.' }));
        return;
      }
      buffer += step.done ? decoder.decode() : decoder.decode(step.value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = step.done ? '' : (blocks.pop() ?? '');
      for (const block of blocks) {
        const frame = parseBlock(block);
        if (frame === 'ping') write(': ping\n\n');
        else if (frame && typeof frame.type === 'string' && PASSED_FRAMES.has(frame.type)) {
          write(`data: ${JSON.stringify(frame)}\n\n`);
          if (frame.type === 'summary') sawSummary = true;
        }
        if (sawSummary) break;
        if (run.isLive && !run.isLive()) {
          ctrl.abort('off');
          return failAborted();
        }
      }
      if (step.done) break;
    }
    if (!sawSummary) write(errorFrame({ category: 'network', message: 'The answer ended early. Ask again.' }));
  } catch {
    // A connection reset mid-answer rejects reader.read(). Nothing may escape:
    // the route does not await this, and an unhandled rejection stops the
    // whole server, trading engine included.
    if (ctrl.signal.aborted) failAborted();
    else write(errorFrame({ category: 'network', message: 'The answer stopped coming. Ask again.' }));
  } finally {
    clearTimeout(ceiling);
    run.signal.removeEventListener('abort', forward);
    reader?.cancel().catch(() => undefined);
  }
}
