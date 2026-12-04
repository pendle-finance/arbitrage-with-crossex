import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRebalance } from '../api/queries';
import type { CrossexAccount, PositionsResponse, RebalanceView, TransferView } from '../api/types';
import { FreshnessButton } from '../components/FreshnessIndicator';
import {
  accountBodies,
  accountHandler,
  REBALANCE_NOW,
  rebalanceHandler,
  rebalanceViews,
  transferHandler,
  transferViews,
} from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { BalancesPanel } from './BalancesPanel';
import { RebalanceModalHost } from './RebalanceModal';
import { RebalanceOpenerProvider } from './rebalanceOpener';

const GATE_ERROR = { ok: false, error: { category: 'network', message: 'Gate did not answer.', retryable: true } };

function ReadRebalanceAgain() {
  const query = useRebalance();
  return (
    <button type="button" onClick={() => void query.refetch()}>
      read rebalance again
    </button>
  );
}

interface TabState {
  name: string;
  rebalance: RebalanceView;
  transfer: TransferView;
  account: CrossexAccount;
}

const NO_POSITIONS: PositionsResponse = { positions: [], exposure: [] };
const NO_SPOT_READ = 'Set Spot Trading to Read Only to see Gate spot balances.';

const ACCOUNT_A: TabState = {
  name: 'accountA',
  rebalance: rebalanceViews.accountA,
  transfer: transferViews.accountB,
  account: accountBodies.accountA,
};

const ACCOUNT_B: TabState = {
  name: 'accountB',
  rebalance: rebalanceViews.accountB,
  transfer: transferViews.accountB,
  account: accountBodies.accountB,
};

const LEFTOVER: TabState = {
  name: 'leftover after abandon',
  rebalance: rebalanceViews.accountAAbandoned,
  transfer: transferViews.noSpot,
  account: accountBodies.accountARound3,
};

const ACCOUNT_OF: Record<keyof typeof rebalanceViews, CrossexAccount> = {
  accountA: accountBodies.accountA,
  accountARunning: accountBodies.accountARound3,
  accountAHalted: accountBodies.accountARound3,
  accountAAbandoned: accountBodies.accountARound3,
  accountABlocked: accountBodies.accountA,
  accountB: accountBodies.accountB,
  exampleC: accountBodies.exampleC,
  exampleD: accountBodies.exampleD,
  exampleE: accountBodies.exampleE,
  balancedDone: accountBodies.accountB,
  oldDone: accountBodies.accountB,
  exampleERunning: accountBodies.exampleE,
  exampleEAbandoned: accountBodies.exampleE,
  exampleDRunningConvert: accountBodies.exampleD,
  exampleDHaltedConvert: accountBodies.exampleD,
  mixDone: accountBodies.exampleD,
  haltedInside: accountBodies.accountARound3,
  convertDone: accountBodies.accountA,
  balancedNoJob: accountBodies.accountB,
  spotClosed: accountBodies.accountA,
  underMinimum: accountBodies.accountA,
  borrowUnderOne: accountBodies.accountB,
  accountADone: accountBodies.accountA,
  accountADoneShort: accountBodies.accountA,
  lighterSplit: accountBodies.lighter,
  lighterAcross: accountBodies.lighter,
  lighterAcrossRunning: accountBodies.lighter,
  ownerBook: accountBodies.accountA,
  ownerCustomCash: accountBodies.accountA,
  ownerCustomAbove: accountBodies.accountA,
  ownerConvertSplit: accountBodies.accountA,
  ethUp: accountBodies.accountA,
  notWorthIt: accountBodies.accountA,
  refusedMargin: accountBodies.accountA,
  refusedBook: accountBodies.accountA,
  threeWallets: accountBodies.accountA,
  lighterAcrossAbandoned: accountBodies.lighter,
  lighterConvertDone: accountBodies.lighter,
  noLegs: accountBodies.lighter,
  twoBorrows: accountBodies.twoBorrows,
  bigBorrows: accountBodies.bigBorrows,
  oneBorrow: accountBodies.oneBorrow,
  hyperliquidFreeBorrow: accountBodies.hyperliquidFreeBorrow,
  gainOverNegativeCash: accountBodies.gainOverNegativeCash,
  interestPaidSplit: accountBodies.interestPaidSplit,
  oneRouteOnly: accountBodies.oneRouteOnly,
  hiddenRoute: accountBodies.hiddenRoute,
  ownerAccount: accountBodies.accountA,
  recommendedRealize: accountBodies.accountA,
  recommendedCashOnly: accountBodies.accountA,
  notRecommended: accountBodies.accountA,
  realizeRefused: accountBodies.accountA,
  imFull: accountBodies.accountA,
  cashShort: accountBodies.accountA,
  interestFree: accountBodies.accountA,
  noBorrow: accountBodies.accountA,
  moveRunning: accountBodies.accountA,
  moveStopped: accountBodies.accountA,
  moveDone: accountBodies.accountA,
  ownerRealizeRunning: accountBodies.accountA,
  realizePausing: accountBodies.accountA,
  realizePaused: accountBodies.accountA,
  realizeStoppedNotHedged: accountBodies.accountA,
  realizeStoppedMargin: accountBodies.accountA,
  ownerRealizeDone: accountBodies.accountA,
  deleverRunning: accountBodies.accountA,
  deleverPausedGap: accountBodies.accountA,
  deleverStoppedBoros: accountBodies.accountA,
  deleverDone: accountBodies.accountA,
};

const isRebalanceName = (name: string): name is keyof typeof rebalanceViews => name in rebalanceViews;

const EVERY_STATE: TabState[] = [
  ...Object.keys(rebalanceViews)
    .filter(isRebalanceName)
    .map((name) => ({ ...ACCOUNT_B, name, rebalance: rebalanceViews[name], account: ACCOUNT_OF[name] })),
  ...Object.entries(transferViews).map(([name, transfer]) => ({ ...ACCOUNT_B, name: `transfer ${name}`, transfer })),
  LEFTOVER,
];

const region = (name: string) => screen.getByRole('region', { name });

async function show(state: TabState, withDialog = false) {
  server.use(
    rebalanceHandler(state.rebalance),
    transferHandler(state.transfer),
    accountHandler(state.account),
    http.get('/api/positions', () => HttpResponse.json(env(NO_POSITIONS))),
  );
  const shown = renderWithClient(
    withDialog ? (
      <RebalanceOpenerProvider>
        <BalancesPanel />
        <RebalanceModalHost />
      </RebalanceOpenerProvider>
    ) : (
      <BalancesPanel />
    ),
  );
  await screen.findByRole('region', { name: 'Clear debt' });
  await screen.findByRole('group', { name: 'Transfer' });
  return shown;
}

function assetRows(): Record<string, string>[] {
  const table = within(region('CrossEx assets')).getByRole('table');
  const headers = Array.from(table.querySelectorAll('th'), (th) => th.textContent ?? '');
  return Array.from(table.querySelectorAll('tbody tr'), (tr) =>
    Object.fromEntries(Array.from(tr.querySelectorAll('td'), (td, i) => [headers[i], td.textContent ?? ''])),
  );
}

const BLOCK_TAGS = new Set(['P', 'DIV', 'LI']);

function isLeafBlock(el: Element): boolean {
  return BLOCK_TAGS.has(el.tagName) && el.querySelector('p, div, li') === null;
}

function blockTexts(root: ParentNode): string[] {
  const texts: string[] = [];
  for (const el of root.querySelectorAll('p, div, li')) {
    if (!isLeafBlock(el)) continue;
    const stacked = el.querySelector('span.flex-col');
    if (stacked) {
      for (const line of stacked.children) if (line.textContent?.trim()) texts.push(line.textContent.trim());
      continue;
    }
    const value = el.textContent?.trim();
    if (value) texts.push(value);
  }
  return texts;
}

function tabPanel(): HTMLElement {
  return screen.getByTestId('balances-tabpanel');
}

async function renderedTexts() {
  const texts: { name: string; text: string; blocks: string[] }[] = [];
  for (const state of EVERY_STATE) {
    const shown = await show(state);
    const root = tabPanel();
    texts.push({ name: state.name, text: root.textContent ?? '', blocks: blockTexts(root) });
    shown.unmount();
  }
  return texts;
}

const SENTENCE_END = /[.?!](?=\s|$)/g;

function sentencesOf(text: string): string[] {
  const sentences: string[] = [];
  let start = 0;
  let match: RegExpExecArray | null;
  SENTENCE_END.lastIndex = 0;
  while ((match = SENTENCE_END.exec(text))) {
    sentences.push(text.slice(start, match.index + 1));
    start = match.index + 1;
  }
  const rest = text.slice(start).trim();
  if (rest) sentences.push(rest);
  return sentences.map((sentence) => sentence.trim()).filter(Boolean);
}

describe('BalancesPanel layout', () => {
  it('two cards: every account, then the CrossEx assets with Clear debt under them', async () => {
    await show(ACCOUNT_A);
    expect(screen.getAllByRole('region').map((section) => section.getAttribute('aria-label'))).toEqual([
      'Accounts',
      'CrossEx assets',
      'Clear debt',
    ]);
    expect(
      region('Accounts').compareDocumentPosition(region('CrossEx assets')) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // The accounts have their own card; the coins and the borrow share one.
    const accounts = region('Accounts').parentElement as HTMLElement;
    const assets = region('CrossEx assets').parentElement as HTMLElement;
    expect(accounts).toHaveClass('rounded-2xl');
    expect(assets).toHaveClass('rounded-2xl');
    expect(accounts).not.toBe(assets);
    expect(region('Clear debt').parentElement).toBe(assets);
    expect(
      region('CrossEx assets').compareDocumentPosition(region('Clear debt')) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('keeps CrossEx and Boros apart: each venue under its own label', async () => {
    await show(ACCOUNT_A);
    const accounts = region('Accounts');
    const crossex = within(accounts).getByText('CrossEx', { selector: 'span.uppercase' });
    const gate = within(accounts).getByText('Gate CrossEx');
    expect(crossex.compareDocumentPosition(gate) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(crossex.closest('tbody')).toContainElement(gate);
  });

  it('the Assets card shows the table first, then the borrow facts, then Clear debt and Manual Transfer side by side', async () => {
    await show(ACCOUNT_A);
    const assets = region('CrossEx assets');
    const table = within(assets).getByRole('table');
    const facts = region('Clear debt').querySelector('dl') as HTMLElement;
    const transfer = within(region('Clear debt')).getByRole('group', { name: 'Transfer' });
    const rebalance = within(region('Clear debt'))
      .getAllByRole('button', { name: 'Clear debt' })
      .find((el) => el.className.includes('btn')) as HTMLElement;
    expect(table.compareDocumentPosition(facts) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(facts.compareDocumentPosition(rebalance) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(rebalance.compareDocumentPosition(transfer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(rebalance.parentElement).toBe(transfer.parentElement);
    expect(within(transfer).getByRole('button', { name: 'Manual transfer' })).toBeInTheDocument();
    expect([...facts.querySelectorAll('dt')].map((dt) => dt.textContent)).toEqual(['Debt', 'Interest now', 'Interest paid']);
  });

  it('shows no wallet bars and no Liquidation on the tab', async () => {
    await show({ ...ACCOUNT_B, rebalance: rebalanceViews.twoBorrows, account: accountBodies.twoBorrows });
    expect(tabPanel().querySelector('[data-bar-row]')).toBeNull();
    expect(within(tabPanel()).queryByText('Liquidation')).toBeNull();
    expect(within(tabPanel()).queryByText(/Position share|Equity \(cash/)).toBeNull();
  });

  it('Manual Transfer still shows while Rebalance cannot load', async () => {
    server.use(
      http.get('/api/rebalance', () => HttpResponse.json(GATE_ERROR, { status: 500 })),
      transferHandler(transferViews.accountB),
      accountHandler(accountBodies.accountA),
      http.get('/api/positions', () => HttpResponse.json(env(NO_POSITIONS))),
    );
    renderWithClient(<BalancesPanel />);
    const transfer = await screen.findByRole('group', { name: 'Transfer' });
    expect(within(transfer).getByRole('button', { name: 'Manual transfer' })).toBeEnabled();
    expect(await within(region('Clear debt')).findByText(/^Could not load Rebalance\./)).toBeInTheDocument();
    expect(transfer).toBeInTheDocument();
  });

  it('an open Manual Transfer window stays open while Rebalance loads, fails and loads again', async () => {
    let answer: 'wait' | 'fail' | 'ok' = 'wait';
    let release = () => {};
    server.use(
      http.get('/api/rebalance', async () => {
        if (answer === 'wait') await new Promise<void>((resolve) => (release = resolve));
        if (answer === 'fail') return HttpResponse.json(GATE_ERROR, { status: 500 });
        return HttpResponse.json(env(rebalanceViews.twoBorrows));
      }),
      transferHandler(transferViews.accountB),
      accountHandler(accountBodies.twoBorrows),
      http.get('/api/positions', () => HttpResponse.json(env(NO_POSITIONS))),
    );
    const user = userEvent.setup();
    renderWithClient(
      <>
        <BalancesPanel />
        <ReadRebalanceAgain />
      </>,
    );
    const transfer = await screen.findByRole('group', { name: 'Transfer' });
    await user.click(within(transfer).getByRole('button', { name: 'Manual transfer' }));
    const window = await screen.findByRole('dialog');

    answer = 'fail';
    release();
    expect(await within(region('Clear debt')).findByText(/^Could not load Rebalance\./)).toBeInTheDocument();
    expect(window).toBeInTheDocument();
    expect(transfer).toBeInTheDocument();

    answer = 'ok';
    fireEvent.click(screen.getByRole('button', { name: 'read rebalance again' }));
    await waitFor(() =>
      expect(within(region('Clear debt')).getAllByRole('button', { name: 'Clear debt' }).some((el) => el.className.includes('btn'))).toBe(true),
    );
    expect(window).toBeInTheDocument();
    expect(screen.getAllByRole('dialog')).toEqual([window]);
    expect(transfer).toBeInTheDocument();
  });

  it('assets table scrolls with the page', async () => {
    await show(ACCOUNT_B);
    expect(within(region('CrossEx assets')).getByRole('table').parentElement!.className).not.toMatch(/max-h-/);
  });

  it('one info mark', async () => {
    for (const state of [ACCOUNT_A, LEFTOVER]) {
      const shown = await show(state);
      const marks = Array.from(document.querySelectorAll('span[aria-hidden="true"]')).filter(
        (mark) => mark.textContent === 'i',
      );
      expect(marks.map((mark) => mark.closest('[role="button"]')?.firstChild?.textContent), state.name).toEqual([
        'Clear debt',
      ]);
      shown.unmount();
    }
  });
});

describe('BalancesPanel copy in every state', () => {
  beforeEach(() => {
    vi.setSystemTime(REBALANCE_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('no em dash', async () => {
    for (const { name, text } of await renderedTexts()) expect(text, name).not.toMatch(/[–—]/);

    const user = userEvent.setup();
    server.use(
      rebalanceHandler(rebalanceViews.twoBorrows),
      transferHandler(transferViews.accountB),
      accountHandler(accountBodies.twoBorrows),
      http.get('/api/positions', () => HttpResponse.json(env(NO_POSITIONS))),
    );
    const stale = renderWithClient(
      <>
        <BalancesPanel />
        <ReadRebalanceAgain />
      </>,
    );
    await screen.findByRole('region', { name: 'Clear debt' });
    server.use(http.get('/api/rebalance', () => HttpResponse.json(GATE_ERROR, { status: 500 })));
    await user.click(screen.getByRole('button', { name: 'read rebalance again' }));
    const staleChip = await screen.findByText(/^Stale \d+s · retrying$/);
    expect(staleChip.textContent, 'stale · retrying').not.toMatch(/[–—]/);
    stale.unmount();

    const loading = renderWithClient(
      <FreshnessButton dataUpdatedAt={0} staleError={false} title="Refetch all panels" onRefetch={() => {}} />,
    );
    expect(screen.getByText('Loading').textContent, 'before the first read').not.toMatch(/[–—]/);
    loading.unmount();

    const noFunds = await show({ ...ACCOUNT_B, account: accountBodies.noAssets });
    expect(screen.getAllByText('n/a').length).toBeGreaterThan(0);
    expect(tabPanel().textContent, 'margin card, no funds').not.toMatch(/[–—]/);
    noFunds.unmount();
  }, 60_000);

  it('no long sentence', async () => {
    for (const { name, blocks } of await renderedTexts()) {
      for (const block of blocks) {
        for (const sentence of sentencesOf(block)) {
          const words = sentence.split(/\s+/).filter(Boolean);
          expect(words.length, `${name}: "${sentence}"`).toBeLessThanOrEqual(20);
        }
      }
    }
  }, 60_000);

  it('no to Hyperliquid', async () => {
    for (const { name, text } of await renderedTexts()) expect(text, name).not.toMatch(/\b(to|from) Hyperliquid\b/);
  }, 60_000);
});

describe('block sentence check', () => {
  it('flags a long sentence split across three spans', () => {
    const words = Array.from({ length: 25 }, (_, i) => `word${i}`);
    const shown = renderWithClient(
      <p>
        <span>{`${words.slice(0, 9).join(' ')} `}</span>
        <span>{`${words.slice(9, 17).join(' ')} `}</span>
        <span>{`${words.slice(17).join(' ')}.`}</span>
      </p>,
    );
    const [block] = blockTexts(document.body);
    const sentences = sentencesOf(block);
    expect(sentences).toHaveLength(1);
    expect(sentences[0].split(/\s+/).filter(Boolean).length).toBeGreaterThan(20);
    shown.unmount();
  });
});

describe('BalancesPanel assets', () => {
  it('spot rows', async () => {
    await show(ACCOUNT_B);
    const rows = assetRows();
    expect(rows.map((row) => row.Coin)).toEqual(['USDT CrossEx', 'USDC Hyperliquid', 'USDC Gate', 'Gate spot', 'USDT Gate spot']);
    expect(rows[4]).toEqual({ Coin: 'USDT Gate spot', Equity: '', Balance: '318.42', uPnL: '' });
  });

  it('has no Available column', async () => {
    await show(ACCOUNT_B);
    const headers = [...within(region('CrossEx assets')).getByRole('table').querySelectorAll('th')].map((th) => th.textContent);
    expect(headers).toEqual(['Coin', 'Equity', 'Balance', 'uPnL']);
  });

  it('spot row has no equity', async () => {
    await show(ACCOUNT_B);
    expect(assetRows()[4]).toMatchObject({ Coin: 'USDT Gate spot', Equity: '', uPnL: '' });
  });

  it('spot balance adds locked', async () => {
    await show({
      ...ACCOUNT_B,
      transfer: {
        ...transferViews.accountB,
        spot: [
          { coin: 'USDT', available: 300, locked: 18.42 },
          { coin: 'USDC', available: 0, locked: 5 },
        ],
      },
    });
    expect(assetRows().slice(4)).toEqual([
      { Coin: 'USDT Gate spot', Equity: '', Balance: '318.42', uPnL: '' },
      { Coin: 'USDC Gate spot', Equity: '', Balance: '5.00', uPnL: '' },
    ]);
    const user = userEvent.setup();
    const held = within(region('CrossEx assets')).getByRole('button', { name: '318.42' });
    expect(held.firstElementChild).toHaveClass('text-ink-100');
    await user.hover(held);
    expect((await screen.findByRole('tooltip')).textContent).toBe('300.00 free. 18.42 is held by open Gate spot orders.');
    await user.unhover(held);
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    expect(within(region('CrossEx assets')).getByRole('button', { name: '5.00' })).toBeInTheDocument();
  });

  it('a spot balance with nothing held has no hover', async () => {
    await show(ACCOUNT_B);
    expect(within(region('CrossEx assets')).queryByRole('button', { name: '318.42' })).toBeNull();
  });

  it('assets no spot read', async () => {
    await show(LEFTOVER);
    const rows = assetRows();
    const group = rows.findIndex((row) => row.Coin === 'Gate spot');
    expect(group).toBe(rows.length - 2);
    expect(rows[group + 1].Coin.startsWith(NO_SPOT_READ)).toBe(true);
    expect(within(region('CrossEx assets')).getByText(NO_SPOT_READ)).toBeInTheDocument();
  });
});

async function openRebalanceDialog(user: ReturnType<typeof userEvent.setup>) {
  // The card title is a hover trigger named Clear debt too; the action is the <button>.
  const action = within(region('Clear debt'))
    .getAllByRole('button', { name: /^(Clear debt|Move cash)$/ })
    .find((el) => el.tagName === 'BUTTON');
  await user.click(action!);
  return screen.findByRole('dialog');
}

describe('BalancesPanel transfer pick', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('spot link picks USDT wallet and scrolls to Assets', async () => {
    const user = userEvent.setup();
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    await show(ACCOUNT_B, true);
    const assets = region('CrossEx assets');
    const rebalanceDialog = await openRebalanceDialog(user);
    await user.click(await within(rebalanceDialog).findByRole('button', { name: 'Transfer' }));

    const transferDialog = await screen.findByRole('dialog');
    expect(within(transferDialog).getByRole('radio', { name: 'Into CrossEx' })).toBeChecked();
    expect(within(transferDialog).getByRole('radio', { name: 'USDT · CrossEx' })).toBeChecked();
    expect(scroll.mock.contexts.at(-1)).toContainElement(assets);
  });

  it('leftover link picks target wallet', async () => {
    const user = userEvent.setup();
    await show(LEFTOVER, true);
    const rebalanceDialog = await openRebalanceDialog(user);
    await user.click(await within(rebalanceDialog).findByRole('button', { name: 'Transfer' }));

    const transferDialog = await screen.findByRole('dialog');
    expect(within(transferDialog).getByRole('radio', { name: 'Into CrossEx' })).toBeChecked();
    expect(within(transferDialog).getByRole('radio', { name: 'USDC · Hyperliquid' })).toBeChecked();
  });

  it('a USDC line picks the Hyperliquid wallet', async () => {
    const user = userEvent.setup();
    await show({ ...ACCOUNT_B, transfer: transferViews.spotBoth }, true);
    const rebalanceDialog = await openRebalanceDialog(user);
    const links = await within(rebalanceDialog).findAllByRole('button', { name: 'Transfer' });
    expect(links).toHaveLength(2);

    await user.click(links[1]);
    const transferDialog = await screen.findByRole('dialog');
    expect(within(transferDialog).getByRole('radio', { name: 'Into CrossEx' })).toBeChecked();
    expect(within(transferDialog).getByRole('radio', { name: 'USDC · Hyperliquid' })).toBeChecked();
  });

  it('a toward USDT leftover picks USDC · Gate', async () => {
    const user = userEvent.setup();
    await show({
      name: 'exampleEAbandoned',
      rebalance: rebalanceViews.exampleEAbandoned,
      transfer: transferViews.noSpot,
      account: accountBodies.exampleE,
    }, true);
    const rebalanceDialog = await openRebalanceDialog(user);
    await user.click(await within(rebalanceDialog).findByRole('button', { name: 'Transfer' }));

    const transferDialog = await screen.findByRole('dialog');
    expect(within(transferDialog).getByRole('radio', { name: 'Into CrossEx' })).toBeChecked();
    expect(within(transferDialog).getByRole('radio', { name: 'USDC · Gate' })).toBeChecked();
  });
});

describe('BalancesPanel spot group', () => {
  it('all spot coins at 0 hide the group', async () => {
    await show({ ...ACCOUNT_B, transfer: transferViews.spotZero });
    expect(within(region('CrossEx assets')).queryByRole('button', { name: 'Gate spot' })).toBeNull();
  });

  it('no CrossEx assets and no Spot read', async () => {
    await show({ ...ACCOUNT_B, transfer: transferViews.noSpot, account: accountBodies.noAssets });
    const assets = region('CrossEx assets');
    expect(within(assets).queryByRole('button', { name: 'Gate spot' })).toBeNull();
    expect(within(assets).getByText(NO_SPOT_READ)).toBeInTheDocument();
    expect(within(assets).getByText('No balances')).toBeInTheDocument();
  });

  it('an empty CrossEx with no Spot read shows the deposit hint and the spot line', async () => {
    await show({ ...ACCOUNT_B, transfer: transferViews.noSpot, account: accountBodies.noAssets });
    const assets = region('CrossEx assets');
    expect(within(assets).getByText('Deposit collateral to CrossEx to get started.')).toBeInTheDocument();
    expect(within(assets).getByText(NO_SPOT_READ)).toBeInTheDocument();
  });

  it('an empty CrossEx with spot money still lists the spot rows', async () => {
    await show({ ...ACCOUNT_B, account: accountBodies.noAssets });
    const assets = region('CrossEx assets');
    const rows = assetRows();
    expect(rows.map((row) => row.Coin)).toContain('Gate spot');
    expect(rows.find((row) => row.Coin === 'USDT Gate spot')).toMatchObject({ Balance: '318.42' });
    expect(within(assets).queryByText('No balances')).toBeNull();
  });
});
