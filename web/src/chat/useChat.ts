import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../i18n';
import { CHAT_HISTORY_MAX, type ChatTurn, type ChatVoteKind } from '../api/sharing';
import { ChatStreamError, streamChat, type ChatProgress } from './chatStream';
import { uuid } from '../lib/uuid';
import { postChatVote } from './sharingApi';

export interface ChatQuestion {
  id: string;
  role: 'user';
  content: string;
  at: number;
  violation: boolean;
}

export type ChatFailure =
  | { kind: 'lost' }
  | { kind: 'stopped' }
  | { kind: 'server'; message: string; retryAt: number | null };

export interface ChatAnswer {
  id: string;
  role: 'bot';
  content: string;
  /** When the question went out: the positions the answer read are from then. */
  at: number;
  streaming: boolean;
  phase: string | null;
  requestId: string | null;
  followUps: string[];
  /** Source links of the answer: http(s) only, since the answer is untrusted. */
  sources: string[];
  vote: 'upvote' | 'downvote' | null;
  violation: boolean;
  failure: ChatFailure | null;
}

export type ChatMessage = ChatQuestion | ChatAnswer;

const PROGRESS_THROTTLE_MS = 100;
let sequence = 0;
const nextId = (prefix: string) => `${prefix}-${++sequence}`;

const isDone = (a: ChatAnswer) => !a.streaming && a.failure === null && !a.violation;

/** Only answered questions go back as history; failed, stopped and refused turns stay out. */
export function toHistory(messages: ChatMessage[]): ChatTurn[] {
  const out: ChatTurn[] = [];
  for (let i = 0; i + 1 < messages.length; i++) {
    const q = messages[i];
    const a = messages[i + 1];
    if (q.role !== 'user' || a.role !== 'bot' || q.violation || !isDone(a)) continue;
    out.push({ author: 'user', content: q.content, at: q.at }, { author: 'bot', content: a.content, at: a.at });
  }
  return out.slice(-CHAT_HISTORY_MAX);
}

/**
 * The conversation, held in memory only. Unmounting stops a running answer, so the owner
 * unmounts it to clear the chat.
 */
export function useChat({ onServerError }: { onServerError?: () => void } = {}) {
  const [messages, setMessagesState] = useState<ChatMessage[]>([]);
  const messagesRef = useRef<ChatMessage[]>([]);
  const [pending, setPending] = useState(false);
  const inflight = useRef<AbortController | null>(null);
  const conversationId = useRef(uuid());
  const onServerErrorRef = useRef(onServerError);
  onServerErrorRef.current = onServerError;

  const setMessages = useCallback((next: (prev: ChatMessage[]) => ChatMessage[]) => {
    messagesRef.current = next(messagesRef.current);
    setMessagesState(messagesRef.current);
  }, []);

  const patchAnswer = useCallback(
    (id: string, patch: (a: ChatAnswer) => ChatAnswer) =>
      setMessages((prev) => prev.map((m) => (m.id === id && m.role === 'bot' ? patch(m) : m))),
    [setMessages],
  );

  useEffect(() => () => inflight.current?.abort('reset'), []);

  const request = useCallback(
    async (question: string, history: ChatTurn[]) => {
      const id = nextId('bot');
      const controller = new AbortController();
      inflight.current = controller;
      setPending(true);
      setMessages((prev) => [
        ...prev,
        {
          id,
          role: 'bot',
          content: '',
          at: Date.now(),
          streaming: true,
          phase: null,
          requestId: null,
          followUps: [],
          sources: [],
          vote: null,
          violation: false,
          failure: null,
        },
      ]);

      // Frames can arrive every few milliseconds; render at most one in each window, and the last.
      let lastRender = 0;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let latest: ChatProgress | null = null;
      const render = () => {
        timer = null;
        lastRender = Date.now();
        const p = latest;
        if (p)
          patchAnswer(id, (a) =>
            a.streaming ? { ...a, content: p.text, phase: p.phase, requestId: p.requestId ?? a.requestId } : a,
          );
      };
      const onProgress = (p: ChatProgress) => {
        latest = p;
        const wait = PROGRESS_THROTTLE_MS - (Date.now() - lastRender);
        if (wait <= 0) render();
        else timer ??= setTimeout(render, wait);
      };

      try {
        const summary = await streamChat({ question, history, conversationId: conversationId.current }, { signal: controller.signal, onProgress });
        if (timer) clearTimeout(timer);
        if (summary.security_violation) {
          // A refused question may lean on the turns before it, so none of them go back as history.
          setMessages((prev) => prev.map((m) => (m.role === 'user' ? { ...m, violation: true } : m)));
          patchAnswer(id, (a) => ({
            ...a,
            streaming: false,
            content: t('chat.answer.violation'),
            requestId: summary.request_id,
            followUps: [],
            violation: true,
          }));
        } else {
          patchAnswer(id, (a) => ({
            ...a,
            streaming: false,
            content: summary.answer,
            requestId: summary.request_id,
            followUps: summary.follow_ups ?? [],
            sources: (summary.citations ?? []).flatMap((c) =>
              typeof c.source_url === 'string' && /^https?:\/\//i.test(c.source_url) ? [c.source_url] : [],
            ),
          }));
        }
      } catch (err) {
        if (timer) clearTimeout(timer);
        if (controller.signal.aborted) {
          if (controller.signal.reason === 'stop')
            patchAnswer(id, (a) => ({ ...a, streaming: false, failure: { kind: 'stopped' } }));
        } else if (err instanceof ChatStreamError && err.reason === 'server' && err.frame) {
          const { message, retryAfterSec } = err.frame;
          patchAnswer(id, (a) => ({
            ...a,
            streaming: false,
            failure: { kind: 'server', message, retryAt: retryAfterSec ? Date.now() + retryAfterSec * 1000 : null },
          }));
          onServerErrorRef.current?.();
        } else {
          patchAnswer(id, (a) => ({ ...a, streaming: false, failure: { kind: 'lost' } }));
        }
      } finally {
        if (inflight.current === controller) {
          inflight.current = null;
          setPending(false);
        }
      }
    },
    [patchAnswer, setMessages],
  );

  const ask = useCallback(
    (content: string) => {
      const text = content.trim();
      if (!text || inflight.current) return;
      const history = toHistory(messagesRef.current);
      setMessages((prev) => [...prev, { id: nextId('user'), role: 'user', content: text, at: Date.now(), violation: false }]);
      void request(text, history);
    },
    [request, setMessages],
  );

  /** Drops this answer and everything after it, then asks its question again. */
  const rerun = useCallback(
    (answerId: string) => {
      if (inflight.current) return;
      const list = messagesRef.current;
      const idx = list.findIndex((m) => m.id === answerId);
      let q = idx - 1;
      while (q >= 0 && list[q].role !== 'user') q--;
      if (idx < 0 || q < 0) return;
      const answer = list[idx] as ChatAnswer;
      if (answer.requestId && answer.failure === null) postChatVote({ requestId: answer.requestId, kind: 'regenerate' });
      setMessages((prev) => prev.slice(0, idx));
      void request(list[q].content, toHistory(list.slice(0, q)));
    },
    [request, setMessages],
  );

  const stop = useCallback(() => inflight.current?.abort('stop'), []);

  const reset = useCallback(() => {
    inflight.current?.abort('reset');
    inflight.current = null;
    setPending(false);
    conversationId.current = uuid();
    setMessages(() => []);
  }, [setMessages]);

  const vote = useCallback(
    (answerId: string, kind: Exclude<ChatVoteKind, 'regenerate'>) => {
      const answer = messagesRef.current.find((m): m is ChatAnswer => m.id === answerId && m.role === 'bot');
      if (!answer?.requestId) return;
      if (kind === 'copy') {
        postChatVote({ requestId: answer.requestId, kind });
        return;
      }
      if (answer.vote) return;
      patchAnswer(answerId, (a) => ({ ...a, vote: kind }));
      postChatVote({ requestId: answer.requestId, kind });
    },
    [patchAnswer],
  );

  return { messages, pending, ask, rerun, stop, reset, vote };
}
