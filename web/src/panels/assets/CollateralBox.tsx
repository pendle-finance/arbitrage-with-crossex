import { useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { ChevronDown, MoreHorizontal } from 'lucide-react';
import { usePatchAssetPrefs, usePositions, useSymbolDetail } from '../../api/queries';
import type { CrossexPosition } from '../../api/types';
import { TokenIcon } from '../../components/AssetIcon';
import { DropdownMenu } from '../../components/DropdownMenu';
import { SignedNumber } from '../../components/SignedNumber';
import { fmtTokenAmount, fmtUsd } from '../../lib/fmt';
import { gateNumber } from '../../lib/liquidation';
import { hedgeOffText } from '../../trade/HedgeOrder';
import { bookKey, useBookId } from '../bookId';
import { useTrackedAddress } from '../trackedAddress';
import { BlockedOpen, LegName } from './AssetCard';
import { perpKey, type ExclusionSlice, type HedgeSlice } from './assetModel';
import { addToMark, shareText, type HedgeMark, type HedgeState } from './collateralHedge';
import { HedgeWindow, type HeldShort } from './HedgeWindow';
import { useCollateralHedge, useWatchedWallet } from './useCollateralHedge';

const MOVE = 0.1;
const usd0 = (value: number) => fmtUsd(value, 0);

interface Props {
  coin: string;
  heldShorts: readonly HeldShort[];
  /** Each hedge short's funding and fees, as the card's totals count them. */
  costs?: ReadonlyMap<string, HedgeSlice>;
  onCloseHedge: (position: CrossexPosition, mark: HedgeMark) => void;
}

export function CollateralBox({ coin, heldShorts, costs, onCloseHedge }: Props) {
  const { t } = useTranslation();
  const view = useCollateralHedge(coin);
  const watched = useWatchedWallet();
  const { address } = useTrackedAddress();
  const positions = usePositions();
  const savePrefs = usePatchAssetPrefs(bookKey(useBookId(address)));
  const [open, setOpen] = useState(false);
  const [hedging, setHedging] = useState(false);

  const hedgeWindow = hedging ? <HedgeWindow coin={coin} heldShorts={heldShorts} onClose={() => setHedging(false)} /> : null;
  const { state, priceUsd } = view;
  if (!state) return hedgeWindow;
  const { collateral, hedged, marks } = state;
  const hasHedge = marks.length > 0;
  if (!hasHedge && !(collateral !== null && collateral > 0)) return hedgeWindow;

  const loss = (qty: number) => (priceUsd === null ? null : usd0(qty * priceUsd * MOVE));
  const hover = (() => {
    if (collateral === 0) {
      const usd = loss(hedged);
      return usd === null ? undefined : t('assetCard.hedgeBox.nothingOnBorosTitle', { coin, usd });
    }
    const qty = state.level === 'under' ? state.left : state.level === 'over' ? state.over : null;
    const usd = qty === null ? null : loss(qty);
    if (qty === null || usd === null) return undefined;
    const key = state.level === 'under' ? 'assetCard.hedgeBox.underTitle' : 'assetCard.hedgeBox.overTitle';
    return t(key, { qty: fmtTokenAmount(qty), coin, usd });
  })();

  const showHedge = !watched && (state.level === 'under' || view.sending || view.closing);
  const hedgeLabel = view.sending
    ? t('assetCard.hedgeBox.hedging')
    : view.closing
      ? t('assetCard.hedgeBox.closing')
      : t('assetCard.hedgeBox.hedge');
  const offText =
    view.off?.code === 'closing'
      ? t('assetCard.hedgeBox.useAsHedgeClosing')
      : view.off && view.off.code !== 'sending'
        ? hedgeOffText(t, view.off)
        : undefined;
  const busyText = view.sending
    ? t('assetCard.hedgeBox.useAsHedgeSending')
    : view.closing
      ? t('assetCard.hedgeBox.useAsHedgeClosing')
      : undefined;
  const livePosition = (symbol: string) => positions.data?.positions.find((p) => p.symbol === symbol);
  const remove = (symbol: string) => savePrefs.mutate({ exclusions: { [perpKey(symbol)]: null } });
  const toggle = () => setOpen((v) => !v);
  const titleClass = `text-[13.5px] font-semibold text-ink-50 ${hover ? 'tip-label cursor-help' : ''}`;

  return (
    <div className="mb-3 overflow-hidden rounded-lg border border-ink-700 bg-ink-950/40">
      <div
        className={`flex flex-wrap items-center gap-3 px-4 py-3 ${hasHedge ? 'cursor-pointer transition-colors hover:bg-ink-850/30' : ''}`}
        onClick={hasHedge ? toggle : undefined}
      >
        <span className="flex items-center gap-2">
          <TokenIcon symbol={coin} size={16} />
          {hasHedge ? (
            <button
              type="button"
              aria-expanded={open}
              className={titleClass}
              title={hover}
              onClick={(e) => {
                e.stopPropagation();
                toggle();
              }}
            >
              {t('assetCard.hedgeBox.title')}
            </button>
          ) : (
            <span className={titleClass} title={hover}>
              {t('assetCard.hedgeBox.title')}
            </span>
          )}
        </span>
        <span className="ml-auto" />
        <HedgedLine state={state} coin={coin} borosFailed={view.failed.boros} />
        {showHedge && (
          <span onClick={(e) => e.stopPropagation()}>
            <BlockedOpen reason={offText}>
              <button type="button" className="btn-ghost-xs" disabled={view.off !== null} onClick={() => setHedging(true)}>
                {hedgeLabel}
              </button>
            </BlockedOpen>
          </span>
        )}
        {hasHedge && (
          <span aria-hidden className={`pp-chevron transition-transform ${open ? 'rotate-180' : ''}`}>
            <ChevronDown size={14} aria-hidden />
          </span>
        )}
      </div>
      {open && hasHedge && (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[12.5px] [&_td]:border-t [&_td]:border-ink-800/70 [&_td]:px-3 [&_td]:py-[9px] [&_td:first-child]:pl-4 [&_td:last-child]:pr-4">
            <thead>
              <tr>
                <th className="th pl-4 text-left">{t('assetCard.hedgeBox.headHedge')}</th>
                <th className="th text-right">{t('assetCard.hedgeBox.headSize')}</th>
                <th className="th text-right">{t('assetCard.hedgeBox.headAvgPrice')}</th>
                <th className="th text-right">{t('assetCard.hedgeBox.headInitialMargin')}</th>
                <th className="th text-right">{t('assetCard.hedgeBox.headFunding')}</th>
                <th className="th text-right">{t('assetCard.hedgeBox.headFees')}</th>
                <th className="th text-right" title={t('assetCard.hedgeBox.pricePnlTitle')}>
                  <span className="tip-label cursor-help">{t('assetCard.hedgeBox.headPricePnl')}</span>
                </th>
                <th className="th" />
              </tr>
            </thead>
            <tbody>
              {marks.map((mark) => {
                const cost = costs?.get(mark.symbol);
                return (
                  <tr key={mark.symbol}>
                    <td className="whitespace-nowrap">
                      <LegName venue={mark.exchange} kind="perp" side="SHORT" base={coin} />
                    </td>
                    <td className="num whitespace-nowrap text-right text-ink-400">
                      <Trans
                        i18nKey="assetCard.hedgeBox.sizeOf"
                        values={{ qty: `<w>${fmtTokenAmount(mark.size)}</w>`, total: fmtTokenAmount(mark.positionQty), coin }}
                        components={{ w: <span className="text-ink-100" /> }}
                      />
                    </td>
                    <td className="num whitespace-nowrap text-right text-ink-100">{fmtUsd(mark.at)}</td>
                    <td className="num whitespace-nowrap text-right text-ink-100">
                      {mark.initialMarginUsd === null ? '—' : fmtUsd(mark.initialMarginUsd)}
                    </td>
                    <td className="num whitespace-nowrap text-right">
                      {cost ? <SignedNumber value={cost.fundingUsd} format={fmtUsd} /> : '—'}
                    </td>
                    <td className="num whitespace-nowrap text-right text-ink-100">
                      {cost ? fmtUsd(cost.feesUsd) : '—'}
                    </td>
                    {/* Dim: it offsets the collateral's own move and is not in PnL. */}
                    <td className="num whitespace-nowrap text-right opacity-60">
                      {mark.pricePnlUsd === null ? '—' : <SignedNumber value={mark.pricePnlUsd} format={fmtUsd} />}
                    </td>
                    <td className="whitespace-nowrap text-right">
                      {!watched && (
                        <span className="inline-flex items-center gap-1">
                          <BlockedOpen reason={busyText}>
                            <button
                              type="button"
                              className="btn-ghost-xs"
                              disabled={view.sending || view.closing || savePrefs.isPending}
                              onClick={() => remove(mark.symbol)}
                            >
                              {t('assetCard.hedgeBox.remove')}
                            </button>
                          </BlockedOpen>
                          <button
                            type="button"
                            className="btn-ghost-xs hover:!border-guava/50 hover:!text-guava"
                            disabled={!livePosition(mark.symbol)}
                            onClick={() => {
                              const position = livePosition(mark.symbol);
                              if (position) onCloseHedge(position, mark);
                            }}
                          >
                            {t('assetCard.hedgeBox.close')}
                          </button>
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {hedgeWindow}
    </div>
  );
}

function HedgedLine({ state, coin, borosFailed }: { state: HedgeState; coin: string; borosFailed: boolean }) {
  const { t } = useTranslation();
  const { collateral, hedged } = state;
  if (collateral === null) {
    return (
      <span className="num text-[12.5px] text-ink-300">
        {t('assetCard.hedgeBox.hedgedOnly', { qty: fmtTokenAmount(hedged), coin })}
        {borosFailed && (
          <>
            {' '}
            <span className="ml-1 text-ink-500">{t('assetCard.hedgeBox.borosNotLoaded')}</span>
          </>
        )}
      </span>
    );
  }
  if (collateral === 0) {
    return (
      <span className="num text-[12.5px] text-amber-400">
        {t('assetCard.hedgeBox.nothingOnBoros', { qty: fmtTokenAmount(hedged), coin })}
      </span>
    );
  }
  return (
    <span className="num text-[12.5px] text-ink-300">
      <Trans
        i18nKey="assetCard.hedgeBox.hedged"
        values={{
          hedged: fmtTokenAmount(hedged),
          collateral: fmtTokenAmount(collateral),
          coin,
          share: shareText(state.share ?? 0),
        }}
        components={{ w: <span className="text-ink-50" />, s: <span className={state.level === 'over' ? 'text-amber-400' : undefined} /> }}
      />
    </span>
  );
}

interface MenuProps {
  coin: string;
  symbol: string;
  free: number;
  entry: number;
  onMark: (symbol: string, mark: ExclusionSlice) => void;
}

export function UseAsHedgeMenu({ coin, symbol, free, entry, onMark }: MenuProps) {
  const { t } = useTranslation();
  const view = useCollateralHedge(coin);
  const watched = useWatchedWallet();
  const positions = usePositions();
  const rule = useSymbolDetail(symbol);
  if (watched) return null;
  const { state } = view;
  const left = state?.left ?? null;
  const take = left === null ? 0 : Math.min(free, left);
  const shortQty = Math.abs(gateNumber(positions.data?.positions.find((p) => p.symbol === symbol)?.positionQty) ?? 0);
  const lot = rule.data?.lotSize ?? null;
  const mark =
    state && lot !== null && shortQty > 0 && entry > 0 && take > 0
      ? addToMark(state.marks.find((m) => m.symbol === symbol), take, { qty: shortQty, entry }, lot)
      : null;
  const reason = (() => {
    if (view.sending) return t('assetCard.hedgeBox.useAsHedgeSending');
    if (view.closing) return t('assetCard.hedgeBox.useAsHedgeClosing');
    if (!state) return hedgeOffText(t, { code: 'not-read', what: 'positions', failed: view.failed.positions || view.failed.marks });
    if (!(entry > 0) || !(shortQty > 0)) return hedgeOffText(t, { code: 'not-read', what: 'positions', failed: positions.isError });
    if (state.collateral === null) return hedgeOffText(t, { code: 'not-read', what: 'boros', failed: view.failed.boros });
    if (state.collateral === 0) return hedgeOffText(t, { code: 'no-collateral' });
    if (!(take > 0)) return t('assetCard.hedgeBox.useAsHedgeAllHedged', { coin });
    if (lot === null) return hedgeOffText(t, { code: 'not-read', what: 'rule', failed: rule.isError });
    if (!mark) return t('assetCard.hedgeBox.useAsHedgeAllHedged', { coin });
    return undefined;
  })();
  const select = () => {
    if (reason === undefined && mark) onMark(symbol, mark);
  };
  return (
    <DropdownMenu
      label={t('assetCard.moreActions')}
      trigger={<MoreHorizontal size={12} aria-hidden />}
      triggerClassName="btn-ghost-xs !px-1.5"
      items={[{ label: t('assetCard.hedgeBox.useAsHedge'), onSelect: select, disabledReason: reason }]}
    />
  );
}
