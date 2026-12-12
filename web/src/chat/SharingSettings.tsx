import { Sparkles } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SharingState } from '../api/sharing';
import { useBorosAgent } from '../api/queries';
import { Switch } from '../components/Switch';
import { localizeServerText } from '../i18n/serverMessages';
import { fmtClock, fmtSyncAge } from '../lib/fmt';
import { useNow } from '../lib/useNow';
import { ConsentModal } from './ConsentModal';
import { useSetSharing, useSharing } from './sharingApi';

function Caption({ state, now }: { state: SharingState; now: number }) {
  const { t } = useTranslation();
  // Saved On but paused: say so, and what brings it back.
  if (state.saved && state.locked === 'checking') return <>{t('chat.settings.pausedChecking')}</>;
  if (state.saved && state.locked === 'telegram') return <span className="text-gold">{t('chat.settings.pausedTelegram')}</span>;
  if (state.saved && state.locked === 'login') return <span className="text-gold">{t('chat.settings.pausedLogin')}</span>;
  if (state.locked === 'checking') return <>{t('chat.settings.checking')}</>;
  if (state.locked === 'telegram') return <>{t('chat.settings.lockedTelegram')}</>;
  if (state.locked === 'login') return <>{t('chat.settings.lockedLogin')}</>;
  if (!state.on) return null;
  const { lastError, lastSentAt } = state;
  if (lastError && (lastSentAt === null || lastError.at > lastSentAt))
    return <span className="num text-gold">{t('chat.settings.failed', { time: fmtClock(lastError.at) })}</span>;
  if (lastSentAt === null) return <>{t('chat.settings.notSent')}</>;
  return <span className="num">{t('chat.settings.sentAgo', { age: fmtSyncAge(now - lastSentAt) })}</span>;
}

/** The Settings section. Turning it on asks for consent first; `onTurnedOn` runs once it is saved. */
export function SharingSettings({ onTurnedOn }: { onTurnedOn: () => void }) {
  const { t } = useTranslation();
  const sharing = useSharing();
  const setSharing = useSetSharing();
  const agent = useBorosAgent();
  const now = useNow(30_000);
  const [consent, setConsent] = useState<'turn-on' | 'view' | null>(null);
  const state = sharing.data;
  const wallet = agent.data?.configured ? agent.data.rootMasked : null;

  const closeConsent = () => {
    setConsent(null);
    setSharing.reset();
  };
  const turnOn = () =>
    setSharing.mutate(true, {
      onSuccess: (next) => {
        if (!next.on) return;
        setConsent(null);
        onTurnedOn();
      },
    });

  const offFailed = setSharing.isError && setSharing.variables === false;
  return (
    <section>
      <h3 className="mb-2 text-[12px] font-normal leading-[14.52px] text-ink-300">{t('chat.settings.title')}</h3>
      <div className="flex flex-col gap-1.5 rounded border border-ink-700 px-3 py-[11px]">
        <div className="flex items-center justify-between">
          {/* Saved On but paused still reads On, and turns Off: a paused switch is never hidden behind a lock. */}
          <Switch
            on={state?.on === true || state?.saved === true}
            disabled={!state || (state.locked !== null && !state.saved) || setSharing.isPending}
            onChange={(next) => {
              if (next) setConsent('turn-on');
              else setSharing.mutate(false);
            }}
            label={state?.on ? t('chat.settings.on') : state?.saved ? t('chat.settings.paused') : t('chat.settings.off')}
          />
          <button type="button" className="btn-link" onClick={() => setConsent('view')}>
            {t('chat.settings.whatIsSent')}
          </button>
        </div>
        {state?.on !== true && (
          <p className="flex items-center gap-1.5 text-xs font-medium text-info">
            <Sparkles size={13} strokeWidth={1.8} aria-hidden className="shrink-0" />
            {t('chat.settings.unlockLine')}
          </p>
        )}
        <p className="text-xs text-ink-400">
          {state ? <Caption state={state} now={now} /> : sharing.isError ? t('chat.settings.unavailable') : null}
        </p>
        {offFailed && <p className="text-xs text-guava">{localizeServerText(setSharing.error.message)}</p>}
      </div>
      {consent && (
        <ConsentModal
          wallet={wallet}
          onClose={closeConsent}
          onTurnOn={consent === 'turn-on' ? turnOn : undefined}
          pending={setSharing.isPending}
          error={consent === 'turn-on' && setSharing.isError ? localizeServerText(setSharing.error.message) : null}
        />
      )}
    </section>
  );
}
