/**
 * The asset's PnL as ONE waterfall, in the order the trader reads the trade:
 *
 *   Fixed funding (Boros settlements + perp funding — the spread being
 *   locked, as ONE bar: the rows in the Funding Legs table sum to it)
 *   → Boros trade PnL (small, signed) → the three costs → net PnL.
 *
 * "Perp basis" is the price package — open uPnL + closed realized price
 * PnL — which a delta-neutral book expects near zero; drawing it as one bar
 * makes a leak visible immediately. Boros MtM is deliberately absent (info
 * only, converges to zero at maturity).
 *
 * Same primitives and colour conventions as every other waterfall in the app.
 * Gross/net note: settlements are drawn NET of their settlement fee — that
 * fee is unavoidable and already inside the locked rate, so it is never
 * listed as a cost (the header's `carryGrossUsd` is built the same way, and
 * the two must agree). Trade PnL is drawn gross and its fee subtracted as a
 * bar, because a different entry could have paid less. The end bar lands on
 * totals.pnlUsd exactly, by construction.
 */
import {
  applyValueLabels,
  computeWaterfallScale,
  WaterfallPlot as Plot,
  type WaterfallStep as Step,
} from '../../components/Waterfall';
import { useTranslation } from 'react-i18next';
import { fmtUsd } from '../../lib/fmt';
import type { AssetTotals } from './assetModel';

export type PnlPartKey = 'fixedFunding' | 'trade' | 'tradeFee' | 'perpFees' | 'basis' | 'rebate';

export interface PnlPart {
  key: PnlPartKey;
  usd: number;
}

export function pnlParts(totals: AssetTotals): PnlPart[] {
  const b = totals.breakdown;
  const parts: PnlPart[] = [
    { key: 'fixedFunding', usd: b.borosSettleUsd + totals.perpFundingAllUsd },
    { key: 'trade', usd: b.borosTradePnlUsd + b.borosTradeFeeUsd },
    { key: 'tradeFee', usd: -b.borosTradeFeeUsd },
    { key: 'perpFees', usd: -totals.perpFeesAllUsd },
    { key: 'basis', usd: totals.priceResidualUsd },
    { key: 'rebate', usd: b.borosRebateUsd },
  ];
  return parts.filter((part) => part.usd !== 0);
}

/** Fees are always a cost, so they keep one colour whichever way the
 * arithmetic signs them. A signed income keeps the loss colour when negative:
 * the colour is the first thing read, before the label. */
const BAR_CLASS: Record<PnlPartKey, { up: string; down: string }> = {
  fixedFunding: { up: 'bg-emerald-500/85', down: 'bg-rose-500/70' },
  trade: { up: 'bg-cyan-400/70', down: 'bg-rose-500/70' },
  tradeFee: { up: 'bg-amber-500/80', down: 'bg-amber-500/80' },
  perpFees: { up: 'bg-amber-500', down: 'bg-amber-500' },
  basis: { up: 'bg-cyan-400/50', down: 'bg-rose-500/70' },
  rebate: { up: 'bg-emerald-400/70', down: 'bg-rose-500/70' },
};

export function AssetBars({ totals }: { totals: AssetTotals }) {
  const { t } = useTranslation();
  const b = totals.breakdown;
  const titleOf = (key: PnlPartKey, amount: string): string =>
    key === 'fixedFunding'
      ? t('assets.bars.fixedFundingTitle', { settle: fmtUsd(b.borosSettleUsd), funding: fmtUsd(totals.perpFundingAllUsd), amount })
      : t(`assets.bars.${key}Title`, { amount });

  const steps: Step[] = [];
  let level = 0;
  for (const part of pnlParts(totals)) {
    const from = level;
    level += part.usd;
    steps.push({
      key: part.key,
      kind: 'income',
      dir: part.usd >= 0 ? 'up' : 'down',
      from,
      to: level,
      className: part.usd >= 0 ? BAR_CLASS[part.key].up : BAR_CLASS[part.key].down,
      title: titleOf(part.key, fmtUsd(part.usd)),
      axisLabel: t(`assets.bars.${part.key}`),
    });
  }
  steps.push({
    key: 'pnl',
    kind: 'total',
    dir: totals.pnlUsd >= 0 ? 'up' : 'down',
    from: 0,
    to: totals.pnlUsd,
    className: totals.pnlUsd >= 0 ? 'bg-emerald-500' : 'bg-rose-500',
    title: t('assets.bars.netTitle', { amount: fmtUsd(totals.pnlUsd) }),
    axisLabel: t('common.pnl'),
  });

  if (steps.length < 2) return null;
  applyValueLabels(steps);
  const { y, span, domainMin } = computeWaterfallScale([steps]);
  if (!(span > 0)) return null;

  return (
    <div className="mt-2 flex">
      <Plot
        steps={steps}
        y={y}
        span={span}
        domainMin={domainMin}
        caption={t('assets.bars.caption')}
        showCaption={false}
      />
    </div>
  );
}
