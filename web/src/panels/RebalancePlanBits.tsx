import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Info, TriangleAlert } from 'lucide-react';
import type { EvenPlan, Pool, RebalanceBucket, RoutePlan } from '../api/types';
import { ApproxMark } from '../components/Approx';
import { Chip } from '../components/Chip';
import { TokenIcon } from '../components/AssetIcon';
import { microLabelClass } from '../components/Th';
import { t } from '../i18n';
import { fmtUsd, num } from '../lib/fmt';
import { shownSteps, StepList, type StepRow } from './RebalanceBits';
import { HOVER, modalFeeLabel, modalImpactLabel, poolKey, WALLET_LABEL } from './rebalanceCopy';
import { costPartsUsd, daysText, paybackDays, Term, WORTH_IT_DAYS, worthChip } from './RebalanceHovers';

export const realizeText = (key: string, values?: Record<string, string | number>): string =>
  t(`accounts.rebalanceRealize.${key}` as 'accounts.rebalanceRealize.howItRuns', values);

const rk = realizeText;

export function refusalOf(plan: EvenPlan): { title: string; body: string } | null {
  const refused = plan.realize?.refused;
  if (!refused) return null;
  const wallet = WALLET_LABEL['USDT/CROSSEX'];
  if (refused.reason === 'no-fee-rate') return { title: rk('feeRateTitle'), body: rk('feeRateBody') };
  if (refused.reason === 'no-margin') return { title: rk('marginTitle'), body: rk('marginBody', { wallet }) };
  if (refused.reason === 'past-book') return { title: rk('bookTitle'), body: rk('bookBody') };
  return { title: rk('capTitle', { cap: fmtUsd(refused.capUsd ?? 0, 0) }), body: rk('capBody') };
}

export interface CostRow {
  label: string;
  usd: number;
  strong?: boolean;
  hover?: string;
  approx?: boolean;
}

export function legacyCostOf(plan: EvenPlan, route: RoutePlan, buckets: RebalanceBucket[]): { rows: CostRow[]; chip: ReactNode; daysLine: string | null } {
  const kind = worthChip(plan, route, buckets);
  const days = paybackDays(plan, route, buckets);
  const { feeUsd, impactUsd, totalUsd } = costPartsUsd(plan, route);
  const rows: CostRow[] = [
    { label: modalFeeLabel(), usd: feeUsd },
    ...(impactUsd > 0 ? [{ label: modalImpactLabel(), usd: impactUsd, hover: HOVER.priceImpact }] : []),
    { label: rk('totalCost'), usd: totalUsd, strong: true },
  ];
  const chip = kind === null ? null : <Chip tone={kind === 'worth' ? 'info' : 'amber'} sm>{rk(kind === 'worth' ? 'worthIt' : 'notWorthItYet')}</Chip>;
  const daysLine = kind !== null && days !== null ? rk('daysLine', { days: daysText(days), max: num(WORTH_IT_DAYS, 0) }) : null;
  return { rows, chip, daysLine };
}

export function TotalCost({ rows, chip }: { rows: CostRow[]; chip?: ReactNode }) {
  return (
    <div className="card flex flex-col gap-1.5 p-3 text-xs">
      <div className="flex items-center gap-2 text-[14px] font-semibold text-ink-50">
        {t('accounts.moveCash.cost')}
        {chip}
      </div>
      {rows.map((row) => (
        <div
          key={row.label}
          className={`flex items-center justify-between gap-3 ${row.strong ? 'mt-0.5 border-t border-ink-800 pt-1.5 font-semibold text-ink-50' : 'text-ink-300'}`}
        >
          <span>{row.hover ? <Term label={row.label} text={row.hover} /> : row.label}</span>
          <span className={`num ${row.strong ? 'font-semibold text-ink-50' : 'text-ink-100'}`}>
            {row.approx && <ApproxMark />}
            {fmtUsd(row.usd)}
          </span>
        </div>
      ))}
    </div>
  );
}

export function NotHedgedLine({ text }: { text: string }) {
  return (
    <p className="num flex items-center gap-2 text-xs text-gold">
      <TriangleAlert size={14} aria-hidden className="shrink-0" />
      {text}
    </p>
  );
}

export type PlanStep = { key: string; icon: string | null; text: ReactNode; usd: number | null };

export function PlanSteps({
  rows,
  open,
  onToggle,
}: {
  rows: PlanStep[];
  open?: boolean;
  onToggle?: () => void;
}) {
  if (rows.length === 0) return null;
  return (
    <StepsFold open={open} onToggle={onToggle} head={rows.some((row) => row.usd !== null) ? t('accounts.moveCash.cost') : null}>
      <ol className="flex flex-col gap-1">
        {rows.map((row, index) => (
          <li key={row.key} className="flex items-center gap-3 rounded border border-ink-800 px-3 py-1.5 text-xs text-ink-100">
            <span className="num w-4 shrink-0 text-ink-400">{index + 1}</span>
            {row.icon && <TokenIcon symbol={row.icon} size={16} />}
            <span className="min-w-0 flex-1">{row.text}</span>
            {row.usd !== null && <span className="num shrink-0 text-ink-300">{fmtUsd(row.usd)}</span>}
          </li>
        ))}
      </ol>
    </StepsFold>
  );
}

export const walletOf = (pool: Pool): string => WALLET_LABEL[poolKey(pool)] ?? pool;

export function stepsHoverOf(rounds: number, held: number | null): string | null {
  if (rounds === 0) return null;
  return [HOVER.round, held === null ? HOVER.whyMoreThanOne : HOVER.whyMoreThanOneBorrow(fmtUsd(held))].join(' ');
}

export function FoldToggle({ open, onToggle, children }: { open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <button type="button" className="btn-link flex items-center gap-1 text-xs" aria-expanded={open} onClick={onToggle}>
      {children}
      <ChevronDown size={14} aria-hidden className={`transition-transform ${open ? 'rotate-180' : ''}`} />
    </button>
  );
}

export function StepsFold({
  open: openProp,
  onToggle,
  hover = null,
  rows,
  head,
  children,
}: {
  open?: boolean;
  onToggle?: () => void;
  hover?: string | null;
  rows?: StepRow[];
  head?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const [own, setOwn] = useState(false);
  const open = openProp ?? own;
  const toggle = onToggle ?? (() => setOwn((v) => !v));
  const limit = open ? null : 0;
  const shown = rows ? shownSteps(rows, limit).length > 0 : open;
  const right = head !== undefined ? head : rows ? t('accounts.rebalanceModal.time') : null;
  return (
    <div className="flex flex-col gap-1.5">
      <div className={`flex items-center justify-between gap-3 pr-3 ${microLabelClass}`}>
        <span className="flex items-center gap-1.5">
          <FoldToggle open={open} onToggle={toggle}>
            {open ? t('common.hideSteps') : t('common.showSteps')}
          </FoldToggle>
          {hover !== null && <Term label={<Info size={12} aria-label={hover} />} text={hover} />}
        </span>
        {shown && right && <span>{right}</span>}
      </div>
      {shown && (rows ? <StepList rows={rows} limit={limit} /> : children)}
    </div>
  );
}
