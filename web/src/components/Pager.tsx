import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Spinner } from './Spinner';

const ARROW = 'seg-btn !px-2 disabled:cursor-not-allowed disabled:opacity-40';

function pageList(page: number, pages: number): (number | 'gap')[] {
  const keep = new Set([0, pages - 1, page - 1, page, page + 1].filter((p) => p >= 0 && p < pages));
  const out: (number | 'gap')[] = [];
  let last = -1;
  for (const p of [...keep].sort((a, b) => a - b)) {
    if (p - last === 2) out.push(p - 1);
    else if (p - last > 2) out.push('gap');
    out.push(p);
    last = p;
  }
  return out;
}

export function Pager({
  page,
  pageSize,
  total,
  more,
  loading,
  onPage,
  onMore,
}: {
  page: number;
  pageSize: number;
  total: number;
  more: boolean;
  loading: boolean;
  onPage: (page: number) => void;
  onMore: () => void;
}) {
  const { t } = useTranslation();
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (pages === 1 && !more) return null;
  const onLast = page >= pages - 1;
  const from = total === 0 ? 0 : page * pageSize + 1;
  const to = Math.min(total, (page + 1) * pageSize);

  return (
    <nav aria-label={t('common.pager.aria')} className="flex flex-wrap items-center justify-between gap-3">
      <span className="num text-xs text-ink-500">
        {t('common.pager.range', { from, to, total: more ? `${total}+` : String(total) })}
      </span>
      <div className="seg [&_.seg-btn]:h-7 [&_.seg-btn]:py-0">
        <button type="button" className={ARROW} aria-label={t('common.pager.prev')} disabled={page === 0} onClick={() => onPage(page - 1)}>
          <ChevronLeft size={14} aria-hidden />
        </button>
        {pageList(page, pages).map((p, i) =>
          p === 'gap' ? (
            <span key={`gap${i}`} className="seg-btn pointer-events-none !px-2">
              …
            </span>
          ) : (
            <button
              key={p}
              type="button"
              className="seg-btn num !px-3"
              data-active={p === page}
              aria-current={p === page ? 'page' : undefined}
              onClick={() => onPage(p)}
            >
              {p + 1}
            </button>
          ),
        )}
        <button
          type="button"
          className={ARROW}
          aria-label={t('common.pager.next')}
          disabled={(onLast && !more) || loading}
          onClick={() => (onLast ? onMore() : onPage(page + 1))}
        >
          {loading ? <Spinner /> : <ChevronRight size={14} aria-hidden />}
        </button>
      </div>
    </nav>
  );
}
