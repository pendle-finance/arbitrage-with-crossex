import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, CircleAlert } from 'lucide-react';
import { useAckAlert, useAlerts, useDealView, useTwap } from '../api/queries';
import { Modal } from '../components/Modal';
import { Spinner } from '../components/Spinner';
import { localizeServerText } from '../i18n/serverMessages';
import { useNow } from '../lib/useNow';
import { dealRunProps, dealTitle } from './DealModalBits';
import { dealLegs, finishedDeal, finishedTwap, type FinishedRun, joinFinished, type Outcome, outcomeOf, reportOf, type RunLeg, twapLegs } from './runOutcome';
import { RunView, twapRunProps } from './RunView';
import { stoppingTwap } from './twapJob';

/**
 * What a sent order became: one or more deals (a split close sends one per
 * leg), or a TWAP job whose slices are deals. Every trading form keeps this
 * after its button and shows the run in its own place.
 */
export type RunRef = { kind: 'deal'; ids: string[] } | { kind: 'twap'; jobId: string };

interface EndedRun {
  legs: RunLeg[];
  finished: FinishedRun;
}

type OnRunEnded = (legs: RunLeg[], finished: FinishedRun) => void;

/** The Positions tab, from anywhere: App listens for this. */
export function openPositionsTab() {
  window.dispatchEvent(new CustomEvent('crossex:open-tab', { detail: 'positions' }));
}

/**
 * The run of a sent order, in place of the form that sent it: live while it
 * works, then a confirmation with "View position" (or `next`) once it ends. `onExit`
 * closes the host (the ticket, the close window); `onEnded` tells the host
 * the run is over, and again each time its figures change after that.
 */
export function RunPanel({
  run,
  onExit,
  onEnded,
  next,
}: {
  run: RunRef;
  onExit: () => void;
  onEnded?: (legs: RunLeg[], finished: FinishedRun) => void;
  next?: ReactNode;
}) {
  const [ended, setEnded] = useState<ReadonlyMap<string, EndedRun>>(new Map());
  const keys = run.kind === 'deal' ? run.ids : [run.jobId];
  const allEnded = keys.every((k) => ended.has(k));
  const markEnded = (key: string, legs: RunLeg[], finished: FinishedRun) => setEnded((prev) => new Map(prev).set(key, { legs, finished }));
  const legs = [...ended.values()].flatMap((end) => end.legs);
  const finished = joinFinished([...ended.values()].map((end) => end.finished));
  const endKey = allEnded ? JSON.stringify([legs, finished]) : '';
  useLayoutEffect(() => {
    if (allEnded) onEnded?.(legs, finished);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endKey]);
  return (
    <div className="flex flex-col gap-4">
      {allEnded && <RunDoneHead outcome={outcomeOf(legs)} />}
      {run.kind === 'deal' ? (
        run.ids.map((id) => <DealRun key={id} dealId={id} onEnded={(l, f) => markEnded(id, l, f)} />)
      ) : (
        <TwapRun jobId={run.jobId} onEnded={(l, f) => markEnded(run.jobId, l, f)} />
      )}
      {allEnded && (next ?? <RunDoneActions onExit={onExit} />)}
    </div>
  );
}

const HEAD: Record<Outcome, { key: 'trade.run.doneHead' | 'trade.run.partHead' | 'trade.run.stoppedHead'; tone: string }> = {
  done: { key: 'trade.run.doneHead', tone: 'bg-grass/15 text-grass' },
  part: { key: 'trade.run.partHead', tone: 'bg-amber-500/15 text-amber-300' },
  stopped: { key: 'trade.run.stoppedHead', tone: 'bg-amber-500/15 text-amber-300' },
};

/** The confirmation's head, over the run's result. */
export function RunDoneHead({ outcome = 'done' }: { outcome?: Outcome }) {
  const { t } = useTranslation();
  const head = HEAD[outcome];
  return (
    <div className="flex items-center gap-2.5">
      <span className={`flex size-7 shrink-0 items-center justify-center rounded-full ${head.tone}`}>
        {outcome === 'done' ? <Check size={16} aria-hidden /> : <CircleAlert size={16} aria-hidden />}
      </span>
      <span className="text-[14px] font-semibold text-ink-50">{t(head.key)}</span>
    </div>
  );
}

/** The confirmation's one way out: View position where a position changed
 * (it also closes the window), else Done. */
export function RunDoneActions({
  onExit,
  viewPosition = true,
  quiet = false,
  disabled = false,
  beside,
}: {
  onExit: () => void;
  viewPosition?: boolean;
  quiet?: boolean;
  disabled?: boolean;
  beside?: ReactNode;
}) {
  const { t } = useTranslation();
  const button = (
    <button
      type="button"
      className={`btn w-full ${quiet ? '' : 'btn-primary'}`}
      disabled={disabled}
      onClick={() => {
        onExit();
        if (viewPosition) openPositionsTab();
      }}
    >
      {t(viewPosition ? 'trade.run.viewPosition' : 'trade.run.done')}
    </button>
  );
  return beside ? (
    <div className="grid grid-cols-2 gap-3">
      {button}
      {beside}
    </div>
  ) : (
    button
  );
}

function Sending() {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-center gap-2 py-8 text-[12px] text-ink-300">
      <Spinner className="h-4 w-4" />
      {t('trade.run.sending')}
    </div>
  );
}

/** One deal, live from the engine: the same view the deal window had. */
function DealRun({ dealId, onEnded }: { dealId: string; onEnded: OnRunEnded }) {
  const { t } = useTranslation();
  const view = useDealView(dealId);
  const alerts = useAlerts();
  const ack = useAckAlert();
  const now = useNow(1_000);
  const done = view.data?.pair.mode === 'DONE';
  const legs = view.data ? dealLegs(view.data) : [];
  const finished = view.data ? finishedDeal(view.data, reportOf(view.data.pair.reportJson)) : null;
  useEffect(() => {
    if (done && finished) onEnded(legs, finished);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done, JSON.stringify(legs), JSON.stringify(finished)]);
  if (!view.data) {
    return view.isError ? (
      <span role="alert" className="py-6 text-center text-xs text-rose-300">
        {t('trade.deal.loadFailed')}
      </span>
    ) : (
      <Sending />
    );
  }
  const report = reportOf(view.data.pair.reportJson);
  const alertLines: ReactNode[] = (alerts.data ?? [])
    .filter((a) => a.pairId === dealId)
    .map((a) => (
      <span key={a.id} role="alert" className="flex items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-rose-300">
        <span>{localizeServerText(a.message)}</span>
        <button type="button" className="btn-ghost-xs shrink-0" onClick={() => ack.mutate(a.id)}>
          {t('common.dismiss')}
        </button>
      </span>
    ));
  return (
    <div className="flex flex-col gap-3">
      {/* What is running, as the deal window titled it. The confirmation's
          own head says Done instead. */}
      {!done && <span className="text-[14px] font-semibold text-ink-50">{dealTitle(view.data.pair)}</span>}
      {view.isError && (
        <span role="alert" className="text-[12px] text-rose-300">
          {t('trade.deal.refreshFailed')}
        </span>
      )}
      <RunView {...dealRunProps(view.data, report, now, alertLines)} />
    </div>
  );
}

/** A TWAP, live from its job. A stopped one ends once its last slice has
 * hedged what filled. */
function TwapRun({ jobId, onEnded }: { jobId: string; onEnded: OnRunEnded }) {
  const { t } = useTranslation();
  const view = useTwap(jobId);
  const now = useNow(1_000);
  const job = view.data?.id === jobId ? view.data : null;
  const ended = job !== null && (job.status === 'done' || (job.status === 'abandoned' && !stoppingTwap(job)));
  const legs = job ? twapLegs(job) : [];
  const finished = job ? finishedTwap(job) : null;
  useEffect(() => {
    if (ended && finished) onEnded(legs, finished);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ended, JSON.stringify(legs), JSON.stringify(finished)]);
  if (!job) {
    return view.isError ? (
      <span role="alert" className="py-6 text-center text-xs text-rose-300">
        {t('trade.deal.loadFailed')}
      </span>
    ) : (
      <Sending />
    );
  }
  return <RunView {...twapRunProps(job, now)} />;
}

/**
 * A run on its own, for reopening one whose form is gone: from the header's
 * running-job strip, a "View" link under a locked button, or a deal link.
 */
export function RunModal({ run, onClose }: { run: RunRef; onClose: () => void }) {
  return (
    <Modal onClose={onClose} widthClass="w-[560px]" title={null}>
      <RunPanel run={run} onExit={onClose} />
    </Modal>
  );
}
