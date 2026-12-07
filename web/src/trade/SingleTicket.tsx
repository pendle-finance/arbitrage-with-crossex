import { ChevronRight } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  useAccount,
  usePositions,
  useSymbolDetail,
  useSymbolsByBase,
  useVenueBook,
} from '../api/queries';
import type { ActionInput, Side } from '../api/types';
import { SegmentedToggle } from '../components/SegmentedToggle';
import { fieldValue, fmtPct, fmtPrice, fmtUsd, padTwo, parseSymbol, prettyVenue, qtyGrouped, sigGrouped } from '../lib/fmt';
import { HoverCard } from '../components/HoverCard';
import { amountError } from '../lib/amount';
import { sizeUnitForBase } from '../lib/boros';
import { formatRestPrice } from '../lib/ticks';
import { ExecuteControl } from './ExecuteControl';
import { LimitPriceBox } from './LimitPriceBox';
import { MakerSettings, REPEG_DEFAULT_BP } from './MakerSettings';
import { AffixedInput, BeforeAfter, EstimateCard, EstimateRow, LeverageValue, NoticeLine, perpFundVerdict, VenueSelect } from './PairTicketBits';
import { EstimateHeadline } from './EstimateHeadline';
import {
  estimateMargin,
  PREFLIGHT_MARGIN_BUFFER,
  PreviewFallback,
  TAKER_FEE_RESERVE,
  ViolationList,
} from './previewBits';
import { CoinCombobox, FieldLabel } from './SymbolCombobox';
import { fmtTradeCost } from './TicketEstimateBits';
import { useTradeFlowOptional } from './TradeFlow';
import { TRACKED_PRICE_TOLERANCE } from './trackedPriceDrift';
import { RunPanel, type RunRef } from './RunPanel';
import { TwapArea, twapControlOf, useTwapDefault, useTwapInput } from './TwapArea';
import { usePreviewDebounced } from './usePreview';
import { useTakerAfter, useTwapTakerAfter } from './useTwapTakerAfter';

type SizeMode = 'usdt' | 'base';
type Repeg = 2 | 5 | 10 | null;

export function SingleTicket({ onExit, onRunning }: { onExit?: () => void; onRunning?: (running: boolean) => void } = {}) {
  const { t } = useTranslation();
  /** Once sent, the ticket shows the order's run in its place. */
  const [run, setRun] = useState<RunRef | null>(null);
  useEffect(() => {
    onRunning?.(run !== null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run]);
  const [base, setBase] = useState<string | null>(null);
  const [symbol, setSymbol] = useState<string | null>(null);
  const [side, setSide] = useState<Side>('BUY');
  const [type, setType] = useState<'MARKET' | 'LIMIT'>('LIMIT');
  const [sizeMode, setSizeMode] = useState<SizeMode>('usdt');
  const [unitPinned, setUnitPinned] = useState(false);
  const [sizeStr, setSizeStr] = useState('');
  const [typedPrice, setTypedPrice] = useState<string | null>(null);
  const [reduceOnly, setReduceOnly] = useState(false);
  const taker = useTakerAfter();
  const [repeg, setRepeg] = useState<Repeg>(REPEG_DEFAULT_BP);
  const twap = useTwapInput();
  const twapOn = twap.on && type === 'LIMIT';
  const heldAuto = useRef<{ key: string; price: number } | null>(null);

  const perpPrefill = useTradeFlowOptional()?.singlePerpPrefill ?? null;
  const [prefillBase, setPrefillBase] = useState<string | null>(null);
  const [prefillDone, setPrefillDone] = useState(0);
  const prefillNonce = perpPrefill?.nonce ?? 0;
  useEffect(() => {
    if (!perpPrefill || prefillNonce <= prefillDone) return;
    setPrefillBase(perpPrefill.base);
    setBase(perpPrefill.base);
    setSymbol(null);
    setSide(perpPrefill.side);
    setType('MARKET');
    if (perpPrefill.sizeUnit === 'base' && perpPrefill.sizeBase !== undefined) {
      setSizeMode('base');
      setSizeStr(fieldValue(perpPrefill.sizeBase));
    } else {
      setSizeMode('usdt');
      setSizeStr(String(Math.max(1, Math.round(perpPrefill.notionalUsd))));
    }
    setUnitPinned(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillNonce]);

  const venues = useSymbolsByBase(base);
  const prefillVenues = useSymbolsByBase(prefillBase);
  useEffect(() => {
    if (!perpPrefill || prefillNonce <= prefillDone || !prefillBase) return;
    if (!prefillVenues.data || prefillVenues.isPlaceholderData) return;
    const rule = prefillVenues.data.find((r) => r.base === perpPrefill.base && r.exchange === perpPrefill.venue);
    if (rule) setSymbol(rule.symbol);
    setPrefillDone(prefillNonce);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillNonce, prefillBase, prefillVenues.data, prefillVenues.isPlaceholderData]);

  const detail = useSymbolDetail(symbol);
  const account = useAccount();
  const positions = usePositions();

  useEffect(() => {
    if (unitPinned || !base) return;
    setSizeMode(sizeUnitForBase(base) === 'base' ? 'base' : 'usdt');
  }, [base, unitPinned]);

  const sizeNum = Number(sizeStr);
  const sizeErr = amountError(sizeStr);
  const sizeOk = Number.isFinite(sizeNum) && sizeNum > 0;
  const levMax = detail.data?.leverageMax ?? 0;
  const tick = detail.data?.tickSize ?? null;
  const bookQuery = useVenueBook(symbol, Boolean(symbol));
  const book = bookQuery.isPlaceholderData ? undefined : bookQuery.data;
  const touch = side === 'BUY' ? book?.bestBid : book?.bestAsk;

  let autoPrice: string | null = null;
  if (symbol && tick && touch && touch > 0) {
    const key = `${symbol}:${side}`;
    const held = heldAuto.current;
    if (!held || held.key !== key || Math.abs(held.price - touch) / touch > TRACKED_PRICE_TOLERANCE) {
      heldAuto.current = { key, price: touch };
    }
    autoPrice = formatRestPrice(heldAuto.current?.price ?? touch, side, symbol, tick);
  }
  const limitPrice = useMemo(() => {
    if (twapOn || typedPrice === null) return autoPrice;
    const n = Number(typedPrice);
    if (!symbol || !tick || !Number.isFinite(n) || n <= 0) return null;
    return formatRestPrice(n, side, symbol, tick);
  }, [twapOn, typedPrice, autoPrice, symbol, tick, side]);

  const action = useMemo<ActionInput | null>(() => {
    if (!symbol || !sizeOk) return null;
    const sizing = sizeMode === 'usdt' ? { notional: sizeStr } : { qty: sizeStr };
    const lev = levMax > 0 ? { leverage: levMax } : {};
    if (type === 'MARKET') return { kind: 'open-market', symbol, side, ...sizing, ...lev };
    if (!limitPrice) return null;
    return {
      kind: 'open-limit',
      symbol,
      side,
      ...sizing,
      ...lev,
      price: limitPrice,
      tif: 'POC' as const,
      ...(reduceOnly ? { reduceOnly: true } : {}),
    };
  }, [symbol, side, type, sizeMode, sizeStr, levMax, limitPrice, sizeOk, reduceOnly]);

  const actions = action ? [action] : null;
  const preview = usePreviewDebounced('ticket-single', actions, {
    debounceMs: 400,
    refetchInterval: 3_000,
    twap: twapOn ? twap.input : undefined,
  });
  const p = preview.previews?.[0];
  const estimating = preview.estimating;
  const ref = p?.refPrice?.value ?? book?.mid;
  const twapPreview = twapOn ? (preview.data?.twap ?? null) : null;
  const impact = preview.data?.priceImpact ?? null;
  const twapWait = useTwapDefault(twap, type !== 'LIMIT' ? undefined : preview.data && preview.data.twapDefault, 'maker', type === 'LIMIT' && preview.data !== undefined && !preview.isPlaceholderData);
  const twapBlocked = twapOn && twap.blockedBy(twapPreview);
  const plan = twapPreview?.plan ?? null;

  const zeroSize = (p?.violations ?? []).some((v) => /rounds down to zero/.test(v.message));
  const sliceMin =
    twapOn && !plan && zeroSize && p?.rule && ref
      ? t('trade.twap.server.sliceMin', {
          venue: prettyVenue(parseSymbol(p.symbol).exchange),
          min: p.rule.minSize,
          coin: base ?? '',
          usd: fmtUsd(Number(p.rule.minSize) * ref, 0),
        })
      : null;

  const takerBad = useTwapTakerAfter(taker, twapOn, plan?.takerAfterSec ?? null);
  const takerBlocked = twapOn && takerBad;

  const available = Number(account.data?.availableMargin ?? NaN);
  const positionMaxUsd = detail.data?.positionMaxUsd || Infinity;
  const maxNotional =
    Number.isFinite(available) && available > 0 && levMax > 0
      ? Math.min(positionMaxUsd, available / (PREFLIGHT_MARGIN_BUFFER / levMax + TAKER_FEE_RESERVE))
      : null;
  const maxSize =
    maxNotional === null ? null : sizeMode === 'usdt' ? maxNotional : ref && ref > 0 ? maxNotional / ref : null;
  const maxLabel =
    maxSize === null
      ? null
      : sizeMode === 'usdt'
        ? t('trade.single.maxUsd', { amount: fmtUsd(maxSize, 0) })
        : t('trade.single.maxBase', { amount: qtyGrouped(maxSize, 4), base: base ?? '' });

  const margin = preview.previews
    ? estimateMargin(preview.previews, positions.data?.positions, account.data?.positionMode)
    : null;
  // Held on the last quote while the next loads, as PairTicket does: blanking
  // between quotes made the margin blink. The send gate checks the quote itself.
  const quoted = !!preview.previews && !preview.isError;
  const canFundOk = perpFundVerdict(margin, available, quoted);
  const canFundShown = !(type === 'LIMIT' && reduceOnly) && !p?.reduceOnly;

  const resetCoin = () => {
    setUnitPinned(false);
    setSizeStr('');
    setTypedPrice(null);
  };

  const isLong = side === 'BUY';
  // keepPreviousData serves the last coin's rows while a new coin loads; none
  // of those may be picked for this one.
  const venueRules = venues.isPlaceholderData ? [] : (venues.data ?? []).filter((r) => r.base === base);
  const decorate = (acts: ActionInput[]): ActionInput[] =>
    twapOn ? acts.map((a) => (a.kind === 'open-limit' ? { ...a, pegToTouch: true } : a)) : acts;

  if (run) return <RunPanel run={run} onExit={onExit ?? (() => setRun(null))} />;

  return (
    <div className="flex flex-col gap-4">
      <CoinCombobox
        value={base}
        search={{ minVenues: 1 }}
        aside={
          base && ref ? (
            <span className="num text-[11px] text-ink-400">
              {base} {fmtPrice(ref)}
            </span>
          ) : undefined
        }
        onSelect={(coin) => {
          if (coin === base) return;
          setBase(coin);
          setSymbol(null);
          resetCoin();
        }}
      />

      <VenueSelect
        tone={isLong ? 'long' : 'short'}
        onTone={(d) => setSide(d === 'long' ? 'BUY' : 'SELL')}
        value={symbol}
        otherValue={null}
        onPick={(next) => setSymbol(next || null)}
        venues={venueRules}
        loading={base !== null && (venues.isPending || venues.isPlaceholderData)}
      />

      <SegmentedToggle<'MARKET' | 'LIMIT'>
        ariaLabel={t('trade.single.orderType')}
        fill
        value={type}
        onChange={setType}
        options={[
          { value: 'LIMIT', label: t('trade.single.limit') },
          { value: 'MARKET', label: t('trade.single.market') },
        ]}
      />

      <label className="flex items-center gap-2 text-[11.5px] text-ink-200">
        <input
          type="checkbox"
          className="chk"
          checked={reduceOnly && type === 'LIMIT'}
          disabled={type !== 'LIMIT'}
          onChange={(e) => setReduceOnly(e.target.checked)}
        />
        {t('trade.single.reduceOnly')}
      </label>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <FieldLabel htmlFor="ticket-size">{t('common.size')}</FieldLabel>
          {maxLabel && (
            <button
              type="button"
              title={t('trade.single.maxTitle')}
              onClick={() => setSizeStr(fieldValue(maxSize as number))}
              className="num text-[11px] text-link underline decoration-link/40 underline-offset-2 hover:text-ink-50"
            >
              {maxLabel}
            </button>
          )}
        </div>
        <AffixedInput
          affix={
            <SegmentedToggle<SizeMode>
              ariaLabel={t('trade.single.sizeMode')}
              className="seg-xs"
              value={sizeMode}
              onChange={(m) => {
                setUnitPinned(true);
                setSizeMode(m);
              }}
              options={[
                { value: 'base', label: base || t('trade.single.qty') },
                { value: 'usdt', label: 'USDT' },
              ]}
            />
          }
        >
          <input
            id="ticket-size"
            className={`input num pr-[124px] ${sizeErr ? '!border-rose-500/60' : ''}`}
            inputMode="decimal"
            placeholder={
              sizeMode === 'usdt'
                ? t('trade.single.notionalPlaceholder')
                : base
                  ? t('trade.single.qtyBasePlaceholder', { base })
                  : t('trade.single.qty')
            }
            aria-invalid={sizeErr ? true : undefined}
            aria-describedby={sizeErr ? 'ticket-size-error' : undefined}
            value={sizeStr}
            onChange={(e) => setSizeStr(e.target.value)}
          />
        </AffixedInput>
        {sizeErr && (
          <p id="ticket-size-error" role="alert" className="text-[11px] text-rose-300">
            {sizeErr}
          </p>
        )}
      </div>

      {type === 'LIMIT' && (
        <TwapArea
          on={twap.on}
          onToggle={twap.setOn}
          input={twap.input}
          onInput={twap.setInput}
          preview={twapPreview}
          impact={impact}          waiting={twapWait}
          coin={base ?? ''}
        />
      )}

      {twapOn && (
        <MakerSettings
          legs={null}
          symbols={symbol ? [symbol] : undefined}
          makerLeg="auto"
          autoPick={null}
          onMakerLeg={() => undefined}
          takerAfter={taker.takerAfter}
          onTakerAfter={taker.pick}
          takerCapSec={plan?.takerAfterSec ?? null}
          repegBehindBp={repeg}
          repegLocked={false}
          onRepeg={(v) => setRepeg(v === 2 || v === 5 || v === 10 ? v : null)}
        />
      )}

      {type === 'LIMIT' && !twapOn && symbol && (
        <div className="flex flex-col gap-1.5">
          <LimitPriceBox
            bookPrice={autoPrice}
            value={typedPrice}
            onChange={setTypedPrice}
            tick={tick ?? '0.01'}
            unit={p?.fees?.quote ?? 'USDT'}
          />
          <span className="text-[10.5px] text-ink-400">{t('trade.single.postOnlyNote')}</span>
        </div>
      )}

      {action && (
        <>
          {/* The order summary every perp venue shows under its form: one
              list, a line a figure, nothing to unfold. */}
          {/* The close-single card's look: a headline figure — the margin this
              order needs, against what is free — then the order, then its fee
              and leverage, ruled apart. */}
          <section aria-label={t('pairTicket.bits.summary')} className={`transition-opacity ${estimating ? 'opacity-60' : ''}`}>
            <EstimateCard dataUpdatedAt={preview.dataUpdatedAt} estimating={estimating} isError={preview.isError}>
              {p ? (
                <>
                  {canFundShown ? (
                    <EstimateHeadline
                      label={<HoverCard label={t('pairTicket.result.marginRequired')} widthPx={260}>{t('trade.single.marginTitle')}</HoverCard>}
                      sub={
                        !Number.isFinite(available) ? undefined : margin?.confident && quoted && margin.gateRequired > 0 ? (
                          <>
                            {t('pairTicket.borosBits.availableMargin')}{' '}
                            <BeforeAfter before={fmtUsd(available)} after={fmtUsd(available - margin.gateRequired)} tone={canFundOk === false ? 'text-guava' : 'text-ink-200'} />
                          </>
                        ) : (
                          t('pairTicket.result.availableOf', { usd: fmtUsd(available) })
                        )
                      }
                      value={margin && margin.confident && quoted ? fmtUsd(margin.required) : '—'}
                      tone={canFundOk === false ? 'text-guava' : 'text-ink-50'}
                    />
                  ) : (
                    <EstimateHeadline label={t('trade.single.orderValue')} value={p.estNotional > 0 ? fmtUsd(p.estNotional) : '—'} />
                  )}
                  <div className="flex flex-col gap-1.5 border-t border-ink-800/80 pt-2">
                    {canFundShown && <EstimateRow label={t('trade.single.orderValue')} value={p.estNotional > 0 ? fmtUsd(p.estNotional) : '—'} />}
                    {/* Sized in dollars, the coin amount is news; sized in the coin, it repeats the box. */}
                    {sizeMode === 'usdt' && (
                      <EstimateRow label={t('common.size')} value={p.qty ? `${qtyGrouped(p.qty)} ${parseSymbol(p.symbol).base}` : '—'} />
                    )}
                    {type === 'MARKET' && p.fillEstimate ? (
                      <EstimateRow
                        label={t('trade.single.estPrice')}
                        value={
                          <>
                            {padTwo(sigGrouped(p.fillEstimate.avgPrice))} <span className="text-ink-400">({fmtPct(Math.max(0, p.fillEstimate.slippagePct) / 100, 3)})</span>
                          </>
                        }
                      />
                    ) : null}
                    {/* The walk ran past the book: the tail of the size was priced at
                        the last level, so the price above is partly a guess. Said
                        inline — a tooltip is not a warning. */}
                    {type === 'MARKET' && p.fillEstimate?.partialDepth && p.violations.length === 0 && (
                      <span className="text-[11px] text-amber-400">
                        {t('pairTicket.bits.partialDepth', { venue: prettyVenue(parseSymbol(p.symbol).exchange) })}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-col gap-1.5 border-t border-ink-800/80 pt-2">
                    <EstimateRow
                      label={t('trade.single.estFee')}
                      sub={type === 'LIMIT' ? t('pairTicket.bits.maker') : t('trade.ticketEstimate.taker')}
                      value={fmtTradeCost(
                        type === 'LIMIT' ? (p.fees?.est.maker ?? p.fees?.est.taker ?? null) : (p.fees?.est.taker ?? p.fees?.est.maker ?? null),
                        p.fees?.quote,
                      )}
                    />
                    <EstimateRow
                      label={t('trade.single.leverage')}
                      value={<LeverageValue text={levMax > 0 ? `${levMax}x` : symbol ? t('common.loading') : null} />}
                    />
                  </div>
                  {twapOn && <span className="text-[11px] text-ink-400">{t('pairTicket.result.wholeRun')}</span>}
                  {sizeMode === 'usdt' && p.estNotional > 0 && p.estNotional < sizeNum - 1e-9 && (
                    <span className="text-[11px] text-amber-400">{t('trade.single.realNotional', { amount: fmtUsd(p.estNotional) })}</span>
                  )}
                  {canFundShown && canFundOk === false && margin && (
                    <NoticeLine tone="block">{t('pairTicket.result.shortMargin', { usd: fmtUsd(margin.gateRequired) })}</NoticeLine>
                  )}
                </>
              ) : (
                <div className="text-[11px]">
                  <PreviewFallback isError={preview.isError} error={preview.error} />
                </div>
              )}
            </EstimateCard>
          </section>
          {sliceMin && <p className="text-[11px] text-rose-400">{sliceMin}</p>}
          {p && (
            <ViolationList violations={sliceMin ? p.violations.filter((v) => !/rounds down to zero/.test(v.message)) : p.violations} warnings={p.warnings} />
          )}
        </>
      )}

      <div className="sticky bottom-0 z-10 flex flex-col gap-1.5 bg-ink-950 pb-1 pt-2">
        <ExecuteControl
          scope="ticket-single"
          actions={actions}
          hoverCard={false}
          tone={isLong ? 'buy' : 'sell'}
          label={
            <>
              {twapOn ? t('trade.twap.area.start') : t('trade.single.executeNow')}
              <ChevronRight size={14} aria-hidden />
            </>
          }
          buttonClassName="w-full"
          extraDisabled={(Boolean(symbol) && levMax === 0) || twapBlocked || takerBlocked || twapWait}
          decorate={decorate}
          dealOpts={
            twapOn ? { makerLeg: 'auto', repegBehindBp: repeg, timeoutSec: taker.sec } : undefined
          }
          twap={twapControlOf(twapOn, plan, twapBlocked || takerBlocked)}
          intentKey={JSON.stringify([
            symbol,
            side,
            type,
            sizeMode,
            sizeStr,
            typedPrice,
            reduceOnly,
            twapOn ? [twap.input, taker.takerAfter, repeg] : null,
          ])}
          onRun={setRun}
          onExecuted={() => {
            setSizeStr('');
            setTypedPrice(null);
          }}
          detail={levMax > 0 ? <>{t('trade.single.levDetail', { lev: levMax })}</> : undefined}
        />
        <span className="text-[11px] text-ink-400">{t('trade.single.notHedged')}</span>
      </div>
    </div>
  );
}
