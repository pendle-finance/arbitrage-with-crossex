import { ChevronDown } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useAllPerps } from '../api/queries';
import type { SymbolRule } from '../api/types';
import { TokenIcon } from '../components/AssetIcon';
import { usePopoverPlacement } from '../components/usePopoverPlacement';
import { prettyVenue } from '../lib/fmt';
import { isRatioBase } from '../lib/ratioBase';

/**
 * The ticket's pick chip: an outlined pill, filled and brightened when it is
 * the chosen one. Every selectable thing in the two perp tickets — coin,
 * venue — is one of these, so "which one is on" reads the same everywhere.
 * `aria-pressed` carries the state for assistive tech (and tests).
 */
export function PickChip({
  active,
  disabled,
  title,
  onClick,
  children,
}: {
  active?: boolean;
  disabled?: boolean;
  title?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active ? true : false}
      disabled={disabled}
      title={title}
      onClick={onClick}
      data-active={active ? true : false}
      className="pick-chip"
    >
      {children}
    </button>
  );
}

/** The coins the terminal supports (src/core/coins.ts), pinned as quick picks in both tickets. */
const QUICK_PICK_COINS = ['ETH', 'BTC', 'HYPE'];

/** The small caption every ticket section starts with. */
export function FieldLabel({ children, htmlFor }: { children: ReactNode; htmlFor?: string }) {
  return (
    <label htmlFor={htmlFor} className="text-[11.5px] text-ink-200">
      {children}
    </label>
  );
}

/** One coin the "Other" search offers: its base and the CrossEx venues listing it. */
export interface CoinOption {
  base: string;
  venues: string[];
}

/**
 * Every coin in a perp listing, one row each, with its distinct venues.
 * Ratio listings (ETHBTC…) are dropped against the WHOLE listing's bases —
 * the full universe `isRatioBase` asks for — so a single coin never hides.
 */
export function coinOptions(rules: readonly SymbolRule[] | undefined): CoinOption[] {
  const byBase = new Map<string, Set<string>>();
  for (const r of rules ?? []) {
    const base = r.base.toUpperCase();
    const venues = byBase.get(base) ?? new Set<string>();
    venues.add(r.exchange);
    byBase.set(base, venues);
  }
  const bases = new Set(byBase.keys());
  return [...byBase.entries()]
    .filter(([base]) => !isRatioBase(base, bases))
    .map(([base, venues]) => ({ base, venues: [...venues].sort() }))
    .sort((a, b) => a.base.localeCompare(b.base));
}

/** The coins whose name holds the query, case-insensitive: the exact name
 * first, then names that start with it, then the rest, each A–Z. */
export function searchCoins(options: readonly CoinOption[], query: string): CoinOption[] {
  const q = query.trim().toUpperCase();
  if (q === '') return [...options];
  const rank = (base: string) => (base === q ? 0 : base.startsWith(q) ? 1 : 2);
  return options
    .filter((o) => o.base.includes(q))
    .sort((a, b) => rank(a.base) - rank(b.base) || a.base.localeCompare(b.base));
}

interface CoinComboboxProps {
  value: string | null;
  coins?: string[];
  onSelect: (base: string) => void;
  /** Right-hand end of the "Coin" caption row — the pair ticket puts the
   * coin's live price there. */
  aside?: ReactNode;
  /**
   * Adds the "Other" chip: a search over every coin CrossEx lists perps for.
   * `minVenues` is how many venues a coin needs to be pickable — a pair
   * trades two, so a coin on one venue shows but cannot be picked.
   */
  search?: { minVenues: number };
}

export function CoinCombobox({ value, coins: offered = QUICK_PICK_COINS, onSelect, aside, search }: CoinComboboxProps) {
  const { t } = useTranslation();
  const isValue = (coin: string): boolean => value !== null && coin.toUpperCase() === value.toUpperCase();
  const otherPicked = value !== null && !offered.some(isValue);
  // With a search, a coin picked there sits in the "Other" chip; without one
  // it gets a chip of its own, so a prefilled coin still shows as selected.
  const coins = otherPicked && !search ? [...offered, value] : offered;
  return (
    <div className="flex flex-col gap-2">
      <FieldLabel>{t('common.coin')}</FieldLabel>
      <div className="flex flex-wrap items-center gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('common.coin')}>
          {coins.map((coin) => (
            <PickChip key={coin} active={isValue(coin)} onClick={() => onSelect(coin)}>
              <TokenIcon symbol={coin} size={14} />
              {coin}
            </PickChip>
          ))}
          {search && <OtherCoin picked={otherPicked ? value : null} minVenues={search.minVenues} onSelect={onSelect} />}
        </div>
        {aside && <span className="ml-1.5">{aside}</span>}
      </div>
      {search && otherPicked && <span className="text-[11px] text-ink-400">{t('trade.symbol.noAlerts', { coin: value })}</span>}
    </div>
  );
}

/**
 * The "Other" chip and its search. Shows the picked coin in its place once one
 * is chosen from the search, so the row always says which coin is on. Type to
 * filter, arrows to move, Enter to pick, Escape to close.
 */
function OtherCoin({ picked, minVenues, onSelect }: { picked: string | null; minVenues: number; onSelect: (base: string) => void }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const chip = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const perps = useAllPerps(open);
  const options = useMemo(() => coinOptions(perps.data), [perps.data]);
  const rows = useMemo(() => searchCoins(options, text), [options, text]);
  const pickable = (o: CoinOption) => o.venues.length >= minVenues;
  const { place, start, stop } = usePopoverPlacement({ button: chip, panel, anchor: 'left', open, onClose: () => hide(false) });

  const show = () => {
    if (!start()) return;
    setText('');
    setActive(0);
    setOpen(true);
  };
  const hide = (refocus: boolean) => {
    setOpen(false);
    stop();
    if (refocus) chip.current?.focus();
  };

  useEffect(() => {
    if (open) input.current?.focus({ preventScroll: true });
  }, [open, place]);

  // The first pickable row leads after every keystroke.
  const firstPickable = rows.findIndex(pickable);
  useEffect(() => {
    setActive(Math.max(0, firstPickable));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, options]);
  const at = rows.length === 0 ? -1 : Math.min(active, rows.length - 1);
  useEffect(() => {
    if (open && at >= 0) panel.current?.querySelector(`[data-index="${at}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, at]);

  const choose = (o: CoinOption | undefined) => {
    if (!o || !pickable(o)) return;
    hide(true);
    onSelect(o.base);
  };

  const step = (dir: 1 | -1) => {
    if (rows.length === 0) return;
    for (let n = 1; n <= rows.length; n += 1) {
      const i = (at + dir * n + rows.length * n) % rows.length;
      if (pickable(rows[i])) return setActive(i);
    }
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape' || e.key === 'Tab') {
      // The ticket may sit in a modal that closes on Escape: this one is ours.
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
      }
      hide(e.key === 'Escape');
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      step(e.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!e.repeat && at >= 0) choose(rows[at]);
    }
  };

  const optionId = (base: string) => `${listId}-${base}`;
  const query = text.trim();

  return (
    <>
      <button
        ref={chip}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-pressed={picked ? true : false}
        aria-label={picked ? t('trade.symbol.otherPicked', { coin: picked }) : t('trade.symbol.other')}
        title={t('trade.symbol.otherTitle')}
        data-active={picked ? true : false}
        className="pick-chip"
        onClick={() => (open ? hide(false) : show())}
      >
        {picked ? (
          <>
            <TokenIcon symbol={picked} size={14} />
            {picked}
          </>
        ) : (
          t('trade.symbol.other')
        )}
        <ChevronDown size={12} aria-hidden className={`transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open &&
        place &&
        createPortal(
          <div
            ref={panel}
            style={{ left: place.left, top: place.top, bottom: place.bottom }}
            className="pp-tooltip fixed z-50 flex w-[300px] max-w-[calc(100vw-16px)] flex-col gap-1 p-1.5"
          >
            <input
              ref={input}
              className="input !h-8 !text-[12px]"
              role="combobox"
              aria-expanded
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={at >= 0 ? optionId(rows[at].base) : undefined}
              aria-label={t('trade.symbol.searchAria')}
              placeholder={t('trade.symbol.searchPlaceholder')}
              autoComplete="off"
              spellCheck={false}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKey}
            />
            <div id={listId} role="listbox" aria-label={t('trade.symbol.searchAria')} className="flex max-h-64 flex-col overflow-y-auto">
              {perps.isPending ? (
                <span className="px-2 py-1.5 text-[11.5px] text-ink-400">{t('trade.symbol.loadingCoins')}</span>
              ) : perps.isError ? (
                <span role="alert" className="px-2 py-1.5 text-[11.5px] text-rose-300">
                  {t('trade.symbol.coinsFailed')}
                </span>
              ) : rows.length === 0 ? (
                <span className="px-2 py-1.5 text-[11.5px] text-ink-400">
                  {query === '' ? t('trade.symbol.noCoins') : t('trade.symbol.noMatch', { q: query })}
                </span>
              ) : (
                rows.map((o, index) => {
                  const ok = pickable(o);
                  return (
                    <button
                      key={o.base}
                      id={optionId(o.base)}
                      data-index={index}
                      data-value={o.base}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={index === at}
                      aria-disabled={!ok || undefined}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => ok && setActive(index)}
                      onClick={() => choose(o)}
                      className={`flex items-center justify-between gap-3 rounded px-2 py-1.5 text-left text-xs ${ok ? 'cursor-pointer' : 'cursor-not-allowed opacity-45'} ${index === at ? 'bg-info/15' : ''}`}
                    >
                      {/* The coin keeps its width; a long venue list is the side that cuts. */}
                      <span className="flex max-w-[60%] shrink-0 items-center gap-2">
                        <TokenIcon symbol={o.base} size={16} />
                        <span className="truncate font-medium text-ink-50">{o.base}</span>
                      </span>
                      <span className={`min-w-0 text-right text-[11px] text-ink-400 ${ok ? 'truncate' : ''}`} title={o.venues.map(prettyVenue).join(' · ')}>
                        {ok
                          ? o.venues.map(prettyVenue).join(' · ')
                          : t('trade.symbol.tooFewVenues', { count: minVenues, venues: o.venues.map(prettyVenue).join(' · ') })}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
