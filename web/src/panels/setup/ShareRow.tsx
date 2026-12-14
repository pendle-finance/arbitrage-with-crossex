import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Spinner } from '../../components/Spinner';
import { localizeServerText } from '../../i18n/serverMessages';
import { ConsentModal } from '../../chat/ConsentModal';
import { SharingBenefits } from '../../chat/SharingBenefits';
import { useMarkSharingAsked, useSetSharing } from '../../chat/sharingApi';
import { SetupRowFrame } from './SetupRowFrame';
import type { SetupRowProps } from './setupState';

const Line = ({ label, children }: { label: string; children: ReactNode }) => (
  <>
    <dt className="text-ink-400">{label}</dt>
    <dd className="text-ink-100">{children}</dd>
  </>
);

/**
 * Step 4 of the first-run setup, offered once Telegram alerts sync: the last
 * thing sharing needs. Either answer finishes setup, and both count as asked,
 * so the one-time card never offers it again.
 */
export function ShareRow({ row, onFinish }: { row: SetupRowProps; onFinish: (sharingOn: boolean) => void }) {
  const { t } = useTranslation();
  const setSharing = useSetSharing();
  const markAsked = useMarkSharingAsked();
  const [fields, setFields] = useState(false);

  const turnOn = () =>
    setSharing.mutate(true, {
      onSuccess: (next) => {
        if (next.on) onFinish(true);
      },
    });
  // Setup finishes whatever the server answers: a lost Not now only means
  // the card offers sharing once more.
  const skip = () => {
    markAsked.mutate();
    onFinish(false);
  };

  return (
    <SetupRowFrame n={4} title={t('app.setup.shareTitle')} row={row} isDone={false} state={t('app.setup.optional')}>
      <div className="flex flex-col gap-4 text-xs">
        <div className="flex flex-col gap-2.5">
          <p className="text-[13px] font-medium text-ink-50">{t('app.setup.shareLead')}</p>
          <SharingBenefits compact />
        </div>
        <dl className="grid grid-cols-[84px_1fr] gap-x-3 gap-y-1.5 rounded-lg border border-ink-800 bg-wash/[0.03] px-3 py-2.5">
          <Line label={t('chat.consent.sent')}>
            {t('chat.consent.sentPositions')}. {t('chat.consent.sentActions')}.
          </Line>
          <Line label={t('chat.consent.when')}>{t('chat.consent.whenEvery')}</Line>
          <Line label={t('chat.consent.linkedTo')}>{t('chat.consent.linkedTelegram')}</Line>
          <Line label={t('chat.consent.neverSent')}>{t('chat.consent.neverKeys')}</Line>
          <Line label={t('chat.consent.aiChat')}>{t('chat.consent.chatGoogle')}</Line>
        </dl>
        {setSharing.isError && (
          <p role="alert" className="text-guava">
            {localizeServerText(setSharing.error.message)}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className="btn-primary" disabled={setSharing.isPending} onClick={turnOn}>
            {setSharing.isPending && <Spinner />}
            {t('app.setup.shareTurnOn')}
          </button>
          <button type="button" className="btn" disabled={setSharing.isPending} onClick={skip}>
            {t('app.setup.shareSkip')}
          </button>
          <button type="button" className="btn-link ml-auto" onClick={() => setFields(true)}>
            {t('app.setup.shareEveryField')}
          </button>
        </div>
        <p className="text-ink-500">{t('chat.consent.offAnyTime')}</p>
      </div>
      {fields && <ConsentModal onClose={() => setFields(false)} />}
    </SetupRowFrame>
  );
}
