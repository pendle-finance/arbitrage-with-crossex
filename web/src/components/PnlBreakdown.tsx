import { Fragment, type ReactNode } from 'react';
import { ListTree } from 'lucide-react';
import { fmtUsd } from '../lib/fmt';
import { HoverCard } from './HoverCard';
import { SignedNumber } from './SignedNumber';

export interface PnlRow {
  key: string;
  name: ReactNode;
  usd: number;
}

function Rows({ rows }: { rows: PnlRow[] }) {
  return rows.map((row) => (
    <Fragment key={row.key}>
      <span className="text-ink-100">{row.name}</span>
      <SignedNumber value={row.usd} format={fmtUsd} className="text-right" />
    </Fragment>
  ));
}

const Rule = () => <span className="col-span-2 my-0.5 border-t border-ink-600" />;

export function PnlBreakdown({
  label,
  groups,
  total,
  footer,
}: {
  label: string;
  groups: PnlRow[][];
  total: PnlRow;
  footer?: ReactNode;
}) {
  const shown = groups.filter((rows) => rows.length > 0);
  return (
    <HoverCard
      wrapsControl
      openOn="click"
      label={
        <button type="button" aria-label={label} aria-haspopup="dialog" className="btn !h-[28px] !px-1.5">
          <ListTree size={15} aria-hidden className="text-ink-400" />
        </button>
      }
    >
      <div data-pnl-breakdown className="grid w-fit grid-cols-[auto_auto] gap-x-6 gap-y-1 text-xs">
        {shown.map((rows, i) => (
          <Fragment key={i}>
            {i > 0 && <Rule />}
            <Rows rows={rows} />
          </Fragment>
        ))}
        <Rule />
        <Rows rows={[total]} />
      </div>
      {footer && <div className="mt-2 text-xs">{footer}</div>}
    </HoverCard>
  );
}
