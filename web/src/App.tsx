import { useTranslation } from 'react-i18next';
import { BookOpen, Sparkles } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useBorosAgent, useCredentials, useDisclaimer, useOpenOrders, usePositions } from './api/queries';
import { AskAiUnlock } from './chat/AskAiUnlock';
import { SharingInvite } from './chat/SharingInvite';
import { useToast } from './components/Toast';
import { useSharing } from './chat/sharingApi';
import { AccountStatusStrip } from './panels/accounts/AccountsUi';
import { ActiveWalletChip } from './components/ActiveWalletChip';
import { BorrowChip } from './components/BorrowChip';
import { BrandMark } from './components/BrandMark';
import { CountBadge } from './components/CountBadge';
import { DisclaimerGate } from './components/DisclaimerGate';
import { FinishSetupPill } from './components/FinishSetupPill';
import { StaleNotice } from './components/FreshnessIndicator';
import { TooltipLayer } from './components/TooltipLayer';
import { UpdateIndicator } from './components/UpdateIndicator';
import { markGuideHintDone, UserGuideHint } from './components/UserGuideHint';
import { TableSkeleton } from './components/Skeleton';
import { ACTIVE_TAB_KEY, isTabId, TabBar, TabPanel, type TabId } from './components/TabBar';
import { readJson, writeJson } from './lib/storage';
import { BalancesPanel } from './panels/BalancesPanel';
import { FeesPanel } from './panels/FeesPanel';
import { OpenOrdersPanel } from './panels/OpenOrdersPanel';
import { OpportunitiesPanel } from './panels/OpportunitiesPanel';
import { AssetsHome } from './panels/assets/AssetsHome';
import { SettingsDrawer } from './panels/SettingsDrawer';
import { SetupPage } from './panels/setup/SetupPage';
import { SETUP_SHOWN_KEY, useSetupState, type SetupStep } from './panels/setup/setupState';
import { TrackedAddressProvider } from './panels/trackedAddress';
import { RollSignalProvider } from './panels/rollSignal';
import { RebalanceModalHost } from './panels/RebalanceModal';
import { RebalanceOpenerProvider } from './panels/rebalanceOpener';
import { RollOverBanner } from './panels/RollOverBanner';
import { TradesPanel } from './panels/TradesPanel';
import { Modal } from './components/Modal';
import { RecoveryBanner } from './trade/RecoveryBanner';
import { StrategyWizard } from './trade/StrategyWizard';
import { TradeFlowProvider, useTradeFlow } from './trade/TradeFlow';
import { TradeRail, TradeRailTabs, type Venue } from './trade/TradeRail';

// The markdown renderer is ~160kB and only the guide needs it — split it out so
// opening the terminal doesn't pay for a document most sessions never read.
const UserGuideModal = lazy(() =>
  import('./components/UserGuideModal').then((m) => ({ default: m.UserGuideModal })),
);
// The chat renders markdown too, and only traders who share data open it.
const ChatPanel = lazy(() => import('./chat/ChatPanel').then((m) => ({ default: m.ChatPanel })));


export default function App({ settingsOpenOnMount = false }: { settingsOpenOnMount?: boolean } = {}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [settingsOpen, setSettingsOpen] = useState(settingsOpenOnMount);
  const [settingsFocus, setSettingsFocus] = useState<SetupStep | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [guideSection, setGuideSection] = useState<string | undefined>(undefined);
  const openGuide = useCallback((section?: string) => {
    setGuideSection(section);
    setGuideOpen(true);
  }, []);
  const headerRef = useRef<HTMLElement>(null);
  const sharingOn = useSharing().data?.on === true;
  // A new login starts a new chat: the old answers describe the other wallet's book.
  const chatWallet = useBorosAgent().data?.root ?? 'none';
  const [chatOpen, setChatOpen] = useState(false);
  // Ask AI before sharing is on: what it unlocks and the steps left.
  const [unlockOpen, setUnlockOpen] = useState(false);
  // Sharing just turned on from setup step 4: Ask AI glows until it is opened.
  const [askAiGlow, setAskAiGlow] = useState(false);
  // Off closes the chat for good: turning sharing back on must not reopen it by itself.
  const [wasSharingOn, setWasSharingOn] = useState(sharingOn);
  if (wasSharingOn !== sharingOn) {
    setWasSharingOn(sharingOn);
    if (!sharingOn) setChatOpen(false);
  }
  // null = the user has never picked a tab, so the landing tab is still up for
  // grabs: it resolves to Positions once we know they hold some, else
  // Opportunities. An explicit pick (persisted) always wins.
  const [chosenTab, setChosenTab] = useState<TabId | null>(() => {
    const fromUrl = new URLSearchParams(window.location.search).get('tab');
    if (isTabId(fromUrl)) return fromUrl;
    return readJson<TabId | null>(ACTIVE_TAB_KEY, null, (parsed) => (isTabId(parsed) ? parsed : null));
  });

  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('tab')) return;
    url.searchParams.delete('tab');
    window.history.replaceState(null, '', url);
  }, []);
  const credentials = useCredentials();
  const disclaimer = useDisclaimer();
  const openOrders = useOpenOrders();
  const positions = usePositions();

  useEffect(() => {
    if (chosenTab !== null || positions.isPending) return;
    // Deliberately NOT persisted: with no explicit pick the landing tab should
    // keep tracking whether they actually hold positions.
    setChosenTab((positions.data?.positions?.length ?? 0) > 0 ? 'positions' : 'opportunities');
  }, [chosenTab, positions.isPending, positions.data]);

  const activeTab = chosenTab ?? 'opportunities';

  const setupNeeded = !credentials.isPending && !credentials.data?.configured;
  const [isChecklistKept, setIsChecklistKept] = useState(false);
  useEffect(() => {
    if (setupNeeded) setIsChecklistKept(true);
  }, [setupNeeded]);
  const showsChecklist = setupNeeded || isChecklistKept;
  const isTrading = !credentials.isPending && !showsChecklist;
  const orderCount = openOrders.data?.length ?? 0;
  const ordersBadge =
    orderCount > 0 ? <CountBadge n={orderCount} tone="info" title={t('app.openOrders', { count: orderCount })} /> : undefined;

  const openSettings = useCallback(() => {
    setSettingsFocus(null);
    setSettingsOpen(true);
  }, []);
  const openSettingsAt = useCallback((step: SetupStep) => {
    setSettingsFocus(step);
    setSettingsOpen(true);
  }, []);
  const openLogin = useCallback(() => openSettingsAt('borosWallet'), [openSettingsAt]);

  const openGuideFromHeader = useCallback(() => {
    markGuideHintDone();
    openGuide();
  }, [openGuide]);

  const showTab = (id: TabId) => {
    setChosenTab(id);
    writeJson(ACTIVE_TAB_KEY, id);
  };
  const selectTab = (id: TabId) => {
    showTab(id);
    // A tall tab (Positions) must not leave a short one (Fees) scrolled past
    // its content.
    window.scrollTo({ top: 0 });
  };

  // The header status and the Positions warning open Accounts.
  useEffect(() => {
    const onOpen = (e: Event) => {
      const id = (e as CustomEvent<unknown>).detail;
      if (isTabId(id)) selectTab(id);
    };
    window.addEventListener('crossex:open-tab', onOpen);
    return () => window.removeEventListener('crossex:open-tab', onOpen);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const finishSetup = (sharingOn = false) => {
    writeJson(SETUP_SHOWN_KEY, true);
    setIsChecklistKept(false);
    selectTab('opportunities');
    if (sharingOn) {
      setAskAiGlow(true);
      toast.push('success', t('app.setup.sharingOn'));
    }
  };

  return (
    <TradeFlowProvider>
      <RollSignalProvider>
      <TrackedAddressProvider onOpenSettings={openSettings} onOpenLogin={openLogin}>
      <RebalanceOpenerProvider>
        <TooltipLayer />
        <DisclaimerGate />
        {/* Only once the terminal is usable: the disclaimer gate is a locked
            modal, and the first-run view already leads with its own setup
            guide — a second nudge on top of either is noise. */}
        <UserGuideHint enabled={isTrading && disclaimer.data?.accepted === true} onOpen={() => openGuide()} />
        <div className="flex min-h-full flex-col">
          {/* The tabs live INSIDE the sticky header so they can never hide
              under it. */}
          <header ref={headerRef} className="sticky top-0 z-40 border-b border-ink-700 bg-ink-950/[0.88] backdrop-blur-xl">
            <HeaderBar
              isTrading={isTrading}
              showsChecklist={showsChecklist}
              activeTab={activeTab}
              ordersBadge={ordersBadge}
              onSelectTab={selectTab}
              onOpenSettings={openSettings}
              onOpenSettingsAt={openSettingsAt}
              onGuide={openGuideFromHeader}
              chatOpen={chatOpen}
              askAiGlow={askAiGlow && sharingOn}
              onAskAi={() => {
                setAskAiGlow(false);
                if (sharingOn) setChatOpen((v) => !v);
                else setUnlockOpen(true);
              }}
            />
            {/* INSIDE the sticky header: a hedge about to mature must stay on
                screen while the trader scrolls a long tab, and it is news for
                every tab, not just Positions (his call 2026-09-20). */}
            {isTrading && <RollOverBanner onShowPositions={() => showTab('positions')} />}
          </header>

          {credentials.data?.configured && <RecoveryBanner onOpenTab={selectTab} />}

          {/* The page column: at most 1440px of content (the Boros app's 1280, about an eighth wider: his call) with a
              24px gutter. The order ticket and the wizard overlay on demand. */}
          <main className="mx-auto flex w-full max-w-[1488px] flex-1 items-start gap-5 px-6 pb-24 pt-6">
            <section className="min-w-0 flex-1">
              {credentials.isPending ? (
                <TableSkeleton rows={6} cols={7} />
              ) : showsChecklist ? (
                <SetupPage onFinish={finishSetup} />
              ) : (
                <>
                  {/* Every panel brings its own card chrome, so the tab panels
                      wrap them bare. */}
                  <TabPanel id="opportunities" active={activeTab === 'opportunities'}>
                    <OpportunitiesPanel />
                  </TabPanel>
                  <TabPanel id="positions" active={activeTab === 'positions'}>
                    <AssetsHome />
                  </TabPanel>
                  <TabPanel id="balances" active={activeTab === 'balances'}>
                    <BalancesPanel />
                  </TabPanel>
                  <TabPanel id="orders" active={activeTab === 'orders'}>
                    <OpenOrdersPanel />
                  </TabPanel>
                  <TabPanel id="trades" active={activeTab === 'trades'}>
                    <TradesPanel />
                  </TabPanel>
                  <TabPanel id="fees" active={activeTab === 'fees'}>
                    <FeesPanel />
                  </TabPanel>
                </>
              )}
            </section>
          </main>

          {isTrading && (
            <>
              <StrategyWizard />
              <OrderTicketModal />
            </>
          )}
          <RebalanceModalHost />
          <SharingInvite
            enabled={isTrading && !unlockOpen && !settingsOpen}
            onTurnedOn={() => setChatOpen(true)}
          />
          {unlockOpen && !sharingOn && (
            <AskAiUnlock
              onClose={() => setUnlockOpen(false)}
              onOpenLogin={() => {
                setUnlockOpen(false);
                openLogin();
              }}
              onOpenTelegram={() => {
                setUnlockOpen(false);
                openSettingsAt('telegram');
              }}
              onTurnedOn={() => {
                setUnlockOpen(false);
                setChatOpen(true);
              }}
            />
          )}
          {/* Mounted only while sharing is on: unmounting clears the chat and stops an answer. */}
          {sharingOn && (
            <Suspense fallback={null}>
              <ChatPanel key={chatWallet} open={chatOpen} onClose={() => setChatOpen(false)} headerRef={headerRef} />
            </Suspense>
          )}
          <SettingsDrawer
            open={settingsOpen}
            focusStep={settingsFocus}
            onClose={() => setSettingsOpen(false)}
            onSharingOn={() => {
              setSettingsOpen(false);
              setChatOpen(true);
            }}
          />
          {/* Mounted only while open, so the guide is fetched on first request. */}
          {guideOpen && (
            <Suspense fallback={null}>
              <UserGuideModal
                section={guideSection}
                onClose={() => {
                  setGuideOpen(false);
                  setGuideSection(undefined);
                }}
              />
            </Suspense>
          )}
        </div>
      </RebalanceOpenerProvider>
      </TrackedAddressProvider>
      </RollSignalProvider>
    </TradeFlowProvider>
  );
}

/**
 * The header, two rows. Row 1 is the ACCOUNT: the brand, health beside the
 * Gate and Boros balances, the borrow, the wallet tile with the setup
 * progress. Row 2 is every tab, with the User guide and the Order ticket — the
 * things a trader starts from here — at its right end. Two rows so nothing ever has
 * to be shortened or hidden to fit; row 1 wraps on a narrow window, and the
 * tabs keep their row whatever it does, their underline on the header rule.
 */
function HeaderBar({
  isTrading,
  showsChecklist,
  activeTab,
  ordersBadge,
  onSelectTab,
  onOpenSettings,
  onOpenSettingsAt,
  onGuide,
  chatOpen,
  askAiGlow,
  onAskAi,
}: {
  isTrading: boolean;
  /** First run: no keys yet, so no tabs and no account to show. */
  showsChecklist: boolean;
  activeTab: TabId;
  ordersBadge: ReactNode;
  onSelectTab: (id: TabId) => void;
  onOpenSettings: () => void;
  onOpenSettingsAt: (step: SetupStep) => void;
  onGuide: () => void;
  chatOpen: boolean;
  askAiGlow: boolean;
  /** Null while data sharing is off: there is no chat then. */
  onAskAi: () => void;
}) {
  const { t } = useTranslation();
  // The guide is where traders learn the strategy, so it is named, not just
  // a book icon; what it covers shows on hover.
  const guide = (
    <button
      type="button"
      title={t('app.userGuideTitle')}
      onClick={onGuide}
      className="inline-flex h-[35px] shrink-0 items-center gap-2 rounded-[4px] bg-wash/10 px-3 text-[13px] font-medium text-ink-50 transition-colors hover:bg-wash/[0.15]"
    >
      <BookOpen size={16} strokeWidth={1.6} aria-hidden />
      {t('app.userGuide')}
    </button>
  );
  // Both rows hold to the page's own column (main below), so the brand and
  // the tabs start where the content starts.
  const column = 'mx-auto w-full max-w-[1488px] px-6';
  return (
    <>
      <div className={`${column} flex min-h-[60px] flex-wrap items-center gap-x-3 gap-y-2 py-2`}>
        <BrandMark />
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {/* Unconfigured, /api/account 503s forever and the strip would sit
              on its loading skeleton — hide it until keys exist. */}
          {!showsChecklist && (
            <AccountStatusStrip>
              {/* The borrow, on every tab: the card that clears it lives on
                  Accounts, and a trader on Positions would never learn about
                  it otherwise. */}
              {isTrading && <BorrowChip onOpen={() => onSelectTab('balances')} />}
            </AccountStatusStrip>
          )}
          <UpdateIndicator />
          {/* Setup progress rides inside the wallet tile: one account control. */}
          <StaleNotice />
          {/* First run has no tab row; the guide is exactly what a new
              reader needs, so it rides the account row then. */}
          {!isTrading && guide}
          <ActiveWalletChip
            onOpen={onOpenSettings}
            showWallet={isTrading}
            extra={isTrading ? <SetupPrompt onOpen={onOpenSettingsAt} /> : undefined}
          />
        </div>
      </div>
      {isTrading && (
        <div className="border-t border-ink-700/60">
        {/* Below about 940 px the six tabs do not fit beside the buttons: there the
            buttons take their own line above, so the tabs keep the full width. */}
        <div className={`${column} flex items-stretch gap-5 max-lg:flex-col max-lg:gap-0 lg:h-12`}>
          <div className="flex min-w-0 items-stretch max-lg:order-last max-lg:h-12">
          <TabBar
            active={activeTab}
            onSelect={onSelectTab}
            tabs={[
              // Forward-looking: what to put on next, then what is on.
              { id: 'opportunities', label: t('app.tabs.opportunities'), primary: true },
              { id: 'positions', label: t('app.tabs.positions'), primary: true },
              { id: 'balances', label: t('app.tabs.accounts') },
              { id: 'orders', label: t('app.tabs.openOrders'), badge: ordersBadge },
              { id: 'trades', label: t('app.tabs.trades') },
              { id: 'fees', label: t('app.tabs.fees') },
            ]}
          />
          </div>
          <span className="ml-auto flex shrink-0 items-center gap-2 max-lg:justify-end max-lg:py-2">
            {/* Always here: before sharing is on it opens what sharing unlocks. */}
            <button
              type="button"
              title={t('chat.askAiTitle')}
              aria-expanded={chatOpen}
              onClick={onAskAi}
              className={`inline-flex h-[35px] shrink-0 items-center gap-2 rounded-[4px] bg-wash/10 px-3 text-[13px] font-medium text-ink-50 transition-colors hover:bg-wash/[0.15] ${askAiGlow ? 'share-glow' : ''}`}
            >
              <Sparkles size={16} strokeWidth={1.6} aria-hidden />
              {t('chat.askAi')}
            </button>
            {guide}
            <OrderTicketButton />
          </span>
        </div>
        </div>
      )}
    </>
  );
}

function SetupPrompt({ onOpen }: { onOpen: (step: SetupStep) => void }) {
  const { doneCount, firstMissing, isLoading } = useSetupState();
  const disclaimer = useDisclaimer();
  const hasChecked = useRef(false);
  const isReady = !isLoading && disclaimer.data?.accepted === true;

  useEffect(() => {
    if (!isReady || hasChecked.current) return;
    hasChecked.current = true;
    if (firstMissing === null || readJson(SETUP_SHOWN_KEY, false, (parsed) => parsed === true)) return;
    writeJson(SETUP_SHOWN_KEY, true);
    onOpen(firstMissing);
  }, [isReady, firstMissing, onOpen]);

  if (isLoading || firstMissing === null) return null;
  return <FinishSetupPill doneCount={doneCount} onOpen={() => onOpen(firstMissing)} />;
}

/** Opens the manual order-ticket drawer. Must render inside TradeFlowProvider. */
function OrderTicketButton() {
  const flow = useTradeFlow();
  const { t } = useTranslation();
  return (
    <button
      type="button"
      aria-label={t('app.orderTicket')}
      title={t('app.orderTicketTitle')}
      onClick={flow.openRail}
      // The bar's one primary action, last before the ☰ (the DS primary, l).
      className="inline-flex h-[35px] shrink-0 items-center justify-center whitespace-nowrap rounded-[4px] bg-info px-5 text-[14px] font-semibold text-white transition-colors hover:bg-info/75"
    >
      {t('app.orderTicket')}
    </button>
  );
}

/** The manual ticket, mounted ONLY while its popup is open — a closed popup
 * cannot sit armed with a stale order. Closing also clears any prefills.
 * `locked` while a Boros execution is in flight: closing would unmount the
 * ticket, and its fill report — a partial fill's remediation included — and
 * replay-protection order ids are component state that die with it while the
 * order executes at the venue regardless. */
function OrderTicketModal() {
  const flow = useTradeFlow();
  const [busy, setBusy] = useState(false);
  const [venue, setVenue] = useState<Venue>('perp');
  return (
    flow.railOpen && (
      <Modal
        tabbed
        skinned
        widthClass="w-[740px] max-w-[calc(100vw-32px)]"
        locked={busy}
        onClose={flow.closeRail}
        title={
          <span className="flex h-full items-stretch gap-3">
            <TradeRailTabs venue={venue} onChange={setVenue} />
          </span>
        }
      >
        <TradeRail venue={venue} onVenueChange={setVenue} onBusyChange={setBusy} />
      </Modal>
    )
  );
}
