/** Deal recovery banner. Two cases:
 *  - a deal STILL WORKING after a tab reload — the modal was lost with the page
 *    and the user needs a way back into the live view (shown first: real orders
 *    are moving server-side).
 *  - standing engine ALERTS (hedge walls, quarantined orders, halted deals) —
 *    rendered until acked; the engine keeps retrying underneath. */
import { useEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Pause, TriangleAlert } from 'lucide-react';
import { useAckAlert, useActiveDeals, useAlerts, useRebalance } from '../api/queries';
import type { RebalanceJob } from '../api/types';
import { Spinner } from '../components/Spinner';
import { useToast } from '../components/Toast';
import { useRebalanceOpener } from '../panels/rebalanceOpener';
import { profitStopped, realizeStepText } from '../panels/RebalanceSliceJobView';
import { roundCountOf, roundOf, ROUTE_LABEL } from '../panels/RebalanceHovers';
import { GOAL_LABEL } from '../panels/rebalanceCopy';
import { useTradeFlow } from './TradeFlow';
import { useOwnAccountNote } from './RunView';
import { runShapeOf, sideWord } from './RunViewBits';
import { isTwapChildId, liveRunJob, liveTwapJob } from './twapJob';
import { localizeServerText } from '../i18n/serverMessages';
import { num, prettyVenue } from '../lib/fmt';

type StripKey = 'running' | 'pausing' | 'paused' | 'restart' | 'sleep' | 'refused' | 'hedge' | 'error' | 'capped' | 'boros' | 'notHedged' | 'margin';
type StripTone = 'cyan' | 'amber' | 'rose';

const STRIP_TONES: Record<StripTone, { box: string; text: string; button: string }> = {
  cyan: { box: 'border-cyan-500/30 bg-cyan-500/10', text: 'text-cyan-200', button: 'border-cyan-500/50 text-cyan-300' },
  amber: { box: 'border-amber-500/30 bg-amber-500/10', text: 'text-amber-200', button: 'border-amber-500/50 text-amber-300' },
  rose: { box: 'border-rose-500/40 bg-rose-500/10', text: 'text-rose-200', button: 'border-rose-500/50 text-rose-300' },
};

function stripKeyOf(job: RebalanceJob): StripKey {
  if (job.status === 'running') return job.pauseRequested ? 'pausing' : job.paused ? 'paused' : 'running';
  switch (job.haltKind) {
    case 'restart':
      return 'restart';
    case 'sleep':
      return 'sleep';
    case 'refused':
      return 'refused';
    case 'hedge-margin':
      return 'hedge';
    case 'capped-rest':
      return 'capped';
    case 'boros':
      return 'boros';
    case 'not-hedged':
      return 'notHedged';
    case 'margin':
      return 'margin';
    case null:
    case undefined:
      return 'paused';
    default:
      return (job.notHedgedQty ?? 0) > 0 ? 'notHedged' : 'error';
  }
}

function stripToneOf(key: StripKey): StripTone {
  if (key === 'running') return 'cyan';
  if (key === 'pausing' || key === 'paused' || key === 'restart' || key === 'sleep') return 'amber';
  return 'rose';
}

function runLabelOf(job: RebalanceJob, t: TFunction) {
  if (job.kind === 'realize') {
    const legs = job.realize?.legs ?? [];
    const step = job.steps.find((s) => s.name === 'Slices' && s.status !== 'done') ?? job.steps.filter((s) => s.name === 'Slices').at(-1);
    const leg = legs.find((l) => l.symbol === step?.perp?.symbol) ?? legs[0];
    const venue = prettyVenue(leg?.exchange ?? '');
    return { what: t('accounts.realizeTab.stripWhat', { coin: leg?.base ?? '' }), makerVenue: venue, hedgeVenue: venue };
  }
  const { maker, hedge, coin, shape, side } = runShapeOf(job);
  const what = t(`trade.twap.strip.what.${shape}`, { coin, side, venue: maker?.name ?? '' });
  return { what, makerVenue: maker?.name ?? '', hedgeVenue: (hedge ?? maker)?.name ?? '' };
}

function deleverWhatOf(job: RebalanceJob, t: TFunction): string {
  const legs = job.delever?.legs ?? [];
  const perp = (job.steps.find((s) => s.name === 'Slices' && s.status !== 'done') ?? job.steps.filter((s) => s.name === 'Slices').at(-1))?.perp;
  const leg = legs.find((l) => l.symbol === perp?.symbol && l.exchange === perp?.exchange) ?? legs[0];
  if (!leg) return runLabelOf(job, t).what;
  return legs.some((l) => l !== leg && l.base === leg.base)
    ? t('trade.twap.strip.what.pairClose', { coin: leg.base })
    : t('trade.twap.strip.what.singleClose', { coin: leg.base, side: sideWord(leg.side).toLowerCase(), venue: prettyVenue(leg.exchange) });
}

function stepWhatOf(job: RebalanceJob, t: TFunction): string {
  if ((job.kind ?? 'move') === 'move') {
    const head = t('accounts.sliceRun.moveHeader', { goal: GOAL_LABEL[job.goal] });
    const route = ROUTE_LABEL[job.route];
    const round = roundOf(job);
    return round === null ? t('trade.runStrip.move', { head, route }) : t('trade.runStrip.moveRound', { head, route, round: num(round, 0), rounds: num(roundCountOf(job), 0) });
  }
  if (job.kind === 'realize') return t('trade.runStrip.realize', { step: realizeStepText(job) ?? runLabelOf(job, t).what });
  const what = deleverWhatOf(job, t);
  const n = Math.max(1, job.slice?.count ?? 1);
  return n > 1 ? t('trade.runStrip.delever', { what, i: num(job.slice?.index ?? 1, 0), n: num(n, 0) }) : t('trade.runStrip.deleverOne', { what });
}

function stripTextOf(job: RebalanceJob, key: StripKey, t: TFunction): string {
  const { what, makerVenue, hedgeVenue } = runLabelOf(job, t);
  const venue = key === 'hedge' ? hedgeVenue : makerVenue;
  const twap = job.twap;
  if (!twap) return t(`trade.runStrip.${key}`, { what: stepWhatOf(job, t), venue });
  const size = key === 'refused' ? (job.sizeRefusal ?? null) : null;
  return size
    ? t(`trade.twap.strip.${size.bound === 'min' ? 'underMin' : 'overMax'}`, { what, i: size.slice, venue: size.venue, limit: size.limit })
    : t(`trade.twap.strip.${key === 'capped' && !runShapeOf(job).close ? 'cappedOpen' : key}`, { what, i: twap.slice, n: twap.of, venue });
}

function RunStrip({ job }: { job: RebalanceJob }) {
  const { t } = useTranslation();
  const open = useRebalanceOpener();
  const key = stripKeyOf(job);
  const tone = STRIP_TONES[stripToneOf(key)];
  const ownAccount = useOwnAccountNote();
  const text = stripTextOf(job, key, t);
  const icon =
    key === 'running' || key === 'pausing' ? (
      <Spinner className="h-3 w-3" />
    ) : stripToneOf(key) === 'rose' ? (
      <TriangleAlert size={12} aria-hidden />
    ) : (
      <Pause size={12} aria-hidden />
    );
  return (
    <div role="alert" className={`border-b ${tone.box}`}>
      <div className={`mx-auto flex max-w-[1500px] flex-wrap items-center gap-3 px-5 py-2 text-xs ${tone.text}`}>
        <span className="inline-flex items-center gap-2">
          {icon}
          <span className="num">{text}</span>
        </span>
        {ownAccount && job.twap && <span>{t('trade.twap.ownAccount')}</span>}
        <button type="button" className={`btn-ghost-xs ${tone.button}`} onClick={() => open()}>
          {t('trade.recovery.view')}
        </button>
      </div>
    </div>
  );
}

function useTwapEndNote(job: RebalanceJob | null | undefined) {
  const { t } = useTranslation();
  const { push } = useToast();
  const seenLive = useRef(new Set<string>());
  useEffect(() => {
    if (!job?.twap) return;
    const { id } = job;
    if (liveTwapJob(job)) {
      seenLive.current.add(id);
      return;
    }
    if ((job.status !== 'done' && job.status !== 'abandoned') || !seenLive.current.has(id)) return;
    const { what } = runLabelOf(job, t);
    const done = job.status === 'done' && !profitStopped(job);
    const text = done ? t('trade.twap.strip.done', { what }) : t('trade.twap.strip.stopped', { what, i: job.twap.slice, n: job.twap.of });
    const fire = () => {
      if (document.visibilityState !== 'visible' || !seenLive.current.delete(id)) return;
      push(done ? 'success' : 'info', text);
    };
    fire();
    document.addEventListener('visibilitychange', fire);
    return () => document.removeEventListener('visibilitychange', fire);
  }, [job, push, t]);
}

export function RecoveryBanner({ onOpenTab }: { onOpenTab?: (tab: 'balances') => void }) {
  const { t } = useTranslation();
  const flow = useTradeFlow();
  const active = useActiveDeals();
  const alerts = useAlerts();
  const ack = useAckAlert();
  const rebalanceJob = useRebalance().data?.job;
  const runJob = liveRunJob(rebalanceJob);
  useTwapEndNote(rebalanceJob);

  // A single resting limit order (no hedge leg, no deadline) is a plain order,
  // not a deal in flight — it lives in Open Orders and needs no supervision.
  // Nagging about it here is what made placing one feel like starting a process.
  // Anything that has actually gone wrong still surfaces through `standing`.
  const deals = (active.data ?? []).filter(
    (d) =>
      !(d.pair.b === null && d.pair.limitPrice !== null && d.pair.mode === 'OPENING') &&
      !(runJob && isTwapChildId(d.pair.id, runJob.id)),
  );
  const standing = (alerts.data ?? []).filter((alert) => !(runJob && alert.pairId && isTwapChildId(alert.pairId, runJob.id)));

  let dealBand: ReactNode = null;
  if (!flow.modalOpen && deals.length > 0) {
    const newest = [...deals].sort((a, b) => b.pair.createdAt - a.pair.createdAt)[0];
    const halted = deals.filter((d) => d.pair.mode === 'HALTED').length;
    dealBand = (
      <div
        role="alert"
        className={`border-b ${halted ? 'border-rose-500/40 bg-rose-500/10' : 'border-cyan-500/30 bg-cyan-500/10'}`}
      >
        <div
          className={`mx-auto flex max-w-[1500px] flex-wrap items-center gap-3 px-5 py-2 text-xs ${halted ? 'text-rose-200' : 'text-cyan-200'}`}
        >
          <span className="inline-flex items-center gap-2">
            <Spinner className="h-3 w-3" />
            {halted
              ? t('trade.recovery.halted', { count: halted })
              : deals.length > 1
                ? t('trade.recovery.workingMore', { count: deals.length - 1 })
                : t('trade.recovery.working')}
          </span>
          <button
            type="button"
            className={`btn-ghost-xs ${halted ? 'border-rose-500/50 text-rose-300' : 'border-cyan-500/50 text-cyan-300'}`}
            onClick={() => flow.openDeal((deals.find((d) => d.pair.mode === 'HALTED') ?? newest).pair.id)}
          >
            {t('trade.recovery.view')}
          </button>
        </div>
      </div>
    );
  } else if (active.isError && !active.data) {
    dealBand = (
      <div role="alert" className="border-b border-amber-500/30 bg-amber-500/10">
        <div className="mx-auto flex max-w-[1500px] flex-wrap items-center gap-3 px-5 py-2 text-xs text-amber-200">
          <span>{t('trade.recovery.dealsFailed')}</span>
          <button type="button" className="btn-ghost-xs border-amber-500/50 text-amber-300" onClick={() => void active.refetch()}>
            {t('common.retry')}
          </button>
        </div>
      </div>
    );
  }

  const alert = standing.at(0);
  const isRebalance = alert?.pairId?.startsWith('rebalance:') ?? false;
  const alertBand = alert ? (
    <div role="alert" className="border-b border-amber-500/30 bg-amber-500/10">
      <div className="mx-auto flex max-w-[1500px] flex-wrap items-center gap-3 px-5 py-2 text-xs text-amber-200">
        <span>
          {localizeServerText(alert.message)}
          {standing.length > 1 ? t('trade.recovery.more', { count: standing.length - 1 }) : ''}
        </span>
        {isRebalance
          ? onOpenTab && (
              <button
                type="button"
                className="btn-ghost-xs border-amber-500/50 text-amber-300"
                onClick={() => onOpenTab('balances')}
              >
                {t('trade.recovery.view')}
              </button>
            )
          : alert.pairId && (
              <button
                type="button"
                className="btn-ghost-xs border-amber-500/50 text-amber-300"
                onClick={() => flow.openDeal(alert.pairId!)}
              >
                {t('trade.recovery.view')}
              </button>
            )}
        <button type="button" className="btn-ghost-xs" onClick={() => ack.mutate(alert.id)}>
          {t('common.dismiss')}
        </button>
      </div>
    </div>
  ) : null;
  const band = dealBand ?? alertBand;
  if (runJob)
    return (
      <>
        <RunStrip job={runJob} />
        {band}
      </>
    );
  return band;
}
