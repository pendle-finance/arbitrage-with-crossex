import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePatchAssetPrefs, usePositions, useSymbolDetail } from '../../api/queries';
import { Modal } from '../../components/Modal';
import { ResultBox, type ResultTone } from '../../components/ResultBox';
import { amountError } from '../../lib/amount';
import { fmtUsd, padTwo, prettyVenue, qtyGrouped, sigGrouped } from '../../lib/fmt';
import { gateNumber } from '../../lib/liquidation';
import { decimalsOf, stripZeros } from '../../lib/ticks';
import { HedgeOrder, hedgeOffText, hedgeResultLine } from '../../trade/HedgeOrder';
import { AffixedInput } from '../../trade/PairTicketBits';
import { HEDGE_RESEND_MS, useHedgeRun } from '../../trade/useHedgeRun';
import { bookKey, useBookId } from '../bookId';
import { useTrackedAddress } from '../trackedAddress';
import { perpKey, type ExclusionSlice } from './assetModel';
import { addToMark, hedgeSizeOf, shareText } from './collateralHedge';
import { useCollateralHedge } from './useCollateralHedge';

export interface HeldShort {
  symbol: string;
  qty: number;
}

interface Props {
  coin: string;
  heldShorts: readonly HeldShort[];
  onClose: () => void;
}

export function HedgeWindow({ coin, heldShorts, onClose }: Props) {
  const { t } = useTranslation();
  const view = useCollateralHedge(coin);
  const run = useHedgeRun(coin);
  const positions = usePositions();
  const { address } = useTrackedAddress();
  const savePrefs = usePatchAssetPrefs(bookKey(useBookId(address)));
  const [typed, setTyped] = useState<string | null>(null);
  const [baseline, setBaseline] = useState<number | null>(null);
  const [marksRead, setMarksRead] = useState(false);

  const { state, venue, rule } = view;
  const left = state?.left ?? null;
  const capText = view.size && view.size.size > 0 ? stripZeros(view.size.text) : null;
  const qty = typed ?? capText ?? '';
  const size = Number(qty);

  const status = run.result.status;
  const hedged = state?.hedged ?? null;
  useEffect(() => {
    if (status !== 'sending') return;
    setBaseline(hedged);
    setMarksRead(false);
  }, [status]);

  const ended = status === 'filled' || status === 'part';
  const moved = ended && hedged !== null && (baseline === null ? marksRead : hedged !== baseline);
  const readMarks = view.readMarks;
  useEffect(() => {
    if (!ended || moved) return;
    const read = () => void readMarks().then((fresh) => setMarksRead(fresh !== null));
    read();
    const timer = setInterval(read, HEDGE_RESEND_MS);
    return () => clearInterval(timer);
  }, [ended, moved, readMarks]);

  const onSize = (raw: string) => {
    const [whole, frac] = raw.split('.');
    const dp = rule ? decimalsOf(rule.lotSize) : null;
    setTyped(dp !== null && frac !== undefined && frac.length > dp ? `${whole}.${frac.slice(0, dp)}` : raw);
  };

  const windowOffText = (): string | null => {
    if (typed === null && view.off) return null;
    if (qty.trim() === '') return t('trade.hedge.off.enterSize');
    const bad = amountError(qty);
    if (bad) return bad;
    if (capText !== null && size > Number(capText)) return t('trade.hedge.off.atMost', { qty: qtyGrouped(capText), coin });
    if (!rule || !venue) return null;
    const typedSize = hedgeSizeOf(size, size, rule, view.priceUsd);
    return typedSize.belowMin
      ? hedgeOffText(t, { code: 'below-min', exchange: venue.exchange, coin, minSize: typedSize.minSize })
      : null;
  };

  const offered = [...heldShorts].filter((s) => s.qty > 0).sort((a, b) => b.qty - a.qty)[0] ?? null;
  const offeredRule = useSymbolDetail(offered?.symbol ?? null).data ?? null;
  const take = offered && left !== null ? Math.min(offered.qty, left) : 0;
  const short = positions.data?.positions.find((p) => p.symbol === offered?.symbol);
  const entry = gateNumber(short?.entryPrice) ?? 0;
  const shortQty = Math.abs(gateNumber(short?.positionQty) ?? 0);
  const newMark: ExclusionSlice | null =
    offered && offeredRule && take > 0 && entry > 0 && shortQty > 0
      ? addToMark(state?.marks.find((m) => m.symbol === offered.symbol), take, { qty: shortQty, entry }, offeredRule.lotSize)
      : null;
  const showOffer = offered !== null && take > 0 && !run.busy && !view.sending && !view.closing && (offeredRule === null || newMark !== null);
  const canUse = showOffer && newMark !== null && !savePrefs.isPending;

  const useAsHedge = () => {
    if (!offered || !canUse || !newMark || left === null) return;
    const closes = take >= left;
    savePrefs.mutate(
      { exclusions: { [perpKey(offered.symbol)]: newMark } },
      {
        onSuccess: () => {
          if (closes) onClose();
        },
      },
    );
  };

  const line = hedgeResultLine(t, run.result, coin);
  const result = (() => {
    if (!line || status === 'sending') return null;
    if (ended) {
      const { filled, price } = run.result;
      const share = moved && state?.share != null ? shareText(state.share) : null;
      const title =
        status === 'filled'
          ? t('trade.hedge.window.shorted', { qty: qtyGrouped(filled), coin, price: price === null ? '—' : padTwo(sigGrouped(price)) })
          : t('trade.hedge.window.shortedPart', { filled: qtyGrouped(filled), qty: qtyGrouped(run.result.size), coin });
      const rest = status === 'part' && state?.level !== 'under';
      const shareLine =
        share === null
          ? []
          : rest
            ? [t('trade.hedge.window.shareNow', { share }), t('trade.hedge.result.partRest', { left: qtyGrouped(run.result.size - filled), coin })]
            : [t(status === 'filled' ? 'trade.hedge.window.shareNow' : 'trade.hedge.window.sharePart', { share })];
      const tone: ResultTone = status === 'filled' ? 'done' : 'part';
      return <ResultBox tone={tone} title={title} lines={shareLine} />;
    }
    return <ResultBox tone={status === 'refused' ? 'stop' : 'part'} title={line.value} lines={line.notes} />;
  })();

  const collateral = state?.collateral ?? null;
  const offText = windowOffText();
  const title = (
    <span className="flex flex-col gap-1">
      <span>{t('trade.hedge.window.title')}</span>
      {venue && (
        <span className="num text-xs font-normal text-ink-400">
          {t('trade.hedge.window.sub', { coin, venue: prettyVenue(venue.exchange) })}
        </span>
      )}
    </span>
  );

  return (
    <Modal title={title} roomy onClose={onClose} widthClass="w-full max-w-lg">
      <div className="flex flex-col gap-4">
        {showOffer && offered && (
          <HeldShortOffer qty={offered.qty} coin={coin} canUse={canUse} onUse={useAsHedge} />
        )}
        {result}
        {ended ? (
          <button type="button" className="btn-primary w-full" onClick={onClose}>
            {t('trade.hedge.window.done')}
          </button>
        ) : (
          <>
            <div className="flex items-baseline justify-between text-xs">
              <span className="text-ink-300">{t('trade.hedge.window.allOnBoros', { coin })}</span>
              <span className="num text-ink-50">
                {collateral === null ? (
                  hedgeOffText(t, { code: 'not-read', what: 'boros', failed: view.failed.boros })
                ) : (
                  <>
                    {qtyGrouped(collateral)} {coin}
                    {view.priceUsd !== null && <span className="text-ink-400"> ({fmtUsd(collateral * view.priceUsd, 0)})</span>}
                  </>
                )}
              </span>
            </div>
            <div className="flex flex-col gap-1.5">
              <div className="flex items-baseline justify-between text-xs">
                <label htmlFor="hedge-size" className="text-ink-300">
                  {t('trade.hedge.window.size')}
                </label>
                {capText !== null && (
                  <button type="button" className="btn-link num" disabled={run.busy} onClick={() => setTyped(null)}>
                    {t('trade.hedge.window.max', { qty: qtyGrouped(capText), coin })}
                  </button>
                )}
              </div>
              <AffixedInput affix={<span>{coin}</span>}>
                <input
                  id="hedge-size"
                  className="input num pr-14"
                  inputMode="decimal"
                  value={qty}
                  disabled={run.busy}
                  onChange={(e) => onSize(e.target.value)}
                />
              </AffixedInput>
            </div>
            <HedgeOrder coin={coin} view={view} qty={offText === null ? qty : ''} run={run} layout="window" offText={offText} />
          </>
        )}
      </div>
    </Modal>
  );
}

function HeldShortOffer({ qty, coin, canUse, onUse }: { qty: number; coin: string; canUse: boolean; onUse: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-between gap-3 rounded-md border border-ink-700 px-3 py-2 text-xs text-ink-200">
      <span className="num">{t('trade.hedge.window.heldShort', { qty: qtyGrouped(qty), coin })}</span>
      <button type="button" className="btn-ghost-xs" disabled={!canUse} onClick={onUse}>
        {t('trade.hedge.window.useAsHedge')}
      </button>
    </div>
  );
}
