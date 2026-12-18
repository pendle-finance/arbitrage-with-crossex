import { ArrowLeft, ArrowRight } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../api/client';
import { useCustomPlan, useStartRebalance, useTransfer, type CustomMove } from '../api/queries';
import type { EvenPlan, GateAccount, GoalKind, Pool, RebalanceView, RouteName, TransferCoin } from '../api/types';
import { HoldToConfirmButton } from '../components/HoldToConfirmButton';
import { SegmentedToggle } from '../components/SegmentedToggle';
import { microLabelClass } from '../components/Th';
import { useToast } from '../components/Toast';
import { localizeServerText } from '../i18n/serverMessages';
import { borrowingBuckets, MIN_BORROW } from '../lib/borrow';
import { apiErrorText } from '../lib/apiErrorText';
import { num } from '../lib/fmt';
import { floorCents } from '../lib/ticks';
import { useDebounced } from '../lib/useDebounced';
import { useTrackSubmit } from '../lib/track';
import { RebalanceBeforeAfter, walletChanges } from './RebalanceBeforeAfter';
import { VerdictAlert } from './RebalanceBits';
import { bucketOf, flowOf, unique } from './moveCashPlan';
import { MoveCashWallets, type MovedCoin } from './MoveCashWallets';
import { realizeText, StepsFold, stepsHoverOf, walletOf } from './RebalancePlanBits';
import { planRows } from './rebalanceStepRows';
import { RebalanceModalFooter } from './RebalanceModalFooter';
import { HOLD_LABEL, HOVER, nothingToMove, PAYS_BACK, poolCoin, poolKey, waitsForDeal, waitsForTransfer } from './rebalanceCopy';
import { crossexImFull } from './rebalanceImStop';
import { daysText, defaultGoal, DUST, fmtCoinOrUsd, hasGain, isCashLimitedEven, keyOf, movesOf, paybackDays, pickedRoute } from './RebalanceHovers';
import { costPartsUsd, planSteps, receivingBorrow, receivingHeld, ROUTE_NAME_CELL, RouteRow, sharedCoin, SpotLines } from './RebalanceHovers';
import { adviceTone, ROUTE_LABEL, Term, totalCostUsd, worthLine } from './RebalanceHovers';
import { acceptedOf, cashLimitedText, canClearDebt, CUSTOM_DEBOUNCE_MS, initialGoal, isStale, parsedAmount, PLAN_CHANGED_LABEL, plainOf, presetOffText, shownOrder } from './rebalanceModalPlan';
import type { Accepted } from './rebalanceModalPlan';
import type { RebalanceTab } from './rebalanceOpener';
import { bestDebtPick, DebtOptions } from './RebalanceMethods';
import { ClearDebtStrip, RealizeTally, type ClearDebtStage } from './ClearDebtSteps';

/** The route the plan moves the cash by after realizing first. */
function bestRealizeRoute(view: RebalanceView): RouteName {
  const pick = bestDebtPick(view, view.plans.repay);
  return pick?.realize ? pick.route : (view.fullPlan?.route ?? 'convert');
}

const POOLS: readonly Pool[] = ['CROSSEX', 'HYPERLIQUID', 'LIGHTER'];

export function MoveCashTab({
  view,
  holdMs,
  lock,
  onTab,
  onStarted,
  onTransfer,
  onGoal,
  realizing = false,
  realizeBody,
  startRealizeRoute,
  onRealizeRoute,
  realizeStage = 0,
  onRealizeStage,
}: {
  view: RebalanceView;
  holdMs?: number;
  lock: string | null;
  onTab: (tab: RebalanceTab) => void;
  onStarted: () => void;
  onTransfer?: (coin: TransferCoin, wallet: GateAccount) => void;
  /** The goal as picked, for the dialog's title. */
  onGoal?: (goal: GoalKind) => void;
  /** Clearing debt by realizing uPnL first: step 1 is the realize form,
   * step 2 the picked route's transfer form. */
  realizing?: boolean;
  realizeBody?: () => ReactNode;
  /** The route picked to follow the realize, kept across a realize run. */
  startRealizeRoute?: RouteName | null;
  onRealizeRoute?: (route: RouteName) => void;
  /** Where realizing first is: 0 picking the method, then its two steps.
   * Kept by the dialog, so a realize run's Next comes back to step 1. */
  realizeStage?: ClearDebtStage;
  onRealizeStage?: (stage: ClearDebtStage) => void;
}) {
  const { t } = useTranslation();
  const transfer = useTransfer().data;
  const start = useStartRebalance();
  const track = useTrackSubmit();
  const toast = useToast();
  const { job, buckets } = view;
  const [goal, setGoal] = useState<GoalKind>(() => initialGoal(view));
  useEffect(() => onGoal?.(goal), [goal]);
  const [customText, setCustomText] = useState('');
  const [customFrom, setCustomFrom] = useState<Pool>('HYPERLIQUID');
  const [customTo, setCustomTo] = useState<Pool>('CROSSEX');
  const [acceptNext, setAcceptNext] = useState(false);
  const [pick, setPick] = useState<RouteName | null>(null);
  const [realizeRoute, setRealizeRouteState] = useState<RouteName>(() => startRealizeRoute ?? bestRealizeRoute(view));
  const setRealizeRoute = (route: RouteName) => {
    setRealizeRouteState(route);
    onRealizeRoute?.(route);
  };
  // Realizing first runs as two steps on their own screen. Step 1 stays put
  // when a realize makes the cash enough: the tally says so, and Continue
  // moves on.
  const setRealizeStage = (stage: ClearDebtStage) => onRealizeStage?.(stage);
  const needsRealize = view.fullPlan?.needsRealize === true;
  const realizeFirst = realizing || (needsRealize && view.plans.repay.balanced);

  const moveOf = (text: string): CustomMove | null => {
    const amount = parsedAmount(text);
    return goal === 'custom' && amount !== null && amount > 0 && customFrom !== customTo ? { from: customFrom, to: customTo, amount } : null;
  };
  const customMove = moveOf(useDebounced(customText, CUSTOM_DEBOUNCE_MS));
  const typedMove = moveOf(customText);
  const customQuery = useCustomPlan(customMove);
  const customPlan = customMove === null ? null : (customQuery.data?.plans.custom ?? null);
  const quotes = (candidate: EvenPlan | null, move: CustomMove | null): boolean =>
    candidate !== null && move !== null && candidate.goal.kind === 'custom' &&
    candidate.goal.from === move.from && candidate.goal.to === move.to && candidate.goal.amount === move.amount;
  const active: EvenPlan | null = goal === 'custom' ? customPlan : view.plans[goal];
  const plan = plainOf(active ?? view.plans[defaultGoal(view)]);
  const customPending = goal === 'custom' && active === null;
  const [accepted, setAccepted] = useState<Accepted | null>(() => acceptedOf(plan, pickedRoute(plan, pick).name));

  useEffect(() => {
    if (!acceptNext || active === null || !quotes(active, typedMove)) return;
    setAccepted(acceptedOf(active, pickedRoute(active, pick).name));
    setAcceptNext(false);
  }, [acceptNext, active, pick, typedMove?.from, typedMove?.to, typedMove?.amount]);

  const pickGoal = (next: GoalKind) => {
    setGoal(next);
    setPick(null);
    setAcceptNext(next === 'custom');
    if (next !== 'custom') setAccepted(acceptedOf(view.plans[next], pickedRoute(view.plans[next], null).name));
  };
  const sendableOf = (pool: Pool): number => {
    const own = Math.max(0, bucketOf(buckets, pool)?.cash ?? 0);
    const gate = pool === 'CROSSEX' ? (buckets.find((b) => keyOf(b) === 'USDC/GATE')?.cash ?? 0) : 0;
    return floorCents(own + (gate >= DUST ? gate : 0));
  };
  const enterCustom = () => {
    const first = movesOf(planSteps(plan))[0];
    setCustomFrom(first?.from ?? 'HYPERLIQUID');
    setCustomTo(first?.to ?? 'CROSSEX');
    const cash = sendableOf(first?.from ?? 'HYPERLIQUID');
    const prefill = floorCents(Math.min(plan.moves, cash));
    setCustomText(prefill > 0 ? String(prefill) : '');
    pickGoal('custom');
  };
  const editCustom = (apply: () => void) => {
    apply();
    setAcceptNext(true);
  };
  const onStartError = (error: Error) => {
    if (error instanceof ApiError && error.label === PLAN_CHANGED_LABEL) return setAccepted(null);
    toast.push('error', apiErrorText(error));
  };

  const { name: chosen, route } = pickedRoute(plan, pick ?? accepted?.name ?? null);
  const choose = (name: RouteName | null) => {
    setPick(name);
    setAccepted(acceptedOf(plan, pickedRoute(plan, name).name));
  };
  const moves = movesOf(planSteps(plan));
  const fromPools = goal === 'custom' ? [customFrom] : unique(moves.map((move) => move.from));
  const toPools = goal === 'custom' ? [customTo] : unique(moves.map((move) => move.to));
  const flow = flowOf(buckets, route, toPools);
  const changeOf = (key: string, side: 'from' | 'to'): number => {
    const wallet = route.after.find((w) => keyOf(w) === key);
    const before = buckets.find((b) => keyOf(b) === key)?.cash ?? 0;
    if (!wallet) return 0;
    return Math.max(0, side === 'from' ? before - wallet.cash : wallet.cash - before);
  };
  const cashMoved = (pool: Pool, side: 'from' | 'to'): MovedCoin[] => [
    { amount: changeOf(poolKey(pool), side), coin: poolCoin(pool) },
    ...(pool === 'CROSSEX' && side === 'from' ? [{ amount: changeOf('USDC/GATE', side), coin: 'USDC' }] : []),
  ];
  const sentUsd = fromPools.flatMap((pool) => cashMoved(pool, 'from')).reduce((sum, coin) => sum + coin.amount, 0);
  const aboveMost = goal === 'custom' && plan.goal.kind === 'custom' && plan.customMaxUsd != null && plan.goal.amount > plan.customMaxUsd;
  const pricing = goal === 'custom' && !customPending && (acceptNext || !quotes(plan, typedMove));
  const stale = !pricing && isStale(accepted, plan, chosen);
  let transferLock: string | null = null;
  if (transfer?.lock === 'deal') transferLock = waitsForDeal();
  if (transfer?.transfer?.status === 'moving') transferLock = waitsForTransfer();
  const waits = lock ?? transferLock;
  const clearsBorrow = goal !== 'custom' || receivingBorrow(buckets, planSteps(plan)) !== null;
  const worth = chosen === null || !clearsBorrow ? null : worthLine(plan, route, buckets);
  const days = chosen === null ? null : paybackDays(plan, route, buckets);
  const imStop = fromPools.includes('CROSSEX') ? crossexImFull(view.imUsed) : null;
  // Step 2 of Clear debt names the method picked in step 1. When a later poll
  // makes that method unavailable, the plan falls back to another one, and the
  // hold would send a route the screen does not name.
  const methodGone = goal === 'repay' && realizeFirst && realizeBody !== undefined && realizeStage === 2 && chosen !== realizeRoute;
  const goneReason = plan.routes[realizeRoute]?.reason ?? null;
  // Back on the list, the best method still open is picked, not the gone one.
  const changeMethod = () => {
    if (methodGone) setRealizeRoute(bestRealizeRoute(view));
    setRealizeStage(0);
  };
  const cashShort = goal === 'repay' && !plan.balanced && flow.left >= DUST && flow.borrowCoin !== null;
  const walletPools = POOLS.filter((pool) => buckets.some((bucket) => keyOf(bucket) === poolKey(pool)));
  const serverMax = goal === 'custom' && plan.goal.kind === 'custom' && plan.goal.from === customFrom ? plan.customMaxUsd : null;
  const fromCash = serverMax != null ? floorCents(serverMax) : sendableOf(customFrom);
  const borrowing = borrowingBuckets(buckets);
  const borrowTotal = borrowing.reduce((total, b) => total + b.borrow, 0);

  const goalOptions = [
    {
      value: 'repay' as const,
      label: t('accounts.moveCash.clearDebt'),
      sub: borrowTotal >= MIN_BORROW ? fmtCoinOrUsd(borrowTotal, sharedCoin(borrowing)) : undefined,
      disabled: !canClearDebt(view),
      title: canClearDebt(view) ? undefined : presetOffText('repay', view.plans.repay),
    },
    { value: 'even' as const, label: t('accounts.moveCash.balancePositions'), disabled: view.plans.even.balanced, title: presetOffText('even', view.plans.even) },
    { value: 'custom' as const, label: t('accounts.moveCash.custom') },
  ];

  let body: ReactNode;
  if (customPending) {
    const hint = customMove === null ? t('accounts.rebalanceModal.typeAmount') : customQuery.isError ? customQuery.error.message : t('common.refreshing');
    body = <p className="text-xs text-ink-400">{hint}</p>;
  } else if (goal === 'custom' && plan.balanced && !aboveMost) {
    const least = plan.goal.kind === 'custom' && plan.customMinUsd !== undefined && plan.goal.amount < plan.customMinUsd ? plan.customMinUsd : null;
    const text = least !== null ? realizeText('customMin', { min: num(least), coin: poolCoin(customFrom) }) : isCashLimitedEven(plan) ? cashLimitedText(plan) : nothingToMove();
    body = <p className="text-xs text-ink-400">{text}</p>;
  } else if (aboveMost) {
    body = (
      <>
        <VerdictAlert tone="warn" text={realizeText('customMax', { max: num(floorCents(plan.customMaxUsd ?? 0)), coin: poolCoin(customFrom) })} />
        {waits !== null ? (
          <p className="text-xs text-ink-400">{waits}</p>
        ) : (
          <HoldToConfirmButton className="w-full" holdMs={holdMs} disabled onConfirm={() => undefined}>{HOLD_LABEL.custom}</HoldToConfirmButton>
        )}
      </>
    );
  } else {
    const parts = costPartsUsd(plan, route);
    body = (
      <>
        <div className="flex flex-col gap-2">
          {/* Clearing debt picks the route in the choices above. */}
          {goal !== 'repay' && (
            <>
              <div className={`relative flex items-center gap-3 px-3 ${microLabelClass}`}>
                <span className="absolute left-0">
                  <Term label={t('accounts.rebalanceModal.route')} text={HOVER.route} />
                </span>
                <span className="w-3.5 shrink-0" />
                <span className={ROUTE_NAME_CELL} />
                <span className="flex-1">{t('accounts.rebalanceModal.time')}</span>
                <span className="text-right">{t(hasGain(plan) ? 'accounts.moveCash.feeHeadGain' : 'accounts.moveCash.feeHead')}</span>
              </div>
              <div role="radiogroup" aria-label={t('accounts.rebalanceModal.route')} className="flex flex-col gap-1.5">
                {shownOrder(plan, accepted).map((name) => (
                  <RouteRow key={name} route={name} plan={plan} checked={chosen === name} signs={hasGain(plan)} onPick={() => choose(name)} />
                ))}
              </div>
            </>
          )}
          {/* While the picked method is gone, the plan's numbers are another method's. */}
          {route.steps.length > 0 && !methodGone && (
            <StepsFold
              hover={stepsHoverOf(route.rounds, receivingHeld(buckets, planSteps(plan)))}
              rows={planRows(route)}
            />
          )}
        </div>
        {/* No separate Cost box: the picked route's row already reads its total,
            fee and price impact. */}
        {!methodGone && (
          <RebalanceBeforeAfter
            rows={walletChanges(view, plan, route)}
            mode="after"
            footer={days !== null && days > 0 ? { label: t('accounts.moveCash.paysBackLabel'), value: daysText(days), hover: PAYS_BACK(daysText(days)) } : null}
          />
        )}
        {cashShort && !methodGone && (
          <p className="num text-xs text-ink-300">
            {t('accounts.moveCash.cashShort', { left: num(flow.left), coin: flow.borrowCoin, wallet: fromPools.map(walletOf).join(' + ') })}
          </p>
        )}
        <SpotLines transfer={transfer} job={job} onTransfer={onTransfer} />
        {imStop ? (
          <VerdictAlert
            tone="warn"
            text={<span className="num">{t('accounts.borrowCard.imUsed', { pct: num(imStop.pct * 100, 1) })}</span>}
            action={{ label: t('accounts.moveCash.deleverLink'), onClick: () => onTab('delever') }}
          />
        ) : methodGone ? (
          <VerdictAlert
            tone="warn"
            text={t('accounts.clearSteps.methodGone', { route: ROUTE_LABEL[realizeRoute], reason: goneReason ? localizeServerText(goneReason) : t('accounts.clearSteps.methodGoneNoReason') })}
            action={{ label: t('accounts.clearSteps.changeMethod'), onClick: changeMethod }}
          />
        ) : (
          <RebalanceModalFooter
            rows={[]}
            holdLabel={HOLD_LABEL.custom}
            verdict={worth?.tone === 'warn' ? <VerdictAlert tone={adviceTone(worth)} text={worth.text} /> : undefined}
            optional={worth !== null && worth.tone !== 'act'}
            stale={stale}
            lock={waits}
            pricing={pricing}
            holdMs={holdMs}
            disabled={waits !== null || chosen === null || start.isPending || pricing}
            onRefresh={() => setAccepted(acceptedOf(plan, chosen))}
            onConfirm={() => {
              if (!chosen) return;
              track(() => ({
                action: goal === 'repay' ? 'clear-debt' : 'rebalance',
                button: goal === 'repay' ? 'clear-debt' : 'move-cash',
                shown: { amount: [customMove?.amount ?? sentUsd, 'usd'], tradingFee: [parts.feeUsd, 'usd'], priceImpact: [parts.impactUsd, 'usd'], totalCost: [parts.totalUsd, 'usd'] },
                options: { goal, route: chosen, from: customMove?.from, to: customMove?.to },
                warnings: [worth?.tone === 'warn' && worth.text],
              }));
              start.mutate(
                { kind: 'move', goal, route: chosen, costUsd: totalCostUsd(plan, route), ...(goal === 'custom' && customMove ? customMove : {}) },
                { onSuccess: onStarted, onError: onStartError },
              );
            }}
          />
        )}
      </>
    );
  }

  const plainForm = (
    <>
      <MoveCashWallets
        custom={goal === 'custom'}
        sent={fromPools}
        arrives={toPools}
        cashMoved={cashMoved}
        hasBorrow={flow.hasBorrow}
        pools={walletPools}
        from={customFrom}
        to={customTo}
        text={customText}
        fromCash={fromCash}
        onFrom={(pool) => editCustom(() => setCustomFrom(pool))}
        onTo={(pool) => editCustom(() => setCustomTo(pool))}
        onText={(text) => editCustom(() => setCustomText(text))}
      />
      {body}
    </>
  );
  const twoStep = goal === 'repay' && realizeFirst && realizeBody !== undefined;
  const backLink = (label: string, to: ClearDebtStage) => (
    <button type="button" className="btn-link inline-flex items-center self-start gap-1.5 text-xs" onClick={() => (to === 0 ? changeMethod() : setRealizeStage(to))}>
      <ArrowLeft size={13} aria-hidden />
      {label}
    </button>
  );

  // The picked method's own screen: its two steps, each step's action first
  // and the way on after it.
  if (twoStep && realizeStage !== 0) {
    return (
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <ClearDebtStrip step={realizeStage} route={realizeRoute} />
          {backLink(t('accounts.clearSteps.changeMethod'), 0)}
        </div>
        {realizeStage === 1 ? (
          <>
            {realizeBody()}
            <RealizeTally
              view={view}
              route={realizeRoute}
              onContinue={() => {
                choose(realizeRoute);
                setRealizeStage(2);
              }}
            />
          </>
        ) : (
          <>
            {backLink(t('accounts.clearSteps.back'), 1)}
            {plainForm}
          </>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <div className={microLabelClass}>
          <Term label={t('accounts.moveCash.goal')} text={HOVER.presets} />
        </div>
        <SegmentedToggle<GoalKind>
          ariaLabel={t('accounts.rebalanceModal.preset')}
          fill
          value={goal}
          options={goalOptions}
          onChange={(next) => (next === 'custom' ? enterCustom() : pickGoal(next))}
        />
      </div>
      {goal === 'repay' && canClearDebt(view) && (
        <DebtOptions
          view={view}
          plan={view.plans.repay}
          value={realizeFirst ? { realize: true, route: realizeRoute } : { realize: false, route: chosen ?? 'convert' }}
          onChange={(next) => {
            if (next.realize) setRealizeRoute(next.route);
            else choose(next.route);
            onTab(next.realize ? 'realize' : 'move');
          }}
        />
      )}
      {twoStep ? (
        <button type="button" className="btn-primary w-full gap-1.5" onClick={() => setRealizeStage(1)}>
          {t('accounts.clearSteps.start', { route: ROUTE_LABEL[realizeRoute] })}
          <ArrowRight size={14} aria-hidden />
        </button>
      ) : (
        <>
      {plainForm}
        </>
      )}
    </div>
  );
}
