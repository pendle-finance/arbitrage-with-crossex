import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

// Answers are untrusted text. Raw HTML shows as plain text (no rehype-raw), links open in a new
// tab with no opener, images are dropped, and nothing here can run an action in the terminal.
const components: Components = {
  p: ({ children }) => <p className="mb-2.5 last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="mb-2.5 flex list-disc flex-col gap-1.5 pl-4 marker:text-ink-500 last:mb-0">{children}</ul>,
  ol: ({ children }) => <ol className="mb-2.5 flex list-decimal flex-col gap-1.5 pl-5 marker:text-ink-400 last:mb-0">{children}</ol>,
  strong: ({ children }) => <strong className="font-semibold text-ink-50">{children}</strong>,
  h1: ({ children }) => <p className="mb-2 font-semibold text-ink-50">{children}</p>,
  h2: ({ children }) => <p className="mb-2 font-semibold text-ink-50">{children}</p>,
  h3: ({ children }) => <p className="mb-2 font-semibold text-ink-50">{children}</p>,
  h4: ({ children }) => <p className="mb-2 font-semibold text-ink-50">{children}</p>,
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer" className="text-pastel-blue underline underline-offset-2 hover:text-pastel-blue/80">
      {children}
    </a>
  ),
  code: ({ children }) => <code className="rounded bg-wash/[0.08] px-1 py-px font-mono text-[12px] text-ink-100">{children}</code>,
  pre: ({ children }) => (
    <pre className="mb-2.5 overflow-x-auto rounded border border-ink-800 bg-ink-950 p-2.5 text-[12px] last:mb-0 [&_code]:bg-transparent [&_code]:p-0">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="mb-2.5 overflow-x-auto last:mb-0">
      <table className="w-full border-collapse text-[12px]">{children}</table>
    </div>
  ),
  th: ({ children }) => <th className="border-b border-ink-700 px-2 py-1 text-left font-medium text-ink-300">{children}</th>,
  td: ({ children }) => <td className="border-b border-ink-800 px-2 py-1">{children}</td>,
};

export function AnswerMarkdown({ text }: { text: string }) {
  return (
    <div className="num break-words text-[13px] leading-[1.55] text-ink-200">
      <Markdown remarkPlugins={[remarkGfm]} components={components} disallowedElements={['img']}>
        {text}
      </Markdown>
    </div>
  );
}
