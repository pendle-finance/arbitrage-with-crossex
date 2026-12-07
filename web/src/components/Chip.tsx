import type { ReactNode } from 'react';

export type ChipTone =
  | 'green'
  | 'red'
  | 'amber'
  | 'cyan'
  | 'blue'
  | 'info'
  | 'link'
  | 'crossex'
  | 'neutral';

/** Tone → utility overrides. Utilities land after the `.chip` component layer,
 * so they win over the neutral defaults. The Boros tag: the tone on the text,
 * a 10–12% tint of it as the fill, no outline. */
const TONES: Record<ChipTone, string> = {
  green: 'bg-grass/10 text-grass',
  red: 'bg-guava/10 text-guava',
  amber: 'bg-warning/10 text-warning',
  cyan: 'bg-info/[0.12] text-pastel-blue',
  blue: 'bg-info/[0.12] text-pastel-blue',
  /* Count badges — the mock's borderless `info @18%` fill. */
  info: 'border-transparent bg-info/[0.18] text-pastel-blue',
  link: 'bg-link/[0.12] text-link',
  /* "via CrossEx" — dapp-nitro's crossex cyan, so it cannot be confused with
     the info-blue that cyan resolves to. */
  crossex: 'bg-crossex/[0.12] text-crossex',
  neutral: '',
};

interface Props {
  tone?: ChipTone;
  /** Compact variant for dense table cells. */
  sm?: boolean;
  title?: string;
  className?: string;
  children: ReactNode;
}

export function Chip({ tone = 'neutral', sm, title, className, children }: Props) {
  return (
    <span title={title} className={`chip ${sm ? 'chip-sm' : ''} ${TONES[tone]} ${className ?? ''}`}>
      {children}
    </span>
  );
}
