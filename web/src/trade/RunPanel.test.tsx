import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import type { ActionInput, DealOrder } from '../api/types';
import { baseHandlers, makeDealView, previewFor, twapFixtures, twapHandler } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import i18n from '../i18n';
import { RunDoneActions, RunModal, RunPanel, type RunRef } from './RunPanel';
import { TradeFlowProvider } from './TradeFlow';

/** One filled order row — the report reads leg roles off these. */
const dealOrder = (leg: 'A' | 'B', kind: 'maker' | 'taker'): DealOrder => ({
  pairId: 'd1',
  leg,
  seq: 1,
  clientId: `c-${leg}`,
  kind,
  side: leg === 'A' ? 'BUY' : 'SELL',
  qty: '0.05',
  price: kind === 'maker' ? '2500' : null,
  tif: kind === 'maker' ? 'poc' : 'ioc',
  state: 'CLOSED',
  venueOrderId: `v-${leg}`,
  cumQty: '0.05',
  closeReason: 'filled',
  cancelRequested: 0,
  quarantinedStatus: null,
  venueReason: null,
  createdAt: 1_751_500_000_000,
  resolvedAt: 1_751_500_001_000,
});

function renderModal(view = makeDealView()) {
  server.use(
    // Specific view FIRST — msw matches in order, and baseHandlers carries a
    // default /api/deals/:id that would otherwise shadow it.
    http.get('/api/deals/:id', () => HttpResponse.json(env(view))),
    ...baseHandlers(),
  );
  return renderWithClient(
    <TradeFlowProvider>
      <RunModal run={{ kind: 'deal', ids: [view.pair.id] }} onClose={() => {}} />
    </TradeFlowProvider>,
  );
}

/** The book graph sits in the "Order book" fold, closed by default. */
async function openBook() {
  const fold = await screen.findByRole('button', { name: /^Order book/ });
  if (fold.getAttribute('aria-expanded') !== 'true') fireEvent.click(fold);
}

describe('RunModal, a deal run', () => {
  it('a failed book read shows a failed state, not Loading', async () => {
    const view = makeDealView({ pair: { mode: 'OPENING', deadlineAt: null } });
    server.use(
      http.get('/api/deals/:id', () => HttpResponse.json(env(view))),
      http.get('/api/books/:symbol', () => HttpResponse.json({ ok: false, error: { message: 'down' } }, { status: 500 })),
      ...baseHandlers(),
    );
    renderWithClient(
      <TradeFlowProvider>
        <RunModal run={{ kind: 'deal', ids: [view.pair.id] }} onClose={() => {}} />
      </TradeFlowProvider>,
    );
    await openBook();
    expect(await screen.findByText("Can't read the venue books.")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('the deal window shows a progress bar and boxed side chips', async () => {
    renderModal(makeDealView({ pair: { mode: 'OPENING', deadlineAt: null } }));
    expect(await screen.findByRole('progressbar')).toBeInTheDocument();
    expect(screen.getByText('Short').className).toContain('chip');
  });

  it('first line with the market countdown', async () => {
    renderModal(makeDealView({ pair: { mode: 'OPENING', deadlineAt: Date.now() + 232_000 } }));
    expect(await screen.findByText('Limit resting')).toBeInTheDocument();
    expect(screen.getByText(/^Market order in 3m 5\ds$|^Market order in 3m 4\ds$/)).toBeInTheDocument();
    expect(screen.getByText('Running')).toBeInTheDocument();
  });

  const refusedMaker: DealOrder = {
    ...dealOrder('A', 'maker'),
    seq: 2,
    state: 'DEAD',
    cumQty: '0',
    closeReason: 'rejected:TRADE_HYPERLIQUID_ORDER_LIMIT_ERROR',
  };
  const refusedLine = 'Re-peg refused by Gate · no order resting · price moves again in 1 min';

  it('a refused re-peg says no order rests', async () => {
    renderModal({ ...makeDealView({ pair: { mode: 'OPENING', deadlineAt: null }, orders: [dealOrder('A', 'maker'), refusedMaker] }), repegRefused: 'GATE' });
    expect(await screen.findByText(refusedLine)).toBeInTheDocument();
    expect(screen.queryByText('Limit resting · no market order')).not.toBeInTheDocument();
    expect(screen.getByText('No market order')).toBeInTheDocument();
  });

  it('a refused re-peg keeps the market countdown and says no limit rests', async () => {
    renderModal({ ...makeDealView({ pair: { mode: 'OPENING', deadlineAt: Date.now() + 232_000 }, orders: [dealOrder('A', 'maker'), refusedMaker] }), repegRefused: 'GATE' });
    expect(await screen.findByText(refusedLine)).toBeInTheDocument();
    expect(screen.getByText(/^Market order in 3m [45]\ds$/)).toBeInTheDocument();
    expect(screen.queryByText('Limit resting')).not.toBeInTheDocument();
    expect(screen.getByTitle('Complete both venues as market orders now')).toBeInTheDocument();
  });

  it('the refused line goes once a new maker order is accepted', async () => {
    const accepted: DealOrder = { ...dealOrder('A', 'maker'), seq: 3, state: 'OPEN', cumQty: '0', closeReason: null };
    renderModal(makeDealView({ pair: { mode: 'OPENING', deadlineAt: null }, orders: [dealOrder('A', 'maker'), refusedMaker, accepted] }));
    expect(await screen.findByText('Limit resting · no market order')).toBeInTheDocument();
    expect(screen.queryByText(refusedLine)).not.toBeInTheDocument();
  });

  it('first line under never', async () => {
    renderModal(makeDealView({ pair: { mode: 'OPENING', deadlineAt: null } }));
    expect(await screen.findByText('Limit resting · no market order')).toBeInTheDocument();
    expect(screen.queryByText(/Market order in/)).not.toBeInTheDocument();
  });

  it('deal window in the run layout', async () => {
    renderModal(
      makeDealView({
        pair: { mode: 'OPENING', deadlineAt: Date.now() + 120_000 },
        orders: [dealOrder('A', 'maker'), dealOrder('B', 'taker'), dealOrder('B', 'taker')],
        projection: { aFilled: '0.02', bFilled: '0.02' },
      }),
    );
    expect(await screen.findByText('Filled · each leg')).toBeInTheDocument();
    expect(screen.getByText('Not hedged now')).toBeInTheDocument();
    expect(screen.getByText('Fee so far')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Orders 3' })).toBeInTheDocument();
    expect(await screen.findByText(/Limit · Gate/)).toBeInTheDocument();
    // The graph is folded away until asked for.
    expect(document.querySelector('[data-price-graph]')).toBeNull();
    await openBook();
    await waitFor(() => expect(document.querySelector('[data-price-graph]')).not.toBeNull());
    expect(screen.queryByTestId('deal-report')).not.toBeInTheDocument();
  });

  it('market order now beside hold to stop', async () => {
    renderModal();
    const market = await screen.findByRole('button', { name: 'Market order now' });
    const stop = screen.getByRole('button', { name: 'Hold to stop' });
    expect(market).toBeEnabled();
    expect(market.parentElement).toBe(stop.parentElement);
    expect(market.parentElement?.className).toContain('grid-cols-2');
  });

  it('old buttons gone', async () => {
    renderModal();
    await screen.findByRole('button', { name: 'Market order now' });
    for (const name of ['Convert now', 'Re-peg to touch', 'Re-peg to price']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
  });

  it('OPENING: draws the live book graph — OUR limit, the hedge market fill, and the leg captions', async () => {
    const previewCalls: ActionInput[][] = [];
    server.use(
      http.get('/api/books/:symbol', ({ params }) =>
        HttpResponse.json(
          env({ symbol: String(params.symbol), bestBid: 2499, bestAsk: 2501, mid: 2500 }),
        ),
      ),
      http.post('/api/preview', async ({ request }) => {
        const { actions } = (await request.json()) as { actions: ActionInput[] };
        previewCalls.push(actions);
        return HttpResponse.json(
          env({
            previews: actions.map((a, i) =>
              previewFor(a, {
                index: i,
                // A SELL fills below the touch — the hedge leg's estimate.
                fillEstimate: {
                  qty: '0.05',
                  avgPrice: 2497.4,
                  worstPrice: 2497,
                  midPrice: 2500,
                  slippagePct: 0.06,
                  source: 'venue-orderbook',
                  confidence: 'high',
                  venue: 'BINANCE',
                },
              }),
            ),
          }),
        );
      }),
    );
    renderModal(
      makeDealView({
        pair: { mode: 'OPENING' },
        projection: {
          makerOrder: {
            pairId: 'd1',
            leg: 'A',
            seq: 1,
            clientId: 'c1',
            kind: 'maker',
            side: 'BUY',
            qty: '0.05',
            price: '2497',
            tif: 'poc',
            state: 'OPEN',
            venueOrderId: 'v1',
            cumQty: '0',
            closeReason: null,
            cancelRequested: 0,
            quarantinedStatus: null,
    venueReason: null,
            createdAt: Date.now(),
            resolvedAt: null,
          },
        },
      }),
    );
    await screen.findByText('Running');
    await openBook();
    // The maker (GATE, BUY → long column) carries the resting limit at the
    // LIVE order's price; the hedge column shows only its book.
    await waitFor(() => expect(document.querySelector('[data-price-graph]')).not.toBeNull());
    await waitFor(() =>
      expect(
        document.querySelector('[data-leg="long"] [data-mark="limit"]')?.getAttribute('data-price'),
      ).toBe('2497'),
    );
    // The limit tag carries the order's price AND size (no legs table remains
    // to spell them out).
    expect(
      document.querySelector('[data-leg="long"] [data-mark="limit"]')?.textContent,
    ).toContain('Limit 2,497.00 × 0.05');
    expect(document.querySelector('[data-leg="short"] [data-mark="limit"]')).toBeNull();
    expect(document.querySelector('[data-leg="short"] [data-mark="bid"]')?.getAttribute('data-price')).toBe('2499');
    // The hedge column carries its market-order simulation — the market hedge
    // Leg B fires to cover everything Leg A acquires (target − reserved),
    // matched back by symbol. The maker column shows NO market estimate: the
    // deal's whole point is resting at the limit.
    await waitFor(
      () =>
        expect(
          document.querySelector('[data-leg="short"] [data-mark="fill"]')?.getAttribute('data-price'),
        ).toBe('2497.4'),
      { timeout: 4000 },
    );
    expect(document.querySelector('[data-leg="long"] [data-mark="fill"]')).toBeNull();
    expect(previewCalls.at(-1)).toHaveLength(1);
    expect(previewCalls.at(-1)?.[0]).toMatchObject({
      kind: 'open-market',
      symbol: 'BINANCE_FUTURE_ETH_USDT',
      side: 'SELL',
      qty: '0.05',
    });
  });

  it('OPENING: the hedge qty is target − reserved, float dust trimmed off the wire', async () => {
    const previewCalls: ActionInput[][] = [];
    server.use(
      http.get('/api/books/:symbol', ({ params }) =>
        HttpResponse.json(
          env({ symbol: String(params.symbol), bestBid: 2499, bestAsk: 2501, mid: 2500 }),
        ),
      ),
      http.post('/api/preview', async ({ request }) => {
        const { actions } = (await request.json()) as { actions: ActionInput[] };
        previewCalls.push(actions);
        return HttpResponse.json(
          env({
            previews: actions.map((a, i) =>
              previewFor(a, {
                index: i,
                fillEstimate: {
                  qty: '0.03',
                  avgPrice: 2497.4,
                  worstPrice: 2497,
                  midPrice: 2500,
                  slippagePct: 0.06,
                  source: 'venue-orderbook',
                  confidence: 'high',
                  venue: 'BINANCE',
                },
              }),
            ),
          }),
        );
      }),
    );
    renderModal(
      makeDealView({
        pair: { mode: 'OPENING' },
        // The hedge still owes target − bReserved = 0.05 − 0.02, which floats
        // to 0.030000000000000002 — the wire must carry '0.03' EXACTLY.
        projection: { aFilled: '0.05', bReserved: '0.02', residualA: '0', unhedged: '0.03' },
      }),
    );
    await openBook();
    await waitFor(() => expect(document.querySelector('[data-price-graph]')).not.toBeNull());
    await waitFor(
      () =>
        expect(
          document.querySelector('[data-leg="short"] [data-mark="fill"]')?.getAttribute('data-price'),
        ).toBe('2497.4'),
      { timeout: 4000 },
    );
    expect(document.querySelector('[data-leg="long"] [data-mark="fill"]')).toBeNull();
    expect(previewCalls.at(-1)).toHaveLength(1);
    expect(previewCalls.at(-1)?.[0]).toMatchObject({
      kind: 'open-market',
      symbol: 'BINANCE_FUTURE_ETH_USDT',
      side: 'SELL',
      qty: '0.03',
    });
  });

  it('OPENING single-leg (no hedge): the book graph renders with no preview at all', async () => {
    const previewCalls: ActionInput[][] = [];
    server.use(
      http.get('/api/books/:symbol', ({ params }) =>
        HttpResponse.json(
          env({ symbol: String(params.symbol), bestBid: 2499, bestAsk: 2501, mid: 2500 }),
        ),
      ),
      http.post('/api/preview', async ({ request }) => {
        const { actions } = (await request.json()) as { actions: ActionInput[] };
        previewCalls.push(actions);
        return HttpResponse.json(
          env({ previews: actions.map((a, i) => previewFor(a, { index: i })) }),
        );
      }),
    );
    renderModal(makeDealView({ pair: { mode: 'OPENING', b: null } }));
    await openBook();
    await waitFor(() => expect(document.querySelector('[data-price-graph]')).not.toBeNull());
    await waitFor(() =>
      expect(
        document.querySelector('[data-leg="long"] [data-mark="limit"]')?.getAttribute('data-price'),
      ).toBe('2500'),
    );
    // Past the 400ms preview debounce: with no hedge leg there is nothing to
    // simulate, so no POST may ever fire.
    await new Promise((r) => setTimeout(r, 700));
    expect(previewCalls).toHaveLength(0);
    expect(document.querySelector('[data-mark="fill"]')).toBeNull();
  });

  it('re-pegs a BUY maker to a typed price, snapped DOWN to the venue tick', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    renderModal();
    server.use(
      http.post('/api/deals/:id/:cmd', async ({ params, request }) => {
        bodies.push({ cmd: String(params.cmd), ...((await request.json()) as object) });
        return HttpResponse.json(env({ id: String(params.id) }));
      }),
    );
    const input = await screen.findByLabelText(/Limit · Gate/);
    fireEvent.change(input, { target: { value: '2497.136' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(bodies).toEqual([{ cmd: 'repeg', price: '2497.13' }]));
  });

  it('re-pegs a SELL maker to a typed price, snapped UP to the venue tick', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    renderModal(
      makeDealView({
        pair: {
          a: { contract: 'GATE_FUTURE_ETH_USDT', side: 'SELL', lot: '0.001', minSize: '0', minNotional: '0', tick: '0.01' },
          b: { contract: 'BINANCE_FUTURE_ETH_USDT', side: 'BUY', lot: '0.001', minSize: '0', minNotional: '0', tick: '0.01' },
        },
      }),
    );
    server.use(
      http.post('/api/deals/:id/:cmd', async ({ params, request }) => {
        bodies.push({ cmd: String(params.cmd), ...((await request.json()) as object) });
        return HttpResponse.json(env({ id: String(params.id) }));
      }),
    );
    const input = await screen.findByLabelText(/Limit · Gate/);
    fireEvent.change(input, { target: { value: '2497.134' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => expect(bodies).toEqual([{ cmd: 'repeg', price: '2497.14' }]));
  });

  it('To best posts a re-peg with no price', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    renderModal();
    server.use(
      http.post('/api/deals/:id/:cmd', async ({ params, request }) => {
        bodies.push({ cmd: String(params.cmd), ...((await request.json()) as object) });
        return HttpResponse.json(env({ id: String(params.id) }));
      }),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'To best' }));
    await waitFor(() => expect(bodies).toEqual([{ cmd: 'repeg' }]));
  });

  it('market order now converts', async () => {
    const cmds: string[] = [];
    renderModal();
    server.use(
      http.post('/api/deals/:id/:cmd', ({ params }) => {
        cmds.push(String(params.cmd));
        return HttpResponse.json(env({ id: String(params.id) }));
      }),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Market order now' }));
    await waitFor(() => expect(cmds).toEqual(['convert']));
  });

  it('stop is a hold', async () => {
    const cmds: string[] = [];
    renderModal();
    server.use(
      http.post('/api/deals/:id/:cmd', ({ params }) => {
        cmds.push(String(params.cmd));
        return HttpResponse.json(env({ id: String(params.id) }));
      }),
    );
    const stop = await screen.findByRole('button', { name: 'Hold to stop' });
    fireEvent.pointerDown(stop);
    await act(() => new Promise((r) => setTimeout(r, 400)));
    fireEvent.pointerUp(stop);
    await act(() => new Promise((r) => setTimeout(r, 700)));
    expect(cmds).toEqual([]);
    fireEvent.pointerDown(stop);
    await waitFor(() => expect(cmds).toEqual(['stop']), { timeout: 2500 });
  });

  it('HALTED: shows the halt reason and the resume control; unhedged is surfaced', async () => {
    renderModal(
      makeDealView({
        pair: { mode: 'HALTED', haltReason: 'hedge failed 3x' },
        projection: { aFilled: '0.05', bFilled: '0.02', unhedged: '0.03' },
      }),
    );
    expect(await screen.findByText('Halted — needs you')).toBeInTheDocument();
    expect(screen.getByText(/hedge failed 3x/)).toBeInTheDocument();
    expect(screen.getByText('Not hedged now')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Resume/ })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Market order now' })).not.toBeInTheDocument();
  });

  it('done rows', async () => {
    const created = 1_751_500_000_000;
    renderModal(
      makeDealView({
        pair: {
          mode: 'DONE',
          createdAt: created,
          reportJson: JSON.stringify({
            aFilled: '0.05', bFilled: '0.05', unhedged: '0', reason: 'filled',
            aAvgFill: '2500', bAvgFill: '2500.33',
          }),
        },
        orders: [
          { ...dealOrder('A', 'maker'), resolvedAt: created + 220_000 },
          dealOrder('B', 'taker'),
        ],
        projection: { aFilled: '0.05', bFilled: '0.05', unhedged: '0' },
        fees: { readUsd: 0, estUsd: 0.09, est: true },
        endedAt: created + 220_000,
      }),
    );
    expect(await screen.findByText(/^Opened 0\.05 ETH each/)).toBeInTheDocument();
    expect(screen.getByText('Avg price · Gate')).toBeInTheDocument();
    expect(screen.getByText('Avg price · Binance')).toBeInTheDocument();
    expect(screen.getByText('+$0.02 (+0.013%)')).toBeInTheDocument(); // 0.33 gap × 0.05 ETH, both legs in dollars
    expect(screen.getByText('Fees')).toBeInTheDocument();
    expect(screen.getByText('$0.09')).toBeInTheDocument();
    expect(screen.getByText('Took')).toBeInTheDocument();
    expect(screen.getByText('3m 40s')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Orders 2' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /stop/i })).not.toBeInTheDocument();
  });

  it('a market pair that ends converted shows no bare reason line', async () => {
    renderModal(
      makeDealView({
        pair: {
          mode: 'DONE',
          reportJson: JSON.stringify({ aFilled: '0.05', bFilled: '0.05', unhedged: '0', reason: 'converted', aAvgFill: '2500', bAvgFill: '2500.33' }),
        },
        orders: [dealOrder('A', 'taker'), dealOrder('B', 'taker')],
        projection: { aFilled: '0.05', bFilled: '0.05', unhedged: '0' },
      }),
    );
    expect(await screen.findByText(/^Opened 0\.05 ETH each/)).toBeInTheDocument();
    expect(screen.queryByText('Converted')).not.toBeInTheDocument();
  });

  it('no report box', async () => {
    renderModal(
      makeDealView({
        pair: {
          mode: 'DONE',
          reportJson: JSON.stringify({ aFilled: '0.05', bFilled: '0.04', unhedged: '0.01', reason: 'stopped' }),
        },
        projection: { aFilled: '0.05', bFilled: '0.04', unhedged: '0.01' },
      }),
    );
    expect(await screen.findByText('Stopped')).toBeInTheDocument();
    expect(screen.getByText('Not hedged now')).toBeInTheDocument();
    expect(screen.queryByText('Report')).not.toBeInTheDocument();
    expect(screen.queryByTestId('deal-report')).not.toBeInTheDocument();
    expect(screen.queryByText(/through the market/)).not.toBeInTheDocument();
  });

  it('DONE by a crossing limit: explains the failure and points at the order form', async () => {
    renderModal(
      makeDealView({
        pair: {
          mode: 'DONE',
          reportJson: JSON.stringify({
            aFilled: '0',
            bFilled: '0',
            unhedged: '0',
            reason: 'the limit price kept crossing the market — the venue rejected the post-only maker 5 times in a row',
          }),
        },
        projection: { aFilled: '0', bFilled: '0', unhedged: '0' },
      }),
    );
    expect(await screen.findByText(/the limit price was already through the market/)).toBeInTheDocument();
    expect(screen.getByText(/Try again from the order form with a fresh limit price/)).toBeInTheDocument();
  });

  it('DONE by the open-order cap: shows the real cause, not the crossed alert', async () => {
    renderModal(
      makeDealView({
        pair: {
          mode: 'DONE',
          reportJson: JSON.stringify({
            aFilled: '0',
            bFilled: '0',
            unhedged: '0',
            reason: 'Gate refused the order: too many open orders on this market. Cancel some on Gate, then start again.',
          }),
        },
        projection: { aFilled: '0', bFilled: '0', unhedged: '0' },
      }),
    );
    expect(await screen.findByText(/too many open orders on this market/)).toBeInTheDocument();
    expect(screen.queryByText(/the limit price was already through the market/)).not.toBeInTheDocument();
  });

  it('DONE: omits slippage when a leg has no average fill', async () => {
    renderModal(
      makeDealView({
        pair: {
          mode: 'DONE',
          reportJson: JSON.stringify({ aFilled: '0.05', bFilled: '0', unhedged: '0.05', reason: 'stopped', aAvgFill: '2500', bAvgFill: null }),
        },
        projection: { aFilled: '0.05', bFilled: '0', unhedged: '0.05' },
      }),
    );
    expect(await screen.findByText(/^Filled · Gate 0\.05 ETH .*\/ Filled · Binance 0(\.00)? ETH/)).toBeInTheDocument();
    expect(screen.queryByText('Slippage')).not.toBeInTheDocument();
  });

  it('close: the window names the position, not the order side, and the title says close', async () => {
    const base = makeDealView();
    renderModal(
      makeDealView({
        pair: { a: { ...base.pair.a, reduceOnly: true }, b: base.pair.b && { ...base.pair.b, reduceOnly: true } },
      }),
    );
    expect(await screen.findByText('ETH pair close · maker + taker')).toBeInTheDocument();
    const legs = document.querySelector('span.num.text-\\[11px\\]')!.textContent;
    expect(legs).toBe('Gate Short / Binance Long');
  });

  it('a Market deal has no limit price and its title says market, open and close', async () => {
    const base = makeDealView();
    const { unmount } = renderModal(makeDealView({ pair: { limitPrice: null } }));
    expect(await screen.findByText('ETH pair open · taker + taker')).toBeInTheDocument();
    expect(screen.queryByText(/limit \+ hedge/)).not.toBeInTheDocument();
    unmount();
    renderModal(
      makeDealView({
        pair: { limitPrice: null, a: { ...base.pair.a, reduceOnly: true }, b: base.pair.b && { ...base.pair.b, reduceOnly: true } },
      }),
    );
    expect(await screen.findByText('ETH pair close · taker + taker')).toBeInTheDocument();
  });

  it('open: title from the job and no raw id', async () => {
    renderModal();
    expect(await screen.findByText('ETH pair open · maker + taker')).toBeInTheDocument();
    expect(screen.queryByText(/Deal/)).not.toBeInTheDocument();
  });

  it('done: a green result box, no Close button, no stray Done line, slippage in dollars', async () => {
    renderModal(
      makeDealView({
        pair: {
          mode: 'DONE',
          reportJson: JSON.stringify({ aFilled: '0.05', bFilled: '0.05', unhedged: '0', reason: 'target reached', aAvgFill: '2500', bAvgFill: '2500.33' }),
        },
        projection: { aFilled: '0.05', bFilled: '0.05', unhedged: '0' },
      }),
    );
    expect(await screen.findByText(/^Opened 0\.05 ETH each/)).toBeInTheDocument();
    expect(screen.getByText(/^Opened 0\.05 ETH each/).closest('.alert-green')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();
    expect(screen.queryByText('Target reached')).not.toBeInTheDocument();
    expect(screen.getByText('+$0.02 (+0.013%)')).toBeInTheDocument(); // 0.33 gap × 0.05 ETH, both legs in dollars
  });

  it('an engine alert on the deal reads in the app language', async () => {
    const view = makeDealView();
    server.use(
      http.get('/api/deals/:id', () => HttpResponse.json(env(view))),
      http.get('/api/alerts', () => HttpResponse.json(env([{ id: 1, ts: 1, level: 'error', pairId: view.pair.id, message: 'Already even.', ack: 0 }]))),
      ...baseHandlers(),
    );
    await i18n.changeLanguage('zh-CN');
    renderWithClient(
      <TradeFlowProvider>
        <RunModal run={{ kind: 'deal', ids: [view.pair.id] }} onClose={() => {}} />
      </TradeFlowProvider>,
    );
    expect(await screen.findByText('已经均衡。')).toBeInTheDocument();
  });

  it('a failed refresh says the numbers may be old', async () => {
    const view = makeDealView();
    let n = 0;
    server.use(
      http.get('/api/deals/:id', () => (n++ === 0 ? HttpResponse.json(env(view)) : HttpResponse.json({ ok: false, error: { message: 'x' } }, { status: 500 }))),
      ...baseHandlers(),
    );
    renderWithClient(
      <TradeFlowProvider>
        <RunModal run={{ kind: 'deal', ids: ['d1'] }} onClose={() => {}} />
      </TradeFlowProvider>,
    );
    await screen.findByText('Filled · each leg');
    expect(await screen.findByText(/The numbers may be old/, undefined, { timeout: 4000 })).toBeInTheDocument();
  });
});

describe('RunPanel: the run in place, then its confirmation', () => {
  const doneReport = JSON.stringify({ aFilled: '0.05', bFilled: '0.05', unhedged: '0', reason: 'target reached', aAvgFill: '2500', bAvgFill: '2500.33' });
  const doneView = (id: string) =>
    makeDealView({ pair: { id, mode: 'DONE', reportJson: doneReport }, projection: { aFilled: '0.05', bFilled: '0.05', unhedged: '0' } });

  /** Serves each deal id from a mutable map, so a test can finish a deal. */
  function serveDeals(byId: Record<string, ReturnType<typeof makeDealView>>) {
    server.use(
      http.get('/api/deals/:id', ({ params }) => HttpResponse.json(env(byId[String(params.id)] ?? makeDealView({ pair: { id: String(params.id) } })))),
      ...baseHandlers(),
    );
  }

  function renderPanel(run: RunRef, onExit = vi.fn(), onEnded = vi.fn()) {
    renderWithClient(<RunPanel run={run} onExit={onExit} onEnded={onEnded} />);
    return { onExit, onEnded };
  }

  it('says Sending while the deal loads', async () => {
    server.use(http.get('/api/deals/:id', () => new Promise(() => {})), ...baseHandlers());
    renderPanel({ kind: 'deal', ids: ['d1'] });
    expect(await screen.findByText('Sending…')).toBeInTheDocument();
  });

  it('the window has no title of its own; a running deal is headed by what runs, with no Done or View position', async () => {
    serveDeals({});
    renderModal();
    expect(await screen.findByText('ETH pair open · maker + taker')).toBeInTheDocument();
    expect(screen.queryByRole('heading')).toBeNull();
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'View position' })).toBeNull();
  });

  it('a DONE deal shows the Done head over its result, then View position alone; no running heading', async () => {
    serveDeals({ d1: doneView('d1') });
    const { onExit, onEnded } = renderPanel({ kind: 'deal', ids: ['d1'] });
    expect(await screen.findByText(/^Opened 0\.05 ETH each/)).toBeInTheDocument();
    expect(screen.getAllByText('Done')).toHaveLength(1); // the head; View position is the one button
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    expect(screen.getByRole('button', { name: 'View position' })).toBeInTheDocument();
    expect(screen.queryByText('ETH pair open · maker + taker')).toBeNull();
    await waitFor(() => expect(onEnded).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'View position' }));
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('View position exits and opens the Positions tab', async () => {
    serveDeals({ d1: doneView('d1') });
    const { onExit } = renderPanel({ kind: 'deal', ids: ['d1'] });
    const opened: unknown[] = [];
    const listen = (e: Event) => opened.push((e as CustomEvent).detail);
    window.addEventListener('crossex:open-tab', listen);
    try {
      fireEvent.click(await screen.findByRole('button', { name: 'View position' }));
    } finally {
      window.removeEventListener('crossex:open-tab', listen);
    }
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(opened).toEqual(['positions']);
  });

  it('RunModal: View position closes the window', async () => {
    serveDeals({ d1: doneView('d1') });
    const onClose = vi.fn();
    renderWithClient(<RunModal run={{ kind: 'deal', ids: ['d1'] }} onClose={onClose} />);
    fireEvent.click(await screen.findByRole('button', { name: 'View position' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a split close shows the confirmation only once both deals are DONE', async () => {
    const base = makeDealView();
    const close = (id: string, mode: 'OPENING' | 'DONE') =>
      mode === 'DONE'
        ? { ...doneView(id), pair: { ...doneView(id).pair, a: { ...base.pair.a, reduceOnly: true }, b: null } }
        : makeDealView({ pair: { id, mode, a: { ...base.pair.a, reduceOnly: true }, b: null } });
    const byId = { 'b-a': close('b-a', 'DONE'), 'b-b': close('b-b', 'OPENING') };
    serveDeals(byId);
    const { onEnded } = renderPanel({ kind: 'deal', ids: ['b-a', 'b-b'] });
    // One leg is done, the other still runs: no confirmation yet.
    expect(await screen.findByText('Running')).toBeInTheDocument();
    // Only the running leg keeps its heading; the done leg shows its result.
    expect(screen.getAllByText(/^ETH \w+ close · limit$/)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'View position' })).toBeNull();
    expect(onEnded).not.toHaveBeenCalled();
    byId['b-b'] = close('b-b', 'DONE');
    expect(await screen.findByRole('button', { name: 'View position' }, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    expect(onEnded).toHaveBeenCalledTimes(1);
  });

  const head = (text: string) => screen.queryByText(text, { selector: 'span.font-semibold' });

  const singleClose = (id: string, filled: string) => {
    const base = makeDealView();
    return makeDealView({
      pair: { id, mode: 'DONE', a: { ...base.pair.a, reduceOnly: true }, b: null },
      projection: { aFilled: filled, bFilled: '0', unhedged: filled },
    });
  };

  it('a filled single order is headed Done, though it has no hedge leg', async () => {
    serveDeals({ d1: singleClose('d1', '0.05') });
    const { onEnded } = renderPanel({ kind: 'deal', ids: ['d1'] });
    expect(await screen.findByRole('button', { name: 'View position' })).toBeInTheDocument();
    expect(head('Done')).toBeInTheDocument();
    expect(head('Partly filled')).toBeNull();
    expect(onEnded).toHaveBeenCalledWith([{ side: 'SHORT', asked: 0.05, filled: 0.05 }], {
      legs: [{ symbol: 'GATE_FUTURE_ETH_USDT', side: 'SHORT', filled: 0.05, avgPrice: null }],
      feesUsd: 0,
      slippageUsd: null,
    });
  });

  it('a split close with one leg closed and the other not is headed Partly filled', async () => {
    serveDeals({ 'b-a': singleClose('b-a', '0.05'), 'b-b': singleClose('b-b', '0') });
    renderPanel({ kind: 'deal', ids: ['b-a', 'b-b'] });
    expect(await screen.findByRole('button', { name: 'View position' })).toBeInTheDocument();
    expect(head('Partly filled')).toBeInTheDocument();
    expect(head('Stopped')).toBeNull();
  });

  it('a host can put its own button in place of View position', async () => {
    serveDeals({ d1: doneView('d1') });
    renderWithClient(<RunPanel run={{ kind: 'deal', ids: ['d1'] }} onExit={() => {}} next={<button type="button">Next</button>} />);
    expect(await screen.findByRole('button', { name: 'Next' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View position' })).toBeNull();
  });

  it('View position is the main button, or a grey one when quiet', () => {
    const view = renderWithClient(<RunDoneActions onExit={() => {}} />);
    expect(screen.getByRole('button', { name: 'View position' })).toHaveClass('btn', 'btn-primary');
    view.unmount();
    renderWithClient(<RunDoneActions onExit={() => {}} quiet />);
    expect(screen.getByRole('button', { name: 'View position' })).toHaveClass('btn');
    expect(screen.getByRole('button', { name: 'View position' })).not.toHaveClass('btn-primary');
  });

  it('a second button sits beside View position, and both can be off', () => {
    renderWithClient(<RunDoneActions onExit={() => {}} quiet disabled beside={<button type="button">Try again</button>} />);
    const view = screen.getByRole('button', { name: 'View position' });
    expect(view).toBeDisabled();
    expect(view.parentElement).toHaveClass('grid-cols-2');
    expect(view.parentElement).toContainElement(screen.getByRole('button', { name: 'Try again' }));
  });

  it('a done TWAP tells the host again when its fees are read', async () => {
    const done = twapFixtures.normal.done.twap!;
    let view = { ...done, fees: { readUsd: 1, estUsd: 2, totalUsd: 3, est: true } };
    server.use(...twapHandler(() => [view]), ...baseHandlers());
    const { onEnded } = renderPanel({ kind: 'twap', jobId: done.id });
    await waitFor(() => expect(onEnded).toHaveBeenCalledTimes(1), { timeout: 4000 });
    expect(onEnded.mock.calls[0][1].feesUsd).toBeCloseTo(3, 10);
    view = { ...done, fees: { readUsd: 3.5, estUsd: 0, totalUsd: 3.5, est: false } };
    await waitFor(() => expect(onEnded).toHaveBeenCalledTimes(2), { timeout: 12_000 });
    expect(onEnded.mock.calls[1][1].feesUsd).toBeCloseTo(3.5, 10);
    expect(onEnded.mock.calls[1][0]).toEqual(onEnded.mock.calls[0][0]);
  }, 20_000);

  it('a stopped TWAP has no head and no button until its live slice has hedged', async () => {
    const live = twapFixtures.normal.running.twap!;
    const stopped = twapFixtures.normal.stopped.twap!;
    expect(live.child).not.toBeNull();
    expect(stopped.child).toBeNull();
    let view: typeof live = { ...live, status: 'abandoned' };
    server.use(...twapHandler(() => [view]), ...baseHandlers());
    const { onEnded } = renderPanel({ kind: 'twap', jobId: live.id });
    expect(await screen.findByText(/^Stopping: cancelling/)).toBeInTheDocument();
    expect(head('Partly filled')).toBeNull();
    expect(screen.queryByRole('button', { name: 'View position' })).toBeNull();
    expect(onEnded).not.toHaveBeenCalled();
    view = stopped;
    expect(await screen.findByRole('button', { name: 'View position' }, { timeout: 4000 })).toBeInTheDocument();
    expect(head('Partly filled')).toBeInTheDocument();
    expect(onEnded).toHaveBeenCalledTimes(1);
    expect(onEnded.mock.calls[0][0]).toEqual(stopped.legs!.map((leg) => ({ side: leg.side, asked: Number(leg.plannedQty), filled: Number(leg.filledQty) })));
  });

  it('a TWAP run shows the live run, then the confirmation once the job is done', async () => {
    const running = twapFixtures.normal.running.twap!;
    let view = running;
    server.use(...twapHandler(() => [view]), ...baseHandlers());
    const jobId = running.id;
    const { onEnded } = renderPanel({ kind: 'twap', jobId });
    expect(await screen.findByText(/^Slice \d+ of \d+$/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View position' })).toBeNull();
    expect(onEnded).not.toHaveBeenCalled();
    view = twapFixtures.normal.done.twap!;
    expect(view.id).toBe(jobId);
    expect(await screen.findByRole('button', { name: 'View position' }, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.getByText('Took')).toBeInTheDocument();
    expect(onEnded).toHaveBeenCalledTimes(1);
  });

  it('a TWAP stopped with something filled is headed Partly filled', async () => {
    const stopped = twapFixtures.normal.stopped.twap!;
    expect(stopped.legs!.every((leg) => Number(leg.filledQty) > 0 && Number(leg.filledQty) < Number(leg.plannedQty))).toBe(true);
    server.use(...twapHandler([stopped]), ...baseHandlers());
    renderPanel({ kind: 'twap', jobId: stopped.id });
    expect(await screen.findByText('Partly filled', { selector: 'span.font-semibold' }, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByText('Done', { selector: 'span.font-semibold' })).toBeNull();
  });

  it('a TWAP that ends done with its legs filled apart is headed Partly filled, not Done', async () => {
    const done = twapFixtures.normal.done.twap!;
    const legs = done.legs!.map((leg, i) => (i === 1 ? { ...leg, filledQty: String(Number(leg.filledQty) - 0.01) } : leg));
    server.use(...twapHandler([{ ...done, legs }]), ...baseHandlers());
    renderPanel({ kind: 'twap', jobId: done.id });
    expect(await screen.findByText('Partly filled', { selector: 'span.font-semibold' }, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByText('Done', { selector: 'span.font-semibold' })).toBeNull();
  });

  it('a TWAP that ends stopped with nothing filled is headed Stopped, not Done', async () => {
    const done = twapFixtures.normal.done.twap!;
    const stopped = { ...done, status: 'abandoned' as const, legs: done.legs!.map((leg) => ({ ...leg, filledQty: '0', avgPrice: null })) };
    server.use(...twapHandler([stopped]), ...baseHandlers());
    renderPanel({ kind: 'twap', jobId: done.id });
    // The head (beside the run's own Stopped chip), and no Done head.
    expect(await screen.findByText('Stopped', { selector: 'span.font-semibold' }, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByText('Done', { selector: 'span.font-semibold' })).toBeNull();
  });

  it('a TWAP run waits on Sending while its job has not answered', async () => {
    server.use(http.get('/api/twap/:id', () => new Promise(() => {})), ...twapHandler([twapFixtures.normal.running.twap!]), ...baseHandlers());
    renderPanel({ kind: 'twap', jobId: 'someone-else' });
    expect(await screen.findByText('Sending…')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/^Slice \d+ of \d+$/)).toBeNull();
  });

  it('a TWAP whose job cannot be read says so, not Sending forever', async () => {
    server.use(...twapHandler([twapFixtures.normal.running.twap!]), ...baseHandlers());
    renderPanel({ kind: 'twap', jobId: 'someone-else' });
    expect(await screen.findByRole('alert')).toHaveTextContent(/^Could not load the deal/);
    expect(screen.queryByText('Sending…')).toBeNull();
  });
});
