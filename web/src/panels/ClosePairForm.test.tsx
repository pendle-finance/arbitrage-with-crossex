/**
 * The pair-close form's slippage control.
 *
 * This path used to send NO `slippagePct` at all and expose no input, so the
 * user's setting was silently the 0.5% default — the setting was not
 * "respected" because it could not be expressed. The single-leg ClosePopover
 * always had the control; this is the two-leg surface catching up.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ActionInput, CrossexPosition, DealRequest, PreviewResponse } from '../api/types';
import { account, baseHandlers, ETH_GATE, previewFor, symbolHandlers } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { ClosePairForm } from './PerpOnlyBox';

beforeEach(() => server.use(...symbolHandlers([{ ...ETH_GATE, lotSize: '0.0001', minSize: '0.0001' }])));

const LEGS = [
  { symbol: 'BYBIT_FUTURE_HYPE_USDT', qty: 1.89, venue: 'BYBIT' },
  { symbol: 'HYPERLIQUID_FUTURE_HYPE_USDC', qty: 1.89, venue: 'HYPERLIQUID' },
];

/** Captures every previewed action so we can read the slippage actually sent. */
function previewSpy(seen: ActionInput[][]) {
  return http.post('/api/preview', async ({ request }) => {
    const { actions } = (await request.json()) as { actions: ActionInput[] };
    seen.push(actions);
    return HttpResponse.json(
      env<PreviewResponse>({
        makerLeg: { auto: 'a', why: 'fees' },
        previews: actions.map((a) =>
          previewFor(a, {
            side: 'SELL',
            type: 'LIMIT',
            tif: 'IOC',
            reduceOnly: true,
            qty: '1.89',
            price: '80',
            estNotional: 151,
            closing: { positionQty: '1.89', upnl: '1', mark: 80 },
          }),
        ),
      }),
    );
  });
}

describe('ClosePairForm — the slippage the user sets is the slippage sent', () => {
  it('sends the typed slippage on BOTH legs', async () => {
    const seen: ActionInput[][] = [];
    server.use(...baseHandlers(), previewSpy(seen));
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} />);

    await waitFor(() => expect(seen.length).toBeGreaterThan(0), { timeout: 4000 });
    // The default is stated, not implied.
    const slipOf = (as: ActionInput[]) =>
      as.map((a) => (a.kind === 'close-position' ? a.slippagePct : undefined));
    expect(slipOf(seen.at(-1)!)).toEqual([0.5, 0.5]);

    await pickMarket();
    await openSlippage();
    const slip = screen.getByLabelText('Market slippage');
    await userEvent.clear(slip);
    await userEvent.type(slip, '2');

    // Both legs, not just the one that carries the band.
    await waitFor(() => expect(slipOf(seen.at(-1)!)).toEqual([2, 2]), { timeout: 4000 });
  });

  it('stays executable when availableMargin is NEGATIVE', async () => {
    // Both legs are reduce-only and require 0; 0 must not "exceed" a negative available.
    const seen: ActionInput[][] = [];
    const posted: DealRequest[] = [];
    server.use(
      http.get('/api/account', () => HttpResponse.json(env({ ...account, availableMargin: '-3824.76' }))),
      ...baseHandlers(),
      previewSpy(seen),
      http.post('/api/deals', async ({ request }) => {
        posted.push((await request.json()) as DealRequest);
        return HttpResponse.json(env({ id: 'd-neg' }), { status: 202 });
      }),
    );
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} />);
    await pickMarket();

    await waitFor(() => expect(seen.length).toBeGreaterThan(0), { timeout: 4000 });
    const btn = screen.getByRole('button', { name: /Close both/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    expect(screen.queryByText(/exceeds available/)).toBeNull();

    // Enabled is not enough — asserting the payload proves it also clears `!mappable`.
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(posted).toHaveLength(1), { timeout: 4000 });
    expect(posted[0]).toMatchObject({
      a: { symbol: 'BYBIT_FUTURE_HYPE_USDT', reduceOnly: true },
      b: { symbol: 'HYPERLIQUID_FUTURE_HYPE_USDC', reduceOnly: true },
      qty: '1.89',
      execution: 'taker',
    });
  });

  it('refuses an out-of-range slippage instead of silently defaulting', async () => {
    const seen: ActionInput[][] = [];
    server.use(...baseHandlers(), previewSpy(seen));
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} />);
    await waitFor(() => expect(seen.length).toBeGreaterThan(0), { timeout: 4000 });

    await pickMarket();
    await openSlippage();
    const slip = screen.getByLabelText('Market slippage');
    await userEvent.clear(slip);
    await userEvent.type(slip, '50');

    expect(await screen.findByText('Slippage must be above 0% and at most 10%.')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Close both/ })).toBeDisabled(),
    );
  });

});

describe('ClosePairForm — one size, both legs, never a naked remainder', () => {
  it('names a qty on the LARGER leg when the typed size is only part of it', async () => {
    const seen: ActionInput[][] = [];
    server.use(...baseHandlers(), previewSpy(seen));
    renderWithClient(
      <ClosePairForm
        base="HYPE"
        legs={[
          { symbol: 'BYBIT_FUTURE_HYPE_USDT', qty: 1.2, venue: 'BYBIT' },
          { symbol: 'HYPERLIQUID_FUTURE_HYPE_USDC', qty: 1.89, venue: 'HYPERLIQUID' },
        ]}
      />,
    );
    fireEvent.change(screen.getByLabelText('Close size, applied to both legs'), { target: { value: '1' } });
    await waitFor(() => expect(qtysOf(seen.at(-1))).toEqual(['1', '1']), { timeout: 4000 });
  });

  const RUNGS = [50, 5_000, 100_000, 1_000_000, 6_000_000];
  it.each(RUNGS)("S-CLOSE-01 close perps sends each row's size at every rung ($%i)", async (usd) => {
    const gate = usd / 2500;
    const hl = Number((gate * 1.0005).toPrecision(8));
    const seen: ActionInput[][] = [];
    server.use(...baseHandlers(), previewSpy(seen));
    const first = renderWithClient(
      <ClosePairForm
        base="ETH"
        legs={[
          { symbol: 'GATE_FUTURE_ETH_USDT', qty: gate, venue: 'GATE', partial: true },
          { symbol: 'HYPERLIQUID_FUTURE_ETH_USDT', qty: hl, venue: 'HYPERLIQUID', partial: true },
        ]}
      />,
    );
    await waitFor(() => expect(qtysOf(seen.at(-1))).toEqual([String(gate), String(gate)]), { timeout: 4000 });
    await pickMarket();
    await waitFor(() => expect(qtysOf(seen.at(-1))).toEqual([String(gate), String(hl)]), { timeout: 4000 });
    first.unmount();

    seen.length = 0;
    renderWithClient(
      <ClosePairForm
        base="ETH"
        legs={[
          { symbol: 'GATE_FUTURE_ETH_USDT', qty: gate, venue: 'GATE' },
          { symbol: 'HYPERLIQUID_FUTURE_ETH_USDT', qty: hl, venue: 'HYPERLIQUID' },
        ]}
      />,
    );
    await waitFor(() => expect(qtysOf(seen.at(-1))).toEqual([undefined, String(gate)]), { timeout: 4000 });
    await pickMarket();
    await waitFor(() => expect(qtysOf(seen.at(-1))).toEqual([undefined, undefined]), { timeout: 4000 });
  });
});

/** The close defaults to Limit + hedge; market-mode cases pick it first. */
async function pickMarket(): Promise<void> {
  await userEvent.click(await screen.findByRole('radio', { name: /^Market/ }));
}

async function openSlippage(): Promise<void> {
  await userEvent.click(await screen.findByTitle('Change max slippage'));
}

const qtysOf = (as: ActionInput[] | undefined) => as?.map((a) => (a.kind === 'close-position' ? a.qty : undefined));

describe('ClosePairForm — slippage is part of the close intent', () => {
  it('mints a NEW deal id when slippage changes after a lost response', async () => {
    /**
     * Mirrors PairTicket's size-unit regression: `slippagePct` rides the wire
     * and sets the close's price band, so it must be in the intentKey. Without
     * it, a lost-response confirm at 0.5% followed by an edit to 2% produced a
     * byte-identical key — the persisted deal id was resent, the server
     * deduped it into the ORIGINAL band, and the form showed the new one.
     */
    const dealCalls: DealRequest[] = [];
    server.use(
      ...baseHandlers(),
      previewSpy([]),
      http.post('/api/deals', async ({ request }) => {
        dealCalls.push((await request.json()) as DealRequest);
        return HttpResponse.json(
          { ok: false, error: { category: 'network', message: 'socket hang up', retryable: true } },
          { status: 500 },
        );
      }),
    );
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} />);

    const btn = await screen.findByRole('button', { name: /Close both/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(dealCalls).toHaveLength(1), { timeout: 2_000 });

    await userEvent.click(screen.getByRole('button', { name: /Maker settings/ }));
    await userEvent.click(screen.getByRole('radio', { name: '2%' }));

    const btn2 = screen.getByRole('button', { name: /Close both/ });
    await waitFor(() => expect(btn2).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn2);
    await waitFor(() => expect(dealCalls).toHaveLength(2), { timeout: 2_000 });

    // A different band is a different order ⇒ a different id, so the server
    // cannot dedupe the 2% close into the 0.5% one.
    expect(dealCalls[1].id).not.toBe(dealCalls[0].id);
  }, 15_000);
});

describe('ClosePairForm — the pair shrinks behind the form', () => {
  const SHARED = LEGS.map((l) => ({ ...l, partial: true }));

  function Shrinking() {
    const [legs, setLegs] = useState(SHARED);
    return (
      <>
        <button type="button" onClick={() => setLegs(SHARED.map((l) => ({ ...l, qty: 0.95 })))}>
          Shrink
        </button>
        <ClosePairForm base="HYPE" legs={legs} />
      </>
    );
  }

  it('after a lost response, the retry keeps the deal id and the size it was sent with', async () => {
    const seen: ActionInput[][] = [];
    const dealCalls: DealRequest[] = [];
    server.use(
      ...baseHandlers(),
      previewSpy(seen),
      http.post('/api/deals', async ({ request }) => {
        dealCalls.push((await request.json()) as DealRequest);
        return HttpResponse.json({ ok: false, error: { category: 'network', message: 'socket hang up', retryable: true } }, { status: 500 });
      }),
    );
    renderWithClient(<Shrinking />);
    const btn = await screen.findByRole('button', { name: /Close both/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(dealCalls).toHaveLength(1), { timeout: 2_000 });
    await userEvent.click(screen.getByRole('button', { name: 'Shrink' }));
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(dealCalls).toHaveLength(2), { timeout: 2_000 });
    expect(dealCalls[1].id).toBe(dealCalls[0].id);
    expect(qtysOf(seen.at(-1))).toEqual(['1.89', '1.89']);
  }, 15_000);

  it('after a send lands, the next close uses the new size', async () => {
    const seen: ActionInput[][] = [];
    server.use(
      ...baseHandlers(),
      previewSpy(seen),
      http.post('/api/deals', () => HttpResponse.json(env({ id: 'd-1' }), { status: 202 })),
    );
    renderWithClient(<Shrinking />);
    const btn = await screen.findByRole('button', { name: /Close both/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument(), { timeout: 4000 });
    await userEvent.click(screen.getByRole('button', { name: 'Shrink' }));
    await waitFor(() => expect(qtysOf(seen.at(-1))).toEqual(['0.95', '0.95']), { timeout: 4000 });
  }, 15_000);
});

describe('ClosePairForm — Limit + hedge close', () => {
  it('defaults to Limit + hedge and sends a reduce-only maker deal that keeps the slippage cap', async () => {
    const posted: DealRequest[] = [];
    server.use(
      ...baseHandlers(),
      previewSpy([]),
      http.post('/api/deals', async ({ request }) => {
        posted.push((await request.json()) as DealRequest);
        return HttpResponse.json(env({ id: 'd-maker' }), { status: 202 });
      }),
    );
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} />);

    expect(await screen.findByRole('radio', { name: /Limit \+ hedge/ })).toHaveAttribute('aria-checked', 'true');
    const btn = await screen.findByRole('button', { name: /Close both/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(posted).toHaveLength(1), { timeout: 4000 });
    expect(posted[0]).toMatchObject({
      a: { reduceOnly: true },
      b: { reduceOnly: true },
      qty: '1.89',
      execution: 'maker',
      pricePolicy: 'touch',
      price: '80',
      timeoutSec: 300,
      repegBehindBp: 5,
      makerLeg: 'a',
      clipBandPct: 0.5,
    });
    // $100k slices at $80 = 1,250 HYPE per order.
    expect(Number(posted[0].maxClip)).toBe(1250);
  });

  it('a refused maker close shows the error alone, not the market preview rows', async () => {
    server.use(
      ...baseHandlers(),
      previewSpy([]),
      http.post('/api/deals', () =>
        HttpResponse.json(
          { ok: false, error: { category: 'validation', message: 'You must accept the disclaimer before placing any order.', retryable: false } },
          { status: 403 },
        ),
      ),
    );
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} />);

    const btn = await screen.findByRole('button', { name: /Close both/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn);
    const card = await screen.findByRole('tooltip', {}, { timeout: 4000 });
    await waitFor(() => expect(card).toHaveTextContent('You must accept the disclaimer'));
    expect(card).not.toHaveTextContent('IOC at');
    expect(card).not.toHaveTextContent('Review');
  });

  it('a market close of the same size gets a different deal id than a maker close', async () => {
    const dealCalls: DealRequest[] = [];
    server.use(
      ...baseHandlers(),
      previewSpy([]),
      http.post('/api/deals', async ({ request }) => {
        dealCalls.push((await request.json()) as DealRequest);
        return HttpResponse.json(
          { ok: false, error: { category: 'network', message: 'socket hang up', retryable: true } },
          { status: 500 },
        );
      }),
    );
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} />);
    const btn = await screen.findByRole('button', { name: /Close both/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(dealCalls).toHaveLength(1), { timeout: 2_000 });

    await pickMarket();
    const btn2 = screen.getByRole('button', { name: /Close both/ });
    await waitFor(() => expect(btn2).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn2);
    await waitFor(() => expect(dealCalls).toHaveLength(2), { timeout: 2_000 });
    expect(dealCalls[0].execution).toBe('maker');
    expect(dealCalls[1].execution).toBe('taker');
    expect(dealCalls[1].id).not.toBe(dealCalls[0].id);
  }, 15_000);
});

describe('ClosePairForm: no After card, price PnL in the Cost card', () => {
  it('names the open Boros side, with its size, only when the caller says it stays unhedged', async () => {
    server.use(...baseHandlers(), previewSpy([]));
    const first = renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} />);
    const cost = await screen.findByRole('region', { name: 'Cost' });
    expect(within(cost).queryByText(/not hedged/)).toBeNull();
    expect(screen.queryByRole('region', { name: 'After' })).toBeNull();
    first.unmount();

    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} borosUnhedged={{ qty: 1.89, coin: 'HYPE' }} />);
    const cost2 = await screen.findByRole('region', { name: 'Cost' });
    const boros = within(cost2).getByText('1.89 HYPE fixed rate · not hedged');
    expect(boros).toHaveClass('text-amber-300');
  });

  it('a 25% close says only 25% of the Boros loses its hedge', async () => {
    server.use(...baseHandlers(), previewSpy([]));
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} borosUnhedged={{ qty: 1.89, coin: 'HYPE' }} />);
    const after = await screen.findByRole('region', { name: 'Cost' });
    expect(within(after).getByText('1.89 HYPE fixed rate · not hedged')).toBeInTheDocument();
    await userEvent.click(within(screen.getByRole('radiogroup', { name: 'Share shortcuts' })).getByRole('radio', { name: '25%' }));
    expect(await within(after).findByText('0.4725 HYPE fixed rate · not hedged', {}, { timeout: 4000 })).toBeInTheDocument();
    expect(within(after).queryByText('1.89 HYPE fixed rate · not hedged')).toBeNull();
  });

  it('a full close shows each leg going to 0 and the price PnL label lists each leg', async () => {
    server.use(...baseHandlers(), previewSpy([]));
    const live = new Map([
      ['BYBIT_FUTURE_HYPE_USDT', { symbol: 'BYBIT_FUTURE_HYPE_USDT', positionQty: '1.89', upnl: '-5' }],
      ['HYPERLIQUID_FUTURE_HYPE_USDC', { symbol: 'HYPERLIQUID_FUTURE_HYPE_USDC', positionQty: '-1.89', upnl: '2' }],
    ]) as unknown as Map<string, CrossexPosition>;
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} livePositions={live} />);
    const cost = await screen.findByRole('region', { name: 'Cost' });
    await waitFor(() => expect(within(cost).getAllByText('1.89 → 0 HYPE')).toHaveLength(2));
    expect(screen.queryByRole('region', { name: 'After' })).toBeNull();
    await userEvent.setup().hover(await within(cost).findByText('Realized price PnL'));
    const card = await screen.findByRole('tooltip');
    expect(card).toHaveTextContent('The price gain or loss on each leg, realized when it closes. Before fees.');
    expect(card).toHaveTextContent('Bybit LONG');
    expect(card).toHaveTextContent('Hyperliquid SHORT');
  });

  const liveOf = (held: number, longUpnl: number, shortUpnl: number) =>
    new Map([
      ['BYBIT_FUTURE_HYPE_USDT', { symbol: 'BYBIT_FUTURE_HYPE_USDT', positionQty: String(held), upnl: String(longUpnl) }],
      ['HYPERLIQUID_FUTURE_HYPE_USDC', { symbol: 'HYPERLIQUID_FUTURE_HYPE_USDC', positionQty: String(-held), upnl: String(shortUpnl) }],
    ]) as unknown as Map<string, CrossexPosition>;
  const bookedOf = (longUsd: number, shortUsd: number, shared = false) => ({
    sinceSec: 1_792_108_800,
    shared,
    bySymbol: { BYBIT_FUTURE_HYPE_USDT: longUsd, HYPERLIQUID_FUTURE_HYPE_USDC: shortUsd },
  });
  const pnlRow = async () => {
    const cost = await screen.findByRole('region', { name: 'Cost' });
    const label = await within(cost).findByText('Realized price PnL');
    return { cost, row: label.closest('.justify-between') as HTMLElement };
  };
  const ZERO = /[+-]?\$0\.00$/;

  it.each([
    ['$6M', 29_700, 226, 29_474, /Hyperliquid SHORT\s*\+?\$226\.00\s*Realized earlier\s*\+?\$29,474\.00/],
    ['$50', 50, 0.38, 49.62, /Hyperliquid SHORT\s*\+?\$0\.38\s*Realized earlier\s*\+?\$49\.62/],
  ])('a full close after a one-leg realize reads about $0 at %s size, with each leg and its earlier booking in the hover', async (_, loss, left, booked, hover) => {
    server.use(...baseHandlers(), previewSpy([]));
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} livePositions={liveOf(1.89, -loss, left)} bookedBefore={bookedOf(0, booked)} />);
    const { cost, row } = await pnlRow();
    await waitFor(() => expect(row).toHaveTextContent(ZERO));
    await userEvent.setup().hover(within(cost).getByText('Realized price PnL'));
    const card = await screen.findByRole('tooltip');
    expect(card).toHaveTextContent(/since the pair opened on 2026-10-16/);
    expect(card).toHaveTextContent(hover);
    expect(card.textContent?.match(/Realized earlier/g)).toHaveLength(1);
  });

  it.each([
    ['$6M', 29_700, 226, 29_474, /Realized earlier\s*\+?\$14,737\.00/],
    ['$50', 50, 0.38, 49.62, /Realized earlier\s*\+?\$24\.81/],
  ])('a half close after a one-leg realize also reads about $0 at %s size, with half the earlier booking', async (_, loss, left, booked, hover) => {
    server.use(...baseHandlers(), previewSpy([]));
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} livePositions={liveOf(3.78, -loss, left)} bookedBefore={bookedOf(0, booked)} />);
    const { cost, row } = await pnlRow();
    await waitFor(() => expect(row).toHaveTextContent(ZERO));
    await userEvent.setup().hover(within(cost).getByText('Realized price PnL'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(hover);
  });

  it('with no realize ever the line is the live uPnL sum, as before', async () => {
    server.use(...baseHandlers(), previewSpy([]));
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} livePositions={liveOf(1.89, -50_500, 21_000)} bookedBefore={bookedOf(0, 0)} />);
    const { cost, row } = await pnlRow();
    await waitFor(() => expect(row).toHaveTextContent('-$29,500.00'));
    await userEvent.setup().hover(within(cost).getByText('Realized price PnL'));
    expect(await screen.findByRole('tooltip')).not.toHaveTextContent('Realized earlier');
  });

  it('adds what both legs booked earlier, each under its own leg', async () => {
    server.use(...baseHandlers(), previewSpy([]));
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} livePositions={liveOf(1.89, -19_700, 24_700)} bookedBefore={bookedOf(-10_000, 5_000)} />);
    const { cost, row } = await pnlRow();
    await waitFor(() => expect(row).toHaveTextContent(ZERO));
    await userEvent.setup().hover(within(cost).getByText('Realized price PnL'));
    const card = await screen.findByRole('tooltip');
    expect(card).toHaveTextContent(/Bybit LONG\s*-\$19,700\.00\s*Realized earlier\s*-\$10,000\.00/);
    expect(card).toHaveTextContent(/Hyperliquid SHORT\s*\+?\$24,700\.00\s*Realized earlier\s*\+?\$5,000\.00/);
  });

  it('shows no figure while the earlier closes load, so a one-leg loss never flashes', async () => {
    server.use(...baseHandlers(), previewSpy([]));
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} livePositions={liveOf(1.89, -29_700, 226)} bookedBefore="pending" />);
    const { row } = await pnlRow();
    await new Promise((r) => setTimeout(r, 300));
    expect(row).toHaveTextContent(/—$/);
    expect(row).not.toHaveTextContent('29,474');
  });

  it('a price loss sits above Total cost with a minus sign in red, not summed into the cost', async () => {
    server.use(...baseHandlers(), previewSpy([]));
    const live = new Map([
      ['BYBIT_FUTURE_HYPE_USDT', { symbol: 'BYBIT_FUTURE_HYPE_USDT', positionQty: '1.89', upnl: '-50500' }],
      ['HYPERLIQUID_FUTURE_HYPE_USDC', { symbol: 'HYPERLIQUID_FUTURE_HYPE_USDC', positionQty: '-1.89', upnl: '21000' }],
    ]) as unknown as Map<string, CrossexPosition>;
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} livePositions={live} />);
    const cost = await screen.findByRole('region', { name: 'Cost' });
    const loss = await within(cost).findByText('-$29,500.00');
    expect(loss).toHaveClass('text-rose-400');
    const pnlLabel = within(cost).getByText('Realized price PnL');
    const total = within(cost).getByText('Total cost');
    expect(pnlLabel.compareDocumentPosition(total) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect((total.closest('.justify-between') as HTMLElement).textContent).not.toContain('29,500');
  });

  it('says on this perp when the earlier closes are shared with another pair', async () => {
    server.use(...baseHandlers(), previewSpy([]));
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} livePositions={liveOf(1.89, -50_500, 21_000)} bookedBefore={bookedOf(0, 29_530, true)} />);
    const { cost } = await pnlRow();
    await userEvent.setup().hover(within(cost).getByText('Realized price PnL'));
    const card = await screen.findByRole('tooltip');
    expect(card).toHaveTextContent(/Realized earlier on this perp\s*\+?\$29,530\.00/);
  });

  it('keeps the Close both hold off when the pair is already closed', async () => {
    server.use(...baseHandlers(), previewSpy([]));
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} closed />);
    const btn = await screen.findByRole('button', { name: /Close both/ });
    await new Promise((r) => setTimeout(r, 300));
    expect(btn).toBeDisabled();
  });

  it('a partial size shows what stays open on each leg', async () => {
    server.use(
      ...baseHandlers(),
      http.post('/api/preview', async ({ request }) => {
        const { actions } = (await request.json()) as { actions: ActionInput[] };
        return HttpResponse.json(
          env<PreviewResponse>({
            makerLeg: { auto: 'a', why: 'fees' },
            previews: actions.map((a) =>
              previewFor(a, { side: 'SELL', reduceOnly: true, qty: ('qty' in a && a.qty) || '1.89', price: '80' }),
            ),
          }),
        );
      }),
    );
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} />);
    fireEvent.change(screen.getByLabelText('Close size, applied to both legs'), { target: { value: '1' } });
    const cost = await screen.findByRole('region', { name: 'Cost' });
    await waitFor(() => expect(within(cost).getAllByText(/^1\.89 → 0\.89 HYPE$/)).toHaveLength(2), { timeout: 4000 });
    expect(screen.queryByText(/rounds down to its lot size/)).toBeNull();
  });
});

describe('ClosePairForm: the maker leg comes from the preview', () => {
  it('a manual pick of the second leg rests that leg', async () => {
    const posted: DealRequest[] = [];
    server.use(
      ...baseHandlers(),
      previewSpy([]),
      http.post('/api/deals', async ({ request }) => {
        posted.push((await request.json()) as DealRequest);
        return HttpResponse.json(env({ id: 'd-b' }), { status: 202 });
      }),
    );
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} />);
    await userEvent.click(await screen.findByRole('button', { name: /Maker settings/ }));
    await userEvent.click(screen.getByRole('radio', { name: /Hyperliquid/ }));
    const btn = await screen.findByRole('button', { name: /Close both/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(posted).toHaveLength(1), { timeout: 4000 });
    expect(posted[0]).toMatchObject({ makerLeg: 'b', execution: 'maker' });
  });

  it('no maker leg in the preview keeps the maker close disabled', async () => {
    server.use(
      ...baseHandlers(),
      http.post('/api/preview', async ({ request }) => {
        const { actions } = (await request.json()) as { actions: ActionInput[] };
        return HttpResponse.json(
          env<PreviewResponse>({
            makerLeg: null,
            previews: actions.map((a) => previewFor(a, { side: 'SELL', reduceOnly: true, qty: '1.89', price: '80' })),
          }),
        );
      }),
    );
    renderWithClient(<ClosePairForm base="HYPE" legs={LEGS} />);
    const btn = await screen.findByRole('button', { name: /Close both/ });
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(btn).toBeDisabled();
  });
});
