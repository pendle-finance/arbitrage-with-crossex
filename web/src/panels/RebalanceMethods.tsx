import { Check } from 'lucide-react';
import { useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { EvenPlan, RebalanceView, RouteName } from '../api/types';
import { Chip } from '../components/Chip';
import { GainOrCost, isGain } from '../components/CostResult';
import { fmtUsd, num } from '../lib/fmt';
import { t } from '../i18n';
import { localizeServerText } from '../i18n/serverMessages';
import { floorCents } from '../lib/ticks';
import { clearedShareOf, costPartsUsd, daysText, DUST, ROUTE_LABEL } from './RebalanceHovers';
import { realizeBlockedReason } from './rebalanceCopy';
import { FoldToggle } from './RebalancePlanBits';

/** How the debt is cleared: a route, after realizing uPnL or not. */
export interface DebtPick {
  realize: boolean;
  route: RouteName;
}

export type DebtRow = DebtPick & {
  /** Share of the debt it clears, 0–1 ('part' when not known how
   * much); null when it cannot run. */
  clears: number | 'part' | null;
  costUsd: number | null;
  /** The cost as days of the interest it stops, as the card reads it;
   * null when not known. */
  days: number | null;
  /** Why it cannot run, or why the plan has no Realize. */
  reason: string | null;
  /** Realizing first, when the plan has no Realize. */
  unneeded: boolean;
};

const ROUTES: readonly RouteName[] = ['loop', 'mix', 'convert'];

/**
 * Every way to clear the debt, always in the same order: each route on the
 * cash already sendable, then each after realizing uPnL first. Realizing
 * first is greyed out when the plan has no Realize.
 */
export function debtRows(view: RebalanceView, plan: EvenPlan): DebtRow[] {
  const full = view.fullPlan ?? null;
  const needsRealize = full !== null && full.needsRealize;
  // Days of interest the way the card counts them: the cost over what the
  // route saves a day; the plan's own pick carries the card's very figure.
  const perDay = interestPerDayUsd(view);
  const daysOf = (costUsd: number | null, savesPerDayUsd: number): number | null => {
    if (costUsd === null) return null;
    const per = savesPerDayUsd > 0 ? savesPerDayUsd : perDay;
    // Whole days, rounded up as the server rounds the card's figure.
    return per > 0 ? Math.ceil(Math.round((costUsd / per) * 1e6) / 1e6) : null;
  };
  const plain = ROUTES.flatMap((route): DebtRow[] => {
    const each = plan.routes[route];
    if (!each) return [];
    const blocked = plan.balanced || !each.available;
    const costUsd = blocked ? null : costPartsUsd(plan, each).totalUsd;
    return [{
      realize: false,
      route,
      clears: blocked ? null : clearedShareOf(view.buckets, each),
      costUsd,
      days: daysOf(costUsd, each.savesPerDayUsd),
      reason: blocked && each.reason ? localizeServerText(each.reason) : null,
      unneeded: false,
    }];
  });
  const noProfit = view.realize === null || (view.realize?.all === null && view.realize.pools.length < 2);
  const unplanned = plain.some((row) => row.clears === 1) ? t('accounts.rebalanceFlow.unneeded') : noProfit ? t('accounts.rebalanceFlow.noProfit') : t('accounts.rebalanceFlow.notInPlan');
  // Not needed, the realize rows still show, greyed, one per plain route.
  const priced = needsRealize ? ROUTES.filter((route) => full.routes?.[route]) : [];
  const realizeRoutes = priced.length > 0 ? priced : ROUTES.filter((route) => route !== 'mix' && plan.routes[route]);
  const realize = realizeRoutes.map((route): DebtRow => {
    const each = needsRealize ? full.routes?.[route] : undefined;
    const refused = needsRealize ? full.refused : null;
    const costUsd = each && !refused ? each.costUsd : null;
    // The plan's own run (named, or the one costing what the plan costs)
    // shows the card's own days figure.
    const picked = needsRealize && (full.route ?? route) === route && full.days !== null && costUsd === full.costUsd;
    return {
      realize: true,
      route,
      clears: each && !refused ? (each.debtLeftUsd < DUST ? 1 : 'part') : null,
      costUsd,
      days: picked ? full.days : costUsd === null ? null : (each?.days ?? null),
      reason: refused ? realizeBlockedReason(refused) : needsRealize ? null : unplanned,
      unneeded: !needsRealize,
    };
  });
  return [...plain, ...realize];
}

/** What the debt's interest costs a day, for reading a cost as days of it. */
function interestPerDayUsd(view: RebalanceView): number {
  return view.buckets.filter((b) => floorCents(b.borrow) > 0).reduce((sum, b) => sum + Math.max(0, b.interestPerDayUsd), 0);
}

const same = (a: DebtPick, b: DebtPick): boolean => a.realize === b.realize && a.route === b.route;
const rowKey = (row: DebtPick): string => `${row.realize}:${row.route}`;

const STEP: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

/**
 * The plan's own pick, which the forms open on: realizing first when the
 * cash falls short, then the route the plan moves the cash by. Falls back
 * to the cheapest way that clears when the plan names none.
 */
export function bestDebtPick(view: RebalanceView, plan: EvenPlan): DebtPick | null {
  const rows = debtRows(view, plan).filter((r) => r.clears !== null && r.costUsd !== null && !r.unneeded);
  const full = view.fullPlan ?? null;
  const realize = full !== null && full.needsRealize;
  const named = realize ? (full.route ?? null) : plan.recommended;
  const pick = rows.find((r) => r.realize === realize && r.route === named);
  if (pick) return { realize: pick.realize, route: pick.route };
  const clearing = rows.filter((r) => r.clears === 1);
  const cheapest = (clearing.length > 0 ? clearing : rows).reduce<DebtRow | null>((a, b) => (a === null || (b.costUsd ?? 0) < (a.costUsd ?? 0) ? b : a), null);
  return cheapest && { realize: cheapest.realize, route: cheapest.route };
}

/**
 * The ways to clear the debt as one radio list: whether each clears it, and
 * what it costs, read as days of the interest it stops. The plan's own pick
 * is recommended.
 */
export function DebtOptions({ view, plan, value, onChange }: { view: RebalanceView; plan: EvenPlan; value: DebtPick; onChange: (pick: DebtPick) => void }) {
  const { t } = useTranslation();
  const group = useRef<HTMLDivElement>(null);
  const all = debtRows(view, plan);
  const pick = bestDebtPick(view, plan);
  const isOff = (row: DebtRow): boolean => row.unneeded || row.clears === null;
  const isPick = (row: DebtRow): boolean => pick !== null && same(pick, row);
  const rankOf = (row: DebtRow): number => (isPick(row) ? 0 : isOff(row) ? 2 : 1);
  const ranked = [...all].sort((a, b) => rankOf(a) - rankOf(b));
  // Every way shows at first, the plan's pick on top; the order holds while
  // it stays open, so a poll never moves a row under the pointer.
  const [openOrder, setOpenOrder] = useState<string[] | null>(() => ranked.map(rowKey));
  const closed = pick === null ? all : ranked.filter((row) => isPick(row) || same(row, value));
  const placeOf = (row: DebtRow): number => {
    const at = openOrder?.indexOf(rowKey(row)) ?? -1;
    return at < 0 ? all.length : at;
  };
  const rows = openOrder === null ? closed : [...all].sort((a, b) => placeOf(a) - placeOf(b));
  // One stop in the tab order: the picked row, or the first that can run.
  const live = rows.filter((row) => !isOff(row));
  const stop = live.find((row) => same(row, value)) ?? live[0];
  const signs = all.some((row) => row.costUsd !== null && isGain(row.costUsd));
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = STEP[e.key];
    if (step === undefined || live.length === 0) return;
    e.preventDefault();
    const at = Math.max(0, live.findIndex((row) => same(row, value)));
    const next = live[(at + step + live.length) % live.length];
    if (same(next, value)) return;
    onChange({ realize: next.realize, route: next.route });
    group.current?.querySelector<HTMLButtonElement>(`[data-row="${rowKey(next)}"]`)?.focus();
  };
  return (
    <div className="flex flex-col items-start gap-2">
      <div ref={group} role="radiogroup" aria-label={t('accounts.rebalanceFlow.method')} onKeyDown={onKey} className="flex w-full flex-col gap-1.5">
        {rows.map((row) => {
          const off = isOff(row);
          // A row that cannot run is never the checked one, even if the value
          // still names it from before a poll. A realize row only made
          // unneeded by the realize it picked stays checked: its two steps
          // are still under way.
          const on = same(row, value) && (!off || row.unneeded);
          const label = row.realize ? t('accounts.rebalanceFlow.realizeThen', { route: ROUTE_LABEL[row.route] }) : ROUTE_LABEL[row.route];
          // Why a row cannot run, said in the row, not hidden in a hover.
          const why = off ? row.reason : null;
          return (
            <button
              key={rowKey(row)}
              data-row={rowKey(row)}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={off}
              tabIndex={stop !== undefined && same(row, stop) ? 0 : -1}
              onClick={() => onChange({ realize: row.realize, route: row.route })}
              className={`flex items-start gap-3 ${why ? '' : 'sm:items-center'} rounded-[5px] border px-3 py-2.5 text-left transition-colors ${
                on ? 'border-info bg-info/10' : off ? 'cursor-not-allowed border-ink-800 opacity-50' : 'border-ink-700 hover:border-ink-500'
              }`}
            >
              <span className="flex h-5 shrink-0 items-center">
                <span className={`flex size-3.5 items-center justify-center rounded-full border ${on ? 'border-info' : 'border-ink-500'}`}>
                  {on && <span className="size-1.5 rounded-full bg-info" />}
                </span>
              </span>
              {/* On a narrow screen the status and the cost sit under the label. */}
              <span className={`flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:gap-3 ${why ? 'sm:items-baseline' : 'sm:items-center'}`}>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-[13px] font-semibold leading-5 text-ink-50">
                    {label}
                    {isPick(row) && (
                      <Chip sm tone="green" className="font-semibold">
                        {t('accounts.rebalanceFlow.recommended')}
                      </Chip>
                    )}
                  </span>
                  {why && <span className="text-[11px] text-ink-400">{why}</span>}
                </span>
                <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1 sm:contents">
                  <span className="num whitespace-nowrap text-[12px] sm:w-24 sm:shrink-0 sm:text-right">
                    {row.unneeded ? null : row.clears === 1 ? (
                      <span className="text-grass">
                        <Check size={13} aria-hidden className="mr-1 inline align-[-2px]" />
                        {t('accounts.rebalanceFlow.clears')}
                      </span>
                    ) : row.clears === null ? (
                      <span className="text-guava">{t('accounts.rebalanceFlow.blocked')}</span>
                    ) : (
                      <span className="text-ink-300">
                        {row.clears === 'part' ? t('accounts.rebalanceFlow.clearsSome') : t('accounts.rebalanceFlow.clearsPart', { pct: num(Math.min(99, Math.round(row.clears * 100)), 0) })}
                      </span>
                    )}
                  </span>
                  <span className="flex items-baseline gap-2 whitespace-nowrap sm:w-36 sm:shrink-0 sm:flex-col sm:items-end sm:gap-0">
                    <span className="num text-[13px] font-semibold text-ink-50">{row.costUsd === null ? '—' : signs ? <GainOrCost costUsd={row.costUsd} signs /> : fmtUsd(row.costUsd)}</span>
                    {row.costUsd !== null && isGain(row.costUsd) ? (
                      <span className="text-[11px] text-ink-400">{t('accounts.rebalanceFlow.estGain')}</span>
                    ) : (
                      row.costUsd !== null &&
                      row.days !== null && <span className="num text-[11px] text-ink-400">{t('accounts.rebalanceFlow.interestDays', { days: daysText(row.days) })}</span>
                    )}
                  </span>
                </span>
              </span>
            </button>
          );
        })}
      </div>
      {closed.length < all.length && (
        <FoldToggle open={openOrder !== null} onToggle={() => setOpenOrder(openOrder === null ? ranked.map(rowKey) : null)}>
          {openOrder === null ? t('accounts.rebalanceFlow.showAll') : t('accounts.rebalanceFlow.showFewer')}
        </FoldToggle>
      )}
    </div>
  );
}
