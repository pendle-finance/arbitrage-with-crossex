import { screen, waitFor, within } from '@testing-library/react';
import { unlockSteps } from './AskAiUnlock';
import { SETUP_SHOWN_KEY } from '../panels/setup/setupState';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import App from '../App';
import type { SharingState } from '../api/sharing';
import type { TradesResponse, VenueFees } from '../api/types';
import {
  agentStatus,
  assetView,
  baseHandlers,
  makeOpportunitiesResult,
  OPP_MATURITY,
  opportunitiesHandler,
  pairContextBodies,
  setupHandlers,
  telegramInfo,
} from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { ChatPanel } from './ChatPanel';
import { OpportunitiesPanel } from '../panels/OpportunitiesPanel';
import { ChatStreamError, streamChat } from './chatStream';
import { useSharing } from './sharingApi';
import { SharingSettings } from './SharingSettings';

const enc = new TextEncoder();
const frame = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
const START = frame({ type: 'start', request_id: 'req-1' });
const summary = (answer: string, extra: object = {}) =>
  frame({ type: 'summary', request_id: 'req-1', answer, security_violation: false, citations: [], ...extra });

/** A chat stream that sends `chunks`, then closes or hangs. */
function sse(chunks: string[], { hang = false }: { hang?: boolean } = {}) {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      if (!hang) c.close();
    },
  });
  return new HttpResponse(body, { headers: { 'content-type': 'text/event-stream' } });
}

const sharingState = (over: Partial<SharingState> = {}): SharingState => ({
  on: false,
  saved: over.on ?? false,
  locked: null,
  asked: true,
  lastSentAt: null,
  lastError: null,
  ...over,
});

/** A server whose switch follows the PUTs, and which records the events and votes posted to it. */
function mockSharing(initial: SharingState) {
  const world = { state: initial, events: [] as unknown[], puts: [] as unknown[] };
  server.use(
    http.get('/api/sharing', () => HttpResponse.json(env(world.state))),
    http.put('/api/sharing', async ({ request }) => {
      const body = (await request.json()) as { on: boolean };
      world.puts.push(body);
      world.state = { ...world.state, on: body.on, saved: body.on };
      return HttpResponse.json(env(world.state));
    }),
    http.post('/api/sharing/events', async ({ request }) => {
      world.events.push(await request.json());
      return new HttpResponse(null, { status: 204 });
    }),
    http.post('/api/chat/vote', () => new HttpResponse(null, { status: 204 })),
  );
  return world;
}

function mockApp() {
  // The first-run Settings prompt would open over the dialogs these tests open.
  localStorage.setItem(SETUP_SHOWN_KEY, 'true');
  server.use(
    ...setupHandlers(
      agentStatus({ configured: true, root: `0x${'ab'.repeat(20)}`, rootMasked: '0xabab…abab' }),
      telegramInfo({ connected: true, state: 'connected', settings: { liquidation: true, interest: true, maturity: true, rollover: true } }),
    ),
    http.get('/api/credentials', () => HttpResponse.json(env({ configured: true, keyMasked: 'gk_****abcd' }))),
    ...baseHandlers(),
    opportunitiesHandler(makeOpportunitiesResult()),
    http.get('/api/orders/open', () => HttpResponse.json(env([]))),
    http.get('/api/trades', () =>
      HttpResponse.json(env<TradesResponse>({ trades: [], page: 1, limit: 100, hasMore: false })),
    ),
    http.get('/api/fees', () => HttpResponse.json(env<VenueFees[]>([]))),
    http.get('/api/baskets', () => HttpResponse.json(env([]))),
    http.get('/api/asset-view/:address', () => HttpResponse.json(env(assetView))),
    http.get('/api/boros/margin/:address', () => HttpResponse.json(env({ borosMargin: [] }))),
    http.get('/api/boros/pair/context', () => HttpResponse.json(env(pairContextBodies.closeOnlyA))),
  );
}

const renderPanel = () => renderWithClient(<ChatPanel open onClose={vi.fn()} headerRef={{ current: null }} />);

async function sharingSwitch(name: 'On' | 'Off') {
  const section = (await screen.findByText('Share data with Pendle')).closest('section') as HTMLElement;
  return within(section).findByRole('switch', { name });
}

async function askFirstPrompt() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Do I need to rebalance?' }));
  return user;
}

describe('Ask AI button', () => {
  it('is always there: while sharing is off it opens what sharing unlocks and the steps left, while on the chat', async () => {
    mockApp();
    mockSharing(sharingState({ locked: 'telegram' }));
    const user = userEvent.setup();
    const first = renderWithClient(<App />);
    await screen.findByRole('tablist', { name: 'Sections' });
    await user.click(await screen.findByRole('button', { name: 'Ask AI' }));
    const unlock = await screen.findByRole('dialog');
    await within(unlock).findByRole('button', { name: 'Set up' });
    expect(within(unlock).getByText('Share your data with Pendle to unlock')).toBeInTheDocument();
    expect(within(unlock).getByText('Private group with the Pendle team')).toBeInTheDocument();
    expect(within(unlock).getByText('OTC deals')).toBeInTheDocument();
    const steps = within(within(unlock).getByRole('list', { name: 'Steps to unlock' })).getAllByRole('listitem');
    expect(steps[0]).toHaveTextContent('Log in to BorosDone');
    expect(within(steps[1]).getByRole('button', { name: 'Set up' })).toBeInTheDocument();
    expect(within(steps[2]).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('complementary', { name: 'Ask AI', hidden: true })).toBeNull();
    first.unmount();

    mockSharing(sharingState({ on: true, lastSentAt: Date.now() }));
    renderWithClient(<App />);
    await user.click(await screen.findByRole('button', { name: 'Ask AI' }));
    expect(await screen.findByRole('complementary', { name: 'Ask AI' })).toBeInTheDocument();
  });

  it('with nothing locked, Turn on in the unlock panel asks for consent and opens the chat once it is on', async () => {
    mockApp();
    const world = mockSharing(sharingState());
    const user = userEvent.setup();
    renderWithClient(<App />);
    await user.click(await screen.findByRole('button', { name: 'Ask AI' }));
    const list = await screen.findByRole('list', { name: 'Steps to unlock' });
    await user.click(await within(list).findByRole('button', { name: 'Turn on' }));
    const consent = await screen.findByRole('dialog');
    expect(within(consent).getByText('Never sent')).toBeInTheDocument();
    await user.click(within(consent).getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(world.puts).toEqual([{ on: true }]));
    expect(await screen.findByRole('complementary', { name: 'Ask AI' })).toBeInTheDocument();
  });
});

describe('unlock steps', () => {
  const ready = sharingState();
  it('a wallet on screen that cannot trade is not logged in, whatever key the server holds', () => {
    expect(unlockSteps(ready, { canTrade: false, telegramDone: true })).toEqual({ login: 'next', telegram: 'later', share: 'later' });
  });
  it('a key Boros refuses locks to login on the server, and the step says log in', () => {
    expect(unlockSteps(sharingState({ locked: 'login' }), { canTrade: true, telegramDone: true }).login).toBe('next');
  });
  it('logged in, Telegram for another wallet: Telegram is next; checking after a restart reads as checking', () => {
    expect(unlockSteps(ready, { canTrade: true, telegramDone: false })).toEqual({ login: 'done', telegram: 'next', share: 'later' });
    expect(unlockSteps(sharingState({ locked: 'checking' }), { canTrade: true, telegramDone: false }).telegram).toBe('checking');
  });
  it('saved On but logged out: log in is next and Share data already reads done', () => {
    expect(unlockSteps(sharingState({ saved: true, locked: 'login' }), { canTrade: false, telegramDone: true })).toEqual({ login: 'next', telegram: 'later', share: 'done' });
    expect(unlockSteps(sharingState({ saved: true, locked: 'login' }), { canTrade: true, telegramDone: true })).toEqual({ login: 'next', telegram: 'later', share: 'done' });
  });

  it('all set: Turn on is next, and before the state is read no step acts', () => {
    expect(unlockSteps(ready, { canTrade: true, telegramDone: true }).share).toBe('next');
    expect(unlockSteps(undefined, { canTrade: true, telegramDone: true })).toEqual({ login: 'later', telegram: 'later', share: 'later' });
  });
});

describe('Settings section', () => {
  it.each([
    ['telegram', 'Set up Telegram alerts for the logged-in wallet first.'],
    ['login', 'Log in to Boros first.'],
  ] as const)('Off and locked by %s: the switch is disabled and says why', async (locked, caption) => {
    mockSharing(sharingState({ locked }));
    renderWithClient(<SharingSettings onTurnedOn={vi.fn()} />);
    expect(await screen.findByText(caption)).toBeInTheDocument();
    expect(screen.getByRole('switch')).toBeDisabled();
  });

  it('saved On while logged out reads On · paused with what brings it back, and still turns Off', async () => {
    const world = mockSharing(sharingState({ saved: true, locked: 'login' }));
    renderWithClient(<SharingSettings onTurnedOn={vi.fn()} />);
    const toggle = await screen.findByRole('switch', { name: 'On · paused' });
    expect(toggle).toBeEnabled();
    expect(screen.getByText('Paused: log in to Boros to resume.')).toBeInTheDocument();
    expect(screen.queryByText('Unlocks Ask AI and personal service')).toBeNull();
    await userEvent.click(toggle);
    await waitFor(() => expect(world.puts).toEqual([{ on: false }]));
  });

  it('shows the caption for off, the last send and a failed send', async () => {
    const world = mockSharing(sharingState());
    const view = renderWithClient(<SharingSettings onTurnedOn={vi.fn()} />);
    expect(await screen.findByText('Unlocks Ask AI and personal service')).toBeInTheDocument();
    view.unmount();

    world.state = sharingState({ on: true, lastSentAt: Date.now() - 120_000 });
    const sent = renderWithClient(<SharingSettings onTurnedOn={vi.fn()} />);
    expect(await screen.findByText('Sent 2 min ago')).toBeInTheDocument();
    sent.unmount();

    const at = new Date(2026, 11, 9, 14, 20).getTime();
    world.state = sharingState({ on: true, lastSentAt: at - 300_000, lastError: { at, message: 'timeout' } });
    renderWithClient(<SharingSettings onTurnedOn={vi.fn()} />);
    expect(await screen.findByText('Last send failed · 14:20')).toBeInTheDocument();
  });

  it('Cancel in the consent window leaves sharing off', async () => {
    const world = mockSharing(sharingState());
    server.use(
      ...setupHandlers(agentStatus({ configured: true, root: `0x${'ab'.repeat(20)}`, rootMasked: '0xabab…abab' }), telegramInfo()),
    );
    renderWithClient(<SharingSettings onTurnedOn={vi.fn()} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('switch', { name: 'Off' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('This terminal and every Boros wallet you log in with on it')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(world.puts).toEqual([]);
    expect(screen.getByRole('switch', { name: 'Off' })).toHaveAttribute('aria-checked', 'false');
  });

  it('the consent text names the Boros address', async () => {
    mockSharing(sharingState());
    server.use(
      ...setupHandlers(agentStatus({ configured: true, root: `0x${'ab'.repeat(20)}`, rootMasked: '0xabab…abab' }), telegramInfo()),
    );
    renderWithClient(<SharingSettings onTurnedOn={vi.fn()} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('switch', { name: 'Off' }));
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText("Each question goes to Google's AI model with your positions, balances and Boros address"),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText('Pendle keeps your questions, the answers, your ratings and your Boros address'),
    ).toBeInTheDocument();
  });

  it('an update asks for no second consent', async () => {
    mockApp();
    mockSharing(sharingState({ on: true, lastSentAt: Date.now() }));
    server.use(http.post('/api/chat', () => sse([START, summary('Answer')])));
    const user = userEvent.setup();
    renderWithClient(<App />);
    await user.click(await screen.findByRole('button', { name: 'Ask AI' }));
    await user.click(await screen.findByRole('button', { name: 'Do I need to rebalance?' }));
    expect(await screen.findByText('Answer')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('Share data with Pendle?')).toBeNull();
  });

  it('What is sent opens the list without Turn on', async () => {
    mockSharing(sharingState());
    renderWithClient(<SharingSettings onTurnedOn={vi.fn()} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'What is sent' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Gate API key and secret, Boros agent key, Gate account IDs')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Turn on' })).toBeNull();
  });

  it('keeps the field table folded until All fields sent is clicked', async () => {
    mockSharing(sharingState());
    renderWithClient(<SharingSettings onTurnedOn={vi.fn()} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'What is sent' }));
    const dialog = await screen.findByRole('dialog');
    const fold = within(dialog).getByRole('button', { name: 'All fields sent' });
    expect(fold).toHaveAttribute('aria-expanded', 'false');
    expect(within(dialog).queryByRole('table')).toBeNull();

    await user.click(fold);
    const rows = within(within(dialog).getByRole('table')).getAllByRole('row');
    expect(rows).toHaveLength(24);
    expect(within(dialog).getByRole('row', { name: /^Perps Per perp: venue, side, size/ })).toBeInTheDocument();
    expect(within(dialog).getByRole('row', { name: /^Button presses Each trade button you press/ })).toBeInTheDocument();
    expect(within(dialog).getByRole('row', { name: /^Real fills After a trade, read from Gate and Boros/ })).toBeInTheDocument();
  });

  it('shows the error when turning on fails, and stays off', async () => {
    mockSharing(sharingState());
    server.use(
      http.put('/api/sharing', () =>
        HttpResponse.json(
          { ok: false, error: { category: 'validation', message: 'Link Telegram first.', retryable: false } },
          { status: 409 },
        ),
      ),
    );
    const onTurnedOn = vi.fn();
    renderWithClient(<SharingSettings onTurnedOn={onTurnedOn} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('switch', { name: 'Off' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Turn on' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Link Telegram first.');
    expect(onTurnedOn).not.toHaveBeenCalled();
  });
});

describe('consent flow in the app', () => {
  it('Turn on saves it, closes Settings and opens the chat', async () => {
    mockApp();
    const world = mockSharing(sharingState());
    renderWithClient(<App settingsOpenOnMount />);
    const user = userEvent.setup();
    await user.click(await sharingSwitch('Off'));
    const dialog = (await screen.findByText('Share data with Pendle?')).closest('[role="dialog"]') as HTMLElement;
    expect(within(dialog).getByText('This terminal and every Boros wallet you log in with on it')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Turn on' }));
    expect(await screen.findByRole('complementary', { name: 'Ask AI' })).toBeInTheDocument();
    expect(world.puts).toEqual([{ on: true }]);
    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
    expect(dialog).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ask AI' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('turning sharing off while an answer streams stops it and closes the panel', async () => {
    mockApp();
    const world = mockSharing(sharingState({ on: true, lastSentAt: Date.now() }));
    server.use(
      http.post('/api/chat', () => sse([START, frame({ type: 'text', round: 1, content: 'Partial answer' })], { hang: true })),
    );
    // The reader cancelling the body is what closes the connection to the server.
    let cancelled = false;
    const realFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (...args: Parameters<typeof fetch>) => {
      const resp = await realFetch(...args);
      const body = resp.body;
      if (String(args[0]).endsWith('/api/chat') && body) {
        const getReader = body.getReader.bind(body);
        body.getReader = (() => {
          const reader = getReader();
          const cancel = reader.cancel.bind(reader);
          reader.cancel = (reason?: unknown) => {
            cancelled = true;
            return cancel(reason);
          };
          return reader;
        }) as typeof body.getReader;
      }
      return resp;
    });
    renderWithClient(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Ask AI' }));
    await screen.findByRole('complementary', { name: 'Ask AI' });
    await askFirstPrompt();
    expect(await screen.findByText('Partial answer')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();

    await user.click(screen.getAllByTitle(/^Settings/)[0]);
    await user.click(await sharingSwitch('On'));
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Ask AI', hidden: true })).toBeNull());
    expect(screen.queryByText('Partial answer')).toBeNull();
    // Ask AI stays, now opening what sharing unlocks.
    expect(screen.getByRole('button', { name: 'Ask AI' })).toBeInTheDocument();
    await waitFor(() => expect(cancelled).toBe(true));
    expect(world.puts).toEqual([{ on: false }]);
    spy.mockRestore();
  });
});

describe('chat panel', () => {
  it('shows the streamed text, then the summary answer replaces it', async () => {
    mockSharing(sharingState({ on: true }));
    let body: unknown = null;
    server.use(
      http.post('/api/chat', async ({ request }) => {
        body = await request.json();
        return sse([
          START,
          frame({ type: 'text', round: 1, content: 'Draft' }),
          summary('**Final answer**', { follow_ups: ['What starts a borrow?'] }),
        ]);
      }),
    );
    renderPanel();
    await askFirstPrompt();
    expect(await screen.findByText('Final answer')).toBeInTheDocument();
    expect(screen.queryByText('Draft')).toBeNull();
    expect(screen.getByText(/^Positions as of \d\d:\d\d\. Not financial advice\.$/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'What starts a borrow?' })).toBeInTheDocument();
    expect(body).toEqual({ question: 'Do I need to rebalance?', history: [], conversationId: expect.any(String) });
  });

  it('links only the http(s) sources of an answer', async () => {
    mockSharing(sharingState({ on: true }));
    server.use(
      http.post('/api/chat', () =>
        sse([
          START,
          summary('Answer', {
            citations: [
              { source_url: 'https://github.com/pendle-finance/arbitrage-with-crossex', source_text: 'README' },
              { source_url: 'javascript:alert(1)', source_text: 'bad' },
              { source_url: null, source_text: 'no link' },
            ],
          }),
        ]),
      ),
    );
    renderPanel();
    await askFirstPrompt();
    const link = await screen.findByRole('link', { name: '[1]' });
    expect(link).toHaveAttribute('href', 'https://github.com/pendle-finance/arbitrage-with-crossex');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.queryByRole('link', { name: '[2]' })).toBeNull();
  });

  it('a stream that ends with no summary is a failure', async () => {
    mockSharing(sharingState({ on: true }));
    server.use(http.post('/api/chat', () => sse([START, frame({ type: 'text', round: 1, content: 'Half an' })])));
    renderPanel();
    await askFirstPrompt();
    expect(await screen.findByRole('alert')).toHaveTextContent('No answer. The connection was lost.');
    expect(screen.queryByText('Half an')).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
  });

  it('Try again asks the same question once more', async () => {
    mockSharing(sharingState({ on: true }));
    let calls = 0;
    server.use(
      http.post('/api/chat', () => {
        calls++;
        return calls === 1 ? sse([START]) : sse([START, summary('Second try worked')]);
      }),
    );
    renderPanel();
    const user = await askFirstPrompt();
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Second try worked')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getAllByText('Do I need to rebalance?')).toHaveLength(1);
  });

  it('a rate-limit error frame counts down and holds Try again until then', async () => {
    mockSharing(sharingState({ on: true }));
    server.use(
      http.post('/api/chat', () =>
        sse([frame({ type: 'error', category: 'rate_limited', message: 'Too many requests', retryAfterSec: 42 })]),
      ),
    );
    renderPanel();
    await askFirstPrompt();
    expect(await screen.findByRole('alert')).toHaveTextContent(/^Too many questions\. Try again in (42|41) s\./);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeDisabled();
  });

  it('renders answer markdown as untrusted text', async () => {
    mockSharing(sharingState({ on: true }));
    const answer = [
      '<script>window.__pwned = true</script>',
      '',
      'Hi <b>bold</b> <img src="https://example.com/x.png" onerror="alert(1)">',
      '',
      '![chart](https://example.com/chart.png) [Docs](https://docs.pendle.finance)',
    ].join('\n');
    server.use(http.post('/api/chat', () => sse([START, summary(answer)])));
    renderPanel();
    await askFirstPrompt();
    const panel = await screen.findByRole('complementary', { name: 'Ask AI' });
    expect(await within(panel).findByText(/<script>window.__pwned = true<\/script>/)).toBeInTheDocument();
    expect(panel.querySelector('script')).toBeNull();
    expect(panel.querySelector('b')).toBeNull();
    expect(panel.querySelector('img')).toBeNull();
    expect((window as { __pwned?: boolean }).__pwned).toBeUndefined();
    const link = within(panel).getByRole('link', { name: 'Docs' });
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('a vote posts once and shows as pressed', async () => {
    mockSharing(sharingState({ on: true }));
    const votes: unknown[] = [];
    server.use(
      http.post('/api/chat', () => sse([START, summary('Answer')])),
      http.post('/api/chat/vote', async ({ request }) => {
        votes.push(await request.json());
        return new HttpResponse(null, { status: 204 });
      }),
    );
    renderPanel();
    const user = await askFirstPrompt();
    await user.click(await screen.findByRole('button', { name: 'Good answer' }));
    expect(screen.getByRole('button', { name: 'Good answer' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Bad answer' })).toBeDisabled();
    await waitFor(() => expect(votes).toEqual([{ requestId: 'req-1', kind: 'upvote' }]));
  });

  it('Contact Boros posts the event and links to the Boros tickets', async () => {
    const world = mockSharing(sharingState({ on: true }));
    renderPanel();
    const link = await screen.findByRole('link', { name: /Contact Boros/ });
    expect(link).toHaveAttribute('href', 'https://boros.pendle.finance/?peepo=tickets');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    document.addEventListener('click', (e) => e.preventDefault(), { once: true });
    await userEvent.setup().click(link);
    await waitFor(() => expect(world.events).toEqual([{ type: 'contact-clicked' }]));
  });

  it('one conversation id until the chat is cleared', async () => {
    mockSharing(sharingState({ on: true }));
    const bodies: { conversationId: string }[] = [];
    server.use(
      http.post('/api/chat', async ({ request }) => {
        bodies.push((await request.json()) as { conversationId: string });
        return sse([START, summary('Answer')]);
      }),
    );
    renderPanel();
    const user = await askFirstPrompt();
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Ask a question' })).toBeEnabled());
    await user.type(screen.getByRole('textbox', { name: 'Ask a question' }), 'second{Enter}');
    await waitFor(() => expect(bodies).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'New chat' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'New chat' }));
    await user.click(await screen.findByRole('button', { name: 'Do I need to rebalance?' }));
    await waitFor(() => expect(bodies).toHaveLength(3));
    expect(bodies[0].conversationId).toBeTruthy();
    expect(bodies[1].conversationId).toBe(bodies[0].conversationId);
    expect(bodies[2].conversationId).toBeTruthy();
    expect(bodies[2].conversationId).not.toBe(bodies[0].conversationId);
  });

  it('the chat panel has no new control', async () => {
    mockSharing(sharingState({ on: true }));
    renderPanel();
    const panel = await screen.findByRole('complementary', { name: 'Ask AI' });
    const names = (role: 'button' | 'link' | 'textbox') =>
      within(panel)
        .getAllByRole(role)
        .map((e) => e.getAttribute('aria-label') ?? e.textContent?.trim() ?? '');
    expect(names('button')).toEqual([
      'Close',
      'Do I need to rebalance?',
      'Which leg is closest to liquidation?',
      'Where did my funds go?',
      'How does a fixed rate pair work?',
      'Send',
    ]);
    expect(names('link')).toEqual(['Contact Boros']);
    expect(names('textbox')).toEqual(['Ask a question']);
  });

  it('counts characters near the limit and blocks a question over it', async () => {
    mockSharing(sharingState({ on: true }));
    renderPanel();
    const box = await screen.findByRole('textbox', { name: 'Ask a question' });
    const user = userEvent.setup();
    await user.click(box);
    await user.paste('x'.repeat(1001));
    expect(screen.getByText('1001 / 1000')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });
});

describe('opportunity viewed', () => {
  function SharingProbe() {
    useSharing();
    return null;
  }

  async function openStrategy(on: boolean) {
    server.use(...baseHandlers(), opportunitiesHandler(makeOpportunitiesResult()));
    const world = mockSharing(sharingState({ on }));
    let reads = 0;
    server.use(
      http.get('/api/sharing', () => {
        reads++;
        return HttpResponse.json(env(world.state));
      }),
    );
    renderWithClient(
      <>
        <SharingProbe />
        <OpportunitiesPanel />
      </>,
    );
    await waitFor(() => expect(reads).toBeGreaterThan(0));
    await userEvent.click(await screen.findByRole('button', { name: /^Open this strategy — / }));
    return world;
  }

  it('is posted once when a row opens its ticket while sharing is on', async () => {
    const world = await openStrategy(true);
    await waitFor(() => expect(world.events).toHaveLength(1));
    const pair = makeOpportunitiesResult().groups[0].pairs[0];
    expect(world.events[0]).toEqual({
      type: 'opportunity-viewed',
      coin: 'ETH',
      longVenue: expect.any(String),
      shortVenue: expect.any(String),
      maturity: OPP_MATURITY,
      // The card's "Capital ~$…" and its APR on capital.
      capitalUsd: pair.capitalUsd,
      fixedApr: pair.netFixedAprOnCapital,
    });
    expect(pair.capitalUsd).toBeGreaterThan(0);
    expect(pair.netFixedAprOnCapital).not.toBeNull();
  });

  it('is not posted while sharing is off', async () => {
    const world = await openStrategy(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(world.events).toEqual([]);
  });
});

describe('stream reader', () => {
  it('a stalled stream fails as a lost connection', async () => {
    server.use(http.post('/api/chat', () => sse([START], { hang: true })));
    const run = streamChat({ question: 'q', history: [], conversationId: 'c-1' }, { signal: new AbortController().signal, idleTimeoutMs: 50 });
    await expect(run).rejects.toBeInstanceOf(ChatStreamError);
    await expect(run).rejects.toMatchObject({ reason: 'lost' });
  });

  it('a refused request carries the server error', async () => {
    server.use(
      http.post('/api/chat', () =>
        HttpResponse.json(
          { ok: false, error: { category: 'validation', message: 'Turn on data sharing first.', retryable: false } },
          { status: 403 },
        ),
      ),
    );
    await expect(
      streamChat({ question: 'q', history: [], conversationId: 'c-1' }, { signal: new AbortController().signal }),
    ).rejects.toMatchObject({ reason: 'server', frame: { category: 'validation', message: 'Turn on data sharing first.' } });
  });
});
