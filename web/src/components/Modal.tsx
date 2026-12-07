import { X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { claimEscape, useFocusTrap } from '../lib/focusTrap';

interface Props {
  title: ReactNode;
  /** While locked (execution in flight) the ✕ is hidden and Escape/backdrop are ignored. */
  locked?: boolean;
  onClose: () => void;
  widthClass?: string;
  tabbed?: boolean;
  /** Beside the title, before the ✕ (the wizard's step tracker). */
  aside?: ReactNode;
  /** The Boros P2P dialog's proportions: 32px padding, 10px corners, a
   * semibold title. Scopes `.wiz` for the ticket skin inside. */
  roomy?: boolean;
  /** The `.wiz` ticket skin and proportions without `roomy`'s header, for a
   * tabbed modal (the Order ticket) whose tabs are its title. */
  skinned?: boolean;
  children: ReactNode;
}

/** Centered overlay modal (review + execution views). Portaled to <body>: an
 * ancestor with backdrop-filter/transform (the sticky blurred header, where
 * the update pill lives) would otherwise become the containing block for the
 * fixed overlay and trap it — half-hidden behind the page content. */
export function Modal({ title, locked = false, onClose, widthClass = 'w-[700px]', tabbed = false, aside, roomy = false, skinned = false, children }: Props) {
  const { t } = useTranslation();
  const panel = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [scrolled, setScrolled] = useState(false);
  useFocusTrap(panel, true);
  useEffect(() => {
    heading.current?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.focus({ preventScroll: true });
  }, []);
  // Lock the page behind the modal (see Drawer): saved and restored, so a
  // modal stacked over another hands back the state it found.
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  useEffect(() => {
    if (locked) return;
    const onKey = (e: KeyboardEvent) => {
      // e.repeat: a HELD Escape auto-repeats, and surfaces with an arm-then-
      // confirm close guard (the wizard's leave warning) would see the repeat
      // as the confirming second call.
      if (e.key === 'Escape' && !e.repeat && claimEscape(e, panel.current)) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [locked, onClose]);

  const bare = title === null && !tabbed;
  const close = !locked && !tabbed && (
    <button
      type="button"
      onClick={onClose}
      aria-label={t('app.closeAria')}
      className="shrink-0 rounded-full p-1 text-ink-300 transition-colors hover:bg-ink-500/25 hover:text-ink-50 focus:outline-none focus-visible:ring-1 focus-visible:ring-ink-400"
    >
      <X size={20} aria-hidden />
    </button>
  );

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto p-4" role="dialog" aria-modal="true">
      <div
        className="absolute inset-0 bg-black/80"
        onClick={locked ? undefined : onClose}
      />
      <div ref={panel} className={`relative mt-12 max-w-[95vw] border border-ink-700 bg-ink-950 ${roomy || skinned ? 'wiz rounded-[10px]' : 'rounded-xl'} ${widthClass}`}>
        {bare && close && <div className="flex justify-end px-3 pt-3">{close}</div>}
        {!bare && roomy && (
          <div className="flex items-start justify-between gap-6 px-8 pb-6 pt-8 max-lg:flex-wrap max-lg:gap-y-3 max-lg:px-4 max-lg:pt-5">
            <h2 ref={heading} className="text-[20px] font-semibold leading-[24.2px] text-ink-50">{title}</h2>
            <span className="flex items-center gap-4">
              {aside}
              {close}
            </span>
          </div>
        )}
        {!bare && !roomy && (
          <div className={`flex items-center justify-between gap-3 ${tabbed ? 'border-b border-ink-800' : `border-b px-5 pb-4 pt-5 ${scrolled ? 'border-ink-800' : 'border-transparent'}`}`}>
            <h2 ref={heading} className={`text-[20px] font-bold leading-[24.2px] text-ink-50 ${tabbed ? 'min-w-0 flex-1 self-stretch' : ''}`}>{title}</h2>
            {aside}
            {close}
          </div>
        )}
        <div
          className={`max-h-[78vh] overflow-y-auto ${roomy ? 'px-8 pb-8 max-lg:px-4 max-lg:pb-6' : skinned ? 'px-8 pb-8 pt-6 max-lg:px-4 max-lg:pb-6' : tabbed ? 'px-5 pb-5 pt-4' : !bare ? 'px-5 pb-5 pt-1' : close ? 'px-5 pb-5' : 'p-5'}`}
          onScroll={tabbed ? undefined : (e) => setScrolled(e.currentTarget.scrollTop > 0)}
        >
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}
