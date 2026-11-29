import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { ConvertFill } from '../api/types';
import { DataTable, type Column } from '../components/DataTable';
import { VenueChip } from '../components/VenueChip';
import { fmtUsd, parseSymbol } from '../lib/fmt';
import { Facts } from './RebalanceHovers';
import { Amount, COL, ConvertFlow, convertRate, CostBps, CostValue, SubCell, sumConverts, withConvert, type TradeRow } from './TradesBits';

const COLUMNS: Column<TradeRow>[] = [
  COL.time,
  { key: 'venue', header: <Trans i18nKey="common.venue" />, render: (r) => <VenueChip exchange={parseSymbol(r.symbol).exchange} /> },
  { key: 'convert', header: <Trans i18nKey="opportunities.trades.convert" />, render: withConvert((c) => <ConvertFlow c={c} />) },
  { key: 'sent', header: <Trans i18nKey="opportunities.trades.sent" />, align: 'right', render: withConvert((c) => <Amount value={c.sent} coin={c.from} />) },
  { key: 'rate', header: <Trans i18nKey="opportunities.trades.rate" />, align: 'right', render: withConvert((c) => <span className="num">{convertRate(c)}</span>) },
  {
    key: 'received',
    header: <Trans i18nKey="opportunities.trades.received" />,
    align: 'right',
    render: withConvert((c) => <Amount value={c.received} coin={c.to} />),
  },
  {
    key: 'cost',
    header: <Trans i18nKey="opportunities.trades.cost" />,
    align: 'right',
    render: withConvert((c) => <SubCell value={<CostValue c={c} />} sub={<CostBps c={c} />} />),
  },
];

function ConvertDetail({ row, c }: { row: TradeRow; c: ConvertFill }) {
  const { t } = useTranslation();
  const fill = row.fills[0];
  return (
    <div className="flex flex-col gap-2">
      <Facts
        className="grid grid-cols-2 gap-x-9 gap-y-1 md:grid-cols-4"
        items={[
          { key: 'quote', label: t('opportunities.trades.quoteId'), value: fill.text || '—' },
          { key: 'order', label: t('opportunities.trades.orderId'), value: fill.orderId || '—' },
          { key: 'fee', label: t('opportunities.trades.gateFee'), value: fmtUsd(Number(fill.fee) || 0) },
          {
            key: 'cost',
            label: t('opportunities.trades.costInRateLabel'),
            value: (
              <>
                <CostValue c={c} /> · <CostBps c={c} />
              </>
            ),
          },
        ]}
      />
      <p className="text-xs text-ink-400">{t('opportunities.trades.convertHint')}</p>
    </div>
  );
}

export function TradesConverts({ rows, shown, empty }: { rows: TradeRow[]; shown: TradeRow[]; empty: ReactNode }) {
  const { t } = useTranslation();
  const valid = rows.flatMap((r) => (r.convert ? [r.convert] : []));
  const total = sumConverts(valid);
  const left = rows.length - valid.length;
  return (
    <>
      {(total || left > 0) && (
        <div className="card flex flex-wrap gap-x-7 gap-y-2 px-4 py-2.5">
          {total && (
            <Facts
              items={[
                { key: 'count', label: t('opportunities.trades.convertCount'), value: valid.length },
                { key: 'sent', label: t('opportunities.trades.sent'), value: fmtUsd(total.sent) },
                { key: 'received', label: t('opportunities.trades.received'), value: fmtUsd(total.received) },
                { key: 'cost', label: t('opportunities.trades.cost'), value: <CostValue c={total} /> },
                { key: 'avg', label: t('opportunities.trades.avgCost'), value: <CostBps c={total} /> },
              ]}
            />
          )}
          {left > 0 && <span className="num self-center text-xs text-warning">{t('opportunities.trades.notCounted', { count: left })}</span>}
        </div>
      )}
      <DataTable columns={COLUMNS} rows={shown} rowKey={(r) => r.key} emptyState={empty} renderExpanded={(r) => (r.convert ? <ConvertDetail row={r} c={r.convert} /> : null)} />
    </>
  );
}
