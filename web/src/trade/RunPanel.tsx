import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, CircleAlert } from 'lucide-react';
import { useAckAlert, useAlerts, useDealView, useTwap } from '../api/queries';
import type { DealReport } from '../api/types';
import { Modal } from '../components/Modal';
import { Spinner } from '../components/Spinner';
import { localizeServerText } from '../i18n/serverMessages';
import { useNow } from '../lib/useNow';
import { dealRunProps, dealTitle } from './DealModalBits';
import { RunView, twapRunProps } from './RunView';

/**
 * What a sent order became: one or more deals (a split close sends one per
 * leg), or a TWAP job whose slices are deals. Every trading form keeps this
 * after its button and shows the run in its own place.
 */
export type RunRef = { kind: 'deal'; ids: string[] } | { kind: 'twap'; jobId: string };

/** The Positions tab, from anywhere: App listens for this. */
export function openPositionsTab() {
  window.dispatchEvent(new CustomEvent('crossex:open-tab', { detail: 'positions' }));
}

/**
 * The run of a sent order, in place of the form that sent it: live while it
 * works, then a confirmation with "View position" once it ends. `onExit`
 * closes the host (the ticket, the close window); `onEnded` tells the host
 * the run is over, once.
 */
export function RunPanel({ run, onExit, onEnded }: { run: RunRef; onExit: () => void; onEnded?: () => void }) {
  const [ended, setEnded] = useState<ReadonlyMap<string, Outcome>>(new Map());
  const keys = run.kind === 'deal' ? run.ids : [run.jobId];
  const allEnded = keys.every((k) => ended.has(k));
  const markEnded = (key: string, outcome: Outcome) =>
    setEnded((prev) => (prev.get(key) === outcome ? prev : new Map(prev).set(key, outcome)));
  // The head says how it ended, worst first: a stopped run is not "Done".
  const outcome: Outcome = [...ended.values()].reduce<Outcome>((worst, o) => (RANK[o] > RANK[worst] ? o : worst), 'done');
  useEffect(() => {
    if (allEnded) onEnded?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allEnded]);
  return (
    <div className="flex flex-col gap-4">
      {allEnded && <RunDoneHead outcome={outcome} />}
      {run.kind === 'deal' ? (
        run.ids.map((id) => <DealRun key={id} dealId={id} onEnded={(o) => markEnded(id, o)} />)
      ) : (
        <TwapRun jobId={run.jobId} onEnded={(o) => markEnded(run.jobId, o)} />
      )}
      {allEnded && <RunDoneActions onExit={onExit} />}
    </div>
  );
}

/** How a run ended: all of it, part of it, or stopped with nothing done. */
export type Outcome = 'done' | 'part' | 'stopped';

const RANK: Record<Outcome, number> = { done: 0, part: 1, stopped: 2 };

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

/** The confirmation's way out: Done, and View position where a position changed. */
export function RunDoneActions({ onExit, viewPosition = true }: { onExit: () => void; viewPosition?: boolean }) {
  const { t } = useTranslation();
  return (
    <div className={`grid gap-2 ${viewPosition ? 'grid-cols-2' : 'grid-cols-1'}`}>
      <button type="button" className={viewPosition ? 'btn w-full' : 'btn btn-primary w-full'} onClick={onExit}>
        {t('trade.run.done')}
      </button>
      {viewPosition && (
        <button
          type="button"
          className="btn btn-primary w-full"
          onClick={() => {
            onExit();
            openPositionsTab();
          }}
        >
          {t('trade.run.viewPosition')}
        </button>
      )}
    </div>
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
function DealRun({ dealId, onEnded }: { dealId: string; onEnded: (outcome: Outcome) => void }) {
  const { t } = useTranslation();
  const view = useDealView(dealId);
  const alerts = useAlerts();
  const ack = useAckAlert();
  const now = useNow(1_000);
  const done = view.data?.pair.mode === 'DONE';
  // As the result box tones it: nothing filled, short of the target or
  // unhedged, or all of it.
  const filled = Number(view.data?.projection.aFilled ?? 0);
  const outcome: Outcome = !done
    ? 'done'
    : filled <= 0
      ? 'stopped'
      : Number(view.data?.projection.unhedged ?? 0) > 0 || filled < Number(view.data?.pair.targetQty ?? 0)
        ? 'part'
        : 'done';
  useEffect(() => {
    if (done) onEnded(outcome);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [done, outcome]);
  if (!view.data) {
    return view.isError ? (
      <span role="alert" className="py-6 text-center text-xs text-rose-300">
        {t('trade.deal.loadFailed')}
      </span>
    ) : (
      <Sending />
    );
  }
  const report: DealReport | null = view.data.pair.reportJson ? (JSON.parse(view.data.pair.reportJson) as DealReport) : null;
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

/** A TWAP, live from its job. It ends done; stopped part way, it is partly
 * filled if any slice filled, else stopped. */
function TwapRun({ jobId, onEnded }: { jobId: string; onEnded: (outcome: Outcome) => void }) {
  const { t } = useTranslation();
  const view = useTwap(jobId);
  const now = useNow(1_000);
  const job = view.data?.id === jobId ? view.data : null;
  const ended = job !== null && (job.status === 'done' || job.status === 'abandoned');
  const fills = (job?.legs ?? []).map((leg) => Number(leg.filledQty));
  const filledAny = fills.some((qty) => qty > 0);
  // A pair whose legs filled apart left a gap not hedged: a part result even
  // when every slice ran.
  const gapLeft = fills.length === 2 && fills[0] !== fills[1];
  useEffect(() => {
    if (ended) onEnded(job.status === 'done' && !gapLeft ? 'done' : filledAny ? 'part' : 'stopped');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ended]);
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
