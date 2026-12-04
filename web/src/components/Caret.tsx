/** The Boros caret: the P2P marketplace's filled 12×12 chevron (dapp-nitro's
 * ChevronDownIcon), turned up when open. `size` 16 draws it at 12px, 12 at
 * 10px for tight places (menus, inline). */
const CHEVRON_PATH = 'M6,7.713L12.01,1.703L10.597,0.288L6,4.888L1.404,0.288L-0.01,1.702L6,7.713Z';

export function Caret({ size = 16, open = false, className = '' }: { size?: 12 | 16; open?: boolean; className?: string }) {
  const px = size === 16 ? 12 : 10;
  return (
    <span
      aria-hidden
      className={`inline-flex shrink-0 transition-transform duration-200 ${open ? 'rotate-180' : ''} ${className}`}
    >
      <svg viewBox="0 0 12 12" width={px} height={px}>
        <path d={CHEVRON_PATH} transform="translate(0 2)" fill="currentColor" />
      </svg>
    </span>
  );
}
