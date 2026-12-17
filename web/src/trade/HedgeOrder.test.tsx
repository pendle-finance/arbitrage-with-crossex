import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionInput, DealOrder, DealRequest, PreviewResponse, PreviewResult, SymbolDetail } from '../api/types';
import { localizeServerText } from '../i18n/serverMessages';
import type { HedgeState } from '../panels/assets/collateralHedge';
import type { CollateralHedgeView } from '../panels/assets/useCollateralHedge';
import { account, baseHandlers, makeDealView, previewFor } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { HedgeOrder, hedgeResultLine, type HedgeLayout } from './HedgeOrder';
import { HEDGE_CHECKING_MS, HEDGE_RESEND_MS, useHedgeRun } from './useHedgeRun';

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
    level: 'under',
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

function dealView(id: string, over: { filled?: string; mode?: 'OPENING' | 'DONE'; avg?: string | null; orders?: DealOrder[]; feeUsd?: number } = {}) {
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
    orders: over.orders ?? [],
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

function Host({ view = viewOf(), qty = '0.03', layout = 'step' }: { view?: CollateralHedgeView; qty?: string; layout?: HedgeLayout }) {
  const run = useHedgeRun();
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
    const order: DealOrder = {
      pairId: 'x',
      leg: 'A',
      seq: 1,
      clientId: 'c',
      kind: 'taker',
      side: 'SELL',
      qty: '0.03',
      price: null,
      tif: 'ioc',
      state: 'DEAD',
      venueOrderId: null,
      cumQty: '0',
      closeReason: null,
      cancelRequested: 0,
      quarantinedStatus: null,
      venueReason: JSON.stringify({ label: 'Refused', message: 'The order is too large for this market.' }),
      createdAt: 1,
      resolvedAt: 2,
    };
    serve(previewHandler(), dealPosts([]), dealGets({ filled: '0', avg: null, orders: [order] }));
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
});
