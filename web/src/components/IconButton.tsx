import type { ReactNode } from 'react';

/** A round icon-only button. `label` names it for screen readers and on hover. */
export function IconButton({
  label,
  onClick,
  pressed,
  disabled = false,
  children,
}: {
  label: string;
  onClick: () => void;
  /** For a toggle (a vote): shown filled while pressed. */
  pressed?: boolean;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex size-7 shrink-0 items-center justify-center rounded-full transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-ink-300 disabled:cursor-not-allowed ${
        pressed ? 'bg-wash/[0.12] text-ink-50' : 'text-ink-300 enabled:hover:bg-ink-500/25 enabled:hover:text-ink-50 disabled:opacity-40'
      }`}
    >
      {children}
    </button>
  );
}
