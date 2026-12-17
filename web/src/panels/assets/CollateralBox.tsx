import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, MoreHorizontal } from 'lucide-react';
import { useBorosMargin, usePatchAssetPrefs, usePositions } from '../../api/queries';
import type { CrossexPosition } from '../../api/types';
import { TokenIcon, VenueIcon } from '../../components/AssetIcon';
import { Chip } from '../../components/Chip';
import { DropdownMenu } from '../../components/DropdownMenu';
import { SignedNumber } from '../../components/SignedNumber';
import { fmtUsd, prettyVenue, qtyGrouped } from '../../lib/fmt';
import { hedgeOffText } from '../../trade/HedgeOrder';
import { bookKey, useBookId } from '../bookId';
import { useActiveWallet, useTrackedAddress } from '../trackedAddress';
import { perpKey, type ExclusionSlice } from './assetModel';
import { addToMark, shareText, type HedgeMark, type HedgeState } from './collateralHedge';
import { HedgeWindow, type HeldShort } from './HedgeWindow';
import { useCollateralHedge } from './useCollateralHedge';

const MOVE = 0.1;
const usd0 = (value: number) => fmtUsd(value, 0);

interface Props {
  coin: string;
  heldShorts: readonly HeldShort[];
  onCloseHedge: (position: CrossexPosition, mark: HedgeMark) => void;
}

export function CollateralBox({ coin, heldShorts, onCloseHedge }: Props) {
  const { t } = useTranslation();
  const view = useCollateralHedge(coin);
  const watched = useActiveWallet().viewOnly;
  const { address } = useTrackedAddress();
  const margin = useBorosMargin(address);
  const positions = usePositions();
  const savePrefs = usePatchAssetPrefs(bookKey(useBookId(address)));
  const [open, setOpen] = useState(false);
  const [hedging, setHedging] = useState(false);

  const { state, priceUsd } = view;
  if (!state) return null;
  const { collateral, hedged, marks } = state;
  const hasHedge = marks.length > 0;
  if (!hasHedge && !(collateral !== null && collateral > 0)) return null;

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
    return t(key, { qty: qtyGrouped(qty), coin, usd });
  })();

  const showHedge = !watched && (state.level === 'under' || view.sending);
  const offText = view.off && view.off.code !== 'sending' ? hedgeOffText(t, view.off) : undefined;
  const livePosition = (symbol: string) => positions.data?.positions.find((p) => p.symbol === symbol);
  const remove = (symbol: string) => savePrefs.mutate({ exclusions: { [perpKey(symbol)]: null } });

  return (
    <div className="mb-3 overflow-hidden rounded-lg border border-ink-700 bg-ink-950/40">
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <span className="flex items-center gap-2">
          <TokenIcon symbol={coin} size={16} />
          <span className={`text-[13.5px] font-semibold text-ink-50 ${hover ? 'tip-label cursor-help' : ''}`} title={hover}>
            {t('assetCard.hedgeBox.title')}
          </span>
        </span>
        <span className="ml-auto" />
        <HedgedLine state={state} coin={coin} borosFailed={margin.isError} />
        {showHedge && (
          <span title={offText}>
            <button type="button" className="btn-ghost-xs" disabled={view.off !== null} onClick={() => setHedging(true)}>
              {view.sending ? t('assetCard.hedgeBox.hedging') : t('assetCard.hedgeBox.hedge')}
            </button>
          </span>
        )}
        {hasHedge && (
          <button
            type="button"
            className="btn-ghost-xs !px-1.5"
            aria-expanded={open}
            aria-label={t('assetCard.hedgeBox.title')}
            onClick={() => setOpen((v) => !v)}
          >
            <span aria-hidden className={`pp-chevron transition-transform ${open ? 'rotate-180' : ''}`}>
              <ChevronDown size={14} aria-hidden />
            </span>
          </button>
        )}
      </div>
      {open && hasHedge && (
        <table className="w-full border-collapse text-[12.5px] [&_td]:border-t [&_td]:border-ink-800/70 [&_td]:px-3 [&_td]:py-[9px] [&_td:first-child]:pl-4 [&_td:last-child]:pr-4">
          <thead>
            <tr>
              <th className="th pl-4 text-left">{t('assetCard.hedgeBox.headHedge')}</th>
              <th className="th text-right">{t('assetCard.hedgeBox.headSize')}</th>
              <th className="th text-right">{t('assetCard.hedgeBox.headAvgPrice')}</th>
              <th className="th text-right">{t('assetCard.hedgeBox.headInitialMargin')}</th>
              <th className="th text-right">{t('assetCard.hedgeBox.headPricePnl')}</th>
              <th className="th" />
            </tr>
          </thead>
          <tbody>
            {marks.map((mark) => (
              <tr key={mark.symbol}>
                <td className="whitespace-nowrap">
                  <span className="inline-flex items-center gap-2">
                    <VenueIcon venue={mark.exchange} size={14} />
                    <span className="text-ink-50">{prettyVenue(mark.exchange)}</span>
                    <Chip sm tone="red">
                      {t('common.shortUpper')}
                    </Chip>
                  </span>
                </td>
                <td className="num whitespace-nowrap text-right text-ink-100">
                  {t('assetCard.hedgeBox.sizeOf', { qty: qtyGrouped(mark.size), total: qtyGrouped(mark.positionQty), coin })}
                </td>
                <td className="num whitespace-nowrap text-right text-ink-100">{fmtUsd(mark.at)}</td>
                <td className="num whitespace-nowrap text-right text-ink-100">
                  {mark.initialMarginUsd === null ? '—' : usd0(mark.initialMarginUsd)}
                </td>
                <td className="num whitespace-nowrap text-right">
                  {mark.pricePnlUsd === null ? '—' : <SignedNumber value={mark.pricePnlUsd} format={usd0} />}
                </td>
                <td className="whitespace-nowrap text-right">
                  {!watched && (
                    <span className="inline-flex items-center gap-1">
                      <span title={view.sending ? t('assetCard.hedgeBox.useAsHedgeSending') : undefined}>
                        <button
                          type="button"
                          className="btn-ghost-xs"
                          disabled={view.sending || savePrefs.isPending}
                          onClick={() => remove(mark.symbol)}
                        >
                          {t('assetCard.hedgeBox.remove')}
                        </button>
                      </span>
                      <button
                        type="button"
                        className="btn-ghost-xs"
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
            ))}
          </tbody>
        </table>
      )}
      {hedging && <HedgeWindow coin={coin} heldShorts={heldShorts} onClose={() => setHedging(false)} />}
    </div>
  );
}

function HedgedLine({ state, coin, borosFailed }: { state: HedgeState; coin: string; borosFailed: boolean }) {
  const { t } = useTranslation();
  const { collateral, hedged } = state;
  if (collateral === null) {
    return (
      <span className="num text-[12.5px] text-ink-300">
        {t('assetCard.hedgeBox.hedgedOnly', { qty: qtyGrouped(hedged), coin })}
        {borosFailed && <span className="ml-2 text-ink-500">{t('assetCard.hedgeBox.borosNotLoaded')}</span>}
      </span>
    );
  }
  if (collateral === 0) {
    return (
      <span className="num text-[12.5px] text-amber-400">
        {t('assetCard.hedgeBox.nothingOnBoros', { qty: qtyGrouped(hedged), coin })}
      </span>
    );
  }
  const tone = state.level === 'over' ? 'text-amber-400' : 'text-ink-300';
  return (
    <span className={`num text-[12.5px] ${tone}`}>
      {t('assetCard.hedgeBox.hedged', {
        hedged: qtyGrouped(hedged),
        collateral: qtyGrouped(collateral),
        coin,
        share: shareText(state.share ?? 0),
      })}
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
  const watched = useActiveWallet().viewOnly;
  if (watched) return null;
  const { state } = view;
  const left = state?.left ?? null;
  const take = left === null ? 0 : Math.min(free, left);
  const reason = (() => {
    if (view.sending) return t('assetCard.hedgeBox.useAsHedgeSending');
    if (!state || !(entry > 0)) return t('common.loading');
    if (state.collateral === null) return hedgeOffText(t, { code: 'not-read', what: 'boros' });
    if (state.collateral === 0) return hedgeOffText(t, { code: 'no-collateral' });
    if (!(take > 0)) return t('assetCard.hedgeBox.useAsHedgeAllHedged', { coin });
    return undefined;
  })();
  const select = () => {
    if (reason !== undefined || !state) return;
    onMark(symbol, addToMark(state.marks.find((m) => m.symbol === symbol), take, entry));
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
