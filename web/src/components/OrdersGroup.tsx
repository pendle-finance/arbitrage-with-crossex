import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { fmtApprox, fmtUsd } from '../lib/fmt';
import type { ExecMode } from '../trade/PairTicketBits';
import { ApproxMark } from './Approx';
import { Chip } from './Chip';
import { HoverCard } from './HoverCard';
import { microLabelClass } from './Th';

const ORDER: ExecMode[] = ['maker', 'market'];

export type PerMode<T> = Record<ExecMode, T>;

export const MARKET_ORDER_SEC = 2;

export const perMode = <T,>(of: (mode: ExecMode) => T): PerMode<T> => ({ maker: of('maker'), market: of('market') });

const costText = (usd: number | null) => (usd === null ? '—' : fmtUsd(usd, usd < 10 ? 2 : 0));

/** Below this the two ways cost the same, as far as anyone choosing cares. */
const SAME_COST_USD = 0.5;

/**
 * How the legs fill, as two cards side by side: each says what it costs and
 * how long it takes, and the cheaper one is tagged.
 */
export function OrdersGroup({
  value,
  onChange,
  cost,
  seconds,
  whole,
  children,
}: {
  value: ExecMode;
  onChange: (m: ExecMode) => void;
  cost: PerMode<number | null>;
  seconds: PerMode<number | null>;
  whole: PerMode<boolean>;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const label = t('pairTicket.fill.label');
  const gap = cost.maker !== null && cost.market !== null ? cost.market - cost.maker : null;
  const cheaper: ExecMode | null = gap === null || Math.abs(gap) < SAME_COST_USD ? null : gap > 0 ? 'maker' : 'market';
  return (
    <div className="flex flex-col gap-1.5">
      <span className={microLabelClass}>
        <HoverCard icon={false} widthPx={340} label={label}>
          <div className="flex flex-col gap-1.5 text-xs leading-snug">
            <p>
              <span className="text-ink-100">{t('pairTicket.fill.maker')}</span> · {t('pairTicket.orderType.hoverMaker')}
            </p>
            <p>
              <span className="text-ink-100">{t('pairTicket.fill.market')}</span> · {t('pairTicket.orderType.hoverMarket')}
            </p>
          </div>
        </HoverCard>
      </span>
      <div role="radiogroup" aria-label={label} className="grid grid-cols-2 gap-2">
        {ORDER.map((mode) => {
          const on = mode === value;
          const sec = seconds[mode];
          const time = sec === null ? '—' : whole[mode] ? fmtApprox(sec) : t('pairTicket.fill.perSlice', { time: fmtApprox(sec) });
          return (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => onChange(mode)}
              className={`flex flex-col gap-1.5 rounded-[5px] border px-3 py-2.5 text-left transition-colors ${
                on ? 'border-info bg-info/10' : 'border-ink-700 hover:border-ink-500'
              }`}
            >
              <span className="flex h-5 items-center gap-2 text-[13px] font-semibold text-ink-50">
                <span className={`flex size-3.5 shrink-0 items-center justify-center rounded-full border ${on ? 'border-info' : 'border-ink-500'}`}>
                  {on && <span className="size-1.5 rounded-full bg-info" />}
                </span>
                {t(mode === 'maker' ? 'pairTicket.fill.maker' : 'pairTicket.fill.market')}
                {cheaper === mode && (
                  <Chip sm tone="green" className="ml-auto font-semibold">
                    {t('pairTicket.fill.cheaper')}
                  </Chip>
                )}
              </span>
              <span className="flex items-baseline justify-between gap-2 text-[12px]">
                <span className="text-ink-400">{t('pairTicket.fill.estCost')}</span>
                <span className="num text-[13px] font-semibold text-ink-50">{costText(cost[mode])}</span>
              </span>
              <span className="flex items-baseline justify-between gap-2 text-[12px]">
                <span className="text-ink-400">{t('pairTicket.fill.time')}</span>
                <span className="num whitespace-nowrap text-ink-300">
                  <ApproxMark />
                  {time}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      {children && <div className="order-stack">{children}</div>}
    </div>
  );
}
