/**
 * The active Boros wallet, on every tab: whose account the screen shows, and
 * whether this terminal is logged in to it. A click opens Settings.
 */
import { Settings } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { fmtDateShort } from '../lib/fmt';
import { short } from '../panels/HomeControls';
import { useActiveWallet, type ActiveWallet } from '../panels/trackedAddress';
import { Chip } from './Chip';
import { ViewOnlyChip } from './ViewOnlyChip';

/** The wallet's state as one tag, for the Settings drawer. The header only
 * carries the logged-in dot. */
export function WalletStateTag({ wallet }: { wallet: Pick<ActiveWallet, 'state' | 'endsSoon'> }) {
  const { t } = useTranslation();
  if (!wallet.state) return null;
  if (wallet.state === 'view-only') return <ViewOnlyChip />;
  if (wallet.state === 'not-logged-in')
    return (
      <Chip sm tone="neutral">
        {t('app.wallet.notLoggedIn')}
      </Chip>
    );
  if (wallet.state === 'expired')
    return (
      <Chip sm tone="red">
        {t('app.wallet.loginExpired')}
      </Chip>
    );
  if (wallet.state === 'logging-in')
    return (
      <Chip sm tone="neutral">
        {t('app.wallet.loggingIn')}
      </Chip>
    );
  if (wallet.state === 'not-approved')
    return (
      <Chip sm tone="red">
        {t('app.wallet.notApproved')}
      </Chip>
    );
  if (wallet.state === 'unchecked')
    return (
      <Chip sm tone="neutral" title={t('app.wallet.uncheckedTitle')}>
        {t('app.wallet.loginNotChecked')}
      </Chip>
    );
  if (wallet.endsSoon !== null)
    return (
      <Chip sm tone="amber">
        {t('app.wallet.renewBy', { date: fmtDateShort(wallet.endsSoon, { year: 'numeric' }) })}
      </Chip>
    );
  return (
    <Chip sm tone="green">
      {t('app.wallet.loggedIn')}
    </Chip>
  );
}

/**
 * The header's one account button: Settings and the active Boros wallet open
 * the same drawer, so they are one control (his call 2026-09-23). With a
 * wallet it shows the gear, the address (no Boros mark, his call) and a green dot when this terminal is
 * logged in to it — no dot for every other state; the words for those live in
 * the drawer's Boros wallet row. Without a wallet it is the plain gear.
 * `extra` rides inside the same tile, after a
 * hairline — the setup progress, so the account's set-up and its wallet read
 * as one thing; it renders nothing once setup is done.
 */
export function ActiveWalletChip({
  onOpen,
  showWallet = true,
  extra,
}: {
  onOpen: () => void;
  showWallet?: boolean;
  extra?: ReactNode;
}) {
  const wallet = useActiveWallet();
  const { t } = useTranslation();
  const plain = !showWallet || !wallet.address || !wallet.state;
  const loggedIn = wallet.state === 'can-trade';
  // The live Boros wallet button: a 35px wash tile, the logged-in dot in
  // Boros blue (green is kept for a long). With an `extra`, the tile is the
  // capsule and each part inside it takes its own hover.
  const tile = 'inline-flex h-[35px] shrink-0 items-center rounded-[4px] bg-wash/10 text-ink-50';
  const main = (
    <button
      type="button"
      onClick={onOpen}
      title={t(plain ? 'app.settings' : 'app.wallet.settingsTitle')}
      aria-label={
        plain
          ? t('app.settings')
          : t(loggedIn ? 'app.wallet.settingsAriaLoggedIn' : 'app.wallet.settingsAria', { address: wallet.address })
      }
      className={`${extra === undefined ? `${tile} hover:bg-wash/[0.15]` : 'inline-flex h-full items-center rounded-[4px] hover:bg-wash/[0.06]'} ${
        plain ? 'w-[35px] justify-center' : 'gap-2 whitespace-nowrap px-3 text-[12px] font-medium'
      } transition-colors`}
    >
      <Settings size={16} strokeWidth={1.6} aria-hidden className="shrink-0" />
      {!plain && <span className="num">{short(wallet.address!)}</span>}
      {!plain && loggedIn && (
        <span role="img" aria-label={t('app.wallet.loggedIn')} title={t('app.wallet.loggedIn')} className="size-1.5 rounded-full bg-info" />
      )}
    </button>
  );
  if (extra === undefined) return main;
  return (
    <span className={tile}>
      {main}
      {extra}
    </span>
  );
}
