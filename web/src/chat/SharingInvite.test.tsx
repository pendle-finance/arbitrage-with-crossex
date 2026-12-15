import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import type { SharingState } from '../api/sharing';
import { agentStatus, mockWorld } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { SharingInvite } from './SharingInvite';

const WALLET = `0xab18${'0'.repeat(32)}ed9d`;

const sharing = (over: Partial<SharingState> = {}): SharingState => ({
  on: false,
  saved: false,
  locked: null,
  asked: false,
  lastSentAt: null,
  lastError: null,
  ...over,
});

function world(state: SharingState) {
  mockWorld({ keyConfigured: true, agent: agentStatus({ configured: true, root: WALLET }) });
  const calls = { puts: [] as unknown[], asked: 0 };
  let current = state;
  server.use(
    http.get('/api/sharing', () => HttpResponse.json(env(current))),
    http.put('/api/sharing', async ({ request }) => {
      calls.puts.push(await request.json());
      current = sharing({ on: true, saved: true, asked: true });
      return HttpResponse.json(env(current));
    }),
    http.post('/api/sharing/asked', () => {
      calls.asked += 1;
      current = { ...current, asked: true };
      return HttpResponse.json(env(current));
    }),
  );
  return calls;
}

describe('SharingInvite', () => {
  it('offers sharing once Turn on would work, naming the wallet', async () => {
    world(sharing());
    renderWithClient(<SharingInvite enabled onTurnedOn={vi.fn()} />);

    const card = await screen.findByRole('dialog', { name: 'Unlock Ask AI on your book' });
    expect(within(card).getByText(/Telegram alerts are on for 0xab18…ed9d/)).toBeInTheDocument();
    expect(within(card).getByText('AI chat that sees your positions')).toBeInTheDocument();
  });

  it('Not now records the answer and goes away', async () => {
    const user = userEvent.setup();
    const calls = world(sharing());
    renderWithClient(<SharingInvite enabled onTurnedOn={vi.fn()} />);

    await user.click(await screen.findByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(calls.asked).toBe(1);
    expect(calls.puts).toEqual([]);
  });

  it('the × counts as Not now', async () => {
    const user = userEvent.setup();
    const calls = world(sharing());
    renderWithClient(<SharingInvite enabled onTurnedOn={vi.fn()} />);

    await user.click(await screen.findByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(calls.asked).toBe(1));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Review and turn on asks for consent first, then turns sharing on', async () => {
    const user = userEvent.setup();
    const calls = world(sharing());
    const onTurnedOn = vi.fn();
    renderWithClient(<SharingInvite enabled onTurnedOn={onTurnedOn} />);

    await user.click(await screen.findByRole('button', { name: 'Review and turn on' }));
    expect(await screen.findByText('Share data with Pendle?')).toBeInTheDocument();
    expect(calls.puts).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Turn on' }));

    await waitFor(() => expect(onTurnedOn).toHaveBeenCalledTimes(1));
    expect(calls.puts).toEqual([{ on: true }]);
  });

  it.each([
    ['answered already', { asked: true }],
    ['already On', { on: true, saved: true, asked: true }],
    ['On but paused', { saved: true, locked: 'login' as const }],
    ['locked until Telegram syncs', { locked: 'telegram' as const }],
    ['logged out', { locked: 'login' as const }],
  ])('stays hidden when %s', async (_name, over) => {
    world(sharing(over));
    renderWithClient(<SharingInvite enabled onTurnedOn={vi.fn()} />);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('stays hidden while not enabled', async () => {
    world(sharing());
    renderWithClient(<SharingInvite enabled={false} onTurnedOn={vi.fn()} />);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
