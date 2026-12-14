import { Check } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SharingState } from '../api/sharing';
import { Modal } from '../components/Modal';
import { Spinner } from '../components/Spinner';
import { localizeServerText } from '../i18n/serverMessages';
import { useSetupState } from '../panels/setup/setupState';
import { useActiveWallet } from '../panels/trackedAddress';
import { ConsentModal } from './ConsentModal';
import { SharingBenefits } from './SharingBenefits';
import { useSetSharing, useSharing } from './sharingApi';

type StepState = 'done' | 'next' | 'later' | 'checking';

/**
 * Where each set-up step stands, for the wallet on screen: logged in means it
 * can trade (its own key, approved, not expired), and Telegram means alerts
 * for that wallet, as Settings reads both. Sharing turns on only once the
 * server finds nothing locking it. Before the state is read, no step acts.
 */
export function unlockSteps(
  state: SharingState | undefined,
  wallet: { canTrade: boolean; telegramDone: boolean },
): { login: StepState; telegram: StepState; share: StepState } {
  if (state === undefined) return { login: 'later', telegram: 'later', share: 'later' };
  // Saved On but paused (logged out): the switch is already on, only the login is missing.
  const share: StepState = state.saved ? 'done' : 'later';
  if (!wallet.canTrade) return { login: 'next', telegram: 'later', share };
  if (state.locked === 'checking') return { login: 'done', telegram: 'checking', share: 'later' };
  if (!wallet.telegramDone || state.locked === 'telegram') return { login: 'done', telegram: 'next', share: 'later' };
  if (state.locked === 'login') return { login: 'next', telegram: 'later', share };
  return { login: 'done', telegram: 'done', share: state.on ? 'done' : 'next' };
}

function Step({ n, state, label, action, onAction }: { n: number; state: StepState; label: string; action: string; onAction: () => void }) {
  const { t } = useTranslation();
  return (
    <li className="flex items-center gap-3">
      <span
        className={`num flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${
          state === 'done' ? 'border border-pastel-blue text-pastel-blue' : state === 'next' ? 'bg-info text-ink-50' : 'border border-ink-700 text-ink-400'
        }`}
      >
        {state === 'done' ? <Check size={12} strokeWidth={2.5} aria-hidden /> : n}
      </span>
      <span className={`flex-1 ${state === 'later' ? 'text-ink-400' : 'text-ink-50'}`}>{label}</span>
      {state === 'done' && <span className="text-[12px] text-pastel-blue">{t('chat.unlock.done')}</span>}
      {state === 'checking' && (
        <span className="flex items-center gap-1.5 text-[12px] text-ink-300">
          <Spinner label={t('chat.unlock.checking')} /> {t('chat.unlock.checking')}
        </span>
      )}
      {state === 'next' && (
        <button type="button" className="btn-primary h-8 px-3 text-[12px]" onClick={onAction}>
          {action}
        </button>
      )}
    </li>
  );
}

/**
 * Ask AI before sharing is on: what sharing unlocks, and the steps left to
 * turn it on. The last step asks for consent as Settings does.
 */
export function AskAiUnlock({
  onClose,
  onOpenLogin,
  onOpenTelegram,
  onTurnedOn,
}: {
  onClose: () => void;
  onOpenLogin: () => void;
  onOpenTelegram: () => void;
  onTurnedOn: () => void;
}) {
  const { t } = useTranslation();
  const sharing = useSharing();
  const setSharing = useSetSharing();
  const [consent, setConsent] = useState(false);
  const active = useActiveWallet();
  const setup = useSetupState();
  const steps = unlockSteps(setup.isLoading ? undefined : sharing.data, { canTrade: active.canTrade, telegramDone: setup.steps.telegram === 'done' });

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
    <Modal title={t('chat.askAi')} onClose={onClose} widthClass="w-[440px]">
      <div className="flex flex-col gap-5 text-[13px] leading-[1.45]">
        <div className="flex flex-col gap-3 rounded-lg border border-info/40 bg-info/[0.08] px-4 py-3.5">
          <p className="text-[14px] font-semibold text-ink-50">{t('chat.unlock.headline')}</p>
          <SharingBenefits />
        </div>
        {sharing.isError && <p className="text-xs text-guava">{t('chat.settings.unavailable')}</p>}
        <ol aria-label={t('chat.unlock.stepsLabel')} className="flex flex-col gap-3">
          <Step n={1} state={steps.login} label={t('chat.unlock.stepLogin')} action={t('chat.unlock.doLogin')} onAction={onOpenLogin} />
          <Step n={2} state={steps.telegram} label={t('chat.unlock.stepTelegram')} action={t('chat.unlock.doTelegram')} onAction={onOpenTelegram} />
          <Step n={3} state={steps.share} label={t('chat.unlock.stepShare')} action={t('chat.unlock.doShare')} onAction={() => setConsent(true)} />
        </ol>
      </div>
    </Modal>
  );
}
