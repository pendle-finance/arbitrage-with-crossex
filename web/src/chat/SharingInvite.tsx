/**
 * The one-time offer of data sharing, for a terminal set up before step 4
 * existed or one that linked Telegram after setup. It shows only while Turn on
 * would succeed, and any answer (On, Not now, the ×) ends it for this terminal:
 * the server keeps that, so every browser on the terminal agrees.
 */
import { Sparkles, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useBorosAgent } from '../api/queries';
import { localizeServerText } from '../i18n/serverMessages';
import { short } from '../panels/HomeControls';
import { ConsentModal } from './ConsentModal';
import { offersSharing, useMarkSharingAsked, useSetSharing, useSharing } from './sharingApi';
import { SharingBenefits } from './SharingBenefits';

export function SharingInvite({ enabled, onTurnedOn }: { enabled: boolean; onTurnedOn: () => void }) {
  const { t } = useTranslation();
  const sharing = useSharing();
  const setSharing = useSetSharing();
  const markAsked = useMarkSharingAsked();
  const [consent, setConsent] = useState(false);
  // Not locked means logged in with Telegram synced for this wallet.
  const wallet = useBorosAgent().data?.root ?? null;

  if (!enabled || !offersSharing(sharing.data)) return null;

  if (consent) {
    return (
      <ConsentModal
        onClose={() => {
          setConsent(false);
          setSharing.reset();
        }}
        onTurnOn={() =>
          setSharing.mutate(true, {
            onSuccess: (next) => {
              if (next.on) onTurnedOn();
            },
          })
        }
        pending={setSharing.isPending}
        error={setSharing.isError ? localizeServerText(setSharing.error.message) : null}
      />
    );
  }

  return (
    <div
      role="dialog"
      aria-label={t('chat.invite.title')}
      className="share-glow fixed bottom-5 right-5 z-50 flex w-[360px] flex-col gap-3 rounded-lg border border-info bg-ink-850 p-4 text-xs"
    >
      <div className="flex items-center gap-2.5">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-info/20 text-pastel-blue">
          <Sparkles size={15} strokeWidth={1.8} aria-hidden />
        </span>
        <h2 className="flex-1 text-[13.5px] font-semibold text-ink-50">{t('chat.invite.title')}</h2>
        <span className="rounded bg-pastel-blue px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide text-ink-950">
          {t('chat.invite.new')}
        </span>
        <button
          type="button"
          aria-label={t('common.dismiss')}
          onClick={() => markAsked.mutate()}
          className="px-1 text-ink-500 transition-colors hover:text-ink-200"
        >
          <X size={14} aria-hidden />
        </button>
      </div>
      <p className="text-ink-200">{t('chat.invite.body', { wallet: wallet ? short(wallet) : '' })}</p>
      <SharingBenefits compact />
      <div className="flex items-center gap-2">
        <button type="button" className="btn-primary" onClick={() => setConsent(true)}>
          {t('chat.invite.review')}
        </button>
        <button type="button" className="btn" onClick={() => markAsked.mutate()}>
          {t('common.notNow')}
        </button>
      </div>
    </div>
  );
}
