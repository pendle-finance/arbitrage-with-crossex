import type { ReactNode } from 'react';
import { Trans } from 'react-i18next';
import { t } from '../i18n';
import { fmtUsd, signedClass } from '../lib/fmt';
import type { ResultValueRow } from './ResultBox';

const centsOf = (usd: number): number => Math.round(usd * 100);

/** A cost below 0, once rounded to the cent, is a gain. */
export const isGain = (costUsd: number): boolean => centsOf(costUsd) < 0;

/** A gain in green or a cost in red. `signs` adds "+" or "−", for a place
 * that shows both kinds side by side. */
export function GainOrCost({ costUsd, signs = false }: { costUsd: number; signs?: boolean }) {
  if (centsOf(costUsd) === 0) return <>{fmtUsd(0)}</>;
  const sign = isGain(costUsd) ? '+' : '−';
  return (
    <span className={signedClass(-costUsd)}>
      {signs ? sign : ''}
      {fmtUsd(Math.abs(costUsd))}
    </span>
  );
}

const LABEL = {
  run: { gain: 'accounts.sliceRun.totalGainLabel', cost: 'accounts.sliceRun.totalCostLabel' },
  withTransfer: { gain: 'accounts.realizeTab.totalGainWithTransfer', cost: 'accounts.realizeTab.totalWithTransfer' },
} as const;

/** A finished run's real cost against its estimate, named after the real
 * result. Both figures are costs: below 0 is a gain. */
export function costResultRow({ realUsd, estUsd, label = 'run', part = false }: { realUsd: number; estUsd: number; label?: keyof typeof LABEL; part?: boolean }): ResultValueRow {
  const signs = isGain(realUsd) !== isGain(estUsd);
  const value: ReactNode = (
    <Trans
      i18nKey={part ? 'accounts.sliceRun.totalCostPart' : 'accounts.sliceRun.totalCost'}
      components={{ real: <GainOrCost costUsd={realUsd} signs={signs} />, est: <GainOrCost costUsd={estUsd} signs={signs} /> }}
    />
  );
  return { label: t(LABEL[label][isGain(realUsd) ? 'gain' : 'cost']), value };
}
