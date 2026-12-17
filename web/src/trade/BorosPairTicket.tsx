/**
 * Boros two-leg market ticket: pick two markets, enter a size, see the
 * estimated and worst-case spread, confirm once. Both legs go out as market
 * orders.
 *
 * ⚠ ATOMIC ACCEPTANCE, NOT ATOMIC FILL. Both legs ride one on-chain batch, so
 * neither can be refused while the other trades. Each can still fill SHORT —
 * an IOC that matches part of its size succeeds rather than reverting — so the
 * panel's job is unchanged: the simulation shows what each leg can actually
 * fill at this size, and the post-trade report shows what each leg got plus
 * the residual left directional.
 *
 * Deliberate mirrors of the perp pair ticket (§1's consistency requirement):
 * the same size field position, the same slippage control shape, the same
 * order of readouts, the same hold-to-confirm. The two places they genuinely
 * cannot match are the Boros margin buckets (§6) and the collateral-unit
 * denomination of size — a Boros book is sized in its collateral token, not in
 * USD notional.
 *
 * Slippage is quoted in APR TICKS, not as a percentage of the rate. A Boros
 * book is priced in rate space with a 1bp tick, so "25 ticks" is a fixed
 * distance on the book; "0.25% of the rate" would be a different number of
 * ticks on a 3% book than on a 30% one, which is not what a tolerance means.
 */
import { ChevronRight, ExternalLink } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { sigFigsDirectional } from '../lib/ticks';
import { useTradeFlowOptional, type BorosOpenPrefill } from './TradeFlow';
import { doubledCover, type BorosOverlap } from './borosOverlap';
import {
  useBorosAgent,
  useBorosPairContext,
  useBorosPairSimulation,
  useExecuteBorosPair,
} from '../api/queries';
import type {
  BorosPairSimulation,
  BorosLegDirection,
  BorosPairIntent,
  BorosPairMarketRow,
  BorosPairHedge,
  BorosPairRequest,
  BorosPairResult,
} from '../api/types';
import { Chip } from '../components/Chip';
import { HoldToConfirmButton } from '../components/HoldToConfirmButton';
import { legLetter, OpposingAcknowledgement, type SoloLeg } from './BorosPairBits';
import { pairFundVerdict } from './pairFund';
import { AffixedInput, BeforeConfirm, CanFundCard, EstimateAge, LegHeader, NoticeLine, ShareSlider, SlippageLine, SummaryRule } from './PairTicketBits';
import { QueryError } from '../components/QueryError';
import { SegmentedToggle } from '../components/SegmentedToggle';
import { SpreadIcon } from '../components/AssetIcon';
import { amountError } from '../lib/amount';
import { spreadName } from '../lib/spread';
import { borosMarketUrl, daysToMaturity, isUsdCollateral } from '../lib/boros';
import { daysLeftText } from '../panels/assets/pairs';
import { fieldValue, fmtDateLocal, fmtDateShort, sigGrouped } from '../lib/fmt';
import { useNow } from '../lib/useNow';
import { uuid } from '../lib/uuid';
import { useActiveWallet } from '../panels/trackedAddress';
import { RunDoneActions, RunDoneHead } from './RunPanel';
import { BorosAgentSetup, BorosLogInButton } from './BorosAgentSetup';
import { maxOpenSize } from './borosMaxSize';
import { CoinCombobox, FieldLabel, PickChip } from './SymbolCombobox';
import { SwapButton } from '../components/SwapButton';
import {
  AvailableMarginLines,
  BlockerList,
  borosFundShort,
  blockerButtonReason,
  liqWarnOf,
  LiquidationLines,
  MarketCard,
  MarketSelect,
  marketLabel,
  marketName,
  MarginUsageRow,
  PairResultReport,
  GuidedMarket,
  PositionArithmetic,
  SpreadReadout,
  SuggestedTopUpLines,
  TradeFeeRow,
} from './BorosPairBits';
import { localizeServerText } from '../i18n/serverMessages';
import { borosSimLegs, borosSimShown, fundingShown, useTrackBlocked, useTrackSimulationError, useTrackSubmit } from '../lib/track';

/**
 * Mirrors SIMULATION_MAX_AGE_MS in src/core/boros/pair.ts. The server cannot
 * apply it (its own quote is always 0ms old), so the client owns this gate.
 */
const SIMULATION_MAX_AGE_MS = 12_000;

/**
 * Tolerance is entered as a PERCENT of APR, matching the close dialog — one
 * unit for the same idea across both surfaces. Basis points were exact but
 * asked the user to convert; 0.8 reads the way the venue states its own cap.
 */
const FALLBACK_SLIP_PCT = 0.25;
const MAX_SLIP_PCT = 10;

/** Client order ids must survive a lost response so a resend cannot double-fill,
 * but must be fresh for a genuinely new order. Keyed on the intent below. */
const newOrderIds = () => [`a-${uuid()}`, `b-${uuid()}`];

export type OpenMarketsPick = {
  long: BorosPairMarketRow | undefined;
  short: BorosPairMarketRow | undefined;
  spread: BorosPairMarketRow | undefined;
  onlyOne: boolean;
};

export function pickOpenMarkets(
  markets: readonly BorosPairMarketRow[],
  spreadMarkets: readonly BorosPairMarketRow[],
  prefill: Pick<BorosOpenPrefill, 'base' | 'longVenue' | 'shortVenue' | 'maturity'>,
): OpenMarketsPick {
  const anyTerm = (venue: string | null) =>
    venue === null
      ? []
      : markets.filter((m) => m.venue.toUpperCase() === venue.toUpperCase() && m.base.toUpperCase() === prefill.base.toUpperCase());
  const at = (venue: string | null) => anyTerm(venue).filter((m) => prefill.maturity === undefined || m.maturity === prefill.maturity);
  const soonest = (ms: BorosPairMarketRow[]): BorosPairMarketRow | undefined => [...ms].sort((a, b) => a.maturity - b.maturity)[0];
  const shared = (ls: BorosPairMarketRow[], ss: BorosPairMarketRow[]) => {
    const shortMaturities = new Set(ss.map((m) => m.maturity));
    const l = soonest(ls.filter((m) => shortMaturities.has(m.maturity)));
    return { long: l, short: l ? ss.find((m) => m.maturity === l.maturity) : undefined };
  };
  const longAt = at(prefill.longVenue);
  const shortAt = at(prefill.shortVenue);
  const onlyOne = (prefill.longVenue === null) !== (prefill.shortVenue === null);
  let long: BorosPairMarketRow | undefined;
  let short: BorosPairMarketRow | undefined;
  if (longAt.length > 0 && shortAt.length > 0) {
    ({ long, short } = shared(longAt, shortAt));
  } else if (!onlyOne) {
    ({ long, short } = shared(
      longAt.length > 0 ? longAt : anyTerm(prefill.longVenue),
      shortAt.length > 0 ? shortAt : anyTerm(prefill.shortVenue),
    ));
  } else {
    long = soonest(longAt.length > 0 ? longAt : anyTerm(prefill.longVenue));
    short = soonest(shortAt.length > 0 ? shortAt : anyTerm(prefill.shortVenue));
  }
  const sameVenue = (a: string, b: string | null) => b !== null && a.toUpperCase() === b.toUpperCase();
  const spreads = onlyOne
    ? []
    : spreadMarkets.filter(
        (m) =>
          m.spreadVenues !== null &&
          m.base.toUpperCase() === prefill.base.toUpperCase() &&
          (prefill.maturity === undefined || m.maturity === prefill.maturity) &&
          [prefill.longVenue, prefill.shortVenue].every((v) => (m.spreadVenues ?? []).some((k) => sameVenue(k, v))),
      );
  const spread = soonest(spreads.filter((m) => !m.closeOnly));
  return { long, short, spread, onlyOne };
}

/** `active` = the ticket is the visible venue. A hidden-but-mounted ticket
 * (see TradeRail) keeps its report and completion state but stops polling the
 * simulation — a quote nobody can see should not cost a request every 4s.
 * `onExecuted` fires on every accepted execution (full, partial, or a
 * completion) with the venue's result, and again on a replay of a lost answer,
 * flagged, so the host counts each order id once. */
export function BorosPairTicket({
  active = true,
  onExecuted,
  onBusyChange,
  twoColumn = false,
  guided = false,
  hedge,
  mode: modeProp,
  onModeChange,
  onExit,
  onConfirmed,
  sizeLabel,
}: {
  active?: boolean;
  /** Closes the host from the confirmation of a fully filled order. Without
   * it (the wizard keeps its own receipt) the report stays under the form. */
  onExit?: () => void;
  /** Whether the ticket is showing that confirmation. */
  onConfirmed?: (shown: boolean) => void;
  mode?: 'pair' | 'single';
  onModeChange?: (mode: 'pair' | 'single') => void;
  /**
   * Lay the form and its readouts side by side (wide surfaces only — the
   * drawer stays one column).
   *
   * The wizard hosts this in a modal where a single column ran past the fold,
   * so the confirm button and the spread it is confirming could not be seen
   * at once. Splitting inputs from outputs also stops the fields shifting
   * under the cursor every time a quote re-prices.
   */
  twoColumn?: boolean;
  /**
   * The wizard's constrained form of this ticket.
   *
   * The wizard already decided the trade: the card it came from names the
   * two markets and the direction that makes the spread positive, and step 2
   * hedges exactly what step 1 locked. Re-offering those choices here is not
   * flexibility — it is an invitation to arm a pair the card was never
   * quoting. So: markets fixed (go back to change them), direction fixed to
   * the short spread the strategy is, no Pair/Single, slippage on its own
   * automatic seed. The standalone drawer ticket keeps every control.
   */
  guided?: boolean;
  /**
   * The collateral travels WITH the result: it is what the size figures are
   * denominated in, and the caller (the wizard) renders its own receipt from
   * these. Re-deriving it there could disagree with the ticket that traded.
   */
  onExecuted?: (
    result: BorosPairResult,
    collateral: string,
    estimate?: BorosPairSimulation | null,
    fee?: number | null,
    sent?: { orderIds: string[]; replayed: boolean },
  ) => void;
  sizeLabel?: string;
  /**
   * True while an execution is in flight. The surface hosting this ticket
   * (wizard modal, order-ticket drawer) locks its close controls off it:
   * unmounting mid-execution skips the mutate-level onSuccess, so the fill
   * report — including a partial fill's Complete/Unwind remediation — and the
   * replay-protection order ids would die with the component while the order
   * executes at the venue regardless.
   */
  onBusyChange?: (busy: boolean) => void;
  /**
   * The perps the next step sends against an open. The server refuses the
   * open when those perps would break their position limit: CrossEx refuses
   * them only after the Boros legs have filled.
   */
  hedge?: BorosPairHedge;
} = {}) {
  const { t } = useTranslation();
  const agent = useBorosAgent();
  const { address, canTrade, loginLabel } = useActiveWallet();
  const context = useBorosPairContext(address, active);

  const [marketA, setMarketA] = useState<number | null>(null);
  const [marketB, setMarketB] = useState<number | null>(null);
  /** The coin picked with no leg holding one yet; a picked leg's own coin
   * always wins (see `coin`). */
  const [coinPick, setCoinPick] = useState<string | null>(null);
  const [dirA, setDirA] = useState<BorosLegDirection>('long');
  const [dirB, setDirB] = useState<BorosLegDirection>('short');
  const [sizeStr, setSizeStr] = useState('');
  /** Boros the card's venues hold at other dates, from the last prefill. */
  const [overlaps, setOverlaps] = useState<BorosOverlap[]>([]);
  const [intentRaw, setIntent] = useState<BorosPairIntent>('open');
  /**
   * The guided form opens the size typed, exactly like the free ticket.
   *
   * It used to send `target` (the size box as an END STATE), so a half-filled
   * step 1 could be repaired by re-submitting the same number. That bought a
   * repair path at the cost of the box meaning something different here than
   * everywhere else in the app — "open 100" opening 40 because 60 was already
   * there. Simpler wins: the box is the size to open, and a short fill is
   * repaired by the report's own Complete/Retry, which arm the shortfall (his
   * call 2026-09-18).
   */
  const intent: BorosPairIntent = intentRaw;

  /**
   * A card asked to open its missing Boros legs: pick the two markets that
   * match its venues, and arm the size it needs.
   *
   * Matched on venue + the collateral/maturity pair the card already trades,
   * so the ticket lands on the legs that actually hedge those perps rather
   * than the first market that happens to share a venue name.
   */
  const markets = context.data?.markets ?? [];
  const spreadMarkets = context.data?.spreadMarkets ?? [];
  const openPrefill = useTradeFlowOptional()?.borosOpenPrefill ?? null;
  /** Gates the prefill effect: it cannot resolve venues to markets until the
   * list has arrived, and must re-run when it does. */
  const marketsReady = markets.length + spreadMarkets.length > 0;
  const openNonce = openPrefill?.nonce ?? 0;
  useEffect(() => {
    // ⚠ `markets` arrives asynchronously. Bailing here USED to be permanent —
    // the effect keyed on the nonce alone, so a prefill fired before the list
    // loaded (the common case: a card's button is one click away from a cold
    // ticket) was dropped and the ticket just sat empty. `marketsReady` in the
    // deps re-runs it the moment the list is there.
    if (!openNonce || !openPrefill || !marketsReady) return;
    const sameVenue = (a: string, b: string | null) => b !== null && a.toUpperCase() === b.toUpperCase();
    const fillSize = (row: BorosPairMarketRow | undefined) => {
      const chosen = isUsdCollateral(row?.collateral) ? openPrefill.size : openPrefill.sizeBase;
      setSizeStr(chosen !== undefined && chosen > 0 ? fieldValue(chosen) : '');
    };
    setBehind(null);
    setIntent('open');
    setReport(null);
    setOnlyLeg(null);
    setOverlaps(openPrefill.overlaps ?? []);
    setPinned(openPrefill.marketIds !== undefined);
    if (openPrefill.marketIds) {
      const byIdNow = new Map([...markets, ...spreadMarkets].map((m) => [m.marketId, m]));
      const rows = openPrefill.marketIds.map((id) => byIdNow.get(id));
      const takes = rows.length > 0 && rows.every((r) => r !== undefined && !r.closeOnly);
      const [first, second] = takes ? (rows as BorosPairMarketRow[]) : [];
      const longRow = first && second && sameVenue(second.venue, openPrefill.longVenue) ? second : first;
      const shortRow = longRow === first ? second : first;
      setMode(first && !second && !first.spreadVenues ? 'single' : 'pair');
      setMarketA(longRow?.marketId ?? null);
      setMarketB(shortRow?.marketId ?? null);
      setDirA(
        longRow?.spreadVenues
          ? sameVenue(longRow.spreadVenues[0], openPrefill.shortVenue) ? 'short' : 'long'
          : longRow && !second && sameVenue(longRow.venue, openPrefill.shortVenue) ? 'short' : 'long',
      );
      fillSize(longRow);
      return;
    }
    const { long, short, spread, onlyOne } = pickOpenMarkets(markets, spreadMarkets, openPrefill);
    const anyTerm = (venue: string | null) =>
      venue === null
        ? []
        : markets.filter(
            (m) =>
              m.venue.toUpperCase() === venue.toUpperCase() &&
              m.base.toUpperCase() === openPrefill.base.toUpperCase(),
          );
    if (spread?.spreadVenues) {
      setMarketA(spread.marketId);
      setMarketB(null);
      setMode('pair');
      setDirA(sameVenue(spread.spreadVenues[0], openPrefill.shortVenue) ? 'short' : 'long');
      // The singles it stands in for fill the pickers, as when the trader
      // picks the pair by hand: one layout however the ticket was opened.
      const single = (venue: string | null) =>
        anyTerm(venue).find((m) => m.maturity === spread.maturity && m.tokenId === spread.tokenId);
      const [l, s] = [single(openPrefill.longVenue), single(openPrefill.shortVenue)];
      setBehind(l && s ? { a: l.marketId, b: s.marketId, dirA: 'long' } : null);
    } else if (onlyOne) {
      // Single mode trades leg A, so whichever side is real becomes leg A.
      const solo = long ?? short;
      setMarketA(solo ? solo.marketId : null);
      setMarketB(null);
      setMode('single');
      setDirA(openPrefill.shortVenue !== null ? 'short' : 'long');
    } else {
      setMarketA(long ? long.marketId : null);
      setMarketB(short ? short.marketId : null);
      setMode('pair');
      // A Boros leg hedges the perp at its OWN venue, so the side mirrors it.
      // Seeding leg A is enough: the coupling above gives leg B the far side.
      setDirA('long');
    }
    /**
     * A Boros size is denominated in the market's COLLATERAL, so the collateral
     * picks which figure to use — no price conversion, and nothing that can be
     * wrong by an exchange rate:
     *   USDT/USDC collateral → the USD notional IS the size;
     *   ETH/BTC collateral   → the perp's base-coin quantity is.
     * Unknown collateral leaves the field empty rather than guessing.
     */
    fillSize(spread ?? long ?? short);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openNonce, marketsReady]);
  const [sharedSlip, setSharedSlip] = useState<string | null>(null);
  // Per-leg overrides for pairs where one book is much thinner than the other.
  // null = follow the shared value.
  const [slipA, setSlipA] = useState<string | null>(null);
  const [slipB, setSlipB] = useState<string | null>(null);
  const [perLeg, setPerLeg] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [orderIds, setOrderIds] = useState<string[]>(newOrderIds);
  const [report, setReport] = useState<BorosPairResult | null>(null);
  /** True when the report on screen is a REPLAY of an earlier submission —
   * the server answered from its memo and no new order went out. */
  const [reportReplayed, setReportReplayed] = useState(false);
  /** The markets, sides and intent the report's order went out with. */
  const [reportOf, setReportOf] = useState<string | null>(null);
  /** Set by "complete now at market": trade only the leg that filled LESS. */
  /**
   * Set by a PARTIAL FILL: "the pair half-filled, send the deficient leg".
   * Recovery state the panel enters on the user's behalf — not the same thing
   * as the mode below, which is a deliberate choice made before anything is
   * sent. Both end up as the wire's `onlyLeg`, but only one is undoable by
   * flipping a toggle, so they are kept apart.
   */
  const [onlyLeg, setOnlyLeg] = useState<number | null>(null);
  /** Pair (both legs) or Single (leg A alone) — the user's own choice. */
  const [ownMode, setOwnMode] = useState<'pair' | 'single'>('pair');
  const mode = modeProp ?? ownMode;
  const setMode = onModeChange ?? setOwnMode;
  /**
   * The two single markets a spread stands in for. Set when the ticket swaps
   * a picked Pair for the spread market that covers it, so "Use 2 single
   * markets" can put them back. Null for a spread a card or the wizard armed.
   */
  const [behind, setBehind] = useState<{ a: number; b: number; dirA: BorosLegDirection } | null>(null);
  const [pinned, setPinned] = useState(false);

  const byId = useMemo(
    () => new Map([...markets, ...spreadMarkets].map((m) => [m.marketId, m])),
    [markets, spreadMarkets],
  );
  const isSpread = marketA !== null && Boolean(byId.get(marketA)?.spreadVenues);
  const legName = (id: number): string | null => {
    const row = byId.get(id);
    return row ? marketName(row) : null;
  };
  const oneMarket = mode === 'single' || isSpread;
  /**
   * What this collateral bucket can still fund, the figure the Boros app
   * sizes against. Cross balance for a cross-margined market; the market's
   * own isolated bucket otherwise — sizing off the wrong one would offer a
   * percentage of money this order cannot spend.
   */
  const availableFor = (marketId: number | null): number | null => {
    const row = marketId !== null ? byId.get(marketId) : null;
    if (!row || !context.data) return null;
    if (row.onIsolatedMargin) {
      return context.data.isolatedByMarket.find((i) => i.marketId === row.marketId)?.available ?? null;
    }
    return context.data.crossByToken.find((c) => c.tokenId === row.tokenId)?.available ?? null;
  };
  /**
   * The largest SIZE the collateral funds — not the collateral itself. A YU
   * leg posts only its initial margin plus the taker fee, so a bucket with 5
   * ETH free opens far more than 5 ETH of YU. A pair is ONE size on both legs:
   * two cross legs pay out of their shared bucket together, an isolated leg out
   * of its own, and the tighter cap wins so the legs still match (see
   * borosMaxSize.ts). Reduce-only can only take off what is held.
   */
  const legFunding = (marketId: number | null, dir: BorosLegDirection) => {
    const row = marketId !== null ? byId.get(marketId) : null;
    if (!row) return null;
    // An order in `dir` first eats an opposing position (+ = long held).
    const reducible = dir === 'long' ? Math.max(0, -row.currentSize) : Math.max(0, row.currentSize);
    return {
      bucket: row.onIsolatedMargin ? `iso:${row.marketId}` : `cross:${row.tokenId}`,
      available: availableFor(marketId),
      costPerSize: row.openCostPerSize,
      reducible,
    };
  };
  const tradedLegs = (oneMarket ? [legFunding(marketA, dirA)] : [legFunding(marketA, dirA), legFunding(marketB, dirB)]).filter(
    (l): l is NonNullable<ReturnType<typeof legFunding>> => l !== null,
  );
  const availableToTrade = ((): number | null => {
    if (tradedLegs.length === 0) return null;
    if (intent === 'close') return Math.min(...tradedLegs.map((l) => l.reducible));
    return maxOpenSize(tradedLegs);
  })();
  /** The collateral behind that size, for the caption's hover. */
  const freeCollateral = availableFor(marketA);
  /** The typed size as a share of the max, for the slider; capped at 100. */
  const sizeShare = (() => {
    const n = Number(sizeStr);
    if (availableToTrade === null || availableToTrade <= 0 || !Number.isFinite(n) || n <= 0) return 0;
    return Math.min(100, Math.round((n / availableToTrade) * 100));
  })();
  /** The tolerance popover — closed until asked for. */
  const [slipOpen, setSlipOpen] = useState(false);
  const rowA = marketA !== null ? byId.get(marketA) ?? null : null;
  const rowB = marketB !== null ? byId.get(marketB) ?? null : null;
  /** An open past what a venue's perp still lacks covers part of it twice
   * until the venue's older Boros leg matures. Said at the size typed. */
  const overlapWarnings = (() => {
    if (intent !== 'open' || onlyLeg !== null || overlaps.length === 0 || !rowA) return [];
    const flip = (d: BorosLegDirection): BorosLegDirection => (d === 'long' ? 'short' : 'long');
    const legs: Array<{ venue: string; dir: BorosLegDirection; row: typeof rowA }> = rowA.spreadVenues
      ? [
          { venue: rowA.spreadVenues[0], dir: dirA, row: rowA },
          { venue: rowA.spreadVenues[1], dir: flip(dirA), row: rowA },
        ]
      : [{ venue: rowA.venue, dir: dirA, row: rowA }];
    if (mode === 'pair' && !rowA.spreadVenues && rowB) legs.push({ venue: rowB.venue, dir: dirB, row: rowB });
    return overlaps.flatMap((o) => {
      const leg = legs.find((l) => l.venue.toUpperCase() === o.venue.toUpperCase() && l.dir.toUpperCase() === o.side);
      if (!leg) return [];
      const usd = isUsdCollateral(leg.row.collateral);
      const d = doubledCover(o, Number(sizeStr), usd, leg.row.maturity);
      if (!d) return [];
      const amount = usd ? `$${sigGrouped(d.size)}` : `${sigGrouped(d.size)} ${leg.row.collateral}`;
      return [t('pairTicket.boros.heldTwice', { held: o.held, size: amount, date: fmtDateShort(d.until) })];
    });
  })();

  // §2: the coin first (as the perp ticket picks its coin first), then each
  // leg's MARKET — a venue's market for that coin and collateral, whatever its
  // maturity — then a maturity both markets list. Once a leg is picked the
  // other lists only markets sharing its collateral. The server re-decides.
  const sameCoin = (a: string, b: string) => a.toUpperCase() === b.toUpperCase();
  /** One market across its maturities: same venue, coin and collateral. */
  const marketKey = (m: BorosPairMarketRow) => `${m.venue.toUpperCase()}|${m.base.toUpperCase()}|${m.tokenId}`;
  const coin = rowA?.base ?? rowB?.base ?? coinPick;
  /** The coins Boros lists, the majors first in the perp ticket's order. */
  const coins = useMemo(() => {
    const majors = ['ETH', 'BTC', 'HYPE'];
    const all = [...new Set(markets.map((m) => m.base.toUpperCase()))];
    const rank = (c: string) => (majors.includes(c) ? majors.indexOf(c) : majors.length);
    return all.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  }, [markets]);
  /** The maturities one market lists, earliest first. */
  const maturitiesOf = (row: BorosPairMarketRow) =>
    markets.filter((m) => marketKey(m) === marketKey(row)).map((m) => m.maturity).sort((a, b) => a - b);
  const marketAt = (row: BorosPairMarketRow, maturity: number) =>
    markets.find((m) => marketKey(m) === marketKey(row) && m.maturity === maturity) ?? null;
  const pickedLegs = [rowA, mode === 'pair' ? rowB : null].filter((r): r is BorosPairMarketRow => r !== null);
  /** What each slot shows: the singles behind a spread, else the picked legs. */
  const slotA = isSpread && behind ? (byId.get(behind.a) ?? null) : rowA;
  const slotB = isSpread && behind ? (byId.get(behind.b) ?? null) : rowB;
  /** The markets the maturity chips follow: the singles behind a spread, else the picked legs. */
  const chipLegs =
    isSpread && behind
      ? [byId.get(behind.a), byId.get(behind.b)].filter((r): r is BorosPairMarketRow => r !== undefined)
      : pickedLegs;
  /** The maturities every picked market lists — the dates the pair can trade. */
  const maturities =
    chipLegs.length === 0 ? [] : maturitiesOf(chipLegs[0]).filter((t) => chipLegs.every((r) => maturitiesOf(r).includes(t)));
  const maturity = pickedLegs.every((r) => r.maturity === pickedLegs[0]?.maturity) ? (pickedLegs[0]?.maturity ?? null) : null;
  /** Both markets picked, and no maturity lists both: no pair to trade. */
  const noSharedMaturity = mode === 'pair' && rowA !== null && rowB !== null && maturities.length === 0;

  /**
   * A leg's options: ONE per market of the coin — the leg's own pick in its
   * slot, else that market at the shown maturity, else its earliest. Once the
   * other leg is picked, only markets sharing its collateral, never itself.
   */
  const legOptions = (own: BorosPairMarketRow | null, other: BorosPairMarketRow | null): BorosPairMarketRow[] => {
    const byKey = new Map<string, BorosPairMarketRow>();
    for (const m of markets) {
      if (coin !== null && !sameCoin(m.base, coin)) continue;
      if (other && (marketKey(m) === marketKey(other) || m.tokenId !== other.tokenId)) continue;
      const prev = byKey.get(marketKey(m));
      const rank = (r: BorosPairMarketRow) => (r.marketId === own?.marketId ? 0 : r.maturity === maturity ? 1 : 2);
      if (!prev || rank(m) < rank(prev) || (rank(m) === rank(prev) && m.maturity < prev.maturity)) byKey.set(marketKey(m), m);
    }
    return [...byKey.values()];
  };

  /**
   * Pick one leg's market. With the other leg picked, both settle on a maturity
   * the two markets share: the other leg's own when this market lists it, else
   * the earliest they share. When they share none, both picks stay and the form
   * says there is no pair.
   */
  const pickLeg = (leg: 'A' | 'B') => (marketId: number | null) => {
    const set = leg === 'A' ? setMarketA : setMarketB;
    const setOther = leg === 'A' ? setMarketB : setMarketA;
    const other = mode === 'pair' ? (leg === 'A' ? slotB : slotA) : null;
    // On a spread the pickers show the singles behind it: a pick goes back to
    // singles, and the default below puts a spread back if the new pair has one.
    if (isSpread && behind) {
      setDirA(behind.dirA);
      setBehind(null);
      setOther(other?.marketId ?? null);
    }
    const row = marketId !== null ? (byId.get(marketId) ?? null) : null;
    if (!row) {
      set(null);
      return;
    }
    setCoinPick(row.base);
    const shared = other ? maturitiesOf(row).filter((t) => maturitiesOf(other).includes(t)) : [];
    const at = other && shared.includes(other.maturity) ? other.maturity : shared[0];
    if (!other || at === undefined) {
      set(row.marketId);
      return;
    }
    set(marketAt(row, at)?.marketId ?? row.marketId);
    if (other.maturity !== at) setOther(marketAt(other, at)?.marketId ?? other.marketId);
  };

  /** Change the coin: the legs belong to the old one, so they clear. */
  const pickCoin = (next: string) => {
    if (coin !== null && sameCoin(next, coin) && !isSpread) return;
    setCoinPick(next);
    setMarketA(null);
    setMarketB(null);
    setBehind(null);
  };

  /** Change the maturity: every picked leg moves to its own market at that date
   * (the chips only offer dates all of them list). */
  const pickMaturity = (next: number) => {
    const only = spreadOnly.find((m) => m.maturity === next);
    if (only) {
      const [a, b] = isSpread && behind ? [byId.get(behind.a), byId.get(behind.b)] : [rowA, rowB];
      const dir = isSpread && behind ? behind.dirA : dirA;
      if (!a || !b) return;
      setBehind({ a: a.marketId, b: b.marketId, dirA: dir });
      setMarketA(only.marketId);
      setMarketB(null);
      setDirA(sameCoin(a.venue, only.spreadVenues?.[0] ?? '') ? dir : dir === 'short' ? 'long' : 'short');
      return;
    }
    // On a spread that stands in for two singles, move the singles: the
    // default below puts the spread back when that date lists one too.
    if (isSpread && behind) {
      const [ra, rb] = [byId.get(behind.a), byId.get(behind.b)];
      if (!ra || !rb) return;
      setMarketA(marketAt(ra, next)?.marketId ?? ra.marketId);
      setMarketB(marketAt(rb, next)?.marketId ?? rb.marketId);
      setDirA(behind.dirA);
      setBehind(null);
      return;
    }
    if (rowA) setMarketA(marketAt(rowA, next)?.marketId ?? rowA.marketId);
    if (rowB && mode === 'pair') setMarketB(marketAt(rowB, next)?.marketId ?? rowB.marketId);
  };

  /**
   * Leg A always flips leg B to the opposite side (§2).
   *
   * ⚠ This used to stop permanently the first time the user touched leg B, via
   * a `dirBTouched` latch meant to protect a deliberate choice. But the latch
   * never cleared: one click on leg B disabled the coupling for the rest of the
   * session, invisibly, with no way to get it back short of a remount — so the
   * ticket silently stopped behaving the way it had a moment earlier.
   *
   * A spread is opposite-by-construction, so the coupling is the rule rather
   * than a convenience. Setting leg B directly still works and still sticks;
   * it just no longer switches the rule off. Moving leg A is the user saying
   * "this is the pair now", and the far side follows.
   */
  useEffect(() => {
    setDirB(dirA === 'short' ? 'long' : 'short');
  }, [dirA]);

  /**
   * The spread market that covers a picked Pair: same coin, collateral and
   * maturity, and its two venues are the two legs' venues. One order on it
   * replaces the two single orders.
   */
  const spreadsOver = (a: BorosPairMarketRow | null, b: BorosPairMarketRow | null): BorosPairMarketRow[] => {
    if (!a || !b || a.spreadVenues || b.spreadVenues) return [];
    if (a.tokenId !== b.tokenId || sameCoin(a.venue, b.venue)) return [];
    return spreadMarkets.filter(
      (m) =>
        m.spreadVenues !== null &&
        sameCoin(m.base, a.base) &&
        m.tokenId === a.tokenId &&
        [a.venue, b.venue].every((v) => (m.spreadVenues ?? []).some((k) => sameCoin(k, v))),
    );
  };
  const spreadFor = (a: BorosPairMarketRow | null, b: BorosPairMarketRow | null): BorosPairMarketRow | null =>
    a && b && a.maturity === b.maturity ? (spreadsOver(a, b).find((m) => m.maturity === a.maturity) ?? null) : null;
  /** An open goes to the spread while it takes opens. A close goes to it while
   * it holds a position, held singles or not (owner 2026-10-16): one held
   * single left the spread with a max of 0. Singles close in Single mode. */
  const wantSpread = (sp: BorosPairMarketRow) => (intent === 'close' ? sp.currentSize !== 0 : !sp.closeOnly);
  /** The legs for a switch to `next`, from the ticket's toggle or the rail's. */
  const settleLegsFor = (next: 'pair' | 'single') => {
    if (next === 'single') {
      // Single trades leg A alone, so a spread hands back its singles
      // (leg A is the first); a spread with none behind it clears.
      if (isSpread) {
        setMarketA(behind ? behind.a : null);
        setMarketB(behind ? behind.b : null);
        if (behind) setDirA(behind.dirA);
      }
      setBehind(null);
      return;
    }
    // A spread here came with the switch (a card's Open): it stays.
    if (isSpread || !rowA || !rowB) return;
    // Single moves leg A alone, so leg B may now be on A's venue
    // (each picker then hides the other's venue) or at another date.
    // Keep B only at A's date; where B has none there, take the
    // spread over both at A's date (HL-GATE 29 Jan 2027).
    const b = rowB.tokenId === rowA.tokenId && marketKey(rowB) !== marketKey(rowA) ? rowB : null;
    const bAt = b ? marketAt(b, rowA.maturity) : null;
    const spread = b && !bAt ? spreadsOver(rowA, b).find((m) => m.maturity === rowA.maturity && wantSpread(m)) : undefined;
    if (b && spread) {
      setBehind({ a: rowA.marketId, b: b.marketId, dirA });
      setMarketA(spread.marketId);
      setMarketB(null);
      setDirA(sameCoin(rowA.venue, spread.spreadVenues?.[0] ?? '') ? dirA : dirA === 'short' ? 'long' : 'short');
      return;
    }
    setMarketB(bAt?.marketId ?? null);
  };
  const lastMode = useRef(modeProp);
  useEffect(() => {
    if (lastMode.current === modeProp) return;
    lastMode.current = modeProp;
    if (modeProp) settleLegsFor(modeProp);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modeProp]);
  const pairSpread = !isSpread && mode === 'pair' ? spreadFor(rowA, rowB) : null;
  const spreadOnly =
    mode === 'pair' && onlyLeg === null
      ? spreadsOver(slotA, slotB).filter((m) => (wantSpread(m) || m.marketId === marketA) && !maturities.includes(m.maturity))
      : [];
  const chipDates = [...maturities, ...spreadOnly.map((m) => m.maturity)].sort((x, y) => x - y);
  /** Slot A's side: on a spread, the side the singles had when it took over. */
  const slotDirA: BorosLegDirection = isSpread && behind ? behind.dirA : dirA;
  /** Swap sides on a spread: the singles behind it swap slots with it. */
  const swapSpread = () => {
    setDirA((d) => (d === 'short' ? 'long' : 'short'));
    setBehind((was) => (was ? { a: was.b, b: was.a, dirA: was.dirA } : was));
  };
  /**
   * A Pair trades on its spread market wherever Boros lists one that takes the
   * trade: one order, one margin and one fee. It is not the trader's choice
   * (spec ED-6607). The spread side follows the leg on its first venue. A
   * spread that stops taking the trade (close-only mid-session, or a close on
   * singles it does not hold) hands the pair back to its singles.
   */
  useEffect(() => {
    if (mode !== 'pair' || onlyLeg !== null || pinned) return;
    if (isSpread) {
      // Singles at another date (a spread-only date) would move the trade to
      // that date unseen; the spread stays, and its close-only line blocks.
      const backAt = behind && rowA && [behind.a, behind.b].every((id) => byId.get(id)?.maturity === rowA.maturity);
      if (behind && rowA && backAt && !wantSpread(rowA)) {
        setMarketA(behind.a);
        setMarketB(behind.b);
        setDirA(behind.dirA);
        setBehind(null);
      }
      return;
    }
    if (!pairSpread || !rowA || !wantSpread(pairSpread)) return;
    const aOnFirst = sameCoin(rowA.venue, pairSpread.spreadVenues?.[0] ?? '');
    setBehind({ a: rowA.marketId, b: rowB!.marketId, dirA });
    setMarketA(pairSpread.marketId);
    setMarketB(null);
    setDirA(aOnFirst ? dirA : dirA === 'short' ? 'long' : 'short');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, onlyLeg, pinned, isSpread, pairSpread?.marketId, marketA, marketB, intent, rowA?.closeOnly, rowA?.currentSize, pairSpread?.closeOnly, pairSpread?.currentSize]);

  const sizeNum = Number(sizeStr);
  const sizeErr = amountError(sizeStr);
  const sizeOk = Number.isFinite(sizeNum) && sizeNum > 0;

  /**
   * The default tolerance, from the markets' OWN max rate deviation.
   *
   * A bound wider than the venue's cap can never fill, and a close is not
   * hunting a rate, so half the cap is the natural default — the same rule the
   * close dialog uses. Across a SPREAD both legs must clear their own cap, so
   * the seed is the mean of the two halves: `(capA + capB) / 2 / 2` — which is
   * `(capA + capB) / 4`. On a single leg it degenerates to that leg's cap / 2.
   *
   * Floored to one significant figure, and never rounded up: a seeded bound
   * must stay strictly inside the cap it came from.
   */
  const capOf = (id: number | null): number | null => {
    const m = id === null ? undefined : byId.get(id);
    const cap = m?.maxRateDeviationApr;
    return typeof cap === 'number' && cap > 0 ? cap : null;
  };
  const seedFor = (ids: (number | null)[]): number => {
    const caps = ids.map(capOf).filter((c): c is number => c !== null);
    if (caps.length === 0) return FALLBACK_SLIP_PCT;
    const meanHalf = caps.reduce((sum, c) => sum + c / 2, 0) / caps.length;
    const pctVal = sigFigsDirectional(meanHalf * 100, 1, 'down');
    return pctVal > 0 ? pctVal : FALLBACK_SLIP_PCT;
  };
  // One leg drives a single-leg ticket; both drive a spread.
  const singleLeg = onlyLeg ?? (mode === 'single' ? 0 : null);
  const seededShared = seedFor(
    singleLeg === 0 ? [marketA] : singleLeg === 1 ? [marketB] : [marketA, marketB],
  );
  const slipStrShared = sharedSlip ?? String(seededShared);
  const slipStrA = slipA ?? String(seedFor([marketA]));
  const slipStrB = slipB ?? String(seedFor([marketB]));

  const pctToApr = (raw: string, fallbackPct: number): number => {
    const n = Number(raw);
    const safe = !Number.isFinite(n) || n <= 0 ? fallbackPct : Math.min(n, MAX_SLIP_PCT);
    return safe / 100;
  };
  // Per-leg tolerances only mean something while TWO legs trade. The toggle
  // is not reset on a mode switch (the values come back when the pair does),
  // so everything downstream reads this flag, never `perLeg` itself: with the
  // per-leg boxes hidden, a cleared box could block Confirm with nothing on
  // screen to fix, and the shared box's quick picks wrote a value the wire
  // ignored.
  const perLegActive = perLeg && mode === 'pair' && onlyLeg === null && !isSpread;
  const aprA = pctToApr(perLegActive ? slipStrA : slipStrShared, seededShared);
  const aprB = pctToApr(perLegActive ? slipStrB : slipStrShared, seededShared);
  /**
   * ⚠ Say when the typed number is not the sent number.
   *
   * `pctToApr` clamps to MAX_SLIP_PCT, so typing 50 left "50" on screen while
   * 10 went on the wire — and because the client clamped first, the server's
   * own guard ("silently coercing a bad value would set the rate bound the
   * order actually carries, so it is rejected instead", borosPair.ts) could
   * never fire. The clamp stays as the last line of defence; this makes the
   * disagreement visible instead of silent.
   */
  const slipOutOfRange = (raw: string): boolean => {
    // ⚠ Two-sided on purpose. Flagging only the too-large direction left the
    // other half of the same dishonesty in place: a typed zero, negative, or
    // cleared value fell through to `pctToApr`'s fallback and the order went
    // out carrying the SEEDED default as its rate bound — a bound the user
    // explicitly did not choose, with nothing on screen saying so. (The boxes
    // are seeded, so an empty value only exists after a deliberate clear.)
    const n = Number(raw);
    return raw.trim() === '' || !Number.isFinite(n) || n <= 0 || n > MAX_SLIP_PCT;
  };
  const slipInvalid = perLegActive
    ? slipOutOfRange(slipStrA) || slipOutOfRange(slipStrB)
    : slipOutOfRange(slipStrShared);

  const hedgeBase = hedge?.base ?? null;
  const hedgeLong = hedge?.longVenue ?? null;
  const hedgeShort = hedge?.shortVenue ?? null;
  const request = useMemo<BorosPairRequest | null>(() => {
    /**
     * Single mode still needs a leg B on the wire.
     *
     * `/simulate` and `/execute` take a PAIR shape, and the route refuses a
     * request whose two legs name the same market ("a leg cannot offset
     * itself") — which also stops it walking either book. So a single-leg
     * ticket borrows a real, eligible partner (same collateral and maturity)
     * purely to satisfy the shape; `onlyLeg: 0` sizes it to zero, so it is
     * quoted and never traded. A single with no such partner (the HL Jan
     * singles beside the HL-GATE spread) goes on the wire alone.
     */
    const partnerId =
      mode === 'single'
        ? (markets.find(
            (m) =>
              m.marketId !== marketA &&
              rowA !== null &&
              m.tokenId === rowA.tokenId &&
              m.maturity === rowA.maturity,
          )?.marketId ?? null)
        : marketB;
    // Two markets sharing no maturity are no pair: nothing to quote.
    if (!address || marketA === null || !sizeOk) return null;
    const hedgeBody = hedgeBase ? { hedge: { base: hedgeBase, longVenue: hedgeLong, shortVenue: hedgeShort } } : {};
    if (isSpread || (mode === 'single' && onlyLeg === null && partnerId === null)) {
      return {
        address,
        legs: [{ marketId: marketA, direction: dirA, slippageApr: aprA, size: sizeNum }],
        intent,
        opposingAcknowledged: acknowledged,
        ...hedgeBody,
      };
    }
    if (partnerId === null || noSharedMaturity) return null;
    return {
      address,
      legs: [
        { marketId: marketA, direction: dirA, slippageApr: aprA, size: sizeNum },
        { marketId: partnerId, direction: dirB, slippageApr: aprB, size: sizeNum },
      ],
      intent,
      opposingAcknowledged: acknowledged,
      // Recovery takes precedence: a half-filled pair must complete the leg
      // that fell short, whatever mode the toggle is showing.
      ...(onlyLeg !== null ? { onlyLeg } : mode === 'single' ? { onlyLeg: 0 } : {}),
      ...hedgeBody,
    };
  }, [address, marketA, marketB, dirA, dirB, aprA, aprB, sizeNum, sizeOk, intent, acknowledged, onlyLeg, mode, markets, rowA, noSharedMaturity, isSpread, hedgeBase, hedgeLong, hedgeShort]);

  // Paused while a report is on screen: the numbers behind that report must not
  // shift under it, and nothing can be confirmed until it is dismissed. Also
  // paused while the ticket is hidden behind the other venue.
  const sim = useBorosPairSimulation(request, report === null && active);
  const simulation = sim.data?.simulation ?? null;
  /**
   * The leg that actually TRADES, read off the simulation rather than the
   * Pair/Single toggle. In Pair mode a `target` repair with one leg already
   * at its target, or a Close on a book that holds only one side, sizes the
   * other leg to zero; that leg walks no book and has no rate, so every pair
   * figure (spread, worst case, Est.) came back null while "Max" still added
   * both tolerances — twice the bound the one order carries — and the fee
   * read "2 legs". The readouts below follow this, so they describe the
   * order that goes out; `singleLeg` keeps seeding the tolerance from the
   * markets the toggle names.
   */
  const activeLeg: SoloLeg = (() => {
    if (singleLeg !== null) return singleLeg;
    if (!simulation || simulation.legs.length < 2) return null;
    const trading = simulation.legs.flatMap((leg, i) => (Math.abs(leg.sizing.deltaSize) > 0 ? [i] : []));
    return trading.length === 1 ? trading[0] : null;
  })();
  const loneLeg = activeLeg ?? (isSpread ? 0 : null);
  /**
   * Estimated slippage. A spread reads it off the simulation (mid spread −
   * executed spread). A ONE-leg trade — Single mode, or completing one leg —
   * has no spread, so it is that leg's own distance from mid; without this
   * the line read "Est. —" beside a perfectly good execution rate.
   */
  const estSlippageApr = ((): number | null => {
    if (!simulation) return null;
    const lone = loneLeg === null ? undefined : simulation.legs[loneLeg];
    if (!lone) return simulation.slippageApr ?? null;
    // The quote's own figure, off the mid its bound is anchored to — a second
    // reading against the context's mid (its own, slower poll) could disagree
    // with the blocker the server words from this one. Better than mid is no
    // slippage, not a negative one.
    return lone.estSlippageApr == null ? null : Math.max(0, lone.estSlippageApr);
  })();
  const gate = sim.data?.gate ?? null;
  const liqWarn = liqWarnOf(gate?.funding);
  const fundingName = (marketId: number | null): string =>
    marketId === null ? t('pairTicket.borosBits.crossAccount') : (legName(marketId) ?? '');

  // A changed intent is a NEW order — fresh idempotency keys, so a resend of the
  // previous intent can never be mistaken for this one. Slippage is part of the
  // intent too: a re-confirm at a different tolerance is a different order, and
  // must not coalesce with the previous one in the server's replay memo.
  // `mode` and `onlyLeg` change WHICH legs are sent, so they are part of the
  // intent too: without them a Pair whose response was lost and a Single
  // re-confirmed at the same size shared a memo key, and the Single was
  // answered with the Pair's fills.
  useEffect(() => {
    setOrderIds(newOrderIds());
  }, [marketA, marketB, dirA, dirB, sizeStr, intent, aprA, aprB, mode, onlyLeg]);

  // The acknowledgement is about a SPECIFIC position and size; any change to
  // what is being confirmed must retract it rather than carry it forward.
  // `mode` and `onlyLeg` change WHICH legs trade, and the gate re-derives
  // the opposing set per leg — a flip on a leg added by the switch was never
  // the one acknowledged.
  useEffect(() => {
    setAcknowledged(false);
  }, [marketA, marketB, dirA, dirB, sizeStr, intent, mode, onlyLeg]);

  // A completion is armed for ONE specific residual; changing the pair or the
  // intent makes it meaningless, so it must not survive into a normal ticket.
  // The size box holds that residual, sized for the leg that fell short; on
  // any other trade (Single trades leg A, the leg that filled more) it would
  // widen the gap, so it clears with the completion.
  useEffect(() => {
    if (onlyLeg !== null) setSizeStr('');
    setOnlyLeg(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address, marketA, marketB, dirA, dirB, intent, mode]);

  const execute = useExecuteBorosPair();
  const track = useTrackSubmit();
  const trackBlocked = useTrackBlocked();

  // Tell the host surface an execution is in flight, so it can lock its close
  // controls (see the prop doc). Cleared on unmount so a host never stays
  // locked by a ticket that is gone. A follow-up could make an interrupted
  // execution genuinely recoverable — persist the in-flight order ids the way
  // pendingBasket.ts does and re-POST on remount to hit the server's replay
  // memo — but while the report lives only in this component, blocking the
  // close is what keeps a live fill visible.
  const busy = execute.isPending;
  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy]);

  /**
   * Freshness is judged HERE, not by the server's gate.
   *
   * `/simulate` evaluates staleness against the timestamp it just generated, so
   * its age is always 0 and the `stale-simulation` blocker can never appear in
   * the response. Only the client knows how long the quote has sat on screen —
   * a backgrounded tab or a stalled poll otherwise keeps an unblocked Confirm
   * over an arbitrarily old price, which is exactly what §7 forbids.
   *
   * Age is measured on ONE clock: react-query's `dataUpdatedAt` (the client's
   * receive time, as ExecuteControl does). Judging the browser's `now` against
   * the server's `simulatedAtMs` stamp would fold clock skew into the age —
   * a server 12s+ behind blocks confirm forever, one ahead never blocks at
   * all. While a placeholder from a previous request is showing,
   * `dataUpdatedAt` is 0 and the quote counts as infinitely old — a quote for
   * a DIFFERENT request must never unlock this confirm.
   */
  const now = useNow(1_000);
  const receivedAtMs = sim.dataUpdatedAt;
  const quoteAgeMs = receivedAtMs > 0 ? Math.max(0, now - receivedAtMs) : Number.POSITIVE_INFINITY;
  const quoteStale = simulation !== null && quoteAgeMs > SIMULATION_MAX_AGE_MS;

  const canFundOk = pairFundVerdict(gate?.funding, gate?.blockers ?? [], !simulation || sim.isPlaceholderData || sim.isError || quoteStale);

  const blockers = [
    ...(gate?.blockers ?? []),
    ...(slipInvalid
      ? [
          {
            code: 'slippage-out-of-range',
            message: t('pairTicket.boros.slipOutOfRange', { max: MAX_SLIP_PCT }),
          },
        ]
      : []),
    ...(quoteStale
      ? [{ code: 'stale-simulation', message: t('pairTicket.boros.staleQuote') }]
      : []),
    // Surfaced BEFORE the confirm, not as an AuthAgentExpired venue rejection
    // after it — the server's write routes refuse an expired key too.
    ...(agent.data?.expired
      ? [
          {
            code: 'agent-expired',
            message: t('pairTicket.boros.loginExpired'),
          },
        ]
      : []),
  ];
  const closeOnlyIndex = [rowA, rowB].findIndex((row) => row?.closeOnly && intent === 'open');
  const closeOnlyLeg: number | null = closeOnlyIndex < 0 ? null : closeOnlyIndex;

  /** The short reason a blocked size shows on the button, if any. */
  const buttonReason = blockerButtonReason(blockers);
  const canConfirm =
    request !== null &&
    simulation !== null &&
    blockers.length === 0 &&
    !execute.isPending &&
    closeOnlyLeg === null;

  /**
   * The trade the form shows: wallet, mode, intent and each shown leg's market
   * and side. Not the size (Complete and Retry set their own) and not Single's
   * zero-size partner (never traded).
   */
  const formKey =
    marketA === null
      ? null
      : [address, mode, intent, `${marketA}:${dirA}`, ...(mode === 'pair' && !isSpread ? [`${marketB}:${dirB}`] : [])].join('|');
  /** Complete and Retry re-send on the form's markets, so they act only while
   * the form still shows the trade that part-filled. */
  const reportFits = report !== null && formKey === reportOf;

  /** The first blocker the ticket shows under the held button. */
  const onBlockedPress = () => {
    if (execute.isPending) return;
    trackBlocked(() => {
      const first = blockers[0];
      const margin = first !== undefined && (first.code === 'cross-short-margin' || first.code === 'isolated-short-margin');
      const code = !canTrade ? 'view-only' : first ? first.code : closeOnlyLeg !== null ? 'close-only' : simulation === null ? 'estimating' : request === null ? 'no-order' : null;
      if (code === null) return null;
      return {
        button: 'boros-pair',
        stage: 'press',
        code,
        message: first?.message ?? null,
        coin: rowA?.base ?? null,
        ...(margin ? { marginRequired: simulation?.marginRequiredTotal ?? null, availableMargin: gate?.funding?.[0]?.availableBefore ?? null } : {}),
        acknowledged,
      };
    });
  };

  useTrackSimulationError('boros-pair', sim.isError ? sim.error : null, { coin: rowA?.base, active: request !== null, fallbackCode: 'simulation-failed' });

  const onConfirm = () => {
    if (!request) return;
    const sentKey = formKey;
    track(() => ({
      action: intent === 'close' ? 'close' : 'open',
      button: 'boros-pair',
      coin: rowA?.base ?? null,
      legs: borosSimLegs(simulation, rowA?.maturity),
      shown: {
        ...borosSimShown(simulation),
        estSlippageApr: [estSlippageApr, 'apr'],
        toleranceA: [aprA, 'apr'],
        toleranceB: [aprB, 'apr'],
        ...fundingShown(gate?.funding),
      },
      options: { mode, intent, onlyLeg: onlyLeg ?? undefined, acknowledged },
      warnings: warningLines,
    }));
    const sentIds = request.legs.map((_, i) => orderIds[i]);
    execute.mutate(
      { ...request, legs: request.legs.map((leg, i) => ({ ...leg, clientOrderId: sentIds[i] })) },
      {
        onSuccess: (res) => {
          setReport(res.result);
          setReportOf(sentKey);
          setReportReplayed(Boolean(res.replayed));
          // The server's own pre-trade estimate rides along: its per-leg
          // `sizing.currentSize` is what the account held BEFORE this fill,
          // which is what tells a hedge-sizer how much of the fill is new.
          onExecuted?.(res.result, simulation?.collateral ?? '', res.estimate ?? null, simulation?.costToCrossSize ?? null, {
            orderIds: sentIds,
            replayed: Boolean(res.replayed),
          });
          setAcknowledged(false);
          // This execution is DONE — the ids have served their replay-protection
          // purpose. Fresh ones now, so a later confirm of the same unchanged
          // ticket is a genuinely new order rather than a silent replay.
          setOrderIds(newOrderIds());
        },
      },
    );
  };

  const warningLines = [...overlapWarnings, ...(gate?.warnings ?? []).map(localizeServerText)];
  const fundCard = (embedded: boolean) => (
    <CanFundCard
      embedded={embedded}
      ok={canFundOk}
      short={simulation && gate?.funding ? borosFundShort(simulation, gate.funding, fundingName) : null}
    >
      {simulation && <MarginUsageRow sim={simulation} singleLeg={activeLeg} />}
      <AvailableMarginLines
        sim={simulation}
        funding={gate?.funding}
        nameOf={fundingName}
        fallback={freeCollateral}
        unit={simulation?.collateral || rowA?.collateral || ''}
      />
    </CanFundCard>
  );
  const slippageLine = () => (
        <SlippageLine
          unit="apr"
          est={estSlippageApr}
          max={loneLeg === 0 ? aprA : loneLeg === 1 ? aprB : aprA + aprB}
          title={loneLeg === null ? t('pairTicket.boros.changeTolerancePair', { slip: slipStrShared }) : undefined}
          open={slipOpen}
          onToggle={() => setSlipOpen((v) => !v)}
          value={slipStrShared}
          onChange={setSharedSlip}
          invalid={slipInvalid}
          inputInvalid={false}
          invalidText={t('pairTicket.boros.slipInvalid', { max: MAX_SLIP_PCT })}
          inputAriaLabel={t('pairTicket.boros.slipAria')}
          hint={t('trade.close.bandHint')}
        >
          {!guided && mode === 'pair' && onlyLeg === null && !isSpread && (
            <>
              <button
                type="button"
                className="self-start text-[10.5px] text-ink-400 underline decoration-dotted hover:text-ink-200"
                onClick={() => {
                  setPerLeg((v) => !v);
                  setSlipA(slipStrShared);
                  setSlipB(slipStrShared);
                }}
              >
                {perLeg ? t('pairTicket.boros.oneValue') : t('pairTicket.boros.eachLeg')}
              </button>
              {perLeg && (
                <div className="grid grid-cols-2 gap-2">
                  <SlipInput id="boros-slip-a" label={t('pairTicket.boros.legPct', { letter: 'A' })} value={slipStrA} onChange={setSlipA} />
                  <SlipInput id="boros-slip-b" label={t('pairTicket.boros.legPct', { letter: 'B' })} value={slipStrB} onChange={setSlipB} />
                </div>
              )}
            </>
          )}
        </SlippageLine>
  );

  const confirmed = onExit !== undefined && report !== null && !report.partial;
  useEffect(() => {
    onConfirmed?.(confirmed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirmed]);

  if (!address) {
    return (
      <div className="flex flex-col gap-3">
        <BorosAgentSetup />
      </div>
    );
  }

  // Filled in full: the ticket becomes the confirmation, as a perp order's run
  // does. A short or refused fill keeps the form, for Complete and Retry.
  if (confirmed && report) {
    return (
      <div className="flex flex-col gap-4">
        <RunDoneHead />
        {reportReplayed && (
          <p className="rounded-lg border border-amber-500/25 bg-amber-500/[0.04] px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-200">
            {t('pairTicket.boros.replayed')}
          </p>
        )}
        {/* Complete and Retry only show on a short fill, which never lands here. */}
        <PairResultReport
          result={report}
          collateral={simulation?.collateral ?? ''}
          legName={legName}
          fee={simulation?.costToCrossSize ?? null}
          onComplete={() => undefined}
          onRetry={() => undefined}
        />
        <RunDoneActions onExit={onExit} />
      </div>
    );
  }

  return (
    <div
      className={
        twoColumn
          ? 'grid grid-cols-1 items-start gap-x-10 gap-y-4 lg:grid-cols-[minmax(0,1fr)_460px] [&>*]:min-w-0'
          : 'flex flex-col gap-3'
      }
    >
      {/* A notice above the form, not behind the confirm: finding out the
          terminal cannot send only after pricing a pair wastes the quote. */}
      <BorosAgentSetup className={twoColumn ? 'lg:col-span-2' : undefined} />

      <div className={twoColumn ? 'flex flex-col gap-4' : 'contents'}>
      {onlyLeg !== null && (
        // The ticket looks like a two-leg pair but will send ONE order; saying
        // so is the difference between completing a hedge and opening a new
        // directional position by accident.
        <div className="rounded-lg border border-cyan-500/30 bg-cyan-500/[0.06] px-2.5 py-2 text-[11px] leading-relaxed text-cyan-100">
          {t('pairTicket.boros.completingLeg', { letter: legLetter(onlyLeg) })}{' '}
          <button
            type="button"
            className="underline decoration-dotted hover:text-white"
            onClick={() => setOnlyLeg(null)}
          >
            {t('pairTicket.boros.tradeBoth')}
          </button>
        </div>
      )}

      {context.isError && <QueryError title={t('pairTicket.boros.loadFailed')} error={context.error} onRetry={() => context.refetch()} />}

      {/* Pair or one leg. A spread is the usual trade here, so Pair leads;
          Single is for locking one venue's rate on its own — the same control
          the perp rail carries, so the two tickets read alike. */}
      {!guided && modeProp === undefined && (
        <SegmentedToggle<'pair' | 'single'>
          ariaLabel={t('pairTicket.boros.modeAria')}
          value={mode}
          onChange={(next) => {
            // The toggle also fires on the option already on.
            if (next === mode) return;
            settleLegsFor(next);
            setMode(next);
          }}
          fill
          options={[
            { value: 'pair', label: t('common.pair') },
            { value: 'single', label: t('pairTicket.boros.single') },
          ]}
        />
      )}

      {/* --- Legs (§2) ----------------------------------------------------
          A PAIR shows both markets side by side, each stating its side, with
          a swap between them — the spread is one decision, and the legs were
          already coupled. A SINGLE leg keeps the plain picker and its own
          direction toggle: there is no spread to be long or short of. */}
      {/* The coin as chips — the perp ticket's coin row — then the markets,
          then a maturity they share (below the legs). The wizard fixes both
          markets, so it has nothing to choose. */}
      {!guided && <CoinCombobox value={coin} coins={coins} onSelect={pickCoin} />}
      {/* The wizard trades exactly one market when a spread covers the pair:
          that one row, with its side and position, and nothing else. */}
      {isSpread && (!behind || guided) ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2">
            {guided ? (
              <GuidedMarket
                stack
                row={rowA}
                side={dirA}
                sim={simulation ?? null}
                nowSec={Math.floor(now / 1000)}
                badge={rowA?.closeOnly && (
              <Chip tone="amber" sm className="w-fit" title={t('pairTicket.boros.closeOnlyHint')}>
                {rowA.paused ? t('pairTicket.boros.paused') : t('pairTicket.boros.closeOnly')}
              </Chip>
            )}
              />
            ) : (
            <div className="relative min-w-0">
              <MarketCard label={t('common.market')} row={rowA} side={dirA} locked>
                {null}
              </MarketCard>
              {rowA?.closeOnly && (
                <Chip
                  tone="amber"
                  sm
                  className="absolute right-2 top-2"
                  title={t('pairTicket.boros.closeOnlyHint')}
                >
                  {rowA.paused ? t('pairTicket.boros.paused') : t('pairTicket.boros.closeOnly')}
                </Chip>
              )}
            </div>
            )}
            {!guided && (
              <SwapButton label={t('pairTicket.boros.swapSides')} title={t('pairTicket.boros.swapSidesHint')} onClick={swapSpread} className="mb-[2px]" />
            )}
          </div>
        </div>
      ) : mode === 'pair' ? (
        // The wizard stacks its two fixed markets, one tile each; the free
        // ticket keeps them side by side with the swap between.
        <div className={guided ? 'flex flex-col gap-2' : 'grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-end gap-2'}>
          {guided ? (
            <GuidedMarket
              row={slotA}
              side={slotDirA}
              sim={simulation ?? null}
              nowSec={Math.floor(now / 1000)}
              badge={slotA?.closeOnly && (
              <Chip tone="amber" sm className="w-fit" title={t('pairTicket.boros.closeOnlyHint')}>
                {slotA.paused ? t('pairTicket.boros.paused') : t('pairTicket.boros.closeOnly')}
              </Chip>
            )}
            >
              <MarketSelect
                id="boros-leg-a"
                label=""
                ariaLabel={t('pairTicket.borosBits.legLetter', { letter: 'A' })}
                value={slotA?.marketId ?? null}
                markets={legOptions(slotA, slotB)}
                reasonFor={() => null}
                onPick={pickLeg('A')}
                disabled={context.isPending}
              />
            </GuidedMarket>
          ) : (
          <div className="relative min-w-0">
            <MarketCard label={t('pairTicket.boros.marketLetter', { letter: 'A' })} row={slotA} side={slotDirA}>
              <MarketSelect
                id="boros-leg-a"
                label=""
                ariaLabel={t('pairTicket.borosBits.legLetter', { letter: 'A' })}
                value={slotA?.marketId ?? null}
                markets={legOptions(slotA, slotB)}
                reasonFor={() => null}
                onPick={pickLeg('A')}
                disabled={context.isPending}
              />
            </MarketCard>
            {slotA?.closeOnly && (
              <Chip
                tone="amber"
                sm
                className="absolute right-2 top-2"
                title={t('pairTicket.boros.closeOnlyHint')}
              >
                {slotA?.paused ? t('pairTicket.boros.paused') : t('pairTicket.boros.closeOnly')}
              </Chip>
            )}
          </div>
          )}
          {/* Which leg is which is chosen by which market goes in which
              slot — the swap moves the markets, and each slot's side stays
              put. The wizard fixes both, so it has nothing to swap. */}
          {guided ? null : (
          <SwapButton
            label={t('pairTicket.boros.swapMarkets')}
            title={t('pairTicket.boros.swapMarketsHint')}
            disabled={slotA === null && slotB === null}
            onClick={() => {
              if (isSpread) return swapSpread();
              setMarketA(marketB);
              setMarketB(marketA);
            }}
          />
          )}
          {guided ? (
            <GuidedMarket
              row={slotB}
              side={slotDirA === 'short' ? 'long' : 'short'}
              sim={simulation ?? null}
              nowSec={Math.floor(now / 1000)}
              badge={slotB?.closeOnly && (
              <Chip tone="amber" sm className="w-fit" title={t('pairTicket.boros.closeOnlyHint')}>
                {slotB.paused ? t('pairTicket.boros.paused') : t('pairTicket.boros.closeOnly')}
              </Chip>
            )}
            >
              <MarketSelect
                id="boros-leg-b"
                label=""
                ariaLabel={t('pairTicket.borosBits.legLetter', { letter: 'B' })}
                value={slotB?.marketId ?? null}
                markets={legOptions(slotB, slotA)}
                reasonFor={() => null}
                onPick={pickLeg('B')}
                disabled={context.isPending}
              />
            </GuidedMarket>
          ) : (
          <div className="relative min-w-0">
            <MarketCard label={t('pairTicket.boros.marketLetter', { letter: 'B' })} row={slotB} side={slotDirA === 'short' ? 'long' : 'short'}>
              <MarketSelect
                id="boros-leg-b"
                label=""
                ariaLabel={t('pairTicket.borosBits.legLetter', { letter: 'B' })}
                value={slotB?.marketId ?? null}
                markets={legOptions(slotB, slotA)}
                reasonFor={() => null}
                onPick={pickLeg('B')}
                disabled={context.isPending}
              />
            </MarketCard>
            {slotB?.closeOnly && (
              <Chip
                tone="amber"
                sm
                className="absolute right-2 top-2"
                title={t('pairTicket.boros.closeOnlyHint')}
              >
                {slotB?.paused ? t('pairTicket.boros.paused') : t('pairTicket.boros.closeOnly')}
              </Chip>
            )}
          </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          <LegHeader
            dir={dirA}
            caption={t(dirA === 'long' ? 'pairTicket.boros.marketPayFixed' : 'pairTicket.boros.marketReceiveFixed')}
            onDir={setDirA}
            hints={{ long: t('pairTicket.borosBits.longRateHint'), short: t('pairTicket.borosBits.shortRateHint') }}
          />
          <MarketSelect
            id="boros-leg-a"
            label=""
            ariaLabel={t('common.market')}
            value={marketA}
            // Single mode trades leg A alone: collateral matching exists to
            // keep a PAIR compatible.
            markets={legOptions(rowA, null)}
            reasonFor={() => null}
            onPick={pickLeg('A')}
            disabled={context.isPending}
          />
        </div>
      )}
      {/* The maturity last: only the dates every picked market lists. Two
          markets that share none are not a pair, and the form says so. */}
      {!guided && (!isSpread || behind) && chipLegs.length > 0 && (
        <div className="flex flex-col gap-2">
          <FieldLabel>{t('common.maturity')}</FieldLabel>
          {noSharedMaturity && chipDates.length === 0 && rowA && rowB ? (
            <p className="text-[11.5px] text-amber-300" role="status">
              {t('pairTicket.boros.noSharedMaturity', { a: marketLabel(rowA), b: marketLabel(rowB) })}
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('common.maturity')}>
              {chipDates.map((m) => (
                <PickChip key={m} active={m === maturity} onClick={() => pickMaturity(m)}>
                  {fmtDateLocal(m)} · {t('pairTicket.closeBoros.daysShort', { n: daysToMaturity(m, Math.floor(now / 1000)) })}
                </PickChip>
              ))}
            </div>
          )}
        </div>
      )}
      {/* The pickers show the pair; this names the one market the order goes
          to when a spread covers it. Stated, not chosen. */}
      {isSpread && behind && !guided && rowA?.spreadVenues && (
        <div className="flex flex-col gap-2">
          <FieldLabel>{t('pairTicket.boros.tradeOn')}</FieldLabel>
          <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium text-ink-50">
            <SpreadIcon venues={rowA.spreadVenues} />
            <a
              href={borosMarketUrl(rowA.marketId, dirA)}
              target="_blank"
              rel="noreferrer"
              title={t('pairTicket.boros.openOnBoros')}
              className="flex min-w-0 items-center gap-1 hover:text-link"
            >
              <span className="truncate">{spreadName(rowA.base, rowA.spreadVenues)}</span>
              <ExternalLink size={12} aria-hidden className="shrink-0 text-ink-400" />
            </a>
            <span className="num shrink-0 font-normal text-ink-400">
              · {daysLeftText(rowA.maturity, Math.floor(now / 1000))}
            </span>
          </span>
        </div>
      )}

      {/* The wizard has no intent control: it always opens the size typed. */}
      {!guided && (
        <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-ink-200">
          <input
            type="checkbox"
            className="chk"
            aria-label={t('pairTicket.boros.reduceOnly')}
            checked={intent === 'close'}
            onChange={(e) => setIntent(e.target.checked ? 'close' : 'open')}
          />
          <span>{t('pairTicket.boros.reduceOnly')}</span>
          {/* Boros has no reduce-only order type: the cap is applied HERE, by
              us, not guaranteed by the venue. Whose promise it is matters, so
              the qualification survives — on the caption that makes the claim. */}
          <span
            className="text-[11px] text-ink-400"
            title={t('pairTicket.boros.reduceOnlyHint')}
          >
            {t('pairTicket.boros.reduceOnlyNote')}
          </span>
        </label>
      )}

      <div className="flex flex-col gap-1.5">
        {/* The wizard labels the field above it, as the Boros dialog's
            fields are; the free ticket keeps the label inside. */}
        {guided && (
          <label htmlFor="boros-size" className="text-[12px] leading-[18px] text-ink-300">
            {sizeLabel ?? (oneMarket ? t('common.size') : t('pairTicket.boros.sizePerMarket'))}
          </label>
        )}
        <div className="relative">
          {!guided && (
          <label
            htmlFor="boros-size"
            className="pointer-events-none absolute inset-y-0 left-3 z-10 flex items-center text-[12px] text-ink-300"
          >
            {sizeLabel ?? (oneMarket ? t('common.size') : t('pairTicket.boros.sizePerMarket'))}
          </label>
          )}
          <AffixedInput affix={rowA ? <span>{simulation?.collateral || rowA.collateral || ''}</span> : null}>
            <input
              id="boros-size"
              aria-label={
                sizeLabel ??
                (rowA
                  ? t(oneMarket ? 'pairTicket.boros.sizeAria' : 'pairTicket.boros.sizePerMarketAria', {
                      unit: simulation?.collateral || rowA.collateral || t('pairTicket.boros.collateralWord'),
                    })
                  : oneMarket
                    ? t('common.size')
                    : t('pairTicket.boros.sizePerMarket'))
              }
              className={`input num pr-12 ${guided ? '' : 'pl-28 text-right'} ${sizeErr ? '!border-rose-500/60' : ''}`}
              inputMode="decimal"
              placeholder="0"
              aria-invalid={sizeErr ? true : undefined}
              aria-describedby={sizeErr ? 'boros-size-error' : undefined}
              value={sizeStr}
              onChange={(e) => setSizeStr(e.target.value)}
            />
          </AffixedInput>
        </div>
        {sizeErr && (
          <p id="boros-size-error" role="alert" className="text-[11px] text-rose-300">
            {sizeErr}
          </p>
        )}
        {availableToTrade !== null && availableToTrade > 0 && (
          <div className="flex items-center gap-2">
            <div className="flex-1">
              <ShareSlider
                value={sizeShare}
                label={t('pairTicket.boros.shareOfMax')}
                title={`${t('common.max')} ${sigGrouped(availableToTrade)} ${rowA?.collateral ?? ''} — ${
                intent === 'close'
                  ? t('pairTicket.boros.maxReduceHint')
                  : freeCollateral !== null
                    ? t(oneMarket ? 'pairTicket.boros.maxOpenFreeHint' : 'pairTicket.boros.maxOpenBothFreeHint', {
                        free: `${sigGrouped(freeCollateral)} ${rowA?.collateral ?? ''}`,
                      })
                    : t(oneMarket ? 'pairTicket.boros.maxOpenHint' : 'pairTicket.boros.maxOpenBothHint')
              }`}
                onChange={(share) =>
                  setSizeStr(
                    share >= 100
                      ? fieldValue(availableToTrade)
                      : share <= 0
                        ? ''
                        : fieldValue(Math.floor(((availableToTrade * share) / 100) * 1e8) / 1e8),
                  )
                }
              />
            </div>
            <span className="num w-8 text-right text-[11.5px] text-ink-300">{sizeShare}%</span>
          </div>
        )}
      </div>


      {/* --- Simulation (§3) ---------------------------------------------- */}
      </div>

      <div className={twoColumn ? 'flex flex-col gap-3' : 'contents'}>
      {sim.isError && <QueryError title={t('pairTicket.boros.priceFailed')} error={sim.error} onRetry={() => sim.refetch()} />}
      {simulation && (
        // The summary, the wizard's and the free ticket's alike: the spread
        // as the headline, then the margin it takes, then what it costs,
        // ruled apart.
        <section aria-label={t('pairTicket.bits.summary')} className="card flex flex-col p-4">
          <SpreadReadout
            sim={simulation}
            singleLeg={activeLeg}
            hero={<EstimateAge dataUpdatedAt={sim.dataUpdatedAt} estimating={sim.isPlaceholderData} isError={sim.isError} />}
          />
          {/* The wizard's market tile carries the position; the free ticket
              has no tile, so it says it here. */}
          {!guided && (
            <div className="mt-3">
              <PositionArithmetic sim={simulation} singleLeg={activeLeg} spreadVenues={rowA?.spreadVenues} base={rowA?.base} inline />
            </div>
          )}
          <SummaryRule />
          {/* The margin part: where it liquidates, what it takes and
              leaves (or how much is short), and the top-up that would move
              the liquidation further out. Never empty: the liquidation and
              margin rows are always there, the top-up only when suggested. */}
          <div className="flex flex-col gap-1.5">
            <LiquidationLines sim={simulation} singleLeg={activeLeg} warn={liqWarn} />
            {intent !== 'close' && fundCard(true)}
            {intent !== 'close' && gate?.funding && (
              <SuggestedTopUpLines sim={simulation} funding={gate.funding} nameOf={fundingName} />
            )}
          </div>
          <SummaryRule />
          <div className="flex flex-col gap-1.5">
            {slippageLine()}
            <TradeFeeRow sim={simulation} singleLeg={activeLeg} />
          </div>
        </section>
      )}
      {/* The summary carries it once quoted; before that it is a card of its
          own, on what the account holds. */}
      {intent !== 'close' && !simulation && freeCollateral !== null && fundCard(false)}
      {/* Gone once orders are sent: it is about this quote. */}
      {!report &&
        (blockers.length > 0 ||
          warningLines.length > 0 ||
          (gate?.requiresAcknowledgement && simulation) ||
          (simulation?.reasons.length ?? 0) > 0) && (
          <BeforeConfirm blocked={blockers.length > 0}>
            {/* Fill-or-kill: a size the book or the bound cannot fill whole
                is blocked, with the largest that fills one click away. */}
            <BlockerList
              plain
              blockers={blockers}
              onUseSize={(size) => setSizeStr(fieldValue(size))}
              unit={simulation?.collateral || rowA?.collateral || ''}
            />
            {warningLines.map((w) => (
              <NoticeLine key={w} tone="warn">
                {w}
              </NoticeLine>
            ))}
            {simulation?.reasons.map((r) => (
              <NoticeLine key={r} tone="info">
                {localizeServerText(r)}
              </NoticeLine>
            ))}
            {gate?.requiresAcknowledgement && simulation && (
              <div className="border-t border-ink-700/60 pt-2.5">
                <OpposingAcknowledgement plain sim={simulation} checked={acknowledged} onChange={setAcknowledged} nameOf={legName} />
              </div>
            )}
          </BeforeConfirm>
        )}

      {execute.isError && <QueryError title={t('pairTicket.boros.notSent')} error={execute.error} />}

      {/* --- §5 report ----------------------------------------------------- */}
      {report && reportReplayed && (
        <p className="rounded-lg border border-amber-500/25 bg-amber-500/[0.04] px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-200">
          {t('pairTicket.boros.replayed')}
        </p>
      )}
      {report && (
        <PairResultReport
          result={report}
          collateral={simulation?.collateral ?? ''}
          legName={legName}
          fee={simulation?.costToCrossSize ?? null}
          busy={execute.isPending || !reportFits}
          onComplete={() => {
            // The gap is closed by adding to the leg that filled LESS — which
            // is the OPPOSITE of `unhedgedLeg`, the one carrying the surplus.
            // Arming both legs at the residual (the previous behaviour) grew
            // the book at the same imbalance and doubled the exposure instead
            // of hedging anything.
            //
            // Still the user re-issuing, never automatic: the ticket is armed
            // and they confirm at a tolerance they choose.
            // No imbalance ⇒ nothing to complete (the report hides the
            // button; this is the belt to that brace).
            if (report.unhedgedLeg === null || report.unhedgedSize <= 0) return;
            const deficient = report.unhedgedLeg === 0 ? 1 : 0;
            setOnlyLeg(deficient);
            // The size box is an INCREMENT everywhere now (the wizard no
            // longer sends a target), so it takes the shortfall.
            setSizeStr(String(report.unhedgedSize));
            setOrderIds(newOrderIds());
            setReport(null);
          }}
          onRetry={() => {
            // Re-issue only what did NOT fill, on the legs that actually fell
            // short. When only ONE leg is short, re-arming both at its
            // shortfall would trade on top of the leg that already succeeded —
            // that case arms a single-leg completion instead. When both are
            // short, both re-arm at the SMALLER shortfall (the ticket has one
            // size); any leftover imbalance is the residual the Complete
            // action exists for.
            const shortfalls = report.legs.map((leg) => leg.shortfallSize);
            const shared = Math.min(...shortfalls);
            const most = Math.max(...shortfalls);
            const size = shared > 0 ? shared : most;
            // Same rule as Complete: the box is an increment, so re-arm it
            // with what did not fill.
            if (size > 0) setSizeStr(String(size));
            setOnlyLeg(shared > 0 || size === 0 ? null : shortfalls.indexOf(most));
            setOrderIds(newOrderIds());
            setReport(null);
          }}
          onDismiss={() => {
            /**
             * ⚠ Clear the size with the report.
             *
             * Dismiss returns the ticket to its ordinary armed state, and
             * `sizeStr` still held the ORIGINAL request — so on a partial fill
             * the Confirm underneath came back armed for the WHOLE pair, on
             * top of the part that had already filled. (Fresh order ids mean
             * the replay guard does not cover it.) The size that produced this
             * report has been spent; re-entering one is the point of
             * dismissing rather than using Complete or Retry, which set their
             * own sizes. A completion ends with it too, or the next size
             * typed would trade one market alone.
             */
            setSizeStr('');
            setOnlyLeg(null);
            setReport(null);
          }}
        />
      )}
      {report?.partial && !reportFits && (
        <p className="text-[11px] leading-relaxed text-ink-300" role="status">
          {t('pairTicket.boros.reportOtherTrade')}
        </p>
      )}

      {/* --- Confirm ------------------------------------------------------- */}
      {!report && (
        <>
          {/* The atomicity promise lives on the CONTROL that makes it now
              that the footer naming the markets is gone: it is a fact about
              what pressing this does. Acceptance is atomic; a full fill is
              NOT promised, and both halves matter. */}
          {/* A blocked size says why ON the button, disabled, logged in or
              not — as the Boros app does; the detail sits above it. */}
          {buttonReason && !execute.isPending ? (
            <button
              type="button"
              disabled
              // A disabled button still gets pointer events.
              onPointerDown={onBlockedPress}
              className="inline-flex w-full cursor-not-allowed items-center justify-center rounded-lg border border-ink-700 bg-ink-800 px-4 py-2 text-sm font-semibold text-ink-300"
            >
              {buttonReason}
            </button>
          ) : loginLabel ? (
            <BorosLogInButton />
          ) : (
          <HoldToConfirmButton
            // A pair is the neutral info fill; one leg is a directional
            // position, so its button carries the side — grass long, guava
            // short — the way the perp single ticket's does.
            tone={mode === 'single' && onlyLeg === null ? (dirA === 'long' ? 'buy' : 'sell') : 'cyan'}
            className="w-full"
            disabled={!canConfirm || !canTrade}
            onConfirm={onConfirm}
            onBlockedPress={onBlockedPress}
            title={
              mode === 'pair' && onlyLeg === null && !isSpread
                ? t('pairTicket.boros.atomicHint')
                : undefined
            }
          >
            {execute.isPending
              ? t('common.sending')
              : closeOnlyLeg !== null
                ? [rowA, rowB][closeOnlyLeg]?.paused
                  ? t('pairTicket.boros.marketPaused')
                  : isSpread
                    ? t('pairTicket.boros.closeOnlyMarket')
                    : t('pairTicket.boros.closeOnlyLeg', { letter: legLetter(closeOnlyLeg) })
                : pinned && sizeStr.trim() === '' && onlyLeg === null
                  ? t('errors.enterSize')
                : (
                    <>
                      {onlyLeg !== null
                        ? t('pairTicket.boros.confirmComplete', { letter: legLetter(onlyLeg) })
                        : isSpread
                          ? t('pairTicket.boros.confirmOne')
                          : mode === 'single'
                          ? t('pairTicket.boros.confirmOne')
                          : t('pairTicket.boros.confirmTwo')}
                      <ChevronRight size={14} aria-hidden />
                    </>
                  )}
          </HoldToConfirmButton>
          )}
          {/* Every market this will touch, NAMED before anything is sent —
              the names are the part the button cannot show. It already says
              how many orders go out ("2 Boros market orders"), so the prose
              that repeated that is gone; the atomicity rule keeps its meaning
              on hover, where it is there for whoever wants it. */}
        </>
      )}
      </div>
    </div>
  );
}

function SlipInput({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-[10.5px] text-ink-500">
        {label}
      </label>
      <input
        id={id}
        className="input num"
        inputMode="decimal"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}
