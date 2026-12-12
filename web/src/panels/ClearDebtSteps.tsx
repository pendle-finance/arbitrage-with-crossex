import { ArrowRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { RebalanceView, RouteName } from '../api/types';
import { StepStrip } from '../components/StepStrip';
import { borrowingBuckets, borrowTotalUsd } from '../lib/borrow';
import { num } from '../lib/fmt';
import { localizeServerText } from '../i18n/serverMessages';
import { DUST, fmtCoinOrUsd, repayOf, ROUTE_LABEL, sharedCoin } from './RebalanceHovers';

export type ClearDebtStep = 1 | 2;

/** 0 is picking the method; 1 and 2 are its steps. */
export type ClearDebtStage = 0 | ClearDebtStep;

/** Clearing debt by realizing first: realize, then the route moves the cash. */
export function ClearDebtStrip({ step, route }: { step: ClearDebtStep; route: RouteName }) {
  const { t } = useTranslation();
  return (
    <StepStrip
      items={[
        { label: t('accounts.clearSteps.realize'), done: step === 2, active: step === 1 },
        { label: ROUTE_LABEL[route], done: false, active: step === 2 },
      ]}
    />
  );
}

/** What the route clears with the cash there now, and what is left. */
export function tallyOf(view: RebalanceView, route: RouteName): { debt: number; clears: number; left: number; reason: string | null } {
  const plan = view.plans.repay;
  const each = plan.routes[route];
  const debt = borrowTotalUsd(view.buckets);
  const open = !plan.balanced && each?.available === true;
  const clears = open && each ? Math.min(debt, repayOf(view.buckets, each).amount) : 0;
  const reason = !open && !plan.balanced && each?.reason ? localizeServerText(each.reason) : null;
  return { debt, clears, left: Math.max(0, debt - clears), reason };
}

/**
 * Step 1's tally: each realize adds cash, and this says how much of the debt
 * the route now clears with it. Continue is always open once the route
 * clears some; below the whole debt it says it clears only part.
 */
export function RealizeTally({ view, route, onContinue }: { view: RebalanceView; route: RouteName; onContinue: () => void }) {
  const { t } = useTranslation();
  const { debt, clears, left, reason } = tallyOf(view, route);
  const coin = sharedCoin(borrowingBuckets(view.buckets));
  const amount = (value: number): string => fmtCoinOrUsd(value, coin);
  const whole = left < DUST;
  const some = clears >= DUST;
  const share = debt > 0 ? (clears / debt) * 100 : 0;
  const pct = share < 1 ? '<1' : num(Math.min(99, Math.floor(share)), 0);
  const rows = [
    { label: t('accounts.clearSteps.debt'), value: amount(debt) },
    { label: t('accounts.clearSteps.clearsNow'), value: amount(clears) },
    { label: t('accounts.clearSteps.left'), value: amount(left), strong: true },
  ];
  return (
    <div className="card flex flex-col gap-1.5 p-3 text-xs">
      <div className="text-[14px] font-semibold text-ink-50">{t('accounts.clearSteps.tallyTitle')}</div>
      {rows.map((row) => (
        <div
          key={row.label}
          className={`flex items-center justify-between gap-3 ${row.strong ? 'mt-0.5 border-t border-ink-800 pt-1.5 font-semibold text-ink-50' : 'text-ink-300'}`}
        >
          <span>{row.label}</span>
          <span className={`num ${row.strong ? 'text-ink-50' : 'text-ink-100'}`}>{row.value}</span>
        </div>
      ))}
      {reason && <p className="text-[11px] text-ink-400">{reason}</p>}
      <button type="button" className={`${whole ? 'btn-primary' : 'btn'} mt-1.5 w-full gap-1.5`} disabled={!some} onClick={onContinue}>
        {whole || !some
          ? t('accounts.clearSteps.continue', { route: ROUTE_LABEL[route] })
          : t('accounts.clearSteps.continuePart', { route: ROUTE_LABEL[route], pct })}
        <ArrowRight size={14} aria-hidden />
      </button>
    </div>
  );
}
