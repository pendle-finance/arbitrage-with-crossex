import { useTranslation } from 'react-i18next';
import { SETUP_STEPS } from '../panels/setup/setupState';

/** The setup progress as the second half of the wallet tile ("Setup 2/3"):
 * a hairline, then amber words on the tile's own surface — no pill of its
 * own. The accessible name keeps the full words. Nothing once setup is done. */
export function FinishSetupPill({ doneCount, onOpen }: { doneCount: number; onOpen: () => void }) {
  const { t } = useTranslation();
  if (doneCount >= SETUP_STEPS.length) return null;
  return (
    <>
      <span aria-hidden className="h-4 w-px shrink-0 bg-wash/[0.15]" />
      <button
        type="button"
        onClick={onOpen}
        aria-label={`${t('app.finishSetup')} ${doneCount}/${SETUP_STEPS.length}`}
        title={t('app.finishSetup')}
        className="inline-flex h-full items-center gap-1.5 whitespace-nowrap rounded-[4px] px-3 text-[12px] font-medium text-warning transition-colors hover:bg-wash/[0.06]"
      >
        {t('app.finishSetupShort')}
        <span className="num">
          {doneCount}/{SETUP_STEPS.length}
        </span>
      </button>
    </>
  );
}
