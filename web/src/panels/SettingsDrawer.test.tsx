import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { TelegramInfo } from '../api/types';
import {
  agentStatus,
  mockWorld as mockSetupWorld,
  telegramInfo,
  versionHandler,
  type SetupWorld,
} from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { SettingsDrawer } from './SettingsDrawer';
import type { SetupStep } from './setup/setupState';

const WALLET = `0xab18${'0'.repeat(32)}ed9d`;
const PASTED = `0x3f2a${'1'.repeat(32)}91c0`;
const CAVEAT =
  'Alerts use data up to 5 min old. Trades outside the terminal count after the next sync.';

const connectedTelegram = (settings = { liquidation: true, interest: true, maturity: true, rollover: true }): TelegramInfo =>
  telegramInfo({ connected: true, state: 'connected', settings, lastSyncAt: Date.now() - 180_000 });

const at = (hours: number, minutes: number) => new Date(2026, 8, 18, hours, minutes).getTime();

function mockWorld(over: Partial<SetupWorld> = {}): SetupWorld {
  const world = mockSetupWorld(over);
  server.use(versionHandler({ current: '1.6.3', latest: '1.6.3' }));
  return world;
}

function mockAllDone(telegram: TelegramInfo = connectedTelegram()): SetupWorld {
  localStorage.setItem('crossex.strategy.v1', JSON.stringify({ address: WALLET }));
  return mockWorld({ keyConfigured: true, agent: agentStatus({ configured: true, root: WALLET }), telegram });
}

const renderDrawer = () => renderWithClient(<SettingsDrawer open onClose={vi.fn()} />);

const row = (name: string) => screen.getByRole('region', { name });


async function clickEdit(name: string) {
  const user = userEvent.setup();
  await user.click(await within(row(name)).findByRole('button', { name: 'Expand' }));
  return user;
}

const drive: { focus: (step: SetupStep | null) => void; setOpen: (open: boolean) => void } = {
  focus: () => undefined,
  setOpen: () => undefined,
};

function FocusHarness({ initial }: { initial: SetupStep | null }) {
  const [step, setStep] = useState<SetupStep | null>(initial);
  const [open, setOpen] = useState(true);
  drive.focus = setStep;
  drive.setOpen = setOpen;
  return <SettingsDrawer open={open} onClose={() => setOpen(false)} focusStep={step} />;
}

describe('SettingsDrawer', () => {
  it('about links to the source on GitHub', async () => {
    mockAllDone();
    renderDrawer();
    await screen.findByText('Version 1.6.3');
    expect(screen.getByRole('link', { name: 'GitHub' })).toHaveAttribute(
      'href',
      'https://github.com/pendle-finance/arbitrage-with-crossex',
    );
  });

  it('check for updates re-reads now and shows what it found', async () => {
    mockAllDone();
    const fresh: boolean[] = [];
    let remote = '1.6.3';
    let read: 'ok' | 'failed' = 'ok';
    server.use(
      http.get('/api/version', ({ request }) => {
        const isFresh = new URL(request.url).searchParams.get('fresh') === '1';
        fresh.push(isFresh);
        const latest = isFresh && read === 'ok' ? remote : '1.6.3';
        return HttpResponse.json(
          env({ current: '1.6.3', install: null, latest, latestCommit: null, updateAvailable: latest !== '1.6.3', highlights: [], checkOn: true, freshRead: isFresh ? read : null }),
        );
      }),
    );
    const user = userEvent.setup();
    renderDrawer();
    await screen.findByText('Version 1.6.3');

    await user.click(screen.getByRole('button', { name: 'Check for updates' }));
    expect(await screen.findByText(/up to date/)).toBeInTheDocument();

    read = 'failed';
    await user.click(screen.getByRole('button', { name: 'Check for updates' }));
    expect(await screen.findByText(/could not reach GitHub/)).toBeInTheDocument();

    read = 'ok';
    remote = '1.6.4';
    await user.click(screen.getByRole('button', { name: 'Check for updates' }));
    expect(await screen.findByText(/v1\.6\.4 available/)).toBeInTheDocument();
    expect(fresh.filter(Boolean)).toHaveLength(3);
  });

  it('no Check for updates button when this copy never reads GitHub', async () => {
    mockAllDone();
    server.use(versionHandler({ current: '1.6.3', latest: null, checkOn: false }));
    renderDrawer();
    await screen.findByText('Version 1.6.3');
    expect(screen.queryByRole('button', { name: 'Check for updates' })).not.toBeInTheDocument();
  });

  it('language picker switches the terminal and saves the choice', async () => {
    const user = userEvent.setup();
    mockAllDone();
    renderDrawer();
    const picker = await screen.findByRole('radiogroup', { name: 'Language' });
    expect(within(picker).getByRole('radio', { name: 'English' })).toHaveAttribute('aria-checked', 'true');

    await user.click(within(picker).getByRole('radio', { name: '简体中文' }));

    expect(await screen.findByRole('radio', { name: '简体中文', checked: true })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '语言' })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('crossex.language.v1') ?? 'null')).toBe('zh-CN');
  });

  it('setup rows', async () => {
    mockAllDone();
    renderDrawer();
    const version = await screen.findByText('Version 1.6.3');

    expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual([
      'Gate API key',
      'Boros wallet',
      'Telegram alerts',
    ]);
    expect(await within(row('Gate API key')).findByText('160e…4f80 · works')).toBeInTheDocument();
    expect(await within(row('Boros wallet')).findByText('Logged in')).toBeInTheDocument();
    expect(within(row('Boros wallet')).getByText('0xab18…ed9d')).toBeInTheDocument();
    expect(await within(row('Telegram alerts')).findByText('All on · synced 3 min ago')).toBeInTheDocument();
    for (const name of ['Gate API key', 'Boros wallet', 'Telegram alerts']) {
      expect(within(row(name)).getByRole('button', { name: 'Expand' })).toBeInTheDocument();
    }
    expect(row('Telegram alerts').compareDocumentPosition(version) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Titled like the first-run checklist, above the three rows.
    const title = screen.getByRole('heading', { name: 'Terminal setup' });
    expect(title.compareDocumentPosition(row('Gate API key')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Replace credentials' })).toBeNull();
    // The only switch is data sharing's; the collapsed setup rows show none.
    const sharing = screen.getByRole('heading', { name: 'Share data with Pendle' }).closest('section') as HTMLElement;
    expect(screen.getAllByRole('switch')).toEqual([within(sharing).getByRole('switch')]);
  });

  it('telegram state line', async () => {
    mockAllDone();
    renderDrawer();
    expect(await within(row('Telegram alerts')).findByText('All on · synced 3 min ago')).toBeInTheDocument();
  });

  it('one alert off', async () => {
    mockAllDone(connectedTelegram({ liquidation: true, interest: false, maturity: true, rollover: true }));
    renderDrawer();
    expect(await within(row('Telegram alerts')).findByText('3 of 4 on · synced 3 min ago')).toBeInTheDocument();
  });

  it('edit telegram', async () => {
    const user = userEvent.setup();
    mockAllDone();
    renderDrawer();
    await clickEdit('Telegram alerts');
    const telegram = row('Telegram alerts');

    expect(await within(telegram).findByRole('switch', { name: 'Near liquidation' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(within(telegram).getByRole('switch', { name: 'Started paying interest' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await user.hover(within(telegram).getByText('synced 3 min ago'));
    expect(await screen.findByText(CAVEAT)).toBeInTheDocument();
    expect(within(telegram).getByRole('button', { name: 'Disconnect this terminal' })).toBeInTheDocument();
    expect(within(telegram).getByRole('button', { name: 'Collapse' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Skip/ })).toBeNull();
  });

  it('switch saves', async () => {
    let patched: unknown = null;
    mockAllDone();
    server.use(
      http.patch('/api/telegram/settings', async ({ request }) => {
        patched = await request.json();
        return HttpResponse.json(env(connectedTelegram({ liquidation: true, interest: false, maturity: true, rollover: true })));
      }),
    );
    renderDrawer();
    const user = await clickEdit('Telegram alerts');
    await user.click(await screen.findByRole('switch', { name: 'Started paying interest' }));

    await waitFor(() => expect(patched).toEqual({ interest: false }));
  });

  it('four switches, and roll-over saves', async () => {
    let patched: unknown = null;
    mockAllDone();
    server.use(
      http.patch('/api/telegram/settings', async ({ request }) => {
        patched = await request.json();
        return HttpResponse.json(
          env(connectedTelegram({ liquidation: true, interest: true, maturity: true, rollover: false })),
        );
      }),
    );
    renderDrawer();
    const user = await clickEdit('Telegram alerts');
    const telegram = row('Telegram alerts');

    await within(telegram).findByRole('switch', { name: 'Near liquidation' });
    expect(within(telegram).getAllByRole('switch').map((s) => s.textContent)).toEqual([
      'Near liquidation',
      'Started paying interest',
      'Close to maturity',
      'Rollover opportunity',
    ]);
    expect(within(telegram).getByText('Daily in the last 7 days, with maturities to roll to')).toBeInTheDocument();
    expect(
      within(telegram).getByText('A later maturity pays a better APR'),
    ).toBeInTheDocument();
    await user.click(within(telegram).getByRole('switch', { name: 'Rollover opportunity' }));

    await waitFor(() => expect(patched).toEqual({ rollover: false }));
  });

  it('sync failed', async () => {
    mockAllDone(
      telegramInfo({
        connected: true,
        state: 'connected',
        settings: { liquidation: true, interest: true, maturity: true, rollover: true },
        lastSyncAt: at(11, 40),
        lastSyncError: { at: at(14, 2), message: 'timeout' },
      }),
    );
    renderDrawer();
    const telegram = row('Telegram alerts');

    expect(await within(telegram).findByText('Last sync failed')).toBeInTheDocument();
    expect(within(telegram).queryByText(/Sync failed at/)).toBeNull();
    await clickEdit('Telegram alerts');
    expect(
      await within(telegram).findByText('Sync failed at 14:02. Alerts use the 11:40 sync. Retrying.'),
    ).toBeInTheDocument();
    expect(within(telegram).queryByText('Last sync failed')).toBeNull();
  });

  it('not set up row', async () => {
    mockAllDone(telegramInfo());
    renderDrawer();
    const telegram = row('Telegram alerts');

    expect(await within(telegram).findByText('Not set up')).toHaveClass('text-amber-400');
    expect(within(telegram).getByRole('button', { name: 'Set up' })).toBeInTheDocument();
    expect(within(telegram).queryByRole('button', { name: 'Expand' })).toBeNull();
  });

  it('replaced', async () => {
    mockAllDone(telegramInfo({ state: 'replaced' }));
    renderDrawer();
    const telegram = row('Telegram alerts');

    expect(await within(telegram).findByText('Not set up')).toBeInTheDocument();
    expect(within(telegram).getByRole('button', { name: 'Set up' })).toBeInTheDocument();
    expect(within(telegram).queryByRole('button', { name: 'Expand' })).toBeNull();
  });

  it('removed', async () => {
    mockAllDone(telegramInfo({ state: 'removed' }));
    renderDrawer();
    const telegram = row('Telegram alerts');

    expect(await within(telegram).findByText('Not set up')).toBeInTheDocument();
    expect(within(telegram).getByRole('button', { name: 'Set up' })).toBeInTheDocument();
    expect(within(telegram).queryByRole('button', { name: 'Expand' })).toBeNull();
  });

  it('edit wallet shows the login and log out', async () => {
    mockAllDone();
    renderDrawer();
    await clickEdit('Boros wallet');
    const wallet = row('Boros wallet');

    expect(await within(wallet).findByText(/The key cannot withdraw\.$/)).toBeInTheDocument();
    expect(within(wallet).getByRole('button', { name: 'Log out' })).toBeInTheDocument();
    expect(within(wallet).queryByRole('radio')).toBeNull();
    expect(within(wallet).getByRole('button', { name: 'Collapse' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Replace credentials' })).toBeNull();
  });

  it('approval expired', async () => {
    mockAllDone();
    server.use(
      http.get('/api/boros/agent', () =>
        HttpResponse.json(env(agentStatus({ configured: true, root: WALLET, expired: true, expiry: 1_700_000_000 }))),
      ),
    );
    renderDrawer();
    const wallet = row('Boros wallet');

    expect(await within(wallet).findByText('Login expired')).toBeInTheDocument();
    expect(within(wallet).getByRole('button', { name: 'Expand' })).toBeInTheDocument();
  });

  it('telegram says which wallet alerts follow', async () => {
    mockAllDone({ ...connectedTelegram(), alertWallet: WALLET });
    renderDrawer();
    await clickEdit('Telegram alerts');
    expect(await within(row('Telegram alerts')).findByText('Alerts for 0xab18…ed9d ·')).toBeInTheDocument();
  });

  it('telegram before the first sync reads "Checking…", not a green "None on"', async () => {
    mockAllDone({ ...connectedTelegram(), settings: null, lastSyncAt: null, lastSyncError: null });
    renderDrawer();
    const telegram = row('Telegram alerts');
    expect(await within(telegram).findByText('Checking…')).toBeInTheDocument();
    expect(within(telegram).queryByText(/None on/)).toBeNull();
    expect(within(telegram).queryByRole('button', { name: /Set up/ })).toBeNull();
  });

  it('telegram while checking still opens and closes', async () => {
    const user = userEvent.setup();
    mockAllDone({ ...connectedTelegram(), settings: null, lastSyncAt: null, lastSyncError: null });
    renderDrawer();
    const telegram = row('Telegram alerts');
    await user.click(await within(telegram).findByRole('button', { name: 'Expand' }));
    expect(await within(telegram).findByText('Checking with the Telegram bot…')).toBeInTheDocument();
    await user.click(within(telegram).getByRole('button', { name: 'Collapse' }));
    expect(within(telegram).getByRole('button', { name: 'Expand' })).toBeInTheDocument();
  });

  it('telegram links to the Boros notifications page', async () => {
    mockAllDone({ ...connectedTelegram(), alertWallet: WALLET, alertsPageUrl: 'https://bot.example/alerts' });
    renderDrawer();
    await clickEdit('Telegram alerts');
    const link = await within(row('Telegram alerts')).findByRole('link', { name: 'Boros notifications' });
    expect(link).toHaveAttribute('href', 'https://bot.example/alerts');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('telegram is not set up for a wallet the bot has no link for', async () => {
    mockAllDone({ ...connectedTelegram(), alertWallet: PASTED, unlinkedWallet: WALLET });
    renderDrawer();
    const telegram = row('Telegram alerts');
    // Closed row: it reads like a row never set up; the opened row names the wallet.
    expect(await within(telegram).findByRole('button', { name: 'Set up' })).toBeInTheDocument();
    expect(within(telegram).getByText('Not set up')).toBeInTheDocument();
  });

  it('telegram set up waits for the first read, so it cannot replace a key it has not seen', async () => {
    mockAllDone();
    server.use(http.get('/api/telegram', () => new Promise<never>(() => undefined)));
    renderWithClient(<FocusHarness initial="telegram" />);

    expect(await within(row('Telegram alerts')).findByRole('button', { name: 'Set up' })).toBeDisabled();
  });

  it('telegram does not offer setup for the previous wallet while the new login syncs', async () => {
    mockAllDone({ ...connectedTelegram(), alertWallet: WALLET, unlinkedWallet: PASTED });
    renderWithClient(<FocusHarness initial="telegram" />);

    const telegram = within(row('Telegram alerts'));
    expect(await telegram.findByText('Checking with the Telegram bot…')).toBeInTheDocument();
    expect(telegram.queryByRole('button', { name: /^Set up/ })).toBeNull();
  });

  it('telegram sets up alerts for the new wallet with the same key', async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    let linkBody: unknown = null;
    mockAllDone({ ...connectedTelegram(), alertWallet: PASTED, unlinkedWallet: WALLET });
    const url = 'https://bot.test/alerts?crossex=c';
    server.use(
      http.post('/api/telegram/link', async ({ request }) => {
        linkBody = await request.json();
        return HttpResponse.json(env({ url, expiresAt: Date.now() + 600_000 }));
      }),
      http.get('/api/telegram/link', () => HttpResponse.json(env({ status: 'pending', url, expiresAt: Date.now() + 600_000 }))),
    );
    try {
      renderWithClient(<FocusHarness initial="telegram" />);
      const telegram = row('Telegram alerts');
      expect(
        await within(telegram).findByText(
          'Alerts are per wallet. The same Telegram chat works.',
        ),
      ).toBeInTheDocument();
      expect(within(telegram).getByRole('button', { name: 'Disconnect this terminal' })).toBeInTheDocument();
      expect(within(telegram).queryByText(/Alerts for 0x/)).toBeNull();
      expect(within(telegram).queryByRole('switch')).toBeNull();
      await user.click(within(telegram).getByRole('button', { name: 'Set up alerts for 0xab18…ed9d' }));
      await waitFor(() => expect(linkBody).toEqual({ wallet: WALLET, addWallet: true }));
      expect(open).toHaveBeenCalledTimes(1);
      expect(
        await within(telegram).findByText('Waiting for you to confirm on the Boros notifications page'),
      ).toBeInTheDocument();
    } finally {
      open.mockRestore();
    }
  });

  it('edit key', async () => {
    mockAllDone();
    renderDrawer();
    await clickEdit('Gate API key');
    const key = row('Gate API key');

    expect(await within(key).findByRole('button', { name: 'Replace credentials' })).toBeInTheDocument();
    expect(within(key).getByPlaceholderText('Gate API key')).toBeInTheDocument();
    expect(within(key).getByPlaceholderText('Gate API secret')).toBeInTheDocument();
  });

  it('saved key closes the row', async () => {
    mockAllDone();
    server.use(
      http.put('/api/credentials', () => HttpResponse.json(env({ configured: true, keyMasked: '160e…4f80' }))),
    );
    renderDrawer();
    const user = await clickEdit('Gate API key');
    await user.type(await screen.findByPlaceholderText('Gate API key'), 'key-160e4f80');
    await user.type(screen.getByPlaceholderText('Gate API secret'), 'secret');
    await user.click(screen.getByRole('button', { name: 'Replace credentials' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Replace credentials' })).toBeNull());
    expect(within(row('Gate API key')).getByRole('button', { name: 'Expand' })).toBeInTheDocument();
  });
});

describe('SettingsDrawer · focus step', () => {
  it('focus step opens its row', async () => {
    mockAllDone(telegramInfo());
    renderWithClient(<FocusHarness initial="telegram" />);
    const telegram = row('Telegram alerts');

    expect(await within(telegram).findByText('A 20% price move would liquidate a leg')).toBeInTheDocument();
    expect(within(telegram).getByRole('button', { name: 'Collapse' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Replace credentials' })).toBeNull();
    expect(screen.queryByRole('radio', { name: 'Paste address' })).toBeNull();
  });

  it('new focus step opens the new row', async () => {
    mockAllDone(telegramInfo());
    renderWithClient(<FocusHarness initial="telegram" />);
    await within(row('Telegram alerts')).findByText('A 20% price move would liquidate a leg');
    act(() => drive.focus('gateKey'));

    expect(await screen.findByRole('button', { name: 'Replace credentials' })).toBeInTheDocument();
    expect(within(row('Telegram alerts')).queryByText('A 20% price move would liquidate a leg')).toBeNull();
  });

  it('reopening opens the focus step again', async () => {
    mockAllDone(telegramInfo());
    renderWithClient(<FocusHarness initial="telegram" />);
    const user = await clickEdit('Boros wallet');
    expect(await screen.findByRole('button', { name: 'Log out' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'close' }));
    act(() => drive.setOpen(true));

    expect(await within(row('Telegram alerts')).findByText('A 20% price move would liquidate a leg')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Log out' })).toBeNull();
  });

  it('no focus step opens no row', async () => {
    mockAllDone(telegramInfo());
    renderWithClient(<FocusHarness initial={null} />);

    expect(await within(row('Telegram alerts')).findByRole('button', { name: 'Set up' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Collapse' })).toBeNull();
  });
});
