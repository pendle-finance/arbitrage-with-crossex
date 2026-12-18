import { useState, type ComponentProps, type ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { useAccount, usePositions } from '../api/queries';
import type { ActionInput, DealRequest } from '../api/types';
import type { ResultValueTone } from '../components/ResultBox';
import { joinSentences, localizeServerText } from '../i18n/serverMessages';
import { fmtUsd, padTwo, prettyVenue, qtyGrouped, sigGrouped } from '../lib/fmt';
import { fmtLinePrice, lineFor, liquidationLines, liquidationWithShort, type LiquidationView } from '../lib/liquidation';
import { HEDGE_DEAL_PREFIXES, hedgeSizeOf, shareText, type HedgeOff, type HedgeRead, type HedgeRun } from '../panels/assets/collateralHedge';
import type { CollateralHedgeView } from '../panels/assets/useCollateralHedge';
import { ExecuteControl } from './ExecuteControl';
import { BeforeAfter, EstimateCard, EstimateRow, fillSlippageUsd, NoticeLine, perpFundVerdict, ThinBookNotice } from './PairTicketBits';
import { estFeeOf, estimateMargin } from './previewBits';
import { hedgeIntentKey, settleSavedHedges, type HedgeResult, type HedgeRunApi } from './useHedgeRun';
import { usePreviewDebounced } from './usePreview';

const SCOPE = 'hedge-collateral';

export type HedgeLayout = 'step' | 'window' | 'retry';

const RUN_NAME: Record<HedgeRun, 'trade.hedge.runs.realize' | 'trade.hedge.runs.delever' | 'trade.hedge.runs.clearDebt' | 'trade.hedge.runs.move'> = {
  realize: 'trade.hedge.runs.realize',
  delever: 'trade.hedge.runs.delever',
  clearDebt: 'trade.hedge.runs.clearDebt',
  move: 'trade.hedge.runs.move',
};

const NOT_LOADED: Record<HedgeRead, 'trade.hedge.off.borosNotLoaded' | 'trade.hedge.off.positionsNotLoaded' | 'trade.hedge.off.marksNotLoaded' | 'trade.hedge.off.rulesNotLoaded'> = {
  boros: 'trade.hedge.off.borosNotLoaded',
  positions: 'trade.hedge.off.positionsNotLoaded',
  marks: 'trade.hedge.off.marksNotLoaded',
  rule: 'trade.hedge.off.rulesNotLoaded',
};

export function hedgeOffText(t: TFunction, off: HedgeOff): string {
  switch (off.code) {
    case 'watched':
      return t('common.viewOnly');
    case 'sending':
      return t('trade.hedge.off.hedging');
    case 'closing':
      return t('trade.hedge.off.closing');
    case 'run':
      return t(off.stopped ? 'trade.hedge.off.runUnfinished' : 'trade.hedge.off.runWorking', { run: t(RUN_NAME[off.run]) });
    case 'not-read':
      return off.failed ? t(NOT_LOADED[off.what]) : t('common.loading');
    case 'no-collateral':
      return t('trade.hedge.off.noCollateral');
    case 'all-hedged':
      return t('trade.hedge.off.alreadyHedged');
    case 'long-everywhere':
      return t('trade.hedge.off.longEverywhere', { coin: off.coin });
    case 'below-min':
      return t('trade.hedge.off.belowMin', { venue: prettyVenue(off.exchange), min: qtyGrouped(off.minSize), coin: off.coin });
  }
}

function HedgeBeforeAfter({ before, ...rest }: ComponentProps<typeof BeforeAfter>) {
  return <BeforeAfter before={<span className="text-ink-400">{before}</span>} {...rest} />;
}

export interface HedgeResultLine {
  value: string;
  valueTone?: ResultValueTone;
  notes: string[];
}

export function hedgeResultLine(t: TFunction, result: HedgeResult, coin: string, more = true): HedgeResultLine | null {
  const qty = qtyGrouped(result.size);
  switch (result.status) {
    case 'idle':
      return null;
    case 'sending':
      return { value: t('trade.hedge.result.sending'), notes: [] };
    case 'checking':
      return { value: t('trade.hedge.result.checking'), valueTone: 'gold', notes: [t('trade.hedge.result.checkingLine')] };
    case 'filled':
      return {
        value: t('trade.hedge.result.filled', { qty: qtyGrouped(result.filled), coin, price: result.price === null ? '—' : padTwo(sigGrouped(result.price)) }),
        notes: [],
      };
    case 'part':
      return {
        value: t('trade.hedge.result.part', { filled: qtyGrouped(result.filled), qty, coin }),
        valueTone: 'gold',
        notes: [t(more ? 'trade.hedge.result.partLeft' : 'trade.hedge.result.partRest', { left: qtyGrouped(result.size - result.filled), coin })],
      };
    case 'refused': {
      const reason = result.reason ?? '';
      const sentence = result.exchangeRefused ? (reason ? joinSentences(t('trade.hedge.result.exchangeRefused'), reason) : t('trade.hedge.result.exchangeRefused')) : reason;
      return { value: t('trade.hedge.result.refused', { qty, coin }), valueTone: 'red', notes: sentence ? [sentence] : [] };
    }
    case 'nothing':
      return { value: t('trade.hedge.result.notFilled'), valueTone: 'gold', notes: [] };
  }
}

function liquidationText(t: TFunction, view: LiquidationView | null, coin: string): string {
  const line = view ? lineFor(view, coin) : null;
  if (line === null) return t('trade.hedge.rows.noEstimate');
  return line === 'far' ? t('trade.hedge.rows.noPrice') : fmtLinePrice(line.price);
}

interface Props {
  coin: string;
  view: CollateralHedgeView;
  qty: string;
  run: HedgeRunApi;
  layout: HedgeLayout;
  offText?: string | null;
  holdMs?: number;
  children?: ReactNode;
}

export function HedgeOrder({ coin, view, qty, run, layout, offText = null, holdMs, children }: Props) {
  const { t } = useTranslation();
  const account = useAccount();
  const positions = usePositions();
  const [capped, setCapped] = useState<{ qty: string; text: string } | null>(null);
  const [notSent, setNotSent] = useState<string | null>(null);

  const symbol = view.venue?.symbol ?? null;
  const leverage = view.rule?.leverageMax ?? 0;
  const size = Number(qty);
  const action: ActionInput | null =
    symbol && size > 0 && leverage > 0 ? { kind: 'open-market', symbol, side: 'SELL', qty, leverage } : null;
  const actions = action ? [action] : null;
  const preview = usePreviewDebounced(SCOPE, actions, { debounceMs: 400, refetchInterval: 3_000 });
  const previews = preview.previews;
  const p = previews?.[0];

  const available = Number(account.data?.availableMargin ?? NaN);
  const margin = previews ? estimateMargin(previews, positions.data?.positions, account.data?.positionMode) : null;
  const marginBlocked = perpFundVerdict(margin, available, !!previews) === false;
  const violation = previews?.flatMap((preview) => preview.violations)[0];

  const shown = qtyGrouped(qty || 0);
  const status = run.result.status;
  const sendingText = layout === 'retry' ? t('trade.hedge.result.sending') : t('trade.hedge.button.shorting', { qty: shown, coin });
  const busyText = status === 'sending' ? sendingText : status === 'checking' ? t('trade.hedge.result.checking') : null;
  const buttonOff =
    busyText ??
    (capped && capped.qty === qty ? capped.text : null) ??
    offText ??
    (view.off ? hedgeOffText(t, view.off) : null) ??
    (size > 0 ? null : t('trade.hedge.off.enterSize')) ??
    (violation ? (violation.code === 'exceeds-book-depth' ? t('trade.hedge.off.bookTooThin') : localizeServerText(violation.message)) : null) ??
    (marginBlocked ? t('trade.hedge.off.notEnoughMargin') : null);

  const beforeSend = async (): Promise<Pick<DealRequest, 'collateral'> | null> => {
    setNotSent(null);
    setCapped(null);
    const saved = await settleSavedHedges(coin);
    if (saved !== 'clear') {
      setNotSent(t(saved === 'busy' ? 'errors.hedgeBusy' : 'trade.hedge.off.readFailed'));
      return null;
    }
    const fresh = await view.readMarks('before-send');
    if (!fresh || fresh.left === null || fresh.collateral === null || !view.rule) {
      setNotSent(t(fresh?.collateral === null ? 'trade.hedge.off.borosNotLoaded' : 'trade.hedge.off.readFailed'));
      return null;
    }
    const room = hedgeSizeOf(fresh.left, fresh.left, view.rule, view.priceUsd);
    if (!room.belowMin && Number(room.text) >= size) return { collateral: fresh.collateral.toFixed(12) };
    const none =
      fresh.collateral === 0
        ? hedgeOffText(t, { code: 'no-collateral' })
        : fresh.level === 'under' && view.venue
          ? hedgeOffText(t, { code: 'below-min', exchange: view.venue.exchange, coin, minSize: room.minSize })
          : t('trade.hedge.off.alreadyHedged');
    setCapped({ qty, text: room.belowMin ? none : t('trade.hedge.off.atMost', { qty: qtyGrouped(room.text), coin }) });
    return null;
  };

  const state = view.state;
  const collateral = state?.collateral ?? null;
  const hedged = state?.hedged ?? 0;
  const shareRow =
    collateral !== null && collateral > 0 ? (
      <EstimateRow
        label={t('trade.hedge.rows.share')}
        value={
          <>
            {size > 0 ? (
              <HedgeBeforeAfter before={shareText(hedged / collateral)} after={shareText((hedged + size) / collateral)} />
            ) : (
              shareText(hedged / collateral)
            )}
            {layout === 'step' && <span className="text-ink-400"> {t('trade.hedge.rows.shareOf', { qty: qtyGrouped(collateral), coin })}</span>}
          </>
        }
      />
    ) : null;

  const tiers = positions.data?.marginTiers ?? {};
  const before = account.data && positions.data ? liquidationLines(account.data, positions.data, {}, tiers) : null;
  const after =
    account.data && positions.data && symbol && view.venue && view.priceUsd !== null
      ? liquidationWithShort(account.data, positions.data, { base: coin, exchange: view.venue.exchange, symbol, qty: size, markPrice: view.priceUsd }, tiers)
      : null;
  const liquidationBefore = liquidationText(t, before, coin);
  const liquidationAfter = liquidationText(t, after, coin);

  const fee = p ? estFeeOf(p) : null;
  const rows = (
    <EstimateCard dataUpdatedAt={preview.dataUpdatedAt} estimating={preview.estimating} isError={preview.isError}>
      {layout === 'step' && (
        <>
          <EstimateRow
            label={t('trade.hedge.rows.order')}
            value={t('trade.hedge.rows.orderValue', { qty: shown, coin, venue: view.venue ? prettyVenue(view.venue.exchange) : '—' })}
          />
          <EstimateRow
            label={t('trade.hedge.rows.position')}
            value={<HedgeBeforeAfter before={qtyGrouped(hedged)} after={`${qtyGrouped(hedged + size)} ${coin}`} />}
          />
          {shareRow}
          <div className="border-t border-ink-700/60" />
        </>
      )}
      <EstimateRow
        label={t('trade.hedge.rows.marginRequired')}
        value={<span className={marginBlocked ? 'text-guava' : undefined}>{margin?.confident ? fmtUsd(margin.required) : '—'}</span>}
      />
      <EstimateRow
        label={t('trade.hedge.rows.available')}
        value={
          !Number.isFinite(available) ? (
            '—'
          ) : margin?.confident && margin.gateRequired > 0 ? (
            <HedgeBeforeAfter before={fmtUsd(available)} after={fmtUsd(available - margin.gateRequired)} tone={marginBlocked ? 'font-semibold text-guava' : 'font-semibold'} />
          ) : (
            fmtUsd(available)
          )
        }
      />
      <EstimateRow
        label={t('trade.hedge.rows.liquidation')}
        value={liquidationBefore === liquidationAfter ? liquidationBefore : <HedgeBeforeAfter before={liquidationBefore} after={liquidationAfter} />}
      />
      <EstimateRow label={t('trade.hedge.rows.fee')} value={fee === null ? '—' : fmtUsd(fee, 2)} />
      <EstimateRow label={t('trade.hedge.rows.slippage')} value={fillSlippageUsd(previews) ?? '—'} />
      {layout === 'window' && shareRow}
    </EstimateCard>
  );

  return (
    <div className="flex flex-col gap-3">
      {layout !== 'retry' && rows}
      <div className="flex flex-col gap-2">
        <ExecuteControl
          scope={SCOPE}
          actions={actions}
          tone="sell"
          hoverCard={false}
          buttonClassName="w-full"
          label={layout === 'retry' ? t('trade.hedge.button.tryAgain') : t('trade.hedge.button.short', { qty: shown, coin })}
          idPrefix={HEDGE_DEAL_PREFIXES[0]}
          intentKey={symbol ? hedgeIntentKey(symbol, qty) : undefined}
          offText={buttonOff}
          working={busyText !== null}
          sendingText={sendingText}
          beforeSend={beforeSend}
          onBusyChange={run.pressing}
          onSent={() => {
            if (!symbol) return;
            run.sent({
              symbol,
              size,
              refPrice: p?.refPrice?.value ?? p?.fillEstimate?.midPrice ?? null,
              intentKey: hedgeIntentKey(symbol, qty),
            });
          }}
          onRun={run.accepted}
          onSendFailed={run.failed}
          holdMs={holdMs}
        />
        <ThinBookNotice legs={previews ?? []} />
        {notSent && <NoticeLine tone="block">{notSent}</NoticeLine>}
        {children}
      </div>
    </div>
  );
}
