import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionInput, DealRequest, PreviewResponse, PreviewResult, SymbolDetail } from '../api/types';
import { localizeServerText } from '../i18n/serverMessages';
import type { HedgeState } from '../panels/assets/collateralHedge';
import type { CollateralHedgeView } from '../panels/assets/useCollateralHedge';
import { account, baseHandlers, makeDealView, previewFor } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { HedgeOrder, hedgeResultLine, type HedgeLayout } from './HedgeOrder';
import { useActiveDeals } from '../api/queries';
import { pendingBaskets, readPendingBasket, writePendingBasket } from './pendingBasket';
import { HEDGE_CHECKING_MS, HEDGE_RESEND_MS, HEDGE_RESEND_WINDOW_MS, hedgeIntentKey, useHedgeRun } from './useHedgeRun';

const SYMBOL = 'HYPERLIQUID_FUTURE_BTC_USDT';
const PRICE = 90_000;

const RULE: SymbolDetail = {
  symbol: SYMBOL,
  exchange: 'HYPERLIQUID',
  base: 'BTC',
  quote: 'USDT',
  tickSize: '0.5',
  lotSize: '0.0001',
  minSize: '0.0001',
  minNotional: null,
  maxMarketSize: null,
  maxLimitSize: null,
  state: 'live',
  leverageMax: 40,
  positionMaxUsd: 0,
};

function stateOf(collateral: number, hedged: number): HedgeState {
  return {
    coin: 'BTC',
    collateral,
    hedged,
    share: hedged / collateral,
    left: Math.max(0, collateral - hedged),
    over: 0,
    level: hedged / collateral < 0.99 ? 'under' : 'even',
    marks: [],
  };
}

function viewOf(over: Partial<CollateralHedgeView> = {}): CollateralHedgeView {
  const state = stateOf(0.62, 0);
  return {
    state,
    venue: { symbol: SYMBOL, exchange: 'HYPERLIQUID' },
    rule: RULE,
    size: null,
    priceUsd: PRICE,
    sending: false,
    closing: false,
    failed: { boros: false, positions: false, marks: false, rule: false },
    off: null,
    readMarks: () => Promise.resolve(state),
    ...over,
  };
}

function previewHandler(over: (action: ActionInput) => Partial<PreviewResult> = () => ({})) {
  return http.post('/api/preview', async ({ request }) => {
    const { actions } = (await request.json()) as { actions: ActionInput[] };
    return HttpResponse.json(
      env<PreviewResponse>({
        twapDefault: null,
        previews: actions.map((action, index) => {
          const qty = 'qty' in action && action.qty ? action.qty : '0';
          return previewFor(action, {
            index,
            qty,
            estNotional: Number(qty) * PRICE,
            refPrice: { value: PRICE, source: 'mark' },
            leverage: { requested: 40, max: 40 },
            ...over(action),
          });
        }),
      }),
    );
  });
}

type Answer = 'accept' | 'lost' | 'lostTaken' | { refuse: string };

const known = new Set<string>();

function saveHedge(symbol: string, qty: string, id: string, secondsAgo = 31) {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - secondsAgo * 1_000);
  writePendingBasket(`hc-${hedgeIntentKey(symbol, qty)}`, id);
  clock.mockRestore();
}

function serve(...handlers: Parameters<typeof server.use>) {
  server.use(...handlers, ...baseHandlers());
}

function dealPosts(calls: DealRequest[], answers: Answer[] = []) {
  return http.post('/api/deals', async ({ request }) => {
    const body = (await request.json()) as DealRequest;
    calls.push(body);
    const answer = answers[calls.length - 1] ?? 'accept';
    if (answer === 'accept' || answer === 'lostTaken') known.add(body.id);
    if (answer === 'lost' || answer === 'lostTaken') {
      return HttpResponse.json({ ok: false, error: { category: 'network', message: 'socket hang up', retryable: true } }, { status: 502 });
    }
    if (typeof answer === 'object') {
      return HttpResponse.json({ ok: false, error: { category: 'validation', message: answer.refuse, retryable: false } }, { status: 409 });
    }
    return HttpResponse.json(env({ id: body.id }), { status: 202 });
  });
}

function dealView(id: string, over: { filled?: string; mode?: 'OPENING' | 'DONE'; avg?: string | null; refusal?: string; feeUsd?: number } = {}) {
  return makeDealView({
    pair: {
      id,
      mode: over.mode ?? 'DONE',
      a: { contract: SYMBOL, side: 'SELL', lot: '0.0001', minSize: '0.0001', minNotional: '0', tick: '0.5' },
      b: null,
      targetQty: '0.03',
      limitPrice: null,
    },
    projection: { aFilled: over.filled ?? '0.03' },
    avgPrice: { a: over.avg === undefined ? '89999.5' : over.avg, b: null },
    refusal: over.refusal ?? null,
    fees: { readUsd: over.feeUsd ?? 1.35, estUsd: 0, totalUsd: over.feeUsd ?? 1.35, est: false },
  });
}

function dealGets(over: Parameters<typeof dealView>[1] | (() => Parameters<typeof dealView>[1]) = {}) {
  return http.get('/api/deals/:id', ({ params }) =>
    known.has(String(params.id))
      ? HttpResponse.json(env(dealView(String(params.id), typeof over === 'function' ? over() : over)))
      : HttpResponse.json({ ok: false, error: { category: 'validation', message: 'deal not found', retryable: false } }, { status: 404 }),
  );
}

function ResultLine({ run }: { run: ReturnType<typeof useHedgeRun> }) {
  const { t } = useTranslation();
  const line = hedgeResultLine(t, run.result, 'BTC');
  return (
    <div data-testid="line">
      <span data-testid="status">{run.result.status}</span>
      {line && <span data-testid="value">{line.value}</span>}
      {line?.notes.map((note) => <span key={note}>{note}</span>)}
      <span data-testid="busy">{String(run.busy)}</span>
      <span data-testid="slippage">{String(run.result.slippageUsd)}</span>
      <span data-testid="fee">{String(run.result.feeUsd)}</span>
    </div>
  );
}

function Host({
  view = viewOf(),
  qty = '0.03',
  layout = 'step',
  resumeCoin,
}: {
  view?: CollateralHedgeView;
  qty?: string;
  layout?: HedgeLayout;
  resumeCoin?: string;
}) {
  const run = useHedgeRun(resumeCoin);
  const [shown, setShown] = useState(true);
  return (
    <>
      {shown && <HedgeOrder coin="BTC" view={view} qty={qty} run={run} layout={layout} holdMs={50} />}
      <button type="button" onClick={() => setShown((s) => !s)}>
        toggle
      </button>
      <ResultLine run={run} />
    </>
  );
}

async function hold(name: string | RegExp = 'Short 0.03 BTC') {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.pointerDown(button);
  return button;
}

const status = () => screen.getByTestId('status').textContent;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  known.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('HedgeOrder', () => {
  it('a hold sends one market short with an hc- deal id', async () => {
    const calls: DealRequest[] = [];
    serve(previewHandler(), dealPosts(calls), dealGets());
    renderWithClient(<Host />);
    await hold();
    await waitFor(() => expect(calls).toHaveLength(1));
    const body = calls[0];
    expect(body.id).toMatch(/^hc-[0-9a-f-]{36}$/);
    expect(body.a.symbol).toBe(SYMBOL);
    expect(body.a.side).toBe('SELL');
    expect(body.a.reduceOnly).toBeFalsy();
    expect(body.b ?? null).toBeNull();
    expect(body.qty).toBe('0.03');
  });

  it('sends the exact size at $50 and at $6M', async () => {
    for (const qty of ['0.0006', '66.6667']) {
      const calls: DealRequest[] = [];
      serve(
        http.get('/api/account', () => HttpResponse.json(env({ ...account, availableMargin: '9000000' }))),
        previewHandler(),
        dealPosts(calls),
        dealGets(),
      );
      const view = viewOf({ state: stateOf(100, 0), readMarks: () => Promise.resolve(stateOf(100, 0)) });
      const { unmount } = renderWithClient(<Host view={view} qty={qty} />);
      await hold(`Short ${qty} BTC`);
      await waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0].qty).toBe(qty);
      unmount();
    }
  });

  it('shows the order, the hedged share before and after, and no liquidation estimate without blocking', async () => {
    serve(previewHandler(), dealGets());
    renderWithClient(<Host />);
    expect(await screen.findByText('Market short 0.03 BTC on Hyperliquid')).toBeInTheDocument();
    const share = screen.getByText('Boros collateral hedged').closest('div');
    expect(share?.textContent?.replace(/\s+/g, ' ')).toContain('0%→5% of 0.62 BTC');
    expect(screen.getByText('No liquidation estimate')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Short 0.03 BTC' })).toBeEnabled());
  });

  it('a fill reads the size and the price, with the fee and the slippage in dollars', async () => {
    serve(previewHandler(), dealPosts([]), dealGets());
    renderWithClient(<Host />);
    await hold();
    await waitFor(() => expect(status()).toBe('filled'));
    expect(screen.getByTestId('value').textContent).toBe('Short 0.03 BTC at 89,999.50');
    expect(screen.getByTestId('fee').textContent).toBe('1.35');
    expect(Number(screen.getByTestId('slippage').textContent)).toBeCloseTo(-0.015, 9);
  });

  it('a part fill says what is left', async () => {
    serve(previewHandler(), dealPosts([]), dealGets({ filled: '0.02' }));
    renderWithClient(<Host />);
    await hold();
    await waitFor(() => expect(status()).toBe('part'));
    expect(screen.getByTestId('value').textContent).toBe('Short 0.02 of 0.03 BTC');
    expect(screen.getByText('0.01 BTC was not filled. You can hedge more from the BTC card.')).toBeInTheDocument();
  });

  it('an exchange refusal reads refused with the reason', async () => {
    serve(previewHandler(), dealPosts([]), dealGets({ filled: '0', avg: null, refusal: 'The order is too large for this market.' }));
    renderWithClient(<Host />);
    await hold();
    await waitFor(() => expect(status()).toBe('refused'));
    expect(screen.getByTestId('value').textContent).toBe('Short 0.03 BTC refused');
    expect(screen.getByText('Gate CrossEx refused the hedge. The order is too large for this market.')).toBeInTheDocument();
  });

  it('nothing filled with no refusal reads Not filled', async () => {
    serve(previewHandler(), dealPosts([]), dealGets({ filled: '0', avg: null }));
    renderWithClient(<Host />);
    await hold();
    await waitFor(() => expect(status()).toBe('nothing'));
    expect(screen.getByTestId('value').textContent).toBe('Not filled');
  });

  it('a server refusal shows its sentence, and the next hold sends a new id', async () => {
    const calls: DealRequest[] = [];
    const busy = 'A hedge is already being sent. Wait for it to finish.';
    serve(previewHandler(), dealPosts(calls, [{ refuse: busy }]), dealGets());
    renderWithClient(<Host />);
    await hold();
    await waitFor(() => expect(status()).toBe('refused'));
    expect(screen.getAllByText(localizeServerText(busy)).length).toBeGreaterThan(0);
    await hold();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].id).toMatch(/^hc-/);
    expect(calls[1].id).not.toBe(calls[0].id);
  });

  it('a lost answer reads Checking at once and resends the same id and size', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls: DealRequest[] = [];
    serve(previewHandler(), dealPosts(calls, ['lost', 'lost']), dealGets());
    renderWithClient(<Host />);
    await hold();
    await waitFor(() => expect(status()).toBe('checking'));
    expect(screen.getByText('No answer from Gate CrossEx yet. The app keeps checking the order.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Checking/ })).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HEDGE_RESEND_MS);
    });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(status()).toBe('checking');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HEDGE_RESEND_MS);
    });
    await waitFor(() => expect(status()).toBe('filled'));
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((c) => c.id)).size).toBe(1);
    expect(new Set(calls.map((c) => c.qty))).toEqual(new Set(['0.03']));
  });

  it('a lost answer to an order the server took follows that deal and sends nothing more', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls: DealRequest[] = [];
    serve(previewHandler(), dealPosts(calls, ['lostTaken']), dealGets());
    renderWithClient(<Host />);
    await hold();
    await waitFor(() => expect(status()).toBe('filled'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HEDGE_RESEND_MS * 2);
    });
    expect(calls).toHaveLength(1);
  });

  it('a lost answer keeps checking after the form is closed and opened again, and sends no second order', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls: DealRequest[] = [];
    serve(previewHandler(), dealPosts(calls, ['lost']), dealGets());
    renderWithClient(<Host />);
    await hold();
    await waitFor(() => expect(status()).toBe('checking'));
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }));
    expect(await screen.findByRole('button', { name: /Checking/ })).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HEDGE_RESEND_MS);
    });
    await waitFor(() => expect(status()).toBe('filled'));
    expect(calls).toHaveLength(2);
    expect(calls[1].id).toBe(calls[0].id);
  });

  it('no result 10 s after the send reads Checking, and the result then replaces it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let mode: 'OPENING' | 'DONE' = 'OPENING';
    serve(previewHandler(), dealPosts([]), dealGets(() => ({ mode, filled: mode === 'DONE' ? '0.03' : '0' })));
    renderWithClient(<Host />);
    await hold();
    await waitFor(() => expect(status()).toBe('sending'));
    expect(screen.getByTestId('busy').textContent).toBe('true');
    expect(screen.getByRole('button', { name: /Shorting 0\.03 BTC/ })).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HEDGE_CHECKING_MS);
    });
    await waitFor(() => expect(status()).toBe('checking'));
    mode = 'DONE';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    await waitFor(() => expect(status()).toBe('filled'));
    expect(screen.getByTestId('value').textContent).toBe('Short 0.03 BTC at 89,999.50');
  });

  it('a double hold sends one order', async () => {
    const calls: DealRequest[] = [];
    serve(previewHandler(), dealPosts(calls), dealGets({ mode: 'OPENING', filled: '0' }));
    renderWithClient(<Host />);
    const button = await hold();
    fireEvent.pointerUp(button);
    fireEvent.pointerDown(button);
    await waitFor(() => expect(calls).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls).toHaveLength(1);
  });

  it('reads the marks again before it sends, and sends nothing when they are all hedged', async () => {
    const calls: DealRequest[] = [];
    serve(previewHandler(), dealPosts(calls), dealGets());
    const view = viewOf({ readMarks: () => Promise.resolve(stateOf(0.62, 0.62)) });
    renderWithClient(<Host view={view} />);
    await hold();
    expect(await screen.findByRole('button', { name: 'Already hedged' })).toBeDisabled();
    expect(calls).toHaveLength(0);
    expect(status()).toBe('idle');
  });

  it('sends the collateral it hedges with the order', async () => {
    const calls: DealRequest[] = [];
    serve(previewHandler(), dealPosts(calls), dealGets());
    renderWithClient(<Host />);
    await hold();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(Number(calls[0].collateral)).toBe(0.62);
  });

  it('a collateral that fell under the smallest order is not called hedged', async () => {
    const calls: DealRequest[] = [];
    serve(previewHandler(), dealPosts(calls), dealGets());
    renderWithClient(<Host view={viewOf({ readMarks: () => Promise.resolve(stateOf(0.00001, 0)) })} />);
    await hold();
    expect(await screen.findByRole('button', { name: /takes at least/ })).toBeDisabled();
    expect(screen.queryByText('Already hedged')).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('sends nothing when the marks leave less room than the size, and shows the new cap', async () => {
    const calls: DealRequest[] = [];
    serve(previewHandler(), dealPosts(calls), dealGets());
    const view = viewOf({ readMarks: () => Promise.resolve(stateOf(0.62, 0.61)) });
    renderWithClient(<Host view={view} />);
    await hold();
    expect(await screen.findByRole('button', { name: 'At most 0.01 BTC' })).toBeDisabled();
    expect(calls).toHaveLength(0);
  });

  it('sends nothing when the marks cannot be read', async () => {
    const calls: DealRequest[] = [];
    serve(previewHandler(), dealPosts(calls), dealGets());
    renderWithClient(<Host view={viewOf({ readMarks: () => Promise.resolve(null) })} />);
    await hold();
    expect(await screen.findByText('Gate CrossEx did not answer. Nothing was sent.')).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });

  it('too little margin turns the button off', async () => {
    serve(
      http.get('/api/account', () => HttpResponse.json(env({ ...account, availableMargin: '10' }))),
      previewHandler(),
    );
    renderWithClient(<Host />);
    expect(await screen.findByRole('button', { name: 'Not enough available margin' })).toBeDisabled();
  });

  it("an order too large for the book turns the button off with the app's text", async () => {
    const message = 'qty 66.6667 exceeds the venue max market order size 50';
    serve(
      http.get('/api/account', () => HttpResponse.json(env({ ...account, availableMargin: '9000000' }))),
      previewHandler(() => ({ violations: [{ code: 'exceeds-max-market-size', message }] })),
    );
    const view = viewOf({ state: stateOf(100, 0) });
    renderWithClient(<Host view={view} qty="66.6667" />);
    expect(await screen.findByRole('button', { name: localizeServerText(message) })).toBeDisabled();
  });

  it('the hedge off code names the reason on the button', async () => {
    serve(previewHandler());
    renderWithClient(<Host view={viewOf({ off: { code: 'run', run: 'realize', stopped: true } })} />);
    expect(await screen.findByRole('button', { name: 'Realize uPnL has not finished. Finish or abandon it first.' })).toBeDisabled();
  });

  it('Try again sends one new order with a new id', async () => {
    const calls: DealRequest[] = [];
    serve(previewHandler(), dealPosts(calls), dealGets({ filled: '0', avg: null }));
    renderWithClient(<Host layout="retry" />);
    await hold('Try again');
    await waitFor(() => expect(status()).toBe('nothing'));
    await hold('Try again');
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].id).not.toBe(calls[0].id);
  });

  it('a lost send is sent again for 30 s at most, then reads Not filled and the id is cleared', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls: DealRequest[] = [];
    serve(previewHandler(), dealPosts(calls, Array<Answer>(40).fill('lost')), dealGets());
    renderWithClient(<Host />);
    await hold();
    await waitFor(() => expect(status()).toBe('checking'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HEDGE_RESEND_WINDOW_MS + 10_000);
    });
    await waitFor(() => expect(status()).toBe('nothing'));
    expect(screen.getByTestId('value').textContent).toBe('Not filled');
    const sentInWindow = calls.length;
    expect(sentInWindow).toBeLessThanOrEqual(1 + HEDGE_RESEND_WINDOW_MS / HEDGE_RESEND_MS);
    expect(new Set(calls.map((c) => c.id)).size).toBe(1);
    expect(pendingBaskets('hc-')).toHaveLength(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HEDGE_RESEND_WINDOW_MS * 4);
    });
    expect(calls).toHaveLength(sentInWindow);
  });

  it('a lost send with no answer from the deal read stays on Checking and stops sending after 30 s', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls: DealRequest[] = [];
    serve(
      previewHandler(),
      dealPosts(calls, Array<Answer>(40).fill('lost')),
      http.get('/api/deals/:id', () => HttpResponse.json({ ok: false, error: { category: 'network', message: 'down', retryable: true } }, { status: 502 })),
    );
    renderWithClient(<Host />);
    await hold();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HEDGE_RESEND_WINDOW_MS * 3);
    });
    expect(status()).toBe('checking');
    const sent = calls.length;
    expect(sent).toBeLessThanOrEqual(1 + HEDGE_RESEND_WINDOW_MS / HEDGE_RESEND_MS);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HEDGE_RESEND_WINDOW_MS);
    });
    expect(calls).toHaveLength(sent);
    expect(pendingBaskets('hc-')).toHaveLength(1);
  });

  it('the saved id of a lost send is cleared once its deal is seen', async () => {
    serve(previewHandler(), dealPosts([], ['lostTaken']), dealGets());
    renderWithClient(<Host />);
    await hold();
    await waitFor(() => expect(status()).toBe('filled'));
    await waitFor(() => expect(pendingBaskets('hc-')).toHaveLength(0));
  });

  it('a new hold after a lost send of the same size sends a fresh id, not the old deal', async () => {
    const calls: DealRequest[] = [];
    writePendingBasket(`hc-${hedgeIntentKey(SYMBOL, '0.03')}`, 'hc-old');
    known.add('hc-old');
    serve(previewHandler(), dealPosts(calls), dealGets());
    renderWithClient(<Host />);
    await hold();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].id).toMatch(/^hc-[0-9a-f-]{36}$/);
    expect(calls[0].id).not.toBe('hc-old');
    expect(readPendingBasket(`hc-${hedgeIntentKey(SYMBOL, '0.03')}`)).not.toBe('hc-old');
  });

  it('a hold settles every saved hedge id of the coin, whatever its size, known or not', async () => {
    const calls: DealRequest[] = [];
    saveHedge(SYMBOL, '0.4', 'hc-known');
    saveHedge('GATE_FUTURE_BTC_USDT', '0.2', 'hc-unknown');
    writePendingBasket(`hc-${hedgeIntentKey('GATE_FUTURE_ETH_USDT', '1')}`, 'hc-eth');
    known.add('hc-known');
    serve(previewHandler(), dealPosts(calls), dealGets());
    renderWithClient(<Host />);
    await hold();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(['hc-known', 'hc-unknown', 'hc-eth']).not.toContain(calls[0].id);
    expect(pendingBaskets('hc-').map((entry) => entry.id)).toEqual(expect.arrayContaining(['hc-eth']));
    expect(pendingBaskets('hc-').map((entry) => entry.id)).not.toContain('hc-known');
    expect(pendingBaskets('hc-').map((entry) => entry.id)).not.toContain('hc-unknown');
  });

  it('a hold sends nothing when a saved hedge id cannot be checked', async () => {
    const calls: DealRequest[] = [];
    writePendingBasket(`hc-${hedgeIntentKey(SYMBOL, '0.4')}`, 'hc-old');
    serve(
      previewHandler(),
      dealPosts(calls),
      http.get('/api/deals/:id', () => HttpResponse.json({ ok: false, error: { category: 'network', message: 'down', retryable: true } }, { status: 502 })),
    );
    renderWithClient(<Host />);
    await hold();
    expect(await screen.findByText('Gate CrossEx did not answer. Nothing was sent.')).toBeInTheDocument();
    expect(calls).toHaveLength(0);
    expect(readPendingBasket(`hc-${hedgeIntentKey(SYMBOL, '0.4')}`)).toBe('hc-old');
  });

  it('a fresh id and the exact size at $50, $5,000, $100,000, $1M and $6M, and one lot under', async () => {
    for (const qty of ['0.0006', '0.0556', '1.1112', '11.1112', '66.6667', '66.6666']) {
      const calls: DealRequest[] = [];
      known.clear();
      localStorage.clear();
      writePendingBasket(`hc-${hedgeIntentKey(SYMBOL, qty)}`, 'hc-old');
      known.add('hc-old');
      serve(
        http.get('/api/account', () => HttpResponse.json(env({ ...account, availableMargin: '9000000' }))),
        previewHandler(),
        dealPosts(calls),
        dealGets(),
      );
      const view = viewOf({ state: stateOf(100, 0), readMarks: () => Promise.resolve(stateOf(100, 0)) });
      const { unmount } = renderWithClient(<Host view={view} qty={qty} />);
      await hold(`Short ${qty} BTC`);
      await waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0].qty).toBe(qty);
      expect(calls[0].id).not.toBe('hc-old');
      unmount();
    }
  });

  it('a window opened on a coin with an unanswered hedge starts on Checking and follows that deal', async () => {
    const calls: DealRequest[] = [];
    saveHedge(SYMBOL, '0.03', 'hc-old', 5);
    known.add('hc-old');
    let mode: 'OPENING' | 'DONE' = 'OPENING';
    serve(previewHandler(), dealPosts(calls), dealGets(() => ({ mode })));
    renderWithClient(<Host resumeCoin="BTC" />);
    expect(status()).toBe('checking');
    await waitFor(() => expect(pendingBaskets('hc-')).toHaveLength(0));
    expect(status()).toBe('checking');
    mode = 'DONE';
    await waitFor(() => expect(status()).toBe('filled'), { timeout: 4_000 });
    expect(screen.getByTestId('value').textContent).toBe('Short 0.03 BTC at 89,999.50');
    expect(calls).toHaveLength(0);
  });

  it('a window opened after the unanswered hedge has ended shows the form, not the old result', async () => {
    saveHedge(SYMBOL, '0.03', 'hc-old', 5);
    known.add('hc-old');
    serve(previewHandler(), dealGets());
    const seen: string[] = [];
    renderWithClient(<Host resumeCoin="BTC" />);
    const watch = new MutationObserver(() => seen.push(status() ?? ''));
    watch.observe(document.body, { subtree: true, childList: true, characterData: true });
    await waitFor(() => expect(status()).toBe('idle'));
    watch.disconnect();
    expect(seen).not.toContain('filled');
    await waitFor(() => expect(pendingBaskets('hc-')).toHaveLength(0));
  });

  it('a window opened while the server still prepares the hedge keeps Checking until 30 s after the hold', async () => {
    const calls: DealRequest[] = [];
    vi.useFakeTimers({ shouldAdvanceTime: true });
    saveHedge(SYMBOL, '0.03', 'hc-old', 2);
    serve(previewHandler(), dealPosts(calls), dealGets());
    renderWithClient(<Host resumeCoin="BTC" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(status()).toBe('checking');
    expect(pendingBaskets('hc-')).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    await waitFor(() => expect(status()).toBe('idle'));
    expect(pendingBaskets('hc-')).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['the server does not know yet', false],
    ['is still running', true],
  ])('a hold sends nothing while a saved hedge %s', async (_, isKnown) => {
    const calls: DealRequest[] = [];
    saveHedge(SYMBOL, '0.4', 'hc-old', 2);
    if (isKnown) known.add('hc-old');
    serve(previewHandler(), dealPosts(calls), dealGets({ mode: 'OPENING' }));
    renderWithClient(<Host />);
    await hold();
    expect(await screen.findByText('A hedge is already being sent. Wait for it to finish.')).toBeInTheDocument();
    expect(calls).toHaveLength(0);
    expect(pendingBaskets('hc-')).toHaveLength(1);
  });

  it('a window opened on a coin whose saved hedge the server does not know clears it and goes idle', async () => {
    const calls: DealRequest[] = [];
    saveHedge(SYMBOL, '0.03', 'hc-old');
    serve(previewHandler(), dealPosts(calls), dealGets());
    renderWithClient(<Host resumeCoin="BTC" />);
    expect(status()).toBe('checking');
    await waitFor(() => expect(status()).toBe('idle'));
    expect(pendingBaskets('hc-')).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it('a window on another coin does not pick up a saved BTC hedge', () => {
    writePendingBasket(`hc-${hedgeIntentKey(SYMBOL, '0.03')}`, 'hc-old');
    serve(previewHandler(), dealGets());
    renderWithClient(<Host resumeCoin="ETH" />);
    expect(status()).toBe('idle');
  });

  it('an accepted hedge reads the working deals again at once', async () => {
    let reads = 0;
    function ActiveDeals() {
      useActiveDeals();
      return null;
    }
    serve(
      http.get('/api/deals', () => {
        reads += 1;
        return HttpResponse.json(env([]));
      }),
      previewHandler(),
      dealPosts([]),
      dealGets({ mode: 'OPENING', filled: '0' }),
    );
    renderWithClient(
      <>
        <ActiveDeals />
        <Host />
      </>,
    );
    await waitFor(() => expect(reads).toBe(1));
    await hold();
    await waitFor(() => expect(reads).toBe(2), { timeout: 2_000 });
  });

  it('a spinner turns beside the size while the order works, and not on an off button', async () => {
    serve(previewHandler(), dealPosts([]), dealGets({ mode: 'OPENING', filled: '0' }));
    renderWithClient(<Host />);
    const idle = await screen.findByRole('button', { name: 'Short 0.03 BTC' });
    expect(idle.querySelector('.animate-spin')).toBeNull();
    await hold();
    await waitFor(() => expect(status()).toBe('sending'));
    const working = await screen.findByRole('button', { name: /Shorting 0\.03 BTC/ });
    await waitFor(() => expect(working.querySelector('.animate-spin')).not.toBeNull());
  });

  it('an off button for a failed read has no spinner and names what did not load', async () => {
    serve(previewHandler());
    renderWithClient(<Host view={viewOf({ off: { code: 'not-read', what: 'rule', failed: true } })} />);
    const button = await screen.findByRole('button', { name: 'Order rules did not load' });
    expect(button).toBeDisabled();
    expect(button.querySelector('.animate-spin')).toBeNull();
  });

  it('a short past the visible book shows the thin-book line', async () => {
    serve(
      previewHandler(() => ({
        fillEstimate: { qty: '0.03', avgPrice: PRICE, worstPrice: PRICE, slippagePct: 0.1, source: 'venue-orderbook', confidence: 'low', venue: 'HYPERLIQUID', partialDepth: true },
      })),
    );
    renderWithClient(<Host />);
    expect(await screen.findByText('Hyperliquid: thin book — the estimate past the book is a guess')).toBeInTheDocument();
  });

  it('a depth refusal names the thin book, with no TWAP advice', async () => {
    const message = 'Hyperliquid has about $1,000 of BTC orders within 2% of the price, less than this order. Lower the size or use a TWAP.';
    serve(previewHandler(() => ({ violations: [{ code: 'exceeds-book-depth', message }] })));
    renderWithClient(<Host />);
    expect(await screen.findByRole('button', { name: 'The book is too thin for this size. Lower the size.' })).toBeDisabled();
    expect(screen.queryByText(/TWAP/)).toBeNull();
  });
});
