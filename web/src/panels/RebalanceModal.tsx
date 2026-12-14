import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { liveTwapsOf, useRebalance, useRebalanceCommand, useTransfer, useTwaps } from '../api/queries';
import type { GateAccount, GoalKind, RebalanceJob, RebalanceView, RouteName, TransferCoin } from '../api/types';
import { Modal } from '../components/Modal';
import { useToast } from '../components/Toast';
import { apiErrorText } from '../lib/apiErrorText';
import { readJson, writeJson } from '../lib/storage';
import { useNow } from '../lib/useNow';
import { useTrackSubmit } from '../lib/track';
import type { ClearDebtStage } from './ClearDebtSteps';
import { DeleverTab } from './DeleverTab';
import { MoveCashTab } from './MoveCashTab';
import { RealizeTab } from './RealizeTab';
import { isTwapRun, JobChip, RebalanceJobView } from './RebalanceJobView';
import { jobAction, profitStopped, showsNext } from './RebalanceSliceJobView';
import { RunDoneActions, RunDoneHead } from '../trade/RunPanel';
import { useRebalanceOpenState, useTransferPick, type RebalanceTab } from './rebalanceOpener';
import { twapHoldsClearDebt } from './rebalanceCopy';

export function initialTab(view: RebalanceView): RebalanceTab {
  return view.fullPlan?.needsRealize ? 'realize' : 'move';
}

const jobTab = (job: RebalanceJob): RebalanceTab => job.kind ?? 'move';

const RESULT_SEEN_KEY = 'crossex.twapResultSeen.v1';

const isLive = (job: RebalanceJob | null): boolean =>
  job?.status === 'running' ||
  job?.status === 'halted' ||
  (job?.status === 'abandoned' && job.kind === 'delever' && (job.borosGapYu ?? 0) > 0);

export function RebalanceModal({
  view,
  onClose,
  holdMs,
  tab: openTab = null,
  pairKey = null,
  onTransfer,
}: {
  view: RebalanceView;
  onClose: () => void;
  holdMs?: number;
  tab?: RebalanceTab | null;
  pairKey?: string | null;
  onTransfer?: (coin: TransferCoin, wallet: GateAccount) => void;
}) {
  const { t } = useTranslation();
  const transfer = useTransfer().data;
  const liveTwaps = liveTwapsOf(useTwaps().data);
  const resume = useRebalanceCommand('resume');
  const abandon = useRebalanceCommand('abandon');
  const toast = useToast();
  const track = useTrackSubmit();
  const now = useNow();
  const job = view.job;
  const live = isLive(job);
  const twapRun = job !== null && isTwapRun(job);
  const ended = job !== null && (job.status === 'done' || (twapRun && job.status === 'abandoned'));
  const [seenResult] = useState(() => readJson<string | null>(RESULT_SEEN_KEY, null, (v) => (typeof v === 'string' ? v : null)));
  const unseenResult = twapRun && ended && seenResult !== job.id;
  const [tab, setTab] = useState<RebalanceTab>(() => (job !== null && (live || unseenResult) ? jobTab(job) : (openTab ?? initialTab(view))));
  // The goal the transfer form is on, for the title.
  const [goal, setGoal] = useState<GoalKind | null>(null);
  const [sawRun, setSawRun] = useState(false);
  // The route picked to follow a realize: kept while a realize run takes the
  // body, so its Next comes back to the same two steps.
  const [realizeRoute, setRealizeRoute] = useState<RouteName | null>(null);
  const [realizeStage, setRealizeStage] = useState<ClearDebtStage>(0);
  const [started, setStarted] = useState(false);
  // A finished run its Next moved on from: the form takes the body again,
  // even on the run's own tab (a Realize's Next opens the realize steps).
  const [leftJob, setLeftJob] = useState<string | null>(null);

  useEffect(() => {
    if (!live || job === null) return;
    setSawRun(true);
    setTab(jobTab(job));
  }, [job?.id, job?.status]);

  const shown = job !== null && (live || (ended && job.id !== leftJob && (sawRun || started || unseenResult)));

  useEffect(() => {
    if (shown && twapRun && ended) writeJson(RESULT_SEEN_KEY, job.id);
  }, [shown, twapRun, ended, job?.id]);
  const lock = isLive(view.job) ? t('accounts.rebalanceTabs.wait') : null;
  // Clear debt (a Move or a Realize) also waits for any live TWAP, even one
  // that starts while this form is open; a Delever only for a TWAP on its pair.
  const clearDebtLock = lock ?? twapHoldsClearDebt(liveTwaps);
  const onStarted = () => setStarted(true);

  const onError = (error: Error) => toast.push('error', apiErrorText(error));

  const jobView = shown ? (
    <RebalanceJobView
      job={job} view={view} now={now} holdMs={holdMs} transfer={transfer} onClose={onClose} onTransfer={onTransfer}
      onTab={(next) => {
        if (ended) setLeftJob(job.id);
        if (next === 'realize') setRealizeStage(1);
        setTab(next);
      }}
      busy={resume.isPending || abandon.isPending}
      resuming={resume.isPending}
      onResume={() => {
        track(() => ({ action: 'resume', button: 'job-resume', shown: { notHedgedQty: [job.notHedgedQty, 'coin'] }, options: { kind: jobAction(job), route: job.route } }));
        resume.mutate(job.id, { onError });
      }}
      onAbandon={() => {
        track(() => ({ action: 'abandon', button: 'job-abandon', shown: { notHedgedQty: [job.notHedgedQty, 'coin'] }, options: { kind: jobAction(job), route: job.route } }));
        abandon.mutate(job.id, { onError });
      }}
    />
  ) : null;
  let body: ReactNode;
  const jobShown = shown && jobTab(job) === tab;
  if (jobShown) {
    // A finished run ends on the same confirmation as an order's.
    body =
      job.status === 'done' ? (
        <>
          {/* A profit stop left part of it undone. */}
          <RunDoneHead outcome={profitStopped(job) ? 'part' : 'done'} />
          {jobView}
          <RunDoneActions onExit={onClose} viewPosition={job.kind === 'realize' || job.kind === 'delever'} quiet={showsNext(job, view)} />
        </>
      ) : (
        jobView
      );
  } else if (tab === 'delever') {
    // Its own two steps: pick the pair and the size, then run it.
    body = <DeleverTab key={pairKey ?? ''} pairKey={pairKey} holdMs={holdMs} lock={lock} onStarted={onStarted} />;
  } else {
    // One form: the goal, then — clearing debt — every way to do it, each
    // saying whether it clears and what it costs; the realize form stands in
    // for the transfer one when realizing first is picked. Delever opens on
    // its own, from the position.
    body = (
      <MoveCashTab
        view={view}
        holdMs={holdMs}
        lock={clearDebtLock}
        onTab={setTab}
        onStarted={onStarted}
        onTransfer={onTransfer}
        onGoal={setGoal}
        realizing={tab === 'realize'}
        realizeBody={() => <RealizeTab view={view} holdMs={holdMs} lock={clearDebtLock} onTab={setTab} onStarted={onStarted} />}
        startRealizeRoute={realizeRoute}
        onRealizeRoute={setRealizeRoute}
        realizeStage={realizeStage}
        onRealizeStage={setRealizeStage}
      />
    );
  }
  // A run on show is titled by what it does: a Realize only ever runs to
  // clear debt, the form's goal is gone once the job is the body.
  const title = jobShown
    ? job.kind === 'delever'
      ? t('accounts.resize.title')
      : job.kind === 'realize' || job.goal === 'repay'
        ? t('accounts.moveCash.clearDebt')
        : t('accounts.rebalanceTabs.move')
    : tab === 'delever'
      ? t('accounts.resize.title')
      : goal === 'repay'
        ? t('accounts.moveCash.clearDebt')
        : t('accounts.rebalanceTabs.move');

  return (
    <Modal
      widthClass="w-[720px] max-w-[calc(100vw-32px)]"
      roomy
      onClose={onClose}
      title={title}
      // The run's state on the title line, where the tab chip used to say it.
      aside={shown ? <JobChip job={job} /> : undefined}
    >
      <div className="flex flex-col gap-4">{body}</div>
    </Modal>
  );
}

function OpenRebalanceModal({ tab, pairKey, holdMs, onClose }: { tab: RebalanceTab | null; pairKey: string | null; holdMs?: number; onClose: () => void }) {
  const view = useRebalance().data;
  const pickTransfer = useTransferPick();
  if (!view) return null;
  return (
    <RebalanceModal
      view={view}
      tab={tab}
      pairKey={pairKey}
      holdMs={holdMs}
      onClose={onClose}
      onTransfer={(coin, wallet) => {
        onClose();
        pickTransfer(coin, wallet);
      }}
    />
  );
}

export function RebalanceModalHost({ holdMs }: { holdMs?: number }) {
  const { open, tab, pairKey, close } = useRebalanceOpenState();
  if (!open) return null;
  return <OpenRebalanceModal key={`${tab ?? ''}:${pairKey ?? ''}`} tab={tab} pairKey={pairKey} holdMs={holdMs} onClose={close} />;
}
