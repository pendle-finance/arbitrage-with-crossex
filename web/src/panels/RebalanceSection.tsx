import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { liveTwapsOf, usePositions, useRebalance, useTransfer, useTwaps } from '../api/queries';
import type { FullPlan, RebalanceJob, RebalanceView } from '../api/types';
import { Chip } from '../components/Chip';
import { isGain } from '../components/CostResult';
import { FreshnessButton } from '../components/FreshnessIndicator';
import { t } from '../i18n';
import { borrowingBuckets, borrowTotalUsd } from '../lib/borrow';
import { floorCents } from '../lib/ticks';
import { fmtAbout, fmtUsd, num } from '../lib/fmt';
import { useNow } from '../lib/useNow';
import { useSettledError } from '../lib/useSettledError';
import { VerdictAlert } from './RebalanceBits';
import { jobSeconds, jobSecondsLeft } from './rebalanceStepRows';
import { abandonedGapText, hasLeftGap } from './rebalanceCardGap';
import { inTransferPart, routePartOf } from './rebalanceJobSteps';
import { CARD_LABEL, realizeBlockedReason, sizeText, twapHoldsClearDebt, verdictRateUnknown, waitsForDeal, waitsForTransfer } from './rebalanceCopy';
import { borrowFacts, daysText, DUST, Facts, hasUnknownRate, HYPERLIQUID_INTEREST_FREE_USDC, isFreeBorrow, pickedRoute, repayOf, WORTH_IT_DAYS, type VerdictTone } from './RebalanceHovers';
import { RebalanceInfo, roundCountOf, roundOf, ROUTE_LABEL } from './RebalanceHovers';
import { crossexImFull } from './rebalanceImStop';
import { useRebalanceOpener } from './rebalanceOpener';
import { useTradeFlowOptional } from '../trade/TradeFlow';

const timeLeft = (seconds: number): string =>
  fmtAbout(seconds)
    .replace(/(\d+) ?h\b/, (_all, n: string) => t('accounts.rebalanceSection.hours', { count: Number(n), n }))
    .replace(/(\d+(?:\.\d+)?) ?(?:min|m)\b/, (_all, n: string) => t('accounts.rebalanceSection.minutes', { count: Number(n), n }));

const isSliced = (job: RebalanceJob): boolean => job.kind === 'realize' || job.kind === 'delever';

function jobWhat(job: RebalanceJob): string {
  return job.kind === 'realize' || job.kind === 'delever' ? t(`accounts.rebalanceTabs.${job.kind}` as 'accounts.rebalanceTabs.move') : CARD_LABEL[job.goal];
}

function jobVerdict(job: RebalanceJob, now: number): string {
  // A Realize done and handing on to its transfer reads as that transfer.
  if (inTransferPart(job)) {
    if (job.status === 'halted') return t(job.paused ? 'accounts.rebalanceSection.transferPaused' : 'accounts.rebalanceSection.transferStopped');
    return t('accounts.rebalanceSection.transferRunning', { route: ROUTE_LABEL[job.then?.route ?? job.route] });
  }
  const round = roundOf(job);
  const what = jobWhat(job);
  if (isSliced(job) && job.status === 'halted') {
    return t(job.paused ? 'accounts.rebalanceSection.paused' : 'accounts.rebalanceSection.stopped', { what });
  }
  if (job.status === 'halted') {
    return round === null
      ? t('accounts.rebalanceSection.haltedAtConvert', { what })
      : t('accounts.rebalanceSection.haltedInRound', { what, round: num(round, 0) });
  }
  const total = isSliced(job) ? 0 : jobSeconds(job);
  const left = jobSecondsLeft(job, now);
  if (total <= 0) return t('accounts.rebalanceSection.running', { what });
  return left > 0 ? t('accounts.rebalanceSection.runningLeft', { what, left: timeLeft(left) }) : t('accounts.rebalanceSection.runningLong', { what });
}

function jobButton(job: RebalanceJob): string {
  if (inTransferPart(job)) {
    if (job.status === 'halted') return t(job.paused ? 'accounts.rebalanceSection.pausedOpen' : 'accounts.rebalanceSection.stoppedOpen');
    // Planning has no steps yet; once started, the transfer counts its rounds.
    return job.then?.state === 'planning' ? t('common.running') : jobButton(routePartOf(job));
  }
  if (isSliced(job) && job.status === 'halted' && job.paused) return t('accounts.rebalanceSection.pausedOpen');
  if (isSliced(job) && job.status === 'running') return t('common.running');
  if (job.status === 'halted') return t('accounts.rebalanceSection.stoppedOpen');
  const round = roundOf(job);
  return round === null
    ? t('accounts.rebalanceSection.runningConvert')
    : t('accounts.rebalanceSection.runningRound', { round: num(round, 0), rounds: num(roundCountOf(job), 0) });
}

type CardVerdict = { tone: VerdictTone | 'recommend'; text: ReactNode; sub: string | null; primary: boolean };

function planLine(plan: FullPlan): string {
  return plan.needsRealize ? t('accounts.borrowCard.lineRealizeThenMove') : t('accounts.borrowCard.lineMove');
}

function borrowVerdict(view: RebalanceView, onDelever: () => void): CardVerdict | null {
  const plan = view.fullPlan ?? null;
  if (hasUnknownRate(view.buckets)) return { tone: 'warn', text: verdictRateUnknown(), sub: null, primary: false };
  if (plan?.refused) {
    const imFull = plan.refused.reason === 'no-margin' ? (crossexImFull(view.imUsed)?.pct ?? null) : null;
    const reason = imFull === null ? realizeBlockedReason(plan.refused) : t('accounts.borrowCard.imUsed', { pct: num(imFull * 100, 1) });
    const blocked = t('accounts.borrowCard.blocked', { reason });
    if (imFull === null) return { tone: 'warn', text: blocked, sub: null, primary: false };
    const text = (
      <>
        <span>{blocked}</span>{' '}
        <button type="button" className="btn-link" onClick={onDelever}>
          {t('accounts.borrowCard.deleverLink')}
        </button>
      </>
    );
    // Margin too full to even realize: only a delever frees it — urgent.
    return { tone: 'act', text, sub: null, primary: false };
  }
  if (!plan?.clearsBorrow || plan.days === null) return null;
  const days = daysText(plan.days);
  const cost = fmtUsd(plan.costUsd);
  if (plan.days <= WORTH_IT_DAYS) {
    // The house scheme: worth doing now = amber, not worth it yet = blue.
    return { tone: 'recommend', text: isGain(plan.costUsd) ? t('accounts.borrowCard.recommendedGain', { gain: fmtUsd(-plan.costUsd) }) : t('accounts.borrowCard.recommended', { cost, days }), sub: planLine(plan), primary: true };
  }
  return {
    tone: 'info',
    text: t('accounts.borrowCard.notRecommended', { cost, days }),
    sub: t('accounts.borrowCard.needs', { line: planLine(plan) }),
    primary: false,
  };
}

function cashClearsLine(view: RebalanceView): string | null {
  const plan = view.fullPlan;
  if (!plan || plan.refused || plan.clearsBorrow || plan.needsRealize) return null;
  const borrow = borrowTotalUsd(view.buckets);
  const cash = floorCents(repayOf(view.buckets, pickedRoute(view.plans.repay, plan.route ?? null).route).amount);
  return borrow - cash < DUST ? null : t('accounts.borrowCard.cashClears', { a: num(cash), b: num(borrow) });
}

export function RebalanceSection({
  actions,
}: {
  actions?: ReactNode;
}) {
  const { t } = useTranslation();
  const query = useRebalance();
  const transfer = useTransfer().data;
  const now = useNow();
  const openRebalance = useRebalanceOpener();
  const flow = useTradeFlowOptional();
  const liveTwaps = liveTwapsOf(useTwaps().data);
  const [openedWith] = useState(query.dataUpdatedAt);
  const loadError = useSettledError(query.status, query.error);
  const view = query.data;
  const positions = usePositions(view?.job ? hasLeftGap(view.job) : false).data?.positions;
  const title = (
    // The title is the info hover's trigger, which brings its own colour.
    <h2 className="text-[16px] font-semibold leading-5 text-ink-50 [&_[role=button]]:text-ink-50">
      <RebalanceInfo />
    </h2>
  );

  if (!view && !loadError && !actions) return null;

  // One tree in every state: `actions` always sits last in the button row, so
  // Manual Transfer keeps its open window and its transfer id while Rebalance
  // loads, fails or refreshes.
  let header: ReactNode = null;
  let facts: ReactNode = null;
  let line: ReactNode = null;
  let main: ReactNode = null;

  if (!view) {
    if (loadError) {
      header = title;
      line = (
        <p role="alert" className="text-xs text-rose-300">
          {t('accounts.rebalanceSection.loadFailed', { message: loadError.message })}
        </p>
      );
      main = (
        <button type="button" className="btn-ghost-xs leading-4" onClick={() => void query.refetch()}>
          {t('common.retry')}
        </button>
      );
    }
  } else {
    const { buckets } = view;
    const job = view.job && (view.job.status === 'running' || view.job.status === 'halted') ? view.job : null;
    const showAge = loadError !== null || (openedWith > 0 && query.dataUpdatedAt === openedWith);
    const hasBorrow = borrowingBuckets(buckets).length > 0;
    const moving = transfer?.transfer?.status === 'moving';
    const dealWorking = transfer?.lock === 'deal';

    let chip: ReactNode = null;
    if (job?.status === 'running') chip = <Chip tone="info">{t('common.running')}</Chip>;
    if (job?.status === 'halted') chip = job.paused ? <Chip tone="info">{t('common.paused')}</Chip> : <Chip tone="red">{t('common.stopped')}</Chip>;

    let verdict: CardVerdict | null = null;
    let muted: string | null = null;
    if (job) verdict = { tone: 'info', text: jobVerdict(job, now), sub: null, primary: false };
    else if (!hasBorrow) muted = t('accounts.borrowCard.none');
    else if (isFreeBorrow(buckets)) muted = t('accounts.borrowCard.free', { amount: num(HYPERLIQUID_INTEREST_FREE_USDC, 0) });
    else {
      verdict = borrowVerdict(view, () => openRebalance({ tab: 'delever' }));
      if (verdict === null) muted = cashClearsLine(view);
    }
    const leftOpen = view.job ? abandonedGapText(view.job, positions) : null;
    const borosGap = view.job?.kind === 'delever' && view.job.status !== 'done' ? (view.job.borosGapYu ?? 0) : 0;

    let label: ReactNode = hasBorrow ? t('accounts.borrowCard.reduce') : t('accounts.rebalanceTabs.move');
    if (job) label = jobButton(job);
    else if (moving) label = waitsForTransfer();
    else if (dealWorking) label = waitsForDeal();
    // A live TWAP holds Clear debt and a manual transfer alike: one line
    // under both buttons says why. A live Delever still opens its run.
    const twapHold = twapHoldsClearDebt(liveTwaps);
    const disabled = !job && (moving || dealWorking || twapHold !== null);
    const primary = !job && verdict?.primary === true;

    header = (
      <div className="flex items-center gap-3">
        {title}
        <div className="ml-auto flex items-center gap-2">
          {showAge && (
            <FreshnessButton
              dense
              dataUpdatedAt={query.dataUpdatedAt}
              staleError={loadError !== null}
              title={t('accounts.rebalanceSection.readAgain')}
              onRefetch={() => void query.refetch()}
            />
          )}
          {chip}
        </div>
      </div>
    );
    facts = <Facts items={borrowFacts(buckets)} className="flex flex-wrap gap-x-10 gap-y-2" />;
    if (verdict !== null) line = <VerdictAlert tone={verdict.tone} text={verdict.text} sub={verdict.sub} />;
    if (muted !== null) line = <p className="num text-xs text-ink-400">{muted}</p>;
    if (borosGap > 0) {
      line = (
        <>
          {line}
          <p className="num text-xs text-guava">{t('accounts.deleverTab.borosNoPerp', { amount: sizeText(borosGap) })}</p>
        </>
      );
    }
    if (leftOpen !== null) {
      line = (
        <>
          {line}
          <p className="num text-xs text-guava">{leftOpen}</p>
        </>
      );
    }
    if (twapHold !== null) {
      const twap = liveTwaps.find((run) => run.status === 'running') ?? liveTwaps[0];
      line = (
        <>
          {line}
          <p role="status" className="flex flex-wrap items-baseline gap-x-2 text-xs text-ink-400">
            {twapHold}
            {flow && (
              <button type="button" className="btn-link" onClick={() => flow.openRun({ kind: 'twap', jobId: twap.id })}>
                {t('trade.recovery.view')}
              </button>
            )}
          </p>
        </>
      );
    }
    main = (
      <button type="button" className={primary ? 'btn btn-primary num' : 'btn num'} disabled={disabled} onClick={() => openRebalance(!job && !hasBorrow ? { tab: 'move' } : undefined)}>
        {label}
      </button>
    );
  }

  return (
    // Its own card on the page, so no rule above it.
    <section aria-label={t('accounts.borrowCard.title')} className="flex flex-col gap-4">
      {header}
      {facts}
      {line}
      <div className="flex flex-wrap items-center gap-3">
        {main}
        {actions}
      </div>
    </section>
  );
}
