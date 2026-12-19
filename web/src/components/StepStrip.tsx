import { Check } from 'lucide-react';
import { Fragment } from 'react';

export interface StepStripItem {
  label: string;
  /** After the label, quieter (the wizard's venue); hidden on a phone. */
  sub?: string;
  done: boolean;
  active: boolean;
}

/**
 * A dialog's numbered steps, on its title's line, as the Boros stepper draws
 * them (CollateralTransferStepper): a done step is a pastel-blue ring and
 * tick, the current one the info dot, the next a neutral ring. It is what
 * says the steps are ORDERED rather than alternatives.
 */
export function StepStrip({ items }: { items: StepStripItem[] }) {
  return (
    <ol className="flex flex-wrap items-center gap-3 pt-0.5 text-[12px] leading-4">
      {items.map((it, i) => (
        <Fragment key={it.label}>
          {i > 0 && <span aria-hidden className={`h-px w-6 shrink-0 ${items[i - 1].done ? 'bg-pastel-blue' : 'bg-ink-700'}`} />}
          <li className="flex shrink-0 items-center gap-2" aria-current={it.active ? 'step' : undefined}>
            <span
              className={`num flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold leading-none ${
                it.done
                  ? 'border border-pastel-blue text-pastel-blue'
                  : it.active
                    ? 'bg-info text-ink-50'
                    : 'border border-ink-700 text-ink-400'
              }`}
            >
              {it.done ? <Check size={12} strokeWidth={2.5} aria-hidden /> : i + 1}
            </span>
            <span className="whitespace-nowrap">
              <span className={`font-semibold ${it.active ? 'text-ink-50' : it.done ? 'text-pastel-blue' : 'text-ink-400'}`}>
                {it.label}
              </span>
              {it.sub && (
                <span className={`max-sm:hidden ${it.active ? 'text-pastel-blue' : 'text-ink-400'}`}>
                  {' '}
                  {it.sub}
                </span>
              )}
            </span>
          </li>
        </Fragment>
      ))}
    </ol>
  );
}
