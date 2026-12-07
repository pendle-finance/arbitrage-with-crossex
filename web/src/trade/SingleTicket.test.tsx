import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import type { ActionInput, DealRequest, PreviewResponse, TwapPlanView } from '../api/types';
import {
  baseHandlers,
  BTC_BINANCE,
  BTC_HYPERLIQUID,
  echoPreviewHandler,
  ETH_GATE,
  previewFor,
  symbolHandlers,
  TWAP_OFF,
  twapHandler,
} from '../test/fixtures';
import { env, server } from '../test/server';
import { pickOption } from '../test/picker';
import { renderWithClient } from '../test/utils';
import { SingleTicket } from './SingleTicket';
import { setTwapDuration } from '../test/twapDuration';

const btcSymbolHandlers = () => symbolHandlers([BTC_BINANCE, BTC_HYPERLIQUID]);

const bookHandler = (bestBid = 64_999.9, bestAsk = 65_000) =>
  http.get('/api/books/:symbol', ({ params }) =>
    HttpResponse.json(env({ symbol: String(params.symbol), bestBid, bestAsk, mid: (bestBid + bestAsk) / 2 })),
  );

const PLAN: TwapPlanView = {
  slices: 12,
  sliceQty: '0.002',
  lastQty: '0.004',
  intervalSec: 150,
  durationSec: 1800,
  takerAfterSec: 120,
};

function twapPreviewHandler(bodies: Array<{ actions: ActionInput[]; twap?: unknown }> = []) {
  return http.post('/api/preview', async ({ request }) => {
    const body = (await request.json()) as { actions: ActionInput[]; twap?: unknown };
    bodies.push(body);
    return HttpResponse.json(
      env<PreviewResponse>({
        previews: body.actions.map((a, i) => previewFor(a, { index: i, qty: '0.0015' })),
        priceImpact: { whole: 83, sliced: 14, slicedLegs: [14] }, twapDefault: TWAP_OFF,
        twap: { plan: PLAN, refusal: null },
      }),
    );
  });
}

function dealHandler(calls: DealRequest[]) {
  return http.post('/api/deals', async ({ request }) => {
    const body = (await request.json()) as DealRequest;
    calls.push(body);
    return HttpResponse.json(env({ id: body.id }), { status: 202 });
  });
}

async function pickBinanceBtc() {
  await userEvent.click(screen.getByRole('button', { name: 'BTC' }));
  await pickOption(userEvent.setup(), 'Long venue', 'BINANCE_FUTURE_BTC_USDT');
  await screen.findByRole('button', { name: /^Max / }).catch(() => undefined);
}

async function pickHyperliquidBtc() {
  await userEvent.click(screen.getByRole('button', { name: 'BTC' }));
  await pickOption(userEvent.setup(), 'Long venue', 'HYPERLIQUID_FUTURE_BTC_USDC');
  await userEvent.click(screen.getByRole('radio', { name: 'USDT' }));
  await screen.findByRole('button', { name: /^Max / });
}

const marketMode = () => userEvent.click(screen.getByRole('radio', { name: 'Market' }));

async function holdExecute(name: RegExp | string) {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.pointerDown(button);
}

describe('SingleTicket', () => {
  it('renders preview violations and disables the action', async () => {
    server.use(
      ...baseHandlers(),
      ...btcSymbolHandlers(),
      bookHandler(),
      http.post('/api/preview', async ({ request }) => {
        const { actions } = (await request.json()) as { actions: ActionInput[] };
        return HttpResponse.json(
          env<PreviewResponse>({
            twapDefault: null,
            previews: [
              previewFor(actions[0], {
                qty: '',
                estNotional: 0,
                violations: [{ code: 'below-min-notional', message: 'notional 5.00 below venue min 10' }],
              }),
            ],
          }),
        );
      }),
    );
    renderWithClient(<SingleTicket />);

    await pickBinanceBtc();
    await userEvent.type(screen.getByLabelText('Size'), '5');

    expect(await screen.findByText(/below venue min 10/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Execute now' })).toBeDisabled();
  });

  it('blocks execute until the venue leverage cap loads', async () => {
    server.use(
      ...baseHandlers(),
      http.get('/api/symbols', () => HttpResponse.json(env([BTC_BINANCE]))),
      http.get('/api/symbols/:symbol', async () => {
        await new Promise(() => {});
        return HttpResponse.json(env({}));
      }),
      bookHandler(),
      echoPreviewHandler({ overrides: { qty: '0.0015' } }),
    );
    renderWithClient(<SingleTicket />);

    await pickBinanceBtc();
    await marketMode();
    await userEvent.type(screen.getByLabelText('Size'), '100');

    await screen.findByText('Loading…');
    await new Promise((r) => setTimeout(r, 250));
    expect(screen.getByRole('button', { name: 'Execute now' })).toBeDisabled();
  });

  it('Market preview shows the tentative avg fill and the partial-depth warning', async () => {
    server.use(
      ...baseHandlers(),
      ...btcSymbolHandlers(),
      bookHandler(),
      http.post('/api/preview', async ({ request }) => {
        const { actions } = (await request.json()) as { actions: ActionInput[] };
        return HttpResponse.json(
          env<PreviewResponse>({
            twapDefault: null,
            previews: [
              previewFor(actions[0], {
                qty: '0.0015',
                estNotional: 97.51,
                refPrice: { value: 65000, source: 'mark' },
                fillEstimate: {
                  qty: '0.0015',
                  avgPrice: 65010.5,
                  worstPrice: 65022,
                  midPrice: 65000,
                  slippagePct: 0.016,
                  source: 'venue-orderbook',
                  confidence: 'high',
                  venue: 'BINANCE',
                  partialDepth: true,
                },
                fees: {
                  makerRate: 0.0002,
                  takerRate: 0.0005,
                  specialOverride: false,
                  quote: 'USDT',
                  est: { taker: 0.0488 },
                },
              }),
            ],
          }),
        );
      }),
    );
    renderWithClient(<SingleTicket />);

    await pickBinanceBtc();
    await marketMode();
    await userEvent.type(screen.getByLabelText('Size'), '100');

    const price = await screen.findByText(/^65,010\.50/);
    expect(price.closest('.justify-between')?.textContent).toMatch(/^Est\. price65,010\.50 \(0\.016%\)$/);
    // The walk ran past the book: the avg price is partly a guess, and must say so.
    expect(screen.getByText(/thin book/)).toBeInTheDocument();
    expect(screen.getByText('≈ 0.05 USDT')).toBeInTheDocument();
    expect(screen.getByText('Taker')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Execute now' })).toBeEnabled();
  });

  it('a refused Market order shows the refusal alone, not the thin-book line too', async () => {
    server.use(
      ...baseHandlers(),
      ...btcSymbolHandlers(),
      bookHandler(),
      echoPreviewHandler({
        overrides: {
          fillEstimate: { qty: '0.0015', avgPrice: 65010.5, worstPrice: 65022, midPrice: 65000, slippagePct: 0.016, source: 'venue-orderbook', confidence: 'high', venue: 'BINANCE', partialDepth: true },
          violations: [{ code: 'below-min-notional', message: 'notional 5.00 below venue min 10' }],
        },
      }),
    );
    renderWithClient(<SingleTicket />);
    await pickBinanceBtc();
    await marketMode();
    await userEvent.type(screen.getByLabelText('Size'), '100');
    expect(await screen.findByText(/below venue min 10/)).toBeInTheDocument();
    expect(screen.queryByText(/thin book/)).toBeNull();
  });

  it('another coin with no venue yet does not show the last coin price', async () => {
    server.use(...baseHandlers(), ...symbolHandlers([BTC_BINANCE, ETH_GATE]), bookHandler());
    renderWithClient(<SingleTicket />);
    await pickBinanceBtc();
    expect(await screen.findByText('BTC $64,999.95')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'ETH' }));
    expect(screen.queryByText(/^(BTC|ETH) \$/)).toBeNull();
  });

  it('does not keep an action enabled off a stale preview while a size edit is estimating', async () => {
    server.use(
      ...baseHandlers(),
      ...btcSymbolHandlers(),
      bookHandler(),
      echoPreviewHandler({ overrides: { qty: '0.0015' } }),
    );
    renderWithClient(<SingleTicket />);

    await pickBinanceBtc();
    await userEvent.type(screen.getByLabelText('Size'), '100');
    const exec = screen.getByRole('button', { name: 'Execute now' });
    await waitFor(() => expect(exec).toBeEnabled());

    await userEvent.type(screen.getByLabelText('Size'), '00');
    expect(exec).toBeDisabled();
    await waitFor(() => expect(exec).toBeEnabled());
  });

  it('Limit is always post-only: the fee estimate is maker-only from the start', async () => {
    server.use(
      ...baseHandlers(),
      ...btcSymbolHandlers(),
      bookHandler(),
      http.post('/api/preview', async ({ request }) => {
        const { actions } = (await request.json()) as { actions: ActionInput[] };
        const a = actions[0];
        const poc = a.kind === 'open-limit' && a.tif === 'POC';
        return HttpResponse.json(
          env<PreviewResponse>({
            twapDefault: null,
            previews: [
              previewFor(a, {
                type: 'LIMIT',
                tif: poc ? 'POC' : 'GTC',
                price: a.kind === 'open-limit' ? a.price : undefined,
                qty: '0.0015',
                fees: {
                  makerRate: 0.0002,
                  takerRate: 0.0005,
                  specialOverride: false,
                  quote: 'USDT',
                  est: poc ? { maker: 0.0195 } : { maker: 0.0195, taker: 0.0488 },
                },
              }),
            ],
          }),
        );
      }),
    );
    renderWithClient(<SingleTicket />);

    await pickBinanceBtc();
    await userEvent.type(screen.getByLabelText('Size'), '100');

    expect(await screen.findByText('≈ 0.02 USDT')).toBeInTheDocument();
    // The leg table's maker chip is gone: the fee row's sub is the one Maker.
    expect(screen.getAllByText('Maker')).toHaveLength(1);
    expect(screen.queryByText(/maker–taker/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Limit orders are post-only/)).toBeInTheDocument();
  });

  it('snaps a typed resting BUY price DOWN and a SELL price UP (Hyperliquid)', async () => {
    const calls: ActionInput[][] = [];
    server.use(...baseHandlers(), ...btcSymbolHandlers(), bookHandler(61_717, 61_718), echoPreviewHandler({ calls }));
    renderWithClient(<SingleTicket />);

    await pickHyperliquidBtc();
    await userEvent.type(screen.getByLabelText('Size'), '100');
    await userEvent.clear(screen.getByLabelText('Limit price'));
    await userEvent.type(screen.getByLabelText('Limit price'), '61717.6');
    await waitFor(() => expect(calls.at(-1)?.[0]).toMatchObject({ kind: 'open-limit', price: '61717' }));

    await userEvent.click(screen.getByRole('radio', { name: 'Short' }));
    await waitFor(() => expect(calls.at(-1)?.[0]).toMatchObject({ kind: 'open-limit', side: 'SELL', price: '61718' }));
  });

  it('a Limit price that follows the book rests at the best bid for Long and the best ask for Short', async () => {
    const calls: ActionInput[][] = [];
    server.use(...baseHandlers(), ...btcSymbolHandlers(), bookHandler(), echoPreviewHandler({ calls }));
    renderWithClient(<SingleTicket />);

    await pickBinanceBtc();
    await userEvent.type(screen.getByLabelText('Size'), '100');
    await waitFor(() => expect(calls.at(-1)?.[0]).toMatchObject({ kind: 'open-limit', side: 'BUY', price: '64999.9' }));

    await userEvent.click(screen.getByRole('radio', { name: 'Short' }));
    await waitFor(() => expect(calls.at(-1)?.[0]).toMatchObject({ kind: 'open-limit', side: 'SELL', price: '65000' }));
  });
});

describe('no Review card on a single order', () => {
  it('hovering Execute does not open a Review card', async () => {
    server.use(...baseHandlers(), ...btcSymbolHandlers(), bookHandler(), echoPreviewHandler());
    renderWithClient(<SingleTicket />);
    await pickBinanceBtc();
    await userEvent.type(screen.getByPlaceholderText(/Size \(BTC\)/), '0.01');

    const execute = await screen.findByRole('button', { name: /Execute now/ });
    await userEvent.hover(execute);

    await waitFor(() => expect(screen.queryByText('Review')).toBeNull());
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(await screen.findByText('Est. fee')).toBeInTheDocument();
  });
});

describe('SingleTicket: the Summary list', () => {
  const fees = { makerRate: 0.0002, takerRate: 0.0005, specialOverride: false, quote: 'USDT', est: { maker: 13.84, taker: 34.6 } };
  const valueOf = (region: HTMLElement, label: string): string =>
    (within(region).getByText(label).closest('.justify-between')?.lastElementChild?.textContent ?? '').trim();

  it('limit: the Estimate card heads with margin required over what is free, then order value, the maker fee and leverage; no leg table', async () => {
    server.use(...baseHandlers(), ...btcSymbolHandlers(), bookHandler(), echoPreviewHandler({ overrides: { fees, qty: '1.5' } }));
    renderWithClient(<SingleTicket />);
    await pickBinanceBtc();
    await userEvent.type(screen.getByPlaceholderText(/Size \(BTC\)/), '1.5');

    expect(await screen.findByText('≈ 13.84 USDT')).toBeInTheDocument();
    const summary = screen.getByRole('region', { name: 'Summary' });
    expect(valueOf(summary, 'Order value')).toBe('$125.00');
    expect(valueOf(summary, 'Est. fee')).toBe('≈ 13.84 USDT');
    expect(within(summary).getByText('Maker')).toBeInTheDocument();
    expect(within(summary).getByText('Margin required')).toBeInTheDocument();
    // The headline's line under it: what is free.
    expect(within(summary).getByText('$4,200.00 available')).toBeInTheDocument();
    expect(within(summary).getByText('Leverage')).toBeInTheDocument();
    // Sized in the coin, the size row would repeat the box; a limit has no fill estimate.
    expect(within(summary).queryByText('Size')).toBeNull();
    expect(within(summary).queryByText('Est. price')).toBeNull();
    expect(within(summary).queryByRole('table')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Cost' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'After' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Can it fund?' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Book' })).toBeNull();
    expect(document.querySelector('[data-price-graph]')).toBeNull();
  });

  it('an order that can fund shows its margin plain and no short-margin notice', async () => {
    server.use(...baseHandlers(), ...btcSymbolHandlers(), bookHandler(), echoPreviewHandler({ overrides: { fees, qty: '0.01', leverage: { requested: 10, max: 10 } } }));
    renderWithClient(<SingleTicket />);
    await pickBinanceBtc();
    await userEvent.type(screen.getByPlaceholderText(/Size \(BTC\)/), '0.01');

    const summary = await screen.findByRole('region', { name: 'Summary' });
    await waitFor(() => expect(valueOf(summary, 'Margin required')).toBe('$12.50'), { timeout: 4000 });
    expect(within(summary).getByText('$12.50').className).not.toContain('text-guava');
    expect(within(summary).getByText(/Available margin/)).toHaveTextContent('Available margin $4,200.00→$4,186.75');
    expect(screen.queryByText(/Not enough margin: needs/)).toBeNull();
  });

  it('an order that cannot fund shows its margin red and says what it needs with buffer', async () => {
    server.use(
      ...baseHandlers(),
      ...btcSymbolHandlers(),
      bookHandler(),
      echoPreviewHandler({ overrides: { fees, qty: '1.5', estNotional: 100_000, leverage: { requested: 10, max: 10 } } }),
    );
    renderWithClient(<SingleTicket />);
    await pickBinanceBtc();
    await userEvent.type(screen.getByPlaceholderText(/Size \(BTC\)/), '1.5');

    const summary = await screen.findByRole('region', { name: 'Summary' });
    await waitFor(() => expect(valueOf(summary, 'Margin required')).toBe('$10,000.00'), { timeout: 4000 });
    expect(within(summary).getByText('$10,000.00').className).toContain('text-guava');
    expect(within(summary).getByText(/^Not enough margin: needs \$[\d,.]+ with buffer\.$/)).toBeInTheDocument();
  });

  it('sized in USDT, the list adds the coin size', async () => {
    server.use(...baseHandlers(), ...btcSymbolHandlers(), bookHandler(), echoPreviewHandler({ overrides: { fees, qty: '0.0015' } }));
    renderWithClient(<SingleTicket />);
    await pickBinanceBtc();
    await userEvent.click(screen.getByRole('radio', { name: 'USDT' }));
    await userEvent.type(screen.getByLabelText('Size'), '100');

    const summary = await screen.findByRole('region', { name: 'Summary' });
    await waitFor(() => expect(valueOf(summary, 'Size')).toBe('0.0015 BTC'));
  });

  it('market: the fee is taker', async () => {
    server.use(...baseHandlers(), ...btcSymbolHandlers(), bookHandler(), echoPreviewHandler({ overrides: { fees, qty: '1.5' } }));
    renderWithClient(<SingleTicket />);
    await pickBinanceBtc();
    await marketMode();
    await userEvent.type(screen.getByPlaceholderText(/Size \(BTC\)/), '1.5');

    expect(await screen.findByText('≈ 34.60 USDT')).toBeInTheDocument();
    const summary = screen.getByRole('region', { name: 'Summary' });
    expect(within(summary).getByText('Taker')).toBeInTheDocument();
    expect(within(summary).queryByText('Maker')).toBeNull();
  });
});

describe('SingleTicket: the size unit follows the coin', () => {
  it('defaults BTC to the coin, and the toggle still wins', async () => {
    server.use(...baseHandlers(), ...btcSymbolHandlers(), bookHandler(), echoPreviewHandler());
    renderWithClient(<SingleTicket />);
    await pickBinanceBtc();

    expect(await screen.findByPlaceholderText(/Size \(BTC\)/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'USDT' }));
    expect(screen.getByPlaceholderText(/Notional/)).toBeInTheDocument();
  });
});

describe('SingleTicket: the max size', () => {
  it('stops at the largest position CrossEx takes, even when margin allows more', async () => {
    server.use(
      http.get('/api/symbols/:symbol', () =>
        HttpResponse.json(env({ ...BTC_HYPERLIQUID, leverageMax: 50, positionMaxUsd: 100_000 })),
      ),
      ...baseHandlers(),
      ...btcSymbolHandlers(),
      bookHandler(),
      echoPreviewHandler(),
    );
    renderWithClient(<SingleTicket />);
    await pickHyperliquidBtc();

    expect(screen.getByRole('button', { name: /^Max / })).toHaveTextContent('Max $100,000');
  });
});

describe('SingleTicket with TWAP', () => {
  function setup(bodies: Array<{ actions: ActionInput[]; twap?: unknown }> = [], deals: DealRequest[] = []) {
    server.use(...baseHandlers(), ...btcSymbolHandlers(), bookHandler(), twapPreviewHandler(bodies), dealHandler(deals));
    renderWithClient(<SingleTicket />);
  }

  it('before a coin is picked, the venue picker is off and asks for a coin', async () => {
    setup();
    expect(await screen.findByText('Pick a coin to see its venues')).toBeInTheDocument();
    expect(screen.getByLabelText('Long venue')).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'BTC' }));
    await waitFor(() => expect(screen.getByLabelText('Long venue')).toBeEnabled());
  });

  it('built from pair ticket parts', async () => {
    setup();
    await pickBinanceBtc();

    expect(screen.getByRole('radio', { name: 'Long' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Short' })).toBeInTheDocument();
    expect(screen.getByText('LONG')).toBeInTheDocument();
    expect(screen.getByLabelText('Long venue')).toBeInTheDocument();
    expect(screen.getByLabelText('Size')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Limit' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Market' })).toBeInTheDocument();
    expect(screen.getByLabelText('Limit price')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Size'), '100');
    const summary = await screen.findByRole('region', { name: 'Summary' });
    expect(await within(summary).findByText('Est. fee')).toBeInTheDocument();
  });

  it('long short with no buy sell', async () => {
    setup();
    await pickBinanceBtc();

    expect(screen.queryByRole('radio', { name: 'Buy' })).toBeNull();
    expect(screen.queryByRole('radio', { name: 'Sell' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Mark/ })).toBeNull();
    await userEvent.click(screen.getByRole('radio', { name: 'Short' }));
    expect(screen.getByText('SHORT')).toBeInTheDocument();
  });

  it('twap switch only on limit', async () => {
    setup();
    await pickBinanceBtc();
    expect(screen.getByRole('switch', { name: 'TWAP' })).toBeInTheDocument();

    await marketMode();
    expect(screen.queryByRole('switch', { name: 'TWAP' })).toBeNull();

    await userEvent.click(screen.getByRole('radio', { name: 'Limit' }));
    expect(screen.getByRole('switch', { name: 'TWAP' })).toBeInTheDocument();
  });

  it('twap off keeps post-only limit', async () => {
    const deals: DealRequest[] = [];
    setup([], deals);
    await pickBinanceBtc();
    await userEvent.type(screen.getByLabelText('Size'), '100');

    await holdExecute('Execute now');
    await waitFor(() => expect(deals).toHaveLength(1), { timeout: 4_000 });

    expect(deals[0]).toMatchObject({ execution: 'maker', price: '64999.9', pricePolicy: 'fixed' });
    expect(deals[0]).not.toHaveProperty('timeoutSec');
  });

  it('no order settings with twap off', async () => {
    setup();
    await pickBinanceBtc();

    expect(screen.queryByText('Order settings')).toBeNull();
  });

  it('twap on hides the price and leaves Market pickable', async () => {
    setup();
    await pickBinanceBtc();
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));

    expect(screen.getByRole('radio', { name: 'Limit' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'Market' })).toBeEnabled();
    expect(screen.queryByLabelText('Limit price')).toBeNull();
  });

  it('a price typed before TWAP went on is not sent with the TWAP', async () => {
    const bodies: Array<{ actions: ActionInput[]; twap?: unknown }> = [];
    setup(bodies);
    await pickBinanceBtc();
    await userEvent.type(screen.getByLabelText('Size'), '100');
    await userEvent.clear(screen.getByLabelText('Limit price'));
    await userEvent.type(screen.getByLabelText('Limit price'), '50000');
    await waitFor(() => expect(bodies.at(-1)?.actions[0]).toMatchObject({ price: '50000' }));
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
    await waitFor(() => expect(bodies.at(-1)?.twap).toBeDefined());
    expect(bodies.at(-1)?.actions[0]).toMatchObject({ price: '64999.9' });
  });

  it('picking Market with TWAP on sends a market order and no TWAP', async () => {
    const bodies: Array<{ actions: ActionInput[]; twap?: unknown }> = [];
    setup(bodies);
    await pickBinanceBtc();
    await userEvent.type(screen.getByLabelText('Size'), '100');
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
    await waitFor(() => expect(bodies.some((b) => b.twap !== undefined)).toBe(true));

    await marketMode();
    expect(screen.queryByRole('switch', { name: 'TWAP' })).toBeNull();
    await waitFor(() => {
      const last = bodies[bodies.length - 1];
      expect(last.actions[0]?.kind).toBe('open-market');
      expect(last.twap).toBeUndefined();
    });
    expect(await screen.findByRole('button', { name: /Execute now/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Start TWAP/ })).toBeNull();
  });

  it('Order type sits above Reduce-only and Size', async () => {
    setup();
    await pickBinanceBtc();
    const type = screen.getByRole('radio', { name: 'Limit' });
    const reduce = screen.getByRole('checkbox', { name: 'Reduce-only' });
    const size = screen.getByLabelText('Size');
    expect(type.compareDocumentPosition(reduce) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(type.compareDocumentPosition(size) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('single fold row', async () => {
    const bodies: Array<{ actions: ActionInput[]; twap?: unknown }> = [];
    setup(bodies);
    await pickBinanceBtc();
    await userEvent.type(screen.getByLabelText('Size'), '100');
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
    setTwapDuration('30m');
    await userEvent.clear(screen.getByLabelText('Slices'));
    await userEvent.type(screen.getByLabelText('Slices'), '12');

    expect(await screen.findByText('Taker 2m · re-peg 0.05%')).toBeInTheDocument();
    expect(screen.getByText('Order settings')).toBeInTheDocument();
    await waitFor(() => expect(bodies.some((b) => b.twap !== undefined)).toBe(true));
  });

  it('unhedged note stays with twap', async () => {
    setup();
    await pickBinanceBtc();
    await userEvent.type(screen.getByLabelText('Size'), '100');
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));

    expect(await screen.findByRole('button', { name: /Start TWAP/ })).toBeInTheDocument();
    expect(screen.getByText('This leg is not hedged.')).toBeInTheDocument();
  });

  it('locked while a twap runs', async () => {
    server.use(
      ...twapHandler([
        {
          id: 'tw1',
          kind: 'twap',
          status: 'running',
          haltReason: null,
          createdAt: 0,
          updatedAt: 0,
          paused: false,
          child: null,
          twap: {
            slice: 3,
            of: 12,
            nextAt: null,
            durationSec: 3600,
            intervalSec: 300,
            startedAt: 0,
            carryQty: '0',
            behindQty: '0',
            makerLeg: 'a',
            repegBehindBp: 5,
            takerAfterSec: 240,
          },
        },
      ]),
      ...baseHandlers(),
      ...btcSymbolHandlers(),
      bookHandler(),
      echoPreviewHandler(),
    );
    renderWithClient(<SingleTicket />);
    await pickBinanceBtc();
    await userEvent.type(screen.getByLabelText('Size'), '100');

    expect(await screen.findByText('A TWAP is running. Plain orders and transfers wait until it ends; another TWAP may run on other markets.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Execute now' })).toBeNull();
  });
});

describe('SingleTicket TWAP under the venue minimum', () => {
  function zeroSizeHandler() {
    return http.post('/api/preview', async ({ request }) => {
      const { actions } = (await request.json()) as { actions: ActionInput[] };
      return HttpResponse.json(
        env<PreviewResponse>({
          twapDefault: null,
          previews: [
            previewFor(actions[0], {
              qty: '0',
              estNotional: 0,
              rule: { ...BTC_BINANCE, minSize: '0.001', lotSize: '0.001' },
              violations: [{ code: 'qty-invalid', message: 'size rounds down to zero' }],
            }),
          ],
          twap: { plan: null, refusal: null },
        }),
      );
    });
  }

  async function open() {
    server.use(...baseHandlers(), ...btcSymbolHandlers(), bookHandler(), zeroSizeHandler());
    renderWithClient(<SingleTicket />);
    await pickBinanceBtc();
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
    await userEvent.type(screen.getByLabelText('Size'), '1');
  }

  it('names the venue minimum a slice instead of rounds down to zero', async () => {
    await open();
    expect(await screen.findByText('Binance takes at least 0.001 BTC ($3) a slice.')).toBeInTheDocument();
    expect(screen.queryByText(/rounds down to zero/)).toBeNull();
  });

  it('keeps Start TWAP off with a reason on screen when the slice size rounds to zero', async () => {
    await open();
    await screen.findByText('Binance takes at least 0.001 BTC ($3) a slice.');
    expect(screen.queryByLabelText('Slice size')).toBeNull();
    expect(screen.queryByText(/a slice$/, { selector: 'span.num' })).toBeNull();
    expect(screen.getByRole('button', { name: /Start TWAP/ })).toBeDisabled();
  });

  it('never offers one deal while TWAP is on', async () => {
    await open();
    await screen.findByText('Binance takes at least 0.001 BTC ($3) a slice.');
    expect(screen.queryByText("Can't send as one deal. Send each leg on its own.")).toBeNull();
  });
});
