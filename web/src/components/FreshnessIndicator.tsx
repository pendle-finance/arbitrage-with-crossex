import { RotateCw, TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useAccount, useOpenOrders, usePositions } from '../api/queries';
import { fmtAge } from '../lib/fmt';
import { useNow } from '../lib/useNow';

/** Shared "⟳ Ns ago" freshness button: a ticking age since `dataUpdatedAt`,
 * amber "stale Ns — retrying" while `staleError`, "⟳ —" before the first
 * data. `dense` = the tighter py-0.5 variant for inline header strips. */
export function FreshnessButton({
  dataUpdatedAt,
  staleError,
  title,
  onRefetch,
  dense,
  className,
}: {
  dataUpdatedAt: number;
  staleError: boolean;
  title: string;
  onRefetch: () => void;
  dense?: boolean;
  /** Replaces the default box — the header row passes `hdr-ctl` so this chip
   * is the same height as everything beside it. Colours stay below. */
  className?: string;
}) {
  const { t } = useTranslation();
  const now = useNow(1000);
  if (!dataUpdatedAt)
    return (
      <span className="num inline-flex items-center gap-1.5 text-xs text-ink-500">
        <RotateCw size={12} aria-hidden /> {t('app.loadingLower')}
      </span>
    );
  const age = fmtAge(now - dataUpdatedAt);
  return (
    <button
      type="button"
      onClick={onRefetch}
      title={title}
      className={`num ${className ?? `rounded-md border px-2 ${dense ? 'py-0.5' : 'py-1'} text-xs transition-colors`} ${
        staleError
          ? 'border-amber-500/50 bg-amber-500/10 text-amber-400'
          : 'border-ink-700 bg-ink-900 text-ink-400 hover:border-ink-500 hover:text-ink-200'
      }`}
    >
      {staleError ? (
        t('app.freshness.stale', { age })
      ) : (
        <span className="inline-flex items-center gap-1.5">
          <RotateCw size={12} aria-hidden /> {t('app.freshness.ago', { age })}
        </span>
      )}
    </button>
  );
}

/** The monitoring feeds' one warning, for the header: says nothing while
 * they are fresh (they refresh themselves), and "Stale Ns · retrying" when
 * one errors while its old data is still on screen — the age of the STALEST
 * feed, since that is how old the oldest number in view is. */
export function StaleNotice() {
  const account = useAccount();
  const positions = usePositions();
  const orders = useOpenOrders();
  const { t } = useTranslation();
  const now = useNow(1000);

  const queries = [account, positions, orders];
  if (!queries.some((q) => q.isError && q.data !== undefined)) return null;
  const stamps = queries.map((q) => q.dataUpdatedAt || 0).filter((t) => t > 0);
  const stalest = stamps.length ? Math.min(...stamps) : now;
  return (
    <span role="status" className="num inline-flex items-center gap-1.5 whitespace-nowrap text-[12px] text-warning">
      <TriangleAlert size={12} aria-hidden />
      {t('app.freshness.stale', { age: fmtAge(now - stalest) })}
    </span>
  );
}
