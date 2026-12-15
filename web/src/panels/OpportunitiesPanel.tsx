/**
 * Forward-looking fixed-return opportunities — one collapsible card per viable
 * Boros PAIR (a group with three markets offers three of them), best APR first,
 * narrowed by the facet bar above the list.
 *   Collapsed — an identity band (asset, the two venue legs, warning chips)
 *               over the net fixed APR ON CAPITAL as the hero (the Positions
 *               view's basis) beside labelled capital / return / notional
 *               stats, Details + Execute.
 *   Expanded  — the four legs the trade opens, the spread it locks, and the
 *               profit + capital waterfalls.
 * Owns the persisted assumptions — capital, Boros entry, perp entry, exit and
 * the simulated VIP tier, each an independent knob — and the single query they
 * drive. Executing only PREFILLS the pair ticket — submission stays behind its
 * hold-to-confirm control.
 */
import { ArrowLeftRight, ArrowUpRight, ChartSpline, Search, TriangleAlert } from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { isSharingOn, postSharingEvent } from '../chat/sharingApi';
import { t } from '../i18n';
import { amountError } from '../lib/amount';
import {
  isValidOpportunitySize,
  opportunitySizeBounds,
  PERP_SLIPPAGE_CLIP_USD,
  useBorosPairContext,
  useOpportunities,
  usePositions,
  useRebate,
} from '../api/queries';
import type {
  BorosEntryMode,
  EntryMode,
  ExitMode,
  OpportunityBorosLeg,
  OpportunityGroup,
  OpportunityPair,
  Rebate,
} from '../api/types';
import { Chip, type ChipTone } from '../components/Chip';
import { EmptyState } from '../components/EmptyState';
import { Notes } from '../components/Notes';
import { QueryError } from '../components/QueryError';
import { Skeleton } from '../components/Skeleton';
import { SpreadIcon, TokenIcon, VenueIcon } from '../components/AssetIcon';
import { Caret } from '../components/Caret';
import { borosMarketUrl, isUsdCollateral } from '../lib/boros';
import { spreadName } from '../lib/spread';
import {
  fmtAge,
  fmtDateLocal,
  fmtDateShort,
  fmtNotionalShort,
  fmtPct,
  fmtTokenQty,
  fmtUsd,
  prettyVenue,
  sig,
} from '../lib/fmt';
import { OPPORTUNITIES_STORAGE_KEY, readJson, writeJson } from '../lib/storage';
import { useDebounced } from '../lib/useDebounced';
import { useTradeFlowOptional } from '../trade/TradeFlow';
import { OpportunityFilterBar } from './OpportunityFilterBar';
import { canChartCapital, canChartProfit, OpportunityWaterfall } from './OpportunityWaterfall';
import { SIZE_PRESETS } from './opportunitySizes';
import { SpreadReturnModal } from './SpreadReturnModal';
import { spreadReturnModel } from './spreadReturnModel';
import { heldBorosOf, heldPerpsOf, repriceHeld, type HeldBook, type HeldTag } from './heldPerps';
import { applyRebate } from './opportunityRebate';
import { rebateAccountLabel, rebateAppliesTo, rebateChipLabel, rebateLegsNote } from '../lib/rebate';
import { useActiveWallet, useTrackedAddressOptional } from './trackedAddress';
import {
  applyFilters,
  hasActiveFilter,
  loadFilters,
  maturityDays,
  NO_FILTERS,
  saveFilters,
  toRows,
  type OpportunityFilters,
} from './opportunityFilters';
import { localizeServerText } from '../i18n/serverMessages';

export { OPPORTUNITIES_STORAGE_KEY };

/** v1 coupled the notional to the Boros entry mode ('market-100k'); v2 splits
 * them into two independent knobs, so v1 blobs are migrated once and dropped. */
const LEGACY_STORAGE_KEY = 'crossex.opportunities.v1';

const ENTRY_MODE_LABEL = {
  'both-market': 'opportunities.panel.entryBothMarket',
  'maker-hedge': 'opportunities.panel.entryMakerHedge',
} as const satisfies Record<EntryMode, string>;

const EXIT_MODE_LABEL = {
  close: 'opportunities.panel.exitClose',
  roll: 'opportunities.panel.exitRoll',
} as const satisfies Record<ExitMode, string>;

/** Long-form forms of the same knobs — the buttons are terse, the summary line
 * and the empty state read as sentences. */
const ENTRY_MODE_PROSE = {
  'both-market': 'opportunities.panel.entryProseBothMarket',
  'maker-hedge': 'opportunities.panel.entryProseMakerHedge',
} as const satisfies Record<EntryMode, string>;

const EXIT_MODE_PROSE = {
  close: 'opportunities.panel.exitProseClose',
  roll: 'opportunities.panel.exitProseRoll',
} as const satisfies Record<ExitMode, string>;

export interface StoredControls {
  /** Every card is sized by capital: it is what the APR is on, and what a
   * trader budgets. */
  capitalUsd: number;
  borosEntry: BorosEntryMode;
  entryMode: EntryMode;
  exitMode: ExitMode;
  /** Credit the account's settlement-fee rebate into every APR. Default on —
   * the rebate is a real, unconditional discount for a rebated account. Only
   * ever shown/applied when the account has a rebate at all. */
  includeRebate: boolean;
}

const DEFAULTS: StoredControls = {
  capitalUsd: 200_000,
  borosEntry: 'market',
  entryMode: 'maker-hedge',
  // 'roll' by default: an assumed exit cost is a decision the user has not
  // made yet, and it understates every quote.
  exitMode: 'roll',
  includeRebate: true,
};

const validEntryMode = (v: unknown): EntryMode =>
  v === 'both-market' || v === 'maker-hedge' ? v : DEFAULTS.entryMode;

const validExitMode = (v: unknown): ExitMode =>
  v === 'close' || v === 'roll' ? v : DEFAULTS.exitMode;

/** The saved capital. Saves from 1.7.7 hold a preset name beside a separate
 * custom size, and the preset name wins, as it did on screen. A saved notional
 * size is dropped: the same figure means a ~7× smaller trade as capital. */
const storedCapital = (
  usd: unknown,
  legacyChoice: unknown,
  legacyCustom: unknown,
  fallback: number,
): number => {
  if (typeof usd === 'number' && isValidOpportunitySize('capital', usd)) return usd;
  const preset = SIZE_PRESETS.find((o) => o.value === legacyChoice);
  if (preset) return preset.usd;
  if (legacyChoice === 'custom' && typeof legacyCustom === 'number' && isValidOpportunitySize('capital', legacyCustom))
    return legacyCustom;
  return fallback;
};

/** v1 → v2: keep the entry and exit modes. v1's size was a notional, so the
 * capital starts at its default, and v1's 'mark' choice has no home any more —
 * every card is priced market-at-size. */
function migrateLegacy(): StoredControls | null {
  const raw = localStorage.getItem(LEGACY_STORAGE_KEY);
  if (raw === null) return null;
  const p = JSON.parse(raw) as { entryMode?: unknown; exitMode?: unknown } | null;
  return {
    ...DEFAULTS,
    borosEntry: 'market',
    entryMode: validEntryMode(p?.entryMode),
    exitMode: validExitMode(p?.exitMode),
    includeRebate: DEFAULTS.includeRebate,
  };
}

/** Read the persisted controls; anything corrupt falls back to its default. */
export function loadControls(base: StoredControls = DEFAULTS): StoredControls {
  try {
    if (localStorage.getItem(OPPORTUNITIES_STORAGE_KEY) === null) {
      const migrated = migrateLegacy();
      if (migrated) {
        writeJson(OPPORTUNITIES_STORAGE_KEY, migrated);
        localStorage.removeItem(LEGACY_STORAGE_KEY);
        return migrated;
      }
    }
  } catch {
    /* best-effort: an unreadable v1 blob just leaves the v2 read below */
  }
  return readJson<StoredControls>(OPPORTUNITIES_STORAGE_KEY, base, (parsed) => {
    const p = parsed as
      | {
          capitalUsd?: unknown;
          capitalChoice?: unknown;
          customCapitalUsd?: unknown;
          borosEntry?: unknown;
          entryMode?: unknown;
          exitMode?: unknown;
          includeRebate?: unknown;
        }
      | null;
    return {
      capitalUsd: storedCapital(p?.capitalUsd, p?.capitalChoice, p?.customCapitalUsd, base.capitalUsd),
      borosEntry:
        p?.borosEntry === 'mark' || p?.borosEntry === 'market' ? p.borosEntry : base.borosEntry,
      entryMode:
        p?.entryMode === 'both-market' || p?.entryMode === 'maker-hedge'
          ? p.entryMode
          : base.entryMode,
      exitMode: p?.exitMode === 'close' || p?.exitMode === 'roll' ? p.exitMode : base.exitMode,
      includeRebate: typeof p?.includeRebate === 'boolean' ? p.includeRebate : base.includeRebate,
    };
  });
}

/** The value when it is a real number, else null. Covers a key that is ABSENT
 * as well as one that is explicitly null: the API response is cast, not
 * validated, and `fmtUsd(undefined)` prints the literal string "undefined". */
const finite = (v: number | null | undefined): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

/** Missing number → an em dash carrying the reason, never "NaN". */
function Dash({ why }: { why: string }) {
  return (
    <span className="num text-ink-500" title={why}>
      —
    </span>
  );
}

/** One labelled figure of the collapsed card's stat row: a quiet 10px label
 * over a 12px value, so the APR beside them leads and every card's figures
 * sit at the same x. */
function Stat({ label, title, children }: { label: string; title?: string; children: ReactNode }) {
  return (
    <span className="flex flex-col gap-1">
      <span className="whitespace-nowrap text-[10px] leading-3 text-ink-500">{label}</span>
      <span className="num whitespace-nowrap text-[12px] leading-4 text-ink-200" title={title}>
        {children}
      </span>
    </span>
  );
}

interface CardChip {
  key: string;
  label: string;
  title: string;
  /** Warnings stay amber (the default); informational chips mute to neutral. */
  tone?: ChipTone;
}

/** The one sentence a thin Boros book puts on every number it nulls. */
const THIN_BOOK_WHY = 'opportunities.card.thinBookWhy';

/**
 * Warning chips for one card, derived only from the pair's own field status.
 * The server's warnings are full prose sentences, not codes — they read as the
 * notes they are, in the hero's title, never squeezed into an inline badge.
 */
function cardChips(pair: OpportunityPair): CardChip[] {
  const chips: CardChip[] = [];
  if (pair.execSpreadApr === null) {
    chips.push({ key: 'thin', label: t('opportunities.card.chipThin'), title: t(THIN_BOOK_WHY) });
  }
  if (pair.costs.totalUsd === null) {
    chips.push({
      key: 'costs',
      label: t('opportunities.card.chipCosts'),
      title: t('opportunities.card.chipCostsTitle'),
    });
  }
  for (const [side, leg] of [
    ['long', pair.longLeg],
    ['short', pair.shortLeg],
  ] as const) {
    if (!leg.crossexSymbol) {
      chips.push({
        key: `sym:${side}`,
        label: t('opportunities.card.chipNoSymbol', { venue: prettyVenue(leg.venue) }),
        title: t('opportunities.card.chipNoSymbolTitle', { venue: prettyVenue(leg.venue), base: leg.base }),
      });
    }
  }
  return chips;
}

/** The one sentence every null capital number carries. */
const CAPITAL_WHY = 'opportunities.card.capitalWhy';

/** The hero's title: same wording as the Positions card, plus what "capital"
 * means for a trade that isn't open yet. */
const CAPITAL_APR_TITLE = 'opportunities.card.capitalAprTitle';

/**
 * One venue's pane in the opened card: the venue, why the trade is on this
 * side of it ("Funding is cheap here"), and its legs as quiet lines. Outlined,
 * not filled, so the waterfall below keeps the eye.
 */
function VenuePane({ venue, why, children }: { venue: string; why: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-wash/[0.08] px-4 py-3">
      <div className="flex min-w-0 items-center gap-2">
        <VenueIcon venue={venue} size={16} />
        <span className="text-[13px] font-semibold text-ink-50">{prettyVenue(venue)}</span>
        <span className="truncate text-[12px] text-ink-500">{why}</span>
      </div>
      {children}
    </div>
  );
}

/**
 * One leg, one line: its number (the order the legs open in), what it is
 * ("Long BTC"), one detail, then where it trades — "CrossEx", or a "Boros ↗"
 * link to the market with the side prefilled.
 */
function LegLine({
  n,
  side,
  label,
  icon,
  detail,
  href,
  boros = false,
}: {
  n: number;
  side: 'short' | 'long';
  label: string;
  icon?: ReactNode;
  detail?: ReactNode;
  href?: string;
  /** A Boros leg with no market to link to (the guide's example) still says "Boros". */
  boros?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex min-w-0 items-center gap-2 text-[12px]">
      <span
        aria-hidden="true"
        className={`num inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-[10px] font-bold ${
          side === 'short' ? 'bg-guava/10 text-guava' : 'bg-grass/[0.12] text-grass'
        }`}
      >
        {n}
      </span>
      {icon}
      <span className="num truncate font-medium text-ink-100" title={label}>
        {label}
      </span>
      {detail && <span className="ml-auto flex shrink-0 items-center">{detail}</span>}
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          title={t(side === 'short' ? 'opportunities.card.openOnBorosShort' : 'opportunities.card.openOnBorosLong')}
          /* "Boros" alone does not say which rate; a link's accessible name has
             to stand alone. */
          aria-label={t('opportunities.card.fundingOnBoros', { label })}
          className={`${detail ? '' : 'ml-auto'} inline-flex shrink-0 items-center gap-0.5 text-[11px] font-medium text-pastel-blue transition-opacity hover:opacity-80`}
        >
          Boros
          <ArrowUpRight size={11} aria-hidden />
        </a>
      ) : (
        <span className={`${detail ? '' : 'ml-auto'} w-[46px] shrink-0 text-right text-[11px] text-ink-500`}>{boros ? 'Boros' : 'CrossEx'}</span>
      )}
    </div>
  );
}

/** A Boros leg's line. Its fixed rate is the one number on it: a short
 * receives the rate and a long pays it, so the sign is the rate's own, flipped
 * for a long — grass and unsigned when received, guava with a "−" when paid.
 * The book's impact and the mid ride on the hover. A book too thin to lock
 * the size shows no rate at all, never the mid as if it were lockable. */
function BorosLegLine({
  n,
  leg,
  label,
  icon,
  linked = true,
}: {
  n: number;
  leg: OpportunityBorosLeg;
  label: string;
  icon?: ReactNode;
  linked?: boolean;
}) {
  const side = leg.side === 'SHORT' ? 'short' : 'long';
  const rate = leg.execApr;
  const receives = rate !== null && (side === 'short' ? rate : -rate) >= 0;
  return (
    <LegLine
      n={n}
      side={side}
      label={label}
      icon={icon}
      href={linked ? borosMarketUrl(leg.marketId, side) : undefined}
      boros
      detail={
        rate === null || !Number.isFinite(rate) ? (
          <Dash why={t(THIN_BOOK_WHY)} />
        ) : (
          <span
            className={`num whitespace-nowrap rounded px-1.5 py-px text-[11px] font-semibold ${
              receives ? 'bg-grass/10 text-grass' : 'bg-guava/10 text-guava'
            }`}
            title={`${t('opportunities.card.afterImpact', { apr: fmtPct(rate) }).replace(/<\/?v>/g, '')}\n${t(
              'opportunities.card.midTitle',
              { mid: fmtPct(leg.midApr) },
            )}`}
          >
            {t('opportunities.card.fixedApr', { apr: `${receives ? '' : '−'}${fmtPct(Math.abs(rate))}` })}
          </span>
        )
      }
    />
  );
}

/**
 * The legs grouped by venue, in the order they open: each venue's perp and
 * the Boros leg on that venue's rate; a spread market is ONE Boros leg on
 * both rates, on its own line under the two venues. The user guide draws the
 * same panes with an example pair, so the guide and the card look alike.
 */
export function StrategyLegs({
  base,
  longVenue,
  shortVenue,
  longLeverageMax,
  shortLeverageMax,
  borosLegs,
  linked = true,
}: {
  base: string;
  longVenue: string;
  shortVenue: string;
  longLeverageMax: number | null;
  shortLeverageMax: number | null;
  borosLegs: OpportunityBorosLeg[];
  /** False for an example pair: its Boros legs have no market to open. */
  linked?: boolean;
}) {
  const { t } = useTranslation();
  const spreadLeg = borosLegs.find((leg) => leg.spreadVenues !== null) ?? null;
  const shortBoros = borosLegs.find((leg) => leg.side === 'SHORT');
  const longBoros = borosLegs.find((leg) => leg.side === 'LONG');
  const leverage = (max: number | null) =>
    max === null ? undefined : (
      <span className="text-ink-400">{t('opportunities.card.upToLeverage', { max })}</span>
    );
  return (
    <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
      <VenuePane venue={longVenue} why={t('opportunities.card.fundingCheap')}>
        <LegLine n={1} side="long" label={t('opportunities.card.longBase', { base })} detail={leverage(longLeverageMax)} />
        {!spreadLeg && longBoros && <BorosLegLine linked={linked} n={2} leg={longBoros} label={t('opportunities.card.longBase', { base })} />}
      </VenuePane>
      <VenuePane venue={shortVenue} why={t('opportunities.card.fundingRich')}>
        <LegLine
          n={spreadLeg ? 2 : 3}
          side="short"
          label={t('opportunities.card.shortBase', { base })}
          detail={leverage(shortLeverageMax)}
        />
        {!spreadLeg && shortBoros && <BorosLegLine linked={linked} n={4} leg={shortBoros} label={t('opportunities.card.shortBase', { base })} />}
      </VenuePane>
      {spreadLeg?.spreadVenues && (
        <div className="rounded-lg border border-wash/[0.08] px-4 py-2.5 lg:col-span-2">
          <BorosLegLine
            linked={linked}
            n={3}
            leg={spreadLeg}
            icon={<SpreadIcon venues={spreadLeg.spreadVenues} size={16} />}
            label={t(spreadLeg.side === 'SHORT' ? 'opportunities.card.shortBase' : 'opportunities.card.longBase', {
              base: spreadName(base, spreadLeg.spreadVenues),
            })}
          />
        </div>
      )}
    </div>
  );
}

/** The trade's Net effect, the opened card's first line: "Locks a 5.00% funding
 * spread at 10.8x effective leverage → 26.4% APR on $201k capital". */
export function NetEffect({
  pair,
}: {
  pair: Pick<OpportunityPair, 'execSpreadApr' | 'netFixedAprOnCapital' | 'capitalUsd' | 'effectiveLeverage'>;
}) {
  const { t } = useTranslation();
  if (pair.execSpreadApr === null || pair.netFixedAprOnCapital === null || pair.capitalUsd === null) return null;
  const b = <span className="num font-semibold text-ink-50" />;
  return (
    <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1 rounded-lg bg-wash/[0.04] p-4 text-[12px] leading-[1.5] text-ink-200">
      <span className="mr-1 font-semibold text-ink-50">{t('opportunities.card.netEffect')}</span>
      <span className="whitespace-nowrap">
        <Trans i18nKey="opportunities.card.netLocks" values={{ spread: fmtPct(pair.execSpreadApr) }} components={{ b }} />
      </span>
      {pair.effectiveLeverage !== null && Number.isFinite(pair.effectiveLeverage) && (
        <span className="whitespace-nowrap">
          <Trans
            i18nKey="opportunities.card.netLeverage"
            values={{ lev: `${pair.effectiveLeverage.toFixed(1)}x` }}
            components={{ b }}
          />
        </span>
      )}
      <span className="whitespace-nowrap">
        <Trans
          i18nKey="opportunities.card.netApr"
          values={{
            apr: `${(pair.netFixedAprOnCapital * 100).toFixed(1)}%`,
            capital: fmtNotionalShort(pair.capitalUsd),
          }}
          components={{
            apr: <span className={`num font-semibold ${pair.netFixedAprOnCapital < 0 ? 'text-guava' : 'text-grass'}`} />,
            b,
          }}
        />
      </span>
    </div>
  );
}

/** The opened card's selected look: the info outline and a wash of info
 * fading down — the Boros row's selected state. */
const CARD_OPEN =
  'shadow-[0_0_0_1px_rgb(191_200_223/0.18),0_0_22px_rgb(191_200_223/0.1)] ring-1 ring-inset ring-info';
const CARD_OPEN_BG = { backgroundImage: 'linear-gradient(to bottom, rgb(96 121 255 / 0.12), rgb(96 121 255 / 0.04))' };
/** The card's hairlines: one step above the surface, as the Boros list draws them. */
const CARD_RULE = 'border-[#2B3B55]';

/** The card a Simulate returns pop-up was opened from, as it was priced then:
 * the pop-up re-prices the same pair (by `key`) at its own settings. */
interface Simulating {
  key: string;
  group: OpportunityGroup;
  pair: OpportunityPair;
  hasPerps: boolean;
}

const OpportunityCard = memo(function OpportunityCard({
  rowKey,
  group,
  pair: served,
  rebate = null,
  includeRebate = false,
  onOpenStrategy,
  onSimulate,
  held = null,
}: {
  /** The row's pair key (opportunityFilters `toRows`). */
  rowKey: string;
  /** Opens the Simulate returns pop-up for this card. */
  onSimulate: (s: Simulating) => void;
  /** Set when this row is a later maturity of a hedge the reader runs: the
   * band says so, and the "existing perp position" toggle starts ON. */
  held?: HeldTag | null;
  /** The cohort the pair belongs to — collateral, maturity, underlying. */
  group: OpportunityGroup;
  /** THE trade this card is about. One group serves several: every viable venue
   * combination in it is its own card. */
  pair: OpportunityPair;
  /** The account's settlement-fee rebate config — drives the "fee rebate" chip
   * (shown when it reaches either leg) and, with `includeRebate`, the reprice.
   * Null = no rebate, chip hidden. */
  rebate?: Rebate | null;
  /** Whether to CREDIT the rebate into this card's APR (the "Include rebate in
   * APR" toggle). The chip shows regardless; only the reprice honours this. */
  includeRebate?: boolean;
  /** Opens the guided 2-step wizard for this pair — Boros rate legs first,
   * then the perp hedge. null when there is no trade-flow provider (the
   * landing build); the button then explains itself. `sizeBase` sizes the
   * legs in the Boros collateral when that IS the base coin, so all four
   * match without an eyeballed conversion. */
  onOpenStrategy:
    | ((pair: OpportunityPair, maturitySec: number, sizeBase?: number) => void)
    | null;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  /**
   * "I have existing perp position": prices THIS row with no perp entry cost
   * (see heldPerps.repriceHeld). On by default exactly when the row was
   * detected as a rollover opportunity, off otherwise — and the reader's own
   * click wins from then on. `null` = untouched, so a detection that lands
   * AFTER mount (the positions feed warms up a beat behind the list) still
   * turns the default on (his call 2026-09-20).
   */
  const [hasPerpsChoice, setHasPerpsChoice] = useState<boolean | null>(null);
  // THIS pair's own notional: under a capital target each pair solves its own.
  const notionalUsd = served.notionalUsd;
  const hasPerps = hasPerpsChoice ?? held === 'rollover';
  // repriceHeld first (drops perp entry cost), then applyRebate (credits the
  // settlement-fee rebate) — both pure OpportunityPair → OpportunityPair, so
  // they compose and every downstream identity still closes.
  const pair = useMemo(() => {
    const priced = hasPerps ? repriceHeld(served, notionalUsd) : served;
    return rebate && includeRebate ? applyRebate(priced, rebate, notionalUsd) : priced;
  }, [hasPerps, served, notionalUsd, rebate, includeRebate]);
  // The chip shows whenever the rebate actually reaches one of this card's two
  // markets (active window + market filter) — independent of the toggle.
  const rebatedLegs = rebate ? pair.borosLegs.filter((leg) => rebateAppliesTo(rebate, leg.marketId)) : [];
  const rebatedMarketIds = rebatedLegs.map((leg) => leg.marketId);
  const rebateChip = rebate && rebatedLegs.length > 0 ? rebate : null;
  const rebateLegs = rebateChip ? rebateLegsNote(rebateChip, rebatedLegs) : '';
  const chips = cardChips(pair);
  const spreadLeg = pair.borosLegs.find((leg) => leg.spreadVenues !== null) ?? null;
  // Only the PAIR's own reasons — they explain this card's own numbers. The
  // group's warnings are about the other markets in the cohort ("… has no
  // CrossEx perp venue"), and those rows stopped being displayed with the
  // markets table.
  const reasons = [...new Set(pair.reasons)].map(localizeServerText);
  const base = pair.base || group.underlying;
  const capitalApr = pair.netFixedAprOnCapital;
  const capitalUsd = finite(pair.capitalUsd);
  const estProfitUsd = finite(pair.estProfitUsd);
  // No "caveats" chip: the same `reasons` already hang off the two numbers they
  // qualify (the APR and Capital titles below), so a third copy on the header
  // strip only added a badge the mock doesn't carry and the reader can't act on.
  const days = maturityDays(group.secondsToMaturity);
  const maturityTitle = t('opportunities.card.maturityTitle', {
    date: fmtDateLocal(group.maturity),
    left: fmtAge(group.secondsToMaturity * 1000),
  });
  // Token-margined groups also size in the collateral token — bracket the
  // notional with that amount (USDT groups stay pure-dollar).
  // ⚠ USDC counts as dollars too — testing `!== 'USDT'` alone handed a
  // USDC-collateral group a token quantity, which then armed both tickets in
  // "base" units for a market whose size is already dollars.
  const collateralQty =
    !isUsdCollateral(group.collateral) &&
    group.collateralPriceUsd !== null &&
    group.collateralPriceUsd > 0
      ? { qty: notionalUsd / group.collateralPriceUsd, symbol: group.collateral }
      : null;
  // Both legs unmapped ⇒ the ticket would arm nothing; one missing is fine (it
  // leaves that leg unselected by design). Fungible groups can collapse two
  // different assets, and the ticket only takes one base.
  const basesDiffer = pair.shortLeg.base !== pair.longLeg.base;
  const noSymbols = !pair.shortLeg.crossexSymbol && !pair.longLeg.crossexSymbol;
  const executeDisabled = noSymbols || basesDiffer || onOpenStrategy === null;
  const executeTitle = basesDiffer
    ? t('opportunities.card.basesDiffer', { short: pair.shortLeg.base, long: pair.longLeg.base })
    : noSymbols
      ? t('opportunities.card.noSymbols', {
          short: prettyVenue(pair.shortLeg.venue),
          long: prettyVenue(pair.longLeg.venue),
          base: pair.base,
        })
      : t('opportunities.card.executeTitle');
  const detailsDisabled =
    !canChartProfit(pair) && !canChartCapital(pair) && pair.execSpreadApr === null;
  const detailsTitle = detailsDisabled
    ? t('opportunities.card.detailsDisabled')
    : undefined;
  const chartable = canChartProfit(pair) || canChartCapital(pair);

  // The whole card toggles the details, not just the caret — but never when
  // the click was really for a control inside it, or was a text selection
  // (copying the APR must not collapse the card). Keyboard users get the same
  // toggle through the caret button's aria-expanded.
  const toggleFromCard = (e: MouseEvent<HTMLDivElement>) => {
    if (detailsDisabled) return;
    if ((e.target as HTMLElement).closest('button, a, input, select, label')) return;
    if (window.getSelection()?.toString()) return;
    setOpen((v) => !v);
  };

  const openStrategy = () =>
    // Size in the Boros collateral when that IS the base coin, so all four
    // legs match without an eyeballed conversion; USDT-margined cohorts keep
    // the dollar figure.
    onOpenStrategy?.(
      pair,
      group.maturity,
      collateralQty && collateralQty.symbol.toUpperCase() === pair.base.toUpperCase() ? collateralQty.qty : undefined,
    );

  const legs = (
    <StrategyLegs
      base={base}
      longVenue={pair.longLeg.venue}
      shortVenue={pair.shortLeg.venue}
      longLeverageMax={pair.capital.longLeverageMax}
      shortLeverageMax={pair.capital.shortLeverageMax}
      borosLegs={pair.borosLegs}
    />
  );

  // The two venues, knocked back: what a trader reads after the asset and the
  // APR. Each with its mark, its name and the side as a coloured L / S.
  const venues = (
    <span className="flex items-center gap-1.5 whitespace-nowrap text-[12px] text-ink-300">
      {[pair.longLeg.venue, pair.shortLeg.venue].map((venue, i) => (
        <span key={`${venue}-${i}`} className="flex items-center gap-1">
          {i === 1 && <ArrowLeftRight size={11} aria-hidden className="mr-0.5 text-ink-500" />}
          <VenueIcon venue={venue} size={16} />
          <span>{prettyVenue(venue)}</span>
          <span
            className={`font-semibold ${i === 0 ? 'text-grass' : 'text-guava'}`}
            title={t(i === 0 ? 'common.long' : 'common.short')}
          >
            {t(i === 0 ? 'opportunities.card.longShort' : 'opportunities.card.shortShort')}
          </span>
        </span>
      ))}
    </span>
  );

  const caret = (
    <button
      type="button"
      className="flex size-6 items-center justify-center rounded text-ink-400 transition-colors hover:bg-wash/[0.08] hover:text-ink-50 disabled:cursor-not-allowed disabled:opacity-40"
      aria-expanded={open}
      aria-label={t(open ? 'opportunities.card.hideDetailsFor' : 'opportunities.card.showDetailsFor', {
        base,
        short: prettyVenue(pair.shortLeg.venue),
        long: prettyVenue(pair.longLeg.venue),
        collateral: group.collateral,
        date: fmtDateLocal(group.maturity),
      })}
      disabled={detailsDisabled}
      title={detailsTitle ?? t(open ? 'opportunities.card.hideDetails' : 'opportunities.card.moreDetails')}
      onClick={() => setOpen((v) => !v)}
    >
      <Caret size={16} open={open} />
    </button>
  );

  return (
    <div
      className={`overflow-hidden rounded-2xl transition-colors ${
        open ? CARD_OPEN : 'bg-wash/[0.05] hover:bg-wash/[0.08]'
      } ${detailsDisabled ? '' : 'cursor-pointer'}`}
      style={open ? CARD_OPEN_BG : undefined}
      onClick={toggleFromCard}
    >
      <div className="px-6 pb-5 pt-4">
        {/* WHAT the trade is: the asset first, the venues knocked back, its
            flags; the perps box and the caret at the right end. */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span
            className="num inline-flex items-center gap-3 text-[18px] font-semibold leading-6 text-ink-50"
            title={t('opportunities.card.baseFunding', { base })}
          >
            <TokenIcon symbol={base} size={24} />
            {base}
          </span>
          <span className="ml-1.5 flex flex-wrap items-center gap-2">
            {venues}
            {/* The collateral only when it is not dollars — the rule for
                sizing in the coin. USDT / USDC rows say nothing. */}
            {!isUsdCollateral(group.collateral) && (
              <span
                className="rounded bg-wash/[0.08] px-1.5 py-px text-[10px] font-medium text-ink-300"
                title={t('opportunities.card.collateralTitle', { collateral: group.collateral })}
              >
                {group.collateral}
              </span>
            )}
            {rebateChip && (
              <Chip
                sm
                tone="green"
                title={
                  rebateLegs
                    ? t('opportunities.card.rebateLegsTitle', { legs: rebateLegs })
                    : rebateChip.startTimestamp
                      ? t('opportunities.card.rebateSinceTitle', { date: fmtDateLocal(rebateChip.startTimestamp) })
                      : t('opportunities.card.rebateTitle')
                }
              >
                {rebateChipLabel(rebateChip, rebatedMarketIds)}
              </Chip>
            )}
            {chips.map((c) => (
              <Chip key={c.key} sm tone={c.tone ?? 'amber'} title={c.title}>
                {c.label}
              </Chip>
            ))}
          </span>
          {/* Visible before the card opens: ticked, it changes the APR. No
              separate "rollover opportunity" chip — a box that starts ticked
              says the same thing (his call 2026-09-20). */}
          <span className="ml-auto flex items-center gap-x-4">
            <label
              className="flex cursor-pointer items-center gap-2 whitespace-nowrap text-[12px] text-ink-300"
              title={held ? t('opportunities.card.heldSoonerTitle') : t('opportunities.card.hasPerpsTitle')}
            >
              <input type="checkbox" className="chk" checked={hasPerps} onChange={(e) => setHasPerpsChoice(e.target.checked)} />
              {t('opportunities.card.hasPerps')}
            </label>
            {caret}
          </span>
        </div>

        {/* WHAT it pays: the APR and the days left lead, the figures sit
            quietly beside them, the one action at the right end. */}
        <div className={`mt-4 flex flex-wrap items-center gap-x-10 gap-y-3 border-t pt-4 ${CARD_RULE}`}>
          <span className="flex items-baseline gap-x-2 whitespace-nowrap">
            {capitalApr === null || !Number.isFinite(capitalApr) ? (
              <span
                className="num text-[24px] font-semibold leading-none text-ink-400"
                title={reasons.length > 0 ? reasons.join('\n') : t(CAPITAL_WHY)}
              >
                —%
              </span>
            ) : (
              <span
                className={`num text-[24px] font-semibold leading-none ${capitalApr < 0 ? 'text-guava' : 'text-grass'}`}
                title={reasons.length > 0 ? `${t(CAPITAL_APR_TITLE)}\n\n${reasons.join('\n')}` : t(CAPITAL_APR_TITLE)}
              >
                {(capitalApr * 100).toFixed(1)}%
              </span>
            )}
            <span className="text-[14px] leading-none text-ink-300">{t('common.apr')}</span>
            <span className="num text-[14px] leading-none text-ink-100" title={maturityTitle}>
              {t('opportunities.card.days', { days })}
            </span>
          </span>
          <span aria-hidden className="hidden h-8 w-px bg-[#2B3B55] lg:block" />
          <span className="flex flex-wrap items-center gap-x-8 gap-y-3">
            <Stat
              label={t('opportunities.card.return')}
              title={t('opportunities.card.returnTitle', { notional: fmtUsd(notionalUsd, 0) })}
            >
              {estProfitUsd === null ? (
                <Dash why={t('opportunities.card.noNetApr')} />
              ) : (
                <span className={estProfitUsd < 0 ? 'text-guava' : undefined}>{fmtUsd(estProfitUsd, 0)}</span>
              )}
            </Stat>
            <Stat
              label={t('common.capital')}
              title={
                capitalUsd === null
                  ? t(CAPITAL_WHY)
                  : t(spreadLeg ? 'opportunities.card.capitalTitleThree' : 'opportunities.card.capitalTitleFour')
              }
            >
              {capitalUsd === null ? <Dash why={t(CAPITAL_WHY)} /> : `~${fmtUsd(capitalUsd, 0)}`}
            </Stat>
            <Stat
              label={t('common.notional')}
              title={
                collateralQty
                  ? t('opportunities.card.notionalTitleQty', {
                      notional: fmtUsd(notionalUsd, 0),
                      qty: sig(collateralQty.qty),
                      symbol: collateralQty.symbol,
                    })
                  : t('opportunities.card.notionalTitle', { notional: fmtUsd(notionalUsd, 0) })
              }
            >
              {fmtNotionalShort(notionalUsd)}
              {collateralQty && (
                <span className="text-ink-400"> ({fmtTokenQty(collateralQty.qty, collateralQty.symbol)})</span>
              )}
            </Stat>
            <Stat label={t('common.maturity')} title={maturityTitle}>
              {fmtDateShort(group.maturity, { year: 'numeric' })}
            </Stat>
            {/* The net story needs fees/books/leverage; when those are missing
                (Gate down) the raw Boros spread is still the headline worth
                showing — it is what the trade captures. */}
            {pair.netFixedApr === null && Number.isFinite(pair.grossSpreadApr) && (
              <Stat label={t('opportunities.card.grossSpread')} title={t('opportunities.card.grossSpreadTitle')}>
                <span className="text-gold">{fmtPct(pair.grossSpreadApr)}</span>{' '}
                <span className="text-[10px] text-gold/80">{t('opportunities.card.grossOnly')}</span>
              </Stat>
            )}
          </span>
          {/* The primary action: the strategy is two ordered executions, and
              the wizard this opens states the order (rate legs, then the
              hedge). Simulate returns only opens a what-if pop-up. */}
          <span className="ml-auto flex items-center gap-2">
            <button
              type="button"
              className="btn h-[35px] px-4 text-[14px] font-semibold"
              disabled={spreadReturnModel(pair) === null}
              title={t('opportunities.spreadReturn.simulateTitle')}
              onClick={() => onSimulate({ key: rowKey, group, pair: served, hasPerps })}
            >
              <ChartSpline size={15} aria-hidden />
              {t('opportunities.spreadReturn.simulate')}
            </button>
            <button
              type="button"
              className="btn btn-primary h-[35px] px-5 text-[14px] font-semibold"
              aria-label={t('opportunities.card.openStrategyFor', {
                base,
                short: prettyVenue(pair.shortLeg.venue),
                long: prettyVenue(pair.longLeg.venue),
                collateral: group.collateral,
                date: fmtDateLocal(group.maturity),
              })}
              disabled={executeDisabled}
              title={executeTitle}
              onClick={openStrategy}
            >
              {t('opportunities.card.openStrategy')}
            </button>
          </span>
        </div>
      </div>

      {open && (
        // Clicks inside the opened card must not collapse it — closing is
        // the caret's or the card's top rows' job.
        <div className="flex cursor-auto flex-col gap-3 px-6 pb-5" onClick={(e) => e.stopPropagation()}>
          <NetEffect pair={pair} />
          {legs}
          {chartable && <OpportunityWaterfall pair={pair} notionalUsd={notionalUsd} />}
        </div>
      )}
    </div>
  );
});

/** A setting's pick as a small menu: the value in white with a caret; the
 * choices in a pop-up, the picked one tinted with a blue dot. An outside
 * click or Escape closes it. */
function ChoiceMenu<V extends string>({
  options,
  value,
  onChange,
  aria,
}: {
  options: { label: string; value: V }[];
  value: V;
  onChange: (v: V) => void;
  aria: string;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: globalThis.MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('mousedown', down);
      document.removeEventListener('keydown', key);
    };
  }, [open]);
  const current = options.find((o) => o.value === value);
  return (
    <span ref={wrap} className="relative">
      <button
        ref={trigger}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${aria}: ${current?.label ?? ''}`}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-2 whitespace-nowrap rounded-full px-2.5 py-1 text-[13px] font-semibold leading-[18px] text-ink-50 transition-colors hover:bg-wash/[0.09]"
      >
        {current?.label}
        <Caret size={16} open={open} className="mt-0.5 text-ink-500" />
      </button>
      {open && (
        <span
          role="listbox"
          aria-label={aria}
          className="absolute left-0 top-[calc(100%+6px)] z-40 flex min-w-[180px] flex-col rounded-[5px] border border-ink-800 bg-ink-900 p-1 shadow-[0_8px_24px_rgb(0_0_0/0.4)]"
        >
          {options.map((o) => {
            const on = o.value === value;
            return (
              <button
                key={o.value}
                type="button"
                role="option"
                aria-selected={on}
                onClick={() => {
                  onChange(o.value);
                  setOpen(false);
                  trigger.current?.focus();
                }}
                className={`flex w-full items-center justify-between gap-2 whitespace-nowrap rounded-[4px] p-2 text-left text-[12px] transition-colors ${
                  on ? 'bg-ink-200/10 text-ink-50' : 'text-ink-200 hover:bg-ink-200/5 hover:text-ink-50'
                }`}
              >
                {o.label}
                <span aria-hidden className={`size-2 shrink-0 rounded-full ${on ? 'bg-info' : 'bg-transparent'}`} />
              </button>
            );
          })}
        </span>
      )}
    </span>
  );
}

export function OpportunitiesPanel() {
  const { t } = useTranslation();
  const [stored] = useState<StoredControls>(() => loadControls());
  // Always market-at-size. The "at mark rate" alternative priced cards at a
  // number no order could get, so the knob only made a card disagree with the
  // book under it. The stored value is still read for compatibility.
  const borosEntry: BorosEntryMode = 'market';
  const [entryMode, setEntryMode] = useState<EntryMode>(stored.entryMode);
  const [exitMode, setExitMode] = useState<ExitMode>(stored.exitMode);
  const [includeRebate, setIncludeRebate] = useState<boolean>(stored.includeRebate);
  // The card whose Simulate returns pop-up is open, by its pair key.
  const [simulating, setSimulating] = useState<Simulating | null>(null);
  const simulate = useCallback((next: Simulating) => setSimulating(next), []);
  const [sizeStr, setSizeStr] = useState(String(stored.capitalUsd));
  const [sizeFocused, setSizeFocused] = useState(false);
  // The last VALID capital: a half-typed entry must never blank the list.
  const [capitalUsd, setCapitalUsd] = useState(stored.capitalUsd);
  const debouncedSize = useDebounced(sizeStr, 400);
  // Persisted, like the assumptions. A filter is the louder of the two — it
  // changes what is MISSING rather than how it is priced — so restoring one
  // leans on the affordances that keep it visible: the ✓ on a selected asset
  // chip, the count on the filter icon, and a selected value that still renders
  // at count 0 when the data no longer has it. See `loadFilters`.
  const [filters, setFilters] = useState<OpportunityFilters>(loadFilters);
  const updateFilters = useCallback((next: OpportunityFilters) => {
    setFilters(next);
    saveFilters(next);
  }, []);
  const shownKeysRef = useRef<ReadonlySet<string>>(new Set());
  const flow = useTradeFlowOptional();
  const queryClient = useQueryClient();

  const persist = (next: Partial<StoredControls>) =>
    writeJson(OPPORTUNITIES_STORAGE_KEY, {
      capitalUsd,
      borosEntry,
      entryMode,
      exitMode,
      includeRebate,
      ...next,
    } satisfies StoredControls);

  const setSize = (usd: number) => {
    setCapitalUsd(usd);
    persist({ capitalUsd: usd });
  };

  useEffect(() => {
    const n = Number(debouncedSize);
    if (!isValidOpportunitySize('capital', n)) return;
    setSize(n);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSize]);

  const sizeUsd = capitalUsd;
  const sizeErr = amountError(sizeStr, opportunitySizeBounds('capital'));
  const sizeBad = !isValidOpportunitySize('capital', Number(sizeStr));
  // Grouped digits while the box is at rest; raw digits while typing, since
  // amountError refuses commas.
  const sizeShown = sizeFocused || sizeBad ? sizeStr : Number(sizeStr).toLocaleString('en-US');

  const query = useOpportunities({
    sizeBy: 'capital',
    sizeUsd,
    borosEntry,
    entryMode,
    exitMode,
  });
  const data = query.data;
  // Old prices on screen while the refresh fails: the cards keep them, the
  // box says so.
  const staleError = query.isError && data !== undefined;

  // The account's settlement-fee rebate config (null when not rebated / no agent).
  // The chip shows whenever there IS an active rebate; the toggle decides whether
  // it lands in the APR. Every affordance stays hidden for a non-rebated account.
  // The rebate is the logged-in owner's: a view-only wallet does not see it.
  const viewOnly = useActiveWallet().viewOnly;
  const ownRebate = useRebate().data ?? null;
  const rebate = viewOnly ? null : ownRebate;
  const hasRebate = !!rebate && rebate.active;

  // Every viable PAIR, not one per group: a cohort with three markets offers
  // three venue combinations, and the two the group's best pair outranked are
  // still real trades — often on the only venue a given reader can reach.
  // `data.groups`, not `data`: meta.asOfSec moves on every poll, so keying on
  // the whole response would rebuild every card even when no number changed.
  /**
   * What the reader already holds, from the two light feeds the app polls
   * anyway: the live perp exposure and the Boros markets carrying a position.
   * Only with a tracked address — the landing build has neither.
   */
  const trackedAddress = useTrackedAddressOptional()?.address ?? null;
  const exposure = usePositions(trackedAddress !== null).data?.exposure;
  const pairContext = useBorosPairContext(trackedAddress).data;
  const borosMarkets = pairContext?.markets;
  const spreadMarkets = pairContext?.spreadMarkets;
  const held = useMemo(() => {
    if (!exposure) return undefined;
    const books: HeldBook[] = exposure.map((g) => ({
      base: g.base,
      perps: g.legs.map((l) => ({ venue: l.exchange, side: l.side })),
      boros: heldBorosOf([...(borosMarkets ?? []), ...(spreadMarkets ?? [])], g.base),
    }));
    return heldPerpsOf(books);
  }, [exposure, borosMarkets, spreadMarkets]);
  const { rows, hidden } = useMemo(() => {
    const stats = { hidden: 0 };
    const built = toRows(
      data?.groups ?? [],
      shownKeysRef.current,
      held,
      // Fold the rebate into ranking AND the viability cutoff exactly when the
      // cards credit it, so a pair only profitable after the rebate is neither
      // hidden nor mis-ranked against the discounted APR it displays.
      hasRebate && includeRebate ? rebate : null,
      stats,
    );
    return { rows: built, hidden: stats.hidden };
  }, [data?.groups, held, hasRebate, includeRebate, rebate]);
  const visible = useMemo(() => applyFilters(rows, filters), [rows, filters]);

  // What the NEXT toRows call treats as already on screen — the hysteresis band
  // that stops near-zero pairs flickering in and out under the reader's cursor.
  useEffect(() => {
    shownKeysRef.current = new Set(rows.map((r) => r.key));
  }, [rows]);

  // Any card past one perp clip has its slippage priced at the clip's rate.
  const slippageClipped = visible.some((r) => r.pair.notionalUsd > PERP_SLIPPAGE_CLIP_USD);

  // Stable identity, or every card re-renders on each keystroke and the memo
  // above buys nothing.
  //
  // Venues travel twice because the two halves are addressed differently:
  // the Boros legs by their OWN venue keys (`longLeg.venue`), the perps by
  // the CrossEx ones — a card's Boros leg and its perp leg sit at the same
  // venue but under different keys, and crossing the two would arm tickets
  // with markets that do not exist.
  const openStrategy = useCallback(
    (pair: OpportunityPair, maturitySec: number, sizeBase?: number) => {
      if (flow && isSharingOn(queryClient))
        postSharingEvent({
          type: 'opportunity-viewed',
          coin: pair.base,
          longVenue: pair.longLeg.venue,
          shortVenue: pair.shortLeg.venue,
          maturity: maturitySec,
          capitalUsd: finite(pair.capitalUsd),
          fixedApr: finite(pair.netFixedAprOnCapital),
        });
      return flow?.openWizard({
        base: pair.base,
        borosLongVenue: pair.longLeg.venue,
        borosShortVenue: pair.shortLeg.venue,
        // ⚠ Without this a venue+base match takes whichever maturity comes
        // first, so the two legs can land on DIFFERENT expiries — and since
        // each leg filters the other by maturity, both then vanish from their
        // own dropdowns and the ticket looks empty and broken.
        maturity: maturitySec,
        crossexLongVenue: pair.longLeg.crossexVenue,
        crossexShortVenue: pair.shortLeg.crossexVenue,
        // The pair's own priced notional, never the live control: during a
        // size change `keepPreviousData` shows cards costed at the OLD size,
        // and arming the ticket at the new one would stage a trade none of the
        // numbers on screen describe.
        notionalUsd: Math.round(pair.notionalUsd),
        // Present only for token-margined cohorts, where the collateral IS the
        // base coin and every leg can be sized in the same unit.
        ...(sizeBase !== undefined && sizeBase > 0 ? { sizeBase } : {}),
      });
    },
    [flow, entryMode, queryClient],
  );

  // The simulation, boxed up like the CrossEx landing page: what the list is
  // priced at, on ONE row — the capital with its presets, then each perp
  // setting as a quiet label and its pick as a small menu. The row wraps only
  // when the window runs out. The list refreshes on its own; a failed refresh
  // still says so here, since stale prices must never pass as live.
  const pill = (on: boolean) =>
    `inline-flex items-center rounded-full border px-3.5 py-[7px] text-[13px] font-semibold leading-[18px] transition-colors ${
      on
        ? 'border-info/50 bg-info/15 text-pastel-blue'
        : 'border-wash/[0.12] text-ink-300 hover:bg-wash/[0.09] hover:text-ink-50'
    }`;
  // Only where the row fits on one line (from xl): a wrapped row would leave
  // a divider dangling at the end of a line.
  const rule = <span aria-hidden className="hidden h-4 w-px shrink-0 bg-wash/[0.12] xl:block" />;
  const preset = SIZE_PRESETS.find((o) => o.usd === sizeUsd)?.value ?? null;
  const controls = (
    <div className="mb-6 flex flex-col gap-3 rounded-2xl border border-info/60 bg-ink-950/40 p-4 shadow-[inset_0_0_92px_rgb(96_121_255/0.2)] backdrop-blur-[25px] sm:px-[22px] sm:py-[18px]">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <span className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <label htmlFor="opp-capital" className="whitespace-nowrap text-[15px] leading-5 text-ink-300">
            {t('opportunities.panel.capitalToSimulate')}
          </label>
          <span
            className={`flex items-baseline gap-[7px] rounded-xl border bg-ink-950/60 px-4 py-[7px] ${
              sizeBad && sizeStr.trim() !== '' ? 'border-guava/60' : 'border-wash/[0.12] focus-within:border-info/60'
            }`}
          >
            <span aria-hidden className="text-[14px] text-ink-500">$</span>
            <input
              id="opp-capital"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              aria-label={t('opportunities.panel.capitalAria')}
              aria-invalid={sizeBad && sizeStr.trim() !== ''}
              value={sizeShown}
              onChange={(e) => setSizeStr(e.target.value)}
              onFocus={() => setSizeFocused(true)}
              onBlur={() => setSizeFocused(false)}
              title={t('opportunities.panel.capitalTitle')}
              className="num w-[9ch] border-0 bg-transparent p-0 text-[18px] font-semibold leading-6 text-ink-50 outline-none focus:ring-0"
            />
          </span>
          {/* One pick at most: a typed size lights none of them. */}
          <span className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label={t('opportunities.panel.capitalPresets')}>
            {SIZE_PRESETS.map((o) => (
              <button
                key={o.value}
                type="button"
                role="radio"
                aria-checked={o.value === preset}
                className={pill(o.value === preset)}
                onClick={() => {
                  setSizeStr(String(o.usd));
                  setSize(o.usd);
                }}
              >
                {o.label}
              </button>
            ))}
          </span>
        </span>
        {rule}
        <span className="flex items-center gap-x-1.5">
          <span className="whitespace-nowrap text-[13px] text-ink-500">{t('opportunities.panel.perpEntry')}</span>
          <ChoiceMenu<EntryMode>
            aria={t('opportunities.panel.perpEntryAria')}
            value={entryMode}
            onChange={(next) => {
              setEntryMode(next);
              persist({ entryMode: next });
            }}
            options={[
              { value: 'both-market', label: t(ENTRY_MODE_LABEL['both-market']) },
              { value: 'maker-hedge', label: t(ENTRY_MODE_LABEL['maker-hedge']) },
            ]}
          />
        </span>
        {rule}
        <span className="flex items-center gap-x-1.5">
          <span className="whitespace-nowrap text-[13px] text-ink-500">{t('opportunities.panel.perpExit')}</span>
          <ChoiceMenu<ExitMode>
            aria={t('opportunities.panel.perpExitAria')}
            value={exitMode}
            onChange={(next) => {
              setExitMode(next);
              persist({ exitMode: next });
            }}
            options={[
              { value: 'close', label: t(EXIT_MODE_LABEL.close) },
              { value: 'roll', label: t(EXIT_MODE_LABEL.roll) },
            ]}
          />
        </span>
        {hasRebate && (
          <>
            {rule}
            <label
              className="flex cursor-pointer items-center gap-2 whitespace-nowrap text-[13px] text-ink-200"
              title={t('opportunities.panel.includeRebateTitle', { account: rebateAccountLabel(rebate as Rebate) })}
            >
              <input
                type="checkbox"
                className="chk"
                checked={includeRebate}
                onChange={(e) => {
                  setIncludeRebate(e.target.checked);
                  persist({ includeRebate: e.target.checked });
                }}
              />
              {t('opportunities.panel.includeRebate')}
            </label>
          </>
        )}
        {(query.isPlaceholderData || staleError) && (
          <span className="ml-auto flex items-center gap-1.5 whitespace-nowrap text-[12px]">
            {staleError ? (
              <span className="flex items-center gap-1.5 text-warning" role="status">
                <TriangleAlert size={12} aria-hidden />
                {t('opportunities.panel.stale', { age: fmtAge(Date.now() - query.dataUpdatedAt) })}
              </span>
            ) : (
              <span className="text-ink-500">{t('opportunities.panel.recomputing')}</span>
            )}
          </span>
        )}
      </div>

      {sizeErr && (
        <span role="alert" className="text-[12px] text-guava">
          {sizeErr}
        </span>
      )}
      {/* Above one clip the cards price perp slippage as a TWAP in $1M
          orders (src/core/boros/opportunities.ts). The open ticket still
          walks the full book. The note qualifies the capital and the perp
          entry, so it sits in the box with them. */}
      {slippageClipped && (
        <span className="flex items-start gap-1.5 text-[11px] leading-[14px] text-ink-500">
          <TriangleAlert size={12} aria-hidden className="mt-px flex-none text-warning" />
          {t('opportunities.panel.slippageClipped')}
        </span>
      )}
    </div>
  );

  if (query.isPending) {
    return (
      <div>
        {controls}
        <div className="flex flex-col gap-3">
          {[0, 1, 2].map((i) => (
            <div key={i} className="card overflow-hidden">
              <div className="border-b border-ink-800 bg-ink-950/40 px-4 py-2.5">
                <Skeleton className="h-3 w-56" />
              </div>
              <div className="flex items-end gap-7 p-4">
                <Skeleton className="h-8 w-36" />
                <Skeleton className="hidden h-8 w-64 sm:block" />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (query.isError && !data) {
    return (
      <div>
        {controls}
        <QueryError title={t('opportunities.panel.loadError')} error={query.error} onRetry={() => void query.refetch()} />
      </div>
    );
  }

  return (
    <div>
      {controls}
      {data && <Notes items={data.warnings.map(localizeServerText)} className="mb-2" />}
      {/* The bar only exists to narrow a list — with nothing to narrow it would
          be a row of dead chips above an empty state. */}
      {rows.length > 0 && (
        <OpportunityFilterBar
          rows={rows}
          filters={filters}
          onChange={updateFilters}
          shown={visible.length}
          hidden={hidden}
        />
      )}
      {rows.length === 0 ? (
        <EmptyState
          icon={<Search size={22} />}
          title={t('opportunities.panel.emptyTitle')}
          hint={t('opportunities.panel.emptyHint', {
            capital: fmtUsd(sizeUsd, 0),
            entry: t(ENTRY_MODE_PROSE[entryMode]),
            exit: t(EXIT_MODE_PROSE[exitMode]),
          })}
        />
      ) : visible.length === 0 ? (
        // Distinct from the one above: the assumptions DO price opportunities,
        // the filters are just hiding all of them — so the fix is here, not in
        // the assumptions strip.
        <EmptyState
          icon={<Search size={22} />}
          title={t('opportunities.panel.noMatchTitle')}
          hint={t('opportunities.panel.noMatchHint', { count: rows.length })}
          action={
            hasActiveFilter(filters) ? (
              <button type="button" className="btn" onClick={() => updateFilters(NO_FILTERS)}>
                {t('opportunities.panel.clearFilters')}
              </button>
            ) : undefined
          }
        />
      ) : (
        <div
          className={`flex flex-col gap-3 transition-opacity ${query.isPlaceholderData ? 'opacity-50' : ''}`}
        >
          {/* Ranked by the server's own primary key (net fixed APR on capital),
              which is the only order that survives flattening the groups. */}
          {visible.map((row) => (
            <OpportunityCard
              key={row.key}
              group={row.group}
              pair={row.pair}
              held={row.held}
              rebate={hasRebate ? rebate : null}
              includeRebate={includeRebate}
              onOpenStrategy={flow ? openStrategy : null}
              rowKey={row.key}
              onSimulate={simulate}
            />
          ))}
        </div>
      )}
      {simulating && (
        <SpreadReturnModal
          params={{ sizeBy: 'capital', sizeUsd, borosEntry, entryMode, exitMode }}
          pairKey={simulating.key}
          group={simulating.group}
          pair={simulating.pair}
          hasPerps={simulating.hasPerps}
          rebate={hasRebate && includeRebate ? rebate : null}
          onClose={() => setSimulating(null)}
        />
      )}
    </div>
  );
}
