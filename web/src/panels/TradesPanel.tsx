import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useTrades } from '../api/queries';
import type { MarketKind } from '../api/types';
import { DataTable, type Column } from '../components/DataTable';
import { EmptyState } from '../components/EmptyState';
import { QueryError } from '../components/QueryError';
import { SegmentedToggle } from '../components/SegmentedToggle';
import { TableSkeleton } from '../components/Skeleton';
import { Spinner } from '../components/Spinner';
import { fmtTime, toDate } from '../lib/fmt';
import { ArrowLeftRight } from 'lucide-react';
import { COL, fillRows, groupByOrder, type TradeRow } from './TradesBits';
import { TradesConverts } from './TradesConverts';

type Mode = 'grouped' | 'flat';
type KindFilter = Exclude<MarketKind, 'other'> | 'all';

const KIND_FILTERS = [
  { value: 'all', label: 'opportunities.trades.kindAll' },
  { value: 'perp', label: 'opportunities.trades.kindPerp' },
  { value: 'spot', label: 'opportunities.trades.kindSpot' },
  { value: 'convert', label: 'opportunities.trades.kindConvert' },
] as const satisfies readonly { value: KindFilter; label: string }[];

const FILL_COLUMNS: Column<TradeRow>[] = [COL.txn, COL.size, COL.price, COL.value, COL.fee, COL.role, COL.rpnl];
const GROUP_COLUMNS: Column<TradeRow>[] = [COL.time, COL.market, COL.side, COL.size, COL.avg, COL.value, COL.fee, COL.role, COL.order, COL.fills];
const FLAT_COLUMNS: Column<TradeRow>[] = [COL.time, COL.market, COL.side, COL.size, COL.price, COL.value, COL.fee, COL.role, COL.rpnl];

export function TradesPanel() {
  const { t, i18n } = useTranslation();
  const [mode, setMode] = useState<Mode>('grouped');
  const [kind, setKind] = useState<KindFilter>('all');
  const [filter, setFilter] = useState('');
  const query = useTrades();

  const trades = useMemo(() => query.data?.pages?.flatMap((p) => p.trades) ?? [], [query.data]);
  const oldest = useMemo(() => {
    let min: Date | null = null;
    for (const tr of trades) {
      const d = toDate(tr.createTime);
      if (d && (!min || d < min)) min = d;
    }
    return min;
  }, [trades]);
  const bySymbol = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? trades.filter((tr) => tr.symbol.toLowerCase().includes(q)) : trades;
  }, [trades, filter]);
  const counts = useMemo(() => {
    const c: Record<KindFilter, number> = { all: bySymbol.length, perp: 0, spot: 0, convert: 0 };
    for (const tr of bySymbol) if (tr.kind !== 'other') c[tr.kind] += 1;
    return c;
  }, [bySymbol]);
  const rows = useMemo(() => {
    const shown = kind === 'all' ? bySymbol : bySymbol.filter((tr) => tr.kind === kind);
    return mode === 'grouped' && kind !== 'convert' ? groupByOrder(shown) : fillRows(shown);
  }, [bySymbol, kind, mode, i18n.language]);

  if (query.isPending) return <TableSkeleton rows={8} cols={8} />;
  if (query.isError && !query.data) {
    return <QueryError title={t('opportunities.trades.loadError')} error={query.error} />;
  }

  const empty = (
    <EmptyState icon={<ArrowLeftRight size={22} />} title={t('opportunities.trades.emptyTitle')} hint={t('opportunities.trades.emptyHint')} />
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <SegmentedToggle<KindFilter>
          ariaLabel={t('opportunities.trades.kindAria')}
          value={kind}
          onChange={setKind}
          options={KIND_FILTERS.map((k) => ({ value: k.value, label: t(k.label), sub: <span className="num">{counts[k.value]}</span> }))}
        />
        {kind !== 'convert' && (
          <SegmentedToggle<Mode>
            ariaLabel={t('opportunities.trades.groupingAria')}
            value={mode}
            onChange={setMode}
            options={[
              { value: 'grouped', label: t('opportunities.trades.groupByOrder') },
              { value: 'flat', label: t('opportunities.trades.flatFills') },
            ]}
          />
        )}
        <input
          className="input w-52"
          placeholder={t('opportunities.trades.filterPlaceholder')}
          aria-label={t('opportunities.trades.filterAria')}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <span className="num ml-auto text-xs text-ink-500">
          {oldest
            ? t('opportunities.trades.loadedSince', { count: trades.length, time: fmtTime(oldest) })
            : t('opportunities.trades.loaded', { count: trades.length })}
        </span>
      </div>

      {kind === 'convert' ? (
        <TradesConverts rows={rows} empty={empty} />
      ) : mode === 'grouped' ? (
        <DataTable
          columns={GROUP_COLUMNS}
          rows={rows}
          rowKey={(g) => g.key}
          emptyState={empty}
          renderExpanded={(g) => <DataTable columns={FILL_COLUMNS} rows={fillRows(g.fills)} rowKey={(r) => r.key} maxHeightClass="max-h-64" />}
        />
      ) : (
        <DataTable columns={FLAT_COLUMNS} rows={rows} rowKey={(r) => r.key} emptyState={empty} />
      )}

      {query.hasNextPage && (
        <button
          type="button"
          className="btn self-center"
          onClick={() => void query.fetchNextPage()}
          disabled={query.isFetchingNextPage}
        >
          {query.isFetchingNextPage && <Spinner />}
          {t('opportunities.trades.loadMore')}
        </button>
      )}
    </div>
  );
}
