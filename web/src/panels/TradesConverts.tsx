import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type { ConvertFill } from '../api/types';
import { DataTable, type Column } from '../components/DataTable';
import { VenueChip } from '../components/VenueChip';
import { fmtUsd, parseSymbol, sig } from '../lib/fmt';
import { Amount, COL, ConvertFlow, CostBps, CostValue, LabelValue, SubCell, sumConverts, withConvert, type TradeRow } from './TradesBits';

const COLUMNS: Column<TradeRow>[] = [
  COL.time,
  { key: 'venue', header: <Trans i18nKey="opportunities.trades.venue" />, render: (r) => <VenueChip exchange={parseSymbol(r.symbol).exchange} /> },
  { key: 'convert', header: <Trans i18nKey="opportunities.trades.convert" />, render: withConvert((c) => <ConvertFlow c={c} />) },
  { key: 'sent', header: <Trans i18nKey="opportunities.trades.sent" />, align: 'right', render: withConvert((c) => <Amount value={c.sent} coin={c.from} dp={2} />) },
  { key: 'rate', header: <Trans i18nKey="opportunities.trades.rate" />, align: 'right', render: withConvert((c) => <span className="num">{sig(c.rate)}</span>) },
  {
    key: 'received',
    header: <Trans i18nKey="opportunities.trades.received" />,
    align: 'right',
    render: withConvert((c) => <Amount value={c.received} coin={c.to} dp={2} />),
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
      <div className="grid grid-cols-2 gap-x-9 gap-y-1 md:grid-cols-4">
        <LabelValue label={t('opportunities.trades.quoteId')}>{fill.text || '—'}</LabelValue>
        <LabelValue label={t('opportunities.trades.orderId')}>{fill.orderId || '—'}</LabelValue>
        <LabelValue label={t('opportunities.trades.gateFee')}>{fmtUsd(Number(fill.fee) || 0, 4)}</LabelValue>
        <LabelValue label={t('opportunities.trades.costInRateLabel')}>
          <CostValue c={c} /> · <CostBps c={c} />
        </LabelValue>
      </div>
      <p className="text-xs text-ink-400">{t('opportunities.trades.convertHint')}</p>
    </div>
  );
}

export function TradesConverts({ rows, empty }: { rows: TradeRow[]; empty: ReactNode }) {
  const { t } = useTranslation();
  const valid = rows.flatMap((r) => (r.convert ? [r.convert] : []));
  const total = sumConverts(valid);
  const left = rows.length - valid.length;
  return (
    <>
      {(total || left > 0) && (
        <div className="card flex flex-wrap gap-x-7 gap-y-2 px-4 py-2.5">
          {total && (
            <>
              <LabelValue label={t('opportunities.trades.convertCount')}>{valid.length}</LabelValue>
              <LabelValue label={t('opportunities.trades.sent')}>{fmtUsd(total.sent)}</LabelValue>
              <LabelValue label={t('opportunities.trades.received')}>{fmtUsd(total.received)}</LabelValue>
              <LabelValue label={t('opportunities.trades.cost')}>
                <CostValue c={total} />
              </LabelValue>
              <LabelValue label={t('opportunities.trades.avgCost')}>
                <CostBps c={total} />
              </LabelValue>
            </>
          )}
          {left > 0 && <span className="num self-center text-xs text-warning">{t('opportunities.trades.notCounted', { count: left })}</span>}
        </div>
      )}
      <DataTable columns={COLUMNS} rows={rows} rowKey={(r) => r.key} emptyState={empty} renderExpanded={(r) => (r.convert ? <ConvertDetail row={r} c={r.convert} /> : null)} />
    </>
  );
}
