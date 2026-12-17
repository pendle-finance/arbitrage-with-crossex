/**
 * Close-position dialog for a position row: one close size (pre-filled with
 * the maximum and validated against the live position), a live preview of the
 * reduce-only IOC marketable-limit close, and the slippage band below it.
 * "Close now" is inline hold-to-confirm.
 *
 * Centred rather than anchored to its trigger. It used to position itself
 * below-right of the button, with clamping, scroll re-anchoring and a
 * ResizeObserver to survive a dialog that grows as its preview loads — all of
 * which existed to keep an anchored panel on screen. Closing one leg and
 * closing the whole pair are the same decision at different sizes, so they now
 * share one surface, and the anchoring machinery is gone with it.
 */
import { useQueryClient } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { qk, useSymbolDetail } from '../api/queries';
import type { ActionInput, CrossexPosition } from '../api/types';
import { Modal } from '../components/Modal';
import { LegTile } from '../components/PairPicker';
import { SegmentedToggle } from '../components/SegmentedToggle';
import { SignedNumber } from '../components/SignedNumber';
import { SideChip } from '../components/VenueChip';
import { localizeServerText } from '../i18n/serverMessages';
import { fieldValue, fmtUsd, parseSymbol, prettyVenue, qtyGrouped, sig, sigGrouped } from '../lib/fmt';
import { sizeUnitForBase } from '../lib/boros';
import { HEDGE_DEAL_PREFIXES } from '../panels/assets/collateralHedge';
import type { DealOpts } from './deal';
import { EstimateHeadline } from './EstimateHeadline';
import { ExecuteControl } from './ExecuteControl';
import { MakerSettings, REPEG_DEFAULT_BP } from './MakerSettings';
import { AffixedInput, EstimateCard, EstimateRow, fillSlippageUsd, SlippageLine } from './PairTicketBits';
import { feeAmount, feeKind, PreviewFallback, ViolationList } from './previewBits';
import { BookToggle, fmtTradeCost, OneLegBook, PlanLine } from './TicketEstimateBits';
import { FieldLabel } from './SymbolCombobox';
import { RunPanel, type RunRef } from './RunPanel';
import { TwapArea, useTwapDefault, useTwapInput } from './TwapArea';
import { usePreviewDebounced } from './usePreview';
import { useTakerAfter, useTwapTakerAfter } from './useTwapTakerAfter';

interface Props {
  position: CrossexPosition;
  /** Size THIS strategy owns, when the venue position is shared with another
   * one. It caps the close and pre-fills the box, so the default never takes
   * size out of the position that shares the leg. */
  attributedQty?: number;
  /**
   * How much this close took off the venue, fired once the deal is accepted.
   *
   * ⚠ ACCEPTED, NOT FILLED. `onExecuted` runs on the 202, and this is a
   * reduce-only IOC that can come back short. The caller uses it to shrink a
   * claim, so the error is one-directional: a short fill leaves the card
   * claiming LESS than it holds, and the difference surfaces as size no
   * position claims — visible, and re-assignable in one click. The reverse
   * (which is what happens with no callback at all) is a card silently
   * claiming size it already sold, taken out of whoever shares the leg.
   */
  onClosed?: (qty: number) => void;
  /**
   * This leg is one side of a hedge, so closing it leaves the other side naked.
   *
   * A delta-neutral pair earns because the two floating legs cancel; close one
   * and what remains is a directional funding bet the user did not choose to
   * put on. The card-level "Close perp pair" says what it does by its name —
   * this row-level control did not, and said nothing about the consequence.
   */
  hedgedSibling?: { venue: string; side: 'LONG' | 'SHORT' } | null;
  hedge?: HedgeClose;
  onDismiss: () => void;
}

export interface HedgeClose {
  size: number;
  price: number;
}

export function ClosePopover({
  position,
  attributedQty,
  onClosed,
  hedgedSibling,
  hedge,
  onDismiss,
}: Props) {
  const { t } = useTranslation();
  /** Once sent, the dialog shows the close's run in its place. */
  const [run, setRun] = useState<RunRef | null>(null);
  const [sendFailed, setSendFailed] = useState<string | null>(null);
  const marketCap = Number(useSymbolDetail(position.symbol).data?.maxMarketSize);
  const wholeQty = Math.abs(Number(position.positionQty));
  // A shared leg: this card owns less than the venue holds.
  const shared =
    attributedQty !== undefined &&
    Number.isFinite(attributedQty) &&
    attributedQty > 0 &&
    attributedQty < wholeQty;
  const [slipStr, setSlipStr] = useState('0.5');
  /**
   * ONE size box, pre-filled with the maximum, exactly as the Boros and pair
   * closes work. The old full/partial toggle made the common case (close it
   * all) a mode rather than a default, and hid the number the other close
   * forms put front and centre — so the same decision looked like two
   * different controls depending on which row you clicked.
   *
   * `null` means untouched: the field shows the max and follows it as the
   * position refreshes, rather than latching a figure the user never typed.
   */
  const [qtyEdited, setQtyEdited] = useState<string | null>(null);
  /**
   * Which unit the size box is in.
   *
   * A close has to be sizeable in DOLLARS because that is the unit the other
   * half of the trade uses: a HYPE position's Boros leg is USDT-collateral and
   * its notional reads $100, so closing "0.63 HYPE" to match it means doing an
   * FX conversion by eye — on the leg where a slip leaves a naked remainder.
   * Follows the same rule as the tickets (ETH/BTC in the coin, everything else
   * in dollars) so one strategy is sized in one unit end to end.
   *
   * The wire format is unchanged: the server's close action takes `qty` only,
   * so a USD figure is converted here, at the mark the dialog already shows.
   */
  const base = parseSymbol(position.symbol).base;
  /**
   * ⚠ A shared leg PREFILLS the box with a base quantity (the size this card
   * owns), so the unit must start as `base` regardless of the coin's default —
   * otherwise 0.63 HYPE would be relabelled as $0.63. The user can switch, and
   * the toggle converts the figure with it.
   */
  const [unit, setUnit] = useState<'base' | 'usd'>(() =>
    shared || hedge ? 'base' : sizeUnitForBase(base),
  );
  /**
   * ⚠ LATCHED at dialog open, not read live. The `position` prop refreshes
   * from the 4s positions poll while the dialog is up, and `effUnit` below is
   * derived from the mark — so a mark that turned empty/zero mid-dialog would
   * silently re-read a typed "$300" as 300 COINS (and a recovering mark would
   * divide typed coins by it), with only the label quietly changing. The
   * conversion price the user was shown when they started typing is the one
   * every read uses until the dialog closes; the preview below still quotes
   * live prices server-side.
   */
  const [mark] = useState(() => Number(position.markPrice));
  const [markHeld] = useState(() => position.markHeldSinceMs !== undefined);
  const markOk = Number.isFinite(mark) && mark > 0 && !markHeld;
  /**
   * ⚠ USD is only a legal unit while there is a mark to convert AT.
   *
   * Gating the toggle on `markOk` was not enough: the DEFAULT is 'usd' for
   * every non-ETH/BTC coin, so a position whose `markPrice` arrives empty,
   * zero or unparseable sat in 'usd' with the toggle hidden — and the
   * conversion fell through to `entered`, sending a DOLLAR figure as a base
   * quantity. A "$50" partial close of HYPE would have sent 50 HYPE. Every
   * read of the unit goes through this, so the box, the validation, the wire
   * value and `onClosed` can never disagree about what the number means.
   */
  const effUnit: 'base' | 'usd' = markOk ? unit : 'base';
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onDismiss();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onDismiss]);

  const posQty = Math.abs(Number(position.positionQty));
  /**
   * The cap, in BASE units.
   *
   * A shared leg's max is what THIS card owns — closing past it eats size
   * belonging to another position. Unshared, the venue position is the limit.
   * A shared venue leg is therefore closed from each position that holds a
   * share of it, one close per position (his call 2026-09-09) — there is no
   * "flatten the whole venue leg" path here.
   */
  const maxQtyBase = hedge ? Math.min(hedge.size, posQty) : shared ? (attributedQty as number) : posQty;
  const ownsPart = shared || hedge !== undefined;
  const slip = Number(slipStr);
  const slipInvalid = !Number.isFinite(slip) || slip <= 0 || slip > 10;
  // The cap in whatever unit the box is currently in — what the "max" hint
  // shows and what the MAX button fills in.
  const maxInUnit = effUnit === 'usd' ? maxQtyBase * mark : maxQtyBase;
  const qtyStr = qtyEdited ?? fieldValue(maxInUnit);
  const entered = Number(qtyStr);
  /**
   * The order is always sent in base units. A USD entry converts at the mark —
   * the same price the preview below quotes — and with no usable mark the USD
   * option is not offered at all, so this cannot silently divide by a stale or
   * zero price.
   */
  const rawQty = effUnit === 'usd' ? entered / mark : entered;
  /**
   * The displayed maximum is `sig()`-rounded to-nearest, so typing the
   * dialog's OWN stated limit ("≤ 151.2019") can convert to a hair above
   * `posQty` — refusing it would reject the very figure the placeholder and
   * the error message name. Sizes within rounding distance are accepted and
   * clamped to the position, so nothing can over-close.
   */
  const qtyNum = Math.min(rawQty, maxQtyBase);
  /**
   * A relative tolerance, as in the Boros close: the field carries the max
   * `sig()`-rounded, so the round-trip of the dialog's own stated maximum
   * lands a hair above it on a large position.
   */
  // The tolerance is at least the rounding the DISPLAY applied: `sig()` keeps
  // 4 dp from 1 and 2 dp from 1,000, so a flat 1e-7 relative slack refused
  // "151.202" typed against a 151.20195 position — the very figure the max
  // hint printed. Converted back to base units when the box is in USD.
  const displayRounding = (() => {
    const shown = [Number(sig(maxInUnit)), Number(qtyGrouped(maxInUnit).replace(/,/g, ''))].filter(Number.isFinite);
    if (shown.length === 0) return 0;
    const slack = Math.max(...shown.map((s) => Math.abs(s - maxInUnit)));
    return effUnit === 'usd' && mark > 0 ? slack / mark : slack;
  })();
  const qtyEps = Math.max(1e-9, maxQtyBase * 1e-7, displayRounding);
  const qtyInvalid =
    qtyStr.trim() === '' ||
    !Number.isFinite(entered) ||
    entered <= 0 ||
    !Number.isFinite(rawQty) ||
    rawQty <= 0 ||
    rawQty > maxQtyBase + qtyEps;
  // Below the cap ⇒ a reduce-only partial; at the cap on an UNSHARED leg it is
  // the whole venue position, which the server closes best by qty-less action.
  const closesEverything = !ownsPart && rawQty >= posQty - qtyEps;

  const action = useMemo<ActionInput | null>(() => {
    if (slipInvalid || qtyInvalid) return null;
    return {
      kind: 'close-position',
      symbol: position.symbol,
      slippagePct: slip,
      ...(closesEverything ? {} : { qty: fieldValue(qtyNum) }),
    };
  }, [slipInvalid, qtyInvalid, position.symbol, slip, closesEverything, qtyNum]);

  const qc = useQueryClient();
  const twapState = useTwapInput();
  const twapOn = !hedge && twapState.on;
  const taker = useTakerAfter();
  const [repegBehindBp, setRepegBehindBp] = useState<DealOpts['repegBehindBp']>(REPEG_DEFAULT_BP);

  const preview = usePreviewDebounced(`close-${position.symbol}`, action ? [action] : null, {
    debounceMs: 300,
    refetchInterval: 3_000,
    twap: twapOn ? twapState.input : undefined,
  });
  const p = preview.previews?.[0];
  const estimating = preview.estimating;
  const twapPreview = preview.data?.twap ?? null;
  const twapWait = useTwapDefault(twapState, hedge ? null : preview.data && preview.data.twapDefault, 'maker', preview.data !== undefined && !preview.isPlaceholderData);
  const twapPlan = twapOn ? (twapPreview?.plan ?? null) : null;
  const sendQty = p && !preview.isPlaceholderData && Number(p.qty) > 0 ? Number(p.qty) : closesEverything ? posQty : qtyNum;
  const capText =
    !twapOn && !qtyInvalid && marketCap > 0 && sendQty > marketCap
      ? t('errors.qtyOverVenueMax', { qty: qtyGrouped(sendQty), typeWord: t('errors.word.market'), max: qtyGrouped(marketCap) })
      : null;

  const takerAfterBad = useTwapTakerAfter(taker, twapOn, twapPlan?.takerAfterSec ?? null, twapState.input);
  const dealOpts = twapOn
    ? { makerLeg: 'auto' as const, repegBehindBp, timeoutSec: taker.sec }
    : undefined;
  const twapStart =
    twapOn && twapPlan
      ? { plan: twapPlan, blocked: twapState.blockedBy(twapPreview) || takerAfterBad || estimating }
      : null;
  const restPrice = p?.fillEstimate?.midPrice ?? (p?.closing ? Number(p.closing.mark) : NaN);
  const decorate = (acts: ActionInput[]): ActionInput[] =>
    restPrice > 0
      ? acts.map((a) => (a.kind === 'close-position' ? { ...a, makerPrice: String(restPrice) } : a))
      : acts;
  const makerFee = p?.fees && restPrice > 0 ? Number(p.qty) * restPrice * p.fees.makerRate : null;

  // Partial closes realize a proportional share of the position's uPnL.
  const liveMark = Number(position.markPrice);
  const upnlToRealize = hedge
    ? p && Number.isFinite(liveMark) && liveMark > 0
      ? Number(p.qty) * (hedge.price - liveMark)
      : null
    : p?.closing
    ? Number(p.closing.upnl) *
      (Number(p.closing.positionQty) !== 0 ? Math.min(1, Number(p.qty) / Math.abs(Number(p.closing.positionQty))) : 1)
    : null;



  /** The tolerance editor — closed until asked for. */
  const [slipOpen, setSlipOpen] = useState(false);
  const [showBook, setShowBook] = useState(false);
  const { exchange } = parseSymbol(position.symbol);
  const heldSide: 'LONG' | 'SHORT' = Number(position.positionQty) < 0 ? 'SHORT' : 'LONG';
  const leftAfter = Math.max(0, (hedge ? posQty : maxQtyBase) - (Number.isFinite(qtyNum) ? qtyNum : 0));
  const hedgeHeld = hedge ? Math.min(hedge.size, posQty) : 0;
  const hedgeWhole = hedge !== undefined && hedgeHeld >= posQty - qtyEps;

  // A centred dialog, not a control anchored to the button that opened it.
  // Closing one leg and closing the pair are the same decision at different
  // sizes, so they get the same surface — and an anchored panel next to a table
  // row competes with the row it is about.
  return (
    <Modal
      title={t('trade.close.titleLeg', {
        venue: prettyVenue(exchange),
        side: t(heldSide === 'LONG' ? 'common.long' : 'common.short'),
      })}
      onClose={onDismiss}
      widthClass="w-[460px]"
    >
      {run ? (
        <div className="p-4">
          <RunPanel run={run} onExit={onDismiss} />
        </div>
      ) : (
        <div ref={dialogRef} className="flex flex-col gap-4 p-4">
          {/* What is held, in the same face as a pair close's tile. */}
          <LegTile
            label={t('trade.close.heldLabel')}
            base={base}
            venue={exchange}
            side={heldSide}
            right={[
              hedge && !hedgeWhole
                ? `${qtyGrouped(hedgeHeld)} ${t('assetCard.row.ofQty', { qty: `${qtyGrouped(wholeQty)} ${base}` })}`
                : `${qtyGrouped(wholeQty)} ${base}`,
              ...(Number(position.initialMargin) > 0 ? [t('accounts.deleverTab.im', { usd: fmtUsd(Number(position.initialMargin), 0) })] : []),
            ].join(' · ')}
          />

          {/* The venue holds one position; this card may own only part of it.
              Say so where the size is chosen, not after the fact. */}
          {shared && (
            <p className="text-[11px] leading-relaxed text-amber-400/90">
              {t('trade.close.sharedNote', { held: qtyGrouped(attributedQty ?? 0), whole: qtyGrouped(wholeQty) })}
            </p>
          )}
          {hedge && (
            <p className="text-[11px] leading-relaxed text-ink-400">
              {hedgeWhole
                ? t('trade.close.hedgeNoteWhole')
                : t('trade.close.hedgeNote', { held: qtyGrouped(hedgeHeld), whole: qtyGrouped(wholeQty), coin: base })}
            </p>
          )}
          {hedgedSibling && !hedge && (
            /* The consequence, not the mechanics: this pair earns because the
               two floating legs cancel, and closing one end leaves the other
               running as a directional funding bet. */
            <p className="text-[11px] leading-relaxed text-amber-200">
              {hedgedSibling.side === 'LONG'
                ? t('trade.close.hedgesLong', { venue: prettyVenue(hedgedSibling.venue) })
                : t('trade.close.hedgesShort', { venue: prettyVenue(hedgedSibling.venue) })}
            </p>
          )}

          {/* Same shape as the Boros and pair closes: the size leads, the max
              sits beside its label as a button, the simulation follows. */}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between gap-3">
              <FieldLabel htmlFor={`close-qty-${position.symbol}`}>{t('trade.close.closeSize')}</FieldLabel>
              <button
                type="button"
                className="num text-[11px] text-ink-400 transition-colors hover:text-ink-100"
                title={ownsPart ? t('trade.close.maxOwnedTitle') : t('trade.close.maxWholeTitle')}
                onClick={() => setQtyEdited(fieldValue(maxInUnit))}
              >
                <Trans
                  i18nKey="trade.close.maxLink"
                  values={{ amount: qtyGrouped(maxInUnit), unit: effUnit === 'usd' ? 'USDT' : base }}
                  components={{ u: <span className="text-link underline decoration-link/40 underline-offset-2" /> }}
                />
              </button>
            </div>
            <AffixedInput
              affix={
                markOk ? (
                  <SegmentedToggle<'base' | 'usd'>
                    ariaLabel={t('trade.close.sizeUnit')}
                    className="seg-xs"
                    value={unit}
                    onChange={(u) => {
                      // Carry the SIZE across the switch, not the digits: the box
                      // holds one number and relabelling it would silently resize
                      // the close by the mark price.
                      const n = Number(qtyStr);
                      if (Number.isFinite(n) && n > 0) {
                        const asQty = unit === 'usd' ? n / mark : n;
                        setQtyEdited(fieldValue(u === 'usd' ? asQty * mark : asQty));
                      }
                      setUnit(u);
                    }}
                    options={[
                      { value: 'base', label: base },
                      { value: 'usd', label: 'USDT' },
                    ]}
                  />
                ) : (
                  <span>{base}</span>
                )
              }
            >
              <input
                id={`close-qty-${position.symbol}`}
                className={`input num ${markOk ? 'pr-[124px]' : 'pr-16'} ${qtyInvalid ? '!border-rose-500/60' : ''}`}
                inputMode="decimal"
                value={qtyStr}
                onChange={(e) => setQtyEdited(e.target.value)}
                /* The visible label reads "Close size" in both units, but the
                   ACCESSIBLE name still says which unit the box is in — a
                   screen reader (and the tests that guard the fallback to coin
                   units) would otherwise have no way to tell 50 dollars from
                   50 coins. */
                aria-label={effUnit === 'usd' ? t('trade.close.closeValue') : t('trade.close.closeQty')}
              />
            </AffixedInput>
            {qtyInvalid && qtyStr.trim() !== '' ? (
              <span className="text-[11px] text-rose-300">
                {(() => {
                  const max = effUnit === 'usd' ? `${qtyGrouped(maxInUnit)} USDT` : `${qtyGrouped(maxInUnit)} ${base}`;
                  return ownsPart ? t('trade.close.exceedsShare', { max }) : t('trade.close.exceedsPosition', { max });
                })()}
              </span>
            ) : (
              <span className="text-[11px] text-ink-400">
                {closesEverything || leftAfter <= qtyEps ? (
                  <>
                    <Trans i18nKey="trade.close.wholeFlat" components={{ s: <span className="text-ink-200" /> }} />
                  </>
                ) : (
                  <>
                    <Trans
                      i18nKey="trade.close.partialOpen"
                      values={{ left: qtyGrouped(leftAfter), base }}
                      components={{ n: <span className="num text-ink-200" /> }}
                    />
                  </>
                )}
                {effUnit === 'usd' && !qtyInvalid && qtyStr.trim() !== '' && (
                  // The converted figure is what actually goes to the venue, so it
                  // is shown rather than left to be inferred from the preview.
                  <>
                    <Trans
                      i18nKey="trade.close.atMark"
                      values={{ qty: qtyGrouped(qtyNum), base, mark: sigGrouped(mark) }}
                      components={{ n: <span className="num" /> }}
                    />
                  </>
                )}
              </span>
            )}
          </div>

          {!hedge && (
            <TwapArea
              on={twapOn}
              onToggle={twapState.setOn}
              input={twapState.input}
              onInput={twapState.setInput}
              preview={twapOn && action ? twapPreview : null}
              impact={preview.data?.priceImpact ?? null}
              waiting={twapWait}
              coin={base}
            />
          )}
          {twapOn && (
            <MakerSettings
              legs={null}
              symbols={[position.symbol]}
              makerLeg="auto"
              autoPick={null}
              onMakerLeg={() => {}}
              takerAfter={taker.takerAfter}
              onTakerAfter={taker.pick}
              takerCapSec={twapPlan?.takerAfterSec ?? null}
              repegBehindBp={repegBehindBp}
              repegLocked={false}
              onRepeg={(bp) => setRepegBehindBp(bp as DealOpts['repegBehindBp'])}
              marketSlippage={{ value: slipStr, invalid: slipInvalid, onChange: setSlipStr }}
            />
          )}

          {action && (
            <EstimateCard
              dataUpdatedAt={preview.dataUpdatedAt}
              estimating={estimating}
              isError={preview.isError}
              aside={twapOn ? <BookToggle on={showBook} onToggle={() => setShowBook((v) => !v)} /> : undefined}
            >
              {p ? (
                <>
                  <EstimateHeadline
                    label={t('trade.close.upnlToRealise')}
                    sub={twapOn ? t('accounts.closePair.twap.headlineSub') : t('trade.close.becomesReal')}
                    value={upnlToRealize !== null ? <SignedNumber value={upnlToRealize} format={(n) => fmtUsd(n)} /> : '—'}
                  />
                  {twapOn ? (
                    <>
                      <PlanLine side={heldSide} symbol={position.symbol} role="rests" qty={p.qty} />
                      {showBook && (
                        <div className="pt-1">
                          <OneLegBook
                            symbol={position.symbol}
                            side={p.side}
                            limitPx={restPrice > 0 ? restPrice : null}
                            fill={undefined}
                            estimating={estimating}
                          />
                        </div>
                      )}
                      <div className="flex flex-col gap-1.5 border-t border-ink-800/80 pt-2">
                        <EstimateRow
                          label={t('pairTicket.bits.tradeCost')}
                          value={fmtTradeCost(makerFee, p.fees?.quote)}
                        />
                      </div>
                    </>
                  ) : (
                  <>
                  <div className="flex flex-col gap-1.5 border-t border-ink-800/80 pt-2">
                    <EstimateRow
                      label={t('common.order')}
                      sub={t('trade.close.reduceOnlyIoc')}
                      value={
                        <span className="inline-flex items-center gap-1.5">
                          <SideChip side={p.side} />
                          {p.qty ? `${qtyGrouped(p.qty)} ${base}` : '—'}
                        </span>
                      }
                    />
                    <EstimateRow
                      label={t('trade.close.limitPx')}
                      sub={p.side === 'BUY' ? t('trade.close.markPlus', { pct: slipStr }) : t('trade.close.markMinus', { pct: slipStr })}
                      title={t('trade.close.limitPxTitle')}
                      value={p.price ? sigGrouped(p.price) : '—'}
                    />
                    <EstimateRow label={t('trade.single.estFee')} sub={feeKind(p.fees)} value={feeAmount(p.fees)} />
                  </div>
                  <div className="border-t border-ink-800/80 pt-2">
                    <SlippageLine
                      est={p.fillEstimate ? p.fillEstimate.slippagePct / 100 : null}
                      cost={fillSlippageUsd(preview.previews)}
                      max={slipStr.trim() === '' ? null : Number(slipStr) / 100}
                      open={slipOpen}
                      onToggle={() => setSlipOpen((v) => !v)}
                      value={slipStr}
                      onChange={setSlipStr}
                      invalid={slipInvalid}
                      invalidText={t('trade.close.slipInvalid')}
                      inputAriaLabel={t('trade.close.slipAria')}
                      title={t('trade.close.bandTitle')}
                      hint={t('trade.close.bandHint')}
                      quick={['0.2', '0.5', '1', '2']}
                    />
                  </div>
                  </>
                  )}
                  <ViolationList violations={p.violations} warnings={p.warnings} />
                </>
              ) : (
                <div className="text-[11px]">
                  <PreviewFallback isError={preview.isError} error={preview.error} />
                </div>
              )}
            </EstimateCard>
          )}
          {/* With no action there is no estimate card to host the tolerance;
              it still has to be reachable, or an out-of-range band could never
              be corrected. */}
          {!action && slipInvalid && !twapOn && (
            <SlippageLine
              est={null}
              cost={null}
              max={slipStr.trim() === '' ? null : Number(slipStr) / 100}
              open
              onToggle={() => setSlipOpen((v) => !v)}
              value={slipStr}
              onChange={setSlipStr}
              invalid={slipInvalid}
              invalidText={t('trade.close.slipInvalid')}
              inputAriaLabel={t('trade.close.slipAria')}
              hint={t('trade.close.bandHint')}
              quick={['0.2', '0.5', '1', '2']}
            />
          )}

          <div className="sticky bottom-0 z-10 flex flex-col gap-1.5 bg-ink-950 pb-1 pt-2 shadow-[0_2.5rem_0_0_theme(colors.ink.950)]">
            <ExecuteControl
              scope={`close-${position.symbol}`}
              actions={action && (!twapOn || twapPlan) ? [action] : null}
              tone="red"
              decorate={twapOn ? decorate : undefined}
              dealOpts={dealOpts}
              twap={twapStart}
              extraDisabled={twapWait}
              idPrefix={hedge ? HEDGE_DEAL_PREFIXES[1] : undefined}
              offText={capText}
              onSent={() => setSendFailed(null)}
              onSendFailed={(failure) => setSendFailed(localizeServerText(failure.message))}
              intentKey={twapOn ? JSON.stringify([action, twapState.input, taker.takerAfter, repegBehindBp]) : undefined}
              trackShown={{
                upnlToRealizeUsd: [upnlToRealize, 'usd'],
                // A TWAP close rests as maker and shows the maker fee.
                tradeCostUsd: [twapOn ? makerFee : (p?.fees?.est.taker ?? p?.fees?.est.maker), 'usd'],
              }}
              label={
              <>
                {twapOn ? t('accounts.closePair.twap.start') : t('trade.close.closeNow')}
                <ChevronRight size={14} aria-hidden />
              </>
            }
              buttonClassName="w-full"
              // The preview box right above already reviews this close — the hover
              // card would just repeat it on top of the popover. Errors still open it.
              hoverCard={false}
              previewOpts={{ debounceMs: 300, refetchInterval: 3_000 }}
              onRun={setRun}
              onExecuted={() => {
                // A qty-less close acts on the WHOLE venue position, so it takes
                // this card's claim with it whatever the card owns.
                onClosed?.(closesEverything ? wholeQty : qtyNum);
                if (hedge) void qc.invalidateQueries({ queryKey: qk.activeDeals });
              }}
            />
            {sendFailed && (
              <p role="alert" className="text-[11px] leading-relaxed text-rose-300">
                {sendFailed}
              </p>
            )}
            <p className="text-[11px] leading-relaxed text-ink-400">
              {twapOn ? (
                <span className="font-medium text-ink-200">{t('accounts.closeLeg.twap.reduceOnly')}</span>
              ) : (
                <Trans i18nKey="trade.close.reduceOnlyNote" components={{ b: <span className="font-medium text-ink-200" /> }} />
              )}
            </p>
          </div>
        </div>
      )}
    </Modal>
  );
}
