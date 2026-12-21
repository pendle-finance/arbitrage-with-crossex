/**
 * ClosePairForm — close both perp legs of a 4-leg pair from the Positions
 * asset card's pairs table. (The strategy-box that once surrounded it is
 * gone; this is the one piece the asset view still needs.)
 */
import { ChevronRight } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSymbolDetail } from '../api/queries';
import type { ActionInput, CrossexPosition, PreviewResult } from '../api/types';
import { MARKET_ORDER_SEC, OrdersGroup } from '../components/OrdersGroup';
import { fieldValue, prettyVenue, sig } from '../lib/fmt';
import { uuid } from '../lib/uuid';
import type { DealOpts } from '../trade/deal';
import { ExecuteControl } from '../trade/ExecuteControl';
import { MakerSettings, REPEG_DEFAULT_BP } from '../trade/MakerSettings';
import type { ExecMode } from '../trade/PairTicketBits';
import { makerTwapImpact, pairModeFees, pairModeParts, ViolationList } from '../trade/previewBits';
import { type CloseCostRow, ClosePairCost, CloseSizePresets, matchedCloseOf } from './ClosePairFormBits';
import {
  buildCloseActions,
  closeCosts,
  decorateClose,
  shownLegOf,
} from './ClosePairParts';
import type { RunRef } from '../trade/RunPanel';
import { TwapArea, useTwapDefault, useTwapInput } from '../trade/TwapArea';
import { usePreviewDebounced } from '../trade/usePreview';
import { useTakerAfter, useTwapTakerAfter } from '../trade/useTwapTakerAfter';
import { useTradeFlowOptional } from '../trade/TradeFlow';
import type { PerpBookedBefore } from './assets/assetModel';

/**
 * A pair close: only the first leg carries the mid ± slippage band; the hedge leg is sent
 * as a plain MARKET IOC on purpose, because a book-mid limit band cannot
 * reliably stay inside the venue's OWN price-limit band and gets rejected —
 * which would leave the first leg closed and the second still open (see
 * decide.ts). Claiming the band covers both would promise protection the
 * hedge leg does not have.
 */

type RepegBp = DealOpts['repegBehindBp'];

/**
 * The pair close as a FORM: what is being closed, at what price, for what fee.
 *
 * `CloseBoth` is the same execution behind a bare button, with its review on a
 * hover card — fine as a row action, wrong inside a dialog the user opened in
 * order to read exactly these numbers. Hovering to find out what you are about
 * to pay is not a review, and on touch there is no hover at all.
 */
export function ClosePairForm({
  base,
  legs: liveLegs,
  livePositions,
  allowTwap = false,
  bookedBefore = null,
  closed = false,
  onSent,
  onRun,
}: {
  base: string;
  /** `partial`: close exactly `qty` rather than the whole venue position —
   * a pair's attributed share of a leg two pairs sit on. */
  legs: Array<{ symbol: string; qty: number; venue: string; partial?: boolean }>;
  /** symbol → live position, for the uPnL each close realises. */
  livePositions?: Map<string, CrossexPosition>;
  allowTwap?: boolean;
  bookedBefore?: PerpBookedBefore | null;
  closed?: boolean;
  onSent?: () => void;
  /** The host shows the close's run in place of this form. */
  onRun?: (run: RunRef) => void;
}) {
  const { t } = useTranslation();
  const flow = useTradeFlowOptional();
  const pairGroupId = useMemo(() => uuid(), []);
  const [sentLegs, setSentLegs] = useState<typeof liveLegs | null>(null);
  const legs = sentLegs ?? liveLegs;
  /**
   * The same control the single-leg close offers.
   *
   * Without it this path sent no `slippagePct` at all and silently took the
   * 0.5% default — the setting was not "respected" because it could not be
   * expressed. Validated on the same (0,10] band the server enforces.
   */
  const [spreadStr, setSpreadStr] = useState('');
  const [slipStr, setSlipStr] = useState('0.5');
  /** Same default as the open ticket: the perp entry picked on Opportunities. */
  // Always opens on Maker + taker, as the order ticket does.
  const [mode, setMode] = useState<ExecMode>('maker');
  const [makerLeg, setMakerLeg] = useState<'auto' | 'a' | 'b'>('auto');
  const taker = useTakerAfter();
  const [repeg, setRepeg] = useState<RepegBp>(REPEG_DEFAULT_BP);
  const twap = useTwapInput();
  const slip = Number(slipStr);
  const slipInvalid = !Number.isFinite(slip) || slip <= 0 || slip > 10;
  /**
   * ONE close size for both legs, capped at this pair's own allocation.
   *
   * The pair is a hedge: taking more off one leg than the other leaves the
   * difference naked, so a single box drives both. The cap is the smaller
   * leg's attributed share — going past it would eat into a size this pair
   * does not own (another pair's share of a leg they sit on).
   */
  const maxCloseQty = legs.length ? Math.min(...legs.map((l) => l.qty)) : 0;
  const [qtyEdited, setQtyEdited] = useState<string | null>(null);
  const qtyStr = qtyEdited ?? fieldValue(maxCloseQty);
  const qtyNum = Number(qtyStr);
  const qtyEps = Math.max(1e-9, maxCloseQty * 1e-7);
  const qtyInvalid =
    qtyStr.trim() === '' || !Number.isFinite(qtyNum) || qtyNum <= 0 || qtyNum > maxCloseQty + qtyEps;
  const atMax = qtyNum >= maxCloseQty - qtyEps;
  const closeQtyOf = (legQty: number) => (atMax ? legQty : Math.min(qtyNum, legQty));
  const maker = mode === 'maker';
  const twapOn = allowTwap && maker && twap.on;
  const maxCloseSpread = spreadStr.trim() !== '' ? Number(spreadStr) : undefined;
  const spreadInvalid = maxCloseSpread !== undefined &&
    (!/^-?(?:\d+\.?\d{0,8}|\.\d{1,8})$/.test(spreadStr.trim()) || !Number.isFinite(maxCloseSpread));
  // A spread is defined only on matched size. Never split a guarded market
  // close into two independent orders for different quantities.
  const oneSize = maker || !atMax || maxCloseSpread !== undefined;
  const detailA = useSymbolDetail(oneSize ? (legs[0]?.symbol ?? null) : null);
  const detailB = useSymbolDetail(oneSize ? (legs[1]?.symbol ?? null) : null);
  const lotA = detailA.data?.lotSize;
  const lotB = detailB.data?.lotSize;
  const lotsPending = oneSize && (lotA === undefined || lotB === undefined);
  const lotsMissing = lotsPending && !detailA.isLoading && !detailB.isLoading;
  const matched =
    oneSize && legs.length === 2 && !qtyInvalid
      ? matchedCloseOf(
          legs.map((l) => l.qty),
          atMax ? null : qtyNum,
          [lotA, lotB],
        )
      : null;
  // null, not [] — ExecuteControl disables on `!actions`, and an empty array
  // is truthy, so [] would leave the button live with nothing to send.
  const actions: ActionInput[] | null =
    legs.length === 2 && !slipInvalid && !qtyInvalid
      ? buildCloseActions({ legs, pairGroupId, slip, matched, closeQtyOf })
      : null;
  // Not lazy: the dialog exists to show this, so it loads with the form.
  const preview = usePreviewDebounced(`close-pair-${base}`, actions, {
    refetchInterval: 5000,
    twap: twapOn ? twap.input : undefined,
  });
  const plan = preview.data?.twap?.plan ?? null;
  const twapWait = useTwapDefault(twap, preview.data && preview.data.twapDefault, mode, allowTwap && maker && preview.data !== undefined && !preview.isPlaceholderData);
  const takerBlocked = useTwapTakerAfter(taker, twapOn, plan?.takerAfterSec ?? null, twap.input);
  if (!flow || legs.length !== 2) return null;

  /** The uPnL a leg's close realises: its slice of the position's uPnL,
   * scaled by the close qty the resolver stamped over what the venue holds. */
  const realizedFor = (p: PreviewResult, i: number): { pnl: number; earlier: number | null } | null => {
    const symbol = legs[i]?.symbol ?? '';
    const live = livePositions?.get(symbol);
    if (!live) return null;
    const held = Math.abs(Number(live.positionQty));
    const closing = Number(p.qty);
    const frac = held > 0 && Number.isFinite(closing) ? Math.min(1, closing / held) : 1;
    const earlier = bookedBefore !== null ? (bookedBefore.bySymbol[symbol] ?? 0) * frac : null;
    return { pnl: Number(live.upnl) * frac, earlier };
  };
  const previews = preview.previews;
  const twoDeals = previews?.length === 2 && Number(previews[0].qty) !== Number(previews[1].qty);
  const slipCovers = maker ? 'makerLeg' : twoDeals ? 'order' : 'firstLeg';
  const realized = previews?.map(realizedFor) ?? [];
  // Which leg is the hedge (market IOC) vs the band-carrying first leg: see the note at the top of this file.
  const sideOf = (symbol: string): 'LONG' | 'SHORT' => {
    const live = livePositions?.get(symbol);
    const q = Number(live?.positionQty ?? NaN);
    if (Number.isFinite(q) && q !== 0) return q > 0 ? 'LONG' : 'SHORT';
    const p = previews?.find((x) => x.symbol === symbol);
    // A close SELLs a long and BUYs a short.
    return p?.side === 'SELL' ? 'LONG' : 'SHORT';
  };

  const leverageOf = (symbol: string): number | null => {
    const lev = Number(livePositions?.get(symbol)?.leverage);
    return Number.isFinite(lev) && lev > 0 ? lev : null;
  };

  const autoPick = preview.data?.makerLeg ?? null;
  const picked = makerLeg !== 'auto' ? makerLeg : (autoPick?.auto ?? null);
  const makerIdx = picked === null ? null : picked === 'a' ? 0 : 1;
  const takerSec = taker.sec;
  const twapBlocked = twap.blockedBy(preview.data?.twap);
  const dealOpts: DealOpts | undefined = maker
    ? { makerLeg, repegBehindBp: repeg, timeoutSec: takerSec, clipBandPct: slip }
    : undefined;

  const { makerSaving } = closeCosts(previews, maker, makerIdx, twapOn);
  const slicedLegs = twapOn ? (preview.data?.priceImpact?.slicedLegs ?? null) : null;
  const modeCost = pairModeFees(previews, makerIdx, slicedLegs);
  const costParts = pairModeParts(previews, makerIdx, slicedLegs)[mode];
  /** The initial margin a leg's close frees: its share of what the position holds. */
  const marginFreedOf = (symbol: string, p: PreviewResult | undefined, qty: number): number | null => {
    const live = livePositions?.get(symbol);
    const held = Math.abs(Number(live?.positionQty));
    const im = Number(live?.initialMargin);
    const closing = p && Number(p.qty) > 0 ? Number(p.qty) : qtyInvalid ? NaN : closeQtyOf(qty);
    if (!live || !(held > 0) || !Number.isFinite(im) || !Number.isFinite(closing)) return null;
    return im * Math.min(1, closing / held);
  };
  const costRows: CloseCostRow[] = legs.map((l, i) => {
    const p = previews?.find((x) => x.symbol === l.symbol) ?? previews?.[i];
    const rests = maker && i === makerIdx;
    const eps = Math.max(1e-9, l.qty * 1e-7);
    const closing = qtyInvalid ? null : p && Number(p.qty) > 0 ? Number(p.qty) : closeQtyOf(l.qty);
    return {
      symbol: l.symbol,
      venue: l.venue,
      side: sideOf(l.symbol),
      p: p ? shownLegOf(p, rests) : undefined,
      rests,
      size: closing === null ? null : { before: l.qty, after: l.qty - closing > eps ? l.qty - closing : 0 },
      leverage: leverageOf(l.symbol),
      marginFreed: marginFreedOf(l.symbol, p, l.qty),
    };
  });
  const legPnl = (previews ?? []).map((p, i) => ({
    symbol: p.symbol,
    venue: legs.find((l) => l.symbol === p.symbol)?.venue ?? legs[i]?.venue ?? '',
    side: sideOf(p.symbol),
    pnl: realized[i]?.pnl ?? null,
    earlier: realized[i]?.earlier ?? null,
  }));
  const decorate = (acts: ActionInput[]) => decorateClose(acts, previews, makerIdx, maker);

  return (
    <div className="flex flex-col gap-4">
      <CloseSizePresets
        label={t('accounts.closePair.sizeLabel')}
        inputLabel={t('accounts.closePair.sizeAria')}
        coin={base}
        max={maxCloseQty}
        value={qtyStr}
        invalid={qtyInvalid}
        onChange={setQtyEdited}
      >
        {qtyInvalid && (
          <span className="text-[11px] text-rose-300">
            {t('accounts.closePair.sizeInvalid', { max: sig(maxCloseQty), base })}
          </span>
        )}
        {matched && !atMax && Number(matched.qty) < qtyNum - qtyEps && (
          <span className="text-[11px] text-ink-400">
            {t('accounts.closePair.lotRounded', { qty: matched.qty, base })}
          </span>
        )}
      </CloseSizePresets>

      <OrdersGroup
        value={mode}
        onChange={setMode}
        cost={modeCost}
        seconds={{ maker: twapOn ? (plan ? plan.durationSec / Math.max(1, plan.slices) : null) : takerSec, market: MARKET_ORDER_SEC }}
        whole={{ maker: !twapOn, market: true }}
      >
        {maker && allowTwap && (
          <TwapArea
            on={twap.on}
            onToggle={twap.setOn}
            input={twap.input}
            onInput={twap.setInput}
            preview={actions ? (preview.data?.twap ?? null) : null}
            impact={makerTwapImpact(previews, makerIdx, preview.data?.priceImpact?.slicedLegs)}
            waiting={twapWait}
            coin={base}
          />
        )}
        <MakerSettings
          market={!maker}
          legs={legs.map((l) => ({ name: prettyVenue(l.venue), side: sideOf(l.symbol) }))}
          symbols={legs.map((l) => l.symbol)}
          makerLeg={makerLeg}
          autoPick={autoPick}
          saving={maker ? makerSaving : null}
          savingHint={t('accounts.closePair.savingHint')}
          onMakerLeg={setMakerLeg}
          takerAfter={taker.takerAfter}
          onTakerAfter={taker.pick}
          takerCapSec={twapOn ? (plan?.takerAfterSec ?? null) : null}
          repegBehindBp={repeg}
          repegLocked={false}
          onRepeg={(v) => setRepeg(v as RepegBp)}
          closeSpread={{ value: spreadStr, invalid: spreadInvalid, onChange: setSpreadStr, coin: base, sliced: twapOn }}
          marketSlippage={{ value: slipStr, invalid: slipInvalid, onChange: setSlipStr, covers: slipCovers }}
        />
      </OrdersGroup>
      <ClosePairCost
        previews={previews}
        isError={preview.isError}
        error={preview.error}
        twapOn={twapOn}
        rows={costRows}
        coin={base}
        parts={costParts}
        legPnl={legPnl}
        booked={bookedBefore}
      />

      <div className="sticky bottom-0 z-10 flex flex-col gap-1.5 bg-ink-950 pb-1 pt-2 shadow-[0_2.5rem_0_0_theme(colors.ink.950)]">
        <ViolationList
          violations={(previews ?? []).flatMap((p) => p.violations ?? [])}
          warnings={(previews ?? []).flatMap((p) => p.warnings ?? [])}
        />
        <ExecuteControl
          scope={`close-both-${base}`}
          actions={actions}
          trackShown={{ realizedUsdA: [realized[0]?.pnl, 'usd'], realizedUsdB: [realized[1]?.pnl, 'usd'] }}
          tone="red"
          label={
            <>
              {t(twapOn ? 'accounts.closePair.twap.start' : maxCloseSpread !== undefined ? 'accounts.closePair.twap.startOnce' : 'accounts.closePair.closeBoth')}
              <ChevronRight size={14} aria-hidden />
            </>
          }
          // See CloseBoth: the per-mount pairGroupId would otherwise change the
          // intent identity on every remount and break idempotent recovery.
          // ⚠ `slip` is part of the intent — it rides the wire as `slippagePct`
          // and sets the close's price band. Without it here, a lost-response
          // confirm followed by a slippage edit produced a byte-identical key,
          // so the persisted deal id was resent and the server deduped it into
          // the ORIGINAL band while the form showed the new one — the same bug
          // class PairTicket's intentKey fixes by carrying `sizeUnit`.
          // ⚠ And the TYPED size, for the same reason: `l.qty` is the leg's
          // attributed allocation (a prop), not what the box says. Without it a
          // lost-response confirm at 0.5 followed by "max" resent the same deal
          // id, the server deduped it to the 0.5 close, and the form reported
          // the full close as done.
          // The mode and timeout too: a maker close and a market close of the
          // same size must not share a deal id.
          intentKey={[
            'closeBoth',
            mode,
            maker ? `${makerLeg}:${taker.takerAfter.kind}:${takerSec ?? ''}:${repeg ?? ''}` : '',
            twapOn ? JSON.stringify(twap.input) : '',
            ...(maxCloseSpread === undefined ? [] : ['spread=' + maxCloseSpread]),
            String(slip),
            qtyStr,
            ...legs.map((l) => `${l.symbol}:${l.qty}`),
          ].join('|')}
          decorate={decorate}
          dealOpts={dealOpts}
          twap={twapOn && plan ? { plan, blocked: twapBlocked, maxCloseSpread } : null}
          singleCloseSpread={twapOn ? undefined : maxCloseSpread}
          extraDisabled={closed || spreadInvalid || lotsPending || (maker && (makerIdx === null || takerBlocked || twapWait)) || (twapOn && (twapBlocked || !plan))}
          buttonClassName="w-full"
          // The panel above already reviews this close; the hover card would
          // repeat it on top of the dialog. Errors still surface.
          hoverCard={false}
          onSent={() => {
            setSentLegs(legs);
            onSent?.();
          }}
          onRun={onRun}
          onExecuted={() => setSentLegs(null)}
        />
        {lotsMissing && <p className="text-[11px] text-amber-200">{t('accounts.closePair.lotMissing')}</p>}
      </div>
    </div>
  );
}
