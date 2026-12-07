/**
 * The user guide, rendered in-app from the canonical copy on GitHub rather than a
 * bundled snapshot, so an edited guide reaches users without a release. Fetched
 * once per session (staleTime Infinity also stops the app's global
 * refetch-on-focus from re-pulling a static document).
 *
 * Raw HTML in the markdown is NOT rendered — react-markdown escapes it without
 * rehype-raw, which is the property that makes displaying a remotely-fetched
 * document safe. Keep it that way.
 */
import { useQuery } from '@tanstack/react-query';
import { isValidElement, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Lightbulb } from 'lucide-react';
import { Trans, useTranslation } from 'react-i18next';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { GuideCards, GuideFlow } from './GuideBlocks';
import { GuideDiagram } from './GuideDiagrams';
import { Modal } from './Modal';
import { Skeleton } from './Skeleton';

const REPO = 'pendle-finance/arbitrage-with-crossex';
const BRANCH = 'main';
const DOC = 'docs/USER_GUIDE.md';

export const USER_GUIDE_RAW_URL = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/${DOC}`;
export const USER_GUIDE_HTML_URL = `https://github.com/${REPO}/blob/${BRANCH}/${DOC}`;
const DOC_ZH = 'docs/USER_GUIDE.zh-CN.md';
const USER_GUIDE_ZH_RAW_URL = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/${DOC_ZH}`;
const USER_GUIDE_ZH_HTML_URL = `https://github.com/${REPO}/blob/${BRANCH}/${DOC_ZH}`;

type GuideLoaders = Record<string, () => Promise<string>>;

/** `yarn dev` reads the guide from this checkout, so an edit shows before it
 * reaches main. A build (DEV is false) drops the branch and bundles no guide,
 * and tests (MODE "test") keep fetching, so their mocked guides still apply. */
const LOCAL_GUIDES: GuideLoaders =
  import.meta.env.DEV && import.meta.env.MODE !== 'test'
    ? import.meta.glob<string>('../../../docs/USER_GUIDE*.md', { query: '?raw', import: 'default' })
    : {};

/** The checkout's copy of `doc` ("docs/USER_GUIDE.md"), if this build has one. */
export function localGuide(loaders: GuideLoaders, doc: string): (() => Promise<string>) | undefined {
  return Object.entries(loaders).find(([key]) => key.endsWith(`/${doc}`))?.[1];
}

/** Sibling docs are written relative ("./DISCLAIMER.md"). Off GitHub those would
 * resolve against the app's own origin, so send them back to the repo. */
const DOC_BASE = `https://github.com/${REPO}/blob/${BRANCH}/docs/`;
export function absolute(href: string | undefined): string {
  if (!href) return USER_GUIDE_HTML_URL;
  if (/^https?:/i.test(href) || href.startsWith('#')) return href;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return USER_GUIDE_HTML_URL;
  return new URL(href.replace(/^\.\//, ''), DOC_BASE).toString();
}

/** `yarn dev` shows the checkout's screenshots too, as it does the guide
 * (LOCAL_GUIDES); a build and tests bundle none. */
const LOCAL_IMAGES: Record<string, string> =
  import.meta.env.DEV && import.meta.env.MODE !== 'test'
    ? import.meta.glob<string>('../../../docs/*.png', { query: '?url', import: 'default', eager: true })
    : {};

/** Screenshots are written relative too ("./Assumptions.png") and must load as
 * bytes, not as a GitHub page — so they resolve against raw, alongside the doc.
 * Anything that lands outside the repo's own raw tree is dropped rather than
 * fetched: the document is remote, and it does not get to point the app at
 * arbitrary hosts. */
const IMG_BASE = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/docs/`;
function imageSrc(src: string | undefined): string | undefined {
  if (!src) return undefined;
  const local = LOCAL_IMAGES[`../../../docs/${src.replace(/^\.\//, '')}`];
  if (local) return local;
  const url = /^[a-z][a-z0-9+.-]*:/i.test(src)
    ? src
    : new URL(src.replace(/^\.\//, ''), IMG_BASE).toString();
  return url.startsWith(IMG_BASE) ? url : undefined;
}

const Ext = ({ href, children }: { href?: string; children?: ReactNode }) => (
  <a
    href={absolute(href)}
    target="_blank"
    rel="noreferrer"
    className="text-cyan-300 underline decoration-cyan-500/40 underline-offset-2 hover:text-cyan-200"
  >
    {children}
  </a>
);

const DRAWN = /^language-(flow|cards|diagram)$/;

/** The plain text of rendered markdown children, to read a line's lead word. */
function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return '';
}

/** Lead words the guide writes in both languages: a TL;DR opens a chapter, a
 * Pro tip is the one rule to keep, and a risk ends on what to do about it. */
const LEAD = /^(TL;DR|简而言之)/;
const TIP = /^(Pro tip|小技巧)/;
const DO = /^(What to do|怎么做)/;
const ACCEPT = /^(Keep in mind|请记住)/;
/** "1. Find an opportunity" → number, title. */
const STEP = /^(\d+)\.\s+(.+)$/;
/** "On CrossEx: debt" / "CrossEx 一侧：借款" / "When you trade: …" → venue (EN or zh), title. */
const SIDE = /^(On (CrossEx|Boros)|(CrossEx|Boros) 一侧|When you trade|交易时)[:：]\s*(.+)$/;
const SIDE_TONE: Record<string, string> = {
  CrossEx: 'bg-info/15 text-info-light',
  Boros: 'bg-grass/15 text-grass',
};

/** Only `children` (and the list's `start`/`value`, the code's language) are
 * taken from react-markdown's props — `node` and friends must never reach the
 * DOM. */
const components = {
  h1: ({ children }: { children?: ReactNode }) => (
    <h1 className="mb-5 text-[28px] font-bold leading-tight tracking-tight text-ink-50">{children}</h1>
  ),
  // A numbered section ("1. Find an opportunity") draws its number as a badge.
  h2: ({ children }: { children?: ReactNode }) => {
    const step = STEP.exec(textOf(children));
    return (
      <h2 className="mb-4 mt-10 flex items-center gap-3 border-t border-wash/[0.08] pt-8 text-[20px] font-semibold leading-snug tracking-tight text-ink-50">
        {step ? (
          <>
            <span className="num inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-info/15 text-[13px] font-semibold text-info-light">
              {step[1]}
            </span>
            {step[2]}
          </>
        ) : (
          <>
            <span className="h-5 w-1 shrink-0 rounded-full bg-pastel-blue" aria-hidden />
            {children}
          </>
        )}
      </h2>
    );
  },
  // A risk heading ("On CrossEx: debt") shows its side as a tag.
  h3: ({ children }: { children?: ReactNode }) => {
    const side = SIDE.exec(textOf(children));
    return (
      <h3 className="mb-2 mt-7 flex flex-wrap items-center gap-2 text-[15.5px] font-semibold leading-snug text-ink-50">
        {side ? (
          <>
            <span className={`rounded-md px-2 py-0.5 text-[10.5px] font-semibold uppercase tracking-wider ${SIDE_TONE[side[2] ?? side[3] ?? ''] ?? 'bg-wash/10 text-ink-200'}`}>
              {side[2] ?? side[3] ?? side[1]}
            </span>
            {side[4].charAt(0).toUpperCase() + side[4].slice(1)}
          </>
        ) : (
          children
        )}
      </h3>
    );
  },
  p: ({ children }: { children?: ReactNode }) => {
    const lead = textOf(children);
    if (DO.test(lead) || ACCEPT.test(lead)) {
      return (
        <p
          className={`mb-4 rounded-lg border-l-2 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink-100 ${
            DO.test(lead) ? 'border-grass/60 bg-grass/[0.06]' : 'border-warning/60 bg-warning/[0.06]'
          }`}
        >
          {children}
        </p>
      );
    }
    return <p className="mb-3 text-[12.5px] leading-[1.7] text-ink-300">{children}</p>;
  },
  ul: ({ children }: { children?: ReactNode }) => (
    <ul className="mb-4 flex flex-col gap-2 text-[12.5px] leading-relaxed text-ink-300 [&>li]:relative [&>li]:pl-4 [&>li]:before:absolute [&>li]:before:left-0.5 [&>li]:before:top-[0.6em] [&>li]:before:size-1.5 [&>li]:before:rounded-full [&>li]:before:bg-ink-500">
      {children}
    </ul>
  ),
  // `start`/`value` must pass through: a markdown list interrupted by a
  // paragraph (or a loosely-indented sub-list) parses as SEVERAL <ol>s, and
  // dropping `start` renumbers every one of them from 1. The numbers are drawn
  // as step circles, counted from `start`.
  ol: ({ children, start }: { children?: ReactNode; start?: number }) => (
    <ol
      start={start}
      style={{ counterReset: `step ${(start ?? 1) - 1}` }}
      className="mb-4 flex flex-col gap-3 text-[12.5px] leading-relaxed text-ink-300 [&>li]:relative [&>li]:pl-8 [&>li]:[counter-increment:step] [&>li]:before:absolute [&>li]:before:left-0 [&>li]:before:top-0 [&>li]:before:flex [&>li]:before:size-5 [&>li]:before:items-center [&>li]:before:justify-center [&>li]:before:rounded-full [&>li]:before:bg-info/15 [&>li]:before:text-[11px] [&>li]:before:font-semibold [&>li]:before:text-info-light [&>li]:before:content-[counter(step)]"
    >
      {children}
    </ol>
  ),
  li: ({ children, value }: { children?: ReactNode; value?: string | number | readonly string[] }) => (
    <li value={value}>{children}</li>
  ),
  strong: ({ children }: { children?: ReactNode }) => (
    <strong className="font-semibold text-ink-100">{children}</strong>
  ),
  em: ({ children }: { children?: ReactNode }) => (
    <em className="italic text-ink-200">{children}</em>
  ),
  hr: () => <hr className="my-6 border-ink-800" />,
  a: Ext,
  // Screenshots are wider than the modal — they scale down, never widen it.
  img: ({ src, alt }: { src?: string; alt?: string }) => {
    const resolved = imageSrc(src);
    if (!resolved) return null;
    return (
      <img
        src={resolved}
        alt={alt ?? ''}
        loading="lazy"
        className="mb-5 block h-auto max-w-full rounded-xl border border-ink-800"
      />
    );
  },
  // A ```flow, ```cards or ```diagram fence is drawn (GuideBlocks, GuideDiagrams);
  // any other code stays code.
  code: ({ children, className }: { children?: ReactNode; className?: string }) =>
    className === 'language-flow' ? (
      <GuideFlow source={String(children)} />
    ) : className === 'language-cards' ? (
      <GuideCards source={String(children)} />
    ) : className === 'language-diagram' ? (
      <GuideDiagram source={String(children)} />
    ) : (
      <code className="num rounded border border-ink-700 bg-ink-950 px-1 py-0.5 text-[11px] text-ink-200">
        {children}
      </code>
    ),
  pre: ({ children }: { children?: ReactNode }) =>
    isValidElement<{ className?: string }>(children) && DRAWN.test(children.props.className ?? '') ? (
      children
    ) : (
      <pre className="num mb-3 overflow-x-auto rounded-lg border border-ink-700 bg-ink-950 p-3 text-[11px] leading-relaxed text-ink-200">
        {children}
      </pre>
    ),
  // A TL;DR is the chapter's lead line; a Pro tip is the one rule to keep;
  // any other quote (the translation note) stays quiet.
  blockquote: ({ children }: { children?: ReactNode }) => {
    const lead = textOf(children).trim();
    if (LEAD.test(lead)) {
      return (
        <blockquote className="mb-6 border-l-2 border-pastel-blue pl-4 text-[14px] leading-relaxed text-ink-100 [&_p]:mb-0 [&_p]:text-[14px] [&_p]:leading-relaxed [&_p]:text-ink-100 [&_strong]:mr-1 [&_strong]:text-[11px] [&_strong]:uppercase [&_strong]:tracking-wider [&_strong]:text-pastel-blue">
          {children}
        </blockquote>
      );
    }
    if (TIP.test(lead)) {
      return (
        <blockquote className="mb-5 flex gap-3 rounded-xl border border-info/30 bg-info/[0.08] px-4 py-3 text-[12.5px] text-ink-100 [&_p]:mb-0 [&_p]:text-ink-100">
          <Lightbulb className="mt-0.5 size-4 shrink-0 text-info-light" aria-hidden />
          <div>{children}</div>
        </blockquote>
      );
    }
    return (
      <blockquote className="mb-4 text-[11.5px] text-ink-400 [&_p]:mb-0 [&_p]:text-[11.5px] [&_p]:text-ink-400">
        {children}
      </blockquote>
    );
  },
  // GFM tables scroll rather than widen the modal.
  table: ({ children }: { children?: ReactNode }) => (
    <div className="mb-5 overflow-x-auto rounded-xl border border-ink-800">
      <table className="w-full border-collapse text-[12.5px] text-ink-300 [&_td:first-child]:font-medium [&_td:first-child]:text-ink-100">
        {children}
      </table>
    </div>
  ),
  th: ({ children }: { children?: ReactNode }) => (
    <th className="bg-wash/[0.04] px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wider text-ink-400">
      {children}
    </th>
  ),
  td: ({ children }: { children?: ReactNode }) => (
    <td className="border-t border-ink-800 px-3 py-2 align-top">{children}</td>
  ),
};

export interface GuidePart {
  title: string;
  body: string;
}

/** The guide's chapters: each `# ` heading starts one, the first being the
 * title page with the contents. A guide with one `# ` heading is one chapter,
 * so an older single-page guide still reads as before. A `#` line inside a
 * code fence never splits, and the `---` rule closing a chapter is dropped
 * (the nav already separates them). */
export function guideParts(text: string): GuidePart[] {
  const parts: { title: string; lines: string[] }[] = [];
  let fenced = false;
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const h1 = fenced ? null : /^# (.+)$/.exec(line);
    if (h1 || parts.length === 0) parts.push({ title: h1 ? h1[1].trim() : '', lines: [] });
    parts[parts.length - 1].lines.push(line);
  }
  return parts
    .map((p) => ({ title: p.title, body: p.lines.join('\n').trimEnd().replace(/\n-{3,}$/, '').trim() }))
    .filter((p) => p.body !== '');
}

export function UserGuideModal({ onClose, section }: { onClose: () => void; section?: string }) {
  const { t, i18n } = useTranslation();
  const isChinese = i18n.language === 'zh-CN';
  const guide = useQuery({
    queryKey: ['user-guide', isChinese ? USER_GUIDE_ZH_RAW_URL : USER_GUIDE_RAW_URL] as const,
    queryFn: async () => {
      for (const doc of isChinese ? [DOC_ZH, DOC] : [DOC]) {
        const local = localGuide(LOCAL_GUIDES, doc);
        if (local) return { text: await local(), doc, htmlUrl: doc === DOC ? USER_GUIDE_HTML_URL : USER_GUIDE_ZH_HTML_URL };
      }
      if (isChinese) {
        const zh = await fetch(USER_GUIDE_ZH_RAW_URL).catch(() => null);
        if (zh?.ok) return { text: await zh.text(), doc: DOC_ZH, htmlUrl: USER_GUIDE_ZH_HTML_URL };
      }
      const r = await fetch(USER_GUIDE_RAW_URL);
      if (!r.ok) throw new Error(t('app.guide.httpError', { status: r.status }));
      return { text: await r.text(), doc: DOC, htmlUrl: USER_GUIDE_HTML_URL };
    },
    staleTime: Infinity,
    gcTime: Infinity,
  });
  const bodyRef = useRef<HTMLDivElement>(null);
  const parts = useMemo(() => guideParts(guide.data?.text ?? ''), [guide.data]);
  const chaptered = parts.length > 1;
  const [picked, setPicked] = useState(0);
  // A language switch can bring a guide with fewer chapters.
  const part = Math.min(picked, Math.max(parts.length - 1, 0));

  // Opened at a section: start on the chapter holding its heading.
  useEffect(() => {
    if (!section) return;
    const at = parts.findIndex((p) => p.body.split('\n').some((l) => l.startsWith('## ') && l.includes(section)));
    if (at >= 0) setPicked(at);
  }, [section, parts]);

  useEffect(() => {
    if (!section || !guide.data) return;
    const heading = Array.from(bodyRef.current?.querySelectorAll('h2') ?? []).find((h) =>
      h.textContent?.includes(section),
    );
    heading?.scrollIntoView({ block: 'start' });
  }, [section, guide.data, part]);

  // A picked chapter starts at its top. The Modal's scroll box is the body's
  // parent; scrollIntoView would also scroll the overlay past the title.
  const pick = (i: number) => {
    setPicked(i);
    const box = bodyRef.current?.parentElement;
    if (box) box.scrollTop = 0;
  };

  return (
    <Modal title={t('app.userGuide')} onClose={onClose} widthClass={chaptered ? 'w-[1120px]' : 'w-[760px]'}>
      {guide.isPending ? (
        <div className="flex flex-col gap-3" aria-label={t('app.guide.loading')}>
          <Skeleton className="h-5 w-40" />
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-11/12" />
          <Skeleton className="h-3 w-4/5" />
        </div>
      ) : guide.isError ? (
        <div role="alert" className="flex flex-col gap-2 text-xs leading-relaxed text-ink-300">
          <span className="text-rose-400">
            {t('app.guide.loadFailed', { error: (guide.error as Error).message })}
          </span>
          <span>
            {t('app.guide.openOnGithub')}{' '}
            <Ext href={USER_GUIDE_HTML_URL}>{DOC}</Ext>
          </span>
          <button type="button" className="btn-ghost-xs self-start" onClick={() => void guide.refetch()}>
            {t('app.tryAgain')}
          </button>
        </div>
      ) : (
        <div ref={bodyRef} className={chaptered ? 'flex items-start gap-6' : undefined}>
          {chaptered && (
            <nav aria-label={t('app.guide.chapters')} className="sticky top-0 flex w-48 shrink-0 flex-col gap-0.5">
              {parts.map((p, i) => (
                <button
                  key={i}
                  type="button"
                  aria-current={i === part ? 'page' : undefined}
                  onClick={() => pick(i)}
                  className={`rounded-md px-2.5 py-1.5 text-left text-xs leading-snug ${
                    i === part ? 'bg-ink-800 font-semibold text-ink-100' : 'text-ink-400 hover:bg-ink-900 hover:text-ink-200'
                  }`}
                >
                  {p.title || t('app.guide.start')}
                </button>
              ))}
            </nav>
          )}
          <div className="min-w-0 max-w-[860px] flex-1">
            <Markdown remarkPlugins={[remarkGfm]} components={components}>
              {chaptered ? parts[part].body : guide.data.text}
            </Markdown>
            {chaptered && part < parts.length - 1 && (
              <button type="button" className="btn-ghost-xs mt-2" onClick={() => pick(part + 1)}>
                {t('app.guide.next', { title: parts[part + 1].title || t('app.guide.start') })}
              </button>
            )}
            <div className="mt-5 border-t border-ink-800 pt-3 text-[11px] text-ink-500">
              <Trans i18nKey="app.guide.renderedFrom" values={{ doc: guide.data.doc }} components={{ a: <Ext href={guide.data.htmlUrl} /> }} />
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
