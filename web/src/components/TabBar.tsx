/**
 * Top-level view switcher: one tab row in the header's second row. Panels stay
 * MOUNTED while inactive (hidden via the `hidden` attribute) so react-query
 * polling and live count badges keep working off-screen.
 */
import { useTranslation } from 'react-i18next';
import { createContext, Fragment, useContext, type ReactNode } from 'react';

export const ACTIVE_TAB_KEY = 'crossex:activeTab:v1';

export const TAB_IDS = ['opportunities', 'positions', 'balances', 'orders', 'trades', 'fees'] as const;
export type TabId = (typeof TAB_IDS)[number];

export const TabActiveContext = createContext(true);

export function useTabActive(): boolean {
  return useContext(TabActiveContext);
}

export function isTabId(v: unknown): v is TabId {
  return typeof v === 'string' && (TAB_IDS as readonly string[]).includes(v);
}

export interface TabDef {
  id: TabId;
  label: string;
  /** The two views the terminal exists for. The rest sit after a divider. */
  primary?: boolean;
  /** Live count chip etc. — rendered after the label. */
  badge?: ReactNode;
}

/** The tab row, as the live Boros nav's links: 14px, the current one white
 * over a 2px info underline at the bar's bottom edge. Opportunities and
 * Positions lead; the reference tabs follow a divider. */
export function TabBar({
  tabs,
  active,
  onSelect,
}: {
  tabs: TabDef[];
  active: TabId;
  onSelect: (id: TabId) => void;
}) {
  const { t } = useTranslation();
  return (
    <div role="tablist" aria-label={t('app.sections')} className="-ml-3 flex min-w-0 items-stretch overflow-x-auto">
      {tabs.map((tab, i) => {
        const on = tab.id === active;
        const opensSecondary = !tab.primary && Boolean(tabs[i - 1]?.primary);
        return (
          <Fragment key={tab.id}>
            {opensSecondary && <span aria-hidden="true" className="mx-2 h-4 w-px shrink-0 self-center bg-ink-700" />}
            <button
              type="button"
              role="tab"
              id={`tab-${tab.id}`}
              aria-selected={on}
              aria-controls={`panel-${tab.id}`}
              data-active={on}
              onClick={() => onSelect(tab.id)}
              className={`relative flex shrink-0 items-center gap-2 whitespace-nowrap px-3 text-[14px] transition-colors after:absolute after:inset-x-3 after:bottom-0 after:h-0.5 after:rounded-full after:content-[''] ${
                on ? 'text-ink-50 after:bg-info' : 'text-ink-400 after:bg-transparent hover:text-ink-300'
              }`}
            >
              {tab.label}
              {tab.badge}
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}

export function TabPanel({
  id,
  active,
  children,
}: {
  id: TabId;
  active: boolean;
  children: ReactNode;
}) {
  return (
    <div role="tabpanel" id={`panel-${id}`} aria-labelledby={`tab-${id}`} hidden={!active}>
      <TabActiveContext.Provider value={active}>{children}</TabActiveContext.Provider>
    </div>
  );
}
