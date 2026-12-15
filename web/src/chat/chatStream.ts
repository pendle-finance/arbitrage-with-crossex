import { apiUrl, authHeader } from '../api/client';
import type { ChatErrorFrame, ChatRequest } from '../api/sharing';

export interface ChatSummary {
  type: 'summary';
  request_id: string;
  answer: string;
  security_violation: boolean;
  follow_ups?: string[];
  citations?: Array<{ source_url: string | null; source_text: string }>;
}

type Frame =
  | { type: 'start'; request_id: string }
  | { type: 'status'; phase: string; content?: string }
  | { type: 'text'; round: number; content: string }
  | { type: 'clear'; round: number | null }
  | ChatSummary
  | ({ type: 'error' } & ChatErrorFrame);

export interface ChatProgress {
  requestId: string | null;
  phase: string | null;
  text: string;
}

/** `lost`: the stream failed, stalled or ended with no summary. `server`: the local server sent an error. */
export class ChatStreamError extends Error {
  constructor(
    readonly reason: 'lost' | 'server',
    readonly frame: ChatErrorFrame | null = null,
  ) {
    super(frame?.message ?? reason);
    this.name = 'ChatStreamError';
  }
}

export const CHAT_IDLE_TIMEOUT_MS = 60_000;
export const CHAT_CEILING_MS = 3 * 60_000;

// One SSE block is the lines up to a blank line. `: ping` comment lines keep an idle stream alive
// and carry no frame. The error frame may come as `event: error` or as `type: 'error'` in the data.
function parseBlock(block: string): Frame | null {
  let event: string | null = null;
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trim());
  }
  if (data.length === 0) return null;
  try {
    const parsed = JSON.parse(data.join('\n')) as Record<string, unknown>;
    if (event === 'error' && parsed.type === undefined) return { ...(parsed as unknown as ChatErrorFrame), type: 'error' };
    return typeof parsed.type === 'string' ? (parsed as unknown as Frame) : null;
  } catch {
    return null;
  }
}

function readWithIdleTimeout<T>(read: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ChatStreamError('lost')), ms);
    read.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

async function* readFrames(
  body: ReadableStream<Uint8Array>,
  idleTimeoutMs: number,
  cancelled: Promise<never>,
): AsyncGenerator<Frame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await Promise.race([readWithIdleTimeout(reader.read(), idleTimeoutMs), cancelled]);
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = done ? '' : (blocks.pop() ?? '');
      for (const block of blocks) {
        const frame = parseBlock(block);
        if (frame) yield frame;
      }
      if (done) return;
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
}

async function errorFromResponse(resp: Response): Promise<ChatStreamError> {
  let body: unknown = null;
  try {
    body = await resp.json();
  } catch {
    return new ChatStreamError('lost');
  }
  const b = body as { ok?: boolean; error?: ChatErrorFrame } & Partial<ChatErrorFrame>;
  const err = b.ok === false ? b.error : b;
  if (!err || typeof err.message !== 'string') return new ChatStreamError('lost');
  const header = Number(resp.headers.get('retry-after'));
  const retryAfterSec = err.retryAfterSec ?? (Number.isFinite(header) && header > 0 ? header : undefined);
  return new ChatStreamError('server', {
    category: err.category ?? 'unknown',
    message: err.message,
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
  });
}

/**
 * Asks the local server and reads its event stream. Resolves with the summary, whose answer
 * replaces the streamed text. Throws ChatStreamError, or the abort reason when `signal` aborts.
 */
export async function streamChat(
  request: ChatRequest,
  {
    signal,
    onProgress,
    idleTimeoutMs = CHAT_IDLE_TIMEOUT_MS,
    ceilingMs = CHAT_CEILING_MS,
  }: {
    signal: AbortSignal;
    onProgress?: (progress: ChatProgress) => void;
    idleTimeoutMs?: number;
    ceilingMs?: number;
  },
): Promise<ChatSummary> {
  // A stop or the ceiling cancels the response body, which closes the connection. The signal is
  // not handed to fetch: the test environment's AbortSignal is not the one Node's fetch accepts.
  let cancel: (reason: unknown) => void = () => undefined;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = reject;
  });
  cancelled.catch(() => undefined);
  const abort = () => cancel(signal.reason);
  if (signal.aborted) abort();
  signal.addEventListener('abort', abort, { once: true });
  const ceiling = setTimeout(() => cancel(new ChatStreamError('lost')), ceilingMs);
  const fail = (err: unknown): never => {
    if (signal.aborted) throw signal.reason;
    throw err instanceof ChatStreamError ? err : new ChatStreamError('lost');
  };

  const fetching = fetch(apiUrl('/chat'), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { ...authHeader(), 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify(request),
  });
  try {
    let resp: Response;
    try {
      resp = await Promise.race([fetching, cancelled]);
    } catch (err) {
      fetching.then((r) => r.body?.cancel().catch(() => undefined), () => undefined);
      return fail(err);
    }
    if (!resp.ok) return fail(await Promise.race([errorFromResponse(resp), cancelled]).catch((err: unknown) => err));
    if (!resp.body) return fail(new ChatStreamError('lost'));

    let requestId: string | null = null;
    let round: number | null = null;
    let text = '';
    let phase: string | null = null;
    let summary: ChatSummary | null = null;
    try {
      for await (const frame of readFrames(resp.body, idleTimeoutMs, cancelled)) {
        switch (frame.type) {
          case 'start':
            requestId = frame.request_id;
            break;
          case 'status':
            phase = frame.phase;
            break;
          case 'text':
            if (frame.round !== round) {
              round = frame.round;
              text = '';
            }
            text += frame.content;
            break;
          case 'clear':
            if (frame.round === null || frame.round === round) text = '';
            break;
          case 'summary':
            summary = frame;
            break;
          case 'error':
            throw new ChatStreamError('server', frame);
        }
        onProgress?.({ requestId, phase, text });
      }
    } catch (err) {
      return fail(err);
    }
    if (!summary) return fail(new ChatStreamError('lost'));
    return summary;
  } finally {
    clearTimeout(ceiling);
    signal.removeEventListener('abort', abort);
  }
}
