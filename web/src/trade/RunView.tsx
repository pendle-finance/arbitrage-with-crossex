import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useBorosAgent, useRebalanceFix } from '../api/queries';
import { HoldToConfirmButton } from '../components/HoldToConfirmButton';
import { useActiveWallet } from '../panels/trackedAddress';
import type { RunLegView, RunOrderView, SliceRunJob } from '../api/types';
import { Chip } from '../components/Chip';
import { ResultBox, type ResultRow } from '../components/ResultBox';
import { RunningIcon } from '../components/Spinner';
import { t } from '../i18n';
import { localizeServerText } from '../i18n/serverMessages';
import { fmtAbout, fmtClock, fmtDateShort, fmtPct, fmtUsd, sigGrouped } from '../lib/fmt';
import { ProgressBar, VerdictAlert } from '../panels/RebalanceBits';
import { spanText } from '../lib/span';
import { useTrackSubmit } from '../lib/track';
import { dealSlippage } from './dealSlippage';
import { FoldRow } from './FoldRow';
import { EstimateRow } from './PairTicketBits';
import { OUTCOME_TONE, outcomeOf, sameQty, twapLegs } from './runOutcome';
import { stoppingTwap } from './twapJob';
import {
  clockSpan,
  feeText,
  OrdersTable,
  padTwo,
  qtyText,
  runShapeOf,
  sideWord,
  SideText,
  SliceGraph,
  SlipLabel,
  SlicePriceBox,
  TwapActs,
  usdText,
} from './RunViewBits';

export interface RunRow {
  label: ReactNode;
  value: ReactNode;
  tone?: 'gain' | 'loss';
}

export interface RunViewProps {
  title: ReactNode;
  chip: ReactNode;
  progress?: { ratio: number; tone: 'running' | 'done' | 'stopped' } | null;
  busy?: boolean;
  firstLine: ReactNode;
  /** A TWAP's slice count: the progress bar shows one segment per slice. */
  slices?: number;
  /** Where the run is in its slices, apart from the trade figures. */
  sliceRows?: RunRow[];
  rows: RunRow[];
  graph: ReactNode | null;
  /** Keep the "Order book" fold on screen while the run can rest a limit
   * order, so the view keeps its shape between slices. */
  bookSlot?: boolean;
  priceBox: ReactNode | null;
  orders: RunOrderView[];
  lines: ReactNode[];
  acts: ReactNode;
  footer: boolean;
  ownAccount?: string;
}

export function useOwnAccountNote(): boolean {
  const agent = useBorosAgent();
  const { viewOnly } = useActiveWallet();
  return viewOnly || agent.data?.configured === false;
}

const TITLE_KEY = {
  pairOpen: 'titlePairOpen',
  pairClose: 'titlePairClose',
  singleOpen: 'titleSingleOpen',
  singleClose: 'titleSingleClose',
} as const;

export const toResultRows = (rows: RunRow[]): ResultRow[] =>
  rows.map((row) => ({ label: row.label, value: row.tone ? <span className={TONE_CLASS[row.tone]}>{row.value}</span> : row.value }));

const TONE_CLASS = { gain: 'text-emerald-400', loss: 'text-rose-400' } as const;

const USDC_VENUES: readonly string[] = ['HYPERLIQUID', 'LIGHTER'];
const marginCoinOf = (leg: RunLegView | undefined): string => (leg && USDC_VENUES.includes(leg.exchange) ? 'USDC' : 'USDT');

const isMac = (): boolean => typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);

export function RunView({ title, chip, progress, busy, firstLine, slices = 1, sliceRows = [], rows, graph, bookSlot = false, priceBox, orders, lines, acts, footer, ownAccount }: RunViewProps) {
  const { t: tr } = useTranslation();
  const showOwnAccount = useOwnAccountNote();
  const [ordersOpen, setOrdersOpen] = useState(false);
  const [bookOpen, setBookOpen] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 text-sm font-semibold text-ink-50">{title}</div>
        {/* The spinner sits on the status it belongs to; beside a two-line
            title it floated wherever the wider line ended. */}
        <div className="flex shrink-0 items-center gap-2">
          {busy && <RunningIcon />}
          {chip}
        </div>
      </div>
      {ownAccount && showOwnAccount && <div className="text-[12px] text-ink-300">{ownAccount}</div>}
      {progress && <ProgressBar ratio={progress.ratio} tone={progress.tone} segments={slices} />}
      {sliceRows.length > 0 && (
        <div className="flex flex-col gap-1">
          {sliceRows.map((row, i) => (
            <EstimateRow key={i} label={i === 0 ? <span className="font-medium text-ink-50">{row.label}</span> : row.label} value={row.value} />
          ))}
        </div>
      )}
      {firstLine}
      {rows.length > 0 && (
        <div className="flex flex-col gap-1.5 rounded border border-ink-700 px-3 py-2.5">
          {rows.map((row, i) => (
            <EstimateRow
              key={i}
              label={row.label}
              value={row.tone ? <span className={TONE_CLASS[row.tone]}>{row.value}</span> : row.value}
            />
          ))}
        </div>
      )}
      {priceBox}
      {(graph || bookSlot) && (
        <FoldRow label={tr('trade.run.book')} summary={graph ? '' : tr('trade.run.bookIdle')} open={bookOpen} onToggle={() => setBookOpen((v) => !v)}>
          {graph ?? <span className="text-[12px] text-ink-400">{tr('trade.run.bookIdle')}</span>}
        </FoldRow>
      )}
      {lines.map((line, i) => (
        <div key={i} className="text-[12px] text-ink-300">
          {line}
        </div>
      ))}
      {orders.length > 0 && (
        <FoldRow
          label={
            <span className="inline-flex items-center gap-1.5">
              {tr('trade.twap.run.orders')}
              <Chip sm className="num">
                {orders.length}
              </Chip>
            </span>
          }
          summary=""
          open={ordersOpen}
          onToggle={() => setOrdersOpen((v) => !v)}
        >
          <OrdersTable orders={orders} />
        </FoldRow>
      )}
      {footer && (
        <div className="text-[11px] text-ink-400">
          {tr(isMac() ? 'trade.twap.footer.awake' : 'trade.twap.run.awakeOther')}
        </div>
      )}
      {acts}
    </div>
  );
}

function BorosGapHold({ jobId, coin, amount }: { jobId: string; coin: string; amount: number }) {
  const fix = useRebalanceFix();
  const track = useTrackSubmit();
  const press = () => {
    track(() => ({ action: 'delever', button: 'job-fix-close-boros', coin, shown: { borosGap: [amount, 'coin'] } }));
    fix.mutate({ id: jobId, action: 'boros-retry' });
  };
  return (
    <div className="flex flex-col gap-2">
      <HoldToConfirmButton tone="cyan" disabled={fix.isPending} onConfirm={press}>
        <span className="num">{t('accounts.deleverTab.holdCloseBoros', { amount: qtyText(amount) })}</span>
      </HoldToConfirmButton>
      {fix.error instanceof Error && <span className="text-[11px] text-rose-400">{localizeServerText(fix.error.message)}</span>}
    </div>
  );
}

const makerLegOf = (job: SliceRunJob): 'A' | 'B' => (job.twap?.makerLeg === 'b' ? 'B' : 'A');

/**
 * Whether slice `i` had filled in full on its maker leg: the most any of its
 * orders there asked (the first, before re-pegs shrank it) all filled. A
 * slice with no orders yet had nothing live either.
 */
export function sliceEndedWhole(orders: readonly RunOrderView[], i: number, leg: 'A' | 'B'): boolean {
  const own = orders.filter((order) => order.slice === i && order.leg === leg);
  if (own.length === 0) return true;
  const asked = Math.max(...own.map((order) => Number(order.qty)));
  const filled = own.reduce((sum, order) => sum + Number(order.filledQty), 0);
  return own.every((order) => order.state === 'CLOSED' || order.state === 'DEAD') && filled >= asked - 1e-9;
}

export function twapRunProps(job: SliceRunJob, now: number): RunViewProps {
  const twap = job.twap ?? null;
  const { legs, makerIdx, maker, hedge, coin, close, shape, side } = runShapeOf(job);
  const pair = hedge !== undefined;
  const child = job.child ?? null;
  const total = Number(legs[0]?.plannedQty ?? 0);
  const filled = legs.map((leg) => Number(leg.filledQty));
  const makerFilled = filled[makerIdx] ?? 0;
  const makerAvg = Number(maker?.avgPrice ?? NaN);
  const usdOf = (qty: number): string => (Number.isFinite(makerAvg) ? usdText(qty * makerAvg) : '');
  const even = pair && sameQty(filled[0] ?? 0, filled[1] ?? 0);
  const gap = pair && !even ? Math.abs((filled[0] ?? 0) - (filled[1] ?? 0)) : 0;
  const endTone = OUTCOME_TONE[outcomeOf(twapLegs(job))];
  const single = twap?.singleClose === true;
  const slice = twap?.slice ?? 0;
  const of = twap?.of ?? 0;
  const running = job.status === 'running';
  const stopping = stoppingTwap(job);
  const halted = job.status === 'halted';
  const pausing = running && job.pauseRequested === true;
  const kind = halted ? (job.haltKind ?? null) : null;
  const redHalt = kind === 'refused' || kind === 'hedge-margin' || kind === 'error';
  const stuck = kind === 'refused' && job.sizeRefusal?.wholeRest === true;
  const never = twap?.takerAfterSec === null;
  const lastSlice = slice >= of;
  const fees = job.fees ?? { readUsd: 0, estUsd: 0, totalUsd: 0, est: false };
  const borosFeeRows = (): RunRow[] =>
    job.kind === 'delever' && (job.borosFeeUsd ?? 0) > 0 ? [{ label: t('trade.twap.run.borosFees'), value: usdText(job.borosFeeUsd ?? 0) }] : [];

  const perpsSet = legs.length > 0 && legs.every((leg) => leg.beforeQty !== undefined && leg.nowQty !== undefined);
  const perpsRows = (): RunRow[] => {
    const value = (leg: RunLegView) => t('trade.twap.run.perpsValue', { before: qtyText(Number(leg.beforeQty)), now: qtyText(Number(leg.nowQty)), coin });
    const same = legs.every((leg) => leg.beforeQty === legs[0]?.beforeQty && leg.nowQty === legs[0]?.nowQty);
    if (same && legs[0]) return [{ label: t('trade.twap.run.perpsEach'), value: value(legs[0]) }];
    return legs.map((leg) => ({ label: t('trade.twap.run.perpsVenue', { venue: leg.name }), value: value(leg) }));
  };
  const filledRows = (): RunRow[] => {
    if (perpsSet) return perpsRows();
    const withUsd = (qty: number) => {
      const usd = usdOf(qty);
      return t(usd ? 'trade.twap.run.filledEachValue' : 'trade.twap.run.filledEachValueNoUsd', { done: qtyText(qty), total: qtyText(total), coin, usd });
    };
    if (even) return [{ label: t(close ? 'trade.twap.run.closedEach' : 'trade.twap.run.filledEach'), value: withUsd(makerFilled) }];
    const venueKey = close ? 'trade.twap.run.closedVenue' : 'trade.twap.run.filledVenue';
    return legs.map((leg, i) => ({ label: t(venueKey, { venue: leg.name }), value: withUsd(filled[i] ?? 0) }));
  };
  const leftRow: RunRow = {
    label: pair ? t('trade.twap.run.leftEach') : t('trade.twap.run.leftVenue', { venue: maker?.name ?? '' }),
    value: t('trade.twap.run.qtyValue', { qty: qtyText(Math.max(0, total - makerFilled)), coin }),
  };
  const avgRows = (): RunRow[] =>
    legs
      .filter((leg) => leg.avgPrice !== null)
      .map((leg) => ({ label: t('trade.twap.run.avgVenue', { venue: leg.name }), value: padTwo(sigGrouped(leg.avgPrice ?? '')) }));
  const slippageRow = (label: string): RunRow[] => {
    if (!pair || !maker || !hedge) return [];
    const long = maker.side === 'LONG' ? maker : hedge;
    const short = maker.side === 'LONG' ? hedge : maker;
    const qty = Math.min(filled[0] ?? 0, filled[1] ?? 0);
    const slip = dealSlippage({ longAvg: Number(long.avgPrice), shortAvg: Number(short.avgPrice), qty, close });
    if (!slip) return [];
    const sign = slip.usd >= 0 ? '+' : '−';
    // Both legs together, in dollars: the price gap times the matched size.
    // Green is in your favor, red against; the colour says it, no word.
    const amount = `${sign}${fmtUsd(Math.abs(slip.usd))}`;
    const pct = `${sign}${fmtPct(Math.abs(slip.pct), 3)}`;
    return [{ label: <SlipLabel label={label} />, value: t('trade.twap.run.slippageValue', { amount, pct }), tone: slip.usd >= 0 ? 'gain' : 'loss' }];
  };
  const costRows = (part: boolean): RunRow[] => {
    if (job.kind !== 'delever' || job.totalCostUsd == null) return [];
    const est = job.estimate?.totalUsd ?? job.costUsd ?? 0;
    const doneShare = total > 0 ? Math.min(1, Math.max(0, makerFilled) / total) : 1;
    const partEst = part && doneShare < 1;
    return [
      {
        label: t('accounts.sliceRun.totalCostLabel'),
        value: t(partEst ? 'accounts.sliceRun.totalCostPart' : 'accounts.sliceRun.totalCost', { real: fmtUsd(job.totalCostUsd), est: fmtUsd(partEst ? est * doneShare : est) }),
      },
    ];
  };
  const notHedgedRow = (): RunRow[] =>
    pair
      ? [{ label: t('trade.twap.run.notHedged'), value: gap > 0 ? `${qtyText(gap)} ${coin}${usdOf(gap) ? ` (${usdOf(gap)})` : ''}` : `0 ${coin}` }]
      : [];
  const press = {
    jobId: job.id,
    kind: job.kind === 'delever' ? 'delever' : 'twap',
    coin,
    shown: { unhedged: [Number(job.follow?.qty ?? gap), 'coin'] as const, ...(job.kind === 'delever' ? { borosGap: [job.borosGapYu, 'coin'] as const } : {}) },
    store: job.kind === 'twap' ? 'twap' : 'rebalance',
  } as const;
  const feeRow: RunRow = {
    label: t('trade.twap.run.feeSoFar'),
    value: feeText(fees),
  };
  const boros = job.boros ?? null;
  const borosRow = (): RunRow[] =>
    boros ? [{ label: t('trade.twap.run.boros'), value: t('trade.twap.run.borosValue', { before: qtyText(boros.beforeYu), now: qtyText(boros.nowYu) }) }] : [];
  const resumeRow: RunRow = {
    label: t('trade.twap.run.onResume'),
    value: single ? t('trade.twap.run.checkAgain') : t('trade.twap.run.onResumeValue', { count: Math.max(0, of - slice), interval: spanText(twap?.intervalSec ?? 0) }),
  };

  const titleKey = TITLE_KEY[shape];
  const venueOn = (side: RunLegView['side']) => legs.find((leg) => leg.side === side)?.name ?? '';
  const titleText =
    job.kind === 'delever'
      ? t('accounts.sliceRun.deleverHeader', { coin, long: venueOn('LONG'), short: venueOn('SHORT') })
      : single ? t('trade.twap.run.onceTitle', { coin })
      : t(`trade.twap.run.${titleKey}`, { coin, side, venue: maker?.name ?? '' });
  const title = (
    <div className="flex flex-col gap-0.5">
      <span>{titleText}</span>
      <span className="num text-[11px] font-normal text-ink-400">
        {pair && maker && hedge && (
          <>
            {legs[0]?.name} <SideText side={legs[0]!.side} /> / {legs[1]?.name} <SideText side={legs[1]!.side} />
            {' · '}
          </>
        )}
        {single ? t('accounts.closePair.twap.spreadSummary', { limit: twap?.maxCloseSpread, coin })
          : t('trade.twap.run.plan', { n: of, duration: spanText(twap?.durationSec ?? 0) })}
      </span>
    </div>
  );

  const spreadWait = running && !pausing ? twap?.spreadWait : undefined;
  const chip = spreadWait ? (
    <Chip tone="amber">{t('trade.twap.run.waitSpread')}</Chip>
  ) : running || stopping ? (
    <Chip tone="info">{t('common.running')}</Chip>
  ) : job.status === 'done' ? null : job.status === 'abandoned' ? (
    <Chip>{t('common.stopped')}</Chip>
  ) : (
    <Chip tone={redHalt ? 'red' : 'amber'}>{t('common.paused')}</Chip>
  );

  const progress =
    total > 0 && job.status !== 'done'
      ? { ratio: makerFilled / total, tone: (job.status === 'abandoned' && !stopping) || redHalt ? 'stopped' : 'running' } as const
      : null;
  const resting = running && !pausing && child !== null && child.mode === 'OPENING';
  const graph = resting && child ? <SliceGraph key={`${child.id}-graph`} childId={child.id} oneLeg={!pair} /> : null;
  const priceBox = resting && child ? <SlicePriceBox key={`${child.id}-price`} child={child} /> : null;
  const lines: ReactNode[] = [];
  const refusedNow = resting && child !== null && child.repegRefused !== null && child.restPrice !== null;
  if (refusedNow) {
    lines.push(
      <span className="num text-amber-300">
        {t('trade.twap.run.repegRefused', { venue: maker?.name ?? '' })}
      </span>,
    );
  }
  if (!pair && (running || halted)) lines.push(t('trade.single.notHedged'));
  // Taker + taker (a taker wait of 0) never rests a limit order: no book fold.
  const canRest = twap?.takerAfterSec !== 0;

  const base = { title, chip, progress, busy: running || stopping, graph, bookSlot: running && canRest, priceBox, orders: job.orders ?? [], lines, footer: running || halted, ownAccount: t(single ? 'trade.twap.closeAccount' : 'trade.twap.ownAccount'), slices: of };
  const sliceLabel = single ? t('trade.twap.run.onceTitle', { coin }) : t('trade.twap.run.slice', { i: slice, n: of });

  if (job.status === 'done') {
    const usd = usdOf(makerFilled);
    const legFill = (leg: RunLegView) => {
      const qty = Number(leg.filledQty);
      return `${t(close ? 'trade.twap.run.closedVenue' : 'trade.twap.run.filledVenue', { venue: leg.name })} ${t(usdOf(qty) ? 'trade.twap.run.openedValue' : 'trade.twap.run.openedValueNoUsd', { qty: qtyText(qty), coin, usd: usdOf(qty) })}`;
    };
    const doneTitle = gap > 0 ? legs.map(legFill).join(' / ') : t(`trade.twap.run.${close ? 'doneClosed' : 'doneOpened'}${pair ? '' : 'One'}${usd ? '' : 'NoUsd'}`, { qty: qtyText(makerFilled), coin, usd });
    const doneRows: RunRow[] = [
      ...avgRows(),
      ...slippageRow(t('trade.deal.slippage')),
      { label: t('trade.twap.run.fees'), value: usdText(fees.readUsd + fees.estUsd) },
      ...borosFeeRows(),
      ...costRows(false),
      ...(gap > 0 ? notHedgedRow() : []),
      { label: t('trade.twap.run.took'), value: clockSpan((job.updatedAt - (twap?.startedAt ?? job.createdAt)) / 1000) },
    ];
    // What the run could not send: a rest under one lot of the market.
    const endNote = job.kind === 'twap' ? (job.endNote ?? null) : null;
    const firstLine = <ResultBox tone={job.kind === 'twap' ? endTone : 'done'} title={doneTitle} rows={toResultRows(doneRows)} lines={endNote ? [localizeServerText(endNote)] : undefined} />;
    return { ...base, firstLine, rows: [], acts: null };
  }

  if (stopping) {
    const firstLine = <div className="text-[12px] text-amber-300">{t('trade.twap.run.stopping', { i: slice })}</div>;
    return { ...base, firstLine, sliceRows: [{ label: sliceLabel, value: '' }], rows: [...filledRows(), ...notHedgedRow()], acts: null };
  }

  if (job.status === 'abandoned') {
    const doneOf = (qty: number, of: number) => t('trade.twap.run.qtyValue', { qty: `${qtyText(qty)} / ${qtyText(of)}`, coin });
    const leftOf = (qty: number, of: number) => t('trade.twap.run.qtyValue', { qty: qtyText(Math.max(0, of - qty)), coin });
    const sizeRows: RunRow[] = even
      ? [
          { label: t(close ? 'trade.twap.run.closedEach' : 'trade.twap.run.openedEach'), value: doneOf(makerFilled, total) },
          { label: t(close ? 'trade.twap.run.notClosedEach' : 'trade.twap.run.notOpenedEach'), value: leftOf(makerFilled, total) },
        ]
      : legs.flatMap((leg, i) => [
          { label: t(close ? 'trade.twap.run.closedVenue' : 'trade.twap.run.openedVenue', { venue: leg.name }), value: doneOf(filled[i] ?? 0, Number(leg.plannedQty)) },
          { label: t(close ? 'trade.twap.run.notClosedVenue' : 'trade.twap.run.notOpenedVenue', { venue: leg.name }), value: leftOf(filled[i] ?? 0, Number(leg.plannedQty)) },
        ]);
    const stopRows: RunRow[] = [
      { label: t('common.stopped'), value: fmtClock(job.updatedAt) },
      ...sizeRows,
      ...avgRows(),
      ...slippageRow(t('trade.deal.slippage')),
      { label: t('trade.twap.run.fees'), value: usdText(fees.readUsd + fees.estUsd) },
      ...borosFeeRows(),
      ...costRows(true),
      ...(gap > 0 ? notHedgedRow() : []),
    ];
    const result = <ResultBox tone={job.kind === 'twap' ? endTone : 'stop'} title={single ? t('common.stopped') : t('trade.twap.run.stopped', { i: slice, n: of })} rows={toResultRows(stopRows)} />;
    const borosGap = job.kind === 'delever' ? (job.borosGapYu ?? 0) : 0;
    if (borosGap <= 0) return { ...base, firstLine: result, rows: [], acts: null };
    const firstLine = (
      <>
        {result}
        <VerdictAlert tone="act" text={<span className="num">{t('accounts.deleverTab.borosNoPerp', { amount: qtyText(borosGap) })}</span>} />
      </>
    );
    return { ...base, firstLine, rows: [], acts: <BorosGapHold jobId={job.id} coin={coin} amount={borosGap} /> };
  }

  if (pausing) {
    const firstLine = (
      <div className="text-[12px] text-amber-300">{single ? t('trade.twap.run.oncePausing') : t('trade.twap.run.pausing', { i: slice })}</div>
    );
    return { ...base, firstLine, sliceRows: [{ label: sliceLabel, value: '' }], rows: [...filledRows(), ...borosRow(), ...notHedgedRow()], acts: <TwapActs {...press} state="pausing" holds={null} borosHold={null} /> };
  }

  if (halted) {
    const venueOf = (leg: RunLegView | undefined) => leg?.name ?? '';
    let firstLine: ReactNode = null;
    let rows: RunRow[] = [...filledRows(), leftRow, ...borosRow(), resumeRow, ...notHedgedRow()];
    let sliceRows: RunRow[] = [];
    if (kind === null) sliceRows = [{ label: single ? t('common.paused') : t('trade.twap.run.paused', { i: slice, n: of }), value: t('trade.twap.run.since', { time: fmtClock(job.updatedAt) }) }];
    // A restart or sleep stops the live slice; between slices nothing was
    // live, and the line must not say a slice stopped.
    const idle = (kind === 'restart' || kind === 'sleep') && child === null && job.orders !== undefined && sliceEndedWhole(job.orders, slice, makerLegOf(job));
    if (single && (kind === 'restart' || kind === 'sleep')) {
      firstLine = <VerdictAlert tone="warn" text={t(`trade.runStrip.${kind}`, { what: titleText })} />;
    } else if (kind === 'restart') {
      firstLine = <VerdictAlert tone="warn" text={idle ? t('trade.twap.run.restartedIdle') : t('trade.twap.run.restarted', { time: fmtClock(job.updatedAt), i: slice })} />;
    } else if (kind === 'sleep') {
      const from = job.sleptFrom ?? job.updatedAt;
      const to = job.sleptTo ?? job.updatedAt;
      const oneDay = new Date(from).toDateString() === new Date(to).toDateString();
      const stamp = (ms: number) => (oneDay ? fmtClock(ms) : `${fmtDateShort(ms / 1000)} ${fmtClock(ms)}`);
      firstLine = <VerdictAlert tone="warn" text={idle ? t('trade.twap.run.sleptIdle') : t('trade.twap.run.slept', { from: stamp(from), to: stamp(to), i: slice })} />;
    }
    if (kind === 'capped-rest') {
      const rest = t(close ? 'trade.twap.run.restNotClosed' : 'trade.twap.run.restNotOpened', { qty: qtyText(Number(twap?.behindQty ?? 0)), coin });
      rows = [...filledRows(), { label: t('trade.twap.run.rest'), value: rest }, ...borosRow(), ...notHedgedRow()];
    }
    if (kind === 'refused') {
      const margin = /refused slice \d+: not enough margin/.test(job.haltReason ?? '');
      const text = (
        <>
          <span className="block">{localizeServerText(job.haltReason ?? '')}</span>
          {!stuck && (
            <span className="block text-ink-300">
              {margin ? t('trade.twap.server.refusedFix', { venue: venueOf(maker), coin: marginCoinOf(maker) }) : t('trade.twap.run.refusedSize')}
            </span>
          )}
        </>
      );
      firstLine = <VerdictAlert tone="act" text={text} />;
      rows = [...filledRows(), ...notHedgedRow()];
    }
    const open = job.notHedgedQty ?? 0;
    // A hedge-margin halt with nothing open and no live slice has nothing to
    // fix: the holds would do nothing, so the view offers Resume instead.
    const hedgeOpen = job.notHedgedQty ?? gap;
    const hedgeFixable = kind === 'hedge-margin' && (hedgeOpen > 0 || (child !== null && child.mode !== 'DONE'));
    if (kind === 'hedge-margin') {
      const text = (
        <>
          <span className="block">{localizeServerText(job.haltReason ?? '')}</span>
          <span className="num block text-ink-300">{t('trade.twap.server.hedgeGap', { qty: qtyText(gap), coin, usd: usdOf(gap) })}</span>
          <span className="block text-ink-300">{t('trade.twap.server.hedgeFix', { venue: venueOf(hedge), coin: marginCoinOf(hedge) })}</span>
        </>
      );
      firstLine = <VerdictAlert tone="act" text={text} />;
      rows = filledRows();
    }
    const borosHold = kind === 'boros' && boros?.refused ? t('accounts.sliceRun.holdRetryBoros', { amount: qtyText(boros.leftYu) }) : null;
    if (borosHold && boros) {
      const text = (
        <>
          <span className="num block">{t('trade.twap.run.borosNotHedged', { amount: qtyText(boros.leftYu) })}</span>
          <span className="block text-ink-300">{t('trade.twap.run.borosRefused', { i: boros.slice })}</span>
        </>
      );
      firstLine = <VerdictAlert tone="warn" text={text} />;
      sliceRows = [{ label: t('trade.twap.run.paused', { i: slice, n: of }), value: '' }];
      rows = [...filledRows(), ...borosRow()];
    } else if (kind !== null && kind !== 'restart' && kind !== 'sleep' && kind !== 'refused' && kind !== 'hedge-margin' && kind !== 'capped-rest') {
      firstLine = <VerdictAlert tone={redHalt ? 'act' : 'warn'} text={localizeServerText(job.haltReason ?? '')} />;
    }
    const followLeg = legs.find((leg) => leg.symbol === job.follow?.symbol) ?? hedge;
    const leadLeg = legs.find((leg) => leg.symbol === job.unwindTarget?.symbol) ?? maker;
    const notHedged = job.kind === 'delever' && open > 0 && kind !== null && kind !== 'hedge-margin' && borosHold === null && followLeg !== undefined && leadLeg !== undefined;
    if (notHedged) {
      const text = (
        <>
          <span className="num block">{t('accounts.sliceRun.notHedged', { qty: qtyText(open), coin })}</span>
          {job.haltReason && <span className="block text-ink-300">{localizeServerText(job.haltReason)}</span>}
        </>
      );
      firstLine = <VerdictAlert tone="act" text={text} />;
    }
    const holdOn = (key: 'holdOpenHedge' | 'holdCloseFilled', leg: RunLegView) =>
      t(`trade.twap.run.${key}`, { venue: leg.name, side: sideWord(leg.side), qty: qtyText(gap), coin });
    const holds =
      hedgeFixable && maker && hedge
        ? close
          ? { open: holdOn('holdCloseFilled', hedge), close: holdOn('holdOpenHedge', maker) }
          : { open: holdOn('holdOpenHedge', hedge), close: holdOn('holdCloseFilled', maker) }
        : notHedged && followLeg && leadLeg
          ? {
              open: t('accounts.sliceRun.holdCloseMarket', { venue: followLeg.name, side: sideWord(followLeg.side), qty: qtyText(job.follow?.qty ?? open), coin }),
              close: t('accounts.sliceRun.holdUndoClose', { venue: leadLeg.name, side: sideWord(leadLeg.side), qty: qtyText(open), coin }),
            }
          : null;
    const acts = <TwapActs {...press} state="halted" holds={holds} borosHold={borosHold} noResume={stuck} />;
    return { ...base, firstLine, sliceRows, rows, acts };
  }

  if (!single && twap?.maxCloseSpread !== undefined) {
    lines.push(t('accounts.closePair.twap.spreadSummary', { limit: twap.maxCloseSpread, coin }));
  }
  if (spreadWait) {
    const sliceRows = [
      { label: single ? t('trade.twap.run.onceSize') : t('trade.twap.run.slice', { i: slice + 1, n: of }), value: spreadWait.qty + ' ' + coin },
      { label: t(single ? 'trade.twap.run.onceSpread' : 'trade.twap.run.currentSpread'), value: spreadWait.spread === null ? t('trade.twap.run.noDepth') : spreadWait.spread + ' USD / ' + coin },
    ];
    return {
      ...base,
      firstLine: <VerdictAlert tone="warn" text={t(single ? 'trade.twap.run.onceWait' : 'trade.twap.run.autoContinue')} />,
      sliceRows,
      rows: [...filledRows(), ...avgRows(), ...notHedgedRow(), feeRow],
      acts: <TwapActs {...press} state="running" holds={null} borosHold={null} />,
    };
  }

  if (single) {
    return {
      ...base, firstLine: null, sliceRows: [],
      rows: [...filledRows(), leftRow, ...avgRows(), ...slippageRow(t('trade.twap.run.slippageSoFar')), ...notHedgedRow(), feeRow],
      acts: <TwapActs {...press} state="running" holds={null} borosHold={null} />,
    };
  }

  const firstRow: RunRow =
    lastSlice && child !== null
      ? { label: sliceLabel, value: refusedNow ? (never ? t('trade.twap.run.noMarketOrder') : '') : t(never ? 'trade.twap.run.noMarket' : 'trade.twap.run.limitResting') }
      : {
          label: sliceLabel,
          value:
            twap?.nextAt != null
              ? t('trade.twap.run.left', { time: fmtAbout(Math.max(60, (twap.nextAt - now) / 1000 + Math.max(0, of - slice - 1) * twap.intervalSec + (twap.takerAfterSec ?? 0))) })
              : '',
        };
  const sliceRows: RunRow[] = [firstRow];
  const rows: RunRow[] = [];
  const waiting = !lastSlice && child !== null && child.mode !== 'DONE' && (twap?.nextAt == null || twap.nextAt <= now);
  if (waiting) sliceRows.push({ label: t('trade.twap.run.nextSliceWait'), value: t('trade.twap.run.afterSliceEnds', { i: slice }) });
  else if (twap?.nextAt != null && !lastSlice) sliceRows.push({ label: t('trade.twap.run.nextSlice'), value: clockSpan((twap.nextAt - now) / 1000) });
  rows.push(...filledRows());
  const behind = Number(twap?.behindQty ?? 0);
  if (never && !lastSlice && behind > 0) sliceRows.push({ label: t('trade.twap.run.behind'), value: t('trade.twap.run.qtyValue', { qty: qtyText(behind), coin }) });
  if (never && lastSlice && child !== null) {
    const restQty = qtyText(Math.max(0, total - makerFilled));
    rows.push({ label: t('trade.twap.run.rest'), value: t(refusedNow ? 'trade.twap.run.qtyValue' : 'trade.twap.run.restResting', { qty: restQty, coin }) });
  }
  rows.push(...avgRows(), ...slippageRow(t('trade.twap.run.slippageSoFar')), ...borosRow(), ...notHedgedRow(), feeRow, ...borosFeeRows());
  return { ...base, firstLine: null, sliceRows, rows, acts: <TwapActs {...press} state="running" holds={null} borosHold={null} /> };
}

