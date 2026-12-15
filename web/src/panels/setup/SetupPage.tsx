import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { offersSharing, useSharing } from '../../chat/sharingApi';
import { SETUP_STEPS, useSetupState, type SetupStep } from './setupState';
import { SetupRows } from './SetupRows';
import { ShareRow } from './ShareRow';

export function SetupPage({ onFinish }: { onFinish: (sharingOn?: boolean) => void }) {
  const { t } = useTranslation();
  const { steps, firstMissing, isLoading } = useSetupState();
  const sharing = useSharing();
  const [openStep, setOpenStep] = useState<SetupStep | null | undefined>(undefined);
  // Step 4 is optional and shows only once reached: it is never a missing step.
  const [shareOpen, setShareOpen] = useState(false);

  useEffect(() => {
    if (!isLoading && openStep === undefined) setOpenStep(firstMissing);
  }, [isLoading, openStep, firstMissing]);

  const advance = (from: SetupStep) => {
    const next = SETUP_STEPS.slice(SETUP_STEPS.indexOf(from) + 1).find((step) => steps[step] === 'missing');
    if (next) {
      setOpenStep(next);
      return;
    }
    // Offered only when Turn on would succeed, so a skipped Telegram skips it
    // too. Read fresh: the cached state can predate the Telegram sync just done.
    void sharing.refetch().then(({ data }) => {
      if (!offersSharing(data)) {
        onFinish();
        return;
      }
      setOpenStep(null);
      setShareOpen(true);
    });
  };

  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-4 px-4 py-10">
      <h1 className="text-base font-semibold text-ink-50">{t('app.setup.pageTitle')}</h1>
      <SetupRows
        openStep={openStep}
        onOpenStep={(step) => {
          setOpenStep(step);
          if (step !== null) setShareOpen(false);
        }}
        onDone={advance}
        variant="setup"
        extra={
          shareOpen && (
            <ShareRow
              row={{ open: true, onOpen: () => undefined, onClose: () => setShareOpen(false), onDone: () => onFinish(), variant: 'setup' }}
              onFinish={onFinish}
            />
          )
        }
      />
    </div>
  );
}
