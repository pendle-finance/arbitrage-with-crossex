import { ChevronRight } from 'lucide-react';
import { useState } from 'react';
import type { GoalKind } from '../api/types';
import { t } from '../i18n';
import { fmtAbout, fmtAge, fmtUsd, num } from '../lib/fmt';
import { ProgressBar } from './RebalanceBits';
import { DUST, Facts, receivingHeld, roundCountOf, roundOf, ROUTE_LABEL, SpotLines } from './RebalanceHovers';
import { ResultBox } from '../components/ResultBox';
import { RunningIcon } from '../components/Spinner';
import { abandonNote, Actions, haltLine, StopBox, stopTitle, type JobViewProps } from './RebalanceJobBits';
import { landedOf } from './rebalanceJobSteps';
import { StepsFold, stepsHoverOf } from './RebalancePlanBits';
import { jobRows, jobSeconds, jobSecondsLeft } from './rebalanceStepRows';
import { findPath, NoSpotReadLine } from './TransferBits';

const GOAL_WORD: Record<GoalKind, 'accounts.moveCash.clearDebt' | 'accounts.moveCash.balancePositions' | 'accounts.moveCash.custom'> = {
  repay: 'accounts.moveCash.clearDebt',
  even: 'accounts.moveCash.balancePositions',
  custom: 'accounts.moveCash.custom',
};

export function MoveJobView(props: JobViewProps) {
  const { job, view, now, transfer, onTransfer } = props;
  const [stepsOpen, setStepsOpen] = useState(false);
  const held = receivingHeld(view.buckets, job.steps);
  const rounds = roundCountOf(job);
  const fold = (
    <StepsFold open={stepsOpen} onToggle={() => setStepsOpen(!stepsOpen)} hover={stepsHoverOf(rounds, held)} rows={jobRows(job, now)} />
  );
  const header = (
    <p className="text-sm font-semibold text-ink-100">{t('accounts.sliceRun.moveHeader', { goal: t(GOAL_WORD[job.goal]) })}</p>
  );
  if (job.status === 'done') {
    const took = (job.steps.at(-1)?.doneAt ?? job.updatedAt) - job.createdAt;
    const left = transfer?.spot?.find((spot) => spot.coin === 'USDC' && spot.available >= DUST)?.available ?? null;
    const minIntoVenue = findPath(transfer?.paths ?? [], { from: 'SPOT', to: 'CROSSEX_HYPERLIQUID' })?.min ?? 0;
    return (
      <>
        {header}
        <ResultBox
          tone="done"
          title={t('accounts.sliceRun.movedTitle', { amount: fmtUsd(landedOf(job)) })}
          rows={[
            { label: t('accounts.rebalanceModal.route'), value: ROUTE_LABEL[job.route] },
            { label: t('accounts.rebalanceModal.took'), value: fmtAge(took) },
            ...(job.costUsd === null ? [] : [{ label: t('accounts.moveCash.totalCost'), value: fmtUsd(job.costUsd) }]),
          ]}
        />
        {left !== null && (
          <div className="flex flex-wrap items-center gap-3 rounded border border-dashed border-ink-700 px-3 py-2 text-xs text-ink-300">
            <p className="num">{t('accounts.sliceRun.leftover', { amount: num(left) })}</p>
            <button
              type="button"
              className="btn-link"
              onClick={() => onTransfer?.('USDC', left < minIntoVenue ? 'CROSSEX_GATE' : 'CROSSEX_HYPERLIQUID')}
            >
              {t('accounts.sliceRun.transfer')} <ChevronRight size={12} aria-hidden className="inline" />
            </button>
          </div>
        )}
        {fold}
      </>
    );
  }
  const running = job.status === 'running';
  const round = roundOf(job);
  const total = jobSeconds(job);
  const elapsed = Math.max(0, (running ? now : job.updatedAt) - job.createdAt);
  if (running) {
    const left = jobSecondsLeft(job, now);
    return (
      <>
        <div className="flex items-start gap-2">
          {header}
          <RunningIcon />
        </div>
        <p className="num text-xs text-ink-400">{t('accounts.moveCash.started', { age: fmtAge(elapsed) })}</p>
        <Facts
          items={[
            { key: 'route', label: t('accounts.rebalanceModal.route'), value: ROUTE_LABEL[job.route] },
            ...(round === null
              ? []
              : [{ key: 'round', label: t('accounts.rebalanceModal.round'), value: t('accounts.rebalanceModal.roundOf', { round: num(round, 0), rounds: num(rounds, 0) }) }]),
            {
              key: 'time',
              label: total > 0 ? t('accounts.rebalanceModal.timeLeft') : t('accounts.rebalanceModal.time'),
              value: total <= 0 ? fmtAge(elapsed) : left > 0 ? fmtAbout(left) : t('accounts.rebalanceModal.longerThanUsual'),
              sub: total > 0 ? [t('accounts.rebalanceModal.passed', { age: fmtAge(elapsed) })] : [],
            },
          ]}
        />
        <ProgressBar ratio={total > 0 ? elapsed / 1000 / total : 0} tone="running" />
        <p className="text-xs text-ink-400">{t('accounts.rebalanceModal.waitsLine')}</p>
        {fold}
      </>
    );
  }
  return (
    <>
      {header}
      <StopBox title={stopTitle(job)} lines={haltLine(job.haltReason)} />
      {transfer?.spot === null && <NoSpotReadLine />}
      <SpotLines transfer={transfer} job={job} onTransfer={onTransfer} />
      <Actions {...props} note={abandonNote(job, transfer)} />
    </>
  );
}
