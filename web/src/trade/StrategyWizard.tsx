/**
 * Guided open-a-strategy wizard: one modal, up to three steps, one full strategy.
 *
 *   Step 1 — lock the rate   (both Boros legs, one atomic batch)
 *   Step 2 — hedge the perps (both CrossEx legs)
 *   Step 3 — optional short for the Boros margin, on a coin-collateral market
 *   Done   — one result card, then the Positions page
 *
 * The four legs were always opened as exactly these two executions; the wizard
 * exists to SAY so. Two side-by-side card buttons styled primary/secondary read
 * as "pick one" — the universal idiom for alternatives — when the truth is
 * "both, in this order". A numbered surface that advances is the only shape
 * that states an ordered conjunction.
 *
 * The tickets themselves are the SAME components the manual drawer mounts,
 * armed through the same TradeFlow prefill channel — the wizard owns sequence
 * and framing, never execution. Both stay mounted once seen (TradeRail's own
 * rule): step 1's fill report and a mid-flight execution must survive the step
 * switch, because a buried live directional exposure is precisely the failure
 * this surface exists to prevent.
 *
 * Progress is never trusted from memory alone: closing after step 1 is safe
 * because the Positions page derives "rate locked, unhedged" from live legs
 * (the asset card's missing-perp cue) and re-enters here at step 2.
 */
import { Check, ChevronRight } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { BorosLegFill, BorosPairResult, BorosPairSimulation, BorosSimulatedLeg } from '../api/types';
import { useBorosPairContext } from '../api/queries';
import { Modal } from '../components/Modal';
import { StepStrip } from '../components/StepStrip';
import { isUsdCollateral } from '../lib/boros';
import { prettyVenue, sig, sigGrouped } from '../lib/fmt';
import { useActiveWallet } from '../panels/trackedAddress';
import { BorosPairTicket } from './BorosPairTicket';
import { PairResultReport, legSubmitted, marketName } from './BorosPairBits';
import { PairTicket, type PairTicketFixed } from './PairTicket';
import { type FinishedRun, joinFinished, leftAfter, type LegsLeft, nextSizeOf, type RunLeg, sameQty } from './runOutcome';
import { useTradeFlow, type StrategyWizardIntent, type TradeFlowApi } from './TradeFlow';
import { useHedgeRun } from './useHedgeRun';
import { type HedgeEnd, type LockedRate, WizardEnd, type WizardEndStage, WizardResult } from './WizardResult';

export function StrategyWizard() {
  const flow = useTradeFlow();
  const w = flow.wizard;
  if (!w) return null;
  // Keyed per intent: a different strategy is a different wizard, never a
  // form-swap under the user's hands — the exact disorientation the old
  // always-on rail produced.
  return (
    <WizardBody
      // `initialStep` is part of the identity: a FRESH open and a RESUME of
      // the same coin/venues/maturity are different flows (one mounts the
      // Boros ticket, one must not), and sharing a key would carry one's
      // state into the other instead of remounting.
      key={`${w.base}|${w.borosLongVenue}|${w.borosShortVenue}|${w.maturity ?? ''}|${w.initialStep ?? 1}|${w.sizeUp?.marketIds.join(',') ?? ''}`}
      w={w}
      flow={flow}
    />
  );
}

type Step = 1 | 2;

/**
 * One leg slot of the wizard's step-1 book. `size` is SIGNED — +long / −short,
 * in the executed market's collateral — so a close (which always carries the
 * direction opposing the position) subtracts on its own, with no intent flag.
 */
type SlotFill = {
  size: number;
  marketId: number;
  execApr: number | null;
  /** The account's position in this market BEFORE the session's first fill
   * (from the server's pre-trade estimate), or null when no estimate has
   * named it. With it, `size` is the exposure this session is responsible
   * for; without it, the signed sum of fills. */
  baseline: number | null;
  marginPerUnit: number | null;
};

/**
 * What step 1 has actually put on, folded across EVERY accepted execution —
 * the pair fill, its retries, its completions, single-leg orders, and closes.
 *
 * The old shape was a single `BorosPairResult` gated on `unhedgedSize > 0`,
 * and every non-clean path broke it: a both-legs-zero fill reported
 * unhedgedSize 0 and read as "Rate locked ✓"; a completion's merge kept the
 * stale hedgedSize; a pair-shaped retry REPLACED the aggregate; a single-leg
 * or close execution read as a pair lock. A cumulative signed book has none of
 * those cases — every execution is the same fold.
 *
 * This is the wizard's session-relative view only. Account truth lives on the
 * Positions page (see the header comment); in particular a §6A cancel-and-close
 * fired from a ticket blocker bypasses `onExecuted` and is invisible here.
 */
type StepOneBook = {
  a: SlotFill;
  b: SlotFill;
  spread: SlotFill;
  /** The unit every `size` is in, from the ticket that traded. */
  collateral: string;
  /** Display only (spread attribution) — never a source of leg identity:
   * a not-submitted leg's sentinel carries a HARDCODED direction (orders.ts). */
  lastResult: BorosPairResult | null;
  /** True when the whole book is one clean pair execution — the only case
   * where that execution's realisedSpreadApr describes the book. */
  soleClean: boolean;
  fee: number | null;
  /** What step 1 asked to put on, across its executions, in `collateral` —
   * the "of" in "Boros filled 3.2 of 5 ETH". */
  asked: number;
  counted: readonly string[];
};

const EMPTY_SLOT: SlotFill = { size: 0, marketId: 0, execApr: null, baseline: null, marginPerUnit: null };
export const EMPTY_BOOK: StepOneBook = {
  a: EMPTY_SLOT,
  b: EMPTY_SLOT,
  spread: EMPTY_SLOT,
  collateral: '',
  lastResult: null,
  soleClean: false,
  fee: null,
  asked: 0,
  counted: [],
};

type BorosExecution = {
  result: BorosPairResult;
  collateral: string;
  estimate?: BorosPairSimulation | null;
  fee?: number | null;
  orderIds?: readonly string[];
};


type QuotedLeg = Partial<Pick<BorosSimulatedLeg, 'marginRequired' | 'sizing'>>;

const marginPerUnitOf = (quote: QuotedLeg | null): number | null => {
  const margin = quote?.marginRequired;
  const resulting = Math.abs(quote?.sizing?.resultingSize ?? 0);
  return typeof margin === 'number' && Number.isFinite(margin) && margin >= 0 && resulting > EPS ? margin / resulting : null;
};

const foldLeg = (slot: SlotFill, leg: BorosLegFill, quote: QuotedLeg | null): SlotFill => {
  if (!legSubmitted(leg)) return slot;
  const sizing = quote?.sizing ?? null;
  const marginPerUnit = marginPerUnitOf(quote) ?? slot.marginPerUnit;
  // The venue's own defence: never trust the raw sign of filledSize.
  const signedFill = (leg.direction === 'long' ? 1 : -1) * Math.abs(leg.filledSize);
  const execApr = leg.execApr ?? slot.execApr;
  /**
   * ⚠ A fill that REDUCES a position the account already held is not new
   * exposure, and must not be hedged as if it were. The server's pre-trade
   * estimate says what the account held; the exposure this session owns is
   * the part of the position now beyond what was there when it started —
   * all of it once the sign flipped, none while it only shrank.
   */
  if (sizing && Number.isFinite(sizing.currentSize)) {
    const baseline = slot.baseline ?? sizing.currentSize;
    const after = sizing.currentSize + signedFill;
    const sameSide = baseline !== 0 && Math.sign(after) === Math.sign(baseline);
    const owned = sameSide ? Math.sign(after) * Math.max(0, Math.abs(after) - Math.abs(baseline)) : after;
    return { size: owned, marketId: leg.marketId, execApr, baseline, marginPerUnit };
  }
  return { size: slot.size + signedFill, marketId: leg.marketId, execApr, baseline: slot.baseline, marginPerUnit };
};

/** Fills round-trip 18-decimal venue values through float64, so exact-zero
 * comparisons on the folded book can be off by ~1e-11 forever. */
const EPS = 1e-9;

/**
 * The book, read out: total exposure, the part that cancels (hedged) and the
 * part that does not (residual). Same-signed slots — a deliberate single-leg
 * lock, say — have hedged 0 and read as all-residual, which is exactly what
 * they are.
 */
function readBook(book: StepOneBook) {
  const spreadSize = Math.abs(book.spread.size);
  const exposure = Math.abs(book.a.size) + Math.abs(book.b.size) + spreadSize;
  const residualSize = Math.abs(book.a.size + book.b.size);
  const hedged = (exposure - spreadSize - residualSize) / 2 + spreadSize;
  return { exposure, residualSize, hedged };
}

/**
 * The perp hedge step 2 sends, from what step 1 actually FILLED — the book's
 * hedged size — never from what was asked: a short fill hedged at the intended
 * size is a new directional position wearing a hedge's name.
 *
 * ⚠ What `hedged` MEANS is a property of the market that traded. It is in the
 * executed market's COLLATERAL, so that collateral — captured from the ticket
 * that traded — is the only safe discriminator. A USD collateral is a dollar
 * notional; a coin collateral (ETH, BTC: the coin itself) is a coin quantity,
 * sent as `qty` with no price needed. Null when there is nothing to hedge, or
 * a coin collateral that is not this coin (no honest conversion).
 */
function hedgeFromBook(book: StepOneBook, hedged: number, base: string): { sizeUnit: 'base' | 'usd'; size: number } | null {
  if (!(hedged > EPS)) return null;
  if (isUsdCollateral(book.collateral)) return { sizeUnit: 'usd', size: hedged };
  if (book.collateral.toUpperCase() === base.toUpperCase()) return { sizeUnit: 'base', size: hedged };
  return null;
}

export function bookAfter(prev: StepOneBook, { result, collateral, estimate, fee, orderIds = [] }: BorosExecution): StepOneBook {
  if (orderIds.some((id) => prev.counted.includes(id))) return prev;
  /**
   * ⚠ Reset before folding when the legs stopped being the same book.
   *
   * The ticket's selects stay editable inside the wizard, so the user can
   * repick both legs to a different cohort — a different market, possibly
   * a different COLLATERAL — and execute. Summing ETH into a USDT book
   * would produce a hedged size in no unit at all, so a submitted leg
   * whose market differs from the slot's recorded one (or a collateral
   * change) starts the book over from this execution alone.
   */
  const isSpread = result.legs.length === 1;
  const slots = isSpread ? [prev.spread] : [prev.a, prev.b];
  const otherKind = isSpread ? [prev.a, prev.b] : [prev.spread];
  const marketChanged =
    result.legs.some((leg, i) => legSubmitted(leg) && slots[i] && slots[i].marketId !== 0 && slots[i].marketId !== leg.marketId) ||
    otherKind.some((slot) => slot.marketId !== 0);
  const collateralChanged =
    prev.collateral !== '' && collateral !== '' && prev.collateral !== collateral;
  const base = marketChanged || collateralChanged ? EMPTY_BOOK : prev;
  const wasEmpty = [base.a, base.b, base.spread].every((slot) => Math.abs(slot.size) <= EPS);
  const fold = (slot: SlotFill, i: number) =>
    result.legs[i] ? foldLeg(slot, result.legs[i], estimate?.legs[i] ?? null) : slot;
  const next = {
    a: isSpread ? base.a : fold(base.a, 0),
    b: isSpread ? base.b : fold(base.b, 1),
    spread: isSpread ? fold(base.spread, 0) : base.spread,
    collateral: collateral || base.collateral,
    lastResult: result,
    soleClean: wasEmpty && result.allLegsSubmitted && !result.partial,
    fee: fee ?? null,
    counted: [...prev.counted, ...orderIds],
  };
  // This execution asked for each leg's fill plus its shortfall; on top of
  // what the book already hedged (a completion or retry tops it up).
  const askedNow = Math.max(0, ...result.legs.filter(legSubmitted).map((l) => Math.abs(l.filledSize) + Math.abs(l.shortfallSize)));
  const asked = Math.max(readBook(base).hedged + askedNow, readBook({ ...next, asked: 0 }).hedged);
  return { ...next, asked };
}

export function marginOfOpen(book: StepOneBook, coin: string): number | null {
  if (book.collateral.toUpperCase() !== coin.toUpperCase()) return null;
  const slots = [book.a, book.b, book.spread].filter((slot) => Math.abs(slot.size) > EPS);
  if (slots.length === 0) return null;
  let sum = 0;
  for (const slot of slots) {
    if (slot.marginPerUnit === null) return null;
    sum += Math.abs(slot.size) * slot.marginPerUnit;
  }
  return sum;
}

function WizardBody({
  w,
  flow,
}: {
  w: StrategyWizardIntent;
  flow: TradeFlowApi;
}) {
  const { t } = useTranslation();
  const resuming = (w.initialStep ?? 1) === 2;
  const [step, setStep] = useState<Step>(w.initialStep ?? 1);
  /** Everything step 1 has executed, as one signed book — see StepOneBook. */
  const [book, setBook] = useState<StepOneBook>(EMPTY_BOOK);
  /** Mirrors TradeRail's borosSeen: a visited step stays mounted, hidden. */
  const [perpSeen, setPerpSeen] = useState(w.initialStep === 2);
  const [hedgeRun, setHedgeRun] = useState<'form' | 'running' | 'ended'>('form');
  const [left, setLeft] = useState<LegsLeft | null>(null);
  const [perpFilled, setPerpFilled] = useState<LegsLeft>({ LONG: 0, SHORT: 0 });
  const [retry, setRetry] = useState<{ n: number; size: number } | null>(null);
  const [sendingHedge, setSendingHedge] = useState(false);
  /** Two-click close while leaving would strand a naked rate position. */
  const [leaveArmed, setLeaveArmed] = useState(false);
  /** A Boros execution is in flight — the modal must not be closable: the
   * response (and a partial fill's remediation) dies with the ticket. */
  const [executing, setExecuting] = useState(false);
  const [finishedRuns, setFinishedRuns] = useState<FinishedRun[]>([]);
  const [endStage, setEndStage] = useState<WizardEndStage>('loading');
  const marginHedge = useHedgeRun();
  const { address } = useActiveWallet();
  const pairContext = useBorosPairContext(address, false);

  const { prefillBorosOpen, closeWizard } = flow;

  // Arm step 1 the moment the wizard opens. Deliberately once per wizard
  // identity — the body is keyed on it — so ticket edits are never fought by
  // a re-arm. Step 2 takes no prefill: it reads the book (or, on a resume, the
  // position) straight from this component — see `hedge` below.
  useEffect(() => {
    if (resuming) return;
    prefillBorosOpen({
      base: w.base,
      longVenue: w.borosLongVenue,
      shortVenue: w.borosShortVenue,
      maturity: w.maturity,
      size: w.notionalUsd,
      sizeBase: w.sizeBase,
      marketIds: w.sizeUp?.marketIds,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const hedgePlan = useMemo(
    () => ({ base: w.base, longVenue: w.crossexLongVenue, shortVenue: w.crossexShortVenue }),
    [w.base, w.crossexLongVenue, w.crossexShortVenue],
  );

  const recordExecution = (
    result: BorosPairResult,
    collateral: string,
    estimate?: BorosPairSimulation | null,
    fee?: number | null,
    sent?: { orderIds: string[]; replayed: boolean },
  ) => setBook((prev) => bookAfter(prev, { result, collateral, estimate, fee, orderIds: sent?.orderIds }));

  const { exposure, residualSize, hedged } = readBook(book);
  const stepOneDone = hedged > EPS && residualSize <= EPS * Math.max(1, exposure);
  const lopsided = !stepOneDone && hedged > EPS;
  const oneSided = !stepOneDone && hedged <= EPS && exposure > EPS;

  /**
   * Step 2's hedge — coin, venues, size — read from step 1's own state every
   * render, never from a prefill, a default or another ticket: so step 2
   * always shows and sends exactly what step 1 did. The perp ticket shows it
   * read-only; changing any of it means going back. On a resume there is no
   * step 1 here: the Boros position the wizard was opened on sizes it.
   */
  const fromBook = resuming ? null : hedgeFromBook(book, hedged, w.base);
  const hedgeSize = resuming
    ? w.sizeBase !== undefined && w.sizeBase > 0
      ? { sizeUnit: 'base' as const, size: w.sizeBase }
      : w.notionalUsd !== undefined
        ? { sizeUnit: 'usd' as const, size: w.notionalUsd }
        : null
    : fromBook;
  const qty = (n: number) => `${sigGrouped(n)} ${book.collateral}`;
  const partFill = !resuming && book.lastResult?.partial === true && book.asked > hedged + EPS;
  const sizeText = (n: number) => `${sigGrouped(n)} ${hedgeSize?.sizeUnit === 'base' ? w.base : 'USDT'}`;
  const hedgeTotal = hedgeSize?.size ?? 0;
  const hedgeDone = left !== null && left.LONG === 0 && left.SHORT === 0;
  const hedgeShort = hedgeRun === 'ended' && !hedgeDone;
  const nothingHedged = left === null || (left.LONG === hedgeTotal && left.SHORT === hedgeTotal);
  const shortText =
    left === null || nothingHedged
      ? t('trade.wizard.leaveWarning')
      : sameQty(left.LONG, left.SHORT)
        ? t('trade.wizard.leaveShort', { done: sizeText(hedgeTotal - left.LONG), size: sizeText(hedgeTotal) })
        : left.LONG > 0 && left.SHORT > 0
          ? t('trade.wizard.leaveShortLegs', { long: sizeText(left.LONG), short: sizeText(left.SHORT) })
          : t('trade.wizard.leaveShortOne', {
              size: sizeText(left.LONG + left.SHORT),
              side: t(left.LONG > 0 ? 'common.longAction' : 'common.shortAction').toLowerCase(),
            });
  const hedgeNote = left !== null && retry && !nothingHedged
    ? sameQty(left.LONG, left.SHORT)
      ? t('trade.wizard.hedgeRestNote', { done: sizeText(hedgeTotal - left.LONG), size: sizeText(hedgeTotal), rest: sizeText(retry.size) })
      : shortText
    : resuming
    ? t('trade.wizard.hedgeResume')
    : fromBook
      ? partFill
        ? t('trade.wizard.hedgePartial', { filled: qty(hedged), asked: qty(book.asked) })
        : t('trade.wizard.hedgeFull', { filled: qty(hedged) })
      : null;
  const fixed: PairTicketFixed | null = hedgeSize
    ? {
        base: w.base,
        longVenue: w.crossexLongVenue,
        shortVenue: w.crossexShortVenue,
        sizeUnit: hedgeSize.sizeUnit,
        size: retry?.size ?? hedgeSize.size,
        note: hedgeNote,
        canChange: !resuming && !stepOneDone && left === null,
        groupBefore: w.sizeUp
          ? sameQty(perpFilled.LONG, perpFilled.SHORT)
            ? w.sizeUp.groupSize + perpFilled.LONG
            : null
          : undefined,
      }
    : null;

  const runNo = retry?.n ?? 0;
  const endHedgeRun = (legs: RunLeg[], finished: FinishedRun) => {
    setFinishedRuns((prev) => [...prev.slice(0, runNo), finished]);
    if (finishedRuns.length > runNo) return;
    setLeft((prev) => leftAfter(prev ?? { LONG: hedgeTotal, SHORT: hedgeTotal }, hedgeTotal, retry?.size ?? hedgeTotal, legs));
    const filledOn = (side: RunLeg['side']) => legs.filter((leg) => leg.side === side).reduce((sum, leg) => sum + leg.filled, 0);
    setPerpFilled((prev) => ({ LONG: prev.LONG + filledOn('LONG'), SHORT: prev.SHORT + filledOn('SHORT') }));
    setHedgeRun('ended');
  };
  const restSize = hedgeShort && left !== null ? nextSizeOf(left) : 0;
  const hedgeTheRest = () => {
    setRetry({ n: (retry?.n ?? 0) + 1, size: restSize });
    setLeaveArmed(false);
    setHedgeRun('form');
  };

  // Both buttons that lead here need a filled, hedged size; and not while a
  // Boros order is in flight, whose answer would move the book under step 2.
  const continueToHedge = () => {
    if (executing || !(hedged > EPS)) return;
    setPerpSeen(true);
    setStep(2);
  };

  /**
   * Is there a rate leg on with no hedge against it?
   *
   * Either because this wizard put exposure on (any nonzero side of the book —
   * a one-sided fill counts, and a book closed back to zero through the wizard
   * stops counting), or because it was OPENED on one — a resume starts at
   * step 2 precisely because the Boros legs already exist and are unhedged.
   */
  const unhedgedRateOn = exposure > EPS || resuming;

  const requestClose = () => {
    // Rate locked but not hedged = naked directional exposure. Leaving is
    // always allowed (Positions derives the resume point), but never silently
    // — and never by momentum: once the warning is up, further Escape presses
    // and backdrop clicks do nothing, because a held key's auto-repeat or a
    // double-click would otherwise arm and close in one perceived gesture.
    // Only the banner's explicit Leave button closes from here.
    if (unhedgedRateOn && !hedgeDone && hedgeRun !== 'running') {
      setLeaveArmed(true);
      return;
    }
    closeWizard();
  };

  /**
   * Venue pair for the subtitle, from whichever side is known.
   *
   * A resume is opened from a position whose venues come off its LEGS, and a
   * lopsided book can be missing one side entirely — so neither name is
   * assumed present, and a missing one is dropped rather than printed as an
   * empty gap between separators.
   */
  const venuePair = [
    w.borosLongVenue ? t('trade.wizard.venueLong', { venue: prettyVenue(w.borosLongVenue) }) : null,
    w.borosShortVenue ? t('trade.wizard.venueShort', { venue: prettyVenue(w.borosShortVenue) }) : null,
  ]
    .filter((p): p is string => p !== null)
    .join(' / ');
  const ended = hedgeDone && hedgeRun === 'ended';
  const sizeUpCollateral = w.sizeUp
    ? [...(pairContext.data?.markets ?? []), ...(pairContext.data?.spreadMarkets ?? [])].find((m) => m.marketId === w.sizeUp?.marketIds[0])?.collateral
    : undefined;
  const coinCollateral =
    book.collateral !== ''
      ? book.collateral.toUpperCase() === w.base.toUpperCase()
      : w.sizeUp
        ? sizeUpCollateral?.toUpperCase() === w.base.toUpperCase()
        : w.sizeBase !== undefined;
  const stepThree = !resuming && coinCollateral;
  const threeSteps = stepThree && !(ended && endStage === 'none');
  const finished = joinFinished(finishedRuns);
  const shortSymbol = finished.legs.find((leg) => leg.side === 'SHORT')?.symbol ?? null;
  const realised = book.soleClean ? (book.lastResult?.realisedSpreadApr ?? null) : null;
  const rate: LockedRate | null = !resuming && realised !== null ? { apr: realised, size: hedged, unit: book.collateral } : null;
  const plainEnd: HedgeEnd = resuming && hedgeSize?.sizeUnit === 'base' ? { kind: 'reason', reason: 'notOffered' } : { kind: 'none' };
  const steps = (
    <WizardSteps
      step={step}
      locked={stepOneDone}
      hedged={hedgeDone}
      third={threeSteps ? { done: marginHedge.result.status === 'filled', active: ended && (endStage === 'loading' || endStage === 'ask') } : null}
    />
  );

  const title = (
    <span className="flex flex-col gap-1">
      {/* A resume is FINISHING a position that already exists — calling that
          "Open this strategy" tells the user they are starting something they
          are half-way through. */}
      <span>{w.sizeUp ? t('trade.wizard.sizeUpTitle') : resuming ? t('trade.wizard.finishTitle') : t('trade.wizard.openTitle')}</span>
      <span className="num text-[12px] font-normal leading-4 text-ink-400">
        {w.base}
        {venuePair && ` · ${venuePair}`}
      </span>
    </span>
  );

  return (
    // The Boros P2P offer dialog: the form, then a 460px summary column
    // beside it, so the confirm button and the spread it confirms read at
    // once. Capped to the viewport so a narrow window still stacks.
    <Modal
      title={title}
      aside={threeSteps ? undefined : steps}
      roomy
      locked={executing || sendingHedge}
      onClose={requestClose}
      widthClass="w-[1000px] max-w-[calc(100vw-32px)]"
    >
      <div className="flex flex-col gap-6">
        {threeSteps && steps}
        {ended &&
          (stepThree ? (
            <WizardEnd
              coin={w.base}
              shortSymbol={shortSymbol}
              margin={marginOfOpen(book, w.base)}
              finished={finished}
              rate={rate}
              run={marginHedge}
              onExit={closeWizard}
              onStage={setEndStage}
            />
          ) : (
            <WizardResult coin={w.base} finished={finished} rate={rate} hedge={plainEnd} onExit={closeWizard} />
          ))}
        {(hedgeShort || (leaveArmed && hedgeRun === 'form')) && (
          <div className="wiz-alert flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <span>
              {shortText}
            </span>
            <span className="flex shrink-0 gap-2">
              <button type="button" className="btn" onClick={closeWizard}>
                {t('trade.wizard.leave')}
              </button>
              {!hedgeShort && (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setLeaveArmed(false)}
                >
                  {t('trade.wizard.stay')}
                </button>
              )}
            </span>
          </div>
        )}

        {/* --- Step 1: the Boros rate legs. Not mounted at all on a resume
            (initialStep 2): those rate legs already exist as a position, and
            an idle ticket for them would only poll a quote nobody wants. --- */}
        {!resuming && !ended && (
        <div hidden={step !== 1}>
          {/**
           * ⚠ A SUCCEEDED step is a receipt, not a form — and "succeeded"
           * means the BOOK is clean (hedged > 0, residual 0), never a
           * property of the last result alone. A both-legs-zero fill reports
           * unhedgedSize 0 and used to render this receipt for a trade where
           * nothing filled; the book stays empty there and the live ticket —
           * with its real failure report and working Retry — stays up.
           *
           * The ticket is replaced (not just covered) once done: leaving it
           * mounted put TWO live CTAs in the modal at once, so the same pair
           * could be fired a second time by a user the wizard had just told
           * the rate was locked.
           */}
          {stepOneDone ? (
            <div className="mx-auto flex w-full max-w-[560px] flex-col gap-4">
              <StepOneReceipt book={book} hedged={hedged} />
              <button type="button" className="btn btn-primary w-full" disabled={executing} onClick={continueToHedge}>
                {t('trade.wizard.rateLocked')}
                <Check size={14} aria-hidden />
                {t('trade.wizard.hedgeSuffix')}
                <ChevronRight size={14} aria-hidden />
              </button>
            </div>
          ) : (
            <>
              <BorosPairTicket
                twoColumn
                guided
                hedge={hedgePlan}
                active={step === 1}
                onBusyChange={setExecuting}
                onExecuted={recordExecution}
                sizeLabel={w.sizeUp ? t('pairTicket.boros.sizeToAdd') : undefined}
              />
              {lopsided && (
                <div className="mt-4 flex flex-col gap-2 lg:ml-auto lg:w-[460px]">
                  <p className="wiz-alert">
                    {/* Deliberately does not say "the report above": that
                        report can be dismissed, and copy pointing at something
                        no longer on screen reads as a bug. The fact that
                        survives either way is what continuing would cost. */}
                    {t('trade.wizard.lopsided', {
                      size: `${sig(residualSize)}${book.collateral ? ` ${book.collateral}` : ''}`,
                    })}
                  </p>
                  <button type="button" className="btn btn-primary w-full" disabled={executing} onClick={continueToHedge}>
                    {t('trade.wizard.continueAnyway')}
                    <ChevronRight size={14} aria-hidden />
                  </button>
                </div>
              )}
              {oneSided && (
                /* Sometimes deliberate (the ticket's Single mode), so this
                   describes the position, not a failure — and offers no
                   Continue: with no shared size there is nothing to hedge,
                   and arming the intent size here was exactly the bug where
                   a one-leg book got a full-size "hedge". */
                <p className="wiz-alert mt-4 lg:ml-auto lg:w-[460px]">
                  {t('trade.wizard.oneSided')}
                </p>
              )}
            </>
          )}
        </div>
        )}

        {/* --- Step 2: the CrossEx perp hedge ----------------------------- */}
        {(step === 2 || perpSeen) && (
          <div hidden={step !== 2 || ended}>
            {/* After Execute the ticket turns into the hedge's run, and
                its confirmation is the wizard's last screen. With no hedge
                to send (a coin collateral that is not this coin) it says so
                instead of guessing a size. */}
            {fixed ? (
              <PairTicket
                key={retry?.n ?? 0}
                twoColumn
                fixed={fixed}
                onBusyChange={setSendingHedge}
                onExecuted={() => setHedgeRun('running')}
                onRunEnded={endHedgeRun}
                onExit={closeWizard}
                runNext={
                  restSize > 0 ? (
                    <button type="button" className="btn btn-primary w-full" onClick={hedgeTheRest}>
                      {t('trade.wizard.hedgeRest', { size: sizeText(restSize) })}
                    </button>
                  ) : undefined
                }
              />
            ) : (
              <p className="wiz-alert" role="alert">
                {t('trade.wizard.noHedgeSize', { collateral: book.collateral, coin: w.base })}
              </p>
            )}
            {step === 2 && !resuming && hedgeRun === 'form' && left === null && !sendingHedge && (
              <button
                type="button"
                className="mt-4 text-[12px] text-ink-300 transition-colors hover:text-ink-50"
                onClick={() => setStep(1)}
              >
                {t('trade.wizard.back')}
              </button>
            )}
          </div>
        )}

      </div>
    </Modal>
  );
}

/**
 * Step 1, done: what was traded, not a form that can be traded again.
 *
 * Reuses the ticket's own report so the numbers and their wording are the same
 * ones the ticket would have shown — a receipt that paraphrased the fill would
 * be a second source of truth about money. It renders the BOOK (the fold of
 * every execution), synthesized as a clean result: only reachable when the
 * book is clean, so the report shows no Complete/Retry, and `onDismiss` is
 * omitted because the report IS this step now.
 *
 * ⚠ Leg identity comes from the book's slots, never from any raw result: a
 * not-submitted leg's sentinel carries a HARDCODED direction (orders.ts), and
 * after a completion the "last result" describes only the top-up.
 */
function StepOneReceipt({ book, hedged }: { book: StepOneBook; hedged: number }) {
  const { address } = useActiveWallet();
  const context = useBorosPairContext(address, false);
  const legName = (id: number): string | null => {
    const row = [...(context.data?.markets ?? []), ...(context.data?.spreadMarkets ?? [])].find((m) => m.marketId === id);
    return row ? marketName(row) : null;
  };
  const synthLeg = (slot: SlotFill): BorosLegFill => ({
    marketId: slot.marketId,
    direction: slot.size > 0 ? 'long' : 'short',
    filledSize: Math.abs(slot.size),
    shortfallSize: 0,
    execApr: slot.execApr,
    feeSize: null,
    failure: null,
  });
  const result: BorosPairResult = {
    legs: book.spread.marketId !== 0 ? [synthLeg(book.spread)] : [synthLeg(book.a), synthLeg(book.b)],
    allLegsSubmitted: true,
    hedgedSize: hedged,
    unhedgedSize: 0,
    unhedgedLeg: null,
    // Attributable only when the whole book is one clean execution; a spread
    // stitched across a partial and its top-up would mislabel money.
    realisedSpreadApr: book.soleClean ? (book.lastResult?.realisedSpreadApr ?? null) : null,
    partial: false,
    // The book only holds accepted fills, so something filled by construction.
    filledNothing: false,
  };
  return (
    <PairResultReport
      result={result}
      collateral={book.collateral}
      legName={legName}
      fee={book.soleClean ? book.fee : null}
      onComplete={() => {}}
      onRetry={() => {}}
    />
  );
}

/** 1 ── 2 ── ✓, with the active step lit and finished steps checked. */
function WizardSteps({
  step,
  locked,
  hedged,
  third,
}: {
  step: Step;
  locked: boolean;
  hedged: boolean;
  third: { done: boolean; active: boolean } | null;
}) {
  const { t } = useTranslation();
  // The current step's venue stays loud: two traders took step 1's Gate and
  // Hyperliquid markets for perps.
  return (
    <StepStrip
      items={[
        { label: t('trade.wizard.lockRate'), sub: t('trade.wizard.onVenue', { venue: 'Boros' }), done: locked || step === 2, active: step === 1 },
        { label: t('trade.wizard.hedgePerps'), sub: t('trade.wizard.onVenue', { venue: 'Gate CrossEx' }), done: hedged, active: step === 2 && !hedged },
        ...(third ? [{ label: t('trade.hedge.step.name'), sub: t('trade.hedge.step.optional'), done: third.done, active: third.active }] : []),
      ]}
    />
  );
}
