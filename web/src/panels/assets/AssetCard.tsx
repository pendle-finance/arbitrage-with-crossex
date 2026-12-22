/**
 * One asset's card: hedge status ("what's missing for a perfect hedge"),
 * lifetime PnL / capital / approximate APR, the live legs with per-leg
 * exclusion controls, and a breakdown of where the PnL came from.
 *
 * All numbers arrive derived (assetModel.ts) — this file only renders.
 */
import { cloneElement, createContext, Fragment, type ReactNode, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { t } from '../../i18n';
import { Modal } from '../../components/Modal';
import type {
  ActionInput,
  CrossexPosition,
  AssetBorosHistory,
  AssetBorosMargin,
  AssetBorosOpen,
  AssetGroup,
  AssetPerpClosedRow,
  AssetPerpOpen,
  BorosLegFill,
  BorosPairBlocker,
  BorosPairContext,
  BorosPairExecuteResponse,
  BorosPairLegBody,
  BorosPairMarketRow,
  BorosPairRequest,
  BorosPairSimulation,
  BorosRollBlocker,
  BorosRollExecuteResponse,
  BorosRollLegKey,
  BorosRollRequest,
  BorosSimulatedLeg,
  StrategyLeg,
} from '../../api/types';
import { SpreadIcon, TokenIcon, VenueIcon } from '../../components/AssetIcon';
import { spreadName, venueLegsOf } from '../../lib/spread';
import { borosSimLegs, borosSimShown, fundingShown, useTrackSubmit } from '../../lib/track';
import { SpreadName } from '../../components/SpreadName';
import { Caret } from '../../components/Caret';
import { Chip } from '../../components/Chip';
import { HoverCard } from '../../components/HoverCard';
import { Spinner } from '../../components/Spinner';
import { Skeleton } from '../../components/Skeleton';
import { microLabelClass } from '../../components/Th';
import { SharePositionModal } from '../SharePositionModal';
import { ClosePairModal, ClosePerpOnlyModal, RollPairModal } from './ClosePairModal';
import { BorosLogInButton } from '../../trade/BorosAgentSetup';
import { CloseBorosForm, seedBorosSlipPct } from '../../trade/CloseBorosForm';
import { pickOpenMarkets } from '../../trade/BorosPairTicket';
import { RunDoneActions, RunDoneHead } from '../../trade/RunPanel';
import { ClosePopover } from '../../trade/ClosePopover';
import { useTradeFlowOptional } from '../../trade/TradeFlow';
import type { BorosOverlap } from '../../trade/borosOverlap';
import { useActiveWallet, useTrackedAddressOptional } from '../trackedAddress';
import {
  useBorosAgent,
  useBorosPairContext,
  useBorosPairSimulation,
  useBorosRollSimulation,
  useExecuteBorosPair,
  useExecuteBorosRoll,
  usePositions,
  useRebate,
} from '../../api/queries';
import { loadControls } from '../OpportunitiesPanel';
import { closeCosts } from '../ClosePairParts';
import { legNotional } from '../../trade/previewBits';
import { usePreviewDebounced } from '../../trade/usePreview';
import { ApiError } from '../../api/client';
import { HoldToConfirmButton } from '../../components/HoldToConfirmButton';
import { StepStrip } from '../../components/StepStrip';
import { AvailableMarginLines, BlockerList, borosFundShort, LegFillLine, legLetter, LiquidationLines, liqWarnOf, marketName, OpposingAcknowledgement, PairCosts, SpreadReadout, SuggestedTopUpLines } from '../../trade/BorosPairBits';
import { pairFundVerdict } from '../../trade/pairFund';
import { BeforeAfter, BeforeConfirm, EstimateCard, EstimateRow, fundAmountText, type FundShort, NoticeLine, SlippageLine, StepBadge } from '../../trade/PairTicketBits';
import { StopBox } from '../RebalanceJobBits';
import { ResultBox } from '../../components/ResultBox';
import { FoldRow } from '../../trade/FoldRow';
import { AmountPresets } from '../../components/AmountPresets';
import { SegmentedToggle } from '../../components/SegmentedToggle';
import { QueryError } from '../../components/QueryError';
import { uuid } from '../../lib/uuid';
import { useNow } from '../../lib/useNow';
import { pairSharePayload } from '../sharePayload';
import type { SharePayloadV1 } from '../../lib/shareCodec';
import { FixedRate, fixedRateText } from '../../components/FixedRate';
import { SignedNumber } from '../../components/SignedNumber';
import {
  fmtDateLocal,
  fmtDateShort,
  fmtPct,
  fmtTokenQty,
  fmtUsd,
  fmtUsdCompact,
  sig,
  sigGrouped,
  parseDateLocal,
  prettyVenue,
  fmtTokenSize,
  fieldValue,
} from '../../lib/fmt';
import { lineDetail, lineLabel, unknownLabel, type LiquidationLine } from '../../lib/liquidation';
import {
  closedRowSeveralCloses,
  type AssetDerived,
  type ExclusionEntry,
  type Exclusions,
  type HedgeGapRow,
  type PairEstimate,
  type PairLegDetail,
  type PendingLeg,
  type PerpOnlyPair,
  type UnlockedEstimate,
  type ExcludedNet,
  type UnpairedPerp,
  type VenueHedge,
  EXPIRY_WARN_DAYS,
  SECONDS_IN_YEAR,
  borosKey,
  defaultChargePerpFees,
  borosHistoryKeep,
  excludedFraction,
  excludedNetsOf,
  exclusionAt,
  exclusionQty,
  keptSlice,
  perpKey,
  pairCanRoll,
  pairRollDue,
  pairTimelineAxis,
  timelineBar,
  type TimelineAxis,
  pairLockedSpread,
  pairPerpCloseLegs,
  type BorosOnlyPair,
  sizeIn,
  unhedgedPartOf,
  hedgeSliceOf,
} from './assetModel';
import { DUST_USD, sameSize } from './grouping';
import { daysLeftText, openPairKey, pairKey } from './pairs';
import { openSpreadsOf, sizeUpOf, type SizeUpChoice } from './sizeUp';
import { useRebalanceOpener } from '../rebalanceOpener';
import { PairTitle } from '../../components/PairTitle';
import { DropdownMenu } from '../../components/DropdownMenu';
import { exclusionAfter, legVenueName } from './excludeLeg';
import { daysToMaturity, knownRate } from '../../lib/boros';
import { rebatedSettleApr } from '../../lib/rebate';
import { useDebounced } from '../../lib/useDebounced';
import { AssetBars, pnlParts } from './AssetBars';
import { PnlBreakdown } from '../../components/PnlBreakdown';
import { CountBadge } from '../../components/CountBadge';
import { SinceChip } from './SinceChip';
import { CollateralBox, UseAsHedgeMenu } from './CollateralBox';
import { collateralOf, type HedgeMark } from './collateralHedge';
import {
  ROLL_OPPORTUNITY_SHARE,
  exitLegBodies,
  fitAtBand,
  fitLegsAtBand,
  inRollUnits,
  maxRollSize,
  pairRollGeometry,
  planBatch,
  rollFigures,
  exitPnlOf,
  rollOpportunities,
  rollPart,
  rollRebateApr,
  suggestedRollSize,
  type BatchLimit,
  type RollOpportunity,
  type RollProbeResult,
  type RollRateInputs,
} from './rollSizing';
import { useRollPublisher, useRollSignalsOptional } from '../rollSignal';
import { localizeServerText } from '../../i18n/serverMessages';
import { ArrowDown, ArrowLeft, ArrowRight, ChartColumnDecreasing, Check, ChevronDown, MoreHorizontal, RotateCw, Share, X } from 'lucide-react';

interface Props {
  group: AssetGroup;
  derived: AssetDerived;
  /** THIS asset's window start (0 = all time) — per asset, not app-wide. */
  sinceSec: number;
  /** True while a newly-chosen window's fetch is still in flight (the
   * all-time numbers stand in meanwhile). */
  windowPending: boolean;
  storedSinceSec: number | undefined;
  defaultSinceSec: number | null;
  onChangeSince: (sec: number | undefined) => void;
  backfilling: boolean;
  supportedCoins: string[];
  onWindow?: (open: boolean) => void;
  exclusions: Exclusions;
  /** value: the excluded slice ({qty, at?} in the leg's unit), 'all', or
   * undefined to include the whole leg again. */
  onExclude: (key: string, value: ExclusionEntry | undefined) => void;
  /** Per-Boros-leg "counted from" (borosKey → unix sec) — history before it
   * is an earlier use of the market, not this farm's. */
  legSince?: Record<string, number>;
  onLegSince?: (key: string, sec: number | undefined) => void;
  /** Where the ACCOUNT liquidates if only this coin moves. 'far' = no price
   * liquidates it, 'unknown' = Gate sent no margin figures, null = not loaded
   * or this coin has no priced leg in the connected account. */
  liquidation?: LiquidationLine | StaleLeg | 'far' | 'unknown' | null;
  borosMargin?: readonly AssetBorosMargin[] | null;
}

type StaleLeg = { base: string; venue: string; sinceMs: number };

/** Where this coin's move liquidates the account. Red inside 15%, amber
 * inside 30%: a hedged asset is delta-neutral but not margin-neutral — the
 * losing Hyperliquid leg drives its USDC wallet into a borrow, and Gate
 * charges maintenance margin on that. */
/** Header chips share the price's 12px, so the row reads as two sizes: the coin, then everything else. */
const HEAD_CHIP = '!px-1.5 !py-[3px] !text-[12px] !font-medium';

function LiquidationChip({ line, base }: { line: LiquidationLine | StaleLeg | 'far' | 'unknown'; base: string }) {
  const now = useNow(60_000);
  if (typeof line !== 'string' && 'sinceMs' in line) {
    return (
      <HoverCard underline={false} icon={false} widthPx={320} label={<Chip className={HEAD_CHIP}>{t('assetCard.liq.noEstimate')}</Chip>}>
        {unknownLabel(line, now)}
      </HoverCard>
    );
  }
  if (line === 'unknown') {
    return (
      <HoverCard underline={false} icon={false} widthPx={320} label={<Chip className={HEAD_CHIP}>{t('assetCard.liq.noEstimate')}</Chip>}>
        {t('assetCard.liq.noMarginData')}
      </HoverCard>
    );
  }
  if (line === 'far') {
    return (
      <HoverCard
        underline={false}
        icon={false}
        widthPx={320}
        label={<Chip className={HEAD_CHIP}>{t('assetCard.liq.noPrice')}</Chip>}
      >
        {t('assetCard.liq.farDetail', { base })}
      </HoverCard>
    );
  }
  const near = Math.abs(line.move);
  return (
    <HoverCard
      underline={false}
      icon={false}
      widthPx={320}
      label={
        <Chip tone={near < 0.15 ? 'red' : near < 0.3 ? 'amber' : 'neutral'} className={`num ${HEAD_CHIP}`}>
          {lineLabel(line)}
        </Chip>
      }
    >
      {lineDetail(line)}
    </HoverCard>
  );
}

const listCoins = (coins: string[]): string =>
  coins.length > 1 ? t('assetCard.listLast', { head: coins.slice(0, -1).join(t('assetCard.listSep')), last: coins[coins.length - 1] }) : (coins[0] ?? '');

const compactSize = (size: number, unit: 'base' | 'usd', base: string): string =>
  unit === 'base' ? fmtTokenQty(size, base) : fmtUsdCompact(size);

/** "0.2 / 0.296 ETH": what a leg holds against what this card needs of it
 * (his call 2026-10-16: a missing leg shows its true size, not the gap only). */
const heldOfTarget = (held: number, target: number, unit: 'base' | 'usd', base: string): string =>
  unit === 'base' ? `${sigGrouped(held)} / ${exactSize(target, unit, base)}` : `${exactSize(held, unit, base)} / ${exactSize(target, unit, base)}`;

/** A missing leg's badge names the gap, so the trader does not work it out
 * from held / needed (mozzarella 2026-10-17). */
const MissingChip = ({ held, target, unit, base }: { held: number; target: number; unit: 'base' | 'usd'; base: string }) => (
  <Chip sm tone="amber">
    {t('assetCard.missingSize', { size: exactSize(Math.max(0, target - held), unit, base) })}
  </Chip>
);

/** The amber head chip names what is missing. "Hedge" alone read as the perps
 * on the open flow and as Boros here (Kevin's review, #13). Only a side with
 * no leg at all is "missing": an undersized or wrong-way leg is still on the
 * card, so a deficit falls back to "Not fully hedged". */
function missingChipText(gaps: HedgeGapRow[]): string {
  const venuesOf = (leg: 'perp' | 'boros') => new Set(gaps.filter((g) => g.leg === leg).map((g) => g.venue)).size;
  const perps = venuesOf('perp');
  const boros = venuesOf('boros');
  if (gaps.some((g) => g.kind !== 'missing') || (perps > 0 && boros > 0)) return t('assetCard.head.missingHedge');
  if (boros > 0) return t(boros > 1 ? 'assetCard.perpOnly.legsMissing' : 'assetCard.perpOnly.legMissing');
  return t(perps > 1 ? 'assetCard.borosOnly.perpsMissing' : 'assetCard.borosOnly.perpMissing');
}

const AmberTag = ({ tag, children }: { tag: string; children: string }) => (
  <HoverCard underline={false} icon={false} widthPx={280} label={<Chip sm tone="amber">{tag}</Chip>}>
    {children}
  </HoverCard>
);
export function BlockedOpen({ reason, children }: { reason?: string; children: React.ReactElement<{ 'aria-describedby'?: string }> }) {
  const id = useId();
  if (!reason) return children;
  return (
    <HoverCard id={id} wrapsControl underline={false} icon={false} widthPx={280} label={cloneElement(children, { 'aria-describedby': id })}>
      {reason}
    </HoverCard>
  );
}
const WRONG_SIDE_TINT = 'bg-guava/[0.04]';
const blockingWrongSide = (legs: PendingLeg[], venue: string, side: 'LONG' | 'SHORT') =>
  legs.find((w) => w.wrongSide?.blocks && venueLegsOf(w, 1).some((l) => l.venue.toLowerCase() === venue.toLowerCase() && l.side !== side));
const borosLegLabel = (l: AssetBorosOpen): string =>
  `${legVenueName(l)} ${sideWord(l.side)}${l.spreadVenues ? '' : ' YU'} · ${fmtDateLocal(l.maturity)}`;
const sideUpper = (side: string): string => t(side === 'LONG' ? 'common.longUpper' : 'common.shortUpper');
const sideWord = (side: string): string => t(side === 'LONG' ? 'common.long' : 'common.short');
const closeWrongSideText = (y: PendingLeg) =>
  t('assetCard.wrongSide.closeToOpen', { venue: legVenueName(y), side: sideWord(y.side), date: fmtDateShort(y.maturity) });
const BLOCKED_OPEN = 'cursor-not-allowed !border-ink-700/60 !bg-transparent !text-ink-500';
type SizeUpAction = { reason: string } | { open: () => void };
const SIZE_UP_OFF_KEYS = {
  'two-on-one-side': 'assetCard.sizeUp.twoOnOneSide',
  isolated: 'assetCard.sizeUp.isolated',
  'markets-loading': 'assetCard.sizeUp.marketsLoading',
  'markets-failed': 'assetCard.sizeUp.marketsFailed',
} as const;
function sizeUpOffText(off: Extract<SizeUpChoice, { kind: 'off' }>): string {
  if (off.reason === 'coin') return t('assetCard.sizeUp.coin', { coin: off.coin });
  if (off.reason === 'opposite' || off.reason === 'no-orders') {
    const date = fmtDateShort(off.maturity, { year: 'numeric', timeZone: 'UTC' });
    return t(off.reason === 'opposite' ? 'assetCard.sizeUp.opposite' : 'assetCard.sizeUp.noOrders', { date });
  }
  return t(SIZE_UP_OFF_KEYS[off.reason]);
}
const isSizeUpGroup = (pair: PairEstimate): boolean => {
  const has = (kind: 'perp' | 'yu', side: 'LONG' | 'SHORT') => pair.legs.some((l) => l.kind === kind && l.side === side);
  const boros = pair.kind === 'spread' ? pair.legs.some((l) => l.kind === 'yu' && l.spreadVenues) : has('yu', 'LONG') && has('yu', 'SHORT');
  return boros && has('perp', 'LONG') && has('perp', 'SHORT');
};

const LegKind = ({ boros, dim, className = '', perp = t('common.perp') }: { boros: boolean; dim?: boolean; className?: string; perp?: string }) => (
  <span
    className={`inline-flex shrink-0 justify-center rounded-full px-2 py-[3px] text-[10px] font-semibold tracking-[0.06em] ${className} ${
      dim
        ? 'border border-dashed border-ink-300/50 bg-transparent text-ink-400'
        : boros
          ? 'bg-info/[0.16] text-pastel-blue'
          : 'bg-wash/[0.10] text-ink-300'
    }`}
  >
    {boros ? 'Boros' : perp}
  </span>
);

export function LegName({ venue, kind, side, base, spreadVenues }: { venue: string; kind: 'perp' | 'yu'; side: 'LONG' | 'SHORT'; base: string; spreadVenues?: [string, string] | null }) {
  return (
    <span className="inline-flex items-center gap-[7px]">
      {spreadVenues ? (
        <>
          <SpreadIcon venues={spreadVenues} />
          <SpreadName base={base} venues={spreadVenues} />
        </>
      ) : (
        <>
          <VenueIcon venue={venue} size={16} />
          <span className="font-medium text-ink-50">{prettyVenue(venue)}</span>
        </>
      )}
      <LegKind boros={kind === 'yu'} perp="CrossEx" />
      <Chip
        sm
        tone={side === 'LONG' ? 'green' : 'red'}
        // A Boros side is a rate side; the hover says what it pays.
        title={kind === 'yu' ? t(side === 'LONG' ? 'pairTicket.borosBits.longRateHint' : 'pairTicket.borosBits.shortRateHint') : undefined}
      >
        {sideUpper(side)}
      </Chip>
    </span>
  );
}

const WrongSideTag = ({ leg }: { leg: PendingLeg }) => (
  <AmberTag tag={t('assetCard.wrongSide.tag')}>
    {t(leg.wrongSide?.blocks ? 'assetCard.wrongSide.addsBlocks' : 'assetCard.wrongSide.adds', { venue: prettyVenue(leg.wrongSide?.againstVenue ?? leg.venue) })}
  </AmberTag>
);

/** A size in a unit, as dollars across both of the unit's legs. */
const gapUsd = (pair: { size: number; notionalUsd: number }, size: number): number =>
  pair.size > 0 ? (Math.abs(size) / pair.size) * pair.notionalUsd : 0;
/** Two gaps that differ by under the dust line open as one, at the smaller. */
const gapsEven = (pair: { size: number; notionalUsd: number; missingLong: number; missingShort: number }): boolean =>
  Math.abs(pair.missingLong - pair.missingShort) <= Math.max(1e-9, pair.size * 1e-6) ||
  gapUsd(pair, pair.missingLong - pair.missingShort) < DUST_USD;

/** The hover on "(52.00%)" after a leg size: the card holds only part of the
 * position, so it lists the whole, this card's part, and the rest. */
const shareTitle = (slice: number, share: number, unit: 'base' | 'usd', base: string, unpaired = false): string => {
  const whole = share > 0 ? slice / share : slice;
  return [
    t(unpaired ? 'assetCard.share.unpairedPct' : 'assetCard.share.pairUses', { pct: fmtPct(share) }),
    `${t('assetCard.share.whole')}\t${exactSize(whole, unit, base)}`,
    `${t(unpaired ? 'assetCard.share.unpaired' : 'assetCard.share.thisPair')}\t${exactSize(slice, unit, base)}`,
    `${t(unpaired ? 'assetCard.share.inPairs' : 'assetCard.share.otherCards')}\t${exactSize(Math.max(0, whole - slice), unit, base)}`,
  ].join('\n');
};

/**
 * The unrounded figure behind an abbreviated one ("1.6k ETH" → "1,539.103
 * ETH"), for a `title`. Sizes here are abbreviated to keep the columns
 * narrow, but a trader sizing a close needs the real number — and reading
 * it should not require opening another view.
 */
const exactQty = (size: number, base: string): string => `${sigGrouped(size)} ${base}`;
const exactUsd = (usd: number): string => fmtUsd(usd);
/** The exact figure in whichever unit the size is in — a USD-unit asset's
 * sizes are dollars, and printing them with the coin ticker would read
 * "20k SOL" for a $20k position. */
const exactSize = (size: number, unit: 'base' | 'usd', base: string): string =>
  unit === 'base' ? exactQty(size, base) : exactUsd(size);

/** The pair's term as one bar on the asset's shared time axis: it starts when
 * the pair was hedged and ends at maturity, the filled part is the time that
 * has passed, and the white tick is today, at the same point on every card.
 * Proportions are true time, so a pair that matures sooner is a shorter bar
 * ending nearer the tick, whatever day it was opened. */
function PairTimeline({ pair, nowSec, axis }: { pair: PairEstimate; nowSec: number; axis: TimelineAxis }) {
  const maturitySec = pair.soonestMaturitySec;
  if (maturitySec <= 0) return null;
  const bar = timelineBar(pair, nowSec, axis);
  return (
    <div className="mb-4 flex flex-col gap-1.5">
      <div className="relative h-1.5 rounded-full bg-ink-800/60">
        <div className="absolute inset-y-0 rounded-full bg-info/20" style={{ left: `${bar.leftPct}%`, width: `${bar.widthPct}%` }} />
        <div className="absolute inset-y-0 rounded-full bg-info/60" style={{ left: `${bar.leftPct}%`, width: `${bar.elapsedPct}%` }} />
        <div className="absolute -top-1 h-3.5 w-0.5 -translate-x-1/2 rounded bg-ink-50" style={{ left: `${bar.todayPct}%` }} title={t('assetCard.timeline.today')} />
      </div>
      <div className="flex items-baseline justify-between gap-3 text-[11px] text-ink-400">
        <span className="num">
          {pair.hedgedSinceSec !== null ? fmtDateLocal(pair.hedgedSinceSec) : t('assetCard.timeline.startUnknown')}
        </span>
        <span className="num">
          {t('assetCard.timeline.maturesLeft', { date: fmtDateLocal(maturitySec), days: daysToMaturity(maturitySec, nowSec) })}
        </span>
      </div>
    </div>
  );
}

/** The three lines of a summary-row stat cell — the bundle row's, and the
 * pair and ungrouped rows' too, so the two tabs read as one design. */
const statLabel = 'text-[10.5px] leading-none text-ink-500';
const statValue = 'num mt-1.5 text-[13px] leading-none';
const statSub = 'num mt-1.5 text-[10.5px] leading-none text-ink-500';

/** The columns of the pairs list — identity, maturity, the four figures,
 * the chevron. Declared once so the header band, every pair card and the
 * ungrouped card line up as one table. */
function PairColGroup() {
  return (
    <colgroup>
      {/* Pair carries its own maturity on a second line (the mock's pattern),
          so the list has no Matures column of its own — its 13% went here. */}
      <col style={{ width: '41%' }} />
      <col style={{ width: '11%' }} />
      <col style={{ width: '11%' }} />
      <col style={{ width: '17%' }} />
      <col style={{ width: '14%' }} />
      <col style={{ width: '6%' }} />
    </colgroup>
  );
}

/** The one header band over the pairs list. The rows under it are a single
 * line each — the labels live here, once, so a list of pairs reads as a
 * table rather than a stack of stat cards (his call 2026-09-17). */
function PairListHeader() {
  return (
    <div className="overflow-x-auto px-px">
      <table className="w-full min-w-[880px] table-fixed border-collapse">
        <PairColGroup />
        <thead>
          <tr className="[&>th]:h-9 [&>th]:px-3 [&>th]:text-[12px] [&>th]:font-normal [&>th]:text-ink-300 [&>th:first-child]:pl-4 [&>th:last-child]:pr-4">
            <th className="text-left">{t('common.pair')}</th>
            <th className="text-right">{t('common.notional')}</th>
            <th className="text-right">
              <span className="tip-label" title={t('assetCard.pairHead.capitalTitle')}>
                {t('common.capital')}
              </span>
            </th>
            <th className="text-right">
              <span className="tip-label" title={t('assetCard.pairHead.estFixedAprTitle')}>
                {t('assetCard.pairHead.estFixedApr')}
              </span>
            </th>
            <th className="text-right">
              <span className="tip-label" title={t('assetCard.pairHead.profitTitle')}>
                {t('assetCard.pairHead.profitAtMaturity')}
              </span>
            </th>
            <th />
          </tr>
        </thead>
      </table>
    </div>
  );
}



/**
 * The card's two projections of one book, as tabs under the hero: the
 * accounting (funding bundles, which foot to the waterfall) and the
 * estimate (4-leg pairs, split by today's sizes). Both panels stay mounted
 * so an expanded card survives a switch; count chips as on the top-level
 * tabs.
 */
function SectionTabs<T extends string>({
  id,
  value,
  onChange,
  options,
  right,
}: {
  /** Unique per asset card — several share the page. */
  id: string;
  value: T;
  onChange: (v: T) => void;
  options: ReadonlyArray<{ value: T; label: string; count: number }>;
  /** What sits at the row's right edge — the active tab's one figure. */
  right?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end gap-x-3 gap-y-1 border-b border-ink-700">
      <div role="tablist" aria-label={t('assetCard.positionViews')} className="flex items-stretch">
        {options.map((o) => {
          const active = o.value === value;
          return (
            <button
              key={o.value}
              type="button"
              role="tab"
              id={`${id}-tab-${o.value}`}
              aria-selected={active}
              aria-controls={`${id}-panel-${o.value}`}
              onClick={() => onChange(o.value)}
              className={`relative inline-flex h-[38px] items-center gap-1.5 px-5 text-[12px] transition-all duration-300 ease-in after:absolute after:inset-x-0 after:bottom-0 after:h-px after:bg-info after:transition-transform after:duration-300 after:content-[''] ${
                active ? 'font-medium text-ink-50 after:scale-x-100' : 'text-ink-500 after:scale-x-0 hover:text-ink-400'
              }`}
              style={{
                backgroundImage: 'linear-gradient(to top, rgba(96,120,255,0.25) 0%, transparent 50%, transparent 100%)',
                backgroundSize: '200% 200%',
                backgroundPosition: active ? '99% 99%' : '1% 1%',
              }}
            >
              {o.label}
              <CountBadge n={o.count} active={active} />
            </button>
          );
        })}
      </div>
      {right && <div className="ml-auto flex flex-wrap items-baseline gap-2 pb-2">{right}</div>}
    </div>
  );
}

/** Hover copy for a Boros leg's venue-reported liquidation rate. NOT the
 * ticket's LIQ_TITLE, which describes the pre-trade IM-floor estimate. */

type BorosLiqLeg = Pick<
  AssetBorosOpen,
  'liquidationApr' | 'markApr' | 'side' | 'suggestedLiquidationApr' | 'toSuggestedUsd' | 'toSuggestedToken' | 'collateral'
>;

/** Out of the range the Boros app prices: it shows "N/A" (dapp-nitro
 * isLiquidationAprOutOfRange). */
const liqOutOfRange = (leg: Pick<AssetBorosOpen, 'markApr'>, apr: number): boolean =>
  Math.abs(apr) > Math.max(2.5, 10 * Math.abs(leg.markApr));

/** True when the leg liquidates closer to the mark than the suggested rate:
 * above it for a long (which liquidates as the rate falls), below it for a
 * short. An N/A rate is past any suggestion. */
function belowSuggested(leg: BorosLiqLeg): boolean {
  const apr = leg.liquidationApr;
  const suggested = leg.suggestedLiquidationApr;
  if (apr == null || suggested == null || !Number.isFinite(apr) || liqOutOfRange(leg, apr)) return false;
  return leg.side === 'LONG' ? apr > suggested : apr < suggested;
}

const suggestedBound = (leg: BorosLiqLeg): string =>
  `${leg.side === 'LONG' ? '≤' : '≥'} ${fmtPct(leg.suggestedLiquidationApr ?? 0)}`;

/** The top-up, when the venue's solve could price one. */
const topUpText = (leg: BorosLiqLeg): string | null => {
  const qty = topUpQty(leg);
  return qty === null ? null : depositText(qty, leg.collateral, leg.toSuggestedUsd ?? null);
};

/** The top-up in the collateral token, or null when the leg needs none (under
 * a cent is rounding) or the venue's solve could not price one. */
const topUpQty = (leg: Pick<AssetBorosOpen, 'toSuggestedUsd' | 'toSuggestedToken'>): number | null =>
  leg.toSuggestedUsd != null && leg.toSuggestedUsd >= 0.01 && leg.toSuggestedToken != null && leg.toSuggestedToken > 0
    ? leg.toSuggestedToken
    : null;

/** A deposit amount in full ("1,234.5 USDT", never "1.2k"), rounded UP at
 * the sixth significant figure: an amount rounded down would leave the
 * position just short of the suggestion. */
const depositQty = (qty: number, coin: string): string => {
  const step = 10 ** (Math.floor(Math.log10(qty)) - 5);
  return exactQty(Math.ceil(qty / step - 1e-9) * step, coin);
};
const depositText = (qty: number, coin: string, usd: number | null): string => {
  const token = depositQty(qty, coin);
  return usd === null ? token : `${token} (${fmtUsd(Math.ceil(usd), 0)})`;
};

/** The market's current mark APR under a Boros leg's locked rate: what the
 * liquidation rate beside it is measured from. Nothing once the market has
 * matured (the venue marks it 0) or when the leg is not held. */
function BorosMark({ leg, nowSec }: { leg: Pick<AssetBorosOpen, 'markApr' | 'maturity'> | undefined; nowSec: number }) {
  if (!leg || !Number.isFinite(leg.markApr) || leg.maturity <= nowSec) return null;
  return (
    <div className="num text-[10px] font-normal text-ink-500" title={t('assetCard.liq.markTitle')}>
      {t('assetCard.liq.mark', { apr: fmtPct(leg.markApr) })}
    </div>
  );
}

const toSuggestedTitle = (leg: BorosLiqLeg): string => {
  const amount = topUpText(leg);
  return amount
    ? t('assetCard.liq.addTitle', { amount, bound: suggestedBound(leg) })
    : t('assetCard.liq.suggestedTitle', { bound: suggestedBound(leg) });
};

/** A Boros leg's venue-reported liquidation APR. Renders nothing when the
 * venue reports none (flat, unpriced, no coefficients) or on an older server
 * (absent). "N/A" past max(250%, 10 × |mark|), as the Boros app shows it.
 * A leg short of the suggested rate turns amber; the hover says what reaching
 * it takes. `inline` is the one-line form that rides under a rate (bundle
 * rows), too tight to also name the suggested rate; otherwise it fills a
 * Liq. APR cell of its own, which names it on a second line. */
function BorosLiq({ leg, inline = false }: { leg: BorosLiqLeg | undefined; inline?: boolean }) {
  const apr = leg?.liquidationApr;
  if (!leg || apr == null || !Number.isFinite(apr)) {
    return inline ? null : <span className="text-ink-600">—</span>;
  }
  const label = (text: string) => (inline ? t('assetCard.liq.apr', { apr: text }) : text);
  if (liqOutOfRange(leg, apr)) {
    return (
      <div className={inline ? 'num text-[10px] text-ink-500' : 'text-ink-500'} title={t('assetCard.liq.lowRiskTitle')}>
        {label(t('assetCard.liq.naShort'))}
      </div>
    );
  }
  if (!belowSuggested(leg)) {
    return (
      <div className={inline ? 'num text-[10px] text-ink-500' : 'text-ink-100'} title={t('assetCard.liq.borosTitle')}>
        {label(fmtPct(apr))}
      </div>
    );
  }
  if (inline) {
    return (
      <div className="num cursor-help text-[10px] text-amber-300" title={toSuggestedTitle(leg)}>
        {label(fmtPct(apr))}
      </div>
    );
  }
  return (
    <div className="cursor-help" title={toSuggestedTitle(leg)}>
      <div className="text-amber-300">{fmtPct(apr)}</div>
      <div className="text-[10.5px] text-ink-400">{t('assetCard.liq.suggested', { bound: suggestedBound(leg) })}</div>
    </div>
  );
}

/** Every Boros leg in the portfolio, with the asset it hedges. A cross
 * account spans every asset in its coin, so the chip prices each account
 * across all of them rather than one card's legs. */
export const PortfolioBorosLegs = createContext<Array<{ base: string; leg: AssetBorosOpen }> | null>(null);

/** The quiet warning chip, beside the hedge chip on the asset header and on
 * each pair row that holds such a leg, when a Boros leg liquidates closer to
 * the mark than the suggested rate. The hover is the instruction: what to
 * deposit, per margin account. Cash added to a cross account backs every
 * position on it at once, so an account needs the LARGEST of its positions'
 * top-ups across the whole portfolio, never their sum and never one card's:
 * every chip on one account then names the same deposit, and it covers all
 * of them. */
function AddMarginChip({ legs, sm = false }: { legs: AssetBorosOpen[]; sm?: boolean }) {
  const portfolio = useContext(PortfolioBorosLegs);
  const low = legs.filter(belowSuggested);
  if (low.length === 0) return null;
  const keyOf = (l: AssetBorosOpen) => (l.marginMode === 'isolated' ? `iso:${l.marketId}` : `cross:${l.collateral}`);
  const mine = new Set(low.map(keyOf));
  const accounts = new Map<string, { name: string; coin: string; qty: number | null; usd: number | null; bases: Set<string> }>();
  // This card's own legs too, in case the portfolio list has not caught up.
  const pool = [...(portfolio ?? []), ...low.map((leg) => ({ base: '', leg }))];
  for (const { base, leg: l } of pool) {
    const key = keyOf(l);
    if (!mine.has(key) || !belowSuggested(l)) continue;
    const isolated = l.marginMode === 'isolated';
    const prev = accounts.get(key) ?? {
      name: isolated
        ? t('assetCard.liq.isolatedAccount', { market: borosLegLabel(l) })
        : t('assetCard.liq.crossAccount', { coin: l.collateral }),
      coin: l.collateral,
      qty: null,
      usd: null,
      bases: new Set<string>(),
    };
    if (base) prev.bases.add(base);
    const qty = topUpQty(l);
    // One account, one coin: the leg needing the most tokens needs the most $.
    if (qty !== null && (prev.qty === null || qty > prev.qty)) {
      prev.qty = qty;
      prev.usd = l.toSuggestedUsd ?? null;
    }
    accounts.set(key, prev);
  }
  const list = [...accounts.values()];
  const amount = (a: (typeof list)[number]) => (a.qty === null ? null : depositText(a.qty, a.coin, a.usd));
  // Said only when the deposit backs more than this card: the reason every
  // card on the account names the same figure.
  const covers = (a: (typeof list)[number]) =>
    a.bases.size > 1 ? t('assetCard.liq.covers', { bases: [...a.bases].sort().join(t('assetCard.listSep')) }) : null;
  const title =
    list.length === 1
      ? [
          amount(list[0]) === null
            ? t('assetCard.liq.depositNoAmount', { account: list[0].name })
            : t('assetCard.liq.deposit', { amount: amount(list[0]), account: list[0].name }),
          covers(list[0]),
        ]
          .filter(Boolean)
          .join('\n')
      : [
          t('assetCard.liq.depositMany'),
          ...list.map((a) => `${a.name}\t${amount(a) ?? '—'}${covers(a) ? ` · ${covers(a)}` : ''}`),
        ].join('\n');
  return (
    <Chip sm={sm} tone="amber" className={sm ? '!font-medium' : HEAD_CHIP} title={title}>
      {t('assetCard.liq.chip')}
    </Chip>
  );
}

/**
 * One 4-LEG PAIR as a card. The summary row carries what the pairs table
 * used to — venues, maturity, notional, capital, the rate — and expands in
 * place to what the pair popup used to show: the timeline, the four
 * attributed legs, and the fee ladder with its charge switches, plus the
 * share and close actions. All slices are proportional estimates (shares
 * by TODAY'S sizes, not historical pairing) — stated in the footer.
 */
type ExcludeMenu = (leg: Pick<PendingLeg, 'marketId' | 'rowSizeToken'>) => React.ReactNode;

const MENU_CELL = 'w-7 !pl-0 text-right';

function MenuHead({ show }: { show: boolean }) {
  return show ? <th className={`th ${MENU_CELL}`} /> : null;
}

function MenuCell({ show, cell, children }: { show: boolean; cell: string; children?: React.ReactNode }) {
  return show ? <td className={`${cell} ${MENU_CELL}`}>{children}</td> : null;
}

function PairCard({
  pair,
  base,
  nowSec,
  timelineAxis,
  borosOpen,
  defaultOpen,
  showNow = false,
  onShown,
  sizeUp,
  onDelever,
  onClosePerps,
  onCloseBoros,
  onRollOver,
  onRollSignal,
  excludeMenu,
}: {
  pair: PairEstimate;
  base: string;
  nowSec: number;
  /** The time axis every pair card of this asset draws its timeline on. */
  timelineAxis: TimelineAxis;
  /** The asset's open Boros legs, for the per-leg liquidation APR (looked up
   * by marketId — never threaded through the pair's share/merge machinery). */
  borosOpen: AssetBorosOpen[];
  defaultOpen: boolean;
  /** The roll-over banner asked for this pair. */
  showNow?: boolean;
  onShown?: () => void;
  sizeUp: SizeUpAction | null;
  onDelever: () => void;
  onClosePerps: () => void;
  onCloseBoros: () => void;
  /** Opens the roll-over popup for this pair (offered until it matures). */
  onRollOver: () => void;
  /** The card's roll signal for the asset's banner: the best maturity a
   * fifth of this pair could roll into at a better rate than it earns now,
   * or null. Reported whenever it changes. */
  onRollSignal?: (opportunities: RollOpportunity[]) => void;
  excludeMenu: ExcludeMenu;
}) {
  const [open, setOpen] = useState(defaultOpen);
  // The roll is OFFERED on any live pair; everything that reminds — the
  // chips, the probes, "Show me", the button's colour — waits for the window.
  const canRoll = pairCanRoll(pair, nowSec);
  const rollDue = pairRollDue(pair, nowSec);
  // The banner asked for this pair: open it even if the user folded it, and
  // scroll from where the page is.
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!showNow) return;
    setOpen(true);
    rootRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    onShown?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showNow]);
  // Perp-side costs are optional because the perp legs are the part you can
  // choose to roll instead of close. The BOROS fees carry no switch: that side
  // is held to maturity by construction, so they are structural, never a
  // choice — a tick beside them would imply an option that does not exist.
  // Defaults: entry fees only when the perp was opened for THIS hedge (not
  // more than three days before its Boros leg); the exit fee off, because
  // the rate side matures on its own and the perps are usually rolled.
  const [inclPerpFees, setInclPerpFees] = useState(() => defaultChargePerpFees(pair));
  const [inclExitFee, setInclExitFee] = useState(false);
  /**
   * The share payload is FROZEN when Share is clicked, never rebuilt while
   * the modal is open. Passing a freshly-built object on every render made
   * `SharePositionModal`'s effects (short-link mint, card render) see a new
   * `payload` identity each time; each one set state, which re-rendered this
   * card, which built another object — the link visibly reminted in a loop.
   * A frozen snapshot is also what the modal documents it receives.
   */
  const [sharePayload, setSharePayload] = useState<SharePayloadV1 | null>(null);
  const soonest = pair.soonestMaturitySec;
  // A spread pair names its market under the venues: its singles twin
  // shows the same venues and date.
  const spreadHeld = pair.kind === 'spread' ? (pair.legs.find((l) => l.kind === 'yu' && l.spreadVenues)?.spreadVenues ?? null) : null;
  // Fee → APR: one-off fees spread over the pair's FULL hedged life
  // (first-fully-hedged → soonest maturity), on the same capital base as the
  // locked APR. Falls back to the remaining term when no leg start is known.
  const termYears =
    soonest > 0 ? (soonest - (pair.hedgedSinceSec ?? nowSec)) / SECONDS_IN_YEAR : 0;
  const dragOf = (feeUsd: number): number | null =>
    termYears > 0 && pair.capitalUsd > 0 ? feeUsd / pair.capitalUsd / termYears : null;
  const perYearUsd = pair.lockedAprFwd !== null ? pair.lockedAprFwd * pair.capitalUsd : null;
  const carryUsd = perYearUsd !== null && termYears > 0 ? perYearUsd * termYears : null;
  const elapsedYears =
    pair.hedgedSinceSec !== null && soonest > 0
      ? Math.max(0, Math.min(nowSec, soonest) - pair.hedgedSinceSec) / SECONDS_IN_YEAR
      : 0;
  const earnedSoFarUsd = perYearUsd !== null ? perYearUsd * elapsedYears : null;
  const chargedUsd =
    pair.borosFeesPaidUsd +
    (inclPerpFees ? pair.perpFeesPaidUsd : 0) +
    (inclExitFee ? pair.exitFeeUsd : 0);
  const netUsd = carryUsd === null ? null : carryUsd - chargedUsd;
  // THE headline: the locked rate with every charged fee taken out of it.
  const netApr =
    netUsd !== null && termYears > 0 && pair.capitalUsd > 0
      ? netUsd / pair.capitalUsd / termYears
      : null;
  /**
   * The share card says "I'm getting N% fixed APR" in public, so every number
   * on it has to be one we know. A pair with no locked rate (no capital, or
   * a rate the model cannot quote) has no APR — APRs show at any capital
   * since 2026-12-04 — and a matured pair has no present tense; both once
   * published as a confident 0.00%. StrategyCard had this guard
   * (`canShare`) before the asset view replaced it.
   *
   * A `const`, not `pair.lockedAprFwd` inline: TS narrows an aliased condition
   * only through const bindings.
   */
  const lockedAprFwd = pair.lockedAprFwd;
  const canSharePair =
    netApr !== null && netUsd !== null && lockedAprFwd !== null && soonest > nowSec;

  // ---- the roll signal ----------------------------------------------------
  /**
   * Inside the window, each later maturity both venues list is probed and
   * priced net of the roll's own costs, against what holding still earns
   * (`lockedAprFwd`). Fees already paid to open this pair are left out of
   * that: rolling cannot get them back, so charging them to "keep" made a
   * lower later rate look better. A target that fills inside its tolerance
   * at a better rate is an opportunity; the best one goes up to the banner.
   */
  const rollAddress = useTrackedAddressOptional()?.address ?? null;
  const rollCtx = useBorosPairContext(rollDue ? rollAddress : null);
  const rollMarkets = useMemo(
    () => (rollCtx.data ? [...rollCtx.data.markets, ...(rollCtx.data.spreadMarkets ?? [])] : undefined),
    [rollCtx.data],
  );
  // A pair with no rate (under $100, or a rate unknown) has nothing to compare
  // a probe against, so it sends none: each probe is a paid Boros simulate.
  const probing = rollDue && lockedAprFwd !== null;
  const probeTargets = useMemo(
    () => (probing && rollMarkets ? rollTargetsFor(rollMarkets, pair, base, soonest) : []),
    [probing, rollMarkets, pair, base, soonest],
  );
  const { yuLegs: rollYuLegs, heldSize: rollHeldSize, pairPerpImUsd: rollPerpImUsd } = pairRollGeometry(pair);
  const [probes, setProbes] = useState<Record<number, RollProbeResult>>({});
  // Results from before a no-rate spell must not price a later chip.
  if (!probing && Object.keys(probes).length > 0) setProbes({});
  const opportunities = useMemo(
    () => rollOpportunities(probes, probeTargets, lockedAprFwd, soonest),
    [probes, probeTargets, lockedAprFwd, soonest],
  );
  const opportunity = opportunities[0] ?? null;
  const signalRef = useRef(onRollSignal);
  signalRef.current = onRollSignal;
  const oppKey = opportunities.map((o) => `${o.maturity}:${o.rate}:${o.current}:${o.currentMaturity}`).join('|');
  useEffect(() => {
    signalRef.current?.(opportunities);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [oppKey]);
  // The spread on notional — the cross-farm comparison basis, and the number
  // the share card prints; the headline % is on margin, which leverage inflates.
  const lockedSpread = pairLockedSpread(pair);

  const cell = 'border-b border-ink-850 px-2.5 py-2';
  const menus = pair.legs.map((l) =>
    l.kind === 'yu' && l.marketId !== undefined ? excludeMenu({ marketId: l.marketId, rowSizeToken: l.sizeToken }) : null,
  );
  const hasMenu = menus.some((m) => m != null);

  /** One switch of the charge row — a setting, not a figure: the amounts
   * live in the ladder below, next to the carry they come out of. */
  const feeSwitch = (label: string, title: string, on: boolean, set: (v: boolean) => void) => (
    <label className="flex cursor-pointer items-center gap-2 whitespace-nowrap" title={title}>
      <input type="checkbox" className="chk" checked={on} onChange={(e) => set(e.target.checked)} />
      <span className="text-ink-100">{label}</span>
    </label>
  );
  /** One fee of the ledger, as a tile: the dollars, and under them the
   * same fee as APR drag on capital over the hedge's life. A fee that is
   * switched off stays visible, struck through, so what the switch removed
   * is never out of sight. */
  const feeTile = (key: string, label: string, title: string, usd: number, on: boolean) => {
    const drag = dragOf(usd);
    return (
      <div key={key} title={title}>
        <div className={`${statLabel} ${on ? '' : '!text-ink-600'}`}>{label}</div>
        <div className={`${statValue} ${on ? 'text-ink-100' : 'text-ink-600 line-through'}`}>−{fmtUsd(usd)}</div>
        <div className={`${statSub} ${on ? '' : '!text-ink-600'}`}>
          {!on ? t('assetCard.fees.notCharged') : drag !== null ? t('assetCard.fees.drag', { pct: fmtPct(drag) }) : ' '}
        </div>
      </div>
    );
  };
  const carryTitle =
    earnedSoFarUsd !== null && carryUsd !== null && earnedSoFarUsd > 0
      ? t('assetCard.fees.carryTitleSplit', { earned: fmtUsd(earnedSoFarUsd), remaining: fmtUsd(carryUsd - earnedSoFarUsd), total: fmtUsd(carryUsd) })
      : t('assetCard.fees.carryTitle');
  const [feesOpen, setFeesOpen] = useState(false);
  // The mock's row actions: the house outline at the compact size. The old
  // full-round pill was this app's own shape; dapp-nitro keeps the 5px radius
  // on every button, and reserves colour for what the action does.
  const pill = 'btn !h-[30px] !px-3 !text-[12px]';
  const perpsByUsd = pair.unit !== 'base' ? t('assetCard.actions.closePerpsUsdTitle') : undefined;
  const rollRates = useRollRateInputs(pair, rollMarkets, rollHeldSize, ROLL_PROBE_POLL_MS, probeTargets.length > 0, 'hold');

  return (
    <div ref={rootRef} className="scroll-mt-36 overflow-x-auto rounded-lg bg-wash/[0.05]">
      {/* The roll probes render nothing; they only quote. */}
      {probeTargets.map((tg) => (
        <RollProbe
          key={tg.maturity}
          target={tg}
          pair={pair}
          yuLegs={rollYuLegs}
          heldSize={rollHeldSize}
          pairPerpImUsd={rollPerpImUsd}
          address={rollAddress}
          exitSlippageApr={seedSlipPctFor(rollMarkets ?? [], rollYuLegs.map((l) => l.marketId).filter((id): id is number => id !== undefined)) / 100}
          entrySlippageApr={seedSlipPctFor(rollMarkets ?? [], targetMarketIds(tg)) / 100}
          nowSec={nowSec}
          rates={rollRates}
          onResult={(r) =>
            setProbes((prev) => {
              const cur = prev[tg.maturity];
              return cur && cur.ok === r.ok && cur.rate === r.rate && cur.size === r.size ? prev : { ...prev, [tg.maturity]: r };
            })
          }
        />
      ))}
      {/* ONE line per pair, on the list's shared columns: the labels are in
          the header band above, so nothing here is a caption. */}
      <table className="w-full min-w-[880px] table-fixed border-collapse">
        <PairColGroup />
        <tbody>
          <tr
            className="cursor-pointer transition-colors hover:bg-ink-850/30 [&>td]:py-3 [&>td]:align-middle"
            onClick={() => setOpen((v) => !v)}
          >
            <td className="pl-4 pr-3">
              <button
                type="button"
                aria-expanded={open}
                className="flex min-w-0 flex-col items-start gap-1.5 text-left text-[13.5px] font-semibold leading-none text-ink-50"
                onClick={(e) => {
                  e.stopPropagation();
                  setOpen((v) => !v);
                }}
              >
                <PairTitle longVenue={pair.longVenue} shortVenue={pair.shortVenue}>
                {rollDue && opportunity !== null && (
                  <Chip
                    sm
                    tone="green"
                    className="!font-medium"
                    title={[
                      t('assetCard.roll.oppTitle'),
                      `${t('common.size')}\t${fmtTokenQty(opportunity.size, (rollMarkets ?? []).find((m) => rollYuLegs.some((l) => l.marketId === m.marketId))?.collateral ?? base)}`,
                      `${t('assetCard.roll.rollsInto')}\t${fmtDateLocal(opportunity.maturity)}`,
                      `${t('assetCard.roll.aprAfterFees')}\t${fmtPct(opportunity.rate)}`,
                      `${t('assetCard.roll.aprNow')}\t${fmtPct(opportunity.current)}`,
                      `${t('assetCard.roll.nowMaturesIn')}\t${daysLeftText(opportunity.currentMaturity, nowSec)}`,
                    ].join('\n')}
                  >
                    {t('assetCard.roll.oppChip')}
                  </Chip>
                )}
                {rollDue && opportunity === null && (
                  <Chip
                    sm
                    tone="blue"
                    className="!font-medium"
                    title={t('assetCard.roll.readyTitle', { date: fmtDateLocal(soonest), days: EXPIRY_WARN_DAYS })}
                  >
                    {t('assetCard.roll.readyChip')}
                  </Chip>
                )}
                <AddMarginChip
                  sm
                  legs={borosOpen.filter((b) => pair.legs.some((l) => l.kind === 'yu' && l.marketId === b.marketId))}
                />
                </PairTitle>
                {/* One maturity per pair, by construction: a 4-leg unit settles
                    on a single day, and a laddered book is several rows. It
                    rides under the venues as the pair's own sub-line (the
                    mock's pattern) rather than taking a column of its own. */}
                <span className="num text-[11.5px] font-normal leading-none text-ink-400">
                  {spreadHeld && <>{spreadName(base, spreadHeld)} · </>}
                  {soonest > 0 ? (
                    <span title={t('assetCard.pair.maturityTitle')}>
                      {t('assetCard.maturesDot', { date: fmtDateLocal(soonest), left: daysLeftText(soonest, nowSec) })}
                    </span>
                  ) : (
                    <span className="text-ink-600">{t('assetCard.pair.noMaturity')}</span>
                  )}
                </span>
              </button>
            </td>
            <td className="num whitespace-nowrap px-3 text-right text-[14px] font-medium text-ink-50" title={t('assetCard.pair.notionalTitle', { notional: exactUsd(pair.notionalUsd), size: exactSize(pair.size, pair.unit, base) })}>
              {fmtUsdCompact(pair.notionalUsd)}
            </td>
            <td className="num whitespace-nowrap px-3 text-right text-[14px] font-medium text-ink-50" title={t('assetCard.pair.capitalCellTitle', { usd: exactUsd(pair.capitalUsd) })}>
              {fmtUsdCompact(pair.capitalUsd)}
            </td>
            {/* The APR on capital, then the same lock as a spread on
                notional in grey — one line, two bases (his call 2026-09-17). */}
            <td className="num whitespace-nowrap px-3 text-right text-[14px] font-medium">
              {netApr !== null ? (
                <SignedNumber value={netApr} format={fmtPct} />
              ) : (
                <span className="text-ink-600">—</span>
              )}
              {lockedSpread !== null && (
                <span className="ml-2 text-[11.5px] text-ink-400" title={t('assetCard.spreadNetTitle')}>
                  <SignedNumber value={lockedSpread} format={fmtPct} className="!text-ink-400" /> {t('assetCard.spreadWord')}
                </span>
              )}
            </td>
            <td className="num whitespace-nowrap px-3 text-right text-[14px] font-medium">
              {netUsd !== null ? (
                <SignedNumber value={netUsd} format={fmtUsd} />
              ) : (
                <span className="text-ink-600">—</span>
              )}
              {/* The one affordance on the row besides the disclosure: the
                  fees that set this figure, and the switches that change it,
                  live in a popup so the row and the expansion stay short. */}
              <FeesLink title={t('assetCard.pair.feesChargedTitle', { usd: fmtUsd(chargedUsd) })} onOpen={() => setFeesOpen(true)} />
            </td>
            <td className="whitespace-nowrap pl-3 pr-4 text-right">
              <span aria-hidden className={`pp-chevron transition-transform ${open ? 'rotate-180' : ''}`}>
                <ChevronDown size={14} aria-hidden />
              </span>
            </td>
          </tr>
        </tbody>
      </table>

      {open && (
        <div className="px-4 pb-5 pt-3">
          <PairTimeline pair={pair} nowSec={nowSec} axis={timelineAxis} />

          {/* No Fees and no Matures column: fees are behind the row's popup,
              and the maturity is the timeline's right edge. */}
          <div className="overflow-x-auto rounded-lg border border-wash/[0.08]">
            <table className="w-full border-collapse text-[12.5px]">
              <thead>
                <tr>
                  <th className="th text-left">{t('common.position')}</th>
                  <th className="th text-right">{t('common.size')}</th>
                  <th className="th text-right">{t('common.locked')}</th>
                  <th className="th text-right">{t('assetCard.liq.column')}</th>
                  <th className="th text-right">{t('common.initialMargin')}</th>
                  <MenuHead show={hasMenu} />
                </tr>
              </thead>
              <tbody>
                {pair.legs.map((l, i) => (
                  <tr key={i}>
                    <td className={`${cell} whitespace-nowrap`}>
                      <LegName venue={l.venue} kind={l.kind} side={l.side} base={base} spreadVenues={l.kind === 'yu' ? l.spreadVenues : null} />
                    </td>
                    <td className={`${cell} num whitespace-nowrap text-right text-ink-100`}>
                      <span title={exactSize(sizeIn(l, pair.unit), pair.unit, base)}>{exactSize(sizeIn(l, pair.unit), pair.unit, base)}</span>
                      {!sameSize(l.share, 1) && (
                        <span className="text-ink-500" title={shareTitle(sizeIn(l, pair.unit), l.share, pair.unit, base)}>
                          {' '}
                          ({fmtPct(l.share)})
                        </span>
                      )}
                    </td>
                    <td className={`${cell} num whitespace-nowrap text-right`}>
                      {l.lockedApr !== null ? (
                        <FixedRate apr={l.lockedApr} />
                      ) : (
                        <span className="text-ink-600">—</span>
                      )}
                      {l.kind === 'yu' && <BorosMark leg={borosOpen.find((b) => b.marketId === l.marketId)} nowSec={nowSec} />}
                    </td>
                    <td className={`${cell} num whitespace-nowrap text-right`}>
                      {l.kind === 'yu' ? (
                        <BorosLiq leg={borosOpen.find((b) => b.marketId === l.marketId)} />
                      ) : (
                        <span className="text-ink-600">—</span>
                      )}
                    </td>
                    <td className={`${cell} num whitespace-nowrap text-right text-ink-100`}>
                      {/* TODAY'S requirement, on every leg — the same figure
                          the Capital cell above sums, so the column foots to
                          it. A Boros leg's margin decays toward maturity;
                          that is the number, not a defect (his call
                          2026-09-09). */}
                      <span title={l.kind === 'yu' ? t('assetCard.leg.imTitleYu') : t('assetCard.leg.imTitleSlice')}>
                        {fmtUsdCompact(l.imUsd)}
                      </span>
                    </td>
                    <MenuCell show={hasMenu} cell={cell}>
                      {menus[i]}
                    </MenuCell>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Share alone on the left — it is an export of what
              the card shows, so it sits apart from the
              trades. The trades on the right as pills; the roll-over is
              there on every live pair, and turns into the one coloured
              control exactly when the row's "ready to roll" chip shows. */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex flex-wrap items-center gap-2.5 text-[11px] text-ink-400">
              {canSharePair && (
                <button
                  type="button"
                  className="btn !h-[30px] !border-ink-700/60 !px-3 !text-[12px] !text-ink-200"
                  title={t('assetCard.share.linkTitle')}
                  onClick={() =>
                    setSharePayload(
                      pairSharePayload(pair, base, {
                        nowSec,
                        inclPerpFees,
                        inclExitFee,
                        netApr,
                        netUsd,
                        lockedAprFwd,
                      }),
                    )
                  }
                >
                  <Share size={12} aria-hidden />
                  {t('assetCard.share.button')}
                </button>
              )}
            </span>
            <span className="inline-flex flex-wrap items-center gap-2">
              {sizeUp && (
                <BlockedOpen reason={'reason' in sizeUp ? sizeUp.reason : undefined}>
                  <button
                    type="button"
                    className={'reason' in sizeUp ? `${pill} ${BLOCKED_OPEN}` : pill}
                    aria-disabled={'reason' in sizeUp}
                    onClick={'open' in sizeUp ? sizeUp.open : undefined}
                  >
                    {t('assetCard.actions.sizeUp')}
                  </button>
                </BlockedOpen>
              )}
              {/* The three that shrink the pair share one menu, each saying
                  what it leaves open. Delever is not gated on the Boros login:
                  like Close Boros, the dialog opens, shows the plan, and swaps
                  its hold for Log in — no order can leave it without one. */}
              <DropdownMenu
                label={t('assetCard.actions.reduceLabel')}
                trigger={
                  <>
                    {t('assetCard.actions.reduce')}
                    <Caret size={12} />
                  </>
                }
                triggerClassName={pill}
                titled={false}
                items={[
                  {
                    label: t('assetCard.actions.delever'),
                    detail: t('assetCard.actions.deleverDetail'),
                    disabledReason: perpsByUsd,
                    onSelect: onDelever,
                  },
                  {
                    label: t('assetCard.actions.closePerps'),
                    detail: t('assetCard.actions.closePerpsDetail'),
                    tone: 'danger',
                    divider: true,
                    disabledReason: perpsByUsd,
                    onSelect: onClosePerps,
                  },
                  {
                    label: t('assetCard.actions.closeBoros'),
                    detail: t('assetCard.actions.closeBorosDetail'),
                    tone: 'danger',
                    onSelect: onCloseBoros,
                  },
                ]}
              />
              {canRoll && (
                <button
                  type="button"
                  className={
                    rollDue
                      ? `${pill} roll-nudge !border-grass/60 !text-grass hover:!border-grass hover:!bg-grass/10`
                      : `${pill} hover:!border-grass/60 hover:!text-grass`
                  }
                  title={t('assetCard.actions.rollOverTitle')}
                  onClick={onRollOver}
                >
                  <RotateCw size={13} aria-hidden />
                  {t('assetCard.actions.rollOver')}
                </button>
              )}
            </span>
          </div>
        </div>
      )}

      {/* The charge switches and the fee ledger, behind the row's "fees ›":
          the switches still drive the row's APR and profit, since the state
          lives in the card, not the popup. */}
      {feesOpen && (
        <Modal
          title={t('assetCard.fees.modalTitle', { long: prettyVenue(pair.longVenue), short: prettyVenue(pair.shortVenue) })}
          onClose={() => setFeesOpen(false)}
          widthClass="w-[640px]"
        >
          <p className="mb-3 text-[11.5px] text-ink-300">
            {t('assetCard.fees.intro')}
          </p>
          <div className="flex flex-col rounded-lg border border-wash/[0.08]">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-ink-800 bg-wash/[0.03] px-3 py-2 text-xs">
              <span className={microLabelClass}>{t('assetCard.fees.charge')}</span>
              {feeSwitch(
                t('assetCard.fees.perpEntry'),
                t('assetCard.fees.perpEntrySwitchTitle'),
                inclPerpFees,
                setInclPerpFees,
              )}
              {feeSwitch(
                t('assetCard.fees.perpExit'),
                t('assetCard.fees.perpExitSwitchTitle'),
                inclExitFee,
                setInclExitFee,
              )}
            </div>
            {/* The ledger read left to right, the way the sum goes: the
                carry, the three fees that come out of it, the net. */}
            <div className="grid grid-cols-2 gap-x-6 gap-y-3 px-3 py-2.5 sm:grid-cols-4">
              <div title={carryTitle}>
                <div className={statLabel}>{t('assetCard.fees.fixedEarning')}</div>
                <div className={`${statValue} text-ink-100`}>
                  {carryUsd !== null ? <SignedNumber value={carryUsd} format={fmtUsd} /> : '—'}
                </div>
                <div className={statSub}>
                  {lockedAprFwd !== null ? (
                    <>
                      <SignedNumber value={lockedAprFwd} format={fmtPct} className="!text-ink-500" /> {t('assetCard.fees.onCapital')}
                    </>
                  ) : (
                    ' '
                  )}
                </div>
              </div>
              {feeTile(
                'boros',
                t('assetCard.fees.borosTrade'),
                t('assetCard.fees.borosTradeTitle'),
                pair.borosFeesPaidUsd,
                true,
              )}
              {feeTile(
                'perp',
                t('assetCard.fees.perpEntry'),
                t('assetCard.fees.perpEntryTileTitle'),
                pair.perpFeesPaidUsd,
                inclPerpFees,
              )}
              {feeTile(
                'exit',
                t('assetCard.fees.perpExit'),
                t('assetCard.fees.perpExitTileTitle'),
                pair.exitFeeUsd,
                inclExitFee,
              )}
              <div
                className="col-span-2 flex items-baseline justify-between gap-3 border-t border-ink-800 pt-3 sm:col-span-4"
                title={t('assetCard.fees.profitTitle')}
              >
                <span className={microLabelClass}>{t('assetCard.fees.profitAtMaturity')}</span>
                <span className="num text-base font-semibold">
                  {netUsd !== null ? <SignedNumber value={netUsd} format={fmtUsd} /> : '—'}
                  {netApr !== null && (
                    <span className="ml-2 text-[12.5px] font-normal text-ink-300">
                      (<SignedNumber value={netApr} format={fmtPct} className="!text-ink-400" /> {t('assetCard.fees.onCapital')})
                    </span>
                  )}
                </span>
              </div>
            </div>
          </div>
        </Modal>
      )}
      {sharePayload && (
        <SharePositionModal payload={sharePayload} onClose={() => setSharePayload(null)} />
      )}
    </div>
  );
}

/**
 * The roll-over panel: an OPPORTUNITY, not a comparison.
 *
 * An earlier version put "hold to maturity" beside "roll now" as two sides of
 * one choice. That framing flattered the wrong option: holding has no entry
 * cost and a shorter term, so it almost always shows the bigger rate -- but it
 * ENDS on the settlement date and becomes nothing. It is not an alternative the
 * trader can keep choosing, so presenting it as one made rolling look like the
 * worse deal when it is really the only way to keep earning (his call,
 * 2026-09-16).
 *
 * So: no comparison. These legs are close to maturity, here is what you can
 * lock next, pick one. Each option leads with the rate it locks and the days it
 * runs -- both NET of the round trip, so the headline is a number actually
 * received -- and the selected option opens its own fee breakdown underneath.
 */
/**
 * The roll windows' poll. Each poll reads three books and the venue's preview,
 * and the venue meters each client IP at 200 computing units a minute: a 4 s
 * poll used most of that, so a second window or a burst hit 429 and the window
 * fell back to "waiting for a quote".
 */
const ROLL_POLL_MS = 10_000;
const QUOTE_WAIT_CODES: ReadonlySet<string> = new Set(['no-quote', 'stale-simulation']);
/**
 * Longer than the ticket's 12 s (SIMULATION_MAX_AGE_MS): the roll polls every
 * 10 s, so 12 s would flag a slow poll as out of date. The send re-fetches
 * the books and re-simulates, so this only hides a quote that stopped
 * refreshing — two missed polls.
 */
const ROLL_QUOTE_MAX_AGE_MS = 25_000;
/** The ticket's cap on the tolerance, in % APR. */
const ROLL_MAX_SLIP_PCT = 10;
function seedSlipPctFor(markets: ReadonlyArray<BorosPairMarketRow>, ids: number[]): number {
  return seedBorosSlipPct(ids.map((id) => markets.find((m) => m.marketId === id)?.maxRateDeviationApr));
}

/**
 * The later maturities BOTH of this pair's venues list for its asset — what
 * it can roll into, soonest first.
 *
 * Venue names are spelled DIFFERENTLY by the two sources: the asset view
 * gives upper-case keys (GATE), /boros/pair/context gives display names
 * (Gate). A strict compare silently matched nothing and the panel reported
 * "nothing to roll into" while a real target sat in the list behind it.
 */
function rollTargetsFor(
  markets: ReadonlyArray<BorosPairMarketRow>,
  pair: Pick<PairEstimate, 'longVenue' | 'shortVenue' | 'legs'>,
  base: string,
  after: number,
): RollTarget[] {
  const sameVenue = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const heldIds = new Set(pair.legs.filter((l) => l.kind === 'yu').map((l) => l.marketId));
  const tokenId = markets.find((m) => heldIds.has(m.marketId))?.tokenId;
  const later = markets.filter((m) => m.maturity > after && m.base.toLowerCase() === base.toLowerCase());
  const targets: RollTarget[] = [];
  for (const maturity of [...new Set(later.map((m) => m.maturity))].sort((a, b) => a - b)) {
    const atMaturity = later.filter((m) => m.maturity === maturity);
    // A close-only or paused spread counts as no spread: the singles stand.
    const spread = atMaturity.find(
      (m) =>
        !m.closeOnly &&
        (tokenId === undefined || m.tokenId === tokenId) &&
        (m.spreadVenues?.every((v) => sameVenue(v, pair.longVenue) || sameVenue(v, pair.shortVenue)) ?? false),
    );
    if (spread?.spreadVenues) {
      targets.push({ maturity, spreadMarketId: spread.marketId, spreadVenues: spread.spreadVenues });
      continue;
    }
    // The held coin's singles only: a roll cannot change collateral. A
    // close-only single takes no open, so that maturity is no target (as the
    // Telegram probe, which wants Normal).
    const single = (venue: string) =>
      atMaturity.find(
        (m) =>
          !m.spreadVenues && !m.closeOnly && sameVenue(m.venue, venue) && (tokenId === undefined || m.tokenId === tokenId),
      );
    const long = single(pair.longVenue);
    const short = single(pair.shortVenue);
    if (long && short) targets.push({ maturity, longMarketId: long.marketId, shortMarketId: short.marketId });
  }
  return targets;
}

/**
 * One maturity, priced for the banner as the modal prices it at the default settings.
 * Renders nothing; slow poll — it is a signal, the modal re-prices live.
 *
 * Two stages. First a quote at a FIFTH of the position: its ladders say how
 * much the books take at the widest tolerance each batch may carry
 * (`fitAtBand`, size-independent), and so what size the modal will DEFAULT
 * to — the smaller of that and the position. A default under a fifth is no opportunity: the market cannot
 * take a meaningful slice. Then a quote AT that default size, both batches,
 * through the same `rollFigures` the option card uses, so the banner's rate
 * is the modal's opening headline at the default settings.
 */
function RollProbe({
  target,
  pair,
  yuLegs,
  heldSize,
  pairPerpImUsd,
  address,
  exitSlippageApr,
  entrySlippageApr,
  nowSec,
  rates,
  onResult,
}: {
  target: RollTarget;
  pair: PairEstimate;
  yuLegs: PairLegDetail[];
  heldSize: number;
  pairPerpImUsd: number;
  address: string | null;
  exitSlippageApr: number;
  entrySlippageApr: number;
  nowSec: number;
  rates: RollRateInputs;
  onResult: (r: RollProbeResult) => void;
}) {
  const reqs = (
    size: number,
    exitSlip: number,
    entrySlip: number,
  ): { exit: BorosPairRequest | null; entry: BorosPairRequest | null } => {
    const exitLegs = exitLegBodies({ pair, slippageApr: exitSlip, size });
    if (address === null || exitLegs === null) return { exit: null, entry: null };
    return {
      exit: { address, legs: exitLegs, intent: 'close' },
      entry: { address, legs: entryLegBodies({ target, pair, slippageApr: entrySlip, size }), intent: 'open' },
    };
  };
  const opts = { refetchInterval: ROLL_PROBE_POLL_MS };

  // Stage 1: a fifth, for the fit. The ladders it returns are the whole book,
  // whatever size or tolerance asked for them.
  const fifth = heldSize * ROLL_OPPORTUNITY_SHARE;
  const r1 = reqs(fifth, exitSlippageApr, entrySlippageApr);
  const exit1 = useBorosPairSimulation(r1.exit, r1.exit !== null, opts);
  const entry1 = useBorosPairSimulation(r1.entry, r1.entry !== null, opts);
  const { exit: exitLegs1, entry: entryLegs1 } = rollQuoteInUnits(pair, target, {
    exit: exit1.data?.simulation.legs ?? [],
    entry: entry1.data?.simulation.legs ?? [],
  });
  // The same two calls the modal makes for its default size, so the banner's
  // rate and the modal's headline are one number.
  const fit =
    exitLegs1.length > 0 && entryLegs1.length > 0
      ? // An older server reports no ladder; the modal then opens on the whole position.
        (fitAtBand(exitLegs1, entryLegs1, ROLL_MAX_SLIP_PCT / 100) ?? Infinity)
      : null;
  const size = fit === null ? null : suggestedRollSize(fit, heldSize);
  const enough = size !== null && size >= fifth - 1e-9;

  // Stage 2: the modal's default size, at the tolerance the modal gives each
  // batch for it (`planBatch`, off the same ladders) — so both quote one
  // request. When that IS the fifth at the seed, stage 1 already holds the
  // quote and the same keys are served from cache.
  const exitPlan = enough ? planBatch(exitLegs1, size, exitSlippageApr, ROLL_MAX_SLIP_PCT / 100) : null;
  const entryPlan = enough ? planBatch(entryLegs1, size, entrySlippageApr, ROLL_MAX_SLIP_PCT / 100) : null;
  const r2 = enough
    ? reqs(size, exitPlan?.toleranceApr ?? exitSlippageApr, entryPlan?.toleranceApr ?? entrySlippageApr)
    : { exit: null, entry: null };
  const exit2 = useBorosPairSimulation(r2.exit, r2.exit !== null, opts);
  const entry2 = useBorosPairSimulation(r2.entry, r2.entry !== null, opts);
  const exitSim = exit2.data?.simulation;
  const entrySim = entry2.data?.simulation;
  const quoted2 = exitSim !== undefined && entrySim !== undefined;
  const legs2 = [...(exitSim?.legs ?? []), ...(entrySim?.legs ?? [])];
  const ok =
    enough &&
    quoted2 &&
    legs2.length > 0 &&
    !(entrySim.legs.length === 2 && entrySim.receiveLeg === null) &&
    legs2.every((l) => l.bookStatus === 'ok' && !l.slippageExceeded && !l.bandExceeded && !(l.shortfallSize > 0));
  const { netRate } = rollFigures({
    entrySim,
    exitSim,
    size: size ?? 0,
    perpImUsd: heldSize > 0 && size !== null ? pairPerpImUsd * (size / heldSize) : 0,
    maturity: target.maturity,
    heldLegs: yuLegs,
    nowSec,
    rates,
  });
  const cb = useRef(onResult);
  cb.current = onResult;
  const settled = size !== null && (!enough || quoted2);
  useEffect(() => {
    if (!settled) return;
    cb.current({ ok, rate: ok ? netRate : null, size: size ?? 0 });
  }, [settled, ok, netRate, size]);
  return null;
}
const usdOrDash = (usd: number | null): string => (usd === null ? '—' : fmtUsd(usd));

const coinPrice = (coin: string, px: number | null | undefined): Pick<FundShort, 'coin' | 'usdPerCoin'> => ({
  coin,
  usdPerCoin: px != null && px > 0 ? px : null,
});

const ROLL_SHARES =['25', '50', '75', '100'] as const;
const ROLL_OPTION_GRID = 'grid grid-cols-[minmax(0,1fr)_6rem_7rem_5.5rem] items-center gap-x-3';
type RollShare = (typeof ROLL_SHARES)[number];

/** A Boros market's venue as the review names it: "Gate", or a spread's own
 * "HL-GATE" kept as the venue lists it. */
const legVenueLabel = (venue: string): string => (venue.includes('-') ? venue : prettyVenue(venue));

/** One batch's tolerance and how the review labels its editor. */
interface RollBatch {
  slip: BatchSlip;
  /** Legs the batch sends: the Max shown is the per-leg bound times this. */
  legCount: number;
  slipAria: string;
  slipHint: string;
}

/**
 * The review's top strip: the rate the roll locks, net, over how long, and
 * the three figures behind it — the size, the profit by maturity, and what
 * it costs today, with that cost's parts on hover.
 */
function ReviewSummary({
  rate,
  days,
  sub,
  pending,
  size,
  collateral,
  profitUsd,
  todayUsd,
  todayParts,
  perpExitUsd,
}: {
  rate: number | null;
  days: number;
  sub: string;
  pending: boolean;
  size: number;
  collateral: string;
  profitUsd: number | null;
  /** Signed: a cost reads negative. */
  todayUsd: number | null;
  todayParts: Array<{ label: string; usd: number | null }>;
  perpExitUsd: number | null;
}) {
  const dash = <span className="text-ink-600">{pending ? '…' : '—'}</span>;
  const part = (usd: number | null): string => (usd === null ? '—' : `−${fmtUsd(usd)}`);
  return (
    <section aria-label={t('pairTicket.bits.summary')} className="rounded-lg border border-ink-700 bg-ink-850/40 px-4 py-3">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <div className={microLabelClass}>{t('assetCard.review.youLock')}</div>
          <div className="num mt-1 text-[26px] font-semibold leading-none tracking-[-0.02em]">
            {rate !== null ? <SignedNumber value={rate} format={fmtPct} /> : dash}
            <span className="ml-2 text-[13px] font-normal text-ink-300">{t('assetCard.review.days', { days })}</span>
          </div>
          <div className="mt-1.5 text-[11.5px] text-ink-400">{sub}</div>
        </div>
        <div className="grid grid-cols-3 gap-x-5">
          <div title={t('assetCard.review.sizeTitle')}>
            <div className={statLabel}>{t('common.size')}</div>
            <div className={`${statValue} font-semibold text-ink-50`}>{exactQty(size, collateral)}</div>
          </div>
          <div title={t('assetCard.review.earnTitle')}>
            <div className={statLabel}>{t('assetCard.estEarnings')}</div>
            <div className={`${statValue} font-semibold`}>{profitUsd !== null ? <SignedNumber value={profitUsd} format={fmtUsd} /> : dash}</div>
          </div>
          <div>
            <div className={statLabel}>
              <HoverCard label={t('assetCard.review.costToday')} widthPx={240}>
                <span className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1">
                  {todayParts.map((p) => (
                    <Fragment key={p.label}>
                      <span>{p.label}</span>
                      <span className="num text-right">{part(p.usd)}</span>
                    </Fragment>
                  ))}
                </span>
              </HoverCard>
            </div>
            <div className={statValue}>{todayUsd !== null ? <SignedNumber value={todayUsd} format={fmtUsd} /> : dash}</div>
          </div>
        </div>
      </div>
      {perpExitUsd !== 0 && (
        <div className="mt-3 border-t border-ink-800/80 pt-2">
          <EstimateRow
            label={
              <HoverCard label={t('assetCard.roll.perpExit')} widthPx={280}>
                {t('assetCard.roll.perpExitHint')}
              </HoverCard>
            }
            value={usdOrDash(perpExitUsd)}
          />
        </div>
      )}
    </section>
  );
}

/** A batch's card frame: its number, name and maturity, the quote's age. */
function BatchCard({
  step,
  label,
  date,
  dataUpdatedAt,
  estimating,
  isError,
  children,
}: {
  step: number;
  label: string;
  date: number;
  dataUpdatedAt: number;
  estimating: boolean;
  isError: boolean;
  children: ReactNode;
}) {
  return (
    // The card fills its grid cell, so Exit and Roll into stand the same height.
    <section aria-label={label} className="flex min-w-0 flex-col [&>*]:flex-1">
      <EstimateCard label={label} sub={fmtDateLocal(date)} step={step} dataUpdatedAt={dataUpdatedAt} estimating={estimating} isError={isError}>
        {children}
      </EstimateCard>
    </section>
  );
}

/** A batch's slippage, Est. / Max with its editor, and the venues whose fill
 * sits past that Max — said here, next to the Max that fixes it. */
function BatchSlipLine({ batch, sim }: { batch: RollBatch; sim: BorosPairSimulation | null }) {
  const over = sim ? sim.legs.filter((l) => l.slippageExceeded).map((l) => legVenueLabel(l.venue)) : [];
  return (
    <div className="flex flex-col gap-1.5">
      <SlippageLine
        est={sim?.slippageApr ?? null}
        max={batch.slip.apr * Math.max(1, batch.legCount)}
        unit="apr"
        open={batch.slip.open}
        onToggle={batch.slip.onToggle}
        value={batch.slip.str}
        onChange={batch.slip.onChange}
        invalid={batch.slip.invalid}
        invalidText={t('assetCard.batch.slipInvalid', { max: ROLL_MAX_SLIP_PCT })}
        inputAriaLabel={batch.slipAria}
        hint={batch.slipHint}
      />
      {over.length > 0 && (
        <p className="alert-amber text-[11px] leading-relaxed text-amber-100" role="alert">
          {t('assetCard.batch.slipTooHigh', { venues: over.join(t('assetCard.andSep')) })}
        </p>
      )}
    </div>
  );
}

/**
 * Where each market's position ends up, current → resulting. One market (a
 * spread, or one leg) is one line under the card's own name; two markets
 * name each.
 */
function PositionAfterRows({ sim }: { sim: BorosPairSimulation }) {
  const fig = (leg: BorosSimulatedLeg) => {
    const after = leg.sizing.resultingSize;
    const tone = after === 0 ? 'text-ink-100' : after > 0 ? 'text-emerald-300' : 'text-rose-300';
    return (
      <span title={t('assetCard.review.positionAfterHint')}>
        {exactQty(Math.abs(leg.sizing.currentSize), sim.collateral)}
        <span className="mx-1 text-ink-600">→</span>
        <span className={`font-semibold ${tone}`}>{exactQty(Math.abs(after), sim.collateral)}</span>
      </span>
    );
  };
  if (sim.legs.length === 1) return <EstimateRow label={t('assetCard.review.positionAfter')} value={fig(sim.legs[0])} />;
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[12px] text-ink-200">{t('assetCard.review.positionAfter')}</span>
      {sim.legs.map((leg) => (
        <EstimateRow key={leg.marketId} label={<span className="pl-3 text-ink-400">{legVenueLabel(leg.venue)}</span>} value={fig(leg)} />
      ))}
    </div>
  );
}

/** The server's notes on a batch's quote, under the batch they are about. */
function BatchReasons({ sim }: { sim: BorosPairSimulation }) {
  if (sim.reasons.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1 border-t border-ink-800/80 pt-2 text-[10.5px] leading-relaxed text-ink-400">
      {sim.reasons.map((r) => (
        <li key={r}>· {localizeServerText(r)}</li>
      ))}
    </ul>
  );
}

const CARD_RULE = 'flex flex-col gap-1.5 border-t border-ink-800/80 pt-2';

/** What a card shows before its batch is priced: the tolerance still edits. */
function BatchUnpriced({ pending, batch }: { pending: boolean; batch: RollBatch }) {
  return (
    <>
      <span className="text-[11.5px] text-ink-500">{pending ? t('assetCard.batch.pricing') : t('assetCard.batch.noQuote')}</span>
      <BatchSlipLine batch={batch} sim={null} />
    </>
  );
}

/**
 * An OPENING batch's body — the roll's "Roll into" and the open-only "Open":
 * the spread it locks, where it liquidates, the margin it posts and its fee,
 * its tolerance, and where the positions end. Margin is the total only: a
 * per-market split repeated it for a spread and is not what matters for two.
 */
function EntryBatchBody({ sim, batch, liqWarn }: { sim: BorosPairSimulation; batch: RollBatch; liqWarn: (leg: BorosSimulatedLeg) => boolean }) {
  return (
    <>
      <SpreadReadout sim={sim} />
      <div className={CARD_RULE}>
        <LiquidationLines sim={sim} warn={liqWarn} />
      </div>
      <div className={CARD_RULE}>
        <PairCosts sim={sim} />
      </div>
      <div className={CARD_RULE}>
        <BatchSlipLine batch={batch} sim={sim} />
      </div>
      <div className={CARD_RULE}>
        <PositionAfterRows sim={sim} />
      </div>
      <BatchReasons sim={sim} />
    </>
  );
}

/**
 * The margin card: whether the account carries the new positions. Green when it does,
 * amber when it is short — and then the one sentence that says so, which is
 * why the blocker box does not say it again.
 */
function MarginCard({ step, ok, short, children }: { step: number; ok: boolean | null; short: string | null; children: ReactNode }) {
  const title = t('assetCard.review.canFund');
  const tone =
    ok === false
      ? 'border-amber-500/40 bg-amber-500/[0.05]'
      : ok === true
        ? 'border-emerald-500/25 bg-emerald-500/[0.03]'
        : 'border-ink-700 bg-ink-850/40';
  return (
    <section aria-label={title} className={`flex flex-col gap-1.5 rounded-lg border px-3.5 py-3 ${tone}`}>
      <span className="flex items-center gap-2 text-[13px] font-semibold text-ink-50">
        <StepBadge n={step} />
        {title}
        {ok === true && <Check role="img" aria-label={t('pairTicket.bits.canFundYes')} size={14} className="text-grass" />}
        {ok === false && <X role="img" aria-label={t('pairTicket.bits.canFundNo')} size={14} className="text-guava" />}
      </span>
      {children}
      {ok === false && short && (
        <p className="text-[11.5px] leading-relaxed text-amber-100" role="alert">
          {short}
        </p>
      )}
    </section>
  );
}

/** A roll gate blocker the margin card already states: a margin code, or a
 * venue refusal whose every line is about margin. */
function isMarginBlocker(b: { code: string; message: string }): boolean {
  if (b.code === 'cross-short-margin' || b.code === 'isolated-short-margin') return true;
  if (b.code !== 'venue-refused') return false;
  const lines = b.message
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !/^The venue refuses this roll:?$/.test(l));
  return lines.length > 0 && lines.every((l) => /margin/i.test(l));
}

/** The roll's "Before you confirm": what the cards above do not already say
 * — blockers, warnings, and the flip acknowledgement, in one box. */
function RollNotices({ blockers, warnings, ack }: { blockers: BorosPairBlocker[]; warnings: string[]; ack: ReactNode }) {
  if (blockers.length === 0 && warnings.length === 0 && !ack) return null;
  return (
    <BeforeConfirm blocked={blockers.length > 0}>
      <BlockerList plain blockers={blockers} />
      {warnings.map((w) => (
        <NoticeLine key={w} tone="warn">
          {w}
        </NoticeLine>
      ))}
      {ack && <div className="border-t border-ink-700/60 pt-2.5">{ack}</div>}
    </BeforeConfirm>
  );
}

/**
 * The roll's §4 tick. It is about a SPECIFIC set of orders, so any change to
 * the markets, sides or sizes clears it, as the ticket's does.
 */
function useAcknowledgement(legs: BorosPairLegBody[]): { checked: boolean; set: (checked: boolean) => void } {
  const [checked, set] = useState(false);
  const key = JSON.stringify(legs.map((l) => [l.marketId, l.direction, l.size]));
  useEffect(() => set(false), [key]);
  return { checked, set };
}

/** The probe's poll: a signal for a banner, not a quote for an order. */
const ROLL_PROBE_POLL_MS = 60_000;

function useRollRateInputs(
  pair: PairEstimate,
  markets: ReadonlyArray<BorosPairMarketRow> | undefined,
  heldSize: number,
  pollMs: number,
  enabled: boolean,
  basis: 'hold' | 'settings',
): RollRateInputs {
  const settings = loadControls();
  const holdBasis = basis === 'hold';
  const viewOnly = useActiveWallet().viewOnly;
  const ownRebate = useRebate().data ?? null;
  const rebate = viewOnly ? null : ownRebate;
  const closing = enabled && !holdBasis && settings.exitMode === 'close';
  const legs = closing ? pairPerpCloseLegs(pair) : [];
  const actions: ActionInput[] | null =
    legs.length === 2
      ? legs.map((l) => ({ kind: 'close-position' as const, symbol: l.symbol, ...(l.partial ? { qty: fieldValue(l.qty) } : {}) }))
      : null;
  const preview = usePreviewDebounced(`roll-exit-${legs.map((l) => l.symbol).join('-')}`, actions, { refetchInterval: pollMs });
  const previews = preview.previews;
  const maker = settings.entryMode === 'maker-hedge';
  const auto = preview.data?.makerLeg?.auto;
  const makerIdx = maker && auto ? (auto === 'a' ? 0 : 1) : null;
  const fees = closeCosts(previews, maker, makerIdx, false).tradeCost;
  const slippage =
    previews?.length === 2
      ? previews.reduce<number | null>((sum, p, i) => {
          if (sum === null || i === makerIdx) return sum;
          const notional = legNotional(p);
          const pct = p.fillEstimate?.slippagePct;
          return notional === null || pct === undefined ? null : sum + (Math.max(0, pct) / 100) * notional;
        }, 0)
      : null;
  const perpExitUsd = !closing || legs.length === 0 ? 0 : fees !== null && slippage !== null ? fees + slippage : null;
  const settleOf = (id: number) => markets?.find((m) => m.marketId === id)?.settleFeeApr ?? 0;
  return {
    perpExitUsd,
    shareOf: (size) => (heldSize > 0 ? size / heldSize : 0),
    rebateApr: (ids) => rollRebateApr(settleOf, holdBasis || settings.includeRebate ? rebate : null, ids),
  };
}

/** One roll option's four legs as last quoted; `key` changes only when their
 * depth ladders do, so storing it never loops a render. */
interface RollLegs {
  key: string;
  exit: BorosSimulatedLeg[];
  entry: BorosSimulatedLeg[];
}

type RollTarget =
  | { maturity: number; spreadMarketId: number; spreadVenues: [string, string] }
  | { maturity: number; longMarketId: number; shortMarketId: number };

const targetMarketIds = (t: RollTarget): number[] =>
  'spreadMarketId' in t ? [t.spreadMarketId] : [t.longMarketId, t.shortMarketId];

function entryLegBodies({
  target,
  pair,
  slippageApr,
  size,
}: {
  target: RollTarget;
  pair: Pick<PairEstimate, 'longVenue' | 'shortVenue' | 'legs'>;
  slippageApr: number;
  size: number;
}): BorosPairLegBody[] {
  const { heldSize, exposure } = pairRollGeometry(pair);
  if ('spreadMarketId' in target) {
    const direction = target.spreadVenues[0].toLowerCase() === pair.shortVenue.toLowerCase() ? 'short' : 'long';
    return [{ marketId: target.spreadMarketId, direction, slippageApr, size }];
  }
  return [
    { marketId: target.longMarketId, direction: 'long', slippageApr, size: rollPart(exposure.long, size, heldSize) },
    { marketId: target.shortMarketId, direction: 'short', slippageApr, size: rollPart(exposure.short, size, heldSize) },
  ];
}

function rollQuoteInUnits(pair: PairEstimate, target: RollTarget, quote: { exit: BorosSimulatedLeg[]; entry: BorosSimulatedLeg[] }) {
  const { heldSize } = pairRollGeometry(pair);
  return {
    exit: inRollUnits(quote.exit, exitLegBodies({ pair, slippageApr: 0, size: heldSize }), heldSize),
    entry: inRollUnits(quote.entry, entryLegBodies({ target, pair, slippageApr: 0, size: heldSize }), heldSize),
  };
}

/**
 * The roll-over, in two pages.
 *
 * PICK: how much, and which maturity — each option priced live at the default
 * tolerance so the rates compare. REVIEW: the two batches as the venue would
 * fill them, the tolerance to adjust, the margin the re-entry needs against
 * what is available, the acknowledgement the close requires, and the one
 * hold-to-confirm. Two pages because the pick has to read as rates and the
 * review has to read as an order (his call 2026-09-17).
 */
export function RollOverModal({
  pair,
  base,
  nowSec,
  picker = null,
  onSending,
  onClose,
}: {
  pair: PairEstimate;
  base: string;
  nowSec: number;
  picker?: ReactNode;
  onSending?: () => void;
  onClose: () => void;
}) {
  useTranslation();
  const soonest = pair.soonestMaturitySec;
  const address = useTrackedAddressOptional()?.address ?? null;
  const ctx = useBorosPairContext(address);
  const markets = useMemo(() => (ctx.data ? [...ctx.data.markets, ...(ctx.data.spreadMarkets ?? [])] : undefined), [ctx.data]);
  /** The perps never move in a roll; the whole pair's perp margin, of which
   * a partial roll counts only its share (below). */
  const { yuLegs, heldSize, pairPerpImUsd } = pairRollGeometry(pair);

  const targets = useMemo(() => rollTargetsFor(markets ?? [], pair, base, soonest), [markets, soonest, base, pair]);
  const rollRates = useRollRateInputs(pair, markets, heldSize, ROLL_POLL_MS, true, 'settings');

  const [picked, setPicked] = useState<number | null>(null);
  const selected = picked ?? targets[0]?.maturity ?? null;
  const target = targets.find((t) => t.maturity === selected) ?? null;
  /**
   * Close the old legs and re-open at the new maturity (the default), or open
   * the new maturity and LEAVE the old legs running to their own maturity — a
   * double hedge while the old pair pays out its floating exposure, cheaper
   * than a close when the exit fees and slippage would cost more than letting
   * it mature. Open-only quotes and sends only the entry, so the size is
   * capped by the entry books alone.
   */
  const [mode, setMode] = useState<'reopen' | 'openOnly'>('reopen');
  const openOnly = mode === 'openOnly';
  /**
   * Each batch's tolerance, seeded per market as the review page and the
   * ticket seed theirs — so the options are priced at the bound the order
   * will actually carry, not the server's flat default.
   */
  const exitSlippageApr =
    seedSlipPctFor(markets ?? [], yuLegs.map((l) => l.marketId).filter((id): id is number => id !== undefined)) / 100;
  /**
   * How much to roll, in the collateral token the legs are sized in.
   * Anything larger than the position is capped — there is no more to close
   * than is held. The DEFAULT is the largest slice that fills inside each
   * leg's tolerance on both batches (`sizeWithinTolerance`, a property of
   * the books), applied once the selected option has quoted and the trader
   * has not touched the size; the whole position until then, and whenever
   * the books take it all (his call 2026-09-20).
   */
  const collateral =
    (markets ?? []).find((m) => yuLegs.some((l) => l.marketId === m.marketId))?.collateral ?? base;
  const fmtSize = (v: number) => String(+v.toFixed(6));
  const [sizeStr, setSizeStr] = useState(() => fmtSize(heldSize));
  const [touched, setTouched] = useState(false);
  const [legsBy, setLegsBy] = useState<Record<number, RollLegs>>({});
  const [appliedFor, setAppliedFor] = useState<number | null>(null);
  const capApr = ROLL_MAX_SLIP_PCT / 100;
  const entrySeedFor = (t: RollTarget): number => seedSlipPctFor(markets ?? [], targetMarketIds(t)) / 100;
  /**
   * The default size: what fills on all four legs at the WIDEST tolerance
   * each batch may carry (`fitAtBand`) — `planBatch` widens to it for any
   * size, so the seed is not the limit — less a buffer (`suggestedRollSize`):
   * the books move between this quote and the order, and a size equal to the
   * capacity is refused by one cancelled lot. The whole position whenever the
   * books hold it with that to spare.
   */
  const selectedQuote = selected !== null && target && legsBy[selected] ? rollQuoteInUnits(pair, target, legsBy[selected]) : undefined;
  // Open-only closes nothing, so only the entry books bound the size.
  const selectedFit =
    selectedQuote && target
      ? (openOnly
          ? fitLegsAtBand(selectedQuote.entry, capApr)
          : fitAtBand(selectedQuote.exit, selectedQuote.entry, capApr)) ?? undefined
      : undefined;
  useEffect(() => {
    if (touched || selected === null || selectedFit === undefined || appliedFor === selected) return;
    setSizeStr(fmtSize(suggestedRollSize(selectedFit, heldSize)));
    setAppliedFor(selected);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [touched, selected, selectedFit, appliedFor, heldSize]);
  // Open-only caps by the entry books alone, so an untouched default re-derives
  // when the mode flips (a touched size is the trader's, and stays).
  useEffect(() => {
    setAppliedFor(null);
  }, [mode]);
  const setSize = (v: string) => {
    setTouched(true);
    setSizeStr(v);
  };
  const parsedSize = Number(sizeStr);
  const sizeOk = Number.isFinite(parsedSize) && parsedSize > 0;
  // The box holds six decimals, so a size that reads as the whole position IS
  // the whole: 0.359876 of a 0.3598764 hold left 0.0000004 on the old date.
  const size = !sizeOk ? 0 : parsedSize >= heldSize || fmtSize(parsedSize) === fmtSize(heldSize) ? heldSize : parsedSize;
  // The slider re-simulates on every step; the options only see a size that
  // has stood still for a beat, so a drag is one quote, not forty.
  const simSize = useDebounced(size, 250);
  /**
   * The perp margin BEHIND THE SLICE being rolled, not the whole pair's.
   * The option's APR is carry on the rolled size over the capital that
   * size ties up; charging the full perp margin against a half-size roll
   * halved the rate as the slider came down — the carry shrank, the
   * denominator did not (his catch 2026-09-17).
   */
  const perpImUsd = heldSize > 0 ? pairPerpImUsd * (simSize / heldSize) : 0;
  const pct = heldSize > 0 ? Math.round((size / heldSize) * 100) : 0;
  const sizeLabel = openOnly ? t('assetCard.roll.sizeToOpen') : t('assetCard.roll.sizeToRoll');
  const litShare: RollShare | null =
    sizeOk && sizeStr.trim() !== '' ? (ROLL_SHARES.find((share) => Number(fmtSize(heldSize * (Number(share) / 100))) === parsedSize) ?? null) : null;

  /**
   * Each batch's tolerance FOLLOWS THE SIZE: the seed while the size fills
   * inside it, wider when the size needs it and the venue's rate band still
   * allows the bound (`planBatch`). Slippage is therefore never something
   * the trader is warned about here — it is set for them, and carried into
   * the review. What no tolerance can fix (the book does not hold the size,
   * or holds it only past the venue's max rate deviation) is the warning
   * below (his call 2026-09-22).
   */
  const plansFor = (t: RollTarget, forSize: number) => {
    const q = legsBy[t.maturity] ? rollQuoteInUnits(pair, t, legsBy[t.maturity]) : undefined;
    return {
      exit: q ? planBatch(q.exit, forSize, exitSlippageApr, capApr) : null,
      entry: q ? planBatch(q.entry, forSize, entrySeedFor(t), capApr) : null,
    };
  };
  const plans = target !== null ? plansFor(target, size) : null;
  // Open-only sends no exit batch, so only the entry's limit bounds the size.
  const sizeLimits = openOnly
    ? [plans?.entry?.limit ?? null]
    : [plans?.exit?.limit ?? null, plans?.entry?.limit ?? null];
  const sizeLimit: BatchLimit | null =
    sizeLimits.filter((l): l is BatchLimit => l !== null).sort((a, b) => a.maxSize - b.maxSize)[0] ?? null;
  const maxRoll = maxRollSize(sizeLimits);

  const seedKey = `${mode}:${selected}:${simSize}`;
  const seedPlans = target !== null ? plansFor(target, simSize) : null;
  const pctOf = (apr: number | undefined) => (apr === undefined ? undefined : +(apr * 100).toFixed(2));
  const liveExitSeed = pctOf(seedPlans?.exit?.toleranceApr);
  const liveEntrySeed = pctOf(seedPlans?.entry?.toleranceApr);
  const [frozenSeeds, setFrozenSeeds] = useState<{ key: string; exit?: number; entry?: number } | null>(null);
  useEffect(() => {
    setFrozenSeeds((prev) => {
      if (prev?.key !== seedKey) return { key: seedKey, exit: liveExitSeed, entry: liveEntrySeed };
      const exit = prev.exit ?? liveExitSeed;
      const entry = prev.entry ?? liveEntrySeed;
      return exit === prev.exit && entry === prev.entry ? prev : { key: seedKey, exit, entry };
    });
  }, [seedKey, liveExitSeed, liveEntrySeed]);
  const seeds = frozenSeeds?.key === seedKey ? frozenSeeds : null;

  const [busy, setBusyState] = useState(false);
  const setBusy = (b: boolean) => {
    if (b) onSending?.();
    setBusyState(b);
  };
  const [sent, setSent] = useState(false);

  /**
   * Two steps: choose (mode, size, maturity), then review and confirm. All of
   * it on one page read as too much at once (his call 2026-12-02). The review
   * reads its mode, size and maturity ONLY from this snapshot, taken when the
   * trader moves on — never the pick's live state, whose defaults and
   * maturity list keep moving — so it shows exactly what was chosen, and Back
   * returns to the pick as it was. Max slippage is the review's own editor
   * (his call 2026-12-07), seeded from the tolerance the pick settled on for
   * this size, also frozen here.
   */
  const [plan, setPlan] = useState<{
    openOnly: boolean;
    target: RollTarget;
    size: number;
    exitSeedPct?: number;
    entrySeedPct?: number;
  } | null>(null);
  const step: 'pick' | 'review' = plan ? 'review' : 'pick';
  const toReview = () => {
    if (target === null || !(simSize > 0) || size !== simSize || seeds === null) return;
    // The trader took this size: no late default may move it on return.
    setTouched(true);
    setPicked(target.maturity);
    setPlan({ openOnly, target, size: simSize, exitSeedPct: seeds.exit, entrySeedPct: seeds.entry });
  };
  const planPerpImUsd = plan && heldSize > 0 ? pairPerpImUsd * (plan.size / heldSize) : 0;

  return (
    <Modal
      title={t('assetCard.roll.title')}
      aside={
        <StepStrip
          items={[
            { label: t('assetCard.roll.stepChoose'), done: step === 'review', active: step === 'pick' },
            { label: t('assetCard.roll.stepConfirm'), done: sent, active: step === 'review' && !sent },
          ]}
        />
      }
      onClose={onClose}
      locked={busy}
      roomy
      widthClass="w-[700px] max-w-[calc(100vw-32px)]"
    >
      <div className="flex flex-col gap-4">
        {step === 'pick' && (
          <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4">
            {picker}
            <div className="order-stack">
              <SegmentedToggle<'reopen' | 'openOnly'>
                className="seg-info"
                fill
                ariaLabel={t('assetCard.roll.modeAria')}
                value={mode}
                onChange={setMode}
                options={[
                  { value: 'reopen', label: t('assetCard.roll.modeReopen') },
                  {
                    value: 'openOnly',
                    label: (
                      <HoverCard
                        wrapsControl
                        widthPx={320}
                        label={<span className="underline decoration-dotted underline-offset-4">{t('assetCard.roll.modeOpenOnly')}</span>}
                      >
                        <span className="flex flex-col gap-1 text-xs leading-snug">
                          <span>{t('assetCard.roll.modeOpenOnlyHedge')}</span>
                          <span>{t('assetCard.roll.modeOpenOnlyOld', { date: fmtDateLocal(soonest) })}</span>
                        </span>
                      </HoverCard>
                    ),
                  },
                ]}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <span className={microLabelClass}>{sizeLabel}</span>
              <AmountPresets<RollShare>
                value={sizeStr}
                onChange={setSize}
                inputLabel={`${sizeLabel} (${collateral})`}
                suffix={t('assetCard.roll.sizeSuffix', { coin: collateral, pct })}
                bad={sizeStr !== '' && !sizeOk}
                boxClassName="w-48"
                presetsLabel={t('assetCard.roll.shareShortcuts')}
                preset={litShare}
                onPreset={(share) => setSize(fmtSize(heldSize * (Number(share) / 100)))}
                presets={ROLL_SHARES.map((share) => ({ value: share, label: `${share}%` }))}
                custom={{
                  label: t('accounts.deleverTab.custom'),
                  unit: '%',
                  inputLabel: t('accounts.deleverTab.customPctAria'),
                  max: 100,
                  onApply: (share) => setSize(fmtSize(heldSize * (share / 100))),
                }}
              />
            </div>

            {targets.length === 0 ? (
              <div className="rounded border border-dashed border-ink-700 px-3 py-4 text-center text-xs text-ink-500">
                {ctx.isLoading ? t('assetCard.roll.loadingMaturities') : t('assetCard.roll.noTarget')}
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                <div className={`${ROLL_OPTION_GRID} pr-3 ${microLabelClass}`}>
                  <span>{t('assetCard.roll.rollInto')}</span>
                  <span className="text-right">
                    <HoverCard label={t('assetCard.roll.fixedApr')} widthPx={260}>
                      {t('assetCard.roll.fixedAprHint')}
                    </HoverCard>
                  </span>
                  <span className="text-right">
                    <HoverCard label={t('assetCard.roll.estProfit')} widthPx={260}>
                      {openOnly ? t('assetCard.option.earnOpenTitle') : t('assetCard.option.earnRollTitle')}
                    </HoverCard>
                  </span>
                  <span className="text-right">
                    <HoverCard label={t('pairTicket.borosBits.totalCost')} widthPx={280}>
                      {t('assetCard.option.costTitle')}
                    </HoverCard>
                  </span>
                </div>
                <div className="flex flex-col gap-1.5" role="radiogroup" aria-label={t('assetCard.roll.rollInto')}>
                  {targets.map((tg) => (
                    <RollOption
                      key={tg.maturity}
                      target={tg}
                      base={base}
                      pair={pair}
                      yuLegs={yuLegs}
                      size={simSize}
                      perpImUsd={perpImUsd}
                      address={address}
                      exitSlippageApr={plansFor(tg, simSize).exit?.toleranceApr ?? exitSlippageApr}
                      entrySlippageApr={plansFor(tg, simSize).entry?.toleranceApr ?? entrySeedFor(tg)}
                      nowSec={nowSec}
                      rates={rollRates}
                      openOnly={openOnly}
                      selected={selected === tg.maturity}
                      onSelect={() => setPicked(tg.maturity)}
                      onLegs={(q) => setLegsBy((prev) => (prev[tg.maturity]?.key === q.key ? prev : { ...prev, [tg.maturity]: q }))}
                    />
                  ))}
                </div>
              </div>
            )}

            {sizeLimit !== null && maxRoll !== null && (
              <p role="alert" className="alert-amber text-[11.5px] leading-relaxed text-amber-100">
                {sizeLimit.kind === 'liquidity'
                  ? t('assetCard.roll.tooBigLiquidity', { market: sizeLimit.marketName })
                  : t('assetCard.roll.tooBigRate', { market: sizeLimit.marketName })}{' '}
                {t(openOnly ? 'assetCard.roll.mostOpens' : 'assetCard.roll.mostRolls', { qty: fmtTokenQty(maxRoll, collateral) })}{' '}
                <button type="button" className="btn-link" onClick={() => setSize(fmtSize(suggestedRollSize(maxRoll, heldSize)))}>
                  {t(openOnly ? 'assetCard.roll.openInstead' : 'assetCard.roll.rollInstead', { qty: exactQty(suggestedRollSize(maxRoll, heldSize), collateral) })}
                </button>
              </p>
            )}

          </fieldset>
        )}
        {step === 'pick' ? (
          // Not the confirm: it opens the review, where the order is checked
          // and held. None while there is no later maturity to roll into.
          targets.length === 0 ? null : (
          <button
            type="button"
            className="btn-primary w-full"
            disabled={target === null || !(simSize > 0) || size !== simSize || seeds === null || address === null || !ctx.data}
            title={openOnly ? t('assetCard.roll.reviewOpenTitle') : t('assetCard.roll.reviewRollTitle')}
            onClick={toReview}
          >
            {openOnly ? t('assetCard.roll.openNewMaturity') : t('assetCard.actions.rollOver')}
            <ArrowRight size={14} aria-hidden />
          </button>
          )
        ) : plan !== null && address !== null && ctx.data ? (
          plan.openOnly ? (
            <OpenOnlyReview
              pair={pair}
              base={base}
              yuLegs={yuLegs}
              target={plan.target}
              size={plan.size}
              collateral={collateral}
              address={address}
              nowSec={nowSec}
              perpImUsd={planPerpImUsd}
              rates={rollRates}
              markets={markets ?? []}
              entrySeedPct={plan.entrySeedPct}
              onBusy={setBusy}
              onResult={setSent}
              onBack={() => setPlan(null)}
              onClose={onClose}
            />
          ) : (
            <RollReview
              pair={pair}
              yuLegs={yuLegs}
              target={plan.target}
              size={plan.size}
              collateral={collateral}
              address={address}
              ctx={ctx.data}
              oldMaturity={soonest}
              nowSec={nowSec}
              perpImUsd={planPerpImUsd}
              rates={rollRates}
              exitSeedPct={plan.exitSeedPct}
              entrySeedPct={plan.entrySeedPct}
              onBusy={setBusy}
              onResult={setSent}
              onBack={() => setPlan(null)}
              onClose={onClose}
            />
          )
        ) : null}
      </div>
    </Modal>
  );
}

/** One side of a roll (its two legs) as the venue reported them, coloured by
 * the roll's single all-or-nothing verdict — a roll fills whole or not at all,
 * so both sides share one status rather than each carrying its own. */
function withoutRollStep(message: string): string {
  for (const word of ['exit', 'reEntry'] as const) {
    const prefix = t('errors.rollStep', { stepWord: t(`errors.word.${word}`), inner: '' });
    if (message.startsWith(prefix)) return message.slice(prefix.length);
  }
  return message;
}

interface RollLegSection {
  label: string;
  legs: BorosLegFill[];
  /** The market each fill traded. A spread is one position, so "Leg A" would
   * name a second leg that does not exist. */
  nameOf?: (marketId: number) => string | null;
}

const legFilled = (fill: BorosLegFill): boolean => fill.failure === null && fill.filledSize > 0;

const legsCount = (legs: BorosLegFill[]): string => t('assetCard.review.legsCount', { ok: legs.filter(legFilled).length, total: legs.length });

function RollLegReport({ sections, collateral }: { sections: RollLegSection[]; collateral: string }) {
  const [open, setOpen] = useState(false);
  return (
    <FoldRow label={t('assetCard.review.legs')} summary={null} open={open} onToggle={() => setOpen((v) => !v)}>
      {sections.map(({ label, legs, nameOf }) => (
        <div key={label}>
          <span className="text-[12px] font-semibold text-ink-100">{label}</span>
          <div className="mt-1.5 flex flex-col gap-0.5 text-[11px] text-ink-300">
            {legs.map((fill, i) => (
              <LegFillLine key={fill.marketId} label={nameOf?.(fill.marketId) ?? t('assetCard.legLetterLabel', { letter: legLetter(i) })} fill={fill} collateral={collateral} />
            ))}
          </div>
        </div>
      ))}
    </FoldRow>
  );
}

/** One batch's tolerance, as the review page holds it: the typed percent,
 * whether it is usable, and whether its editor is open. */
interface BatchSlip {
  str: string;
  onChange: (v: string) => void;
  invalid: boolean;
  open: boolean;
  onToggle: () => void;
  /** The batch's per-leg tolerance as an APR fraction. */
  apr: number;
}

/**
 * The review page: both batches priced at the chosen tolerance, the margin
 * check, the blockers, and the roll itself — a THIN adapter over the server's
 * atomic roll (see src/core/boros/rollover.ts).
 *
 * The four legs — close both, open both — go out as ONE all-or-nothing batch:
 * either every leg fills or nothing changes. The old flow sent the exit, then
 * the entry sized to what the exit filled, which left the perps' rate side
 * naked whenever the entry failed after a good exit; and each leg was IOC, so
 * the two could fill to different sizes. Under the atomic batch (every leg
 * FOK, the whole thing reverting on any failure) that window is gone, so the
 * page has one gate, one confirm, and one of three verdicts to read back:
 * rolled in full, nothing traded, or unconfirmed.
 */
function RollReview({
  pair,
  yuLegs,
  target,
  size,
  collateral,
  address,
  ctx,
  oldMaturity,
  nowSec,
  perpImUsd,
  rates,
  exitSeedPct,
  entrySeedPct,
  onBusy,
  onResult,
  onBack,
  onClose,
}: {
  pair: PairEstimate;
  yuLegs: PairLegDetail[];
  target: RollTarget;
  size: number;
  collateral: string;
  address: string;
  ctx: BorosPairContext;
  oldMaturity: number;
  nowSec: number;
  perpImUsd: number;
  rates: RollRateInputs;
  /** The tolerance the pick page settled on for each batch at this size, in
   * % APR — wider than the per-market seed when the size needed it. Absent
   * (no ladder quoted yet) falls back to the seed. */
  exitSeedPct?: number;
  entrySeedPct?: number;
  onBusy: (busy: boolean) => void;
  onResult: (shown: boolean) => void;
  /** Back to choosing the mode, size and maturity. */
  onBack: () => void;
  onClose: () => void;
}) {
  const agent = useBorosAgent();
  const { canTrade, loginLabel } = useActiveWallet();
  const executeRoll = useExecuteBorosRoll();
  const track = useTrackSubmit();
  // ---- tolerance --------------------------------------------------------
  /**
   * One tolerance PER BATCH, in % APR as the ticket takes it: the old legs'
   * books and the new legs' books are different books, and a thin one on
   * either side should not force the other wider. Invalid (empty, zero, over
   * the cap) blocks the confirm rather than falling back to a bound the
   * trader did not choose.
   *
   * ⚠ Seeded THE SAME WAY as the ticket and the close form (`seedFor` there):
   * half each market's own max rate deviation, floored to one significant
   * figure. The server's flat `defaultSlippageApr` was 0.25% whatever the
   * market, which on a normal book is tighter than the fill and tripped
   * "slippage past the bound" on rolls that were perfectly fine — the other
   * forms never had that problem because they seed per market (his catch
   * 2026-09-18).
   */
  const seedFor = (ids: number[]): number => seedSlipPctFor([...ctx.markets, ...(ctx.spreadMarkets ?? [])], ids);
  const useSlip = (seedPct: number): BatchSlip => {
    const [edited, onChange] = useState<string | null>(null);
    const [open, setOpen] = useState(false);
    const str = edited ?? String(seedPct);
    const n = Number(str);
    const invalid = str.trim() === '' || !Number.isFinite(n) || n <= 0 || n > ROLL_MAX_SLIP_PCT;
    return { str, onChange, invalid, open, onToggle: () => setOpen((v) => !v), apr: invalid ? seedPct / 100 : n / 100 };
  };
  // Each batch from ITS OWN two markets: the exit closes the old maturity,
  // the re-entry opens the new one.
  const exitSlip = useSlip(exitSeedPct ?? seedFor(yuLegs.map((l) => l.marketId).filter((id): id is number => id !== undefined)));
  const entrySlip = useSlip(entrySeedPct ?? seedFor(targetMarketIds(target)));
  const slipInvalid = exitSlip.invalid || entrySlip.invalid;

  // ---- the one roll request ---------------------------------------------
  /**
   * ONE request for the whole roll. Closing reverses each held leg (a LONG is
   * closed by selling); re-opening takes the same sides at the new maturity.
   * The exit is a close, acknowledged by construction — a roll IS closing
   * these legs. The entry needs the trader's tick when a new market already
   * holds the other side, from another pair: Boros nets the two, so the roll
   * reduces or flips that position.
   */
  const rollExitLegs = exitLegBodies({ pair, slippageApr: exitSlip.apr, size });
  const rollEntryLegs = entryLegBodies({ target, pair, slippageApr: entrySlip.apr, size });
  const acked = useAcknowledgement(rollEntryLegs);
  const rollReq: BorosRollRequest | null =
    rollExitLegs !== null
      ? { address, exit: { legs: rollExitLegs }, entry: { legs: rollEntryLegs }, opposingAcknowledged: acked.checked }
      : null;
  /** A spread prints its terminal name in the tick, as in the ticket. */
  const nameOf = (id: number): string | null => {
    const m = [...ctx.markets, ...(ctx.spreadMarkets ?? [])].find((x) => x.marketId === id);
    return m ? marketName(m) : null;
  };
  // The report page reads the execute response, not the quote — so once the
  // roll has been sent the poll stops rather than re-pricing a closed pair.
  const [out, setOut] = useState<{ payload: BorosRollExecuteResponse } | { error: string; refused: boolean } | null>(null);
  useEffect(() => onResult(out !== null), [out, onResult]);
  const roll = useBorosRollSimulation(rollReq, rollReq !== null && out === null, ROLL_POLL_MS);
  const exitSim = roll.data?.exit.simulation ?? null;
  const entrySim = roll.data?.entry.simulation ?? null;
  const figures = rollFigures({
    entrySim: entrySim ?? undefined,
    exitSim: exitSim ?? undefined,
    size,
    perpImUsd,
    maturity: target.maturity,
    heldLegs: yuLegs,
    nowSec,
    rates,
  });
  const fixedApr = figures.netRate;
  const ackShown = roll.data?.entry.gate.requiresAcknowledgement === true;
  const pending = roll.isPending;

  // ---- margin (the venue's) -----------------------------------------------
  /**
   * The VENUE previews the whole batch — closes first, then the opens on the
   * margin those closes free — so the figures here are what the roll is
   * actually judged on, not an estimate. A shortfall is a blocker (the
   * venue refuses the batch), surfaced in `gate.blockers` as `venue-refused`.
   */
  const margin = roll.data?.gate.margin ?? null;
  const marginNeed = margin?.need ?? null;
  const availableBefore = margin?.availableBefore ?? null;
  const availableAfter = margin?.availableAfter ?? null;
  // A refused batch has no after — but the venue still reports the account
  // between the closes and the opens, which is what the opens were judged on.
  const availableAfterExit = margin?.availableAfterExit ?? null;
  const marginShort = margin?.shortfall ?? 0;
  /** Deposit the new legs still need for the suggested liquidation rate,
   * after the margin the roll leaves free; null on an older server. */
  const suggestedTopUp = margin?.suggestedTopUp ?? null;
  const price = coinPrice(collateral, exitSim?.collateralPriceUsd ?? entrySim?.collateralPriceUsd);

  // ---- blockers ---------------------------------------------------------
  /**
   * The server's gate is the whole margin / eligibility / acknowledgement
   * verdict — already prefixed "Exit:"/"Re-entry:" and with the entry's stale
   * margin blockers replaced by `gate.margin`. Everything added here is
   * CLIENT-ONLY UX the server cannot know: a tolerance typed out of range, a
   * quote that failed, is missing, or has aged out, and an expired agent key.
   */
  const now = useNow(1_000);
  const ageOf = (at: number) => (at > 0 ? Math.max(0, now - at) : Number.POSITIVE_INFINITY);
  const stale = ageOf(roll.dataUpdatedAt) > ROLL_QUOTE_MAX_AGE_MS;
  const blockers: BorosRollBlocker[] = [
    ...(roll.data?.gate.blockers ?? []),
    ...(slipInvalid
      ? [{ code: 'slippage-out-of-range', message: t('assetCard.review.slipOutOfRange', { max: ROLL_MAX_SLIP_PCT }) }]
      : []),
    ...(roll.isError ? [{ code: 'quote-failed', message: t('assetCard.review.quoteFailed') }] : []),
    ...(!roll.data
      ? [{ code: 'no-quote', message: t('assetCard.review.noQuote') }]
      : stale
        ? [{ code: 'stale-simulation', message: t('assetCard.review.stale') }]
        : []),
    ...(agent.data?.expired
      ? [{ code: 'agent-expired', message: t('assetCard.review.agentExpired') }]
      : []),
  ];

  // ---- execution --------------------------------------------------------
  const [busy, setBusyState] = useState(false);
  const setBusy = (b: boolean) => {
    setBusyState(b);
    onBusy(b);
  };
  /**
   * Four ids minted ONCE and reused for every retry — that is the whole
   * contract of the server's replay memo: a lost response is answered from it
   * with the SAME ids, and a roll the venue refused is dropped from it so the
   * same ids execute again. Re-minting on a retry would defeat both, so `run`
   * never touches them.
   */
  const ids = useRef<Record<BorosRollLegKey, string>>({});
  if (rollReq !== null) {
    for (const [step, legs] of [['exit', rollReq.exit.legs], ['entry', rollReq.entry.legs]] as const) {
      for (const l of legs) ids.current[`${step}:${l.marketId}`] ??= `${step === 'exit' ? 'x' : 'e'}-${uuid()}`;
    }
  }
  const rollIds = (req: BorosRollRequest): Record<BorosRollLegKey, string> =>
    Object.fromEntries(
      [...req.exit.legs.map((l) => `exit:${l.marketId}`), ...req.entry.legs.map((l) => `entry:${l.marketId}`)].map((k) => [k, ids.current[k]]),
    );
  const canConfirm = rollReq !== null && blockers.length === 0 && !busy && out === null && canTrade;

  const run = async () => {
    if (!rollReq) return;
    track(() => ({
      action: 'roll',
      button: 'boros-roll',
      coin: entrySim?.legs[0]?.base ?? exitSim?.legs[0]?.base ?? null,
      legs: [...borosSimLegs(exitSim, yuLegs[0]?.maturity), ...borosSimLegs(entrySim, target.maturity)],
      shown: {
        size: [size, 'coin'],
        netApr: [figures.netRate, 'apr'],
        spreadApr: [figures.spreadApr, 'apr'],
        netByMaturityUsd: [figures.netByMaturityUsd, 'usd'],
        grossByMaturityUsd: [figures.grossByMaturityUsd, 'usd'],
        totalCostUsd: [figures.totalCostUsd, 'usd'],
        allCostUsd: [figures.allCostUsd, 'usd'],
        exitCostUsd: [figures.exitCostUsd, 'usd'],
        entryCostUsd: [figures.entryCostUsd, 'usd'],
        exitPnlUsd: [figures.exitPnlUsd, 'usd'],
        capitalUsd: [figures.capitalUsd, 'usd'],
        newBorosImUsd: [figures.newBorosImUsd, 'usd'],
        exitSlippageApr: [exitSim?.slippageApr, 'apr'],
        entrySlippageApr: [entrySim?.slippageApr, 'apr'],
        // The Max each batch shows: the per-leg bound times the legs it sends.
        exitToleranceApr: [exitSlip.apr * Math.max(1, rollExitLegs?.length ?? 0), 'apr'],
        entryToleranceApr: [entrySlip.apr * Math.max(1, rollEntryLegs.length), 'apr'],
        marginFreed: [exitSim?.marginReleasedTotal, 'coin'],
        entryLiquidationApr: [entrySim?.legs.find((l) => l.sizing.deltaSize !== 0)?.liquidationApr, 'apr'],
        marginNeed: [marginNeed, 'coin'],
        availableBefore: [availableBefore, 'coin'],
        availableAfterExit: [availableAfterExit, 'coin'],
        availableAfter: [availableAfter, 'coin'],
        marginShort: [marginShort, 'coin'],
        openFees: [margin?.openFees ?? null, 'coin'],
        suggestedTopUp: [suggestedTopUp, 'coin'],
        collateralPriceUsd: [price.usdPerCoin, 'usd'],
      },
      options: { acknowledged: ackShown ? acked.checked : undefined },
      warnings: (roll.data?.gate.warnings ?? []).map(localizeServerText),
    }));
    setBusy(true);
    setOut(null);
    try {
      const payload = await executeRoll.mutateAsync({ ...rollReq, clientOrderIds: rollIds(rollReq) });
      setOut({ payload });
    } catch (e) {
      setOut({ error: e instanceof Error ? e.message : String(e), refused: e instanceof ApiError && e.httpStatus === 409 });
    } finally {
      setBusy(false);
    }
  };

  if (out !== null) {
    // The roll has been sent (or the request threw): the four legs and one
    // status line are the whole screen.
    const payload = 'payload' in out ? out.payload : null;
    const result = payload?.result ?? null;
    const status = result?.status ?? null;
    /** The market a named leg trades, from the priced legs by key. */
    const legMarketName = (key: BorosRollLegKey): string | null => {
      if (!payload) return null;
      const [step, id] = key.split(':');
      const sim = step === 'exit' ? payload.exit.simulation : payload.entry.simulation;
      return sim.legs.find((l) => l.marketId === Number(id))?.marketName ?? null;
    };
    const reason = result?.reason ?? null;
    const namedMarket = reason?.leg != null ? legMarketName(reason.leg) : null;
    const refusedText = reason ? (namedMarket ? `${namedMarket}: ${localizeServerText(reason.message)}` : localizeServerText(reason.message)) : '';
    const canRetry = 'error' in out || status === 'refused';
    const canEdit = status === 'refused' || ('error' in out && out.refused);
    const fillsOf = (prefix: string): BorosLegFill[] => (result ? Object.entries(result.legs).filter(([k]) => k.startsWith(prefix)).map(([, l]) => l) : []);
    const exitFills = fillsOf('exit:');
    const entryFills = fillsOf('entry:');
    const rolled = status === 'rolled' && result !== null;
    return (
      <div className="flex flex-col gap-2">
        {rolled && <RunDoneHead />}
        {status === 'rolled' && result && (
          <ResultBox
            tone="done"
            title={t('assetCard.review.rolled', { qty: exactQty(result.rolledSize, collateral), date: fmtDateLocal(target.maturity) })}
            rows={[
              { label: t('assetCard.review.stepOn', { step: t('assetCard.roll.exit'), date: fmtDateLocal(oldMaturity) }), value: legsCount(exitFills) },
              { label: t('assetCard.review.stepOn', { step: t('assetCard.roll.reentry'), date: fmtDateLocal(target.maturity) }), value: legsCount(entryFills) },
            ]}
          />
        )}
        {status === 'refused' && <ResultBox tone="part" title={t('assetCard.review.nothingTraded', { reason: refusedText })} />}
        {status === 'unknown' && <ResultBox tone="stop" title={t('assetCard.review.unknown')} />}
        {'error' in out && <StopBox title={t('assetCard.review.notSent')} lines={[withoutRollStep(out.error)]} />}
        {result && (
          <RollLegReport
            sections={[
              { label: t('assetCard.roll.exit'), legs: exitFills, nameOf: (id) => legMarketName(`exit:${id}`) },
              { label: t('assetCard.roll.reentry'), legs: entryFills, nameOf: (id) => legMarketName(`entry:${id}`) },
            ]}
            collateral={collateral}
          />
        )}
        {payload?.replayed && (
          <p className="text-[11px] text-ink-400" role="status">
            {t('assetCard.replayed')}
          </p>
        )}
        {rolled && <RunDoneActions onExit={onClose} />}
        {(canEdit || canRetry) && (
          <div className="mt-2 flex items-center gap-2">
            {canEdit && (
              <button type="button" className="btn flex-1" onClick={() => setOut(null)} disabled={busy}>
                {t('common.back')}
              </button>
            )}
            {canRetry && (
              <HoldToConfirmButton tone="cyan" compact className="flex-1" disabled={busy} onConfirm={run} title={t('assetCard.review.retryTitle')}>
                {t('common.retry')}
              </HoldToConfirmButton>
            )}
          </div>
        )}
      </div>
    );
  }

  const blank = <span className="text-ink-500">{pending ? '…' : '—'}</span>;
  const fundWaiting = pending || roll.isPlaceholderData || roll.isError || stale;
  const fundShort =
    (availableAfter !== null && availableAfter < 0) ||
    marginShort > 0 ||
    margin?.marginRefused === true ||
    (roll.data?.gate.blockers ?? []).some((b) => b.code === 'cross-short-margin' || b.code === 'isolated-short-margin');
  const canFund: boolean | null = fundWaiting ? null : fundShort ? false : availableAfter === null || margin === null ? null : true;
  const fundGap = Math.max(marginShort, availableAfter !== null && availableAfter < 0 ? -availableAfter : 0);
  const fundFrom = availableBefore ?? availableAfterExit;
  const rollFees = margin?.openFees ?? 0;
  const fundTo = availableAfter ?? availableAfterExit;
  const shownQty = (n: number): number => Number(sig(n));
  /** Short, yet the rounded rows would add up to enough: show every decimal. */
  const roundsToEnough = fundGap > 0 && marginNeed !== null && fundTo !== null && shownQty(marginNeed) + shownQty(rollFees) <= shownQty(fundTo);
  const marginText = (n: number): string => fundAmountText(n, price, false, roundsToEnough);
  /** The one shortfall sentence; the blocker box then leaves margin out. */
  const shortText =
    canFund === false
      ? fundGap > 0
        ? t('assetCard.review.short', { qty: fundAmountText(fundGap, { coin: collateral, usdPerCoin: null }, true) })
        : t('assetCard.review.shortNoQty')
      : null;
  const exitBatch: RollBatch = {
    slip: exitSlip,
    legCount: rollExitLegs?.length ?? 0,
    slipAria: t('assetCard.batch.slipAria', { label: t('assetCard.roll.exit') }),
    slipHint: t('assetCard.batch.slipHint'),
  };
  const entryBatch: RollBatch = {
    slip: entrySlip,
    legCount: rollEntryLegs.length,
    slipAria: t('assetCard.batch.slipAria', { label: t('assetCard.roll.reentry') }),
    slipHint: t('assetCard.batch.slipHint'),
  };
  const exitPnl = exitPnlOf(exitSim, yuLegs, nowSec);
  const px = exitSim?.collateralPriceUsd ?? entrySim?.collateralPriceUsd ?? null;
  const usdOfToken = (n: number): string => (px !== null && px > 0 ? fmtUsd(n * px) : fmtTokenQty(n, collateral));
  const cardAge = { dataUpdatedAt: roll.dataUpdatedAt, estimating: roll.isPlaceholderData, isError: roll.isError };
  const cancelLine = (roll.data?.cancelOrdersOn.length ?? 0) > 0 && (
    <EstimateRow
      label={t('assetCard.roll.openOrders', { date: fmtDateLocal(oldMaturity) })}
      value={size < pairRollGeometry(pair).heldSize ? t('assetCard.roll.cancelledPart') : t('assetCard.roll.cancelled')}
    />
  );

  return (
    <div className="flex flex-col gap-3">
      {roll.isError && <QueryError title={t('assetCard.review.quoteFailed')} error={roll.error} onRetry={() => roll.refetch()} />}
      <ReviewSummary
        rate={fixedApr}
        days={daysToMaturity(target.maturity, nowSec)}
        sub={t('assetCard.review.netOfFees')}
        pending={pending}
        size={size}
        collateral={collateral}
        profitUsd={figures.netByMaturityUsd}
        todayUsd={figures.totalCostUsd !== null ? -figures.totalCostUsd : null}
        todayParts={[
          { label: t('assetCard.review.exitFee'), usd: figures.exitCostUsd },
          { label: t('assetCard.review.entryFee'), usd: figures.entryCostUsd },
        ]}
        perpExitUsd={figures.perpExitUsd}
      />

      {/* 1 then 2: the order the venue runs the batch in — what closing
          realises beside what re-opening locks. */}
      <div className={microLabelClass}>{t('assetCard.review.howExecutes')}</div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 [&>*]:min-w-0">
        <BatchCard step={1} label={t('assetCard.roll.exit')} date={oldMaturity} {...cardAge}>
          {exitSim ? (
            <>
              <EstimateRow
                label={
                  <HoverCard label={t('assetCard.review.tradePnl')} widthPx={300}>
                    <span className="flex flex-col gap-1.5">
                      <span>{t('assetCard.roll.exitPnlHint')}</span>
                      {exitPnl.legs.length > 0 && (
                        <span className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1">
                          {exitPnl.legs.map((l) => (
                            <Fragment key={`${l.venue}-${l.side}`}>
                              <span>
                                {legVenueLabel(l.venue)} · {fmtPct(l.lockedApr)} → {l.execApr !== null ? fmtPct(l.execApr) : '—'}
                              </span>
                              <span className="num text-right">{l.pnl !== null ? usdOfToken(l.pnl) : '—'}</span>
                            </Fragment>
                          ))}
                        </span>
                      )}
                    </span>
                  </HoverCard>
                }
                value={figures.exitPnlUsd !== null ? <SignedNumber value={figures.exitPnlUsd} format={fmtUsd} /> : blank}
                strong
              />
              <BatchSlipLine batch={exitBatch} sim={exitSim} />
              <div className={CARD_RULE}>
                <PairCosts sim={exitSim} freeing />
                {cancelLine}
              </div>
              <div className={CARD_RULE}>
                <PositionAfterRows sim={exitSim} />
              </div>
              <BatchReasons sim={exitSim} />
            </>
          ) : (
            <BatchUnpriced pending={pending} batch={exitBatch} />
          )}
        </BatchCard>
        <BatchCard step={2} label={t('assetCard.roll.rollInto')} date={target.maturity} {...cardAge}>
          {entrySim ? (
            <EntryBatchBody sim={entrySim} batch={entryBatch} liqWarn={() => suggestedTopUp === null || suggestedTopUp > 0} />
          ) : (
            <BatchUnpriced pending={pending} batch={entryBatch} />
          )}
        </BatchCard>
      </div>

      <MarginCard step={3} ok={canFund} short={shortText}>
        <EstimateRow
          label={t('assetCard.review.requiredMargin')}
          sub={t('assetCard.review.forNewLegs')}
          title={t('assetCard.review.requiredTitle')}
          value={marginNeed !== null ? marginText(marginNeed) : blank}
          strong
        />
        {rollFees > 0 && <EstimateRow label={t('assetCard.review.openFees')} value={marginText(rollFees)} />}
        <EstimateRow
          label={t('assetCard.review.availableMargin')}
          sub={
            availableBefore !== null && availableAfter !== null
              ? t('assetCard.review.availSubAfter')
              : availableBefore !== null && availableAfterExit !== null
                ? t('assetCard.review.availSubExit')
                : undefined
          }
          title={
            availableBefore !== null && availableAfter !== null
              ? t('assetCard.review.availTitleAfter')
              : availableBefore !== null && availableAfterExit !== null
                ? t('assetCard.review.availTitleExit')
                : undefined
          }
          value={(() => {
            if (availableBefore !== null && fundTo !== null) {
              return (
                <BeforeAfter
                  before={sigGrouped(availableBefore)}
                  after={marginText(fundTo)}
                  tone={fundTo < 0 ? 'font-semibold text-guava' : 'font-semibold'}
                />
              );
            }
            return fundFrom !== null ? marginText(fundFrom) : blank;
          })()}
          strong
        />
        {suggestedTopUp !== null && suggestedTopUp > fundGap && (
          <EstimateRow
            label={
              <span className="text-amber-300">
                <HoverCard label={t('pairTicket.borosBits.suggestedTopUp')} widthPx={260}>
                  {t('pairTicket.borosBits.suggestedTopUpHint')}
                </HoverCard>
              </span>
            }
            value={<span className="text-amber-300">+{fundAmountText(suggestedTopUp, price, true)}</span>}
          />
        )}
      </MarginCard>

      <RollNotices
        blockers={blockers.filter(
          (b) =>
            b.code !== 'slippage-exceeds-max' &&
            !(b.code === 'slippage-out-of-range' && (!exitSlip.invalid || exitSlip.open) && (!entrySlip.invalid || entrySlip.open)) &&
            !(shortText !== null && isMarginBlocker(b)) &&
            !(roll.isFetching && QUOTE_WAIT_CODES.has(b.code)) &&
            !(ackShown && b.code === 'flip-unacknowledged') &&
            !(roll.isError && b.code === 'quote-failed'),
        )}
        warnings={(roll.data?.gate.warnings ?? []).map(localizeServerText)}
        ack={
          ackShown && entrySim ? (
            <OpposingAcknowledgement plain sim={entrySim} checked={acked.checked} onChange={acked.set} nameOf={nameOf} />
          ) : null
        }
      />

      <div className="mt-1 flex items-center gap-2">
        <button type="button" className="btn shrink-0" onClick={onBack} disabled={busy}>
          <ArrowLeft size={14} aria-hidden />
          {t('common.back')}
        </button>
        <div className="flex min-w-0 flex-1 flex-col">
          {loginLabel ? (
            <BorosLogInButton />
          ) : (
            <HoldToConfirmButton tone="cyan" className="w-full" disabled={!canConfirm} onConfirm={run} title={t('assetCard.review.holdTitle')}>
              {busy
                ? t('assetCard.review.rolling')
                : roll.isFetching && blockers.some((b) => QUOTE_WAIT_CODES.has(b.code))
                  ? t('common.refreshing')
                  : t('assetCard.actions.rollOver')}
            </HoldToConfirmButton>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * The open-only review: open the new maturity and LEAVE the old legs running.
 *
 * Deliberately NOT a branch of RollReview — there is no close here, so no exit
 * batch, no exit P&L, no roll memo. It is an ordinary pair OPEN at the new
 * maturity's two markets, taking the pair's own sides, priced and sent over the
 * same `/boros/pair` routes every other pair open uses. The perps then hedge
 * the new, later legs, and the old legs show as their own card with perps
 * missing until they mature; closing them sooner ends the overlap.
 */
function OpenOnlyReview({
  pair,
  base,
  yuLegs,
  target,
  size,
  collateral,
  address,
  nowSec,
  perpImUsd,
  rates,
  markets,
  entrySeedPct,
  onBusy,
  onResult,
  onBack,
  onClose,
}: {
  pair: PairEstimate;
  base: string;
  yuLegs: PairLegDetail[];
  target: RollTarget;
  size: number;
  collateral: string;
  address: string;
  nowSec: number;
  perpImUsd: number;
  rates: RollRateInputs;
  markets: ReadonlyArray<BorosPairMarketRow>;
  /** The tolerance the pick page settled on for the entry at this size, in %
   * APR — wider than the per-market seed when the size needed it. */
  entrySeedPct?: number;
  onBusy: (busy: boolean) => void;
  onResult: (shown: boolean) => void;
  /** Back to choosing the mode, size and maturity. */
  onBack: () => void;
  onClose: () => void;
}) {
  const agent = useBorosAgent();
  const flow = useTradeFlowOptional();
  const { canTrade, loginLabel } = useActiveWallet();
  const execute = useExecuteBorosPair();
  const track = useTrackSubmit();
  // One tolerance for the two entry legs — seeded as the pick page settled it,
  // editable here. Invalid (empty, zero, over the cap) blocks the confirm.
  const seedPct = entrySeedPct ?? seedSlipPctFor(markets, targetMarketIds(target));
  const [slipEdited, setSlipEdited] = useState<string | null>(null);
  const [slipOpen, setSlipOpen] = useState(false);
  const slipStr = slipEdited ?? String(seedPct);
  const slipN = Number(slipStr);
  const slipInvalid = slipStr.trim() === '' || !Number.isFinite(slipN) || slipN <= 0 || slipN > ROLL_MAX_SLIP_PCT;
  const slipApr = slipInvalid ? seedPct / 100 : slipN / 100;

  // The pair OPEN: the new maturity's two markets, each taking the pair's own
  // side — the same sides RollReview's re-entry opens.
  const openLegs = entryLegBodies({ target, pair, slippageApr: slipApr, size });
  const acked = useAcknowledgement(openLegs);
  const req: BorosPairRequest | null =
    size > 0 && yuLegs.length > 0 ? { address, intent: 'open', legs: openLegs, opposingAcknowledged: acked.checked } : null;

  // The report reads the execute response, not the quote — so once sent the
  // poll stops rather than re-pricing a position that is already open.
  const [out, setOut] = useState<{ payload: BorosPairExecuteResponse } | { error: string } | null>(null);
  useEffect(() => onResult(out !== null), [out, onResult]);
  const sim = useBorosPairSimulation(req, req !== null && out === null, { refetchInterval: ROLL_POLL_MS });
  const simulation = sim.data?.simulation ?? null;
  const figures = rollFigures({
    entrySim: simulation ?? undefined,
    exitSim: undefined,
    size,
    perpImUsd,
    maturity: target.maturity,
    heldLegs: yuLegs,
    nowSec,
    rates,
    keepOld: true,
  });
  const fixedApr = figures.netRate;
  const ackShown = sim.data?.gate.requiresAcknowledgement === true;
  /** Names a margin account when the new legs draw on more than one. */
  const nameOfAccount = (id: number | null): string =>
    id === null
      ? t('pairTicket.borosBits.crossAccount')
      : (sim.data?.simulation.legs.find((l) => l.marketId === id)?.marketName ?? '');

  const now = useNow(1_000);
  const stale = sim.dataUpdatedAt > 0 ? now - sim.dataUpdatedAt > ROLL_QUOTE_MAX_AGE_MS : true;
  const blockers: BorosPairBlocker[] = [
    ...(sim.data?.gate.blockers ?? []),
    ...(slipInvalid
      ? [{ code: 'slippage-out-of-range', message: t('assetCard.review.slipOutOfRange', { max: ROLL_MAX_SLIP_PCT }) }]
      : []),
    ...(sim.isError ? [{ code: 'quote-failed', message: t('assetCard.review.quoteFailedLegs') }] : []),
    ...(!sim.data
      ? [{ code: 'no-quote', message: t('assetCard.review.noQuote') }]
      : stale
        ? [{ code: 'stale-simulation', message: t('assetCard.review.stale') }]
        : []),
    ...(agent.data?.expired ? [{ code: 'agent-expired', message: t('assetCard.review.agentExpired') }] : []),
  ];

  const [busy, setBusyState] = useState(false);
  const setBusy = (b: boolean) => {
    setBusyState(b);
    onBusy(b);
  };
  // Two ids minted once and reused for every retry — a lost response replays
  // from the server's memo, a refusal executes again (as the pair ticket does).
  const ids = useRef<string[]>([]);
  const canConfirm = req !== null && blockers.length === 0 && !busy && out === null && canTrade;
  // Before `run`: a retry press runs it from the result screen, which returns early.
  const openFunding = simulation ? (sim.data?.gate.funding ?? null) : null;
  const openFees = simulation ? simulation.legs.reduce((sum, l) => sum + (l.takerFeeCost ?? 0) + (l.fillVsMarkCost ?? 0), 0) : null;

  const run = async () => {
    if (!req) return;
    track(() => ({
      action: 'open',
      button: 'boros-open',
      coin: simulation?.legs[0]?.base ?? null,
      legs: borosSimLegs(simulation, target.maturity),
      shown: {
        ...borosSimShown(simulation),
        size: [size, 'coin'],
        netApr: [figures.netRate, 'apr'],
        netByMaturityUsd: [figures.netByMaturityUsd, 'usd'],
        totalCostUsd: [figures.totalCostUsd, 'usd'],
        capitalUsd: [figures.capitalUsd, 'usd'],
        toleranceApr: [slipApr * Math.max(1, openLegs.length), 'apr'],
        openFees: [openFees, 'coin'],
        ...fundingShown(openFunding),
      },
      options: { acknowledged: ackShown ? acked.checked : undefined },
      warnings: (sim.data?.gate.warnings ?? []).map(localizeServerText),
    }));
    setBusy(true);
    setOut(null);
    try {
      const payload = await execute.mutateAsync({ ...req, legs: req.legs.map((l, i) => ({ ...l, clientOrderId: (ids.current[i] ??= `o${i}-${uuid()}`) })) });
      setOut({ payload });
    } catch (e) {
      setOut({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  if (out !== null) {
    const result = 'payload' in out ? out.payload.result : null;
    // Not after a partial fill: the server keeps that answer for these ids, so a
    // retry would replay it, and fresh ids would resend the full size.
    const retryable = 'error' in out || (result?.filledNothing ?? false);
    const rest = result?.partial && !result.filledNothing ? Math.max(0, size - result.hedgedSize) : 0;
    const restPx = simulation?.collateralPriceUsd ?? null;
    const openRest =
      flow && rest > 0 && (pair.unit === 'base' || restPx !== null)
        ? () => {
            flow.prefillBorosOpen({
              base,
              longVenue: pair.longVenue,
              shortVenue: pair.shortVenue,
              maturity: target.maturity,
              size: pair.unit === 'usd' ? rest : rest * (restPx ?? 0),
              sizeBase: pair.unit === 'base' ? rest : undefined,
            });
            flow.openRail();
            onClose();
          }
        : null;
    const opened = result !== null && !result.filledNothing && !result.partial;
    return (
      <div className="flex flex-col gap-2">
        {opened && <RunDoneHead />}
        {result && !result.filledNothing && !result.partial && (
          <ResultBox
            tone="done"
            title={t('assetCard.openOnly.opened', { qty: exactQty(result.hedgedSize, collateral), date: fmtDateLocal(target.maturity) })}
            lines={[t('assetCard.openOnly.openedNote', { old: fmtDateLocal(pair.soonestMaturitySec) })]}
            rows={[{ label: t('assetCard.openOnly.newLegs'), value: legsCount(result.legs) }]}
          />
        )}
        {result?.partial && !result.filledNothing && (
          <ResultBox
            tone="part"
            title={t('assetCard.openOnly.partial', { qty: exactQty(result.hedgedSize, collateral) })}
            rows={[{ label: t('assetCard.openOnly.newLegs'), value: legsCount(result.legs) }]}
          />
        )}
        {openRest && (
          <button type="button" className="btn-link self-start text-[12px]" onClick={openRest}>
            {t('assetCard.openOnly.openRest')}
          </button>
        )}
        {result?.filledNothing && <ResultBox tone="stop" title={t('assetCard.openOnly.nothing')} />}
        {'error' in out && <StopBox title={t('assetCard.openOnly.notSent')} lines={[out.error]} />}
        {result && (
          <RollLegReport
            sections={[{ label: t('assetCard.openOnly.newLegs'), legs: result.legs, nameOf: (id) => simulation?.legs.find((l) => l.marketId === id)?.marketName ?? ('spreadVenues' in target ? spreadName(base, target.spreadVenues) : null) }]}
            collateral={collateral}
          />
        )}
        {'payload' in out && out.payload.replayed && (
          <p className="text-[11px] text-ink-400" role="status">
            {t('assetCard.replayed')}
          </p>
        )}
        {opened && <RunDoneActions onExit={onClose} />}
        {(result?.filledNothing || retryable) && (
          <div className="mt-2 flex items-center gap-2">
            {result?.filledNothing && (
              <button type="button" className="btn flex-1" onClick={() => setOut(null)} disabled={busy}>
                {t('common.back')}
              </button>
            )}
            {retryable && (
              <HoldToConfirmButton tone="cyan" compact className="flex-1" disabled={busy} onConfirm={run} title={t('assetCard.openOnly.retryTitle')}>
                {t('common.retry')}
              </HoldToConfirmButton>
            )}
          </div>
        )}
      </div>
    );
  }

  const slip: BatchSlip = {
    str: slipStr,
    onChange: setSlipEdited,
    invalid: slipInvalid,
    open: slipOpen,
    onToggle: () => setSlipOpen((v) => !v),
    apr: slipApr,
  };
  const batch: RollBatch = {
    slip,
    legCount: openLegs.length,
    slipAria: t('assetCard.openOnly.slipAria'),
    slipHint: t('assetCard.openOnly.slipHint'),
  };
  const blank = <span className="text-ink-500">{sim.isPending ? '…' : '—'}</span>;
  const fundWaiting = sim.isPending || sim.isPlaceholderData || sim.isError || stale;
  const canFund = pairFundVerdict(openFunding, sim.data?.gate.blockers ?? [], fundWaiting);
  const price = coinPrice(collateral, simulation?.collateralPriceUsd);
  /** The one shortfall sentence: each account short, named unless it is the
   * one cross account; none known (a margin blocker alone) says it plainly. */
  const shorts = simulation && openFunding ? borosFundShort(simulation, openFunding, nameOfAccount) : [];
  const crossName = t('pairTicket.borosBits.crossAccount');
  const shortQty = shorts
    .map((s) => {
      const qty = fundAmountText(Math.max(0, s.required - s.available), { coin: collateral, usdPerCoin: null }, true);
      return shorts.length > 1 || s.account !== crossName ? `${qty} · ${s.account}` : qty;
    })
    .join(t('assetCard.andSep'));
  const shortText = canFund === false ? (shortQty ? t('assetCard.openOnly.short', { qty: shortQty }) : t('assetCard.openOnly.shortNoQty')) : null;
  return (
    <div className="flex flex-col gap-3">
      {sim.isError && <QueryError title={t('assetCard.openOnly.cantPrice')} error={sim.error} onRetry={() => sim.refetch()} />}
      <ReviewSummary
        rate={fixedApr}
        days={daysToMaturity(target.maturity, nowSec)}
        sub={t('assetCard.openOnly.netOfFees')}
        pending={sim.isPending}
        size={size}
        collateral={collateral}
        profitUsd={figures.netByMaturityUsd}
        todayUsd={figures.entryCostUsd !== null ? -figures.entryCostUsd : null}
        todayParts={[{ label: t('assetCard.openOnly.openFee'), usd: figures.entryCostUsd }]}
        perpExitUsd={figures.perpExitUsd}
      />

      <div className={microLabelClass}>{t('assetCard.review.howExecutes')}</div>
      <BatchCard
        step={1}
        label={t('assetCard.openOnly.open')}
        date={target.maturity}
        dataUpdatedAt={sim.dataUpdatedAt}
        estimating={sim.isPlaceholderData}
        isError={sim.isError}
      >
        {simulation ? (
          <EntryBatchBody sim={simulation} batch={batch} liqWarn={liqWarnOf(sim.data?.gate.funding)} />
        ) : (
          <BatchUnpriced pending={sim.isPending} batch={batch} />
        )}
      </BatchCard>

      <MarginCard step={2} ok={canFund} short={shortText}>
        <EstimateRow
          label={t('assetCard.review.requiredMargin')}
          sub={t('assetCard.review.forNewLegs')}
          title={t('assetCard.review.requiredTitle')}
          value={simulation?.marginRequiredTotal != null ? fundAmountText(simulation.marginRequiredTotal, price) : blank}
          strong
        />
        {openFees !== null && openFees > 0 && <EstimateRow label={t('assetCard.review.openFees')} value={fundAmountText(openFees, price)} />}
        {simulation && openFunding ? (
          <AvailableMarginLines sim={simulation} funding={openFunding} nameOf={nameOfAccount} fallback={null} unit={simulation.collateral} />
        ) : (
          <EstimateRow label={t('assetCard.review.availableMargin')} value={blank} />
        )}
        {simulation && openFunding && <SuggestedTopUpLines sim={simulation} funding={openFunding} nameOf={nameOfAccount} />}
      </MarginCard>

      <RollNotices
        blockers={blockers.filter(
          (b) =>
            b.code !== 'slippage-exceeds-max' &&
            !(b.code === 'slippage-out-of-range' && slipOpen) &&
            !(shortText !== null && isMarginBlocker(b)) &&
            !(sim.isFetching && QUOTE_WAIT_CODES.has(b.code)) &&
            !(ackShown && b.code === 'flip-unacknowledged') &&
            !(sim.isError && b.code === 'quote-failed'),
        )}
        warnings={(sim.data?.gate.warnings ?? []).map(localizeServerText)}
        ack={ackShown && simulation ? <OpposingAcknowledgement plain sim={simulation} checked={acked.checked} onChange={acked.set} /> : null}
      />

      <div className="mt-1 flex items-center gap-2">
        <button type="button" className="btn shrink-0" onClick={onBack} disabled={busy}>
          <ArrowLeft size={14} aria-hidden />
          {t('common.back')}
        </button>
        <div className="flex min-w-0 flex-1 flex-col">
          {loginLabel ? (
            <BorosLogInButton />
          ) : (
            <HoldToConfirmButton tone="cyan" className="w-full" disabled={!canConfirm} onConfirm={run} title={t('assetCard.openOnly.holdTitle')}>
              {busy
                ? t('assetCard.openOnly.opening')
                : sim.isFetching && blockers.some((b) => QUOTE_WAIT_CODES.has(b.code))
                  ? t('common.refreshing')
                  : t('assetCard.roll.openNewMaturity')}
            </HoldToConfirmButton>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * One maturity you could roll into, priced live.
 *
 * TWO simulations, because a roll at market is two market orders: `close` on
 * the legs held now and `open` on the new ones. Both cross a book, so both pay
 * taker fees and slippage -- quoting only the entry would understate the roll.
 */
function RollOption({
  target,
  base,
  pair,
  yuLegs,
  size,
  perpImUsd,
  address,
  exitSlippageApr,
  entrySlippageApr,
  nowSec,
  rates,
  openOnly = false,
  selected,
  onSelect,
  onLegs,
}: {
  target: RollTarget;
  /** The asset, for the spread market's name. */
  base: string;
  pair: PairEstimate;
  yuLegs: PairLegDetail[];
  /** The size being rolled, in the collateral token — the modal's input. */
  size: number;
  perpImUsd: number;
  rates: RollRateInputs;
  address: string | null;
  /** Per-leg tolerance of each batch, as an APR fraction. */
  exitSlippageApr: number;
  entrySlippageApr: number;
  nowSec: number;
  /** Open-only mode: priced without closing the old legs. */
  openOnly?: boolean;
  selected: boolean;
  onSelect: () => void;
  /** The four legs as quoted, once both batches have — the modal reads their
   * depth ladders to default the size and to set each batch's tolerance. */
  onLegs: (legs: RollLegs) => void;
}) {
  const exitLegs = exitLegBodies({ pair, slippageApr: exitSlippageApr, size });
  const exitReq: BorosPairRequest | null =
    address !== null && exitLegs !== null ? { address, legs: exitLegs, intent: 'close' } : null;
  const entryReq: BorosPairRequest | null =
    address !== null && exitLegs !== null
      ? { address, legs: entryLegBodies({ target, pair, slippageApr: entrySlippageApr, size }), intent: 'open' }
      : null;

  const exit = useBorosPairSimulation(exitReq, exitReq !== null, { refetchInterval: ROLL_POLL_MS });
  const entry = useBorosPairSimulation(entryReq, entryReq !== null, { refetchInterval: ROLL_POLL_MS });

  /**
   * Each leg's depth ladder, from the freshest quote of each batch — a
   * property of the books, not of the size or tolerance asked, so any quote
   * will do, but all four legs must have one. Reported upward (only when the
   * ladders actually changed) so the modal can size and price off them.
   */
  const exitData = exit.data?.simulation;
  const entryData = entry.data?.simulation;
  const legsKey =
    exitData && entryData
      ? JSON.stringify([...exitData.legs, ...entryData.legs].map((l) => [l.marketId, l.depth ?? null, l.maxToleranceApr ?? null]))
      : null;
  const onLegsRef = useRef(onLegs);
  onLegsRef.current = onLegs;
  useEffect(() => {
    if (legsKey === null || !exitData || !entryData) return;
    onLegsRef.current({ key: legsKey, exit: exitData.legs, entry: entryData.legs });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [legsKey]);

  const entrySim = entry.data?.simulation;
  const exitSim = exit.data?.simulation;
  // Est. profit = carry − Total cost + exit PnL, all from the one
  // computation, so the two columns always reconcile.
  const { netRate, netByMaturityUsd, allCostUsd: costUsd } = rollFigures({ entrySim, exitSim, size, perpImUsd, maturity: target.maturity, heldLegs: yuLegs, nowSec, keepOld: openOnly, rates });

  const pending = exit.isPending || entry.isPending;
  /**
   * Two quotes, one size: the figures are only consistent when BOTH sims
   * answer for the size being shown. The hook keeps the previous quote while
   * a new one is in flight, so after a slider move the card briefly holds a
   * new entry against an old exit (or the slice's perp margin against the
   * old size's Boros margin) — a wrong number for a round-trip, then the
   * right one: the flicker he saw. So a snapshot is taken only when neither
   * quote is a placeholder, and the last consistent one stays up, dimmed,
   * until the next.
   */
  const fresh = !entry.isPlaceholderData && !exit.isPlaceholderData;
  const live = { netRate, netByMaturityUsd, costUsd };
  const held = useRef(live);
  if (fresh) held.current = live;
  const v = fresh ? live : held.current;
  const settling = fresh ? '' : 'opacity-60 transition-opacity';
  const blank = <span className="text-ink-600">{pending ? '…' : '—'}</span>;

  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      className={`${ROLL_OPTION_GRID} w-full rounded border px-3 py-2.5 text-left transition-colors ${
        selected ? 'border-info/60 bg-info/[0.08]' : 'border-ink-700 bg-ink-950/40 hover:border-ink-600'
      }`}
      onClick={onSelect}
    >
      <span className="flex min-w-0 items-center gap-3">
        <span
          aria-hidden
          className={`h-3.5 w-3.5 shrink-0 rounded-full border ${selected ? 'border-info bg-info ring-2 ring-inset ring-ink-900' : 'border-ink-500'}`}
        />
        <span className="flex min-w-0 flex-col gap-1">
          <span className="num text-[13px] font-semibold text-ink-50">
            {fmtDateLocal(target.maturity)}
            <span className="ml-1.5 text-[11.5px] font-normal text-ink-400">{daysLeftText(target.maturity, nowSec)}</span>
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-ink-300">
            {'spreadMarketId' in target ? (
              <>
                <SpreadIcon venues={target.spreadVenues} size={14} />
                <SpreadName base={base} venues={target.spreadVenues} />
              </>
            ) : (
              <>
                <VenueIcon venue={pair.longVenue} size={14} />
                <VenueIcon venue={pair.shortVenue} size={14} />
                <span className="truncate">{t('assetCard.roll.twoMarkets', { long: prettyVenue(pair.longVenue), short: prettyVenue(pair.shortVenue) })}</span>
              </>
            )}
          </span>
        </span>
      </span>
      <span className={`num text-right text-[12.5px] ${settling}`}>
        {v.netRate !== null ? <SignedNumber value={v.netRate} format={fmtPct} /> : blank}
      </span>
      <span className={`num text-right text-[12.5px] ${settling}`}>
        {v.netByMaturityUsd !== null ? <SignedNumber value={v.netByMaturityUsd} format={fmtUsd} /> : blank}
      </span>
      <span className={`num text-right text-[12.5px] text-ink-50 ${settling}`}>{v.costUsd !== null ? fmtUsd(v.costUsd) : blank}</span>
    </button>
  );
}

const PerDay = ({ perYearUsd, approx }: { perYearUsd: number; approx: boolean }) => (
  <>
    {approx && '≈ '}
    <SignedNumber value={perYearUsd / 365} format={fmtUsd} />
  </>
);

/** How Current APR adds up. Every APR is over the same capital, so the
 * exchange lines sum to Floating, and Fixed plus Floating to the total. */
function AprWorking({
  estimate,
  fixed,
}: {
  estimate: UnlockedEstimate | null;
  fixed: { apr: number; perYearUsd: number; notionalUsd: number | null; capitalUsd: number };
}) {
  const { t } = useTranslation();
  const row = (name: ReactNode, apr: number, perYearUsd: number, { approx = false, className = '' } = {}) => (
    <tr className={className}>
      <td className="py-1 pr-3 text-left align-top">{name}</td>
      <td className="num whitespace-nowrap py-1 pl-3 text-right align-top"><SignedNumber value={apr} format={fmtPct} /></td>
      <td className="num whitespace-nowrap py-1 pl-4 text-right align-top"><PerDay perYearUsd={perYearUsd} approx={approx} /></td>
    </tr>
  );
  const note = 'text-[11px] leading-snug text-ink-400';
  const fixedName = (
    <>
      {t('assetCard.estimate.fixed')}
      <div className={note}>{t('assetCard.estimate.locked')}</div>
    </>
  );
  return (
    <div className="text-[12.5px] text-ink-100">
      <table className="w-full border-collapse">
        <thead>
          <tr className="text-[11px] text-ink-400">
            <th />
            <th className="pb-1 text-right font-normal">{t('assetCard.estimate.apr')}</th>
            <th className="pb-1 text-right font-normal">{t('assetCard.estimate.perDay')}</th>
          </tr>
        </thead>
        <tbody>
          {estimate === null ? (
            row(fixedName, fixed.apr, fixed.perYearUsd)
          ) : (
            <>
              {row(fixedName, estimate.fixedApr, estimate.fixedCarryPerYearUsd)}
              {row(<span className="text-warning">{t('assetCard.estimate.floating')}</span>, estimate.floatingApr, estimate.floatingCarryPerYearUsd, { approx: true })}
              {estimate.venues.map((v) => {
                const side = v.gapUsd > 0 ? 'LONG' : 'SHORT';
                return (
                  <Fragment key={v.venue}>
                    {row(
                      <div className="pl-3">
                        {prettyVenue(v.venue)}
                        <div className={note}>
                          {t(v.source === 'current' ? 'assetCard.estimate.legNow' : 'assetCard.estimate.leg', {
                            side: sideWord(side),
                            size: fmtUsdCompact(Math.abs(v.gapUsd)),
                            rate: fixedRateText(t, side === 'SHORT' ? v.fundingApr : -v.fundingApr),
                          })}
                        </div>
                      </div>,
                      v.carryPerYearUsd / estimate.capitalUsd,
                      v.carryPerYearUsd,
                      { approx: true, className: 'text-ink-200' },
                    )}
                  </Fragment>
                );
              })}
              {row(t('assetCard.estimate.total'), estimate.apr, estimate.apr * estimate.capitalUsd, { approx: true, className: 'border-t border-ink-700 font-semibold' })}
            </>
          )}
        </tbody>
      </table>
      <div className={`mt-2 flex flex-col gap-0.5 border-t border-ink-800 pt-2 ${note}`}>
        <span>{t('assetCard.estimate.basis', { usd: fmtUsd(estimate?.capitalUsd ?? fixed.capitalUsd) })}</span>
        {estimate === null && fixed.notionalUsd !== null && (
          <span>{t('assetCard.estimate.onSize', { usd: fmtUsdCompact(fixed.notionalUsd), rate: fmtPct(fixed.perYearUsd / fixed.notionalUsd) })}</span>
        )}
        {estimate !== null && <span>{t('assetCard.estimate.legNote')}</span>}
        {estimate !== null && estimate.leftOutCapitalUsd > 0 && <span>{t('assetCard.estimate.leftOut', { usd: fmtUsd(estimate.leftOutCapitalUsd) })}</span>}
        <span>{t('assetCard.estimate.noPrice')}</span>
      </div>
    </div>
  );
}

type NamedNet = ExcludedNet & { name: string };

const excludedNetText = (n: NamedNet) => t('assetCard.excludedNet', { name: n.name, date: fmtDateShort(n.maturity) });

type ExcludedNets = {
  long: NamedNet | null;
  short: NamedNet | null;
  pair: { long: NamedNet | null; short: NamedNet | null };
};

const SUB_CELL = 'mt-0.5 text-[11px] leading-tight text-ink-400';

/** What each missing Boros position would lock now, signed: + = received. */
type LockRates = { long: number | null; short: number | null; spread: number | null };

/** The rate a missing Boros position could lock, where its locked rate goes. */
const LockNow = ({ apr }: { apr: number | null }) =>
  apr === null ? (
    <span className="text-ink-600">—</span>
  ) : (
    <span className="text-ink-400" title={t('assetCard.perpOnly.lockNowTitle')}>
      {t('assetCard.perpOnly.lockNow', { rate: fixedRateText(t, apr) })}
    </span>
  );

/**
 * Two perps that offset each other with the rate side missing behind them:
 * the hedge a roll was missed on. Drawn on the pairs list's own columns so
 * it reads as a pair that is INCOMPLETE, not as loose legs — and its one job
 * is to get the missing Boros legs opened: both at once, or the single one
 * a side still lacks (his call 2026-09-20).
 */
function FeesLink({ title, onOpen }: { title: string; onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className="ml-2 text-[11px] font-medium text-ink-400 underline decoration-dotted underline-offset-2 hover:text-ink-200"
      title={title}
      onClick={(e) => {
        e.stopPropagation();
        onOpen();
      }}
    >
      {t('assetCard.pair.feesLink')}
    </button>
  );
}

function PerpOnlyPairCard({
  pair,
  base,
  nowSec,
  borosListed,
  listedSpread,
  lockRates,
  excludedNet,
  excludeMenu,
  wrongSideLegs,
  onOpenBoros,
  onCloseBoros,
  onClosePerps,
}: {
  pair: PerpOnlyPair;
  base: string;
  nowSec: number;
  borosListed: boolean;
  listedSpread: [string, string] | null;
  lockRates: LockRates;
  excludedNet: ExcludedNets;
  excludeMenu: ExcludeMenu;
  wrongSideLegs: PendingLeg[];
  /** Opens the close form on one Boros leg. */
  onCloseBoros: (leg: PendingLeg) => void;
  /** Opens the close form on this unit's two perp slices — the other way
   * out of a hedge with no rate side: stop farming it. */
  onClosePerps: () => void;
  /** Arms the Boros ticket for the named side(s) at this size; null when
   * there is no trade flow to arm (a provider-less render). */
  onOpenBoros: ((sides: { long: boolean; short: boolean }) => void) | null;
}) {
  const [open, setOpen] = useState(true);
  const needLong = pair.missingLong > 0;
  const needShort = pair.missingShort > 0;
  const both = needLong && needShort;
  // A cap on one side leaves the two gaps unequal: each opens from its row.
  // Gaps that differ by under the dust line are even: the spread (or both
  // legs) opens at the smaller one. Two $20 slivers no longer lose the offer.
  const bothEven = both && gapsEven(pair);
  const spread = bothEven ? listedSpread : null;
  const held = pair.longYu ?? pair.shortYu;
  const { perYearUsd, unhedged } = pair.floating;
  const [feesOpen, setFeesOpen] = useState(false);
  const fees = [
    { label: t('assetCard.fees.perpEntry'), title: t('assetCard.fees.perpEntryTileTitle'), usd: pair.long.feesUsd + pair.short.feesUsd },
    ...(held ? [{ label: t('assetCard.fees.borosTrade'), title: undefined, usd: held.feesUsd ?? 0 }] : []),
    { label: t('assetCard.fees.perpExit'), title: t('assetCard.perpOnly.exitTitle'), usd: pair.long.exitFeeUsd + pair.short.exitFeeUsd },
  ];
  const feesUsd = fees.reduce((sum, f) => sum + f.usd, 0);
  const feesLink = <FeesLink title={`${t('assetCard.perpOnly.feesTotal')}\t−${fmtUsd(feesUsd)}`} onOpen={() => setFeesOpen(true)} />;
  const rowMissing = (yu: PendingLeg | null, missing: number) => !yu || missing > 0;
  const cell = 'border-b border-ink-850 px-2.5 py-2';
  const heldMenus = {
    LONG: !spread && pair.longYu && !(pair.missingLong > 0) ? excludeMenu(pair.longYu) : null,
    SHORT: !spread && pair.shortYu && !(pair.missingShort > 0) ? excludeMenu(pair.shortYu) : null,
  };
  const otherWayMenus = pair.otherWay.map(excludeMenu);
  const hasMenu = [heldMenus.LONG, heldMenus.SHORT, ...otherWayMenus].some((m) => m != null);
  // The mock's row actions: the house outline at the compact size. The old
  // full-round pill was this app's own shape; dapp-nitro keeps the 5px radius
  // on every button, and reserves colour for what the action does.
  const pill = 'btn !h-[30px] !px-3 !text-[12px]';
  const sizeText = (n: number) => exactSize(n, pair.unit, base);
  const legName = (venue: string, kind: 'perp' | 'yu', side: 'LONG' | 'SHORT', spreadVenues?: [string, string] | null) => (
    <LegName venue={venue} kind={kind} side={side} base={base} spreadVenues={spreadVenues} />
  );
  const blockedText = (venue: string, side: 'LONG' | 'SHORT') => {
    const y = blockingWrongSide([...pair.otherWay, ...wrongSideLegs], venue, side);
    return y
      ? closeWrongSideText(y)
      : t('assetCard.perpOnly.blockedByWrong', { venue: prettyVenue(venue) });
  };
  const pairNet = (side: 'long' | 'short') => (bothEven && !held ? excludedNet.pair[side] : null);
  const eitherNet = pairNet('long') ?? pairNet('short');
  const ofTarget = (held: number) => heldOfTarget(held, pair.size, pair.unit, base);
  const none = <td className={`${cell} num text-right text-ink-600`}>—</td>;
  const lockCell = (apr: number | null) => (
    <td className={`${cell} num whitespace-nowrap text-right`}>
      <LockNow apr={apr} />
    </td>
  );
  /** One rate-leg row: the leg that is there, or the gap where one belongs. */
  const yuRow = (venue: string, side: 'LONG' | 'SHORT', yu: PendingLeg | null, missing: number, blocked: boolean, net: NamedNet | null) => {
    const heldHere = yu ? sizeIn(yu, yu.unit) : 0;
    const why = [
      blocked && !(missing > 0) ? blockedText(venue, side) : null,
      net && missing > 0 ? excludedNetText(net) : null,
    ].filter((s): s is string => s !== null);
    const canOpen = missing > 0 && !net;
    return yu && !(missing > 0) ? (
      <tr key={`yu-${venue}`}>
        <td className={`${cell} whitespace-nowrap`}>{legName(venue, 'yu', side)}</td>
        <td className={`${cell} num whitespace-nowrap text-right text-ink-100`}>{sizeText(sizeIn(yu, yu.unit))}</td>
        <td className={`${cell} num whitespace-nowrap text-right`}>
          {yu.lockedApr !== null ? (
            <>
              <FixedRate apr={yu.lockedApr} />
              <div className={SUB_CELL}>{t('common.locked')}</div>
            </>
          ) : (
            <span className="text-ink-500">{t('assetCard.pending')}</span>
          )}
        </td>
        {none}
        <td className={`${cell} num whitespace-nowrap text-right text-ink-100`}>{fmtUsdCompact(yu.imUsd)}</td>
        <MenuCell show={hasMenu} cell={cell}>
          {heldMenus[side]}
        </MenuCell>
      </tr>
    ) : (
      <tr key={`yu-${venue}`} className="bg-warning/[0.04]">
        <td className={`${cell} whitespace-nowrap`}>{legName(venue, 'yu', side)}</td>
        <td className={`${cell} num whitespace-nowrap text-right ${missing > 0 ? 'text-warning' : 'text-ink-400'}`} title={t('assetCard.heldOfTargetTitle')}>
          {ofTarget(heldHere)}
        </td>
        {lockCell(missing > 0 ? lockRates[side === 'LONG' ? 'long' : 'short'] : null)}
        {none}
        <td className={`${cell} whitespace-nowrap text-right`}>
          {(canOpen || why.length > 0) && (
            <BlockedOpen reason={canOpen ? undefined : why.join(' ')}>
              <button
                type="button"
                className={`btn-ghost-xs !py-[5px] ${canOpen ? '!text-grass hover:!border-grass/60' : BLOCKED_OPEN}`}
                disabled={!onOpenBoros}
                aria-disabled={!canOpen}
                title={canOpen ? t('assetCard.perpOnly.openOnlyLegTitle', { venue: prettyVenue(venue), side: sideWord(side), size: sizeText(missing) }) : undefined}
                onClick={canOpen ? () => onOpenBoros?.({ long: side === 'LONG', short: side === 'SHORT' }) : undefined}
              >
                {t('assetCard.openLeg')}
              </button>
            </BlockedOpen>
          )}
        </td>
        <MenuCell show={hasMenu} cell={cell} />
      </tr>
    );
  };
  return (
    <div className={`overflow-x-auto rounded-lg border bg-ink-950/40 ${borosListed ? 'border-warning/40' : 'border-ink-700'}`}>
      <table className="w-full min-w-[880px] table-fixed border-collapse">
        <PairColGroup />
        <tbody>
          <tr className="cursor-pointer transition-colors hover:bg-ink-850/30 [&>td]:py-3 [&>td]:align-middle" onClick={() => setOpen((v) => !v)}>
            <td className="pl-4 pr-3">
              <button
                type="button"
                aria-expanded={open}
                className="flex min-w-0 flex-col items-start gap-1.5 text-left text-[13.5px] font-semibold leading-none text-ink-50"
                onClick={(e) => {
                  e.stopPropagation();
                  setOpen((v) => !v);
                }}
              >
                <PairTitle longVenue={pair.longVenue} shortVenue={pair.shortVenue}>
                {borosListed && (
                  <Chip
                    sm
                    tone="amber"
                    className="!font-medium"
                    title={t('assetCard.perpOnly.chipTitle')}
                  >
                    {!spread && rowMissing(pair.longYu, pair.missingLong) && rowMissing(pair.shortYu, pair.missingShort) ? t('assetCard.perpOnly.legsMissing') : t('assetCard.perpOnly.legMissing')}
                  </Chip>
                )}
                </PairTitle>
                {/* The maturity rides under the venues, as on a full pair. */}
                <span className="num text-[11.5px] font-normal leading-none text-ink-400">
                  {held ? (
                    <span title={t('assetCard.perpOnly.maturityTitle')}>
                      {t('assetCard.maturesDot', { date: fmtDateLocal(held.maturity), left: daysLeftText(held.maturity, nowSec) })}
                    </span>
                  ) : (
                    !borosListed && <span className="text-ink-600">{t('assetCard.perpOnly.noRateLeg')}</span>
                  )}
                  {held && unhedged && ' · '}
                  {unhedged && (
                    <span title={t('assetCard.perpOnly.whileUnhedgedTitle')}>
                      {t('assetCard.perpOnly.unhedgedSince', { date: fmtDateShort(unhedged.sinceSec) })} ·{' '}
                      <Trans i18nKey="assetCard.perpOnly.unhedgedFunding" components={{ v: <SignedNumber value={unhedged.fundingUsd} format={fmtUsd} /> }} />
                    </span>
                  )}
                </span>
              </button>
            </td>
            <td className="num whitespace-nowrap px-3 text-right text-[14px] font-medium text-ink-50" title={t('assetCard.notionalPerSide', { notional: exactUsd(pair.notionalUsd), size: exactSize(pair.size, pair.unit, base) })}>
              {fmtUsdCompact(pair.notionalUsd)}
            </td>
            <td className="num whitespace-nowrap px-3 text-right text-[14px] font-medium text-ink-50" title={t('assetCard.imTitle', { usd: exactUsd(pair.imUsd) })}>
              {fmtUsdCompact(pair.imUsd)}
            </td>
            {perYearUsd !== null && pair.imUsd > 0 ? (
              <>
                <td className="num whitespace-nowrap px-3 text-right text-[14px] font-medium" title={t('assetCard.perpOnly.floatingTitle')}>
                  <SignedNumber value={perYearUsd / pair.imUsd} format={fmtPct} />{' '}
                  <span className="ml-1 text-[11.5px] text-ink-400">{t(held ? 'assetCard.perpOnly.partFloating' : 'assetCard.perpOnly.floating')}</span>
                </td>
                <td className="num whitespace-nowrap px-3 text-right text-[14px] font-medium">
                  <span title={t('assetCard.perpOnly.floatingTitle')}>
                    ≈ <SignedNumber value={perYearUsd / 365} format={fmtUsd} />
                    <span className="text-[11.5px] font-normal text-ink-400">{t('assetCard.head.perDay')}</span>
                  </span>
                  {feesLink}
                </td>
              </>
            ) : (
              <>
                <td className="px-3 text-right text-[13px] text-ink-600" title={t(borosListed ? 'assetCard.perpOnly.noRateUntil' : 'assetCard.perpOnly.noRate')}>—</td>
                <td className="whitespace-nowrap px-3 text-right text-[13px] text-ink-600">
                  <span title={t('assetCard.perpOnly.noRate')}>—</span>
                  {feesLink}
                </td>
              </>
            )}
            <td className="whitespace-nowrap pl-3 pr-4 text-right">
              <span aria-hidden className={`pp-chevron transition-transform ${open ? 'rotate-180' : ''}`}>
                <ChevronDown size={14} aria-hidden />
              </span>
            </td>
          </tr>
        </tbody>
      </table>
      {open && (
        <div className="px-4 pb-5 pt-3">
          <div className="overflow-x-auto rounded-lg border border-wash/[0.08]">
            <table className="w-full border-collapse text-[12.5px]">
              <thead>
                <tr>
                  <th className="th text-left">{t('common.position')}</th>
                  <th className="th text-right">{t('common.size')}</th>
                  <th className="th text-right">
                    <span className="tip-label" title={t('assetCard.perpOnly.fundingRateTitle')}>{t('assetCard.perpOnly.fundingRate')}</span>
                  </th>
                  <th className="th text-right">
                    <span className="tip-label" title={t('assetCard.perpOnly.whileUnhedgedTitle')}>{t('assetCard.perpOnly.whileUnhedged')}</span>
                  </th>
                  <th className="th text-right">{t('common.initialMargin')}</th>
                  <MenuHead show={hasMenu} />
                </tr>
              </thead>
              <tbody>
                {[pair.long, pair.short].map((l) => {
                  const f = pair.floating[l.side === 'LONG' ? 'long' : 'short'];
                  const avg = f.avg7dApr === null ? null : t('assetCard.perpOnly.avg7d', { rate: fixedRateText(t, f.avg7dApr) });
                  return (
                    <tr key={`p-${l.symbol}`}>
                      <td className={`${cell} whitespace-nowrap`}>{legName(l.venue, 'perp', l.side)}</td>
                      <td className={`${cell} num whitespace-nowrap text-right text-ink-100`}>{sizeText(sizeIn(l, l.unit))}</td>
                      {f.nowApr === null && avg === null ? (
                        none
                      ) : (
                        <td className={`${cell} num whitespace-nowrap text-right`}>
                          {f.nowApr !== null && <FixedRate apr={f.nowApr} />}
                          {avg !== null && <div className={SUB_CELL}>{avg}</div>}
                        </td>
                      )}
                      {f.unhedged === null ? (
                        none
                      ) : (
                        <td className={`${cell} num whitespace-nowrap text-right`}>
                          <SignedNumber value={f.unhedged.fundingUsd} format={fmtUsd} />
                          <div className={SUB_CELL}>{t('assetCard.perpOnly.since', { date: fmtDateShort(f.unhedged.sinceSec) })}</div>
                        </td>
                      )}
                      <td className={`${cell} num whitespace-nowrap text-right text-ink-100`}>{fmtUsdCompact(l.imUsd)}</td>
                      <MenuCell show={hasMenu} cell={cell} />
                    </tr>
                  );
                })}
                {spread ? (
                  <tr className="bg-warning/[0.04]">
                    <td className={`${cell} whitespace-nowrap`}>
                      {legName(spread[0], 'yu', spread[0].toLowerCase() === pair.shortVenue.toLowerCase() ? 'SHORT' : 'LONG', spread)}
                    </td>
                    <td className={`${cell} num whitespace-nowrap text-right text-warning`} title={t('assetCard.heldOfTargetTitle')}>
                      {ofTarget(0)}
                    </td>
                    {lockCell(lockRates.spread)}
                    {none}
                    {eitherNet ? (
                      <td className={`${cell} whitespace-nowrap text-right`}>
                        <BlockedOpen reason={excludedNetText(eitherNet)}>
                          <button type="button" className={`btn-ghost-xs !py-[5px] ${BLOCKED_OPEN}`} aria-disabled>
                            {t('assetCard.openLeg')}
                          </button>
                        </BlockedOpen>
                      </td>
                    ) : (
                      none
                    )}
                    <MenuCell show={hasMenu} cell={cell} />
                  </tr>
                ) : (
                  <>
                    {(borosListed || pair.longYu) && yuRow(pair.longVenue, 'LONG', pair.longYu, pair.missingLong, pair.blockedLong, excludedNet.long)}
                    {(borosListed || pair.shortYu) && yuRow(pair.shortVenue, 'SHORT', pair.shortYu, pair.missingShort, pair.blockedShort, excludedNet.short)}
                  </>
                )}
                {pair.otherWay.map((y, i) => {
                  const size = sizeText(sizeIn(y, y.unit));
                  return (
                    <tr key={`ow-${y.marketId}`} className={WRONG_SIDE_TINT}>
                      <td className={`${cell} whitespace-nowrap`}>
                        <span className="inline-flex items-center gap-[7px]">
                          {legName(y.venue, 'yu', y.side, y.spreadVenues)}
                          <WrongSideTag leg={y} />
                        </span>
                      </td>
                      <td className={`${cell} num whitespace-nowrap text-right text-ink-100`}>{size}</td>
                      {none}
                      {none}
                      <td className={`${cell} whitespace-nowrap text-right`}>
                        <button
                          type="button"
                          className="btn-ghost-xs !py-[5px] hover:!border-guava/50 hover:!text-guava"
                          title={t(y.wrongSide?.blocks ? 'assetCard.closeSideThenHedge' : 'assetCard.closeSideTitle', { side: sideWord(y.side), size })}
                          onClick={() => onCloseBoros(y)}
                        >
                          {t('common.closePosition')}
                        </button>
                      </td>
                      <MenuCell show={hasMenu} cell={cell}>
                        {otherWayMenus[i]}
                      </MenuCell>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {/* The two ways out: finish the hedge, or stop farming it. */}
          <div className="mt-3 flex items-center justify-end gap-2">
            <button
              type="button"
              className={`${pill} hover:!border-guava/50 hover:!text-guava`}
              title={t('assetCard.perpOnly.closePerpsTitle', { size: sizeText(pair.size) })}
              onClick={onClosePerps}
            >
              {t('assetCard.actions.closePerps')}
            </button>
            {/* A held single keeps the unit on singles (rule 5), but a pair
                ticket routes to a trading spread, so each missing single
                opens on its own Open leg button. */}
            {bothEven && !held && !(eitherNet && (spread || excludedNet.long || excludedNet.short)) && (
              <BlockedOpen reason={eitherNet ? excludedNetText(eitherNet) : undefined}>
                <button
                  type="button"
                  className={`${pill} ${eitherNet ? BLOCKED_OPEN : '!border-grass/60 !text-grass hover:!border-grass hover:!bg-grass/10'}`}
                  disabled={!onOpenBoros}
                  aria-disabled={!!eitherNet}
                  title={
                    eitherNet
                      ? undefined
                      : spread
                        ? t('assetCard.perpOnly.openSpreadTitle', { name: spreadName(base, spread), size: sizeText(Math.min(pair.missingLong, pair.missingShort)) })
                        : t('assetCard.perpOnly.openBothTitle', { long: prettyVenue(pair.longVenue), short: prettyVenue(pair.shortVenue), size: sizeText(Math.min(pair.missingLong, pair.missingShort)) })
                  }
                  onClick={eitherNet ? undefined : () => onOpenBoros?.({ long: true, short: true })}
                >
                  {spread ? t('assetCard.perpOnly.openBorosLeg') : t('assetCard.perpOnly.openBothBoros')}
                </button>
              </BlockedOpen>
            )}
          </div>
        </div>
      )}
      {feesOpen && (
        <Modal
          title={t('assetCard.fees.modalTitle', { long: prettyVenue(pair.longVenue), short: prettyVenue(pair.shortVenue) })}
          onClose={() => setFeesOpen(false)}
          widthClass="w-[480px]"
        >
          <p className="mb-3 text-[11.5px] text-ink-300">{t('assetCard.perpOnly.feesIntro')}</p>
          <div className="rounded-lg border border-wash/[0.08] px-3 py-2.5">
            <div className="grid grid-cols-3 gap-x-6">
              {fees.map((f) => (
                <div key={f.label} title={f.title}>
                  <div className={statLabel}>{f.label}</div>
                  <div className={`${statValue} text-ink-100`}>−{fmtUsd(f.usd)}</div>
                </div>
              ))}
            </div>
            <div className="mt-3 flex items-baseline justify-between gap-3 border-t border-ink-800 pt-3">
              <span className={microLabelClass}>{t('assetCard.perpOnly.feesTotal')}</span>
              <span className="num text-base font-semibold text-ink-100">−{fmtUsd(feesUsd)}</span>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

/**
 * The mirror of PerpOnlyPairCard: a unit's two rate legs are open — the
 * spread is locked — but one or both perps behind them are not, so the unit
 * carries price risk. Named as a pair with its perps missing, with the way to
 * finish the hedge (open the perps) or to stop farming it (close the Boros
 * legs), rather than two anonymous rows under "ungrouped".
 */
function BorosOnlyPairCard({
  pair,
  base,
  nowSec,
  borosOpen,
  excludeMenu,
  onOpenPerps,
  onCloseBoros,
}: {
  pair: BorosOnlyPair;
  base: string;
  nowSec: number;
  /** The asset's open Boros legs, for the per-leg liquidation APR. */
  borosOpen: AssetBorosOpen[];
  excludeMenu: ExcludeMenu;
  /** Arms the perp ticket for the named side(s) at this size; null when there
   * is no trade flow to arm (a provider-less render). */
  onOpenPerps: ((sides: { long: boolean; short: boolean }) => void) | null;
  /** Opens the close form on this unit's two rate-leg slices. */
  onCloseBoros: () => void;
}) {
  const [open, setOpen] = useState(true);
  const needLong = pair.missingLong > 0;
  const needShort = pair.missingShort > 0;
  const both = needLong && needShort;
  // One prefill sizes both perps alike, so it is offered only while the two
  // gaps match; a part-covered side opens from its own row.
  const bothEven = both && gapsEven(pair);
  const cell = 'border-b border-ink-850 px-2.5 py-2';
  const borosMenus = pair.borosLegs.map(excludeMenu);
  const hasMenu = borosMenus.some((m) => m != null);
  const pill = 'btn !h-[30px] !px-3 !text-[12px]';
  const sizeText = (n: number) => exactSize(n, pair.unit, base);
  const legName = (venue: string, kind: 'perp' | 'yu', side: 'LONG' | 'SHORT', spreadVenues?: [string, string] | null) => (
    <LegName venue={venue} kind={kind} side={side} base={base} spreadVenues={spreadVenues} />
  );
  /** A venue's perp rows: the perp that is there, then the gap still to open
   * — both when a perp covers only part of the unit. */
  const ofTarget = (held: number) => heldOfTarget(held, pair.size, pair.unit, base);
  /** A venue's perp row: what it holds against what the unit needs, one row
   * even when a perp covers only part of the unit. */
  const perpRows = (venue: string, side: 'LONG' | 'SHORT', perp: UnpairedPerp | null, missing: number) => [
    !(missing > 0) && perp && (
      <tr key={`p-${venue}`}>
        <td className={`${cell} whitespace-nowrap`}>{legName(venue, 'perp', side)}</td>
        <td className={`${cell} num whitespace-nowrap text-right text-ink-100`}>{sizeText(sizeIn(perp, perp.unit))}</td>
        <td className={`${cell} num text-right text-ink-600`}>—</td>
        <td className={`${cell} num text-right text-ink-600`}>—</td>
        <td className={`${cell} num whitespace-nowrap text-right text-ink-100`}>{fmtUsdCompact(perp.imUsd)}</td>
        <MenuCell show={hasMenu} cell={cell} />
      </tr>
    ),
    missing > 0 && (
      <tr key={`pm-${venue}`} className="bg-warning/[0.04]">
        <td className={`${cell} whitespace-nowrap`}>
          <span className="inline-flex items-center gap-[7px]">
            {legName(venue, 'perp', side)}
            <MissingChip held={perp ? sizeIn(perp, perp.unit) : 0} target={pair.size} unit={pair.unit} base={base} />
          </span>
        </td>
        <td className={`${cell} num whitespace-nowrap text-right text-warning`} title={t('assetCard.heldOfTargetTitle')}>
          {ofTarget(perp ? sizeIn(perp, perp.unit) : 0)}
        </td>
        <td className={`${cell} num text-right text-ink-600`}>—</td>
        <td className={`${cell} num text-right text-ink-600`}>—</td>
        <td className={`${cell} whitespace-nowrap text-right`}>
          <button
            type="button"
            className="btn-ghost-xs !py-[5px] !text-grass hover:!border-grass/60"
            disabled={!onOpenPerps}
            title={t('assetCard.borosOnly.openOnlyPerpTitle', { venue: prettyVenue(venue), side: sideWord(side), size: sizeText(missing) })}
            onClick={() => onOpenPerps?.({ long: side === 'LONG', short: side === 'SHORT' })}
          >
            {t('assetCard.openLeg')}
          </button>
        </td>
        <MenuCell show={hasMenu} cell={cell} />
      </tr>
    ),
  ];
  return (
    <div className="overflow-x-auto rounded-lg border border-warning/40 bg-ink-950/40">
      <table className="w-full min-w-[880px] table-fixed border-collapse">
        <PairColGroup />
        <tbody>
          <tr className="cursor-pointer transition-colors hover:bg-ink-850/30 [&>td]:py-3 [&>td]:align-middle" onClick={() => setOpen((v) => !v)}>
            <td className="pl-4 pr-3">
              <button
                type="button"
                aria-expanded={open}
                className="flex min-w-0 flex-col items-start gap-1.5 text-left text-[13.5px] font-semibold leading-none text-ink-50"
                onClick={(e) => {
                  e.stopPropagation();
                  setOpen((v) => !v);
                }}
              >
                <PairTitle longVenue={pair.longVenue} shortVenue={pair.shortVenue}>
                <Chip
                  sm
                  tone="amber"
                  className="!font-medium"
                  title={t('assetCard.borosOnly.chipTitle')}
                >
                  {both ? t('assetCard.borosOnly.perpsMissing') : t('assetCard.borosOnly.perpMissing')}
                </Chip>
                <AddMarginChip sm legs={borosOpen.filter((b) => pair.borosLegs.some((y) => y.marketId === b.marketId))} />
                </PairTitle>
                <span className="num text-[11.5px] font-normal leading-none text-ink-400">
                  <span title={t('assetCard.borosOnly.maturityTitle')}>
                    {t('assetCard.maturesDot', { date: fmtDateLocal(pair.maturity), left: daysLeftText(pair.maturity, nowSec) })}
                  </span>
                </span>
              </button>
            </td>
            <td className="num whitespace-nowrap px-3 text-right text-[14px] font-medium text-ink-50" title={t('assetCard.borosOnly.notionalTitle', { notional: exactUsd(pair.notionalUsd), size: exactSize(pair.size, pair.unit, base) })}>
              {fmtUsdCompact(pair.notionalUsd)}
            </td>
            <td className="num whitespace-nowrap px-3 text-right text-[14px] font-medium text-ink-50" title={t('assetCard.imTitle', { usd: exactUsd(pair.imUsd) })}>
              {fmtUsdCompact(pair.imUsd)}
            </td>
            {/* No APR on capital until the perps are there: their margin is
                most of the capital. The spread is already locked, though. */}
            <td className="num whitespace-nowrap px-3 text-right text-[14px] font-medium">
              <span className="text-ink-600" title={t('assetCard.borosOnly.noAprTitle')}>—</span>
              {pair.lockedSpread !== null && (
                <span className="ml-2 text-[11.5px] text-ink-400" title={t('assetCard.spreadNetTitle')}>
                  <SignedNumber value={pair.lockedSpread} format={fmtPct} className="!text-ink-400" /> {t('assetCard.spreadWord')}
                </span>
              )}
            </td>
            <td className="px-3 text-right text-[13px] text-ink-600" title={t('assetCard.borosOnly.notEstimated')}>—</td>
            <td className="whitespace-nowrap pl-3 pr-4 text-right">
              <span aria-hidden className={`pp-chevron transition-transform ${open ? 'rotate-180' : ''}`}>
                <ChevronDown size={14} aria-hidden />
              </span>
            </td>
          </tr>
        </tbody>
      </table>
      {open && (
        <div className="px-4 pb-5 pt-3">
          <div className="overflow-x-auto rounded-lg border border-wash/[0.08]">
            <table className="w-full border-collapse text-[12.5px]">
              <thead>
                <tr>
                  <th className="th text-left">{t('common.position')}</th>
                  <th className="th text-right">{t('common.size')}</th>
                  <th className="th text-right">{t('common.locked')}</th>
                  <th className="th text-right">{t('assetCard.liq.column')}</th>
                  <th className="th text-right">{t('common.initialMargin')}</th>
                  <MenuHead show={hasMenu} />
                </tr>
              </thead>
              <tbody>
                {perpRows(pair.longVenue, 'LONG', pair.longPerp, pair.missingLong)}
                {perpRows(pair.shortVenue, 'SHORT', pair.shortPerp, pair.missingShort)}
                {pair.borosLegs.map((y, i) => (
                  <tr key={`y-${y.marketId}`}>
                    <td className={`${cell} whitespace-nowrap`}>{legName(y.venue, 'yu', y.side, y.spreadVenues)}</td>
                    <td className={`${cell} num whitespace-nowrap text-right text-ink-100`}>
                      {sizeText(sizeIn(y, y.unit))}
                      {!sameSize(y.share, 1) && (
                        <span className="ml-1 text-ink-500" title={shareTitle(sizeIn(y, y.unit), y.share, y.unit, base)}>
                          ({fmtPct(y.share)})
                        </span>
                      )}
                    </td>
                    <td className={`${cell} num whitespace-nowrap text-right`}>
                      {y.lockedApr !== null ? (
                        <FixedRate apr={y.lockedApr} />
                      ) : (
                        <span className="text-ink-500">{t('assetCard.pending')}</span>
                      )}
                      <BorosMark leg={borosOpen.find((b) => b.marketId === y.marketId)} nowSec={nowSec} />
                    </td>
                    <td className={`${cell} num whitespace-nowrap text-right`}>
                      <BorosLiq leg={borosOpen.find((b) => b.marketId === y.marketId)} />
                    </td>
                    <td className={`${cell} num whitespace-nowrap text-right text-ink-100`}>{fmtUsdCompact(y.imUsd)}</td>
                    <MenuCell show={hasMenu} cell={cell}>
                      {borosMenus[i]}
                    </MenuCell>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {/* The two ways out: finish the hedge, or stop farming it. */}
          <div className="mt-3 flex items-center justify-end gap-2">
            <button
              type="button"
              className={`${pill} hover:!border-guava/50 hover:!text-guava`}
              title={
                pair.borosLegs.length === 1
                  ? t('assetCard.borosOnly.closeLegTitle', { size: sizeText(pair.size) })
                  : t('assetCard.borosOnly.closeLegsTitle', { size: sizeText(pair.size) })
              }
              onClick={onCloseBoros}
            >
              {pair.borosLegs.length === 1 ? t('assetCard.borosOnly.closeLeg') : t('assetCard.borosOnly.closeLegs')}
            </button>
            {bothEven && (
              <button
                type="button"
                className={`${pill} !border-grass/60 !text-grass hover:!border-grass hover:!bg-grass/10`}
                disabled={!onOpenPerps}
                title={t('assetCard.borosOnly.openBothTitle', { long: prettyVenue(pair.longVenue), short: prettyVenue(pair.shortVenue), size: sizeText(Math.min(pair.missingLong, pair.missingShort)) })}
                onClick={() => onOpenPerps?.({ long: true, short: true })}
              >
                {t('assetCard.borosOnly.openBoth')}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * One leg's close. `qty` (perp, in the coin) and `slice` (Boros) cap the close
 * at the part of a shared venue leg the caller owns; absent = the whole leg.
 */
type CloseLegTarget =
  | { kind: 'perp'; leg: AssetPerpOpen; qty?: number }
  | { kind: 'boros'; leg: AssetBorosOpen; slice?: { sizeToken: number; notionalUsd: number; share: number } };

function perpCloseOf(leg: AssetPerpOpen, exclusions: Exclusions): CloseLegTarget {
  const part = unhedgedPartOf(leg, exclusions);
  return part.keep < 1 ? { kind: 'perp', leg, qty: part.qty } : { kind: 'perp', leg };
}

function rowSlice(leg: AssetBorosOpen, row: PendingLeg): { sizeToken: number; notionalUsd: number; share: number } | undefined {
  if (row.rowSizeToken === leg.sizeToken) return undefined;
  return { sizeToken: row.rowSizeToken, notionalUsd: row.notionalUsd, share: leg.sizeToken > 0 ? row.rowSizeToken / leg.sizeToken : 0 };
}

/**
 * Every leg no 4-leg unit claimed, as one card at the end of the pairs
 * list: perps at a venue with no YU to pair against (or the slice left once
 * the YU ran out), and YU legs with no counterpart at their maturity — the
 * far end of a ladder mid-roll, a rate leg opened ahead of its hedge. They
 * hedge nothing as a unit and lock no rate, so they are listed apart
 * rather than blended into a pair that settles on another day.
 */
function UngroupedCard({
  perps,
  yus,
  group,
  base,
  nowSec,
  defaultOpen,
  livePositions,
  excludeMenu,
  onCloseLeg,
  hedgeMenu,
}: {
  perps: UnpairedPerp[];
  yus: PendingLeg[];
  group: AssetGroup;
  base: string;
  nowSec: number;
  defaultOpen: boolean;
  livePositions: Map<string, CrossexPosition>;
  excludeMenu: ExcludeMenu;
  onCloseLeg: (target: CloseLegTarget) => void;
  hedgeMenu?: (perp: UnpairedPerp) => ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const notionalUsd = perps.reduce((t, l) => t + l.notionalUsd, 0) + yus.reduce((t, l) => t + l.notionalUsd, 0);
  const imUsd = perps.reduce((t, l) => t + l.imUsd, 0) + yus.reduce((t, l) => t + l.imUsd, 0);
  const unit = (perps[0] ?? yus[0])?.unit ?? 'usd';
  const size = perps.reduce((t, l) => t + sizeIn(l, unit), 0) + yus.reduce((t, l) => t + sizeIn(l, unit), 0);
  /** A leg only partly in a pair closes just its unpaired slice: the close
   * forms cap the size at it, so the pair's share of the leg is untouched. */
  const whole = (share: number) => sameSize(share, 1);
  const sideChip = (side: 'LONG' | 'SHORT') => (
    <Chip sm tone={side === 'LONG' ? 'green' : 'red'}>
      {sideUpper(side)}
    </Chip>
  );
  const closeBtn = (label: string, onClick: (() => void) | undefined, title: string) => (
    <button
      type="button"
      aria-label={label}
      className="btn-ghost-xs !py-[5px] hover:!border-guava/50 hover:!text-guava"
      title={title}
      disabled={!onClick}
      onClick={onClick}
    >
      {t('assetCard.closeLeg')}
    </button>
  );
  return (
    <div className="overflow-x-auto rounded-lg border border-dashed border-ink-600 bg-ink-950/40">
      <table className="w-full min-w-[880px] table-fixed border-collapse">
        <PairColGroup />
        <tbody>
          <tr
            className="cursor-pointer transition-colors hover:bg-ink-850/30 [&>td]:py-3 [&>td]:align-middle"
            onClick={() => setOpen((v) => !v)}
          >
            <td className="pl-4 pr-3">
              <button
                type="button"
                aria-expanded={open}
                className="inline-flex min-w-0 flex-wrap items-center gap-[7px] text-left leading-none"
                onClick={(e) => {
                  e.stopPropagation();
                  setOpen((v) => !v);
                }}
              >
                <span className="text-[13.5px] font-semibold leading-none text-ink-50">{t('assetCard.ungrouped.title')}</span>
                <Chip sm tone="amber" title={t('assetCard.ungrouped.chipTitle')}>
                  {t('assetCard.ungrouped.chip')}
                </Chip>
                <span className="num text-[11.5px] leading-none text-ink-400">
                  {[
                    perps.length > 0 ? t('assetCard.ungrouped.perpCount', { count: perps.length }) : null,
                    yus.length > 0 ? t('assetCard.ungrouped.borosCount', { count: yus.length }) : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                {/* Where the dropped "Matures" column used to say it: these
                    legs share no settlement day, so the fact belongs on the
                    identity's own line, as the pair rows carry theirs. */}
                <span className="num text-[11.5px] leading-none text-ink-500" title={t('assetCard.ungrouped.maturityTitle')}>
                  {t('assetCard.ungrouped.noSingleMaturity')}
                </span>
              </button>
            </td>
            <td className="num whitespace-nowrap px-3 text-right text-[14px] font-medium text-ink-50" title={t('assetCard.ungrouped.notionalTitle', { notional: exactUsd(notionalUsd), size: exactSize(size, unit, base) })}>
              {fmtUsdCompact(notionalUsd)}
            </td>
            <td className="num whitespace-nowrap px-3 text-right text-[14px] font-medium text-ink-50" title={t('assetCard.imTitle', { usd: exactUsd(imUsd) })}>
              {fmtUsdCompact(imUsd)}
            </td>
            <td className="px-3 text-right text-[13px] text-ink-600" title={t('assetCard.ungrouped.noRateTitle')}>—</td>
            <td className="px-3 text-right text-[13px] text-ink-600" title={t('assetCard.ungrouped.notInPair')}>—</td>
            <td className="pl-3 pr-4 text-right">
              <span aria-hidden className={`pp-chevron transition-transform ${open ? 'rotate-180' : ''}`}>
                <ChevronDown size={14} aria-hidden />
              </span>
            </td>
          </tr>
        </tbody>
      </table>

      {open && (
        <div>
          <table className="w-full min-w-[880px] table-fixed border-collapse text-[12.5px] [&_td]:border-b [&_td]:border-ink-800/70 [&_td]:px-3 [&_td]:py-[9px] [&_td:first-child]:pl-4 [&_td:last-child]:pr-4 [&_tr:last-child_td]:border-b-0">
            <colgroup>
              <col style={{ width: '26%' }} />
              <col style={{ width: '17%' }} />
              <col style={{ width: '14%' }} />
              <col style={{ width: '14%' }} />
              <col style={{ width: '13%' }} />
              <col style={{ width: '16%' }} />
            </colgroup>
            <thead>
              <tr className="bg-ink-900/60 [&>th]:px-3 [&>th]:py-2.5 [&>th]:text-[12px] [&>th]:font-normal [&>th]:text-ink-300 [&>th:first-child]:pl-4 [&>th:last-child]:pr-4">
                <th className="text-left">{t('common.position')}</th>
                <th className="text-right">{t('common.size')}</th>
                <th className="text-right">{t('common.locked')}</th>
                <th className="text-right">{t('assetCard.liq.column')}</th>
                <th className="text-right">{t('common.initialMargin')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {perps.map((l) => {
                const leg = group.perpOpen.find((p) => p.symbol === l.symbol);
                const live = leg !== undefined && livePositions.has(l.symbol);
                const can = live && leg !== undefined;
                return (
                  <tr key={`p-${l.symbol}`}>
                    <td className="whitespace-nowrap">
                      <LegIdentity
                        kind="perp"
                        perp="CrossEx"
                        venue={l.venue}
                        name={prettyVenue(l.venue)}
                        sub={whole(l.share) ? t('assetCard.ungrouped.perpSubWhole') : t('assetCard.ungrouped.perpSubPart', { pct: fmtPct(l.share) })}
                        chips={
                          l.quoteTwin ? (
                            <>
                              {sideChip(l.side)}
                              <AmberTag tag={t('assetCard.ungrouped.noBorosHedge')}>{t('assetCard.ungrouped.usdcTwin')}</AmberTag>
                            </>
                          ) : (
                            sideChip(l.side)
                          )
                        }
                      />
                    </td>
                    <td className="num text-right">
                      <span title={exactSize(sizeIn(l, l.unit), l.unit, base)}>{exactSize(sizeIn(l, l.unit), l.unit, base)}</span>
                      <span className="ml-1 text-ink-500">({fmtUsdCompact(l.notionalUsd)})</span>
                    </td>
                    <td className="num text-right text-ink-600" title={t('assetCard.ungrouped.perpNoRate')}>
                      —
                    </td>
                    <td className="num text-right text-ink-600">—</td>
                    <td className="num text-right text-ink-100" title={exactUsd(l.imUsd)}>
                      {fmtUsdCompact(l.imUsd)}
                    </td>
                    <td className="whitespace-nowrap text-right">
                      <span className="inline-flex items-center gap-1">
                        {closeBtn(
                          t('assetCard.ungrouped.closePerpAria', { venue: prettyVenue(l.venue), side: sideWord(l.side) }),
                          can ? () => onCloseLeg({ kind: 'perp', leg, qty: whole(l.share) ? undefined : l.sizeBase }) : undefined,
                          !live
                            ? t('assetCard.ungrouped.notLoaded')
                            : whole(l.share)
                              ? t('assetCard.ungrouped.closePerpWhole')
                              : t('assetCard.ungrouped.closePerpSlice'),
                        )}
                        {hedgeMenu?.(l)}
                      </span>
                    </td>
                  </tr>
                );
              })}
              {yus.map((l) => {
                const leg = group.borosOpen.find((b) => b.marketId === l.marketId);
                const can = leg !== undefined;
                const days = daysToMaturity(l.maturity, nowSec);
                return (
                  <tr key={`y-${l.marketId}`} className={l.wrongSide ? WRONG_SIDE_TINT : undefined}>
                    <td className="whitespace-nowrap">
                      <LegIdentity
                        kind="boros"
                        venue={l.venue}
                        spreadVenues={l.spreadVenues}
                        name={l.spreadVenues ? spreadName(base, l.spreadVenues) : prettyVenue(l.venue)}
                        sub={
                          <span title={t('assetCard.ungrouped.yuMaturityTitle')}>
                            {fmtDateLocal(l.maturity)}
                            {days > 0 && (
                              <>
                                {' · '}
                                <span className="text-ink-200">{t('assetCard.review.days', { days })}</span>
                              </>
                            )}
                          </span>
                        }
                        chips={
                          l.wrongSide ? (
                            <>
                              {sideChip(l.side)}
                              <WrongSideTag leg={l} />
                            </>
                          ) : (
                            sideChip(l.side)
                          )
                        }
                      />
                    </td>
                    <td className="num text-right">
                      <span title={exactSize(sizeIn(l, l.unit), l.unit, base)}>{exactSize(sizeIn(l, l.unit), l.unit, base)}</span>
                      <span className="ml-1 text-ink-500">({fmtUsdCompact(l.notionalUsd)})</span>
                      {!whole(l.share) && (
                        <span className="ml-1 text-ink-500" title={shareTitle(sizeIn(l, l.unit), l.share, l.unit, base, true)}>
                          ({fmtPct(l.share)})
                        </span>
                      )}
                    </td>
                    <td className="num text-right font-semibold" title={t('assetCard.ungrouped.lockedTitle')}>
                      {l.lockedApr !== null ? (
                        <FixedRate apr={l.lockedApr} />
                      ) : (
                        <span className="font-normal text-ink-500">{t('assetCard.pending')}</span>
                      )}
                      <BorosMark leg={leg} nowSec={nowSec} />
                    </td>
                    <td className="num text-right">
                      <BorosLiq leg={leg} />
                    </td>
                    <td className="num text-right text-ink-100" title={exactUsd(l.imUsd)}>
                      {fmtUsdCompact(l.imUsd)}
                    </td>
                    <td className="whitespace-nowrap text-right">
                      {closeBtn(
                        t('assetCard.ungrouped.closeYuAria', { venue: l.spreadVenues ? spreadName(base, l.spreadVenues) : prettyVenue(l.venue), side: sideWord(l.side) }),
                        can
                          ? () =>
                              onCloseLeg({
                                kind: 'boros',
                                leg,
                                slice: rowSlice(leg, l),
                              })
                          : undefined,
                        !leg || !rowSlice(leg, l)
                          ? t('assetCard.ungrouped.closeYuWhole')
                          : t('assetCard.ungrouped.closeYuSlice'),
                      )}
                      <span className="ml-1">{excludeMenu(l)}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** What a gap asks the trader to add, as a phrase: "Long 120 ETH YU on Boros". */
function gapAsk(gap: HedgeGapRow, base: string): string {
  const side = sideWord(gap.action.startsWith('long') ? 'LONG' : 'SHORT');
  return t(gap.leg === 'boros' ? 'assetCard.gapAsk.boros' : 'assetCard.gapAsk.perp', { side, size: exactSize(gap.size, gap.unit, base) });
}

/** The chip on a leg that exists but is smaller than its partner. */
function DeficitChip({ gap, base }: { gap: HedgeGapRow; base: string }) {
  return (
    <Chip
      sm
      tone="amber"
      className="num"
      title={t('assetCard.deficitTitle', { size: exactSize(gap.size, gap.unit, base), want: exactSize(gap.want, gap.unit, base), ask: gapAsk(gap, base) })}
    >
      {t('assetCard.missingSize', { size: exactSize(gap.size, gap.unit, base) })}
    </Chip>
  );
}

/**
 * A leg that does not exist yet, drawn where it would sit, the same way a
 * Fixed Rate Pairs card draws one: a warm row, the Missing chip and held /
 * needed in the warning yellow. Only the side the trader needs to open is
 * flagged, never the surplus side.
 */
function MissingRow({ gap, base, onOpen, asPair, blocked }: { gap: HedgeGapRow; base: string; onOpen?: () => void; asPair?: boolean; blocked?: string }) {
  const boros = gap.leg === 'boros';
  return (
    <tr className="bg-warning/[0.04]">
      <td className="whitespace-nowrap">
        <LegIdentity
          venue={gap.venue}
          name={prettyVenue(gap.venue)}
          kind={gap.leg}
          sub={t('assetCard.missingRow.notOpen')}
          chips={<Chip sm tone="amber" className="num">{t('assetCard.missingSize', { size: exactSize(gap.size, gap.unit, base) })}</Chip>}
        />
      </td>
      <td className="num text-right text-warning" title={t('assetCard.heldOfTargetTitle')}>
        {heldOfTarget(Math.max(0, gap.want - gap.size), gap.want, gap.unit, base)}
      </td>
      <td className="text-right text-ink-600">—</td>
      <td className="text-right text-ink-600">—</td>
      <td className="text-right text-ink-600">—</td>
      <td className="whitespace-nowrap text-right">
        <BlockedOpen reason={blocked}>
          <button
            type="button"
            className={`btn-ghost-xs !py-[5px] ${blocked ? BLOCKED_OPEN : '!text-grass hover:!border-grass/60'}`}
            disabled={!onOpen && !blocked}
            aria-disabled={!!blocked}
            title={blocked ? undefined : onOpen ? (asPair ? t('assetCard.missingRow.opensPair') : t('assetCard.opensTicket', { ask: gapAsk(gap, base) })) : t('assetCard.ticketUnavailable')}
            onClick={blocked ? undefined : onOpen}
          >
            {asPair
              ? t(boros ? 'assetCard.missingRow.openBothBoros' : 'assetCard.missingRow.openBothPerp')
              : t(boros ? 'assetCard.missingRow.openBoros' : 'assetCard.missingRow.openPerp')}
          </button>
        </BlockedOpen>
      </td>
    </tr>
  );
}

/** The last cell of a leg row: exclude all / part / undo. */
/**
 * The per-leg edit popup. One decision — include the whole leg, or carve a
 * slice out of it — and, for a slice, the price (perp) or fixed rate (Boros)
 * it was put on at, so the remainder's entry is the weighted residual rather
 * than the venue's blended average. A slice the size of the leg IS "exclude
 * the whole leg".
 */
export function LegEditModal({
  exKey,
  label,
  unit,
  legQty,
  entry,
  entryKind,
  current,
  onExclude,
  onClose,
  legSince,
  onLegSince,
}: {
  exKey: string;
  label: string;
  unit: string;
  legQty: number;
  entry: number | null;
  entryKind: 'price' | 'rate';
  current: ExclusionEntry | undefined;
  onExclude: Props['onExclude'];
  onClose: () => void;
  /** This leg's "counted from" instant (Boros only) and its setter. */
  legSince?: number;
  onLegSince?: (sec: number | undefined) => void;
}) {
  useTranslation();
  const [sinceStr, setSinceStr] = useState(legSince && legSince > 0 ? fmtDateLocal(legSince) : '');
  const curQty = current === 'all' ? legQty : exclusionQty(current);
  const curAt = exclusionAt(current);
  const [mode, setMode] = useState<'all' | 'portion'>(current === undefined ? 'all' : 'portion');
  const [qtyStr, setQtyStr] = useState(curQty !== null ? String(curQty) : '');
  const fmtAt = (v: number) => (entryKind === 'rate' ? String(+(v * 100).toFixed(4)) : String(+v.toFixed(2)));
  const startAt = curAt;
  const [atStr, setAtStr] = useState(startAt !== null ? fmtAt(startAt) : '');
  const qty = Number(qtyStr);
  const qtyOk = Number.isFinite(qty) && qty > 0;
  const atRaw = Number(atStr);
  // A rate may be negative (negative funding); a price may not.
  const at = atStr.trim() !== '' && Number.isFinite(atRaw) && (entryKind === 'rate' || atRaw >= 0) ? (entryKind === 'rate' ? atRaw / 100 : atRaw) : null;
  const whole = mode === 'all' ? false : qtyOk && qty >= legQty;
  const slice: ExclusionEntry = whole ? (legQty > 0 ? { qty: legQty } : 'all') : at !== null ? { qty, at } : { qty };
  // Live preview of what the farm keeps.
  const preview = mode === 'portion' && qtyOk && !whole ? keptSlice({ [exKey]: slice }, exKey, legQty, entry) : null;
  const showEntry = (v: number | null) => (v === null ? t('assetCard.pending') : entryKind === 'rate' ? fmtPct(v) : fmtUsd(v));
  const save = () => {
    if (mode === 'all') onExclude(exKey, undefined);
    else if (!qtyOk) return;
    else onExclude(exKey, slice);
    if (onLegSince) {
      const sec = sinceStr ? parseDateLocal(sinceStr) : 0;
      onLegSince(Number.isFinite(sec) && sec > 0 ? sec : undefined);
    }
    onClose();
  };
  return (
    <Modal title={t('assetCard.edit.title', { label })} onClose={onClose} widthClass="w-[460px]">
      <p className="mb-5 text-[12px] leading-[1.6] text-ink-300">
        {t('assetCard.edit.intro')}
      </p>
      <div role="radiogroup" aria-label={t('assetCard.edit.includeAria')} className="seg seg-fill seg-lg mb-5 flex w-full">
        {(
          [
            ['all', t('assetCard.edit.includeAll')],
            ['portion', t('assetCard.edit.excludePortion')],
          ] as const
        ).map(([value, text]) => (
          <label
            key={value}
            data-active={mode === value}
            className="seg-btn flex-1 cursor-pointer has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-ink-300"
          >
            <input
              type="radio"
              name="leg-edit-mode"
              className="sr-only"
              checked={mode === value}
              onChange={() => setMode(value)}
            />
            {text}
          </label>
        ))}
      </div>
      {mode === 'portion' && (
        <div className="mb-5 grid grid-cols-2 gap-3">
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] text-ink-50">{t('assetCard.edit.excludeUnit', { unit })}</span>
            <span
              className={`flex h-9 items-center gap-1 rounded border bg-wash/[0.05] px-2.5 focus-within:border-info/70 ${
                qtyStr !== '' && !qtyOk ? 'border-guava/60' : 'border-ink-800/50'
              }`}
            >
              <input
                className="num min-w-0 flex-1 bg-transparent text-[14px] font-semibold text-ink-50 outline-none placeholder:text-ink-500"
                inputMode="decimal"
                autoFocus
                value={qtyStr}
                onChange={(e) => setQtyStr(e.target.value)}
                aria-label={t('assetCard.edit.qtyAria', { unit })}
              />
              <button type="button" className="btn-link shrink-0 !text-[12px] font-medium" onClick={() => setQtyStr(String(legQty))} title={t('assetCard.edit.allTitle')}>
                {t('assetCard.edit.all')}
              </button>
            </span>
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] text-ink-50">{entryKind === 'rate' ? t('assetCard.edit.atRate') : t('assetCard.edit.atPrice')}</span>
            <input
              className="num h-9 w-full rounded border border-ink-800/50 bg-wash/[0.05] px-2.5 text-[14px] font-semibold text-ink-50 outline-none focus:border-info/70"
              inputMode="decimal"
              value={atStr}
              placeholder={entry !== null ? fmtAt(entry) : undefined}
              onChange={(e) => setAtStr(e.target.value)}
              aria-label={entryKind === 'rate' ? t('assetCard.edit.rateAria') : t('assetCard.edit.priceAria')}
              title={t('assetCard.edit.atTitle')}
            />
          </label>
        </div>
      )}
      {onLegSince && (
        /* A market traded before, closed, and re-opened for THIS farm carries
           settlements the farm never earned. The date says where this
           position starts; everything earlier on this market is dropped
           from its history — settlements, fees and trade PnL alike. */
        <label className="mb-5 flex flex-col gap-2">
          <span className="text-[12px] text-ink-50">
            {t('assetCard.edit.countedFrom')} <span className="text-ink-500">{t('assetCard.edit.optional')}</span>
          </span>
          <span className="flex items-center gap-3">
            <input
              type="date"
              className="input !w-[170px]"
              value={sinceStr}
              max={fmtDateLocal(Math.floor(Date.now() / 1000))}
              onChange={(e) => setSinceStr(e.target.value)}
              aria-label={t('assetCard.edit.sinceAria')}
              title={t('assetCard.edit.sinceTitle')}
            />
            {sinceStr && (
              <button type="button" className="btn-link !text-ink-300 hover:!text-ink-200" onClick={() => setSinceStr('')}>
                {t('assetCard.edit.clear')}
              </button>
            )}
          </span>
        </label>
      )}
      <div className="mb-5 rounded bg-wash/[0.05] px-4 py-3 text-[12px] leading-[1.5]">
        {mode === 'all' ? (
          <span className="num text-ink-100">
            <Trans
              i18nKey={entry === null ? 'assetCard.edit.keepsWhole' : 'assetCard.edit.keepsWholeAt'}
              values={{ qty: fmtTokenQty(legQty, unit), entry: entry === null ? '' : showEntry(entry) }}
              components={{ b: <span className="font-semibold text-ink-50" /> }}
            />
          </span>
        ) : whole ? (
          <span className="text-gold">{t('assetCard.edit.wholeExcluded')}</span>
        ) : preview ? (
          <span className="num text-ink-100">
            <Trans
              i18nKey={preview.entry === null ? 'assetCard.edit.farmKeeps' : 'assetCard.edit.farmKeepsAt'}
              values={{ qty: fmtTokenQty(legQty * preview.keep, unit), entry: preview.entry === null ? '' : showEntry(preview.entry) }}
              components={{ b: <span className="font-semibold text-ink-50" /> }}
            />
            {preview.at !== null && preview.entry !== entry && (
              <span className="text-ink-400"> {t('assetCard.edit.was', { entry: showEntry(entry) })}</span>
            )}
          </span>
        ) : (
          <span className="text-ink-400">{t('assetCard.edit.enterQty')}</span>
        )}
      </div>
      <div className="flex items-center gap-2">
        <button type="button" className="btn flex-1 !border-transparent !bg-wash/10 hover:!bg-wash/[0.15]" onClick={onClose}>
          {t('common.cancel')}
        </button>
        <button type="button" className="btn-primary flex-1" disabled={mode === 'portion' && !qtyOk} onClick={save}>
          {t('common.save')}
        </button>
      </div>
    </Modal>
  );
}

/** The trailing cell of a leg row: Edit opens the exclude popup, Close leg
 * the close ticket for that one leg. Words, not icons — the column is as
 * wide as a figure column, and words need no tooltip to be read. */
function EditCell({
  onCloseLeg,
  closeTitle,
  leading,
  ...props
}: Omit<React.ComponentProps<typeof LegEditModal>, 'onClose'> & {
  /** Absent when the leg cannot be closed from here (no live position). */
  onCloseLeg?: () => void;
  /** Absent (the Excluded section) ⇒ no ✕ at all. */
  closeTitle?: string;
  /** An extra control before the icons (the deficit row's "open more") —
   * inside the same flex row so it centres with them. */
  leading?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const has = props.current !== undefined;
  return (
    <span className="inline-flex items-center gap-1">
      {leading}
      <button
        type="button"
        aria-label={t('assetCard.edit.editAria', { label: props.label })}
        className={`btn-ghost-xs !py-[5px] ${has ? '!text-gold' : ''}`}
        title={has ? t('assetCard.edit.partExcluded') : t('assetCard.edit.excludeTitle')}
        onClick={() => setOpen(true)}
      >
        {t('common.edit')}
      </button>
      {closeTitle && (
        <button
          type="button"
          aria-label={t('assetCard.edit.closeAria', { label: props.label })}
          className="btn-ghost-xs !py-[5px] hover:!border-guava/50 hover:!text-guava"
          title={closeTitle}
          disabled={!onCloseLeg}
          onClick={onCloseLeg}
        >
          {t('assetCard.closeLeg')}
        </button>
      )}
      {open && <LegEditModal {...props} onClose={() => setOpen(false)} />}
    </span>
  );
}

function RowExcludeMenu(props: Omit<React.ComponentProps<typeof LegEditModal>, 'onClose'>) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <DropdownMenu
        label={t('assetCard.moreActions')}
        trigger={<MoreHorizontal size={12} aria-hidden />}
        triggerClassName="btn-ghost-xs !px-1.5"
        items={[{ label: t('assetCard.edit.exclude'), onSelect: () => setOpen(true) }]}
      />
      {open && <LegEditModal {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

function OpenMoreButton({ gap, base, onOpen, blocked }: { gap: HedgeGapRow; base: string; onOpen?: () => void; blocked?: string }) {
  return (
    <BlockedOpen reason={blocked}>
      <button
        type="button"
        className={`btn-ghost-xs ${blocked ? BLOCKED_OPEN : '!text-gold hover:!border-gold/50'}`}
        disabled={!onOpen && !blocked}
        aria-disabled={!!blocked}
        title={blocked ? undefined : onOpen ? t('assetCard.opensTicket', { ask: gapAsk(gap, base) }) : t('assetCard.ticketUnavailable')}
        onClick={blocked ? undefined : onOpen}
      >
        {t('assetCard.openMore')}
      </button>
    </BlockedOpen>
  );
}


/** The first cell of every leg row: the leg's KIND as a chip, then the
 * venue with one line under it (what, or when). One shape for live, absent
 * and finished legs, so the column reads as one list. */
function LegIdentity({
  kind,
  dim,
  venue,
  spreadVenues,
  name,
  sub,
  chips,
  perp,
}: {
  kind: 'perp' | 'boros';
  perp?: string;
  venue?: string;
  spreadVenues?: [string, string] | null;
  /** A finished or absent leg — drawn quieter. */
  dim?: boolean;
  /** The venue, for rows that sit in a MIXED list (ungrouped legs, closed
   * bundles). Omitted inside a bundle: every leg there is the same exchange,
   * which the bundle row above already names, so repeating it per row said
   * nothing new — the same argument as the side chip. With no name the
   * sub-line is promoted, so the cell never leads with a blank line. */
  name?: string;
  sub: React.ReactNode;
  chips?: React.ReactNode;
}) {
  const boros = kind === 'boros';
  const named = Boolean(name);
  return (
    // max-w-full + min-w-0 + flex-wrap: in a fixed-width column a long name
    // ("ETH Spread HL-GATE") plus its chips wraps the chips to a second line
    // instead of running into the Size column.
    <span className="inline-flex max-w-full items-center gap-3 leading-none">
      {/* The leg-kind marker tells Boros (the `info` blue) from a perp (a
          neutral grey wash), so a mixed list reads as two kinds at a glance.
          It is NOT a status, so it stays off the grass/guava axis that means
          good/bad everywhere else. A leg that isn't there yet keeps the
          dashed outline instead of a fill, which is how the mock draws an
          absent thing — absence outranks kind, so `dim` drops the colour. */}
      <LegKind boros={boros} dim={dim} className="w-[52px]" perp={perp} />
      <span className="flex min-w-0 flex-col gap-1">
        <span className="flex flex-wrap items-center gap-x-[7px] gap-y-1">
          {named ? (
            <span className={`inline-flex items-center gap-[7px] text-[12.5px] font-medium leading-none ${dim ? 'text-ink-200' : 'text-ink-50'}`}>
              {venue && <span className={`inline-flex ${dim ? 'opacity-60' : ''}`}>{spreadVenues ? <SpreadIcon venues={spreadVenues} /> : <VenueIcon venue={venue} size={16} />}</span>}
              {name}
            </span>
          ) : (
            <span className={`num text-[12.5px] font-medium leading-none ${dim ? 'text-ink-200' : 'text-ink-50'}`}>{sub}</span>
          )}
          {chips}
        </span>
        {named && <span className="num text-[11px] leading-none text-ink-400">{sub}</span>}
      </span>
    </span>
  );
}

/** The one header row over a bundles list — the mock's flat table: the column
 * names live here once, and each bundle under it is a plain hairline row. */
function BundleListHeader() {
  return (
    <div className="overflow-x-auto px-px">
      <table className="w-full min-w-[880px] table-fixed border-collapse">
        <BundleColGroup />
        <thead>
          <tr className="[&>th]:h-9 [&>th]:px-3 [&>th]:text-[12px] [&>th]:font-normal [&>th]:text-ink-300 [&>th:first-child]:pl-4 [&>th:last-child]:pr-4">
            <th className="text-left">{t('common.venue')}</th>
            <th className="text-right">
              <span className="tip-label" title={t('assetCard.bundleHead.notionalTitle')}>{t('common.notional')}</span>
            </th>
            <th className="text-right">
              <span className="tip-label" title={t('assetCard.bundleHead.fixedAprTitle')}>{t('assetCard.bundleHead.fixedApr')}</span>
            </th>
            <th className="text-right">
              <span className="tip-label" title={t('assetCard.bundleHead.fundingTitle')}>{t('assetCard.bundleHead.funding')}</span>
            </th>
            <th className="text-right">
              <span className="tip-label" title={t('assetCard.bundleHead.tradeTitle')}>{t('assetCard.bundleHead.tradePnl')}</span>
            </th>
            <th />
          </tr>
        </thead>
      </table>
    </div>
  );
}

/** The six columns a bundle and its legs share — identity, then the four
 * figures (each leg column sums to the bundle figure above it), then the
 * actions. Declared once so the two tables cannot drift apart. */
function BundleColGroup() {
  return (
    <colgroup>
      <col style={{ width: '24%' }} />
      <col style={{ width: '12%' }} />
      <col style={{ width: '14%' }} />
      <col style={{ width: '15%' }} />
      <col style={{ width: '14%' }} />
      <col style={{ width: '21%' }} />
    </colgroup>
  );
}



function PerpRow({
  leg,
  base,
  exclusions,
  onClose,
  deficit,
  onOpenMore,
}: {
  leg: AssetPerpOpen;
  base: string;
  exclusions: Exclusions;
  /** Opens the single-leg close ticket; absent while the live position is
   * not loaded (there is nothing to size the close against). */
  onClose?: () => void;
  /** This leg is smaller than its partner on the venue. */
  deficit?: HedgeGapRow;
  onOpenMore?: () => void;
}) {
  const key = perpKey(leg.symbol);
  const slice = keptSlice(exclusions, key, leg.qty, leg.entryPrice);
  const part = unhedgedPartOf(leg, exclusions);
  const exFrac = 1 - slice.keep;
  const hedgeTitle = t('assetCard.hedgeBox.bundlesHedgeTitle');
  return (
    <tr className="group">
      <td className="whitespace-nowrap">
        {/* The side is on the bundle row above; every leg of a bundle
            shares it, so repeating it per row said nothing new. */}
        <LegIdentity
          venue={leg.venue}
          name={prettyVenue(leg.venue)}
          kind="perp"
          sub="CrossEx"
          chips={deficit && <DeficitChip gap={deficit} base={base} />}
        />
      </td>
      {/* The KEPT slice: the farm's size and its entry once any excluded
          slice is carved out at its own price. The whole leg is on hover. */}
      <td className="num whitespace-nowrap text-right" title={exFrac > 0 ? `${hedgeTitle}\t${fmtTokenQty(exFrac * leg.qty, base)}` : undefined}>
        {fmtTokenQty(part.qty, base)}
        <span className="ml-1 text-ink-500">({fmtUsdCompact(part.notionalUsd)})</span>
        {exFrac > 0 && <span className="ml-1 text-ink-400" title={hedgeTitle}>{t('assetCard.row.ofQty', { qty: fmtTokenQty(leg.qty, base) })}</span>}
      </td>
      <td className="num text-right text-ink-100" title={slice.at !== null && slice.entry !== leg.entryPrice ? t('assetCard.row.venueAvgTitle', { avg: fmtUsd(leg.entryPrice), qty: fmtTokenQty(exFrac * leg.qty, base), at: fmtUsd(slice.at) }) : undefined}>
        {leg.entryPrice > 0 && leg.markPrice > 0
          ? `${fmtUsd(slice.entry)} → ${fmtUsd(leg.markPrice)}`
          : '—'}
      </td>
      <td
        className="num text-right"
        title={t('assetCard.row.perpFundingTitle', { funding: fmtUsd(part.fundingUsd), fees: fmtUsd(part.feesUsd), im: fmtUsd(part.imUsd) })}
      >
        <SignedNumber value={part.fundingUsd} format={fmtUsd} />
      </td>
      <td className="num text-right" title={t('assetCard.row.upnlTitle')}>
        <SignedNumber value={part.upnlUsd} format={fmtUsd} />
      </td>
      <td className="whitespace-nowrap text-right">
        <span className="inline-flex items-center gap-1">
          {deficit && <OpenMoreButton gap={deficit} base={base} onOpen={onOpenMore} />}
          <button
            type="button"
            aria-label={t('assetCard.ungrouped.closePerpAria', { venue: prettyVenue(leg.venue), side: sideWord(leg.side) })}
            className="btn-ghost-xs !py-[5px] hover:!border-guava/50 hover:!text-guava"
            title={onClose ? t('assetCard.ungrouped.closePerpWhole') : t('assetCard.ungrouped.notLoaded')}
            disabled={!onClose}
            onClick={onClose}
          >
            {t('assetCard.closeLeg')}
          </button>
        </span>
      </td>
    </tr>
  );
}

/** A short held wholly as the Boros collateral hedge. Its funding counts in the
 * bundle; its price PnL does not (it offsets the collateral's own move), so
 * that cell is a dash. It is closed from the Boros collateral box. */
function HedgeLegRow({ leg, base, exclusions }: { leg: AssetPerpOpen; base: string; exclusions: Exclusions }) {
  const slice = hedgeSliceOf(leg, exclusions);
  if (!slice) return null;
  const at = exclusionAt(exclusions[perpKey(leg.symbol)]) ?? leg.entryPrice;
  return (
    <tr>
      <td className="whitespace-nowrap">
        <LegIdentity venue={leg.venue} kind="perp" sub={t('assetCard.hedgeBox.bundlesHedgeTitle')} />
      </td>
      <td className="num whitespace-nowrap text-right">
        {fmtTokenQty(leg.qty, base)}
        <span className="ml-1 text-ink-500">({fmtUsdCompact(leg.notionalUsd)})</span>
      </td>
      <td className="num text-right text-ink-100">{at > 0 && leg.markPrice > 0 ? `${fmtUsd(at)} → ${fmtUsd(leg.markPrice)}` : '—'}</td>
      <td
        className="num text-right"
        title={t('assetCard.row.perpFundingTitle', { funding: fmtUsd(slice.fundingUsd), fees: fmtUsd(slice.feesUsd), im: fmtUsd(slice.imUsd) })}
      >
        <SignedNumber value={slice.fundingUsd} format={fmtUsd} />
      </td>
      <td className="num text-right text-ink-600" title={t('assetCard.hedgeBox.pricePnlTitle')}>
        —
      </td>
      <td />
    </tr>
  );
}

function BorosRow({
  leg,
  windowedGrossUsd,
  windowedFeesUsd,
  windowedRebateUsd,
  exclusions,
  onExclude,
  onClose,
  deficit,
  blocked,
  onOpenMore,
  base,
  legSince,
  onLegSince,
  settledIn,
}: {
  leg: AssetBorosOpen;
  settledIn?: string;
  /** This market's settle+trade GROSS inside the window — the exact number
   * that feeds PnL (the leg's own cumulative is a different window). Split
   * kept for the tooltip: a PARTIAL close's trade PnL rides here. */
  windowedGrossUsd: { gross: number; settle: number; trade: number } | null;
  /** This market's settle + trade fees inside the window — a MEMO on the row
   * (Boros fees are attributable per market); charged once, in COST. */
  windowedFeesUsd: number | null;
  /** This market's settlement-fee rebate inside the window — a credit added
   * back to PnL. 0/null when the account is not rebated. */
  windowedRebateUsd?: number | null;
  exclusions: Exclusions;
  onExclude: Props['onExclude'];
  onClose: () => void;
  deficit?: HedgeGapRow;
  blocked?: string;
  onOpenMore?: () => void;
  base: string;
  legSince?: number;
  onLegSince?: (sec: number | undefined) => void;
}) {
  const key = borosKey(leg.marketId);
  const slice = keptSlice(exclusions, key, leg.sizeToken, leg.entryApr);
  const exFrac = 1 - slice.keep;
  return (
    <tr className="group">
      <td className="whitespace-nowrap">
        <LegIdentity
          venue={leg.venue}
          spreadVenues={leg.spreadVenues}
          name={leg.spreadVenues ? spreadName(base, leg.spreadVenues) : prettyVenue(leg.venue)}
          kind="boros"
          chips={
            <>
              {deficit && <DeficitChip gap={deficit} base={base} />}
            </>
          }
          sub={
            <span title={t('assetCard.row.yuMaturityTitle')}>
              {fmtDateLocal(leg.maturity)}
              {(() => {
                const days = daysToMaturity(leg.maturity, Date.now() / 1000);
                return days > 0 ? (
                  <>
                    {' · '}
                    <span className="text-ink-200">{t('assetCard.review.days', { days })}</span>
                  </>
                ) : null;
              })()}
            </span>
          }
        />
      </td>
      <td className="num text-right" title={exFrac > 0 ? t('assetCard.row.wholeLegTitle', { qty: fmtTokenQty(leg.sizeToken, leg.collateral), usd: fmtUsdCompact(leg.notionalUsd), excluded: fmtTokenQty(exFrac * leg.sizeToken, leg.collateral) }) : undefined}>
        {fmtTokenQty(leg.sizeToken * slice.keep, leg.collateral)}
        <span className="ml-1 text-ink-500">({fmtUsdCompact(leg.notionalUsd * slice.keep)})</span>
        {exFrac > 0 && <span className="ml-1 text-gold" title={t('assetCard.row.partExcludedTitle')}>{t('assetCard.row.ofQty', { qty: fmtTokenQty(leg.sizeToken, leg.collateral) })}</span>}
      </td>
      <td className="num text-right text-ink-100" title={leg.entryApr !== null && slice.at !== null && slice.entry !== leg.entryApr ? t('assetCard.row.venueAvgTitle', { avg: fmtPct(leg.entryApr), qty: fmtTokenQty(exFrac * leg.sizeToken, leg.collateral), at: fmtPct(slice.at) }) : undefined}>
        {settledIn ? (
          <span className="text-ink-400">{t('assetCard.row.inSettled', { name: settledIn })}</span>
        ) : (
          <>
            {slice.entry !== null ? fmtPct(slice.entry) : <span className="text-ink-500">{t('assetCard.pending')}</span>} → {fmtPct(leg.markApr)}
            <BorosLiq leg={leg} inline />
          </>
        )}
      </td>
      <td
        className="num text-right"
        title={
          windowedGrossUsd === null
            ? t('assetCard.row.noSettleTitle', { mtm: fmtUsd(leg.mtmUsd), im: fmtUsd(leg.imUsd) })
            : t('assetCard.row.settledTitle', { lifetime: fmtUsd(leg.settleUsd), mtm: fmtUsd(leg.mtmUsd), im: fmtUsd(leg.imUsd) })
        }
      >
        {settledIn ? (
          <span className="text-ink-400">{t('assetCard.row.inSettled', { name: settledIn })}</span>
        ) : windowedGrossUsd === null ? (
          <span className="text-ink-600">—</span>
        ) : (
          <SignedNumber value={windowedGrossUsd.settle} format={fmtUsd} />
        )}
        {windowedFeesUsd !== null && windowedFeesUsd > 0 && (
          <div
            className="text-[10px] text-ink-500"
            title={t('assetCard.row.settleFeesTitle')}
          >
            {t('assetCard.row.settleFees', { usd: fmtUsd(windowedFeesUsd) })}
          </div>
        )}
        {windowedRebateUsd != null && windowedRebateUsd > 0 && (
          <div
            className="text-[10px] text-grass"
            title={t('assetCard.row.rebateTitle')}
          >
            {t('assetCard.row.rebate', { usd: fmtUsd(windowedRebateUsd) })}
          </div>
        )}
      </td>
      {/* Realised rate PnL from a partial close — its own column, never
          folded into the settlement figure, so the settled column sums to
          the Fixed funding bar and this one to the Boros trade bar. */}
      <td className="num text-right" title={t('assetCard.row.tradePartTitle')}>
        {windowedGrossUsd !== null && Math.abs(windowedGrossUsd.trade) >= 0.005 ? (
          <SignedNumber value={windowedGrossUsd.trade} format={fmtUsd} />
        ) : (
          <span className="text-ink-600">—</span>
        )}
      </td>
      <td className="whitespace-nowrap text-right">
        <EditCell
          leading={deficit && <OpenMoreButton gap={deficit} base={base} onOpen={onOpenMore} blocked={blocked} />}
          exKey={key}
          label={leg.spreadVenues ? spreadName(base, leg.spreadVenues) : `${prettyVenue(leg.venue)} ${sideWord(leg.side)} YU`}
          unit={leg.collateral}
          legQty={leg.sizeToken}
          entry={leg.entryApr}
          entryKind="rate"
          current={exclusions[key]}
          onExclude={onExclude}
          legSince={legSince}
          onLegSince={onLegSince}
          onCloseLeg={onClose}
          closeTitle={t('assetCard.ungrouped.closeYuWhole')}
        />
      </td>
    </tr>
  );
}

function HistoryEvent({ chip, name, sub }: { chip: React.ReactNode; name: string; sub: React.ReactNode }) {
  return (
    <span className="flex min-w-0 flex-col gap-1 leading-none">
      <span className="inline-flex flex-wrap items-center gap-[7px] text-[12.5px] font-medium text-ink-50">
        {chip}
        {name}
      </span>
      <span className="num text-[11px] text-ink-400">{sub}</span>
    </span>
  );
}

/** A finished YU market at this venue — matured, or closed early — with
 * the same columns as a live leg so the two read as one list. */
function InactiveBorosRow({
  h,
  leg,
  keep,
  base,
  nowSec,
  exclusions,
  onExclude,
}: {
  h: AssetBorosHistory;
  /** The chain's record of the position, when it still lists one: a
   * matured leg stays on-chain until settled, and it is the only place the
   * locked rate and side survive (fills carry no rate). */
  leg?: AssetBorosOpen;
  keep: number;
  base: string;
  nowSec: number;
  exclusions: Exclusions;
  onExclude: Props['onExclude'];
}) {
  const key = borosKey(h.marketId);
  const matured = h.maturity < nowSec;
  const unit = leg?.collateral ?? '';
  // The chain's record while it lists the position; else the rate replayed
  // from the opening fills (the server's entryApr), which outlives it.
  const entryApr = leg?.entryApr ?? h.entryApr ?? null;
  const side = leg?.side ?? h.side ?? null;
  return (
    <tr className="text-ink-300">
      <td className="whitespace-nowrap">
        <HistoryEvent
          chip={
            <Chip sm tone="neutral" title={matured ? t('assetCard.row.maturedOn', { date: fmtDateLocal(h.maturity) }) : t('assetCard.row.closedEarly', { date: fmtDateLocal(h.maturity) })}>
              {matured ? t('assetCard.maturedChip') : t('assetCard.row.closed')}
            </Chip>
          }
          name={h.spreadVenues ? spreadName(base, h.spreadVenues) : t('assetCard.history.borosName', { venue: prettyVenue(h.venue) })}
          sub={
            matured
              ? t('assetCard.history.heldToMaturity', { date: fmtDateLocal(h.maturity) })
              : t('assetCard.row.closedEarly', { date: fmtDateLocal(h.maturity) })
          }
        />
      </td>
      <td className="num text-right" title={t('assetCard.row.peakTitle')}>
        {(h.peakNotionalUsd ?? 0) > 0 ? (
          <>
            {fmtTokenQty((h.peakSizeToken ?? 0) * keep, unit)}
            <span className="ml-1 text-ink-500">({fmtUsdCompact((h.peakNotionalUsd ?? 0) * keep)})</span>
          </>
        ) : (
          <span className="text-ink-600">—</span>
        )}
      </td>
      {/* The rate it was locked at — the number a matured leg is judged by.
          Known while the chain still lists the position; a market closed
          early and gone from the account has no record left to read. */}
      <td className="num text-right" title={entryApr !== null ? t('assetCard.row.lockedFixed', { pct: side ? fixedRateText(t, side === 'SHORT' ? entryApr : -entryApr) : fmtPct(entryApr) }) : t('assetCard.row.noOpenFill')}>
        {entryApr !== null ? (
          <>
            {/* Worded by the cash flow, as on every other locked rate: a short
                entered below zero pays. */}
            {side ? <FixedRate apr={side === 'SHORT' ? entryApr : -entryApr} /> : fmtPct(entryApr)}
            <div className="text-[10px] text-ink-500">{t('assetCard.row.locked')}</div>
          </>
        ) : (
          <span className="text-ink-600">—</span>
        )}
      </td>
      <td className="num text-right" title={t('assetCard.row.settleNetTitle')}>
        <SignedNumber value={h.settleUsd * keep} format={fmtUsd} />
        {h.settleFeeUsd * keep > 0 && (
          <div className="text-[10px] text-ink-500">{t('assetCard.row.settleFees', { usd: fmtUsd(h.settleFeeUsd * keep) })}</div>
        )}
        {(h.rebateUsd ?? 0) * keep > 0 && (
          <div className="text-[10px] text-grass">{t('assetCard.row.rebate', { usd: fmtUsd((h.rebateUsd ?? 0) * keep) })}</div>
        )}
      </td>
      <td className="num text-right" title={t('assetCard.row.tradeEarlyTitle')}>
        {Math.abs((h.tradePnlUsd + h.tradeFeeUsd) * keep) >= 0.005 ? (
          <SignedNumber value={(h.tradePnlUsd + h.tradeFeeUsd) * keep} format={fmtUsd} />
        ) : (
          <span className="text-ink-600">—</span>
        )}
      </td>
      <td className="whitespace-nowrap text-right">
        {/* Editable even though it is finished: an exclusion set while the
            leg was live must stay reachable once it has matured. */}
        <EditCell
          exKey={key}
          label={`${prettyVenue(h.venue)} YU · ${fmtDateLocal(h.maturity)}`}
          unit={base}
          legQty={h.peakSizeToken ?? 0}
          entry={entryApr}
          entryKind="rate"
          current={exclusions[key]}
          onExclude={onExclude}
        />
      </td>
    </tr>
  );
}

/** A closed perp position at this venue, in the live row's columns. */
function ClosedPerpRow({ row, base }: { row: AssetPerpClosedRow & { symbol: string; venue: string; older?: number }; base: string }) {
  const severalCloses = row.older === undefined && closedRowSeveralCloses(row);
  return (
    <tr className="text-ink-300">
      <td className="whitespace-nowrap">
        <HistoryEvent
          chip={
            <Chip sm tone="neutral" title={row.complete ? t('assetCard.row.wholeClosed') : t('assetCard.row.partClosed')}>
              {t('assetCard.row.closed')}
            </Chip>
          }
          name={t('assetCard.history.perpName', { venue: prettyVenue(row.venue) })}
          sub={
            row.older !== undefined
              ? t('assetCard.history.olderCloses', { count: row.older })
              : `CrossEx · ${row.closedAt !== null ? fmtDateLocal(row.closedAt) : '—'}`
          }
        />
      </td>
      {row.older !== undefined ? (
        <td colSpan={2} />
      ) : severalCloses ? (
        <td colSpan={2} className="text-right text-ink-500">
          <span className="tip-label" title={t('assetCard.history.severalClosesTitle')}>
            {t('assetCard.history.severalCloses')}
          </span>
        </td>
      ) : (
        <>
          <td className="num text-right">{fmtTokenQty(row.qty, base)}</td>
          <td className="num text-right">{fmtUsd(row.openPx)} → {fmtUsd(row.closePx)}</td>
        </>
      )}
      <td className="num text-right" title={t('assetCard.row.fundingFeesTitle', { funding: fmtUsd(row.fundingUsd), fees: fmtUsd(row.feesUsd) })}>
        {row.dedupedIntoOpen ? (
          <span className="text-ink-600" title={t('assetCard.row.bookedOnOpen')}>{t('assetCard.row.inOpen')}</span>
        ) : (
          <SignedNumber value={row.fundingUsd} format={fmtUsd} />
        )}
      </td>
      <td className="num text-right" title={t('assetCard.row.closePriceTitle')}>
        <SignedNumber value={row.priceUsd} format={fmtUsd} />
      </td>
      <td />
    </tr>
  );
}

interface Bundle {
  venue: string;
  perps: AssetPerpOpen[];
  boros: AssetBorosOpen[];
  spreadHedges: AssetBorosOpen[];
  inactiveBoros: AssetBorosHistory[];
  closedPerps: (AssetPerpClosedRow & { symbol: string; venue: string; older?: number })[];
  gapsHere: HedgeGapRow[];
  hedge: VenueHedge | undefined;
  /** Live: any open perp or active YU. Otherwise the bundle is closed. */
  active: boolean;
  notionalUsd: number;
  /** What the notional is of — the perp's size, else the YU legs' kept
   * size — in the unit its rows print. Zero when there is neither. */
  sizeToken: number;
  sizeUnit: string;
  sizeKind: 'perp' | 'yu';
  /** The venue's floating funding right now, read off its live YU legs —
   * the rate the fixed lock is measured against. Null without YU. */
  floatingApr: number | null;
  /** Signed blended fixed rate on the live YU legs, net of settle fees;
   * + receives, − pays. Null without YU. */
  fixedApr: number | null;
  ratePending: boolean;
  /** Perp funding + Boros settlements, live and finished — this venue's
   * share of the Fixed funding bar. */
  settleUsd: number;
  /** Everything that is PnL but not funding: Boros realised rate PnL (gross
   * of its fee) + perp realised price PnL on closes + perp uPnL — this
   * venue's share of the Boros-trade and perp-basis bars. */
  tradePnlUsd: number;
  /** Perp fees + Boros trade fees, live and finished. */
  feesUsd: number;
  historySettleUsd: number;
  historyTradeUsd: number;
  /** The collateral hedge's funding at this venue, inside settleUsd. */
  hedgeSettleUsd: number;
  /** Shorts here that are wholly the Boros collateral hedge: off the perp rows,
   * shown on their own so the hedge funding above has a row to come from. */
  hedgeLegs: AssetPerpOpen[];
  /** Live only through such a short: no arbitrage leg here, so it is not
   * counted as a funding bundle. */
  hedgeOnly: boolean;
}

/**
 * One FUNDING BUNDLE: an exchange's perp and every YU leg hedging it, at
 * every maturity, as one card — what the venue holds, the fixed rate it is
 * hedged at (blended across maturities), what it has settled and what its
 * trading made or cost. Expands to the legs. A perp with no YU, or YU with
 * no perp, is still a bundle: the missing side is drawn dimmed with the one
 * action that completes it (never a reduction).
 */
function BundleCard({
  b,
  base,
  nowSec,
  defaultOpen,
  histByMarket,
  chainLegs,
  histKeep,
  exclusions,
  onExclude,
  legSince,
  onLegSince,
  livePositions,
  onCloseLeg,
  deficitFor,
  armGap,
  gapNet,
  gapFlip,
  pairPartner,
  multiVenue,
}: {
  b: Bundle;
  base: string;
  nowSec: number;
  defaultOpen: boolean;
  histByMarket: Map<number, AssetBorosHistory>;
  /** Every Boros position the chain still lists, matured ones included —
   * the locked rate of a finished leg lives only there. */
  chainLegs: Map<number, AssetBorosOpen>;
  histKeep: (h: AssetBorosHistory) => number;
  exclusions: Exclusions;
  onExclude: Props['onExclude'];
  legSince?: Record<string, number>;
  onLegSince?: Props['onLegSince'];
  livePositions: Map<string, CrossexPosition>;
  onCloseLeg: (target: CloseLegTarget) => void;
  deficitFor: (venue: string, leg: 'perp' | 'boros') => HedgeGapRow | undefined;
  armGap: (g: HedgeGapRow) => (() => void) | undefined;
  gapNet: (g: HedgeGapRow) => NamedNet | null;
  gapFlip: (g: HedgeGapRow) => string | undefined;
  pairPartner: (g: HedgeGapRow) => HedgeGapRow | undefined;
  /** More than one live bundle on this asset — the perps' price PnL cancels
   * across them, which is what the Trade PnL caption says. */
  multiVenue?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const side = b.perps[0]?.side ?? b.boros[0]?.side ?? null;
  const missing = b.gapsHere.filter((g) => g.kind === 'missing');
  const maturities = [...new Set([...b.boros, ...b.spreadHedges].map((l) => l.maturity))].sort((x, y) => x - y);
  const keptOf = (l: AssetBorosOpen) => {
    const keep = 1 - excludedFraction(exclusions, borosKey(l.marketId), l.sizeToken);
    if (!(keep < 1)) return undefined;
    return { sizeToken: Number((l.sizeToken * keep).toPrecision(12)), notionalUsd: l.notionalUsd * keep, share: keep };
  };
  return (
    <div className="overflow-x-auto rounded-lg bg-wash/[0.05]">
      {/* The bundle row is a one-row table on the SAME column widths as the
          leg table below, so each figure sits over the leg column it sums:
          Notional over Size, Fixed APR over Entry → Mark, and so on. */}
      <table className="w-full min-w-[880px] table-fixed border-collapse">
        <BundleColGroup />
        <tbody>
          <tr
            className="cursor-pointer transition-colors hover:bg-wash/[0.03] [&>td]:py-3 [&>td]:align-middle"
            onClick={() => setOpen((v) => !v)}
          >
            <td className="pl-4 pr-3">
              {/* The VENUE is the row's subject, so it leads at full weight with
                  its mark; the side rides beside it as a small coloured word
                  (the mock's `dir-label`). It used to be a boxed chip in a
                  fixed 64px column ahead of the name, which made the side look
                  like the subject and pushed every venue off the left edge. */}
              <div className="flex min-w-0 items-center gap-3">
                <button
                  type="button"
                  aria-expanded={open}
                  className="flex min-w-0 flex-col gap-1.5 text-left leading-none"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpen((v) => !v);
                  }}
                >
                  <span className="inline-flex flex-wrap items-center gap-[7px]">
                    <span className={b.active ? undefined : 'opacity-70'}>
                      <VenueIcon venue={b.venue} size={20} />
                    </span>
                    <span className={`text-[13.5px] font-semibold leading-none ${b.active ? 'text-ink-50' : 'text-ink-200'}`}>
                      {prettyVenue(b.venue)}
                    </span>
                    {side && (
                      <b
                        className={`text-[11px] font-semibold leading-none tracking-[0.04em] ${
                          side === 'LONG' ? 'text-grass' : 'text-guava'
                        }`}
                      >
                        {sideUpper(side)}
                      </b>
                    )}
                    {/* Badges only for a PROBLEM: the card's own "hedged ✓" already
                        covers the healthy case, and a tick on every row is noise.
                        Tags, not a sub-line of amber words — a second line of
                        text per row cost height for nothing (his call). */}
                    {missing.map((g) => (
                      <Chip key={g.leg} sm tone="amber" title={t('assetCard.bundle.completeTitle', { ask: gapAsk(g, base) })}>
                        {g.leg === 'boros' ? t('assetCard.bundle.borosMissing') : t('assetCard.bundle.perpMissing')}
                      </Chip>
                    ))}
                    {b.gapsHere.filter((g) => g.kind === 'deficit').map((g) => (
                      <DeficitChip key={`d-${g.leg}`} gap={g} base={base} />
                    ))}
                    {b.hedgeOnly && <Chip sm tone="neutral">{t('assetCard.hedgeBox.bundlesHedgeTitle')}</Chip>}
                    {!b.active && <Chip sm tone="neutral">{t('assetCard.row.closed')}</Chip>}
                  </span>
                  {maturities.length > 0 && (
                    <span className="num text-[11.5px] leading-none text-ink-400">
                      {t('assetCard.bundle.active', { n: maturities.length })}
                    </span>
                  )}
                </button>
              </div>
            </td>
            <td
              className="px-3 text-right"
              title={`${t('assetCard.bundleHead.notionalTitle')}${b.notionalUsd > 0 ? `\n${exactUsd(b.notionalUsd)}${b.sizeToken > 0 ? t('assetCard.bundle.onQty', { qty: exactQty(b.sizeToken, b.sizeUnit) }) : ''}` : ''}`}
            >
              <div className="num text-[14px] font-medium leading-none text-ink-50">
                {b.notionalUsd > 0 ? fmtUsdCompact(b.notionalUsd) : <span className="text-ink-600">—</span>}
              </div>
            </td>
            <td
              className="px-3 text-right"
              title={t('assetCard.bundleHead.fixedAprTitle')}
            >
              <div className="num text-[14px] font-medium leading-none">
                {b.fixedApr !== null ? (
                  <FixedRate apr={b.fixedApr} />
                ) : b.ratePending ? (
                  <span className="text-ink-500">{t('assetCard.pending')}</span>
                ) : (
                  <span className="text-ink-600">—</span>
                )}
              </div>
            </td>
            <td
              className="px-3 text-right"
              title={`${t('assetCard.bundleHead.funding')}\t${fmtUsd(b.settleUsd)}\n${t('assetCard.bundle.tradingFees')}\t${b.feesUsd > 0 ? `−${fmtUsd(b.feesUsd)}` : fmtUsd(0)}`}
            >
              <div className="num text-[14px] font-medium leading-none">
                <SignedNumber value={b.settleUsd} format={fmtUsd} />
              </div>
              {b.active && Math.abs(b.historySettleUsd) >= 0.005 && (
                <div className="num mt-1 whitespace-nowrap text-[10px] text-ink-500">
                  {t('assetCard.history.incl', { usd: fmtUsd(b.historySettleUsd) })}
                </div>
              )}
              {Math.abs(b.hedgeSettleUsd) >= 0.005 && (
                <div className="num mt-1 whitespace-nowrap text-[10px] text-ink-500">
                  {t('assetCard.bundle.inclHedge', { usd: fmtUsd(b.hedgeSettleUsd) })}
                </div>
              )}
            </td>
            <td
              className="px-3 text-right"
              title={`${t('assetCard.bundleHead.tradeTitle')}${
                multiVenue && Math.abs(b.tradePnlUsd) >= 0.005 ? `\n${t('assetCard.bundle.offsets')}` : ''
              }`}
            >
              <div className="num text-[14px] font-medium leading-none">
                {Math.abs(b.tradePnlUsd) >= 0.005 ? (
                  <SignedNumber value={b.tradePnlUsd} format={fmtUsd} />
                ) : (
                  <span className="text-ink-600">—</span>
                )}
              </div>
              {b.active && Math.abs(b.historyTradeUsd) >= 0.005 && (
                <div className="num mt-1 whitespace-nowrap text-[10px] text-ink-500">
                  {t('assetCard.history.incl', { usd: fmtUsd(b.historyTradeUsd) })}
                </div>
              )}
            </td>
            <td className="pl-3 pr-4 text-right">
              <span aria-hidden className={`pp-chevron transition-transform ${open ? 'rotate-180' : ''}`}>
                <ChevronDown size={14} aria-hidden />
              </span>
            </td>
          </tr>
        </tbody>
      </table>

      {open && (
        // The legs hang off their venue: indented, and tied to it by one
        // continuous rule down the left (the mock's leg sub-rows).
        <div className="relative border-t border-wash/10 before:absolute before:bottom-3 before:left-[25px] before:top-3 before:w-0.5 before:bg-ink-700 before:content-['']">
          {/* The legs: a nested table on the card's own ground, its header
              on a darker band. */}
          <table className="w-full min-w-[880px] table-fixed border-collapse text-[12.5px] [&_td]:border-b [&_td]:border-ink-800/70 [&_td]:px-3 [&_td]:py-[9px] [&_td:first-child]:pl-[46px] [&_td:last-child]:pr-4 [&_tr:last-child_td]:border-b-0">
            <BundleColGroup />
            <thead>
              <tr className="[&>th]:px-3 [&>th]:py-2.5 [&>th]:text-[12px] [&>th]:font-normal [&>th]:text-ink-300 [&>th:first-child]:pl-[46px] [&>th:last-child]:pr-4">
                <th className="text-left">{t('common.position')}</th>
                <th className="text-right">{t('common.size')}</th>
                <th className="text-right">{t('assetCard.bundle.entryMark')}</th>
                <th className="text-right">{t('assetCard.bundle.fundingSettled')}</th>
                <th className="text-right">{t('assetCard.bundle.upnlTrade')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {/* A deficit is a VENUE fact (perp vs the sum of its YU legs), so its
                  chip and "open more" sit on the first leg of that side only —
                  on every YU row it read as several separate shortfalls. */}
              {b.perps.map((l, i) => (
                <PerpRow
                  key={l.symbol}
                  leg={l}
                  base={base}
                  exclusions={exclusions}
                  onClose={livePositions.has(l.symbol) ? () => onCloseLeg(perpCloseOf(l, exclusions)) : undefined}
                  deficit={i === 0 ? deficitFor(l.venue, 'perp') : undefined}
                  onOpenMore={(() => { const g = i === 0 ? deficitFor(l.venue, 'perp') : undefined; return g ? armGap(g) : undefined; })()}
                />
              ))}
              {b.hedgeLegs.map((l) => (
                <HedgeLegRow key={l.symbol} leg={l} base={base} exclusions={exclusions} />
              ))}
              {missing.filter((g) => g.leg === 'perp').map((g) => (
                <MissingRow key="missing-perp" gap={g} base={base} onOpen={armGap(g)} asPair={!!pairPartner(g)} />
              ))}
              {b.boros.map((l, i) => (
                <BorosRow
                  key={l.marketId}
                  leg={l}
                  base={base}
                  deficit={i === 0 ? deficitFor(l.venue, 'boros') : undefined}
                  blocked={(() => { const g = i === 0 ? deficitFor(l.venue, 'boros') : undefined; if (!g) return undefined; const n = gapNet(g); return n ? excludedNetText(n) : gapFlip(g); })()}
                  onOpenMore={(() => { const g = i === 0 ? deficitFor(l.venue, 'boros') : undefined; return g ? armGap(g) : undefined; })()}
                  onClose={() => onCloseLeg({ kind: 'boros', leg: l, slice: keptOf(l) })}
                  windowedGrossUsd={(() => {
                    const h = histByMarket.get(l.marketId);
                    if (!h) return null;
                    const keep = histKeep(h);
                    const settle = h.settleUsd * keep;
                    const trade = (h.tradePnlUsd + h.tradeFeeUsd) * keep;
                    return { gross: settle + trade, settle, trade };
                  })()}
                  windowedFeesUsd={(() => {
                    const h = histByMarket.get(l.marketId);
                    return h ? h.settleFeeUsd * histKeep(h) : null;
                  })()}
                  windowedRebateUsd={(() => {
                    const h = histByMarket.get(l.marketId);
                    return h ? (h.rebateUsd ?? 0) * histKeep(h) : null;
                  })()}
                  legSince={legSince?.[borosKey(l.marketId)]}
                  onLegSince={onLegSince ? (sec) => onLegSince(borosKey(l.marketId), sec) : undefined}
                  exclusions={exclusions}
                  onExclude={onExclude}
                />
              ))}
              {b.spreadHedges.map((l) => (
                <BorosRow
                  key={`spread-${l.marketId}`}
                  leg={l}
                  base={base}
                  settledIn={prettyVenue(l.venue)}
                  onClose={() => onCloseLeg({ kind: 'boros', leg: l, slice: keptOf(l) })}
                  windowedGrossUsd={null}
                  windowedFeesUsd={null}
                  exclusions={exclusions}
                  onExclude={onExclude}
                />
              ))}
              {missing.filter((g) => g.leg === 'boros').map((g) => (
                <MissingRow key="missing-boros" gap={g} base={base} onOpen={armGap(g)} asPair={!!pairPartner(g)} blocked={(() => { const n = gapNet(g); return n ? excludedNetText(n) : gapFlip(g); })()} />
              ))}
              {!b.active &&
                b.inactiveBoros.map((h) => (
                  <InactiveBorosRow
                    key={`h-${h.marketId}`}
                    h={h}
                    leg={chainLegs.get(h.marketId)}
                    keep={histKeep(h)}
                    base={base}
                    nowSec={nowSec}
                    exclusions={exclusions}
                    onExclude={onExclude}
                  />
                ))}
              {!b.active &&
                b.closedPerps.map((row, i) => (
                  <ClosedPerpRow key={`c-${row.symbol}:${row.closedAt}:${i}`} row={row} base={base} />
                ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function HistoryCard({
  bundles,
  base,
  nowSec,
  chainLegs,
  histKeep,
  exclusions,
  onExclude,
}: {
  bundles: Bundle[];
  base: string;
  nowSec: number;
  chainLegs: Map<number, AssetBorosOpen>;
  histKeep: (h: AssetBorosHistory) => number;
  exclusions: Exclusions;
  onExclude: Props['onExclude'];
}) {
  const [open, setOpen] = useState(false);
  const events = bundles
    .flatMap((b) => [
      ...b.inactiveBoros.map((h) => ({ at: Math.min(h.maturity, nowSec), boros: h, perp: null })),
      ...b.closedPerps.map((row) => ({ at: row.closedAt ?? 0, boros: null, perp: row })),
    ])
    .sort((x, y) => y.at - x.at);
  if (events.length === 0) return null;
  return (
    <div className="overflow-x-auto rounded-lg border border-wash/[0.08]">
      <div className={`flex items-center justify-between gap-3 px-4 py-2.5 ${open ? 'border-b border-wash/10' : ''}`}>
        <span className="text-[12.5px] font-semibold text-ink-100">{t('assetCard.history.title')}</span>
        <span className="flex items-center gap-1 text-[11px] text-ink-400">
          <span className="num">{t('assetCard.history.meta', { count: events.length })}</span>
          <span aria-hidden>·</span>
          <button
            type="button"
            className="text-[11px] text-ink-400 underline decoration-dotted underline-offset-2 hover:text-ink-200"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            {t(open ? 'assetCard.history.hide' : 'assetCard.history.show')}
          </button>
        </span>
      </div>
      {open && (
        <table className="w-full min-w-[880px] table-fixed border-collapse text-[12.5px] [&_td]:border-b [&_td]:border-ink-800/70 [&_td]:px-3 [&_td]:py-[9px] [&_td:first-child]:pl-4 [&_td:last-child]:pr-4 [&_tr:last-child_td]:border-b-0">
          <BundleColGroup />
          <tbody>
            {events.map((e, i) =>
              e.boros ? (
                <InactiveBorosRow
                  key={`h-${e.boros.marketId}`}
                  h={e.boros}
                  leg={chainLegs.get(e.boros.marketId)}
                  keep={histKeep(e.boros)}
                  base={base}
                  nowSec={nowSec}
                  exclusions={exclusions}
                  onExclude={onExclude}
                />
              ) : e.perp ? (
                <ClosedPerpRow key={`c-${e.perp.symbol}:${e.perp.closedAt}:${i}`} row={e.perp} base={base} />
              ) : null,
            )}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function AssetCard({
  group,
  derived,
  sinceSec,
  windowPending,
  storedSinceSec,
  defaultSinceSec,
  onChangeSince,
  backfilling,
  supportedCoins,
  exclusions,
  onExclude,
  legSince,
  onLegSince,
  onWindow,
  liquidation = null,
  borosMargin = null,
}: Props) {
  useTranslation();
  const { totals, gaps, venues } = derived;
  const flow = useTradeFlowOptional();
  /**
   * Arm the order ticket with exactly what a gap asks for — one leg, one
   * venue, one size — and open it. A Boros leg is pinned to the maturity the
   * asset already trades at that venue (else the asset's soonest), so the
   * ticket lands on the market the hedge needs rather than the first match.
   */
  const deficitFor = (venue: string, leg: 'perp' | 'boros') =>
    gaps.find((g) => g.venue === venue && g.leg === leg && g.kind === 'deficit');
  const missing = (leg: 'perp' | 'boros') => gaps.filter((g) => g.leg === leg && g.kind === 'missing');
  /**
   * When BOTH legs of a side are missing — a long at one venue and a short
   * at another — the repair is one PAIR, not two single legs: the pair
   * ticket opens both at once and hedges them against each other. The
   * partner is the opposite-direction missing gap on the same side.
   */
  const pairPartner = (g: HedgeGapRow): HedgeGapRow | undefined =>
    missing(g.leg).find((o) => o.venue !== g.venue && o.action.startsWith('long') !== g.action.startsWith('long'));
  const gapPartner = (g: HedgeGapRow): HedgeGapRow | undefined => {
    const partner = g.kind === 'missing' ? pairPartner(g) : undefined;
    if (!partner || g.leg !== 'boros') return partner;
    const nets = landNets(gapBorosPrefill(g, partner));
    const long = g.action.startsWith('long');
    return (long ? nets.short : nets.long) && !(long ? nets.long : nets.short) ? undefined : partner;
  };
  const gapBorosPrefill = (g: HedgeGapRow, partner = gapPartner(g)) => {
    const long = g.action.startsWith('long');
    if (partner) {
      const longVenue = long ? g.venue : partner.venue;
      const shortVenue = long ? partner.venue : g.venue;
      return { base: group.base, longVenue, shortVenue, maturity: defaultMaturityFor(longVenue, shortVenue) };
    }
    const kept = group.borosOpen.filter((b) => excludedFraction(exclusions, borosKey(b.marketId), b.sizeToken) < 1);
    const atVenue = kept.filter((b) => b.venue === g.venue).map((b) => b.maturity);
    const pool = atVenue.length > 0 ? atVenue : kept.map((b) => b.maturity);
    return {
      base: group.base,
      longVenue: long ? g.venue : null,
      shortVenue: long ? null : g.venue,
      maturity: pool.length > 0 ? Math.min(...pool) : undefined,
    };
  };
  const wrongSideLegs = [...derived.perpOnly.flatMap((x) => x.otherWay), ...derived.pendingLegs.filter((y) => y.wrongSide)];
  const gapFlipText = (g: HedgeGapRow): string | undefined => {
    if (g.leg !== 'boros') return undefined;
    const partner = gapPartner(g);
    const y = [g, ...(partner ? [partner] : [])]
      .map((x) => blockingWrongSide(wrongSideLegs, x.venue, x.action.startsWith('long') ? 'LONG' : 'SHORT'))
      .find((w) => w !== undefined);
    return y ? closeWrongSideText(y) : undefined;
  };
  const armGap = (g: HedgeGapRow): (() => void) | undefined => {
    if (!flow || gapNet(g) || gapFlipText(g)) return undefined;
    return () => {
      const long = g.action.startsWith('long');
      // Only a MISSING leg pairs up with a missing leg elsewhere. A deficit
      // is one venue's shortfall on a leg that already exists, and "open
      // more" there must arm that one leg — pairing it with another venue's
      // missing leg armed a two-leg order the button never named.
      const partner = gapPartner(g);
      // A pair has ONE size: the smaller of the two asks. Any remainder
      // shows up as a deficit on the bigger side afterwards.
      const ask = partner && partner.size < g.size ? partner : g;
      const sizeBase = ask.sizeBase > 0 ? ask.sizeBase : undefined;
      const notionalUsd = ask.notionalUsd;
      if (partner) {
        const longVenue = long ? g.venue : partner.venue;
        const shortVenue = long ? partner.venue : g.venue;
        if (g.leg === 'boros') {
          flow.prefillBorosOpen({ ...gapBorosPrefill(g), size: notionalUsd, sizeBase });
        } else {
          flow.prefillPair({ base: group.base, longVenue, shortVenue, notionalUsd, sizeBase, sizeUnit: g.unit });
        }
        flow.openRail();
        return;
      }
      if (g.leg === 'boros') {
        flow.prefillBorosOpen({ ...gapBorosPrefill(g), size: notionalUsd, sizeBase });
      } else {
        flow.prefillSinglePerp({
          base: group.base,
          venue: g.venue,
          side: long ? 'BUY' : 'SELL',
          notionalUsd,
          sizeBase,
          sizeUnit: g.unit,
        });
      }
      flow.openRail();
    };
  };
  const [feesOpen, setFeesOpen] = useState(false);
  /** Which projection of the book is showing: the accounting (bundles) or
   * the estimate (4-leg pairs). Per card — an ETH book open on pairs says
   * nothing about the BTC card below it. */
  const [view, setView] = useState<'bundles' | 'pairs'>('pairs');
  /** Each rollable pair's best roll opportunity, keyed as the cards are —
   * what the banner shouts about, when there is one. */
  const [rollSignals, setRollSignals] = useState<Record<string, RollOpportunity[]>>({});
  /** Publish every rollable pair to the app-wide banner, and take its
   * "Show me" as the cue to open them here. */
  const publishRoll = useRollPublisher();
  const rollApi = useRollSignalsOptional();
  const showKey = rollApi?.showKey ?? null;
  const showsHere = showKey !== null && derived.pairs.some((p) => openPairKey(group.base, p) === showKey);
  useEffect(() => {
    if (showsHere) setView('pairs');
  }, [showsHere]);
  const [closedOpen, setClosedOpen] = useState(false);
  const [closePerps, setClosePerps] = useState<PairEstimate | null>(null);
  const openRebalance = useRebalanceOpener();
  const [closePerpOnly, setClosePerpOnly] = useState<PerpOnlyPair | null>(null);
  const [closeBoros, setCloseBoros] = useState<PairEstimate | null>(null);
  const [closeBorosOnly, setCloseBorosOnly] = useState<BorosOnlyPair | null>(null);
  const [rollOver, setRollOver] = useState<PairEstimate | null>(null);
  /** One leg's close, from its row's ✕. */
  const [closeLeg, setCloseLeg] = useState<CloseLegTarget | null>(null);
  const [closeHedge, setCloseHedge] = useState<{ position: CrossexPosition; mark: HedgeMark } | null>(null);
  const windowOpen = [closePerps, closePerpOnly, closeBoros, closeBorosOnly, rollOver, closeLeg, closeHedge].some((w) => w !== null);
  useEffect(() => onWindow?.(windowOpen), [windowOpen]);
  const excludedRef = useRef<HTMLDivElement>(null);
  // The close form realises each leg's uPnL off the live position.
  const positionsData = usePositions().data;
  const livePositions = useMemo(() => {
    const map = new Map<string, CrossexPosition>();
    for (const p of positionsData?.positions ?? []) map.set(p.symbol, p);
    return map;
  }, [positionsData?.positions]);
  // The leg being closed, as last seen live: a full close takes it out of
  // the live positions while its dialog still shows the close's run.
  const closeLegLive = closeLeg?.kind === 'perp' ? livePositions.get(closeLeg.leg.symbol) : undefined;
  const closeLegSeen = useRef(closeLegLive);
  if (closeLeg?.kind !== 'perp') closeLegSeen.current = undefined;
  else if (closeLegLive) closeLegSeen.current = closeLegLive;
  const [wfOpen, setWfOpen] = useState(false);
  const hasLegs = group.perpOpen.length > 0 || group.borosOpen.length > 0;

  // One visual block per venue: perp rows then Boros rows.
  const venueOrder = venues.map((v) => v.venue);
  const orderOf = (venue: string): number => {
    const i = venueOrder.indexOf(venue);
    return i === -1 ? venueOrder.length : i;
  };
  const histByMarket = new Map(group.borosHistory.map((h) => [h.marketId, h]));
  // Unfiltered by maturity on purpose: see BundleCard.chainLegs.
  const chainLegs = new Map(group.borosOpen.map((l) => [l.marketId, l]));
  // Mirror the model: a market matured before the window neither shows nor
  // counts (assetModel filters it out of hedge/capital too).
  const nowSecCard = Math.floor(Date.now() / 1000);
  const borosVisible = group.borosOpen.filter(
    // Matured legs are finished: they live in the matured list below, and
    // the perp they covered shows as uncovered (mirrors assetModel).
    (l) => (sinceSec <= 0 || l.maturity >= sinceSec) && l.maturity > nowSecCard,
  );
  const byVenue = (a: { venue: string }, b: { venue: string }) => orderOf(a.venue) - orderOf(b.venue);
  // The table holds what the farm KEEPS. A leg excluded whole is orphaned in
  // the Excluded section below with every partial slice, so nothing set aside
  // is ever out of sight — and nothing set aside dims a row it no longer is.
  const perpSorted = group.perpOpen
    .filter((l) => excludedFraction(exclusions, perpKey(l.symbol), l.qty) < 1)
    .sort(byVenue);
  const borosSorted = borosVisible
    .filter((l) => excludedFraction(exclusions, borosKey(l.marketId), l.sizeToken) < 1)
    .sort(byVenue);
  const venueHedge = new Map(venues.map((v) => [v.venue, v]));
  const excludedRows = [
    ...borosVisible.map((l) => ({
      leg: l,
      key: borosKey(l.marketId),
      label: borosLegLabel(l),
      unit: l.collateral,
      legQty: l.sizeToken,
      entry: l.entryApr,
      entryKind: 'rate' as const,
      frac: excludedFraction(exclusions, borosKey(l.marketId), l.sizeToken),
    })),
  ].filter((r) => r.frac > 0);
  const hedgeOnly = group.perpOpen.length > 0 && perpSorted.length === 0;
  const hasHedgeMark = group.perpOpen.some((l) => exclusionQty(exclusions[perpKey(l.symbol)]) !== null);
  const canHaveBox = hasHedgeMark || (collateralOf(group.base, borosMargin) ?? 0) > 0;
  const hedgeMenu = (p: UnpairedPerp) =>
    p.side === 'SHORT' ? (
      <UseAsHedgeMenu
        coin={group.base}
        symbol={p.symbol}
        free={p.sizeBase}
        entry={Number(livePositions.get(p.symbol)?.entryPrice ?? group.perpOpen.find((l) => l.symbol === p.symbol)?.entryPrice)}
        onMark={(symbol, mark) => onExclude(perpKey(symbol), mark)}
      />
    ) : null;
  const heldShorts = derived.unpairedPerps.filter((p) => p.side === 'SHORT').map((p) => ({ symbol: p.symbol, qty: p.sizeBase }));
  const hedgeCosts = new Map(
    group.perpOpen.flatMap((l) => {
      const slice = hedgeSliceOf(l, exclusions);
      return slice ? [[l.symbol, slice] as const] : [];
    }),
  );

  // Completed legs — matured Boros markets and closed perps — rendered inside
  // CARRY beside the open legs: same kind of fact, same ledger.
  const nowSec = Math.floor(Date.now() / 1000);
  /** The part-hedged book's estimated APR, shown only where the fixed rate
   * would be a dash. Its hover says what it is made of. */
  const estimate = derived.lockedAprFwd === null ? derived.unlockedEstimate : null;
  const aprNow = derived.lockedAprFwd ?? estimate?.apr ?? null;
  const carryPerYearUsd = derived.lockedAprFwd !== null ? derived.lockedCarryPerYearUsd : (estimate?.apr != null ? estimate.apr * estimate.capitalUsd : null);
  // Pairs inside the roll window — the banner's count, and the cards it
  // points at carry the same flag.
  const rollable = derived.pairs.filter((p) => pairRollDue(p, nowSec));
  const timelineAxis = pairTimelineAxis(derived.pairs, nowSec);
  /**
   * What this asset contributes to the app-wide banner: one entry per
   * rollable pair, carrying its opportunity when a card found one. Keyed by
   * asset + pair so two assets never collide, and cleared on unmount — a
   * card that stops rendering must not leave a stale line in the banner.
   */
  const rollKeys = rollable.map((p) => openPairKey(group.base, p)).join('|');
  const rollJson = JSON.stringify(rollable.map((p) => rollSignals[pairKey(p)] ?? []));
  useEffect(() => {
    const live = new Set<string>();
    for (const p of rollable) {
      const key = openPairKey(group.base, p);
      live.add(key);
      publishRoll(key, {
        key,
        asset: group.base,
        longVenue: p.longVenue,
        shortVenue: p.shortVenue,
        maturity: p.soonestMaturitySec,
        opportunity: rollSignals[pairKey(p)]?.[0] ?? null,
        opportunities: rollSignals[pairKey(p)] ?? [],
      });
    }
    return () => {
      for (const key of live) publishRoll(key, null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rollKeys, rollJson, group.base, publishRoll]);
  // Every close at the venue, whole or partial: a partial close's realised
  // price PnL is PnL the bundle must show, or its trade PnL reads short.
  // As the totals count them: a symbol excluded whole drops its closes.
  const countedClosed = group.perpClosed.filter((r) => exclusions[perpKey(r.symbol)] !== 'all');
  const closedPerpRows = countedClosed.flatMap((r) => {
    const rows: (AssetPerpClosedRow & { symbol: string; venue: string; older?: number })[] = r.rows.map((row) => ({ ...row, symbol: r.symbol, venue: r.venue }));
    if (r.count <= r.rows.length) return rows;
    const sum = (f: (row: AssetPerpClosedRow) => number) => r.rows.reduce((s, row) => s + f(row), 0);
    return [
      ...rows,
      {
        symbol: r.symbol,
        venue: r.venue,
        older: r.count - r.rows.length,
        closedAt: null,
        qty: 0,
        openPx: 0,
        closePx: 0,
        priceUsd: r.closedPnlUsd - sum((row) => row.priceUsd),
        fundingUsd: r.fundingUsd - sum((row) => row.fundingUsd),
        feesUsd: Math.max(0, r.feesUsd - sum((row) => row.feesUsd)),
        complete: true,
        dedupedIntoOpen: false,
      },
    ];
  });
  // The kept fraction of a market's history under its exclusion — the same
  // scaling the model applies, so the bundles foot to the totals.
  const histKeep = (h: AssetBorosHistory) => borosHistoryKeep(exclusions, group, h);
  /**
   * The bundles: one per exchange, live legs first. Every venue that has
   * anything — an open leg, a finished one, or only a gap — gets one, so
   * nothing the venue booked can fall outside the list. Settlement here is
   * the venue's share of the Fixed funding bar (perp funding, live and
   * closed, plus Boros settlements on every market it ever hedged with).
   */
  const bundles: Bundle[] = (() => {
    const venueSet = new Set<string>([
      ...perpSorted.map((l) => l.venue),
      ...borosSorted.map((l) => l.venue),
      ...closedPerpRows.map((r) => r.venue),
      ...group.borosHistory.map((h) => h.venue),
      ...gaps.map((g) => g.venue),
      ...group.perpOpen.filter((l) => hedgeSliceOf(l, exclusions)).map((l) => l.venue),
    ]);
    const out: Bundle[] = [];
    for (const venue of venueSet) {
      const perps = perpSorted.filter((l) => l.venue === venue);
      const boros = borosSorted.filter((l) => l.venue === venue);
      const spreadHedges = borosSorted.filter((l) => l.spreadVenues?.[1] === venue);
      const activeIds = new Set(boros.map((l) => l.marketId));
      const inactiveBoros = group.borosHistory.filter((h) => h.venue === venue && !activeIds.has(h.marketId) && histKeep(h) > 0);
      const closedPerps = closedPerpRows.filter((r) => r.venue === venue);
      const closedAgg = countedClosed.filter((r) => r.venue === venue);
      const gapsHere = gaps.filter((g) => g.venue === venue);
      // The collateral hedge's funding and fees count here as in the totals,
      // so the bundles still foot; its price PnL stays out, as there.
      const hedgeSlices = group.perpOpen
        .filter((l) => l.venue === venue)
        .flatMap((l) => {
          const slice = hedgeSliceOf(l, exclusions);
          return slice ? [slice] : [];
        });
      const hedgeSettleUsd = hedgeSlices.reduce((t, h) => t + h.fundingUsd, 0);
      // A venue the spread hedges is live even with its own perp gone: the
      // spread row sits here, and the missing perp is the gap to show. A
      // hedge short held open is live too.
      const arbitrage = perps.length > 0 || boros.length > 0 || spreadHedges.length > 0;
      const active = arbitrage || hedgeSlices.length > 0;
      const hedgeLegs = group.perpOpen.filter(
        (l) => l.venue === venue && hedgeSliceOf(l, exclusions) && !(excludedFraction(exclusions, perpKey(l.symbol), l.qty) < 1),
      );
      let w = 0;
      let apr = 0;
      let yuNotional = 0;
      let yuQty = 0;
      let ratePending = false;
      for (const l of boros) {
        const slice = keptSlice(exclusions, borosKey(l.marketId), l.sizeToken, l.entryApr);
        const n = l.notionalUsd * slice.keep;
        if (slice.entry === null) ratePending = true;
        else
          apr +=
            ((l.side === 'SHORT' ? 1 : -1) * slice.entry -
              rebatedSettleApr(l.settleFeeApr ?? 0, derived.rebate, l.marketId)) *
            n;
        w += n;
        yuNotional += n;
        yuQty += l.sizeToken * slice.keep;
      }
      const perpParts = group.perpOpen.filter((l) => l.venue === venue).map((l) => unhedgedPartOf(l, exclusions));
      const perpNotional = perpParts.reduce((t, l) => t + l.notionalUsd, 0);
      const perpQty = perpParts.reduce((t, l) => t + l.qty, 0);
      // Known, not positive: a negative-funding market has a real float too.
      const floatingApr = boros.find((l) => knownRate(l.floatingApr))?.floatingApr ?? null;
      const hist = group.borosHistory.filter((h) => h.venue === venue);
      // Per-symbol AGGREGATES for the closed side, exactly as the model sums
      // them — so the bundles foot to the totals to the cent.
      const settleUsd =
        hedgeSettleUsd +
        perpParts.reduce((t, l) => t + l.fundingUsd, 0) +
        closedAgg.reduce((t, r) => t + r.fundingUsd, 0) +
        hist.reduce((t, h) => t + h.settleUsd * histKeep(h), 0);
      const tradePnlUsd =
        hist.reduce((t, h) => t + (h.tradePnlUsd + h.tradeFeeUsd) * histKeep(h), 0) +
        closedAgg.reduce((t, r) => t + r.closedPnlUsd, 0) +
        perpParts.reduce((t, l) => t + l.upnlUsd, 0);
      const feesUsd =
        hedgeSlices.reduce((t, h) => t + h.feesUsd, 0) +
        perpParts.reduce((t, l) => t + l.feesUsd, 0) +
        closedAgg.reduce((t, r) => t + r.feesUsd, 0) +
        hist.reduce((t, h) => t + h.tradeFeeUsd * histKeep(h), 0);
      if (!active && inactiveBoros.length === 0 && closedPerps.length === 0 && gapsHere.length === 0) continue;
      out.push({
        venue,
        perps,
        boros,
        spreadHedges,
        inactiveBoros,
        closedPerps,
        gapsHere,
        hedge: venueHedge.get(venue),
        active,
        notionalUsd: perpNotional > 0 ? perpNotional : yuNotional,
        sizeToken: perpNotional > 0 ? perpQty : yuQty,
        sizeUnit: perpNotional > 0 ? group.base : boros[0]?.collateral ?? group.base,
        sizeKind: perpNotional > 0 ? 'perp' : 'yu',
        floatingApr,
        fixedApr: w > 0 && !ratePending ? apr / w : null,
        ratePending,
        settleUsd,
        tradePnlUsd,
        feesUsd,
        historySettleUsd:
          closedAgg.reduce((t, r) => t + r.fundingUsd, 0) +
          inactiveBoros.reduce((t, h) => t + h.settleUsd * histKeep(h), 0),
        historyTradeUsd:
          closedAgg.reduce((t, r) => t + r.closedPnlUsd, 0) +
          inactiveBoros.reduce((t, h) => t + (h.tradePnlUsd + h.tradeFeeUsd) * histKeep(h), 0),
        hedgeSettleUsd,
        hedgeLegs,
        hedgeOnly: active && !arbitrage,
      });
    }
    const holdsSpread = (x: Bundle) => Number(x.boros.some((l) => l.spreadVenues));
    return out.sort(
      (x, y) =>
        Number(y.active) - Number(x.active) ||
        Number(x.hedgeOnly) - Number(y.hedgeOnly) ||
        holdsSpread(y) - holdsSpread(x) ||
        orderOf(x.venue) - orderOf(y.venue) ||
        x.venue.localeCompare(y.venue),
    );
  })();
  const activeBundles = bundles.filter((b) => b.active);
  // A venue live only through the Boros collateral hedge is shown, but is no
  // funding bundle: it stays out of the count and the cross-venue caption.
  const fundingBundles = activeBundles.filter((b) => !b.hedgeOnly);
  const closedBundles = bundles.filter((b) => !b.active);
  // Several asset cards share the page, so the tab/panel ids carry the coin.
  const tabsId = `asset-${group.base}`;
  const trackedAddress = useTrackedAddressOptional()?.address ?? null;
  const spreadCtx = useBorosPairContext(trackedAddress);
  const viewOnly = useActiveWallet().viewOnly;
  const spreadPending = trackedAddress !== null && spreadCtx.isPending && spreadCtx.failureCount === 0;
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const openSpreads = (longVenue: string, shortVenue: string) =>
    openSpreadsOf(spreadCtx.data, { base: group.base, longVenue, shortVenue }, nowSec);
  const sizeUpFor = (p: PairEstimate): SizeUpAction | null => {
    if (!flow || viewOnly || !isSizeUpGroup(p)) return null;
    const choice = sizeUpOf({ group, pair: p, markets: spreadCtx, nowSec });
    if (choice.kind === 'off') return { reason: sizeUpOffText(choice) };
    const groupSize = p.legs.filter((l) => l.kind === 'perp' && l.side === 'LONG').reduce((sum, l) => sum + l.sizeBase, 0);
    return {
      open: () =>
        flow.openWizard({
          base: group.base,
          borosLongVenue: p.longVenue,
          borosShortVenue: p.shortVenue,
          maturity: p.soonestMaturitySec,
          crossexLongVenue: p.longVenue,
          crossexShortVenue: p.shortVenue,
          sizeUp: { marketIds: choice.legs.map((l) => l.marketId), groupSize },
        }),
    };
  };
  const laddered = derived.pairs.map((x) => x.soonestMaturitySec).filter((m) => m > nowSec);
  const ladderMaturity = laddered.length > 0 ? Math.max(...laddered) : undefined;
  const defaultSpreadFor = (longVenue: string, shortVenue: string) => {
    const listed = openSpreads(longVenue, shortVenue);
    const upToD = ladderMaturity === undefined ? [] : listed.filter((m) => m.maturity <= ladderMaturity);
    return upToD[upToD.length - 1] ?? listed[0] ?? null;
  };
  const defaultMaturityFor = (longVenue: string, shortVenue: string): number | undefined =>
    defaultSpreadFor(longVenue, shortVenue)?.maturity ?? ladderMaturity;
  const openDatesFor = (p: PerpOnlyPair): number[] => {
    const singles = (spreadCtx.data?.markets ?? []).filter(
      (m) => !m.spreadVenues && !m.closeOnly && !m.paused && m.maturity > nowSec && same(m.base, group.base),
    );
    const singleAt = (venue: string, maturity: number) => singles.some((m) => m.maturity === maturity && same(m.venue, venue));
    const both = p.missingLong > 0 && p.missingShort > 0;
    const spreadDates = both ? openSpreads(p.longVenue, p.shortVenue).map((m) => m.maturity) : [];
    const singleDates = [...new Set(singles.map((m) => m.maturity))].filter(
      (d) => (!(p.missingLong > 0) || singleAt(p.longVenue, d)) && (!(p.missingShort > 0) || singleAt(p.shortVenue, d)),
    );
    return [...spreadDates, ...singleDates];
  };
  const borosMaturityFor = (p: PerpOnlyPair): number | undefined => {
    const held = p.longYu ?? p.shortYu;
    if (held) return held.maturity;
    if (p.offerMaturity === null) return defaultMaturityFor(p.longVenue, p.shortVenue);
    if (!spreadCtx.data) return p.offerMaturity;
    const dates = openDatesFor(p);
    if (dates.includes(p.offerMaturity)) return p.offerMaturity;
    return dates.length > 0 ? Math.max(...dates) : defaultMaturityFor(p.longVenue, p.shortVenue);
  };
  const listedSpreadFor = (p: PerpOnlyPair): [string, string] | null => {
    if (!(p.missingLong > 0 && p.missingShort > 0)) return null;
    if (p.longYu || p.shortYu) return null;
    const maturity = borosMaturityFor(p);
    return openSpreads(p.longVenue, p.shortVenue).find((m) => m.maturity === maturity)?.spreadVenues ?? null;
  };
  const openPrefillFor = (p: PerpOnlyPair, sides: { long: boolean; short: boolean }) => ({
    base: group.base,
    longVenue: sides.long ? p.longVenue : null,
    shortVenue: sides.short ? p.shortVenue : null,
    maturity: borosMaturityFor(p),
  });
  const isSpread = (n: ExcludedNet) => Boolean(group.borosOpen.find((b) => b.marketId === n.marketId)?.spreadVenues);
  const named = (n: ExcludedNet | undefined): NamedNet | null => {
    if (!n) return null;
    const leg = group.borosOpen.find((b) => b.marketId === n.marketId);
    return { ...n, name: leg?.spreadVenues ? `${legVenueName(leg)} ${sideWord(leg.side)}` : `${prettyVenue(n.venue)} ${sideWord(n.side)}` };
  };
  const netsAt = (list: ExcludedNet[], market: BorosPairMarketRow | undefined, maturity: number | undefined): NamedNet | null => {
    if (list.length === 0) return null;
    if (!spreadCtx.data) return named(maturity === undefined ? list[0] : list.find((n) => !isSpread(n) && n.maturity === maturity));
    if (!market) return named(list[0]);
    return named(list.find((n) => (market.spreadVenues ? n.marketId === market.marketId : !isSpread(n) && n.maturity === market.maturity)));
  };
  const landNets = (at: ReturnType<typeof gapBorosPrefill>) => {
    const lands = pickOpenMarkets(spreadCtx.data?.markets ?? [], spreadCtx.data?.spreadMarkets ?? [], at);
    const both = at.longVenue !== null && at.shortVenue !== null;
    const longNet = at.longVenue === null ? null : netsAt(excludedNetsOf(group.borosOpen, exclusions, at.longVenue, 'LONG'), both ? (lands.spread ?? lands.long) : lands.long, at.maturity);
    const shortNet = at.shortVenue === null ? null : netsAt(excludedNetsOf(group.borosOpen, exclusions, at.shortVenue, 'SHORT'), both ? (lands.spread ?? lands.short) : lands.short, at.maturity);
    return { long: longNet, short: shortNet };
  };
  const gapNet = (g: HedgeGapRow): NamedNet | null => {
    if (g.leg !== 'boros') return null;
    const nets = landNets(gapBorosPrefill(g));
    return nets.long ?? nets.short;
  };
  const excludedNetFor = (p: PerpOnlyPair): ExcludedNets => {
    const lands = (sides: { long: boolean; short: boolean }) =>
      pickOpenMarkets(spreadCtx.data?.markets ?? [], spreadCtx.data?.spreadMarkets ?? [], openPrefillFor(p, sides));
    const maturity = borosMaturityFor(p);
    const longOnly = lands({ long: true, short: false });
    const shortOnly = lands({ long: false, short: true });
    const both = p.missingLong > 0 && p.missingShort > 0 ? lands({ long: true, short: true }) : null;
    return {
      long: netsAt(p.excludedNetsLong, longOnly.long, maturity),
      short: netsAt(p.excludedNetsShort, shortOnly.short, maturity),
      pair: {
        long: both ? netsAt(p.excludedNetsLong, both.spread ?? both.long, maturity) : null,
        short: both ? netsAt(p.excludedNetsShort, both.spread ?? both.short, maturity) : null,
      },
    };
  };
  const lockRatesFor = (p: PerpOnlyPair): LockRates => {
    const { markets = [], spreadMarkets = [] } = spreadCtx.data ?? {};
    const at = (sides: { long: boolean; short: boolean }) => pickOpenMarkets(markets, spreadMarkets, openPrefillFor(p, sides));
    const long = at({ long: true, short: false }).long;
    const short = at({ long: false, short: true }).short;
    const spread = at({ long: true, short: true }).spread;
    return {
      long: long && knownRate(long.midApr) ? -long.midApr : null,
      short: short && knownRate(short.midApr) ? short.midApr : null,
      spread: spread ? (same(spread.spreadVenues?.[0] ?? '', p.shortVenue) ? spread.midApr : -spread.midApr) : null,
    };
  };
  const ungroupedCount = derived.unpairedPerps.length + derived.pendingLegs.length;
  const excludeMenu: ExcludeMenu = (y) => {
    const leg = group.borosOpen.find((b) => b.marketId === y.marketId);
    if (!leg || !(y.rowSizeToken > 0)) return null;
    const key = borosKey(leg.marketId);
    return (
      <RowExcludeMenu
        exKey={key}
        label={borosLegLabel(leg)}
        unit={leg.collateral}
        legQty={leg.sizeToken}
        entry={leg.entryApr}
        entryKind="rate"
        current={exclusionAfter(exclusions[key], y.rowSizeToken, leg.sizeToken, leg.entryApr)}
        onExclude={onExclude}
      />
    );
  };
  const closeBorosRow = (y: PendingLeg) => {
    const leg = group.borosOpen.find((b) => b.marketId === y.marketId);
    if (leg) setCloseLeg({ kind: 'boros', leg, slice: rowSlice(leg, y) });
  };
  /** Boros the venue holds at another date on this side, for the ticket's
   * double-cover warning. Under the dust line it says nothing. */
  const overlapOf = (p: PerpOnlyPair, venue: string, side: 'LONG' | 'SHORT'): BorosOverlap[] => {
    const h = side === 'LONG' ? p.heldElsewhereLong : p.heldElsewhereShort;
    const usd = (n: number) => (p.unit === 'usd' ? n : n * group.priceUsd);
    const coin = (n: number) => (p.unit === 'base' ? n : undefined);
    if (!h || usd((side === 'LONG' ? p.missingLong : p.missingShort) - h.room) < DUST_USD) return [];
    const total = h.legs.reduce((t, y) => t + sizeIn(y, p.unit), 0);
    const dates = [...new Set([...h.legs].sort((a, b) => a.maturity - b.maturity).map((y) => fmtDateShort(y.maturity)))];
    return [
      {
        venue,
        side,
        held: t('assetCard.overlapHeld', { venue: prettyVenue(venue), side: sideWord(side), size: exactSize(total, p.unit, group.base), dates: dates.join(t('assetCard.andSep')) }),
        room: usd(h.room),
        roomBase: coin(h.room),
        legs: h.legs.map((y) => ({ size: usd(sizeIn(y, p.unit)), sizeBase: coin(sizeIn(y, p.unit)), maturity: y.maturity })),
      },
    ];
  };
  const openBorosFor = (p: PerpOnlyPair, sides: { long: boolean; short: boolean }) => {
    if (!flow) return;
    const size = sides.long && sides.short ? Math.min(p.missingLong, p.missingShort) : sides.long ? p.missingLong : p.missingShort;
    const perSideUsd = p.unit === 'usd' ? size : size * group.priceUsd;
    flow.prefillBorosOpen({
      ...openPrefillFor(p, sides),
      size: perSideUsd,
      sizeBase: p.unit === 'base' ? size : undefined,
      overlaps: [...(sides.long ? overlapOf(p, p.longVenue, 'LONG') : []), ...(sides.short ? overlapOf(p, p.shortVenue, 'SHORT') : [])],
    });
    flow.openRail();
  };
  /** Arm the perp ticket for a Boros-only pair's missing side(s). */
  const openPerpsFor = (p: BorosOnlyPair, sides: { long: boolean; short: boolean }) => {
    if (!flow) return;
    const size = sides.long && sides.short ? Math.min(p.missingLong, p.missingShort) : sides.long ? p.missingLong : p.missingShort;
    const notionalUsd = p.unit === 'usd' ? size : p.size > 0 ? (p.notionalUsd / p.borosLegs.length) * (size / p.size) : 0;
    const sizeBase = p.unit === 'base' ? size : undefined;
    if (sides.long && sides.short) {
      flow.prefillPair({ base: group.base, longVenue: p.longVenue, shortVenue: p.shortVenue, notionalUsd, sizeBase, sizeUnit: p.unit });
    } else {
      flow.prefillSinglePerp({
        base: group.base,
        venue: sides.long ? p.longVenue : p.shortVenue,
        side: sides.long ? 'BUY' : 'SELL',
        notionalUsd,
        sizeBase,
        sizeUnit: p.unit,
      });
    }
    flow.openRail();
  };
  // The bundles foot to the totals by construction (checked 2026-09-09:
  // Σ settlement = fixed funding, Σ fees = perp + trade fees, Σ (settlement −
  // fees + trade PnL) = total PnL, to the cent, on every asset).
  const fixedFundingUsd = totals.perpFundingAllUsd + totals.breakdown.borosSettleUsd;
  // Per-venue net carry: perp funding (open + kept-closed) + Boros settle &
  // trade (gross, open + completed) — the float-swap check a farmer runs per
  // venue: each venue's perp funding and YU stream should roughly net to its
  // fixed leg. Pure regrouping of the table + ribbon numbers, no estimation.
  const venueCarry = (() => {
    const m = new Map<string, number>();
    const add = (v: string, x: number) => m.set(v, (m.get(v) ?? 0) + x);
    for (const l of group.perpOpen) {
      // A hedge short's funding counts whole, as in the table above.
      const keep = hedgeSliceOf(l, exclusions) ? 1 : 1 - excludedFraction(exclusions, perpKey(l.symbol), l.qty);
      if (keep > 0) add(l.venue, l.fundingUsd * keep);
    }
    for (const r of group.perpClosed) {
      if (exclusions[perpKey(r.symbol)] !== 'all') add(r.venue, r.fundingUsd);
    }
    for (const h of group.borosHistory) {
      const keep = borosHistoryKeep(exclusions, group, h);
      if (keep > 0) add(h.venue, (h.settleUsd + h.tradePnlUsd + h.tradeFeeUsd) * keep);
    }
    return [...m.entries()].sort(
      (a, b) => Math.abs(b[1]) - Math.abs(a[1]) || a[0].localeCompare(b[0]),
    );
  })();

  return (
    <div className="rounded-2xl border border-wash/[0.08] bg-wash/[0.03] p-5">
      {/* Header */}
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {/* The mock leads an asset with its coin mark and the ticker at 18px —
            the card's own title — with the spot price as a quiet note beside
            it. The old bordered pill made the ticker look like a chip among
            the status chips that follow it. */}
        {/* The mark matches the ticker's height: a 32px mark beside 18px text
            outweighed the name it labels. */}
        <span className="flex items-center gap-2">
          <TokenIcon symbol={group.base} size={20} />
          <span className="text-[18px] font-bold leading-none text-ink-50">{group.base}</span>
        </span>
        {group.priceUsd > 0 && (
          <span className="num text-[12px] text-ink-300">{fmtUsd(group.priceUsd)}</span>
        )}
        {hasLegs &&
          (derived.perfect && hedgeOnly ? null : derived.perfect ? (
            // Neutral with its tick: being hedged is the normal state, and
            // green is kept for a long and for profit.
            <Chip
              tone="neutral"
              className={HEAD_CHIP}
              title={
                !group.supported
                  ? t('assetCard.head.hedgedPerps')
                  : derived.grossPerp > 0 && derived.netPerp !== 0
                  ? `${t('assetCard.head.hedgedWithin', { tol: venues[0]?.unit === 'base' ? '0.1%' : '2%' })}\n${t('assetCard.head.residual')}\t${sideWord(derived.netPerp > 0 ? 'LONG' : 'SHORT')} ${compactSize(Math.abs(derived.netPerp), venues[0]?.unit ?? 'usd', group.base)}${venues[0]?.unit === 'base' && group.priceUsd > 0 ? ` ≈ ${fmtUsdCompact(Math.abs(derived.netPerp) * group.priceUsd)}` : ''}`
                  : t('assetCard.head.hedgedExact')
              }
            >
              {t('assetCard.hedgeBox.perpsHedged')} <Check size={12} aria-hidden className="inline" />
            </Chip>
          ) : gaps.length > 0 ? (
            <Chip
              tone="amber"
              className={HEAD_CHIP}
              title={[t('assetCard.head.toComplete'), ...gaps.map((g) => `${prettyVenue(g.venue)}\t${t('assetCard.head.openAsk', { ask: gapAsk(g, group.base) })}`)].join('\n')}
            >
              {missingChipText(gaps)}
            </Chip>
          ) : (
            <Chip tone="amber" className={HEAD_CHIP} title={t('assetCard.head.noCancelTitle')}>
              {t('assetCard.head.noCancel')}
            </Chip>
          ))}
        {hasLegs && liquidation && <LiquidationChip line={liquidation} base={group.base} />}
        {hasLegs && <AddMarginChip legs={group.borosOpen} />}
        <span className="ml-auto" />
        {windowPending && <span className="text-xs text-ink-600">{t('assetCard.head.updatingWindow')}</span>}
        <SinceChip base={group.base} storedSec={storedSinceSec} defaultSec={defaultSinceSec} onChange={onChangeSince} />
      </div>

      {!group.supported && (
        <div className="mb-3 flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-400">
          <span className="font-semibold">
            {t('assetCard.head.isBefore', { base: group.base })}{' '}
            <HoverCard icon={false} label={t('assetCard.head.notSupported')}>{t('assetCard.head.supports', { coins: listCoins(supportedCoins), base: group.base })}</HoverCard>
          </span>
        </div>
      )}

      {/* The hero in its own panel, bordered in the accent so it reads as
          the ONE set of numbers; the ledgers below wear the plain hairline. */}
      <div
        className="relative mb-4 rounded-xl border border-wash/[0.07] bg-ink-950/40 px-5 py-[18px]"
        aria-busy={backfilling || undefined}
      >
        {/* While the Boros payments load, the totals are partial, so the
            overlay covers them. Positions, hedge and liquidation below are
            already right and stay in view. */}
        {backfilling && (
          <div className="absolute inset-0 z-10 flex items-center justify-center gap-2.5 rounded bg-ink-950/90 text-sm text-ink-100">
            <Spinner />
            <span>
              {sinceSec > 0 ? t('assetCard.head.readingSince', { date: fmtDateShort(sinceSec) }) : t('assetCard.head.readingAll')}
            </span>
          </div>
        )}
        {/* Hero — exactly what he asked to know: PnL (ROI in brackets),
            the CURRENT locked APR, and capital. Carry lives on the stats
            strip below; nothing else competes up here. */}
        {/* Two zones, as the mock has it: the ONE result (Total PnL) leads on
            the left edge, and the supporting figures sit right-aligned in a
            row divided by hairlines — so the eye lands on the result first
            instead of scanning three equal-weight tiles. Liquidation is NOT
            here: it keeps its badge up in the card header (his call). */}
        <div className="flex flex-wrap items-end justify-between gap-x-10 gap-y-5">
        <div className="flex min-w-0 flex-wrap items-end gap-x-10 gap-y-5">
          <div>
            <div className="text-[12px] font-normal leading-[14.52px] text-ink-300">
              <span className="tip-label" title={t('assetCard.head.pnlTitle')}>{t('assetCard.head.totalPnl')}</span>
            </div>
            <div className="mt-1.5 flex items-center gap-2">
              <span className="num text-[28px] font-bold leading-[1.1]">
                <SignedNumber value={totals.pnlUsd} format={fmtUsd} />
              </span>
              <PnlBreakdown
                label={t('assetCard.head.breakdown', { base: group.base })}
                groups={[pnlParts(totals).map((part) => ({ key: part.key, name: t(`assets.bars.${part.key}`), usd: part.usd }))]}
                total={{ key: 'total', name: t('assetCard.head.totalPnl'), usd: totals.pnlUsd }}
                footer={
                  <button type="button" className="btn-link" data-close-card onClick={() => setFeesOpen(true)}>
                    {t('assetCard.head.perLeg')}
                  </button>
                }
              />
            </div>
            {derived.roi !== null && (
              <div className="num mt-2 text-[11px] leading-none text-ink-400">
                <SignedNumber value={derived.roi} format={fmtPct} className="!text-ink-400" /> ROI
              </div>
            )}
          </div>
        </div>
        <div className="ml-auto flex flex-wrap items-start justify-end gap-x-7 gap-y-4 text-right">
          <div>
            <div className="text-[12px] font-normal leading-[14.52px] text-ink-300">
              {aprNow === null || carryPerYearUsd === null ? (
                <span className="tip-label" title={t('assetCard.head.aprDashTitle')}>{t('assetCard.head.currentApr')}</span>
              ) : (
                <HoverCard icon={false} widthPx={360} label={t(estimate ? 'assetCard.head.currentApr' : 'assetCard.head.currentAprFixed')}>
                  <AprWorking
                    estimate={estimate}
                    fixed={{ apr: aprNow, perYearUsd: carryPerYearUsd, notionalUsd: derived.lockedNotionalUsd, capitalUsd: totals.capitalUsd }}
                  />
                </HoverCard>
              )}
            </div>
            <div className="num mt-1.5 text-[20px] font-bold leading-[24.2px]">
              {aprNow === null ? '—' : <SignedNumber value={aprNow} format={fmtPct} />}
            </div>
            {aprNow !== null && carryPerYearUsd !== null && (
              <div className="num mt-2 text-[11px] leading-none text-ink-400">
                {estimate !== null && '≈ '}
                <SignedNumber value={carryPerYearUsd / 365} format={fmtUsd} className="!text-ink-400" />
                {t('assetCard.head.perDay')}
              </div>
            )}
          </div>
          <div className="border-l border-ink-700 pl-7">
            <div className="text-[12px] font-normal leading-[14.52px] text-ink-300">
              <span className="tip-label" title={t('assetCard.head.capitalTitle')}>{t('assetCard.head.currentCapital')}</span>
            </div>
            <div className="num mt-1.5 text-[20px] font-semibold leading-[24.2px] text-ink-50">
              {fmtUsd(totals.capitalUsd)}
            </div>
          </div>
        </div>
        {/* The waterfall is the hero drawn as bars, so its toggle lives on the
            hero's right edge. It sat in the header for a round, but next to
            "since" + "all time" the row read as three competing controls (his
            call 2026-09-21). */}
        <button
          type="button"
          className="btn !h-[30px] shrink-0 self-center !px-2.5"
          aria-expanded={wfOpen}
          onClick={() => setWfOpen((v) => !v)}
        >
          <ChartColumnDecreasing size={13} aria-hidden className="text-ink-400" />
          {wfOpen ? t('assetCard.head.hideWaterfall') : t('assetCard.head.pnlWaterfall')}
        </button>
        </div>

        {/* pt-3: the plot draws each bar's value label above the bar, so the
            tallest one needs headroom or it lands on the tile row. */}
        {wfOpen && (
          <div className="pb-2 pt-3">
            <AssetBars totals={totals} />
          </div>
        )}
      </div>

      {/* Hedge status — only what needs doing. A perfect hedge says so in
          the header badge; a ribbon repeating it was a box for nothing. */}
      {/* The roll-over banner moved to the app shell (RollOverBanner) — a
          hedge about to settle is not news for the Positions tab alone. This
          card PUBLISHES its pairs' signals; only the hedge warning is drawn
          here (his call 2026-09-20). */}
      {hasLegs && !derived.deltaNeutral && (
        <div className="mb-3 flex flex-col gap-1.5">
          {!derived.deltaNeutral && (
            <div className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-400">
              <span className="font-semibold">{t('assetCard.head.noCancel')}</span>
              <span>
                <Trans
                  i18nKey="assetCard.head.netAcross"
                  values={{ side: sideWord(derived.netPerp > 0 ? 'LONG' : 'SHORT'), size: compactSize(Math.abs(derived.netPerp), venues[0]?.unit ?? 'usd', group.base) }}
                  components={{ b: <span className="num font-semibold" /> }}
                />
              </span>
            </div>
          )}
        </div>
      )}

      {/* Two projections of one book. Funding bundles are the accounting —
          they foot to the waterfall to the cent; 4-leg pairs are the
          estimate — the same legs regrouped into fixed-term units, split by
          today's sizes. A tab each, so neither is a popup away. */}
      <SectionTabs
        id={tabsId}
        value={view}
        onChange={setView}
        options={[
          // Fixed Rate Pairs first, and the default view (his call).
          { value: 'pairs', label: t('assetCard.tabs.pairs'), count: derived.pairs.length + derived.perpOnly.length + derived.borosOnly.length },
          { value: 'bundles', label: t('assetCard.tabs.bundles'), count: fundingBundles.length },
        ]}
        right={
          excludedRows.length > 0 || view === 'bundles' ? (
            <>
              {excludedRows.length > 0 && (
                <button
                  type="button"
                  className="btn-ghost-xs"
                  title={t('assetCard.head.jumpExcluded')}
                  onClick={() => excludedRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                >
                  <span className="num">{excludedRows.length}</span> {t('assetCard.head.excluded')}
                  <ArrowDown size={12} aria-hidden />
                </button>
              )}
              {view === 'bundles' && (
                <>
                  <span className={microLabelClass}>{t('assetCard.head.fundingBundles')}</span>
                  <span className="num text-sm font-semibold" title={t('assetCard.head.fundingBundlesTitle')}>
                    <SignedNumber value={fixedFundingUsd} format={fmtUsd} />
                  </span>
                </>
              )}
            </>
          ) : null
        }
      />

      {/* FUNDING BUNDLES — one row per exchange: its perp and every YU leg
          hedging it, at every maturity. What the venue holds, the fixed
          rate it is hedged at, what it has settled, what it cost. One card
          per bundle, expanding into its legs in place. A bundle whose every
          leg is gone moves to the closed strip at the panel's end. */}
      <div
        role="tabpanel"
        id={`${tabsId}-panel-bundles`}
        aria-labelledby={`${tabsId}-tab-bundles`}
        hidden={view !== 'bundles'}
        className="mb-3"
      >
        {activeBundles.length > 0 ? (
          <div className="flex flex-col gap-2">
            <BundleListHeader />
            {activeBundles.map((b) => (
              <BundleCard
                key={b.venue}
                b={b}
                base={group.base}
                nowSec={nowSec}
                defaultOpen={!group.supported}
                histByMarket={histByMarket}
                chainLegs={chainLegs}
                histKeep={histKeep}
                exclusions={exclusions}
                onExclude={onExclude}
                legSince={legSince}
                onLegSince={onLegSince}
                livePositions={livePositions}
                onCloseLeg={setCloseLeg}
                deficitFor={deficitFor}
                armGap={armGap}
                gapNet={gapNet}
                gapFlip={gapFlipText}
                pairPartner={gapPartner}
                multiVenue={fundingBundles.length > 1 && !b.hedgeOnly}
              />
            ))}
            <HistoryCard
              bundles={activeBundles}
              base={group.base}
              nowSec={nowSec}
              chainLegs={chainLegs}
              histKeep={histKeep}
              exclusions={exclusions}
              onExclude={onExclude}
            />
          </div>
        ) : (
          <p className="rounded-md border border-dashed border-ink-700 px-3 py-3 text-center text-sm text-ink-500">
            {t('assetCard.head.noOpenLegs')}
          </p>
        )}

      {/* CLOSED BUNDLES — exchanges where both sides are gone. A strip
          states the one number that still matters (their settlement is in
          the book's PnL); the bundles themselves open in a modal, in the
          same table as the live ones. */}
      {closedBundles.length > 0 && (
        <>
          <button
            type="button"
            onClick={() => setClosedOpen(true)}
            className="mt-3 flex w-full flex-wrap items-center gap-2 rounded border border-ink-700 bg-ink-950/60 px-3.5 py-2.5 text-left text-xs transition-colors hover:border-ink-500"
            title={t('assetCard.head.closedTitle')}
          >
            <span className={microLabelClass}>{t('assetCard.head.closedBundles')}</span>
            <span className="text-ink-400">
              {t('assetCard.head.closedCount', { count: closedBundles.length })}
            </span>
            <span className="num ml-auto text-ink-400">
              {t('assetCard.bundleHead.funding')}{' '}
              <span className="text-sm font-semibold">
                <SignedNumber value={closedBundles.reduce((t, b) => t + b.settleUsd, 0)} format={fmtUsd} />
              </span>
            </span>
          </button>
          {closedOpen && (
            <Modal
              title={t('assetCard.head.closedModalTitle', { base: group.base })}
              onClose={() => setClosedOpen(false)}
              widthClass="w-[960px]"
            >
              <p className="mb-3 text-[11.5px] text-ink-300">
                {t('assetCard.head.closedIntro')}
              </p>
              <div className="flex flex-col gap-2">
                <BundleListHeader />
                {closedBundles.map((b) => (
                  <BundleCard
                    key={b.venue}
                    b={b}
                    base={group.base}
                    nowSec={nowSec}
                    defaultOpen={false}
                    histByMarket={histByMarket}
                    chainLegs={chainLegs}
                    histKeep={histKeep}
                    exclusions={exclusions}
                    onExclude={onExclude}
                    legSince={legSince}
                    onLegSince={onLegSince}
                    livePositions={livePositions}
                    onCloseLeg={setCloseLeg}
                    deficitFor={deficitFor}
                    armGap={armGap}
                    gapNet={gapNet}
                    gapFlip={gapFlipText}
                    pairPartner={gapPartner}
                  />
                ))}
              </div>
            </Modal>
          )}
        </>
      )}

      </div>

      {/* 4 LEG PAIRS — the same book as a DIFFERENT PROJECTION: an estimated
          4-leg regrouping, one card per venue pairing at one maturity,
          each expanding in place to the legs and the fee ladder. Whatever
          no unit claimed sits in one ungrouped card at the end. */}
      <div
        role="tabpanel"
        id={`${tabsId}-panel-pairs`}
        aria-labelledby={`${tabsId}-tab-pairs`}
        hidden={view !== 'pairs'}
        className="mb-3"
      >
        {derived.pairs.length > 0 || derived.perpOnly.length > 0 || derived.borosOnly.length > 0 || ungroupedCount > 0 ? (
          <div className="flex flex-col gap-2">
            <PairListHeader />
            {derived.pairs.map((p) => (
              <PairCard
                key={pairKey(p)}
                pair={p}
                base={group.base}
                nowSec={nowSec}
                timelineAxis={timelineAxis}
                borosOpen={group.borosOpen}
                excludeMenu={excludeMenu}
                // A pair due a roll opens expanded: its Roll over action
                // lives in the expansion, and the flag on the summary row
                // is the reason the user came to this tab.
                defaultOpen={pairRollDue(p, nowSec)}
                showNow={view === 'pairs' && showKey === openPairKey(group.base, p)}
                onShown={rollApi?.shown}
                sizeUp={sizeUpFor(p)}
                onDelever={() => openRebalance({ tab: 'delever', pairKey: openPairKey(group.base, p) })}
                onClosePerps={() => setClosePerps(p)}
                onCloseBoros={() => setCloseBoros(p)}
                onRollOver={() => setRollOver(p)}
                onRollSignal={(opps) =>
                  setRollSignals((prev) => {
                    const k = pairKey(p);
                    const cur = prev[k] ?? [];
                    const same =
                      cur.length === opps.length &&
                      cur.every((c, i) => c.maturity === opps[i].maturity && c.rate === opps[i].rate && c.current === opps[i].current);
                    return same ? prev : { ...prev, [k]: opps };
                  })
                }
              />
            ))}
            {derived.perpOnly.map((p) =>
              spreadPending && p.missingLong > 0 && p.missingShort > 0 ? (
                <Skeleton key={p.partKey} className="h-12 w-full" />
              ) : (
                <PerpOnlyPairCard
                  key={p.partKey}
                  pair={p}
                  base={group.base}
                  nowSec={nowSec}
                  borosListed={group.supported}
                  listedSpread={listedSpreadFor(p)}
                  lockRates={lockRatesFor(p)}
                  excludedNet={excludedNetFor(p)}
                  excludeMenu={excludeMenu}
                  wrongSideLegs={wrongSideLegs}
                  onOpenBoros={flow ? (sides) => openBorosFor(p, sides) : null}
                  onCloseBoros={closeBorosRow}
                  onClosePerps={() => setClosePerpOnly(p)}
                />
              ),
            )}
            {derived.borosOnly.map((p) => (
              <BorosOnlyPairCard
                key={`bo:${p.longVenue}:${p.shortVenue}:${p.maturity}:${p.longYu ? 'singles' : 'spread'}`}
                pair={p}
                base={group.base}
                nowSec={nowSec}
                borosOpen={group.borosOpen}
                excludeMenu={excludeMenu}
                onOpenPerps={flow ? (sides) => openPerpsFor(p, sides) : null}
                onCloseBoros={() => setCloseBorosOnly(p)}
              />
            ))}
            {ungroupedCount > 0 && (
              <UngroupedCard
                perps={derived.unpairedPerps}
                yus={derived.pendingLegs}
                group={group}
                base={group.base}
                nowSec={nowSec}
                defaultOpen={false}
                livePositions={livePositions}
                excludeMenu={excludeMenu}
                onCloseLeg={setCloseLeg}
                hedgeMenu={canHaveBox ? hedgeMenu : undefined}
              />
            )}
          </div>
        ) : (
          <p className="rounded-md border border-dashed border-ink-700 px-3 py-3 text-center text-sm text-ink-500">
            {t('assetCard.head.noLegsToPair')}
          </p>
        )}
      </div>

        {canHaveBox && (
          <CollateralBox
            coin={group.base}
            heldShorts={heldShorts}
            costs={hedgeCosts}
            onCloseHedge={(position, mark) => setCloseHedge({ position, mark })}
          />
        )}
        {excludedRows.length > 0 && (
          <div ref={excludedRef} className="mb-3 overflow-hidden rounded border border-ink-700">
            <div className="flex flex-wrap items-center gap-2 border-b border-ink-850 bg-wash/[0.04] px-3.5 py-2">
              <span className={microLabelClass}>{t('assetCard.excluded.title')}</span>
              <span className="text-[11px] text-ink-400">{t('assetCard.excluded.sub')}</span>
            </div>
            <table className="w-full border-collapse text-[12.5px] [&_td]:border-b [&_td]:border-ink-850 [&_td]:px-2.5 [&_td]:py-2 [&_tr:last-child_td]:border-b-0">
              <thead>
                <tr>
                  <th className="th text-left">{t('common.position')}</th>
                  <th className="th text-right">{t('common.size')}</th>
                  <th className="th text-right">{t('common.locked')}</th>
                  <th className="th text-right">{t('common.initialMargin')}</th>
                  <th className="th" />
                </tr>
              </thead>
              <tbody>
                {excludedRows.map((r) => {
                  const at = exclusionAt(exclusions[r.key]);
                  const show = (v: number) => (r.entryKind === 'rate' ? fmtPct(v) : fmtUsd(v));
                  return (
                    <tr key={r.key}>
                      <td className="whitespace-nowrap">
                        <LegName venue={r.leg.venue} kind="yu" side={r.leg.side} base={group.base} spreadVenues={r.leg.spreadVenues} />
                      </td>
                      <td className="num whitespace-nowrap text-right text-ink-100">
                        {fmtTokenQty(r.frac * r.legQty, r.unit)}
                        <span className="ml-1 text-ink-400">{r.frac >= 1 ? t('assetCard.excluded.wholeLeg') : t('assetCard.excluded.slice')}</span>
                      </td>
                      <td className="num whitespace-nowrap text-right text-ink-300">
                        {at !== null ? (
                          <span title={t('assetCard.excluded.atTitle')}>
                            {t('assetCard.excluded.at', { v: show(at) })}
                          </span>
                        ) : (
                          <span className="text-ink-500" title={t('assetCard.excluded.avgTitle')}>
                            {t('assetCard.excluded.atAvg', { v: r.entry !== null ? show(r.entry) : t('assetCard.pending') })}
                          </span>
                        )}
                      </td>
                      <td className="num whitespace-nowrap text-right text-ink-100">{fmtUsdCompact(r.leg.imUsd * r.frac)}</td>
                      <td className="whitespace-nowrap text-right">
                        <span className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            className="btn-ghost-xs"
                            title={t('assetCard.excluded.restoreTitle')}
                            onClick={() => onExclude(r.key, undefined)}
                          >
                            {t('assetCard.excluded.restore')}
                          </button>
                          <EditCell
                            exKey={r.key}
                            label={r.label}
                            unit={r.unit}
                            legQty={r.legQty}
                            entry={r.entry}
                            entryKind={r.entryKind}
                            current={exclusions[r.key]}
                            onExclude={onExclude}
                          />
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

      {closePerps !== null && (
        <ClosePairModal kind="perps" pair={closePerps} group={group} livePositions={livePositions} onClose={() => setClosePerps(null)} />
      )}
      {closePerpOnly !== null && (
        <ClosePerpOnlyModal pair={closePerpOnly} group={group} livePositions={livePositions} onClose={() => setClosePerpOnly(null)} />
      )}
      {closeLeg?.kind === 'perp' && closeLegSeen.current && (
        <ClosePopover
          position={closeLegSeen.current}
          attributedQty={closeLeg.qty}
          // The opposite perp at another venue is what cancels this leg's
          // price delta; without naming it the popover's "closing leaves
          // that one unhedged" warning could never show.
          hedgedSibling={(() => {
            const me = closeLeg.leg;
            const other = group.perpOpen.find((p) => p.venue !== me.venue && p.side !== me.side);
            return other ? { venue: other.venue, side: other.side } : null;
          })()}
          onDismiss={() => setCloseLeg(null)}
        />
      )}
      {closeHedge && (
        <ClosePopover
          position={livePositions.get(closeHedge.mark.symbol) ?? closeHedge.position}
          hedge={{ size: closeHedge.mark.size, price: closeHedge.mark.at }}
          onDismiss={() => setCloseHedge(null)}
        />
      )}
      {closeLeg?.kind === 'boros' && (
        <Modal
          title={
            <>
              {closeLeg.leg.spreadVenues ? t('assetCard.closeModal.closeName', { name: spreadName(group.base, closeLeg.leg.spreadVenues) }) : t('assetCard.borosOnly.closeLeg')}
              <span className="ml-2 text-[12px] font-normal text-ink-400">
                {/* A spread's title already names the coin. */}
                {closeLeg.leg.spreadVenues ? '' : `${prettyVenue(closeLeg.leg.venue)} · ${group.base} · `}
                {closeLeg.leg.maturity ? `${fmtDateLocal(closeLeg.leg.maturity)} · ` : ''}
                {sideWord(closeLeg.leg.side)}
              </span>
            </>
          }
          onClose={() => setCloseLeg(null)}
          roomy
          widthClass="w-[560px] max-w-[calc(100vw-32px)]"
        >
          <CloseBorosForm
            legs={[
              {
                kind: 'boros',
                venue: closeLeg.leg.venue,
                base: group.base,
                side: closeLeg.leg.side,
                notionalUsd: closeLeg.slice?.notionalUsd ?? closeLeg.leg.notionalUsd,
                collateral: closeLeg.leg.collateral,
                notionalToken: closeLeg.slice?.sizeToken ?? closeLeg.leg.sizeToken,
                marketId: closeLeg.leg.marketId,
                spreadVenues: closeLeg.leg.spreadVenues,
                entryApr: closeLeg.leg.entryApr ?? undefined,
                markApr: closeLeg.leg.markApr,
                maturity: closeLeg.leg.maturity,
                share: closeLeg.slice?.share ?? 1,
                cashFlowUsd: 0,
                mtmUsd: 0,
                tradePnlUsd: 0,
                feesUsd: 0,
                netUsd: 0,
                openedAt: null,
                warnings: [],
              },
            ]}
            closed={!group.borosOpen.some((b) => b.marketId === closeLeg.leg.marketId)}
            onDone={() => setCloseLeg(null)}
          />
        </Modal>
      )}
      {closeBoros !== null && (
        <ClosePairModal kind="boros" pair={closeBoros} group={group} livePositions={livePositions} onClose={() => setCloseBoros(null)} />
      )}
      {closeBorosOnly !== null && (
        <Modal
          title={
            <>
              {closeBorosOnly.borosLegs.length === 1 ? t('assetCard.borosOnly.closeLeg') : t('assetCard.borosOnly.closeLegs')}
              <span className="ml-2 text-[12px] font-normal text-ink-400">
                {group.base} · {prettyVenue(closeBorosOnly.longVenue)} ⇄ {prettyVenue(closeBorosOnly.shortVenue)} ·{' '}
                {fmtDateLocal(closeBorosOnly.maturity)} · {t('assetCard.closeModal.noPerps')}
              </span>
            </>
          }
          onClose={() => setCloseBorosOnly(null)}
          roomy
          widthClass="w-[680px] max-w-[calc(100vw-32px)]"
        >
          <div className="flex flex-col gap-3">
            <CloseBorosForm
              legs={closeBorosOnly.borosLegs.flatMap((y): (StrategyLeg & { spreadVenues: [string, string] | null })[] => {
                const b = group.borosOpen.find((x) => x.marketId === y.marketId);
                if (!b) return [];
                const cut = rowSlice(b, y) ?? { sizeToken: b.sizeToken, notionalUsd: b.notionalUsd, share: 1 };
                return [
                  {
                    kind: 'boros',
                    venue: b.venue,
                    base: group.base,
                    side: b.side,
                    notionalUsd: cut.notionalUsd,
                    collateral: b.collateral,
                    notionalToken: cut.sizeToken,
                    marketId: b.marketId,
                    spreadVenues: b.spreadVenues,
                    entryApr: b.entryApr ?? undefined,
                    markApr: b.markApr,
                    maturity: b.maturity,
                    share: cut.share,
                    cashFlowUsd: 0,
                    mtmUsd: 0,
                    tradePnlUsd: 0,
                    feesUsd: 0,
                    netUsd: 0,
                    openedAt: null,
                    warnings: [],
                  },
                ];
              })}
              onDone={() => setCloseBorosOnly(null)}
            />
          </div>
        </Modal>
      )}
      {rollOver !== null && (
        <RollPairModal pair={rollOver} group={group} nowSec={nowSec} onClose={() => setRollOver(null)} />
      )}

      {feesOpen && (
        <Modal title={t('assetCard.breakdown.title', { base: group.base })} onClose={() => setFeesOpen(false)} widthClass="w-[760px]">
          {(() => {
            const cell = 'px-2 py-1.5';
            const th = 'px-2 pb-1 text-[11px] font-normal text-ink-500';
            const perpRows = [
              ...group.perpOpen.map((l) => {
                const whole = exclusions[perpKey(l.symbol)] === 'all';
                const counted = whole ? l : unhedgedPartOf(l, exclusions);
                // A short partly the collateral hedge: its funding and fees all
                // count, as in the total; only the hedge part's price PnL is out.
                const isHedge = !whole && hedgeSliceOf(l, exclusions) !== null;
                return {
                  key: `o:${l.symbol}`,
                  venue: prettyVenue(l.venue),
                  status: isHedge
                    ? t('assetCard.breakdown.openHedge', { qty: fmtTokenSize(l.qty - unhedgedPartOf(l, exclusions).qty), base: group.base })
                    : t('assetCard.breakdown.open'),
                  note: '',
                  fundingUsd: (isHedge ? l.fundingUsd : counted.fundingUsd) as number | null,
                  priceUsd: counted.upnlUsd as number | null,
                  priceIsUpnl: true,
                  feesUsd: isHedge ? l.feesUsd : counted.feesUsd,
                  deduped: false,
                  excluded: whole,
                };
              }),
              ...group.perpClosed.map((r) => ({
                key: `c:${r.symbol}`,
                venue: prettyVenue(r.venue),
                status: t('assetCard.breakdown.closedCount', { n: r.count }),
                note: r.lastClosedAt !== null ? t('assetCard.breakdown.last', { date: fmtDateLocal(r.lastClosedAt) }) : '',
                fundingUsd: (r.fundingUsd !== 0 ? r.fundingUsd : null) as number | null,
                priceUsd: r.closedPnlUsd as number | null,
                priceIsUpnl: false,
                feesUsd: r.feesUsd,
                deduped: r.dedupedIntoOpen === true,
                excluded: exclusions[perpKey(r.symbol)] === 'all',
              })),
            ];
            const perpTotals = perpRows.reduce(
              (t, r) => ({
                funding: t.funding + (r.excluded ? 0 : (r.fundingUsd ?? 0)),
                price: t.price + (r.excluded ? 0 : (r.priceUsd ?? 0)),
                fees: t.fees + (r.excluded ? 0 : r.feesUsd),
              }),
              { funding: 0, price: 0, fees: 0 },
            );
            const borosRows = group.borosHistory.map((h) => ({
              key: h.marketId,
              venue: h.spreadVenues ? spreadName(group.base, h.spreadVenues) : prettyVenue(h.venue),
              maturity: fmtDateLocal(h.maturity),
              keep: histKeep(h),
              // GROSS of their own fees: an open-only market then shows ≈$0
              // trade PnL (the wire's net figure was really just the entry
              // fee), and all cost lives in the fee column once.
              // Settlement net of its own fee; only the TRADE fee is a
              // separate, avoidable cost worth a column.
              settleUsd: h.settleUsd * histKeep(h),
              tradeUsd: (h.tradePnlUsd + h.tradeFeeUsd) * histKeep(h),
              feesUsd: h.tradeFeeUsd * histKeep(h),
              rebateUsd: (h.rebateUsd ?? 0) * histKeep(h),
              excluded: exclusions[borosKey(h.marketId)] === 'all',
            }));
            const borosTotals = borosRows.reduce(
              (t, r) =>
                r.excluded
                  ? t
                  : {
                      settle: t.settle + r.settleUsd,
                      trade: t.trade + r.tradeUsd,
                      fees: t.fees + r.feesUsd,
                      rebate: t.rebate + r.rebateUsd,
                    },
              { settle: 0, trade: 0, fees: 0, rebate: 0 },
            );
            // The rebate column only exists for a rebated account — a non-rebated
            // user sees the table exactly as before.
            const showRebate = borosRows.some((r) => !r.excluded && r.rebateUsd > 0);
            const dim = (ex: boolean) => (ex ? 'opacity-40' : '');
            return (
              <>
                <div
                  className="mb-3 flex flex-wrap items-baseline gap-x-4 gap-y-1 rounded-md border border-ink-800 px-3 py-2 text-xs text-ink-400"
                  title={t('assetCard.breakdown.summaryTitle')}
                >
                  <span>
                    {t('assetCard.breakdown.carryFees')}{' '}
                    <span className="num">
                      <SignedNumber value={totals.pnlUsd - totals.priceResidualUsd} format={fmtUsd} />
                    </span>
                  </span>
                  <span>
                    {t('assetCard.breakdown.priceBasis')}{' '}
                    <span className="num">
                      <SignedNumber value={totals.priceResidualUsd} format={fmtUsd} />
                    </span>
                  </span>
                  {totals.breakdown.borosRebateUsd > 0 && (
                    <span title={t('assetCard.breakdown.rebateTitle')}>
                      {t('assetCard.breakdown.settlementRebate')}{' '}
                      <span className="num">
                        <SignedNumber value={totals.breakdown.borosRebateUsd} format={fmtUsd} className="!text-grass" />
                      </span>
                    </span>
                  )}
                  <span
                    className="text-ink-600"
                    title={t('assetCard.breakdown.mtmTitle')}
                  >
                    {t('assetCard.breakdown.borosMtm')}{' '}
                    <span className="num">
                      <SignedNumber value={totals.mtmUsd} format={fmtUsd} className="!text-ink-500" />
                    </span>
                  </span>
                  <span className="ml-auto font-semibold text-ink-300">
                    {t('common.pnl')}{' '}
                    <span className="num">
                      <SignedNumber value={totals.pnlUsd} format={fmtUsd} />
                    </span>
                  </span>
                </div>
                {venueCarry.length > 1 && (
                  <div
                    className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-500"
                    title={t('assetCard.breakdown.netCarryTitle')}
                  >
                    <span className="text-[11px] font-normal text-ink-500">
                      {t('assetCard.breakdown.netCarry')}
                    </span>
                    {venueCarry.map(([v, usd]) => (
                      <span key={v} className="num">
                        {prettyVenue(v)} <SignedNumber value={usd} format={fmtUsd} />
                      </span>
                    ))}
                  </div>
                )}
                <p className="mb-1 text-[14px] font-semibold text-ink-50">
                  {t('assetCard.breakdown.perpsByVenue')}
                </p>
                {perpRows.length ? (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left">
                        <th className={th}>{t('common.venue')}</th>
                        <th className={th}>{t('common.position')}</th>
                        <th className={`${th} text-right`}>{t('assetCard.breakdown.funding')}</th>
                        <th className={`${th} text-right`}>{t('assetCard.breakdown.pricePnl')}</th>
                        <th className={`${th} text-right`}>{t('common.fees')}</th>
                      </tr>
                    </thead>
                    <tbody className="num">
                      {perpRows.map((r) => (
                        <tr key={r.key} className={dim(r.excluded)}>
                          <td className={`${cell} text-ink-300`}>{r.venue}</td>
                          <td className={`${cell} text-xs text-ink-500`}>
                            {r.status}
                            {r.note && ` · ${r.note}`}
                            {r.excluded && ` · ${t('assetCard.head.excluded')}`}
                          </td>
                          <td className={`${cell} text-right`}>
                            {r.fundingUsd === null ? (
                              <span
                                className="text-ink-600"
                                title={r.deduped ? t('assetCard.breakdown.carriedTitle') : undefined}
                              >
                                {r.deduped ? t('assetCard.row.inOpen') : '—'}
                              </span>
                            ) : (
                              <SignedNumber value={r.fundingUsd} format={fmtUsd} />
                            )}
                          </td>
                          <td
                            className={`${cell} text-right`}
                            title={r.priceIsUpnl ? t('assetCard.breakdown.unrealized') : undefined}
                          >
                            {r.priceUsd === null ? (
                              <span className="text-ink-600">—</span>
                            ) : (
                              <SignedNumber value={r.priceUsd} format={fmtUsd} />
                            )}
                          </td>
                          <td className={`${cell} text-right text-ink-300`}>
                            {r.deduped ? (
                              <span
                                className="text-ink-600"
                                title={t('assetCard.breakdown.countedTitle')}
                              >
                                {t('assetCard.row.inOpen')}
                              </span>
                            ) : (
                              fmtUsd(r.feesUsd)
                            )}
                          </td>
                        </tr>
                      ))}
                      <tr className="border-t border-ink-700 font-semibold">
                        <td className={`${cell} text-[12px] font-normal leading-[14.52px] text-ink-300`} colSpan={2}>
                          {t('assetCard.breakdown.total')}
                        </td>
                        <td className={`${cell} text-right`}>
                          <SignedNumber value={perpTotals.funding} format={fmtUsd} />
                        </td>
                        <td className={`${cell} text-right`}>
                          <SignedNumber value={perpTotals.price} format={fmtUsd} />
                        </td>
                        <td className={`${cell} text-right text-ink-200`}>{fmtUsd(perpTotals.fees)}</td>
                      </tr>
                    </tbody>
                  </table>
                ) : (
                  <p className="text-sm text-ink-600">{t('assetCard.breakdown.noPerp')}</p>
                )}

                <p className="mb-1 mt-5 text-[14px] font-semibold text-ink-50">
                  {t('assetCard.breakdown.borosByMarket')}
                </p>
                {borosRows.length ? (
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left">
                        <th className={th}>{t('common.market')}</th>
                        <th className={th}>{t('common.maturity')}</th>
                        <th className={`${th} text-right`}>{t('common.settlement')}</th>
                        <th className={`${th} text-right`}>{t('assetCard.bundleHead.tradePnl')}</th>
                        <th className={`${th} text-right`}>{t('common.fees')}</th>
                        {showRebate && <th className={`${th} text-right`}>{t('assetCard.breakdown.rebates')}</th>}
                      </tr>
                    </thead>
                    <tbody className="num">
                      {borosRows.map((r) => (
                        <tr key={r.key} className={dim(r.excluded)}>
                          <td className={`${cell} text-ink-300`}>{r.venue}</td>
                          <td className={`${cell} text-xs text-ink-500`}>
                            {r.maturity}
                            {r.excluded && ` · ${t('assetCard.head.excluded')}`}
                          </td>
                          <td className={`${cell} text-right`}>
                            <SignedNumber value={r.settleUsd} format={fmtUsd} />
                          </td>
                          <td className={`${cell} text-right`}>
                            <SignedNumber value={r.tradeUsd} format={fmtUsd} />
                          </td>
                          <td className={`${cell} text-right text-ink-300`}>{fmtUsd(r.feesUsd)}</td>
                          {showRebate && (
                            <td className={`${cell} text-right ${r.rebateUsd > 0 ? 'text-grass' : 'text-ink-500'}`}>
                              {r.rebateUsd > 0 ? fmtUsd(r.rebateUsd) : '—'}
                            </td>
                          )}
                        </tr>
                      ))}
                      <tr className="border-t border-ink-700 font-semibold">
                        <td className={`${cell} text-[12px] font-normal leading-[14.52px] text-ink-300`} colSpan={2}>
                          {t('assetCard.breakdown.total')}
                        </td>
                        <td className={`${cell} text-right`}>
                          <SignedNumber value={borosTotals.settle} format={fmtUsd} />
                        </td>
                        <td className={`${cell} text-right`}>
                          <SignedNumber value={borosTotals.trade} format={fmtUsd} />
                        </td>
                        <td className={`${cell} text-right text-ink-200`}>{fmtUsd(borosTotals.fees)}</td>
                        {showRebate && (
                          <td className={`${cell} text-right text-grass`}>{fmtUsd(borosTotals.rebate)}</td>
                        )}
                      </tr>
                    </tbody>
                  </table>
                ) : (
                  <p className="text-sm text-ink-600">{t('assetCard.breakdown.noBoros')}</p>
                )}
                <p className="mt-3 text-[11px] text-ink-600">
                  {t('assetCard.breakdown.note')}
                  {showRebate && (
                    <>
                      {' '}
                      <Trans
                        i18nKey="assetCard.breakdown.rebateNote"
                        components={{
                          a: (
                            <a
                              href="https://boros.pendle.finance/portfolio?info=myAccount"
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-ink-300 underline hover:text-ink-100"
                            />
                          ),
                        }}
                      />
                    </>
                  )}
                </p>
              </>
            );
          })()}
        </Modal>
      )}
    </div>
  );
}