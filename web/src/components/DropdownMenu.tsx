import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { usePopoverPlacement } from './usePopoverPlacement';

export interface DropdownMenuItem {
  label: string;
  onSelect: () => void;
  disabledReason?: string;
  /** A second, quieter line under the label. */
  detail?: string;
  /** Hovers red, for an item that closes a position. */
  tone?: 'danger';
  /** A rule above the item, to start a new group. */
  divider?: boolean;
}

type FocusOnOpen = 'first' | 'last' | 'menu';

export function DropdownMenu({
  label,
  trigger,
  triggerClassName,
  items,
  titled = true,
}: {
  label: string;
  trigger: ReactNode;
  triggerClassName?: string;
  items: DropdownMenuItem[];
  /** A hover title on the trigger; off for a trigger that already shows its words. */
  titled?: boolean;
}) {
  const [open, setOpen] = useState<FocusOnOpen | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const fired = useRef(false);
  const menuId = useId();
  const { place, start, stop } = usePopoverPlacement({ button, panel, anchor: 'right', open: open !== null, onClose: () => hide(false) });

  const show = (focus: FocusOnOpen) => {
    if (!start()) return;
    fired.current = false;
    setOpen(focus);
  };

  const hide = (refocus: boolean) => {
    if (refocus) button.current?.focus();
    setOpen(null);
    setReason(null);
    stop();
  };

  const menuItems = () => [...(panel.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];

  useEffect(() => {
    if (!open) return;
    const list = menuItems();
    const target = open === 'first' ? list[0] : open === 'last' ? list[list.length - 1] : panel.current;
    target?.focus({ preventScroll: true });
  }, [open]);

  const select = (item: DropdownMenuItem) => {
    if (item.disabledReason || fired.current) return;
    fired.current = true;
    hide(true);
    item.onSelect();
  };

  const onTriggerKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (open) hide(true);
      else show(e.key === 'ArrowUp' ? 'last' : 'first');
    }
  };

  const onMenuKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      hide(true);
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      hide(true);
      return;
    }
    if (e.key === ' ') e.preventDefault();
    const list = menuItems();
    if (list.length === 0) return;
    const at = list.indexOf(document.activeElement as HTMLElement);
    if ((e.key === 'Enter' || e.key === ' ') && at >= 0) {
      e.preventDefault();
      if (!e.repeat) select(items[at]);
      return;
    }
    const next =
      e.key === 'ArrowDown'
        ? (at + 1) % list.length
        : e.key === 'ArrowUp'
          ? (at <= 0 ? list.length : at) - 1
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? list.length - 1
              : null;
    if (next === null) return;
    e.preventDefault();
    e.stopPropagation();
    list[next].focus({ preventScroll: true });
  };

  return (
    <>
      <button
        ref={button}
        type="button"
        aria-label={label}
        title={titled ? label : undefined}
        aria-haspopup="menu"
        aria-expanded={open !== null}
        aria-controls={open ? menuId : undefined}
        className={triggerClassName}
        onClick={() => (open ? hide(false) : show('menu'))}
        onKeyDown={onTriggerKey}
        onKeyUp={(e) => {
          if (e.key === ' ') e.preventDefault();
        }}
      >
        {trigger}
      </button>
      {open &&
        place &&
        createPortal(
          <div
            ref={panel}
            id={menuId}
            role="menu"
            aria-label={label}
            tabIndex={-1}
            onKeyDown={onMenuKey}
            onKeyUp={(e) => {
              if (e.key === ' ') e.preventDefault();
            }}
            style={{ left: place.left, top: place.top, bottom: place.bottom }}
            className="pp-tooltip fixed z-50 min-w-32 p-px outline-none"
          >
            {items.map((item, i) => (
              <div key={item.label}>
                {item.divider && <div role="separator" className="my-px border-t border-ink-700/60" />}
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  aria-disabled={item.disabledReason ? true : undefined}
                  // The detail and the reason are descriptions; the name stays the label.
                  aria-label={item.label}
                  aria-describedby={
                    [item.detail && `${menuId}-${i}`, item.disabledReason && `${menuId}-${i}-why`].filter(Boolean).join(' ') ||
                    undefined
                  }
                  onFocus={() => setReason(item.disabledReason ?? null)}
                  onBlur={() => setReason(null)}
                  onMouseEnter={(e) => e.currentTarget.focus({ preventScroll: true })}
                  onClick={() => select(item)}
                  className={`flex w-full select-none flex-col items-start whitespace-nowrap rounded px-2 py-1 text-left text-[12px] outline-none ${item.disabledReason ? 'cursor-not-allowed text-ink-400' : `cursor-pointer text-ink-50 ${item.tone === 'danger' ? 'hover:text-guava focus:text-guava' : ''}`} transition-colors hover:bg-info/25 focus:bg-info/25`}
                >
                  {item.label}
                  {item.detail && (
                    <span id={`${menuId}-${i}`} className={`text-[11px] ${item.disabledReason ? 'text-ink-500' : 'text-ink-400'}`}>
                      {item.detail}
                    </span>
                  )}
                  {/* Read out on focus; the line under the menu shows it on screen. */}
                  {item.disabledReason && (
                    <span id={`${menuId}-${i}-why`} className="sr-only">
                      {item.disabledReason}
                    </span>
                  )}
                </button>
              </div>
            ))}
            {reason && <p className="max-w-56 whitespace-normal px-2 py-1 text-[12px] text-ink-300">{reason}</p>}
          </div>,
          document.body,
        )}
    </>
  );
}
