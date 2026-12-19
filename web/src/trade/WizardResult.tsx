import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { Trans, useTranslation } from 'react-i18next';
import { useBorosMargin, usePositions, useSymbolDetail } from '../api/queries';
import type { CrossexPosition, SymbolDetail } from '../api/types';
import { Chip } from '../components/Chip';
import { ResultBox, type ResultRow } from '../components/ResultBox';
import { Spinner } from '../components/Spinner';
import { fmtPct, fmtUsd, padTwo, parseSymbol, prettyVenue, qtyGrouped, sigGrouped } from '../lib/fmt';
import { hedgeSizeOf, sideOf } from '../panels/assets/collateralHedge';
import { useCollateralHedge, type CollateralHedgeView } from '../panels/assets/useCollateralHedge';
import { useTrackedAddress } from '../panels/trackedAddress';
import { HedgeOrder, hedgeResultLine } from './HedgeOrder';
import { NoticeLine } from './PairTicketBits';
import { RunDoneActions, RunDoneHead } from './RunPanel';
import { type FinishedRun, sumOrUnknown } from './runOutcome';
import { toResultRows } from './RunView';
import { qtyText, SlipLabel, usdText } from './RunViewBits';
import type { HedgeResult, HedgeRunApi } from './useHedgeRun';

export type HedgeSkipReason = 'alreadyHedged' | 'belowMin' | 'notOffered';

export type HedgeEnd =
  | { kind: 'none' }
  | { kind: 'reason'; reason: HedgeSkipReason }
  | { kind: 'skipped' }
  | { kind: 'sent'; result: HedgeResult; more?: boolean };

export interface LockedRate {
  apr: number;
  size: number;
  unit: string;
}

export type WizardEndStage = 'loading' | 'ask' | 'card' | 'none';

interface LegTotal {
  symbol: string | null;
  filled: number;
  avgPrice: number | null;
}

function legTotal(finished: FinishedRun, side: 'LONG' | 'SHORT'): LegTotal {
  const legs = finished.legs.filter((leg) => leg.side === side);
  const filled = legs.reduce((sum, leg) => sum + leg.filled, 0);
  const priced = legs.filter((leg) => leg.avgPrice !== null && leg.filled > 0);
  const pricedQty = priced.reduce((sum, leg) => sum + leg.filled, 0);
  const avgPrice = pricedQty > 0 ? priced.reduce((sum, leg) => sum + leg.filled * (leg.avgPrice ?? 0), 0) / pricedQty : null;
  return { symbol: legs[0]?.symbol ?? null, filled, avgPrice };
}

const REASON_KEY: Record<HedgeSkipReason, 'trade.hedge.result.alreadyHedged' | 'trade.hedge.result.belowMin' | 'trade.hedge.result.notOffered'> = {
  alreadyHedged: 'trade.hedge.result.alreadyHedged',
  belowMin: 'trade.hedge.result.belowMin',
  notOffered: 'trade.hedge.result.notOffered',
};

function hedgeRowOf(t: TFunction, hedge: HedgeEnd, coin: string): { row: ResultRow | null; notes: string[] } {
  const label = t('trade.hedge.result.line');
  if (hedge.kind === 'none') return { row: null, notes: [] };
  if (hedge.kind === 'skipped') return { row: { label, value: t('trade.hedge.result.skipped'), valueTone: 'grey' }, notes: [] };
  if (hedge.kind === 'reason') return { row: { label, value: t(REASON_KEY[hedge.reason]), valueTone: 'grey' }, notes: [] };
  const line = hedgeResultLine(t, hedge.result, coin, hedge.more);
  return line ? { row: { label, value: line.value, valueTone: line.valueTone }, notes: line.notes } : { row: null, notes: [] };
}

function headOf(hedge: HedgeEnd): 'done' | 'part' | null {
  if (hedge.kind !== 'sent') return 'done';
  const status = hedge.result.status;
  if (status === 'filled') return 'done';
  return status === 'part' ? 'part' : null;
}

function legRow(t: TFunction, leg: LegTotal, coin: string, key: 'trade.hedge.result.venueLong' | 'trade.hedge.result.venueShort'): ResultRow | null {
  if (!leg.symbol) return null;
  const size = `${qtyGrouped(leg.filled)} ${coin}`;
  return {
    label: t(key, { venue: prettyVenue(parseSymbol(leg.symbol).exchange) }),
    value: leg.avgPrice === null ? size : `${size} ${t('assetCard.excluded.at', { v: padTwo(sigGrouped(leg.avgPrice)) })}`,
  };
}

interface ResultProps {
  coin: string;
  finished: FinishedRun;
  rate: LockedRate | null;
  hedge: HedgeEnd;
  onExit: () => void;
  retry?: ReactNode;
  busy?: boolean;
}

export function WizardResult({ coin, finished, rate, hedge, onExit, retry, busy = false }: ResultProps) {
  const { t } = useTranslation();
  const long = legTotal(finished, 'LONG');
  const short = legTotal(finished, 'SHORT');
  const { row: hedgeRow, notes } = hedgeRowOf(t, hedge, coin);
  const sent = hedge.kind === 'sent' ? hedge.result : null;
  const slippage = sumOrUnknown([finished.slippageUsd, ...(sent && sent.filled > 0 ? [sent.slippageUsd] : [])]);
  const fees = finished.feesUsd + (sent?.feeUsd ?? 0);
  const head = headOf(hedge);

  const qty = long.filled;
  const usd = long.avgPrice === null ? null : qty * long.avgPrice;
  const title =
    usd === null
      ? t('trade.twap.run.doneOpenedNoUsd', { qty: qtyText(qty), coin })
      : t('trade.hedge.result.opened', { qty: qtyText(qty), coin, usd: usdText(usd) });

  const ref = long.avgPrice !== null && short.avgPrice !== null ? (long.avgPrice + short.avgPrice) / 2 : null;
  const slipRow = (() => {
    if (slippage === null) return [{ label: <SlipLabel label={t('trade.hedge.result.slippage')} />, value: '—' }];
    const sign = slippage >= 0 ? '+' : '−';
    const amount = `${sign}${fmtUsd(Math.abs(slippage))}`;
    const value =
      ref !== null && qty > 0
        ? t('trade.twap.run.slippageValue', { amount, pct: `${sign}${fmtPct(Math.abs(slippage) / (ref * qty), 3)}` })
        : amount;
    return toResultRows([{ label: <SlipLabel label={t('trade.hedge.result.slippage')} />, value, tone: slippage >= 0 ? 'gain' : 'loss' }]);
  })();

  const rows: ResultRow[] = [
    ...(rate
      ? [{ label: t('trade.hedge.result.rateLocked'), value: `${fmtPct(rate.apr)}${t('assetCard.bundle.onQty', { qty: `${qtyGrouped(rate.size)} ${rate.unit}` })}` }]
      : []),
    ...[legRow(t, long, coin, 'trade.hedge.result.venueLong'), legRow(t, short, coin, 'trade.hedge.result.venueShort'), hedgeRow].filter(
      (row): row is ResultRow => row !== null,
    ),
    { divider: true },
    ...slipRow,
    { label: t('trade.hedge.result.perpFees'), value: fmtUsd(fees, 2) },
  ];

  return (
    <div className="flex flex-col gap-4">
      {head && <RunDoneHead outcome={head} />}
      <ResultBox tone="done" title={title} rows={rows} />
      {notes.map((note) => (
        <NoticeLine key={note} tone="info">
          {note}
        </NoticeLine>
      ))}
      <RunDoneActions onExit={onExit} quiet={retry !== undefined} disabled={retry !== undefined && busy} beside={retry} />
    </div>
  );
}

export type Offer = { kind: 'loading' } | { kind: 'none'; reason: HedgeSkipReason } | { kind: 'ask'; view: CollateralHedgeView; qty: string };

function useStepThreeOffer(coin: string, shortSymbol: string | null, margin: number | null): Offer {
  const view = useCollateralHedge(coin);
  const { address } = useTrackedAddress();
  const borosMargin = useBorosMargin(address);
  const positions = usePositions();
  const rule = useSymbolDetail(shortSymbol);
  const [read, setRead] = useState<'reading' | 'read' | 'failed'>('reading');
  const refetchMargin = borosMargin.refetch;
  const readMarks = view.readMarks;
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void Promise.all([refetchMargin(), readMarks()])
      .then(([fresh, marks]) => setRead(fresh.isError || !fresh.data || marks === null ? 'failed' : 'read'))
      .catch(() => setRead('failed'));
  }, [refetchMargin, readMarks]);

  const rows = positions.data?.positions ?? null;
  const mark = Number(rows?.find((position) => position.symbol === shortSymbol)?.markPrice);
  const priceUsd = Number.isFinite(mark) && mark > 0 ? mark : view.priceUsd;
  const priceNeeded = priceUsd === null && Number(rule.data?.minNotional) > 0;
  const [reread, setReread] = useState<'no' | 'asked' | number>('no');
  const refetchPositions = positions.refetch;
  useEffect(() => {
    if (read !== 'read' || !priceNeeded || reread !== 'no') return;
    setReread('asked');
    void refetchPositions().then(
      (fresh) => setReread(fresh.isError ? 0 : fresh.dataUpdatedAt),
      () => setReread(0),
    );
  }, [read, priceNeeded, reread, refetchPositions]);
  const priceGone = typeof reread === 'number' && positions.dataUpdatedAt >= reread;

  return useMemo(
    () => stepThreeOfferOf({ margin, shortSymbol, read, view, rows, rule: rule.data ?? null, ruleFailed: rule.isError, priceUsd, priceGone }),
    [margin, shortSymbol, read, view, rows, rule.data, rule.isError, priceUsd, priceGone],
  );
}

export interface OfferInput {
  margin: number | null;
  shortSymbol: string | null;
  read: 'reading' | 'read' | 'failed';
  view: CollateralHedgeView;
  rows: readonly CrossexPosition[] | null;
  rule: SymbolDetail | null;
  ruleFailed: boolean;
  priceUsd: number | null;
  priceGone: boolean;
}

export function stepThreeOfferOf({ margin, shortSymbol, read, view, rows, rule, ruleFailed, priceUsd, priceGone }: OfferInput): Offer {
  if (margin === null || shortSymbol === null) return { kind: 'none', reason: 'notOffered' };
  if (read === 'reading') return { kind: 'loading' };
  const state = view.state;
  if (read === 'failed' || !state || state.left === null || state.collateral === null || !rows) {
    return { kind: 'none', reason: 'notOffered' };
  }
  if (rows.some((position) => position.symbol === shortSymbol && sideOf(position) === 'LONG')) return { kind: 'none', reason: 'notOffered' };
  if (!rule) return ruleFailed ? { kind: 'none', reason: 'notOffered' } : { kind: 'loading' };
  if (priceUsd === null && Number(rule.minNotional) > 0) return priceGone ? { kind: 'none', reason: 'notOffered' } : { kind: 'loading' };
  const rest = hedgeSizeOf(state.left, state.left, rule, priceUsd);
  if (rest.belowMin) return { kind: 'none', reason: state.hedged > 0 && state.level !== 'under' ? 'alreadyHedged' : 'belowMin' };
  const size = hedgeSizeOf(margin, state.left, rule, priceUsd);
  if (size.belowMin) return { kind: 'none', reason: 'belowMin' };
  const code = view.off?.code;
  const off = code === 'watched' || code === 'sending' || code === 'closing' || code === 'run' ? view.off : null;
  return {
    kind: 'ask',
    view: { ...view, venue: { symbol: shortSymbol, exchange: parseSymbol(shortSymbol).exchange.toUpperCase() }, rule, priceUsd, size, off },
    qty: size.text,
  };
}

interface EndProps {
  coin: string;
  shortSymbol: string | null;
  margin: number | null;
  finished: FinishedRun;
  rate: LockedRate | null;
  run: HedgeRunApi;
  onExit: () => void;
  onStage: (stage: WizardEndStage) => void;
}

export function WizardEnd({ coin, shortSymbol, margin, finished, rate, run, onExit, onStage }: EndProps) {
  const { t } = useTranslation();
  const offer = useStepThreeOffer(coin, shortSymbol, margin);
  const [decided, setDecided] = useState<'ask' | HedgeSkipReason | null>(null);
  const [skipped, setSkipped] = useState(false);
  const [onCard, setOnCard] = useState(false);
  const status = run.result.status;
  const landed = status !== 'idle' && status !== 'sending';

  useEffect(() => {
    if (offer.kind === 'loading') return;
    if (decided === null) setDecided(offer.kind === 'ask' ? 'ask' : offer.reason);
    else if (decided === 'ask' && offer.kind === 'none' && !run.busy && status === 'idle' && !skipped) setDecided(offer.reason);
  }, [decided, offer, run.busy, status, skipped]);
  useEffect(() => {
    if (landed || skipped) setOnCard(true);
  }, [landed, skipped]);

  const frozen = useRef<string>('');
  const liveQty = offer.kind === 'ask' ? offer.qty : '';
  // A retry has no size preview. Keep the quantity the trader confirmed.
  if (!run.busy && status === 'idle') frozen.current = liveQty;
  const qty = frozen.current;

  const reason = decided !== null && decided !== 'ask' ? decided : null;
  const card = reason !== null || onCard || landed || skipped;
  const stage: WizardEndStage = reason !== null ? 'none' : card ? 'card' : decided === 'ask' ? 'ask' : 'loading';
  useEffect(() => onStage(stage), [stage, onStage]);

  if (card) {
    const hedge: HedgeEnd =
      reason !== null ? { kind: 'reason', reason } : status !== 'idle' ? { kind: 'sent', result: run.result, more: offer.kind === 'ask' && offer.view.state?.level === 'under' } : { kind: 'skipped' };
    const canRetry = status === 'refused' || status === 'nothing' || (status === 'sending' && onCard);
    const retry =
      canRetry && offer.kind === 'ask' && Number(qty) <= Number(liveQty)
        ? <HedgeOrder coin={coin} view={offer.view} qty={qty} run={run} layout="retry" />
        : undefined;
    return <WizardResult coin={coin} finished={finished} rate={rate} hedge={hedge} onExit={onExit} retry={retry} busy={run.busy} />;
  }

  const skip = (
    <button type="button" className="btn w-full" disabled={run.busy} onClick={() => setSkipped(true)}>
      {t('trade.hedge.step.skipButton')}
    </button>
  );

  if (stage === 'loading' || offer.kind !== 'ask') {
    return (
      <div className="flex flex-col items-center gap-4 py-8">
        <span className="flex items-center gap-2 text-xs text-ink-300">
          <Spinner className="h-4 w-4" />
          {t('common.loading')}
        </span>
        <div className="w-full max-w-sm">{skip}</div>
      </div>
    );
  }

  return (
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <section className="flex flex-col gap-2 rounded-lg border border-ink-700 p-4" aria-label={t('trade.hedge.step.title')}>
        <p className="flex items-center gap-2 text-sm font-semibold text-ink-50">
          {t('trade.hedge.step.title')}
          <Chip sm>{t('trade.hedge.step.chip')}</Chip>
        </p>
        <ul className="flex list-disc flex-col gap-1.5 pl-5 text-xs leading-5 text-ink-200">
          <li>{t('trade.hedge.step.why', { coin })}</li>
          <li>
            <Trans i18nKey="trade.hedge.step.hedge" values={{ coin }} components={{ b: <span className="font-semibold text-ink-50" /> }} />
          </li>
          <li>
            <Trans i18nKey="trade.hedge.step.skip" values={{ coin }} components={{ b: <span className="font-semibold text-ink-50" /> }} />
          </li>
        </ul>
      </section>
      <HedgeOrder coin={coin} view={offer.view} qty={qty} run={run} layout="step">
        {skip}
      </HedgeOrder>
    </div>
  );
}
