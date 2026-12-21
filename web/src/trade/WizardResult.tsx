import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { Trans, useTranslation } from 'react-i18next';
import { useBorosMargin, usePositions, useSymbolDetail } from '../api/queries';
import type { CrossexPosition, SymbolDetail } from '../api/types';
import { Chip } from '../components/Chip';
import { ResultBox, type ResultRow } from '../components/ResultBox';
import { Spinner } from '../components/Spinner';
import { fmtPct, fmtTokenSize, fmtUsd, padTwo, parseSymbol, prettyVenue, qtyGrouped, sigGrouped } from '../lib/fmt';
import { collateralOf, hedgeSizeOf, sideOf } from '../panels/assets/collateralHedge';
import { useCollateralHedge, type CollateralHedgeView } from '../panels/assets/useCollateralHedge';
import { useTrackedAddress } from '../panels/trackedAddress';
import { HedgeOrder, hedgeOffText, hedgeResultLine } from './HedgeOrder';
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

export type WizardEndStage = 'choice' | 'ask' | 'card';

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
  /** Shown under the result, above the buttons. */
  extra?: ReactNode;
  /** A next step beside View position; `actionLeads` makes it the primary one. */
  action?: ReactNode;
  actionLeads?: boolean;
}

export function WizardResult({ coin, finished, rate, hedge, onExit, retry, busy = false, extra, action, actionLeads = false }: ResultProps) {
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
      {extra}
      <RunDoneActions onExit={onExit} quiet={retry !== undefined || actionLeads} disabled={retry !== undefined && busy} beside={retry ?? action} />
    </div>
  );
}

/** The coin's Boros balance as Boros reads it. `left` is what is not
 * hedged, a balance under one lot included: the panel and the reason Hedge is
 * off both read it, so they cannot disagree. */
export interface BorosBalance {
  onBoros: number;
  hedged: number;
  left: number;
}

/** What step 3 can hedge: the coin's whole unhedged Boros balance. Every kind
 * carries the balance once it is read, so the end screen shows it beside the
 * reason the hedge is off. `why` names a `notOffered` the trader can act on. */
export type Offer =
  | { kind: 'loading'; balance: BorosBalance | null; priceUsd: number | null }
  | {
      kind: 'none';
      reason: HedgeSkipReason;
      why: 'unread' | 'heldLong' | null;
      balance: BorosBalance | null;
      priceUsd: number | null;
      min: HedgeMin | null;
    }
  | { kind: 'ask'; view: CollateralHedgeView; qty: string; balance: BorosBalance };

/** The smallest hedge the short's exchange takes, for "too small to hedge". */
export interface HedgeMin {
  size: number;
  exchange: string;
}

function useStepThreeOffer(coin: string, shortSymbol: string | null): Offer {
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

  const onBoros = collateralOf(coin, borosMargin.data?.borosMargin ?? null);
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
    () => stepThreeOfferOf({ shortSymbol, read, view, onBoros, rows, rule: rule.data ?? null, ruleFailed: rule.isError, priceUsd, priceGone }),
    [shortSymbol, read, view, onBoros, rows, rule.data, rule.isError, priceUsd, priceGone],
  );
}

export interface OfferInput {
  shortSymbol: string | null;
  read: 'reading' | 'read' | 'failed';
  view: CollateralHedgeView;
  /** The coin's balance on Boros, unrounded: the hedge state counts one under
   * a lot as nothing. */
  onBoros: number | null;
  rows: readonly CrossexPosition[] | null;
  rule: SymbolDetail | null;
  ruleFailed: boolean;
  priceUsd: number | null;
  priceGone: boolean;
}

export function stepThreeOfferOf({ shortSymbol, read, view, onBoros, rows, rule, ruleFailed, priceUsd, priceGone }: OfferInput): Offer {
  const state = read === 'read' ? (view.state ?? null) : null;
  const balance: BorosBalance | null =
    state === null || state.collateral === null || state.left === null
      ? null
      : {
          onBoros: onBoros ?? state.collateral,
          hedged: state.hedged,
          left: state.collateral > 0 || onBoros === null ? state.left : Math.max(0, onBoros - state.hedged),
        };
  const none = (reason: HedgeSkipReason, why: 'unread' | 'heldLong' | null = null, min: HedgeMin | null = null): Offer => ({
    kind: 'none',
    reason,
    why,
    balance,
    priceUsd,
    min,
  });
  const loading: Offer = { kind: 'loading', balance, priceUsd };
  if (read === 'reading') return loading;
  if (read === 'failed' || balance === null || !rows) return none('notOffered', 'unread');
  if (shortSymbol === null) return none('notOffered');
  if (rows.some((position) => position.symbol === shortSymbol && sideOf(position) === 'LONG')) return none('notOffered', 'heldLong');
  if (!rule) return ruleFailed ? none('notOffered') : loading;
  if (priceUsd === null && Number(rule.minNotional) > 0) return priceGone ? none('notOffered') : loading;
  // The whole unhedged balance, not only this open's margin: one step leaves
  // the coin's Boros balance hedged.
  const size = hedgeSizeOf(balance.left, balance.left, rule, priceUsd);
  if (size.belowMin) {
    if (!(balance.left > 0)) return none('alreadyHedged');
    return none('belowMin', null, { size: size.minSize, exchange: parseSymbol(shortSymbol).exchange.toUpperCase() });
  }
  const code = view.off?.code;
  const off = code === 'watched' || code === 'sending' || code === 'closing' || code === 'run' ? view.off : null;
  return {
    kind: 'ask',
    view: { ...view, venue: { symbol: shortSymbol, exchange: parseSymbol(shortSymbol).exchange.toUpperCase() }, rule, priceUsd, size, off },
    qty: size.text,
    balance,
  };
}

/** Why Hedge is off on the end screen, said the way the trader can act on
 * it; undefined when it can be pressed. */
function offOf(t: TFunction, offer: Offer, coin: string, shortSymbol: string | null): string | undefined {
  if (offer.kind === 'loading') return t('trade.hedge.choice.checking');
  if (offer.kind === 'ask') return offer.view.off ? hedgeOffText(t, offer.view.off) : undefined;
  if (offer.reason === 'alreadyHedged') return t('trade.hedge.choice.nothingLeft', { coin });
  if (offer.reason === 'belowMin' && offer.min) {
    return t('trade.hedge.choice.tooSmall', { venue: prettyVenue(offer.min.exchange), min: fmtTokenSize(offer.min.size), coin });
  }
  if (offer.reason === 'belowMin') return t('trade.hedge.choice.tooSmallPlain');
  if (offer.why === 'unread') return t('trade.hedge.choice.notRead', { coin });
  if (offer.why === 'heldLong' && shortSymbol) {
    return t('trade.hedge.choice.heldLong', { venue: prettyVenue(parseSymbol(shortSymbol).exchange), coin });
  }
  return t('trade.hedge.choice.notHere', { coin });
}

/** The coin's Boros balance after the open: how much of it is hedged, and
 * either when to hedge it or the one line that says why Hedge is off
 * (`offId` ties that line to the button). */
function BalancePanel({
  coin,
  balance,
  qty,
  priceUsd,
  off,
  offId,
  checking,
}: {
  coin: string;
  balance: BorosBalance | null;
  /** The size the Hedge order sends, or null when there is none to send. */
  qty: string | null;
  priceUsd: number | null;
  off: string | undefined;
  offId: string;
  checking: boolean;
}) {
  const { t } = useTranslation();
  const bold = { b: <span className="font-semibold text-ink-50" /> };
  return (
    <section className="flex flex-col gap-2 rounded-lg border border-ink-700 p-4" aria-label={t('trade.hedge.choice.title', { coin })}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <p className="text-sm font-semibold text-ink-50">{t('trade.hedge.choice.title', { coin })}</p>
        {balance && (
          <p className="num text-xs text-ink-400">
            {t('trade.hedge.choice.hedged')}{' '}
            <span className="text-ink-100">
              {t('trade.hedge.choice.ofTotal', { hedged: fmtTokenSize(balance.hedged), total: fmtTokenSize(balance.onBoros), coin })}
            </span>
          </p>
        )}
      </div>
      {off === undefined && qty !== null ? (
        <ul className="flex list-disc flex-col gap-1.5 pl-5 text-xs leading-5 text-ink-200">
          <li>{t('trade.hedge.choice.why', { coin })}</li>
          <li>
            {priceUsd === null ? (
              <Trans i18nKey="trade.hedge.choice.hedgeLineNoUsd" values={{ coin, qty: qtyGrouped(qty) }} components={bold} />
            ) : (
              <Trans
                i18nKey="trade.hedge.choice.hedgeLine"
                values={{ coin, qty: qtyGrouped(qty), usd: fmtUsd(Number(qty) * priceUsd, 0) }}
                components={bold}
              />
            )}
          </li>
          <li>
            <Trans i18nKey="trade.hedge.choice.skipLine" values={{ coin }} components={bold} />
          </li>
        </ul>
      ) : (
        <p id={offId} className="flex items-center gap-2 text-xs text-ink-400">
          {checking && <Spinner className="h-3 w-3" />}
          {off}
        </p>
      )}
    </section>
  );
}

interface EndProps {
  coin: string;
  shortSymbol: string | null;
  finished: FinishedRun;
  rate: LockedRate | null;
  run: HedgeRunApi;
  onExit: () => void;
  onStage: (stage: WizardEndStage) => void;
}

export function WizardEnd({ coin, shortSymbol, finished, rate, run, onExit, onStage }: EndProps) {
  const { t } = useTranslation();
  const offer = useStepThreeOffer(coin, shortSymbol);
  const offId = useId();
  // Step 3 is the trader's choice, made on the end screen; the offer only
  // decides whether Hedge can be pressed.
  const [chose, setChose] = useState(false);
  const [skipped, setSkipped] = useState(false);
  const [onCard, setOnCard] = useState(false);
  const status = run.result.status;
  const landed = status !== 'idle' && status !== 'sending';

  // The offer ended while step 3 was open (another tab hedged, Boros read an
  // older balance): back to the choice, which now says why.
  useEffect(() => {
    if (chose && offer.kind !== 'ask' && !run.busy && status === 'idle' && !skipped) setChose(false);
  }, [chose, offer, run.busy, status, skipped]);
  useEffect(() => {
    if (landed || skipped) setOnCard(true);
  }, [landed, skipped]);

  const frozen = useRef<string>('');
  const liveQty = offer.kind === 'ask' ? offer.qty : '';
  // A retry has no size preview. Keep the quantity the trader confirmed.
  if (!run.busy && status === 'idle') frozen.current = liveQty;
  const qty = frozen.current;

  // A send in flight keeps its form, even if the offer ends under it.
  const lastAsk = useRef<Extract<Offer, { kind: 'ask' }> | null>(null);
  if (offer.kind === 'ask') lastAsk.current = offer;
  const ask = offer.kind === 'ask' ? offer : run.busy ? lastAsk.current : null;

  const card = onCard || landed || skipped;
  const stage: WizardEndStage = card ? 'card' : chose && ask ? 'ask' : 'choice';
  useEffect(() => onStage(stage), [stage, onStage]);

  if (card) {
    const hedge: HedgeEnd =
      status !== 'idle' ? { kind: 'sent', result: run.result, more: offer.kind === 'ask' && offer.view.state?.level === 'under' } : { kind: 'skipped' };
    const canRetry = status === 'refused' || status === 'nothing' || (status === 'sending' && onCard);
    const retry =
      canRetry && offer.kind === 'ask' && Number(qty) <= Number(liveQty)
        ? <HedgeOrder coin={coin} view={offer.view} qty={qty} run={run} layout="retry" />
        : undefined;
    return <WizardResult coin={coin} finished={finished} rate={rate} hedge={hedge} onExit={onExit} retry={retry} busy={run.busy} />;
  }

  if (stage === 'choice' || !ask) {
    const off = offOf(t, offer, coin, shortSymbol);
    return (
      <WizardResult
        coin={coin}
        finished={finished}
        rate={rate}
        hedge={{ kind: 'none' }}
        onExit={onExit}
        extra={
          <BalancePanel coin={coin} balance={offer.balance} qty={offer.kind === 'ask' ? offer.qty : null} priceUsd={offer.kind === 'ask' ? offer.view.priceUsd : offer.priceUsd} off={off} offId={offId} checking={offer.kind === 'loading'} />
        }
        actionLeads={off === undefined}
        action={
          <button
            type="button"
            className={`btn w-full ${off === undefined ? 'btn-primary' : ''}`}
            disabled={off !== undefined}
            aria-describedby={off === undefined ? undefined : offId}
            onClick={() => setChose(true)}
          >
            {t('trade.hedge.choice.hedge')}
          </button>
        }
      />
    );
  }

  return (
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <section className="flex flex-col gap-2 rounded-lg border border-ink-700 p-4" aria-label={t('trade.hedge.step.title')}>
        <p className="flex items-center gap-2 text-sm font-semibold text-ink-50">
          {t('trade.hedge.step.title')}
          <Chip sm>{t('trade.hedge.step.chip')}</Chip>
        </p>
        <p className="text-xs leading-5 text-ink-200">{t('trade.hedge.step.line', { coin })}</p>
      </section>
      <HedgeOrder coin={coin} view={ask.view} qty={qty} run={run} layout="step">
        <button type="button" className="btn w-full" disabled={run.busy} onClick={() => setSkipped(true)}>
          {t('trade.hedge.step.skipButton')}
        </button>
      </HedgeOrder>
    </div>
  );
}
