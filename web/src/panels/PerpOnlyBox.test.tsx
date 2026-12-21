import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ActionInput, DealRequest, PreviewResponse, SymbolRule, TwapStartBody } from '../api/types';
import { baseHandlers, ETH_GATE, previewFor, symbolHandlers, TWAP_OFF } from '../test/fixtures';
import { env, server } from '../test/server';
import { resultRow } from '../test/resultGrid';
import { renderWithClient } from '../test/utils';
import { ClosePairForm } from './PerpOnlyBox';

const LEGS = [
  { symbol: 'GATE_FUTURE_ETH_USDT', qty: 120, venue: 'GATE' },
  { symbol: 'HYPERLIQUID_FUTURE_ETH_USDT', qty: 120, venue: 'HYPERLIQUID' },
];

const PLAN = { slices: 12, sliceQty: '10', lastQty: '10', intervalSec: 300, durationSec: 3_600, takerAfterSec: 240 };

const FEES = { makerRate: 0.0002, takerRate: 0.0005, specialOverride: false, quote: 'USDT', est: { taker: 51.9 } };

function previewHandler(bodies: Array<{ twap?: unknown }> = [], fees?: typeof FEES) {
  return http.post('/api/preview', async ({ request }) => {
    const body = (await request.json()) as { actions: ActionInput[]; twap?: unknown };
    bodies.push(body);
    return HttpResponse.json(
      env<PreviewResponse>({
        makerLeg: { auto: 'a', why: 'fees' },
        priceImpact: { whole: 12, sliced: 3, slicedLegs: [3] }, twapDefault: TWAP_OFF,
        twap: { plan: PLAN, refusal: null },
        previews: body.actions.map((a) =>
          previewFor(a, {
            side: 'SELL',
            type: 'LIMIT',
            tif: 'IOC',
            reduceOnly: true,
            qty: '120',
            price: '1730',
            estNotional: 207_600,
            closing: { positionQty: '120', upnl: '590', mark: 1730 },
            ...(fees ? { fees } : {}),
          }),
        ),
      }),
    );
  });
}

function renderPlain() {
  return renderWithClient(<ClosePairForm base="ETH" legs={LEGS} allowTwap />);
}

async function twapOn() {
  await userEvent.click(await screen.findByRole('switch', { name: 'TWAP' }));
}

const ruleOf = (symbol: string, lotSize: string): SymbolRule => ({
  ...ETH_GATE,
  symbol,
  exchange: symbol.split('_')[0],
  base: symbol.split('_')[2],
  lotSize,
  minSize: lotSize,
});

const RULES = [
  ruleOf('GATE_FUTURE_ETH_USDT', '0.001'),
  ruleOf('HYPERLIQUID_FUTURE_ETH_USDT', '0.0001'),
  ruleOf('GATE_FUTURE_BTC_USDT', '0.0001'),
  ruleOf('HYPERLIQUID_FUTURE_BTC_USDT', '0.00001'),
];

function heldPreviewHandler(held: Record<string, string>, bodies: Array<{ actions: ActionInput[]; twap?: unknown }> = []) {
  return http.post('/api/preview', async ({ request }) => {
    const body = (await request.json()) as { actions: ActionInput[]; twap?: unknown };
    bodies.push(body);
    const previews = body.actions.map((a) =>
      previewFor(a, {
        side: a.symbol.startsWith('GATE') ? 'SELL' : 'BUY',
        qty: ('qty' in a && a.qty) || held[a.symbol],
        closing: { positionQty: held[a.symbol], upnl: '0', mark: 2000 },
      }),
    );
    const sameQty = previews.every((p) => Number(p.qty) === Number(previews[0].qty));
    return HttpResponse.json(
      env<PreviewResponse>({
        previews,
        makerLeg: { auto: 'a', why: 'fees' },
        priceImpact: { whole: 12, sliced: 3, slicedLegs: [3] }, twapDefault: TWAP_OFF,
        twap: body.twap !== undefined && sameQty ? { plan: PLAN, refusal: null } : null,
      }),
    );
  });
}

async function afterCard(): Promise<HTMLElement> {
  return screen.findByRole('region', { name: 'Summary' });
}

/** Opens the summary's "Leg details" fold, where the leg table and each leg's size after live. */
async function legDetails(): Promise<HTMLElement> {
  const cost = await afterCard();
  const fold = await within(cost).findByRole('button', { name: 'Leg details' });
  if (fold.getAttribute('aria-expanded') !== 'true') await userEvent.click(fold);
  return cost;
}

/** The Est. PnL row: the close's result, always shown once the summary renders. */
async function pnlTile(): Promise<HTMLElement> {
  return within(await afterCard()).findByRole('row', { name: /^Est\. PnL/ });
}

async function afterRow(qty: string): Promise<string> {
  const tail = new RegExp(`^(.* → )?${qty.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  const cell = await within(await legDetails()).findByText(tail, {}, { timeout: 4000 });
  return cell.parentElement?.textContent ?? '';
}

describe('ClosePairForm, close perps with TWAP and unequal legs', () => {
  beforeEach(() => server.use(...baseHandlers(), ...symbolHandlers(RULES)));

  const btcLegs = (gate: number, hl: number) => [
    { symbol: 'GATE_FUTURE_BTC_USDT', qty: gate, venue: 'GATE' },
    { symbol: 'HYPERLIQUID_FUTURE_BTC_USDT', qty: hl, venue: 'HYPERLIQUID' },
  ];

  it.each(['maker', 'taker'])('starts a guarded %s close for the full matched size with TWAP off', async (execution) => {
    const starts: Array<{ deal: DealRequest; maxCloseSpread: number }> = [];
    const previews: Array<{ actions: ActionInput[]; twap?: unknown }> = [];
    server.use(
      heldPreviewHandler({ GATE_FUTURE_BTC_USDT: '4.4', HYPERLIQUID_FUTURE_BTC_USDT: '4.03' }, previews),
      http.post('/api/twap/close-once', async ({ request }) => {
        starts.push((await request.json()) as typeof starts[number]);
        return HttpResponse.json(env({ id: 'job-1' }), { status: 202 });
      }),
    );
    renderWithClient(<ClosePairForm base="BTC" legs={btcLegs(4.4, 4.03)} allowTwap />);
    if (execution === 'taker') await userEvent.click(await screen.findByRole('radio', { name: /^Taker \+ taker/ }));
    await userEvent.click(await screen.findByRole('button', { name: /Order settings/ }));
    const input = screen.getByRole('textbox', { name: 'Max close spread' });
    fireEvent.change(input, { target: { value: '0.10%' } });
    expect(screen.getByRole('button', { name: /Close at spread limit/ })).toBeDisabled();
    fireEvent.change(input, { target: { value: '0' } });
    const btn = screen.getByRole('button', { name: /Close at spread limit/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    expect(await afterRow('0.37 BTC')).toMatch(/^LONGGate/);
    expect(previews.every((preview) => !preview.twap)).toBe(true);
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(starts).toHaveLength(1), { timeout: 4000 });
    expect(starts[0]).toMatchObject({ maxCloseSpread: 0, deal: { execution, qty: '4.03', a: { reduceOnly: true }, b: { reduceOnly: true } } });
    expect(starts[0]).not.toHaveProperty('slices');
  });

  it('checks a custom spread before starting a guarded close', async () => {
    const bodies: Array<{ actions: ActionInput[]; twap?: unknown }> = [];
    const starts: TwapStartBody[] = [];
    server.use(
      heldPreviewHandler({ GATE_FUTURE_BTC_USDT: '4.4', HYPERLIQUID_FUTURE_BTC_USDT: '4.03' }, bodies),
      http.post('/api/twap/close-spread', async ({ request }) => {
        starts.push((await request.json()) as TwapStartBody);
        return HttpResponse.json(env({ id: 'job-1' }), { status: 202 });
      }),
    );
    renderWithClient(<ClosePairForm base="BTC" legs={btcLegs(4.4, 4.03)} allowTwap />);
    await twapOn();
    expect(await afterRow('0.37 BTC')).toMatch(/^LONGGate/);
    const btn = await screen.findByRole('button', { name: /Start TWAP close/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    await userEvent.click(screen.getByRole('button', { name: /Order settings/ }));
    const input = screen.getByRole('textbox', { name: 'Max close spread' });
    expect(input).toHaveValue('');
    fireEvent.change(input, { target: { value: '0.1%' } });
    expect(btn).toBeDisabled();
    fireEvent.change(input, { target: { value: '0.1' } });
    expect(btn).toBeEnabled();
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(starts).toHaveLength(1), { timeout: 4000 });
    expect(starts[0].maxCloseSpread).toBe(0.1);
  });

  it('plans the matched size on both legs, names the rest and arms the hold', async () => {
    const bodies: Array<{ actions: ActionInput[]; twap?: unknown }> = [];
    const starts: TwapStartBody[] = [];
    server.use(
      heldPreviewHandler({ GATE_FUTURE_BTC_USDT: '4.4', HYPERLIQUID_FUTURE_BTC_USDT: '4.03' }, bodies),
      http.post('/api/twap', async ({ request }) => {
        starts.push((await request.json()) as TwapStartBody);
        return HttpResponse.json(env({ id: 'job-1' }), { status: 202 });
      }),
    );
    renderWithClient(<ClosePairForm base="BTC" legs={btcLegs(4.4, 4.03)} allowTwap />);
    await twapOn();
    expect(await afterRow('0.37 BTC')).toMatch(/^LONGGate/);
    const btn = await screen.findByRole('button', { name: /Start TWAP close/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    const last = bodies[bodies.length - 1];
    expect(last.actions[0]).toMatchObject({ symbol: 'GATE_FUTURE_BTC_USDT', qty: '4.03' });
    expect(last.actions[1]).not.toHaveProperty('qty');
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(starts).toHaveLength(1), { timeout: 4000 });
    expect(starts[0].deal).toMatchObject({ qty: '4.03', a: { reduceOnly: true }, b: { reduceOnly: true } });
  });

  it('a shared Gate leg of 4.40 out of 8.0 against 4.03 BTC closes 4.03 on both and leaves 0.37 BTC', async () => {
    const bodies: Array<{ actions: ActionInput[]; twap?: unknown }> = [];
    const starts: TwapStartBody[] = [];
    server.use(
      heldPreviewHandler({ GATE_FUTURE_BTC_USDT: '8', HYPERLIQUID_FUTURE_BTC_USDT: '4.03' }, bodies),
      http.post('/api/twap', async ({ request }) => {
        starts.push((await request.json()) as TwapStartBody);
        return HttpResponse.json(env({ id: 'job-1' }), { status: 202 });
      }),
    );
    renderWithClient(
      <ClosePairForm
        base="BTC"
        legs={[
          { symbol: 'GATE_FUTURE_BTC_USDT', qty: 4.4, venue: 'GATE', partial: true },
          { symbol: 'HYPERLIQUID_FUTURE_BTC_USDT', qty: 4.03, venue: 'HYPERLIQUID' },
        ]}
        allowTwap
      />,
    );
    await twapOn();
    expect(await afterRow('0.37 BTC')).toMatch(/^LONGGate/);
    expect((await afterCard()).textContent).not.toMatch(/not in this pair|3\.6 BTC/);
    const btn = await screen.findByRole('button', { name: /Start TWAP close/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    expect(bodies[bodies.length - 1].actions[0]).toMatchObject({ symbol: 'GATE_FUTURE_BTC_USDT', qty: '4.03' });
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(starts).toHaveLength(1), { timeout: 4000 });
    expect(starts[0].deal).toMatchObject({ qty: '4.03', a: { reduceOnly: true }, b: { reduceOnly: true } });
  });

  it('a shared Gate leg of 4.03 out of 8.0 against 4.03 BTC sends 4.03, never the whole Gate position', async () => {
    const bodies: Array<{ actions: ActionInput[]; twap?: unknown }> = [];
    server.use(heldPreviewHandler({ GATE_FUTURE_BTC_USDT: '8', HYPERLIQUID_FUTURE_BTC_USDT: '4.03' }, bodies));
    renderWithClient(
      <ClosePairForm
        base="BTC"
        legs={[
          { symbol: 'GATE_FUTURE_BTC_USDT', qty: 4.03, venue: 'GATE', partial: true },
          { symbol: 'HYPERLIQUID_FUTURE_BTC_USDT', qty: 4.03, venue: 'HYPERLIQUID' },
        ]}
        allowTwap
      />,
    );
    await twapOn();
    await waitFor(() => expect(screen.getByRole('button', { name: /Start TWAP close/ })).toBeEnabled(), { timeout: 4000 });
    expect(bodies[bodies.length - 1].actions[0]).toMatchObject({ symbol: 'GATE_FUTURE_BTC_USDT', qty: '4.03' });
    expect((await afterCard()).textContent).not.toMatch(/not in this pair|3\.97 BTC/);
    expect(within(await afterCard()).queryAllByText(/→ (?!0 [A-Z])/)).toHaveLength(0);
  });

  it('a $6M book of 1,000.37 against 1,000 ETH closes 1000 on both and leaves 0.37 ETH', async () => {
    const bodies: Array<{ actions: ActionInput[]; twap?: unknown }> = [];
    server.use(heldPreviewHandler({ GATE_FUTURE_ETH_USDT: '1000.37', HYPERLIQUID_FUTURE_ETH_USDT: '1000' }, bodies));
    renderWithClient(
      <ClosePairForm
        base="ETH"
        legs={[
          { symbol: 'GATE_FUTURE_ETH_USDT', qty: 1000.37, venue: 'GATE' },
          { symbol: 'HYPERLIQUID_FUTURE_ETH_USDT', qty: 1000, venue: 'HYPERLIQUID' },
        ]}
        allowTwap
      />,
    );
    await twapOn();
    expect(await afterRow('0.37 ETH')).toMatch(/^LONGGate/);
    await waitFor(() => expect(screen.getByRole('button', { name: /Start TWAP close/ })).toBeEnabled(), { timeout: 4000 });
    expect(bodies[bodies.length - 1].actions[0]).toMatchObject({ qty: '1000' });
  });

  it('floors the matched size to the coarser lot and names both rests', async () => {
    const bodies: Array<{ actions: ActionInput[]; twap?: unknown }> = [];
    server.use(heldPreviewHandler({ GATE_FUTURE_BTC_USDT: '4.4', HYPERLIQUID_FUTURE_BTC_USDT: '4.03157' }, bodies));
    renderWithClient(<ClosePairForm base="BTC" legs={btcLegs(4.4, 4.03157)} allowTwap />);
    await twapOn();
    expect(await afterRow('0.3685 BTC')).toMatch(/^LONGGate/);
    expect(await afterRow('0.00007 BTC')).toMatch(/^SHORTHyperliquid/);
    await waitFor(() => expect(bodies[bodies.length - 1].actions.map((a) => ('qty' in a ? a.qty : undefined))).toEqual(['4.0315', '4.0315']));
  });

  it('Maker + taker at 100% with 4.030 against 4.026 BTC closes 4.026 on both, names the 0.004 left and sends one deal', async () => {
    const bodies: Array<{ actions: ActionInput[]; twap?: unknown }> = [];
    const deals: DealRequest[] = [];
    server.use(
      heldPreviewHandler({ GATE_FUTURE_BTC_USDT: '4.03', HYPERLIQUID_FUTURE_BTC_USDT: '4.026' }, bodies),
      http.post('/api/deals', async ({ request }) => {
        deals.push((await request.json()) as DealRequest);
        return HttpResponse.json(env({ id: 'd-1' }), { status: 202 });
      }),
    );
    renderWithClient(<ClosePairForm base="BTC" legs={btcLegs(4.03, 4.026)} allowTwap />);
    expect(await screen.findByRole('radio', { name: /^Maker \+ taker/ })).toHaveAttribute('aria-checked', 'true');
    expect(await afterRow('0.004 BTC')).toMatch(/^LONGGate/);
    const btn = await screen.findByRole('button', { name: /Close both/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    expect(bodies[bodies.length - 1].actions[0]).toMatchObject({ symbol: 'GATE_FUTURE_BTC_USDT', qty: '4.026' });
    expect(bodies[bodies.length - 1].actions[1]).not.toHaveProperty('qty');
    expect(screen.queryByText(/Can't send as one deal/)).toBeNull();
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(deals).toHaveLength(1), { timeout: 4000 });
    expect(deals[0]).toMatchObject({ qty: '4.026', execution: 'maker', a: { reduceOnly: true }, b: { reduceOnly: true } });
  });

  it('with data sharing on, Close both records each leg\'s realised PnL it showed', async () => {
    const events: Array<Record<string, unknown>> = [];
    const deals: DealRequest[] = [];
    server.use(
      heldPreviewHandler({ GATE_FUTURE_BTC_USDT: '4.03', HYPERLIQUID_FUTURE_BTC_USDT: '4.026' }),
      http.post('/api/sharing/events', async ({ request }) => {
        events.push((await request.json()) as Record<string, unknown>);
        return new HttpResponse(null, { status: 204 });
      }),
      http.post('/api/deals', async ({ request }) => {
        deals.push((await request.json()) as DealRequest);
        return HttpResponse.json(env({ id: 'd-1' }), { status: 202 });
      }),
    );
    renderWithClient(<ClosePairForm base="BTC" legs={btcLegs(4.03, 4.026)} allowTwap />, { sharingOn: true });
    const btn = await screen.findByRole('button', { name: /Close both/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(deals).toHaveLength(1), { timeout: 4000 });
    await waitFor(() => expect(events).toHaveLength(1));
    const shown = (events[0] as { shown: Array<{ key: string; unit: string }> }).shown;
    expect(shown).toContainEqual(expect.objectContaining({ key: 'realizedUsdA', unit: 'usd' }));
    expect(shown).toContainEqual(expect.objectContaining({ key: 'realizedUsdB', unit: 'usd' }));
  });

  it('Maker + taker keeps the hold off until both lot sizes are known', async () => {
    let release: () => void = () => {};
    const lotGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      heldPreviewHandler({ GATE_FUTURE_BTC_USDT: '4.03', HYPERLIQUID_FUTURE_BTC_USDT: '4.03' }),
      http.get('/api/symbols/:symbol', async ({ params }) => {
        const rule = RULES.find((r) => r.symbol === String(params.symbol)) ?? RULES[0];
        if (rule.symbol.startsWith('HYPERLIQUID')) await lotGate;
        return HttpResponse.json(env({ ...rule, leverageMax: 50 }));
      }),
    );
    renderWithClient(<ClosePairForm base="BTC" legs={btcLegs(4.03, 4.03)} allowTwap />);
    const btn = await screen.findByRole('button', { name: /Close both/ });
    await pnlTile();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(btn).toBeDisabled();
    release();
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
  });

  it('at taker + taker, unequal legs keep the whole close of each leg and show no rest', async () => {
    const bodies: Array<{ actions: ActionInput[]; twap?: unknown }> = [];
    server.use(heldPreviewHandler({ GATE_FUTURE_BTC_USDT: '4.4', HYPERLIQUID_FUTURE_BTC_USDT: '4.03' }, bodies));
    renderWithClient(<ClosePairForm base="BTC" legs={btcLegs(4.4, 4.03)} allowTwap />);
    await userEvent.click(await screen.findByRole('radio', { name: /^Taker \+ taker/ }));
    expect(await pnlTile()).toBeInTheDocument();
    await waitFor(() => expect(bodies.at(-1)?.actions.every((a) => !('qty' in a))).toBe(true), { timeout: 4000 });
    const details = await legDetails();
    await waitFor(() => expect(within(details).getAllByText(/ → 0 BTC$/)).toHaveLength(2), { timeout: 4000 });
    expect(within(details).queryAllByText(/→ (?!0 [A-Z])/)).toHaveLength(0);
  });

  it('at taker + taker, unequal legs go as two orders, and the Max slippage hover names no hedge leg', async () => {
    server.use(heldPreviewHandler({ GATE_FUTURE_BTC_USDT: '4.4', HYPERLIQUID_FUTURE_BTC_USDT: '4.03' }));
    renderWithClient(<ClosePairForm base="BTC" legs={btcLegs(4.4, 4.03)} allowTwap />);
    await userEvent.click(await screen.findByRole('radio', { name: /^Taker \+ taker/ }));
    const details = await legDetails();
    await waitFor(() => expect(within(details).getAllByText(/ → 0 BTC$/)).toHaveLength(2), { timeout: 4000 });
    await userEvent.click(screen.getByRole('button', { name: /Order settings/ }));
    await userEvent.hover(screen.getByText('Max slippage', { selector: 'span' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(/^Worst taker fill vs the mid price\.$/);
  });

  it('with twap off, 25% of a 0.07 ETH pair floors both legs to the coarser lot, never one leg alone', async () => {
    const bodies: Array<{ actions: ActionInput[]; twap?: unknown }> = [];
    server.use(heldPreviewHandler({ GATE_FUTURE_ETH_USDT: '0.07', HYPERLIQUID_FUTURE_ETH_USDT: '0.07' }, bodies));
    renderWithClient(
      <ClosePairForm
        base="ETH"
        legs={[
          { symbol: 'GATE_FUTURE_ETH_USDT', qty: 0.07, venue: 'GATE' },
          { symbol: 'HYPERLIQUID_FUTURE_ETH_USDT', qty: 0.07, venue: 'HYPERLIQUID' },
        ]}
        allowTwap
      />,
    );
    const shortcuts = await screen.findByRole('radiogroup', { name: 'Share shortcuts' });
    expect(screen.queryByText(/Rounded to the lot/)).not.toBeInTheDocument();
    await userEvent.click(within(shortcuts).getByRole('radio', { name: '25%' }));
    await waitFor(() => expect(bodies[bodies.length - 1].actions.map((a) => ('qty' in a ? a.qty : undefined))).toEqual(['0.017', '0.017']), {
      timeout: 4000,
    });
    expect(bodies[bodies.length - 1].twap).toBeUndefined();
    expect(await screen.findByText('Rounded to the lot: 0.017 ETH each')).toBeInTheDocument();
  });

  it('equal legs with twap on send no size and show no rest', async () => {
    const bodies: Array<{ actions: ActionInput[]; twap?: unknown }> = [];
    server.use(heldPreviewHandler({ GATE_FUTURE_BTC_USDT: '4.03', HYPERLIQUID_FUTURE_BTC_USDT: '4.03' }, bodies));
    renderWithClient(<ClosePairForm base="BTC" legs={btcLegs(4.03, 4.03)} allowTwap />);
    await twapOn();
    await waitFor(() => expect(screen.getByRole('button', { name: /Start TWAP close/ })).toBeEnabled(), { timeout: 4000 });
    expect(bodies[bodies.length - 1].actions.every((a) => !('qty' in a))).toBe(true);
    const details = await legDetails();
    await waitFor(() => expect(within(details).getAllByText(/ → 0 BTC$/)).toHaveLength(2), { timeout: 4000 });
    expect(within(details).queryAllByText(/→ (?!0 [A-Z])/)).toHaveLength(0);
  });
});

describe('ClosePairForm, close perps with TWAP', () => {
  beforeEach(() => server.use(...symbolHandlers(RULES)));

  it('close perps has the twap area', async () => {
    server.use(...baseHandlers(), previewHandler());
    renderPlain();
    expect(await screen.findByRole('switch', { name: 'TWAP' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Order settings/ })).toBeInTheDocument();
    await twapOn();
    expect(await screen.findByText('Duration')).toBeInTheDocument();
  });

  it('headline kept with twap', async () => {
    const bodies: Array<{ twap?: unknown }> = [];
    server.use(...baseHandlers(), previewHandler(bodies));
    renderPlain();
    await twapOn();
    expect(await pnlTile()).toBeInTheDocument();
    expect(await screen.findByText('Totals for the whole TWAP.')).toBeInTheDocument();
    await waitFor(() => expect(bodies.some((b) => b.twap !== undefined)).toBe(true), { timeout: 4000 });
  });

  it('start twap close label', async () => {
    server.use(...baseHandlers(), previewHandler());
    renderPlain();
    expect(await screen.findByRole('button', { name: /Close both/ })).toBeInTheDocument();
    await twapOn();
    expect(await screen.findByRole('button', { name: /Start TWAP close/ })).toBeInTheDocument();
    expect(screen.queryByText(/Reduce-only/)).not.toBeInTheDocument();
  });

  it('shows the fee saved against two taker orders in order settings', async () => {
    server.use(...baseHandlers(), previewHandler([], FEES));
    renderPlain();
    await userEvent.click(await screen.findByRole('button', { name: /Order settings/ }));
    expect(await screen.findByText(/Saves ≈ 62.28 USDT/)).toBeInTheDocument();
    expect(screen.getByText(/vs 2 taker orders/)).toBeInTheDocument();
  });

  it('hides the saving line with twap on', async () => {
    server.use(...baseHandlers(), previewHandler([], FEES));
    renderPlain();
    await twapOn();
    await userEvent.click(await screen.findByRole('button', { name: /Order settings/ }));
    await pnlTile();
    expect(screen.queryByText(/vs 2 taker orders/)).toBeNull();
  });

  it('fixed rate pair has no switch', async () => {
    server.use(...baseHandlers(), previewHandler());
    renderWithClient(<ClosePairForm base="ETH" legs={LEGS} />);
    expect(await screen.findByRole('button', { name: /Order settings/ })).toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'TWAP' })).toBeNull();
  });

  it('max slippage sits in the order settings on the maker way, and nowhere in the summary', async () => {
    server.use(...baseHandlers(), previewHandler());
    renderPlain();
    const fold = await screen.findByRole('button', { name: /Order settings/ });
    expect(fold).toHaveTextContent('slippage 0.5%');
    await userEvent.click(fold);
    const slip = screen.getByRole('radiogroup', { name: 'Max slippage' });
    expect(within(slip).getAllByRole('radio').map((r) => r.textContent)).toEqual(['0.2%', '0.5%', '1%', '2%']);
    expect(within(slip).getByRole('radio', { name: '0.5%' })).toHaveAttribute('aria-checked', 'true');
    expect(await pnlTile()).toBeInTheDocument();
    expect(within(await afterCard()).queryByText(/Max slippage|Max 0\.5%/)).toBeNull();
  });

  it.each([
    ['Maker + taker', 'the maker leg'],
    ['Taker + taker', 'the first leg'],
  ])('%s: the Max slippage hover says the cap is on %s', async (way, leg) => {
    server.use(...baseHandlers(), previewHandler());
    renderPlain();
    await userEvent.click(await screen.findByRole('radio', { name: new RegExp(`^${way.replace('+', '\\+')}`) }));
    expect(await pnlTile()).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Order settings/ }));
    await userEvent.hover(screen.getByText('Max slippage', { selector: 'span' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      `Worst taker fill of ${leg} vs the mid price. The hedge leg is a market order, inside the venue's price limit.`,
    );
  });

  it('size presets fill 50% and 100% of the closable size and show the percent', async () => {
    server.use(...baseHandlers(), previewHandler());
    renderPlain();
    const box = await screen.findByRole('textbox', { name: 'Close size, applied to both legs' });
    const shortcuts = screen.getByRole('radiogroup', { name: 'Share shortcuts' });
    expect(within(shortcuts).getAllByRole('radio').map((b) => b.textContent)).toEqual(['25%', '50%', '75%', '100%', 'Custom %']);
    expect(within(shortcuts).getByRole('radio', { name: '100%' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(within(shortcuts).getByRole('radio', { name: '50%' }));
    expect(box).toHaveValue('60');
    expect(screen.getByText('ETH · 50%')).toBeInTheDocument();
    await userEvent.click(within(shortcuts).getByRole('radio', { name: '100%' }));
    expect(box).toHaveValue('120');
    expect(screen.queryByRole('button', { name: /^Max/ })).toBeNull();
  });

  it('taker + taker: the order settings hold only the max slippage', async () => {
    server.use(...baseHandlers(), previewHandler());
    renderPlain();
    await userEvent.click(await screen.findByRole('radio', { name: /^Taker \+ taker/ }));
    const fold = screen.getByRole('button', { name: /Order settings/ });
    expect(fold).toHaveTextContent('Max slippage 0.5%');
    await userEvent.click(fold);
    expect(within(screen.getByRole('radiogroup', { name: 'Max slippage' })).getByRole('radio', { name: '0.5%' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('radiogroup', { name: 'Maker leg' })).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: 'Taker after' })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'TWAP' })).toBeNull();
  });

  it('a picked max slippage goes on both legs in either way', async () => {
    const bodies: Array<{ actions: ActionInput[] }> = [];
    server.use(...baseHandlers(), previewHandler(bodies as Array<{ twap?: unknown }>));
    renderPlain();
    const slipOf = () => bodies.at(-1)?.actions.map((a) => (a.kind === 'close-position' ? a.slippagePct : undefined));
    await waitFor(() => expect(slipOf()).toEqual([0.5, 0.5]), { timeout: 4000 });
    await userEvent.click(await screen.findByRole('button', { name: /Order settings/ }));
    await userEvent.click(within(screen.getByRole('radiogroup', { name: 'Max slippage' })).getByRole('radio', { name: '1%' }));
    await waitFor(() => expect(slipOf()).toEqual([1, 1]), { timeout: 4000 });
    await userEvent.click(screen.getByRole('radio', { name: /^Taker \+ taker/ }));
    expect(within(screen.getByRole('radiogroup', { name: 'Max slippage' })).getByRole('radio', { name: '1%' })).toHaveAttribute('aria-checked', 'true');
    await waitFor(() => expect(slipOf()).toEqual([1, 1]), { timeout: 4000 });
  });

  function fillHandler(slips: Array<number | null>, fees?: typeof FEES) {
    return http.post('/api/preview', async ({ request }) => {
      const body = (await request.json()) as { actions: ActionInput[] };
      return HttpResponse.json(
        env<PreviewResponse>({
          makerLeg: { auto: 'a', why: 'fees' },
          priceImpact: null,
          twapDefault: TWAP_OFF,
          twap: { plan: PLAN, refusal: null },
          previews: body.actions.map((a, i) => {
            const slip = slips[i];
            return previewFor(a, {
              side: 'SELL',
              qty: '50',
              price: '1730',
              estNotional: 100_000,
              closing: { positionQty: '50', upnl: '0', mark: 2000 },
              ...(fees ? { fees } : {}),
              ...(slip === null || slip === undefined
                ? {}
                : { fillEstimate: { qty: '50', avgPrice: 2000, worstPrice: 2000, midPrice: 2000, slippagePct: slip, source: 'venue-orderbook', confidence: 'high', venue: 'GATE' } }),
            });
          }),
        }),
      );
    });
  }

  it("taker + taker: each leg's slippage dollars sit in its Slippage cell and in Total cost", async () => {
    server.use(...baseHandlers(), fillHandler([0.1, 0.3], FEES));
    renderPlain();
    await userEvent.click(await screen.findByRole('radio', { name: /^Taker \+ taker/ }));
    const cost = await screen.findByRole('region', { name: 'Summary' });
    // 50 ETH at a $2,000 mid: 0.1% and 0.3% of $100,000, on top of a 51.9 taker fee a leg.
    await waitFor(() => expect(resultRow('Slippage', cost)).toMatchObject({ legs: ['$100', '$300'], total: '$400' }));
    expect(resultRow('Total cost', cost)).toMatchObject({ legs: ['$152', '$352'], total: '$504' });
  });

  it('market slippage goes as clipBandPct', async () => {
    const starts: TwapStartBody[] = [];
    server.use(
      ...baseHandlers(),
      previewHandler(),
      http.post('/api/twap', async ({ request }) => {
        starts.push((await request.json()) as TwapStartBody);
        return HttpResponse.json(env({ id: 'job-1' }), { status: 202 });
      }),
    );
    renderPlain();
    await twapOn();
    const btn = await screen.findByRole('button', { name: /Start TWAP close/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(starts).toHaveLength(1), { timeout: 4000 });
    expect(starts[0]).not.toHaveProperty('kind');
    expect(starts[0]).toMatchObject({
      durationSec: 3_600,
      slices: 12,
      deal: {
        a: { symbol: 'GATE_FUTURE_ETH_USDT', reduceOnly: true },
        b: { symbol: 'HYPERLIQUID_FUTURE_ETH_USDT', reduceOnly: true },
        execution: 'maker',
        makerLeg: 'a',
        timeoutSec: 240,
        clipBandPct: 0.5,
      },
    });
  });

  it('maker + taker: the result lists each leg, the maker leg at its maker fee, with no Book button', async () => {
    server.use(...baseHandlers(), previewHandler([], FEES));
    renderPlain();
    const cost = await afterCard();
    await waitFor(() => expect(resultRow('Total cost', cost).total).toBe('$93.42'));
    // The resting Gate leg at the 0.02% maker fee on $207,600; Hyperliquid hedges at its 51.9 taker fee.
    expect(resultRow('Fee', cost)).toMatchObject({ legs: ['$41.52', '$51.90'], total: '$93.42' });
    expect(resultRow('Slippage', cost)).toMatchObject({ legs: ['$0.00', '$0.00'], total: '$0.00' });
    await legDetails();
    expect(within(cost).getByText('Maker')).toBeInTheDocument();
    expect(within(cost).getByRole('row', { name: /^Est\. PnL/ })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'After' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Book' })).toBeNull();
    expect(screen.queryByText('Limit price')).toBeNull();
    expect(screen.queryByText('SELL')).toBeNull();
    expect(screen.queryByText('BUY')).toBeNull();
    expect(screen.getAllByText('LONG').length).toBeGreaterThan(0);
  });

  it('taker + taker: the trade cost is two taker fees and no plan line shows', async () => {
    server.use(...baseHandlers(), previewHandler([], FEES));
    renderPlain();
    await userEvent.click(await screen.findByRole('radio', { name: /^Taker \+ taker/ }));
    const cost = await afterCard();
    // Two taker fees of 51.9 = $103.80, shown in whole dollars above $100.
    await waitFor(() => expect(resultRow('Total cost', cost)).toMatchObject({ legs: ['$51.90', '$51.90'], total: '$104' }));
    expect(resultRow('Fee', cost)).toMatchObject({ legs: ['$51.90', '$51.90'], total: '$104' });
    expect(resultRow('Slippage', cost).total).toBe('$0.00');
    await legDetails();
    expect(screen.queryByText('Maker')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Book' })).toBeNull();
  });
});

describe('ClosePairForm, a lot size that does not load', () => {
  it('says why the maker + taker hold stays off', async () => {
    server.use(
      http.get('/api/symbols/HYPERLIQUID_FUTURE_ETH_USDT', () => HttpResponse.json({ error: 'down' }, { status: 500 })),
      ...baseHandlers(),
      ...symbolHandlers(RULES),
      previewHandler(),
    );
    renderPlain();
    expect(await screen.findByText('Lot size not loaded')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Close both/ })).toBeDisabled();
  });

  it('says nothing when both lot sizes load', async () => {
    server.use(...baseHandlers(), ...symbolHandlers(RULES), previewHandler());
    renderPlain();
    const btn = await screen.findByRole('button', { name: /Close both/ });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    expect(screen.queryByText('Lot size not loaded')).toBeNull();
  });
});
