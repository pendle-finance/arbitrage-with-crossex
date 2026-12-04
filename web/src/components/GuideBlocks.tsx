/**
 * The user guide's two drawn blocks. The guide stays plain markdown: a fenced
 * ```flow or ```cards block is drawn here, and an older app that predates
 * them shows the same lines as readable text.
 *
 * flow — a decision chain, one line per node:
 *   ? Is the book at risk? | Liq. chip amber or red
 *   yes: Protect it | Add cash, then Realize uPnL
 *   no: …          (a question may end on either side, or both)
 *   end: Routine upkeep | Sweep, trim, add or hold
 * The side a question does not end on carries on down to the next node.
 *
 * cards — one card per line:
 *   Title | Text, **bold** allowed | good · bad · warn · info (optional)
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Markdown from 'react-markdown';

export interface FlowLeaf {
  title: string;
  detail?: string;
}

export type FlowNode =
  | { kind: 'question'; title: string; detail?: string; yes?: FlowLeaf; no?: FlowLeaf }
  | { kind: 'end'; title: string; detail?: string };

export type CardTone = 'good' | 'bad' | 'warn' | 'info';

export interface GuideCard {
  title: string;
  body: string;
  tone?: CardTone;
}

const split = (rest: string): FlowLeaf => {
  const [title, ...detail] = rest.split('|').map((s) => s.trim());
  return detail.join(' | ') ? { title, detail: detail.join(' | ') } : { title };
};

export function parseFlow(source: string): FlowNode[] {
  const nodes: FlowNode[] = [];
  for (const raw of source.split('\n')) {
    const line = raw.trim();
    const last = nodes[nodes.length - 1];
    if (line.startsWith('?')) nodes.push({ kind: 'question', ...split(line.slice(1)) });
    else if (/^(yes|no):/i.test(line) && last?.kind === 'question') {
      const side = line.slice(0, line.indexOf(':')).toLowerCase() as 'yes' | 'no';
      last[side] = split(line.slice(line.indexOf(':') + 1));
    } else if (/^end:/i.test(line)) nodes.push({ kind: 'end', ...split(line.slice(4)) });
  }
  return nodes;
}

const TONES: CardTone[] = ['good', 'bad', 'warn', 'info'];

export function parseCards(source: string): GuideCard[] {
  return source
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.includes('|'))
    .map((l) => {
      const [title, body = '', tone] = l.split('|').map((s) => s.trim());
      const t = tone?.toLowerCase() as CardTone | undefined;
      return t && TONES.includes(t) ? { title, body, tone: t } : { title, body };
    });
}

/** Inline markdown only: bold and italics stay; blocks and links flatten
 * (the guide's links go through UserGuideModal's checks, not these boxes). */
const inline = {
  p: ({ children }: { children?: ReactNode }) => <>{children}</>,
  a: ({ children }: { children?: ReactNode }) => <>{children}</>,
  strong: ({ children }: { children?: ReactNode }) => <strong className="font-semibold text-ink-100">{children}</strong>,
};
const Inline = ({ text }: { text: string }) => <Markdown components={inline}>{text}</Markdown>;

function Node({ leaf, kind, n }: { leaf: FlowLeaf; kind: 'question' | 'action'; n?: number }) {
  const question = kind === 'question';
  return (
    <div
      className={`flex h-full items-start gap-2.5 rounded-xl border px-3.5 py-3 ${
        question ? 'border-ink-700 bg-ink-900' : 'border-info/35 bg-info/[0.08]'
      }`}
    >
      {question && n !== undefined && (
        <span className="num mt-px inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-info/15 text-[11px] font-semibold text-info-light">
          {n}
        </span>
      )}
      <div className="min-w-0">
        <div className="text-[13px] font-semibold leading-snug text-ink-50">
          <Inline text={leaf.title} />
        </div>
        {leaf.detail && (
          <div className="mt-1 text-[11.5px] leading-snug text-ink-300">
            <Inline text={leaf.detail} />
          </div>
        )}
      </div>
    </div>
  );
}

/** A Yes/No pill on a drawn line. */
function Pill({ yes, label }: { yes: boolean; label: string }) {
  return (
    <span
      className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${
        yes ? 'bg-grass/15 text-grass' : 'bg-wash/10 text-ink-200'
      }`}
    >
      {label}
    </span>
  );
}

/** Question → answer, drawn left to right with an arrowhead. */
function Across({ yes, label }: { yes: boolean; label: string }) {
  return (
    <div className="flex items-center" aria-hidden>
      <span className="h-px flex-1 bg-ink-600" />
      <Pill yes={yes} label={label} />
      <span className="h-px flex-1 bg-ink-600" />
      <span className="size-0 border-y-[4px] border-l-[6px] border-y-transparent border-l-ink-500" />
    </div>
  );
}

/** The spine down to the next question, carrying the side left open. */
function Down({ yes, label }: { yes: boolean; label: string }) {
  return (
    <div className="flex flex-col items-center py-1" aria-hidden>
      <span className="h-2.5 w-px bg-ink-600" />
      <Pill yes={yes} label={label} />
      <span className="h-2.5 w-px bg-ink-600" />
      <span className="size-0 border-x-[4px] border-t-[6px] border-x-transparent border-t-ink-500" />
    </div>
  );
}

export function GuideFlow({ source }: { source: string }) {
  const { t } = useTranslation();
  const nodes = parseFlow(source);
  const yes = t('app.guide.yes');
  const no = t('app.guide.no');
  let q = 0;
  return (
    <ol
      className="mb-6 grid grid-cols-[minmax(0,1fr)_96px_minmax(0,1fr)] rounded-2xl bg-wash/[0.03] p-4"
      aria-label={t('app.guide.flow')}
    >
      {nodes.map((n, i) => {
        if (n.kind === 'end') {
          return (
            <li key={i} className="col-start-1">
              <Node leaf={n} kind="action" />
            </li>
          );
        }
        q += 1;
        const branches = [n.yes && { yes: true, leaf: n.yes }, n.no && { yes: false, leaf: n.no }].filter(
          (b): b is { yes: boolean; leaf: FlowLeaf } => !!b,
        );
        // The side the question leaves open carries on down the spine.
        const open = !n.yes ? true : !n.no ? false : null;
        const more = i < nodes.length - 1;
        return (
          <li key={i} className="col-span-3 grid grid-cols-subgrid">
            <div className="col-start-1 grid" style={{ gridRow: `span ${Math.max(branches.length, 1)}` }}>
              <Node leaf={n} kind="question" n={q} />
            </div>
            {branches.map((b, j) => (
              <div key={j} className="contents">
                <div className={`col-start-2 flex flex-col justify-center px-1 ${j > 0 ? 'mt-2' : ''}`} style={{ gridRow: j + 1 }}>
                  <Across yes={b.yes} label={b.yes ? yes : no} />
                </div>
                <div className={`col-start-3 ${j > 0 ? 'mt-2' : ''}`} style={{ gridRow: j + 1 }}>
                  <Node leaf={b.leaf} kind="action" />
                </div>
              </div>
            ))}
            {open !== null && more && (
              <div className="col-start-1">
                <Down yes={open} label={open ? yes : no} />
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

const TONE_CLASS: Record<CardTone | 'none', string> = {
  good: 'border-grass/40 bg-grass/5',
  bad: 'border-guava/40 bg-guava/5',
  warn: 'border-warning/40 bg-warning/5',
  info: 'border-info/40 bg-info/5',
  none: 'border-ink-700 bg-ink-900',
};

export function GuideCards({ source }: { source: string }) {
  const cards = parseCards(source);
  const cols = cards.length % 3 === 0 ? 'grid-cols-3' : 'grid-cols-2';
  return (
    <div className={`mb-4 grid gap-2 ${cols}`}>
      {cards.map((c, i) => (
        <div key={i} className={`rounded-lg border px-3 py-2 ${TONE_CLASS[c.tone ?? 'none']}`}>
          <div className="text-xs font-semibold text-ink-100">
            <Inline text={c.title} />
          </div>
          {c.body && (
            <div className="mt-1 text-[11px] leading-snug text-ink-300">
              <Inline text={c.body} />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
