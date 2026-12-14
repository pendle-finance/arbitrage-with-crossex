import { RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCheckForUpdate, useVersion } from '../api/queries';
import { SharingSettings } from '../chat/SharingSettings';
import { Drawer } from '../components/Drawer';
import { GithubMark } from '../components/GithubMark';
import { SegmentedToggle } from '../components/SegmentedToggle';
import { setLanguage } from '../i18n';
import { isLanguage, LANGUAGES, type Language } from '../i18n/languages';
import { REPO_URL } from '../lib/app';
import type { SetupStep } from './setup/setupState';
import { SetupRows } from './setup/SetupRows';

export function SettingsDrawer({
  open,
  onClose,
  focusStep = null,
  onSharingOn = () => undefined,
}: {
  open: boolean;
  onClose: () => void;
  focusStep?: SetupStep | null;
  /** Runs once data sharing is saved On from this drawer. */
  onSharingOn?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const language: Language = isLanguage(i18n.language) ? i18n.language : LANGUAGES[0].code;
  const version = useVersion(); // same query key as the header pill — deduped
  const install = version.data?.install ?? null;
  const check = useCheckForUpdate();
  // The drawer stays mounted while closed, so an old result would greet the
  // next open as if it were new.
  const resetCheck = check.reset;
  useEffect(() => {
    if (!open) resetCheck();
  }, [open, resetCheck]);
  const [openStep, setOpenStep] = useState<SetupStep | null>(open ? focusStep : null);
  const [committed, setCommitted] = useState({ open, focusStep });
  if (committed.open !== open || committed.focusStep !== focusStep) {
    setCommitted({ open, focusStep });
    if (open) setOpenStep(focusStep);
  }

  return (
    <Drawer open={open} title={t('app.settings')} onClose={onClose}>
      <div className="flex flex-col gap-6">
        {/* Named like the first-run checklist ("Set up the terminal"), so the
            three rows read as the same setup, reopened (his call 2026-09-23). */}
        <section>
          <h3 className="mb-2 text-[12px] font-normal leading-[14.52px] text-ink-300">
            {t('app.settingsDrawer.terminalSetup')}
          </h3>
          <SetupRows
            openStep={openStep}
            onOpenStep={setOpenStep}
            onDone={() => setOpenStep(null)}
            variant="settings"
          />
        </section>
        {/* Next to the Telegram row it needs. */}
        <SharingSettings onTurnedOn={onSharingOn} />
        <section>
          <h3 className="mb-2 text-[12px] font-normal leading-[14.52px] text-ink-300">{t('app.language')}</h3>
          <SegmentedToggle<Language>
            value={language}
            options={LANGUAGES.map((l) => ({ value: l.code, label: l.label }))}
            onChange={setLanguage}
            ariaLabel={t('app.language')}
            fill
          />
        </section>
        <section>
          <h3 className="mb-2 text-[12px] font-normal leading-[14.52px] text-ink-300">
            {t('app.settingsDrawer.about')}
          </h3>
          <div className="flex flex-col gap-[5px] rounded border border-ink-700 px-3 py-[11px] text-[11.5px] text-ink-100">
            <div className="flex items-baseline justify-between gap-3">
              <div className="num">
                {t('app.settingsDrawer.version', { version: version.data?.current ?? t('app.unknownLower') })}
                {/* Gold, not a button: an available update is a FACT about this
                    install, and the upgrade runs through the installer, not from
                    in here. Colouring it is what makes it noticed. */}
                {version.data?.updateAvailable && version.data.latest ? (
                  <span className="text-gold">{t('app.settingsDrawer.available', { version: version.data.latest })}</span>
                ) : check.isSuccess ? (
                  <span className="text-ink-300">
                    {t(
                      check.data.freshRead === 'failed'
                        ? 'app.settingsDrawer.checkFailed'
                        : check.data.freshRead === 'skipped'
                          ? 'app.settingsDrawer.checkedRecently'
                          : 'app.settingsDrawer.upToDate',
                    )}
                  </span>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-3">
                {/* The server re-reads GitHub at most once in 5 minutes; the
                    header's update pill picks up what it finds. */}
                {version.data?.checkOn ? (
                  <button
                    type="button"
                    aria-label={t('app.settingsDrawer.checkUpdates')}
                    title={t('app.settingsDrawer.checkUpdates')}
                    disabled={check.isPending}
                    onClick={() => check.mutate()}
                    className="inline-flex items-center text-ink-300 hover:text-ink-100 disabled:cursor-wait"
                  >
                    <RefreshCw size={13} className={check.isPending ? 'animate-spin' : ''} />
                  </button>
                ) : null}
                <a
                  href={REPO_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 text-ink-300 hover:text-ink-100"
                >
                  <GithubMark size={13} />
                  GitHub
                </a>
              </div>
            </div>
            {/* Which code is actually running: the installer records the exact
                commit it laid down, so "did I install what I audited?" has an
                answer in the app. A checkout has no installer provenance. */}
            <div className="num text-[11px] text-ink-300">
              {install ? (
                <>
                  {install.commit ? (
                    install.repo ? (
                      <a
                        href={`https://github.com/${install.repo}/commit/${install.commit}`}
                        target="_blank"
                        rel="noreferrer"
                        className="underline decoration-ink-600 underline-offset-2 hover:text-ink-200"
                      >
                        {install.commit.slice(0, 9)}
                      </a>
                    ) : (
                      install.commit.slice(0, 9)
                    )
                  ) : (
                    t('app.settingsDrawer.commitUnknown')
                  )}
                  {install.requestedRef ? ` · ${install.requestedRef}` : ''}
                  {install.installedAt ? t('app.settingsDrawer.installed', { date: install.installedAt.slice(0, 10) }) : ''}
                </>
              ) : (
                t('app.settingsDrawer.sourceCheckout')
              )}
            </div>
          </div>
        </section>
      </div>
    </Drawer>
  );
}
