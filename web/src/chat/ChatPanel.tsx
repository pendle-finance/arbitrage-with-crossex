import { useQueryClient } from '@tanstack/react-query';
import {
  ArrowUp,
  ArrowUpRight,
  Check,
  Copy,
  MessageSquarePlus,
  RotateCcw,
  Square,
  ThumbsDown,
  ThumbsUp,
  X,
} from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { CHAT_QUESTION_MAX, CONTACT_BOROS_URL } from '../api/sharing';
import { IconButton } from '../components/IconButton';
import { Spinner } from '../components/Spinner';
import { localizeServerText } from '../i18n/serverMessages';
import { fmtClock } from '../lib/fmt';
import { useNow } from '../lib/useNow';
import { AnswerMarkdown } from './AnswerMarkdown';
import { postSharingEvent, sharingKey } from './sharingApi';
import { useChat, type ChatAnswer, type ChatFailure } from './useChat';

const NEAR_BOTTOM_PX = 40;
const COUNT_FROM = CHAT_QUESTION_MAX - 100;

function useHeight(ref: RefObject<HTMLElement>): number {
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setHeight(el.getBoundingClientRect().height);
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return height;
}

function usePhaseLabel(phase: string | null): string {
  const { t } = useTranslation();
  switch (phase) {
    case 'retrieval':
      return t('chat.phase.retrieval');
    case 'retrieval_done':
      return t('chat.phase.retrievalDone');
    case 'answer':
      return t('chat.phase.answer');
    case 'evaluation':
      return t('chat.phase.evaluation');
    default:
      return t('chat.phase.thinking');
  }
}

const Prompt = ({ children, onClick, disabled }: { children: ReactNode; onClick: () => void; disabled?: boolean }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    className="rounded border border-ink-700 px-3 py-2 text-left text-[12px] leading-[1.4] text-ink-200 transition-colors hover:bg-wash/[0.05] hover:text-ink-50 focus:outline-none focus-visible:ring-1 focus-visible:ring-ink-300 disabled:cursor-not-allowed disabled:opacity-50"
  >
    {children}
  </button>
);

function Failed({ failure, onRetry, busy }: { failure: Exclude<ChatFailure, { kind: 'stopped' }>; onRetry: () => void; busy: boolean }) {
  const { t } = useTranslation();
  const now = useNow(1_000);
  const wait = failure.kind === 'server' && failure.retryAt !== null ? Math.ceil((failure.retryAt - now) / 1000) : 0;
  const text =
    failure.kind === 'lost'
      ? t('chat.failed.lost')
      : failure.retryAt !== null
        ? wait > 0
          ? t('chat.failed.limited', { n: wait })
          : t('chat.failed.limitedNow')
        : t('chat.failed.server', { message: localizeServerText(failure.message) });
  return (
    <div role="alert" className="flex items-center justify-between gap-3 rounded border border-gold/45 bg-gold/10 px-3 py-2 text-[12px] text-ink-100">
      <span className="num">{text}</span>
      <button type="button" className="btn-ghost-xs" disabled={busy || wait > 0} onClick={onRetry}>
        {t('chat.failed.tryAgain')}
      </button>
    </div>
  );
}

function Answer({
  answer,
  isLast,
  busy,
  onAsk,
  onRerun,
  onVote,
}: {
  answer: ChatAnswer;
  isLast: boolean;
  busy: boolean;
  onAsk: (text: string) => void;
  onRerun: () => void;
  onVote: (kind: 'upvote' | 'downvote' | 'copy') => void;
}) {
  const { t } = useTranslation();
  const phase = usePhaseLabel(answer.phase);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1_500);
    return () => clearTimeout(timer);
  }, [copied]);

  const { failure } = answer;
  if (failure && failure.kind !== 'stopped') return <Failed failure={failure} onRetry={onRerun} busy={busy} />;

  const done = !answer.streaming && failure === null;
  const copy = () => {
    void navigator.clipboard?.writeText(answer.content).then(() => setCopied(true), () => undefined);
    onVote('copy');
  };
  return (
    <>
      {answer.content !== '' && <AnswerMarkdown text={answer.content} />}
      {answer.streaming && (
        <div className="flex items-center gap-2 text-[12px] text-ink-400">
          <Spinner label={phase} /> {phase}
        </div>
      )}
      {failure?.kind === 'stopped' && (
        <div className="-mt-1.5 flex items-center justify-between gap-3 text-[12px] text-ink-400">
          {t('chat.answer.stopped')}
          <button type="button" className="btn-ghost-xs" disabled={busy} onClick={onRerun}>
            {t('chat.failed.tryAgain')}
          </button>
        </div>
      )}
      {done && (
        <>
          {!answer.violation && (
            <p className="num -mt-1.5 text-[12px] text-ink-400">{t('chat.answer.asOf', { time: fmtClock(answer.at) })}</p>
          )}
          <div className="-mt-1 flex items-center justify-end gap-1">
            {answer.sources.length > 0 && (
              <span className="mr-auto flex flex-wrap items-center gap-1 text-[12px] text-ink-400">
                {t('chat.answer.sources')}
                {answer.sources.map((url, i) => (
                  <a key={`${i}:${url}`} href={url} target="_blank" rel="noopener noreferrer" className="btn-link">
                    [{i + 1}]
                  </a>
                ))}
              </span>
            )}
            <IconButton label={copied ? t('chat.answer.copied') : t('chat.answer.copy')} onClick={copy}>
              {copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
            </IconButton>
            <IconButton
              label={t('chat.answer.good')}
              pressed={answer.vote === 'upvote'}
              disabled={answer.vote !== null}
              onClick={() => onVote('upvote')}
            >
              <ThumbsUp size={14} aria-hidden fill={answer.vote === 'upvote' ? 'currentColor' : 'none'} />
            </IconButton>
            <IconButton
              label={t('chat.answer.bad')}
              pressed={answer.vote === 'downvote'}
              disabled={answer.vote !== null}
              onClick={() => onVote('downvote')}
            >
              <ThumbsDown size={14} aria-hidden fill={answer.vote === 'downvote' ? 'currentColor' : 'none'} />
            </IconButton>
            {!busy && (
              <IconButton label={t('chat.answer.again')} onClick={onRerun}>
                <RotateCcw size={14} aria-hidden />
              </IconButton>
            )}
          </div>
          {isLast && !busy && answer.followUps.length > 0 && (
            <div className="flex flex-col gap-2">
              {answer.followUps.map((q) => (
                <Prompt key={q} onClick={() => onAsk(q)}>
                  {q}
                </Prompt>
              ))}
            </div>
          )}
        </>
      )}
    </>
  );
}

function Composer({
  busy,
  onSend,
  onStop,
  inputRef,
}: {
  busy: boolean;
  onSend: (text: string) => void;
  onStop: () => void;
  inputRef: RefObject<HTMLTextAreaElement>;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const over = text.length > CHAT_QUESTION_MAX;
  const canSend = !busy && !over && text.trim() !== '';
  const send = () => {
    if (!canSend) return;
    onSend(text);
    setText('');
  };
  return (
    <div className="flex flex-col gap-1.5 border-t border-ink-800 px-4 py-3">
      <div
        className={`flex items-end gap-2 rounded-md border bg-ink-950 py-1.5 pl-3 pr-1.5 ${
          over ? 'border-guava/70' : 'border-ink-600 focus-within:border-ink-300'
        }`}
      >
        <textarea
          ref={inputRef}
          rows={1}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
          placeholder={t('chat.composer.placeholder')}
          aria-label={t('chat.composer.placeholder')}
          style={{ fieldSizing: 'content' } as CSSProperties}
          className="max-h-36 min-h-7 flex-1 resize-none bg-transparent py-1.5 text-[13px] leading-[1.3] text-ink-50 placeholder:text-ink-500 focus:outline-none"
        />
        {busy ? (
          <button
            type="button"
            aria-label={t('chat.composer.stop')}
            title={t('chat.composer.stop')}
            onClick={onStop}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded bg-wash/[0.15] text-ink-50 focus:outline-none focus-visible:ring-1 focus-visible:ring-ink-300"
          >
            <Square size={11} fill="currentColor" aria-hidden />
          </button>
        ) : (
          <button
            type="button"
            aria-label={t('chat.composer.send')}
            title={t('chat.composer.send')}
            disabled={!canSend}
            onClick={send}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded bg-info text-white transition-colors hover:bg-info/75 focus:outline-none focus-visible:ring-1 focus-visible:ring-ink-300 disabled:cursor-not-allowed disabled:bg-wash/[0.08] disabled:text-ink-500"
          >
            <ArrowUp size={15} aria-hidden />
          </button>
        )}
      </div>
      {text.length >= COUNT_FROM && (
        <p className={`num self-end text-[11px] ${over ? 'text-guava' : 'text-ink-400'}`}>
          {t('chat.composer.count', { n: text.length, max: CHAT_QUESTION_MAX })}
        </p>
      )}
    </div>
  );
}

/**
 * The chat side panel. It slides over the page from the right under the header, and up from
 * the bottom as a sheet on a narrow window. Mount it only while sharing is on: unmounting
 * clears the chat and stops a running answer.
 */
export function ChatPanel({
  open,
  onClose,
  headerRef,
}: {
  open: boolean;
  onClose: () => void;
  headerRef: RefObject<HTMLElement>;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  // An error from the local server can mean sharing was turned off or the login changed.
  const chat = useChat({ onServerError: () => void qc.invalidateQueries({ queryKey: sharingKey }) });
  const top = useHeight(headerRef);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const followScroll = useRef(true);

  // One frame closed first, so a panel mounted open still slides in.
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  const shown = open && entered;

  useEffect(() => {
    if (shown) inputRef.current?.focus({ preventScroll: true });
  }, [shown]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && followScroll.current) el.scrollTop = el.scrollHeight;
  }, [chat.messages]);

  const ask = (text: string) => {
    if (chat.pending) return;
    followScroll.current = true;
    chat.ask(text);
  };

  const last = chat.messages[chat.messages.length - 1];
  const prompts = [
    t('chat.prompts.rebalance'),
    t('chat.prompts.liquidation'),
    t('chat.prompts.funds'),
    t('chat.prompts.fixedRate'),
  ];

  return (
    <>
      <div
        aria-hidden
        onClick={onClose}
        className={`fixed inset-0 z-30 bg-black/50 transition-opacity duration-300 md:hidden ${
          shown ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      />
      <aside
        aria-label={t('chat.panel.title')}
        aria-hidden={!shown}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose();
        }}
        style={{ '--chat-top': `${top}px` } as CSSProperties}
        className={`fixed z-30 flex flex-col overflow-hidden bg-ink-900 transition-[transform,visibility] duration-300 ease-out max-md:inset-x-0 max-md:bottom-0 max-md:z-40 max-md:h-[80vh] max-md:rounded-t-xl max-md:border-t max-md:border-ink-700 md:bottom-0 md:right-0 md:top-[var(--chat-top)] md:w-[420px] md:border-l md:border-ink-700 md:shadow-[-8px_0_24px_rgba(0,0,0,0.35)] ${
          shown ? 'visible translate-x-0 translate-y-0' : 'invisible max-md:translate-y-full md:translate-x-full'
        }`}
      >
        <div className="flex h-12 shrink-0 items-center gap-1 border-b border-ink-800 pl-4 pr-2.5">
          <h2 className="flex-1 text-[14px] font-semibold text-ink-50">{t('chat.panel.title')}</h2>
          {chat.messages.length > 0 && (
            <IconButton label={t('chat.panel.newChat')} onClick={chat.reset}>
              <MessageSquarePlus size={15} aria-hidden />
            </IconButton>
          )}
          <a
            href={CONTACT_BOROS_URL}
            target="_blank"
            rel="noopener noreferrer"
            title={t('chat.panel.contactTitle')}
            onClick={() => postSharingEvent({ type: 'contact-clicked' })}
            className="btn-ghost-xs mx-1 focus:outline-none focus-visible:ring-1 focus-visible:ring-ink-300"
          >
            {t('chat.panel.contact')}
            <ArrowUpRight size={12} aria-hidden />
          </a>
          <IconButton label={t('chat.panel.close')} onClick={onClose}>
            <X size={16} aria-hidden />
          </IconButton>
        </div>

        {chat.messages.length === 0 ? (
          <div className="flex flex-1 flex-col justify-end gap-2 px-4 py-4">
            {prompts.map((p) => (
              <Prompt key={p} onClick={() => ask(p)}>
                {p}
              </Prompt>
            ))}
          </div>
        ) : (
          <div
            ref={scroller}
            onScroll={(e) => {
              const el = e.currentTarget;
              followScroll.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
            }}
            className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4"
          >
            {chat.messages.map((m) =>
              m.role === 'user' ? (
                <div
                  key={m.id}
                  className="ml-10 self-end whitespace-pre-wrap break-words rounded-lg bg-wash/[0.1] px-3 py-2 text-[13px] leading-[1.5] text-ink-50"
                >
                  {m.content}
                </div>
              ) : (
                <Answer
                  key={m.id}
                  answer={m}
                  isLast={m === last}
                  busy={chat.pending}
                  onAsk={ask}
                  onRerun={() => chat.rerun(m.id)}
                  onVote={(kind) => chat.vote(m.id, kind)}
                />
              ),
            )}
          </div>
        )}

        <Composer busy={chat.pending} onSend={ask} onStop={chat.stop} inputRef={inputRef} />
      </aside>
    </>
  );
}
