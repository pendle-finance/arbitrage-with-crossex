import { useState } from 'react';
/**
 * What a Boros close tells the card it took off the venue.
 *
 * A card that states an absolute share of a leg has to hear its own close, or
 * the row goes on claiming the same size out of a smaller leg — taken from
 * whoever shares it. Unlike a perp close (which only knows the deal was
 * ACCEPTED), this route answers with the fill, so the number reported here is
 * what actually closed.
 */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BorosCancelAndCloseResult, BorosPairRequest, StrategyLeg } from '../api/types';
import { STRATEGY_STORAGE_KEY } from '../panels/HomeControls';
import { makeStrategyLeg, versionHandler } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { CloseBorosForm } from './CloseBorosForm';

const MARKET = 190;
/** The card's own share of the market — the number a row would state. */
const MINE = 0.01;

const leg = (): StrategyLeg =>
  makeStrategyLeg({ marketId: MARKET, notionalToken: MINE, collateral: 'ETH' });

/** An approved agent and nothing else: the confirm gate gets its clearance,
 * the quote panel gets no context and simply shows no rate. */
const ACTIVE = '0x1111111111111111111111111111111111111111';

const agentReady = () =>
  http.get('/api/boros/agent', () => HttpResponse.json(env({ configured: true, expired: false, root: ACTIVE })));

beforeEach(() => {
  localStorage.setItem('crossex.strategy.v1', JSON.stringify({ address: ACTIVE, walletUpgraded: true }));
});

const ready = () => [
  versionHandler(),
  agentReady(),
  http.get('/api/boros/pair/context', () =>
    HttpResponse.json(
      env({ markets: [], spreadMarkets: [], crossByToken: [], isolatedByMarket: [], defaultSlippageApr: 0.0025, maxSlippageApr: 0.1 }),
    ),
  ),
];

const closeReturns = (r: Partial<BorosCancelAndCloseResult>, seen?: unknown[]) =>
  http.post('/api/boros/pair/market/:id/cancel-and-close', async ({ request, params }) => {
    seen?.push(await request.json());
    return HttpResponse.json(
      env<BorosCancelAndCloseResult>({
        marketId: Number(params.id),
        cancelled: true,
        closed: true,
        fill: null,
        ...r,
      }),
    );
  });

const fill = (filledSize: number, shortfallSize = 0) => ({
  marketId: MARKET,
  direction: 'long' as const,
  filledSize,
  shortfallSize,
  execApr: 0.09,
  feeSize: 0,
  failure: null,
});

/** Hold the confirm through its 800ms gate. */
const confirmClose = async () => {
  const btn = await screen.findByRole('button', { name: /Close position/ });
  await waitFor(() => expect(btn).toBeEnabled());
  fireEvent.pointerDown(btn);
};

describe('CloseBorosForm — data sharing', () => {
  it('a one-market close records the press and its send names it; Off sends neither', async () => {
    for (const sharingOn of [true, false]) {
      const events: Array<Record<string, unknown>> = [];
      const sends: Array<string | null> = [];
      server.use(
        ...ready(),
        http.post('/api/sharing/events', async ({ request }) => {
          events.push((await request.json()) as Record<string, unknown>);
          return new HttpResponse(null, { status: 204 });
        }),
        http.post('/api/boros/pair/market/:id/cancel-and-close', ({ request, params }) => {
          sends.push(request.headers.get('x-sharing-submit'));
          return HttpResponse.json(env<BorosCancelAndCloseResult>({ marketId: Number(params.id), cancelled: true, closed: true, fill: fill(MINE) }));
        }),
      );
      const view = renderWithClient(<CloseBorosForm legs={[leg()]} />, { sharingOn });
      await confirmClose();
      await waitFor(() => expect(sends).toHaveLength(1), { timeout: 3_000 });
      if (sharingOn) {
        await waitFor(() => expect(events).toHaveLength(1));
        expect(events[0]).toMatchObject({ type: 'submit', action: 'close', button: 'close-boros-market' });
        expect(sends).toEqual([events[0]!.id]);
      } else {
        expect(sends).toEqual([null]);
        expect(events).toEqual([]);
      }
      view.unmount();
    }
  });
});

describe('CloseBorosForm — reporting what it closed', () => {
  it('reports the filled size when the leg closes out', async () => {
    const closed: Array<[number, number]> = [];
    server.use(...ready(), closeReturns({ closed: true, fill: fill(MINE) }));
    renderWithClient(
      <CloseBorosForm legs={[leg()]} onClosed={(l, q) => closed.push([l.marketId!, q])} />,
    );
    await confirmClose();
    await waitFor(() => expect(closed).toEqual([[MARKET, MINE]]), { timeout: 3_000 });
  });

  it('reports what REALLY filled when the book ran short, not what was asked', async () => {
    // The whole point of reading the fill: shrinking the claim by the
    // requested size would hand away 0.004 that is still open.
    const closed: Array<[number, number]> = [];
    server.use(...ready(), closeReturns({ closed: false, fill: fill(0.006, 0.004) }));
    renderWithClient(
      <CloseBorosForm legs={[leg()]} onClosed={(l, q) => closed.push([l.marketId!, q])} />,
    );
    await confirmClose();
    await waitFor(() => expect(closed).toEqual([[MARKET, 0.006]]), { timeout: 3_000 });
    expect(await screen.findByText(/of what you asked for is still open/)).toBeInTheDocument();
    // …and the size is re-armed at the REMAINDER, so a second press cannot
    // re-send the amount that just half-filled.
    expect(screen.getByLabelText(/Close size, applied to all positions/)).toHaveValue('0.004');
  });

  it('reports a PARTIAL as a partial even though the venue client stamps it with a failure', async () => {
    // The real client sets `insufficient-depth` on EVERY short fill. 0.006 of
    // 0.01 coming off is a partial reduction, not a failed close — reported
    // red, the user would believe nothing happened.
    server.use(
      ...ready(),
      closeReturns({
        closed: false,
        fill: {
          ...fill(0.006, 0.004),
          failure: { code: 'insufficient-depth', message: 'Only 0.006 of 0.01 matched inside the rate bound.' },
        },
      }),
    );
    renderWithClient(<CloseBorosForm legs={[leg()]} />);
    await confirmClose();
    expect(await screen.findByText(/of what you asked for is still open/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Close size, applied to all positions/)).toHaveValue('0.004');
    expect(screen.queryByText(/Only 0.006 of 0.01 matched/)).not.toBeInTheDocument();
  });

  it('says nothing when the venue rejected the close', async () => {
    // ⚠ A 200 is not a close. Reporting one here would shrink a claim on a
    // position that never moved.
    const closed: unknown[] = [];
    server.use(
      ...ready(),
      closeReturns({
        closed: false,
        fill: { ...fill(0), failure: { code: 'rate-deviation', message: 'rate moved too far' } },
      }),
    );
    renderWithClient(<CloseBorosForm legs={[leg()]} onClosed={() => closed.push(1)} />);
    await confirmClose();
    expect(await screen.findByText(/rate moved too far/)).toBeInTheDocument();
    expect(closed).toEqual([]);
  });

  it('says nothing when there was nothing open to close', async () => {
    const closed: unknown[] = [];
    server.use(...ready(), closeReturns({ cancelled: true, closed: false, fill: null }));
    renderWithClient(<CloseBorosForm legs={[leg()]} onClosed={() => closed.push(1)} />);
    await confirmClose();
    expect(await screen.findByText(/no open position to close/)).toBeInTheDocument();
    expect(closed).toEqual([]);
  });

  it('keeps the hold off when the pair is already closed', async () => {
    server.use(...ready(), closeReturns({ closed: true, fill: fill(MINE) }));
    const view = renderWithClient(<CloseBorosForm legs={[leg()]} />);
    const btn = await screen.findByRole('button', { name: /Close position/ });
    await waitFor(() => expect(btn).toBeEnabled());
    view.unmount();
    renderWithClient(<CloseBorosForm legs={[leg()]} closed />);
    const held = await screen.findByRole('button', { name: /Close position/ });
    await new Promise((r) => setTimeout(r, 100));
    expect(held).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Closed');
  });
});

/**
 * What the dialog SAYS once the close lands.
 *
 * `closed` is the venue going flat — `shortfall === 0 && size >= openSize`, an
 * exact comparison. Keying the done panel off it meant a close that did
 * exactly what was asked could still report itself unfinished: one small amber
 * line, the confirm button still armed at the same size, and "close again to
 * finish it" for a leg with nothing of the user's left in it. On a real-money
 * surface that is an invitation to send the order twice.
 */
describe('CloseBorosForm — one size, one unit', () => {
  it('refuses legs in DIFFERENT collateral: 0.01 ETH and 0.01 USDT are not one size', async () => {
    const seen: unknown[] = [];
    server.use(...ready(), closeReturns({ fill: fill(MINE) }, seen));
    renderWithClient(
      <CloseBorosForm
        legs={[
          makeStrategyLeg({ marketId: 155, notionalToken: MINE, collateral: 'ETH' }),
          makeStrategyLeg({ marketId: 194, notionalToken: 8_000, collateral: 'USDT' }),
        ]}
      />,
    );
    expect(await screen.findByText(/different collateral \(ETH, USDT\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Close 2 positions/ })).toBeDisabled();
    expect(seen).toHaveLength(0);
  });
});

describe('CloseBorosForm — whose legs these are', () => {
  const ROOT = '0x1111111111111111111111111111111111111111';
  const OTHER = '0x2222222222222222222222222222222222222222';
  const agentFor = (root: string) =>
    http.get('/api/boros/agent', () => HttpResponse.json(env({ configured: true, expired: false, root })));

  it('a view-only wallet shows Log in to trade instead of the close', async () => {
    localStorage.setItem('crossex.strategy.v1', JSON.stringify({ address: OTHER, walletUpgraded: true }));
    server.use(versionHandler(), agentFor(ROOT), closeReturns({}));
    renderWithClient(<CloseBorosForm legs={[leg()]} />);
    expect(await screen.findByRole('button', { name: 'Log in to trade 0x2222…2222' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Close position/ })).toBeNull();
    expect(screen.getAllByRole('button', { name: /Log in to trade|Connect wallet/ })).toHaveLength(1);
    localStorage.clear();
  });

  it('names the account the close was sized against, so the server can refuse a mismatch too', async () => {
    localStorage.setItem('crossex.strategy.v1', JSON.stringify({ address: ROOT }));
    const seen: Array<{ address?: string }> = [];
    server.use(versionHandler(), agentFor(ROOT), closeReturns({ fill: fill(MINE) }, seen));
    renderWithClient(<CloseBorosForm legs={[leg()]} />);
    await confirmClose();
    await waitFor(() => expect(seen).toHaveLength(1), { timeout: 3_000 });
    expect(seen[0].address).toBe(ROOT);
    localStorage.clear();
  });
});

describe('CloseBorosForm — saying that it landed', () => {
  const panel = () => screen.queryByText(/^Position closed$/);
  const armed = () => screen.queryByRole('button', { name: /Close position/ });

  it('reports DONE when the request filled, even though the venue is not flat', async () => {
    // The reported case: 39 asked, 39 filled, 0 short — and `closed: false`,
    // because the live position carried a dust residual over the 39.
    server.use(
      ...ready(),
      closeReturns({ closed: false, fill: fill(MINE), openSize: MINE + 1e-12 }),
    );
    renderWithClient(<CloseBorosForm legs={[leg()]} />);
    await confirmClose();

    expect(await screen.findByText(/^Position closed$/)).toBeInTheDocument();
    expect(armed()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    expect(screen.queryByText(/close again to finish it/i)).toBeNull();
  });

  it('with onDone, a full close ends on the confirmation: Done head, the closed box, View position alone', async () => {
    server.use(...ready(), closeReturns({ closed: false, fill: fill(MINE), openSize: MINE + 1e-12 }));
    const onDone = vi.fn();
    renderWithClient(<CloseBorosForm legs={[leg()]} onDone={onDone} />);
    await confirmClose();

    expect(await screen.findByText(/^Position closed$/)).toBeInTheDocument();
    expect(armed()).toBeNull();
    expect(screen.getAllByText('Done')).toHaveLength(1); // the head; View position is the one button
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'View position' }));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('the confirmation stays when the refresh drops the closed leg from the book', async () => {
    // Positions refreshes once the close lands and the closed leg leaves the
    // live book: the form used to lose the leg it reports on and crash the page.
    server.use(...ready(), closeReturns({ closed: true, fill: fill(MINE), openSize: MINE }));
    const onDone = vi.fn();
    function Harness() {
      const [legs, setLegs] = useState([leg()]);
      return (
        <>
          <button type="button" onClick={() => setLegs([])}>
            refresh
          </button>
          <CloseBorosForm legs={legs} onDone={onDone} />
        </>
      );
    }
    renderWithClient(<Harness />);
    await confirmClose();
    expect(await screen.findByText(/^Position closed$/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    expect(screen.getByText(/^Position closed$/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'View position' }));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('does not call the user\'s OWN un-closed remainder somebody else\'s', async () => {
    // A deliberate partial of a sole-owned leg: close 0.004 of 0.01 and the
    // 0.006 left is entirely the user's. Reporting it as another position's
    // share is a falsehood about their own money, and the panel replaces the
    // form — so it also takes away the affordance to close it.
    server.use(...ready(), closeReturns({ closed: false, fill: fill(0.004), openSize: MINE }));
    renderWithClient(<CloseBorosForm legs={[{ ...leg(), notionalToken: MINE }]} />);
    // Ask for less than the whole share.
    fireEvent.change(screen.getByLabelText(/Close size, applied to all positions/), {
      target: { value: '0.004' },
    });
    await confirmClose();

    expect(await screen.findByText(/of this position is still open/)).toBeInTheDocument();
    expect(screen.queryByText(/not yours/)).toBeNull();
  });

  it('names the share another position holds instead of calling it unfinished', async () => {
    // A card closing its own 0.01 of a 0.03 leg satisfies its request and
    // leaves 0.02 open. That is somebody else's, and saying "close again to
    // finish it" would be telling this user to close it.
    server.use(...ready(), closeReturns({ closed: false, fill: fill(MINE), openSize: 0.03 }));
    renderWithClient(<CloseBorosForm legs={[leg()]} />);
    await confirmClose();

    expect(await screen.findByText(/^Position closed$/)).toBeInTheDocument();
    expect(screen.getByText(/another pair's share of the same position, not yours/)).toBeInTheDocument();
    expect(armed()).toBeNull();
  });

  it('the share another position holds keeps its unit when the refresh drops the closed leg', async () => {
    // The card's own 0.01 closed, so Positions drops this card's leg while the
    // other pair's 0.02 stays open on the venue. The line about that 0.02 must
    // still say what it is counted in.
    server.use(...ready(), closeReturns({ closed: false, fill: fill(MINE), openSize: 0.03 }));
    function Harness() {
      const [legs, setLegs] = useState([leg()]);
      return (
        <>
          <button type="button" onClick={() => setLegs([])}>
            refresh
          </button>
          <CloseBorosForm legs={legs} />
        </>
      );
    }
    renderWithClient(<Harness />);
    await confirmClose();
    const line = (await screen.findByText(/another pair's share of the same position, not yours/)).textContent;
    expect(line).toMatch(/^0\.02 \S+ more is open/);
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    expect(screen.getByText(/^Position closed$/)).toBeInTheDocument();
    expect(screen.getByText(/another pair's share of the same position, not yours/).textContent).toBe(line);
  });

  it('refuses a slippage the quote endpoint would refuse — 10% is the cap everywhere', async () => {
    // The form used to accept up to 50% while /simulate rejects above 10%: every
    // quoted number went blank and the hold still sent that bound.
    server.use(...ready());
    renderWithClient(<CloseBorosForm legs={[leg()]} />);
    fireEvent.click(await screen.findByTitle('Change max slippage'));
    const slip = await screen.findByLabelText(/Close max slippage/);
    fireEvent.change(slip, { target: { value: '20' } });
    expect(await screen.findByText(/Must be above 0 and at most 10%/)).toBeInTheDocument();
    await waitFor(() => expect(armed()).toBeDisabled());
    fireEvent.change(slip, { target: { value: '5' } });
    await waitFor(() => expect(armed()).toBeEnabled());
  });

  it('keeps the confirm armed only when something of the user\'s is genuinely left', async () => {
    server.use(...ready(), closeReturns({ closed: false, fill: fill(0.006, 0.004) }));
    renderWithClient(<CloseBorosForm legs={[leg()]} />);
    await confirmClose();

    expect(await screen.findByText(/of what you asked for is still open/)).toBeInTheDocument();
    expect(panel()).toBeNull();
    expect(armed()).toBeInTheDocument();
  });
});

/**
 * The $10 floor. Boros refuses an order worth that or less, and the close route
 * cancels every resting order on the market BEFORE it prices anything — so a
 * close that was always going to be refused still costs the user those orders.
 *
 * Read off the quote's gate rather than recomputed here: the server owns the
 * threshold, the collateral price and the "a flattening close is exempt" rule.
 */
describe('CloseBorosForm — the venue minimum', () => {
  const MATURITY = 1_800_000_000;

  // No tracked address means no quote at all, and then no gate to read.
  beforeEach(() => {
    window.localStorage.setItem(
      STRATEGY_STORAGE_KEY,
      JSON.stringify({ address: '0x1111111111111111111111111111111111111111' }),
    );
  });
  afterEach(() => window.localStorage.clear());

  const marketRow = (over: Record<string, unknown> = {}) => ({
    marketId: MARKET,
    name: 'Hyperliquid ETH',
    venue: 'Hyperliquid',
    base: 'ETH',
    tokenId: 2,
    collateral: 'ETH',
    maturity: MATURITY,
    midApr: 0.09,
    markApr: 0.09,
    isolatedOnly: false,
    onIsolatedMargin: false,
    isolatedHasPositionOrOrders: false,
    currentSize: 0,
    collateralPriceUsd: 2_460,
    ...over,
  });

  /** A partner sharing collateral and maturity, so the quote is eligible. */
  const quoting = (blockers: unknown[]) => [
    versionHandler(),
    agentReady(),
    http.get('/api/boros/pair/context', () =>
      HttpResponse.json(
        env({
          markets: [marketRow(), marketRow({ marketId: MARKET + 1, name: 'Binance ETH' })],
          spreadMarkets: [],
          crossByToken: [{ tokenId: 2, available: 5 }],
          isolatedByMarket: [],
          defaultSlippageApr: 0.0025,
          maxSlippageApr: 0.1,
        }),
      ),
    ),
    http.post('/api/boros/pair/simulate', () =>
      HttpResponse.json(
        env({
          simulation: { legs: [], collateralPriceUsd: 2_460 },
          gate: { blockers, warnings: [], requiresAcknowledgement: false, opposingLegs: [] },
          eligibility: { eligible: true, code: null, reason: null },
          simulatedAtMs: Date.now(),
          gasBalanceUsd: null,
        }),
      ),
    ),
  ];

  const belowMin = {
    code: 'below-min-order-value',
    leg: 0,
    marketId: MARKET,
    message: 'Hyperliquid ETH: this leg is worth $2.46, and Boros takes nothing at or under $10 — increase the size.',
  };

  it("shows the server's own words and will not let the close through", async () => {
    server.use(...quoting([belowMin]));
    renderWithClient(<CloseBorosForm legs={[leg()]} />);
    expect(await screen.findByText(/worth \$2\.46/)).toBeInTheDocument();
    const btn = await screen.findByRole('button', { name: /Close position/ });
    await waitFor(() => expect(btn).toBeDisabled());
  });

  it('ignores blockers about the synthetic partner leg', async () => {
    // The quote is a PAIR, so the gate also reports these about the zero-sized
    // partner. Neither describes this close, and neither may block it.
    server.use(
      ...quoting([
        { code: 'legs-do-not-offset', message: 'Both markets point the same way — flip one to trade a spread.' },
        { code: 'flip-unacknowledged', message: 'Tick the acknowledgement.' },
        { code: 'below-min-order-value', leg: 1, marketId: MARKET + 1, message: 'partner leg is worth $0.00' },
      ]),
    );
    renderWithClient(<CloseBorosForm legs={[leg()]} />);
    const btn = await screen.findByRole('button', { name: /Close position/ });
    await waitFor(() => expect(btn).toBeEnabled());
    expect(screen.queryByText(/flip one to trade a spread/)).not.toBeInTheDocument();
  });
});

/**
 * Both rate legs of a pair are one hedge. Sent as two requests, the first
 * could close and the second fail, leaving a naked rate leg — so they go out
 * as ONE gated batch through the pair route (his call 2026-09-30).
 */
describe('CloseBorosForm — two legs close as one batch', () => {
  const OTHER = MARKET + 1;
  const MATURITY = 1_800_000_000;
  const row = (marketId: number, name: string, currentSize: number) => ({
    marketId,
    name,
    venue: name.split(' ')[0],
    base: 'ETH',
    tokenId: 2,
    collateral: 'ETH',
    maturity: MATURITY,
    midApr: 0.09,
    markApr: 0.09,
    isolatedOnly: false,
    onIsolatedMargin: false,
    isolatedHasPositionOrOrders: false,
    currentSize,
    collateralPriceUsd: 2_460,
  });
  const pairLegs = (): StrategyLeg[] => [
    makeStrategyLeg({ marketId: MARKET, notionalToken: MINE, collateral: 'ETH', side: 'LONG', venue: 'HYPERLIQUID' }),
    makeStrategyLeg({ marketId: OTHER, notionalToken: MINE, collateral: 'ETH', side: 'SHORT', venue: 'GATE' }),
  ];
  const quoted = (blockers: unknown[] = []) => [
    versionHandler(),
    agentReady(),
    http.get('/api/boros/pair/context', () =>
      HttpResponse.json(
        env({
          markets: [row(MARKET, 'Hyperliquid ETH', MINE), row(OTHER, 'Gate ETH', -MINE)],
          spreadMarkets: [],
          crossByToken: [{ tokenId: 2, available: 5 }],
          isolatedByMarket: [],
          defaultSlippageApr: 0.0025,
          maxSlippageApr: 0.1,
        }),
      ),
    ),
    http.post('/api/boros/pair/simulate', () =>
      HttpResponse.json(
        env({
          simulation: { legs: [], collateralPriceUsd: 2_460 },
          gate: { blockers, warnings: [], requiresAcknowledgement: false, opposingLegs: [] },
          eligibility: { eligible: true, code: null, reason: null },
          simulatedAtMs: Date.now(),
          gasBalanceUsd: null,
        }),
      ),
    ),
  ];
  const legFill = (marketId: number, direction: 'long' | 'short', over: Record<string, unknown> = {}) => ({
    marketId,
    direction,
    filledSize: MINE,
    shortfallSize: 0,
    execApr: null,
    feeSize: null,
    failure: null,
    ...over,
  });
  const executeReturns = (legs: unknown[], seen: unknown[]) =>
    http.post('/api/boros/pair/execute', async ({ request }) => {
      seen.push(await request.json());
      return HttpResponse.json(
        env({
          result: {
            legs,
            allLegsSubmitted: true,
            hedgedSize: 0,
            unhedgedSize: 0,
            unhedgedLeg: null,
            realisedSpreadApr: null,
            partial: false,
            filledNothing: false,
          },
          estimate: {},
          warnings: [],
          replayed: false,
        }),
      );
    });
  const holdBoth = async () => {
    const btn = await screen.findByRole('button', { name: /Close 2 positions/ });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.pointerDown(btn);
  };

  it('with data sharing on, records the press with the batch quote, and the batch send names it', async () => {
    const events: Array<Record<string, unknown>> = [];
    const sends: Array<string | null> = [];
    server.use(
      ...quoted(),
      http.post('/api/sharing/events', async ({ request }) => {
        events.push((await request.json()) as Record<string, unknown>);
        return new HttpResponse(null, { status: 204 });
      }),
      http.post('/api/boros/pair/execute', ({ request }) => {
        sends.push(request.headers.get('x-sharing-submit'));
        return HttpResponse.json(env({ result: { legs: [legFill(MARKET, 'short'), legFill(OTHER, 'long')], hedgedSize: MINE, unhedgedSize: 0, unhedgedLeg: null, realisedSpreadApr: null, partial: false, filledNothing: false, allLegsSubmitted: true }, estimate: null, warnings: [] }));
      }),
    );
    renderWithClient(<CloseBorosForm legs={pairLegs()} />, { sharingOn: true });
    await holdBoth();
    await waitFor(() => expect(sends).toHaveLength(1), { timeout: 3_000 });
    await waitFor(() => expect(events).toHaveLength(1));
    const event = events[0] as { id: string; legs: Array<Record<string, unknown>>; shown: Array<{ key: string; value: number | null }> };
    expect(event).toMatchObject({ type: 'submit', action: 'close', button: 'close-boros-form', coin: pairLegs()[0]!.base });
    expect(event.shown).toContainEqual(expect.objectContaining({ key: 'size', value: MINE }));
    expect(event.shown.map((r) => r.key)).toEqual(expect.arrayContaining(['toleranceApr', 'estPnl', 'slipCostUsd']));
    expect(sends).toEqual([event.id]);
  });

  it('sends ONE pair request carrying both legs and two ids — never two separate closes', async () => {
    const sent: unknown[] = [];
    const perLeg: unknown[] = [];
    const closed: Array<[number, number]> = [];
    server.use(
      ...quoted(),
      executeReturns([legFill(MARKET, 'short'), legFill(OTHER, 'long')], sent),
      closeReturns({ closed: true, fill: fill(MINE) }, perLeg),
    );
    renderWithClient(<CloseBorosForm legs={pairLegs()} onClosed={(l, q) => closed.push([l.marketId!, q])} />);
    await holdBoth();
    expect(await screen.findByText(/2 positions closed/, {}, { timeout: 3_000 })).toBeInTheDocument();

    expect(sent).toHaveLength(1);
    const body = sent[0] as BorosPairRequest;
    expect(body.intent).toBe('close');
    // Each leg trades AGAINST the side it holds.
    expect(body.legs).toHaveLength(2);
    expect(body.legs[0]).toMatchObject({ marketId: MARKET, direction: 'short', size: MINE });
    expect(body.legs[1]).toMatchObject({ marketId: OTHER, direction: 'long', size: MINE });
    expect(body.legs[0].clientOrderId).toBeTruthy();
    expect(body.legs[1].clientOrderId).not.toBe(body.legs[0].clientOrderId);
    expect(perLeg).toEqual([]);
    expect(closed).toEqual([
      [MARKET, MINE],
      [OTHER, MINE],
    ]);
  });

  it('a 50% close of a pair says what each leg keeps, not the two legs added', async () => {
    const sent: unknown[] = [];
    server.use(
      ...quoted(),
      executeReturns([legFill(MARKET, 'short', { filledSize: 0.005 }), legFill(OTHER, 'long', { filledSize: 0.005 })], sent),
    );
    renderWithClient(<CloseBorosForm legs={pairLegs()} />);
    fireEvent.click(await screen.findByRole('radio', { name: '50%' }));
    await holdBoth();
    expect(await screen.findByText(/2 positions closed/, {}, { timeout: 3_000 })).toBeInTheDocument();
    expect(screen.getAllByText(/of this position is still open/)).toHaveLength(1);
    expect(screen.getByText('0.005 ETH of this position is still open. You closed part of it.')).toBeInTheDocument();
  });

  it('a pair whose legs keep different sizes names each leg', async () => {
    const sent: unknown[] = [];
    server.use(
      ...quoted(),
      executeReturns([legFill(MARKET, 'short', { filledSize: 0.005 }), legFill(OTHER, 'long', { filledSize: 0.006 })], sent),
    );
    renderWithClient(<CloseBorosForm legs={[pairLegs()[0], { ...pairLegs()[1], notionalToken: 0.012 }]} />);
    fireEvent.click(await screen.findByRole('radio', { name: '50%' }));
    await holdBoth();
    expect(await screen.findByText(/2 positions closed/, {}, { timeout: 3_000 })).toBeInTheDocument();
    expect(screen.getAllByText(/of this position is still open/)).toHaveLength(2);
    expect(screen.queryByText(/0\.011 ETH/)).toBeNull();
  });

  it('a leg that closed in full shows a done step while the part-filled leg stays pending', async () => {
    server.use(
      ...quoted(),
      executeReturns(
        [
          legFill(MARKET, 'short'),
          legFill(OTHER, 'long', { filledSize: 0.004, shortfallSize: 0.006, failure: { code: 'insufficient-depth', message: 'book ran out' } }),
        ],
        [],
      ),
    );
    renderWithClient(<CloseBorosForm legs={pairLegs()} />);
    await holdBoth();
    // The part fill's notice names what filled; the step rows show it too.
    await waitFor(() => expect(screen.getAllByText(/0\.004/).length).toBeGreaterThan(0), { timeout: 3_000 });
    const dotOf = (name: string) =>
      (within(screen.getByRole('list')).getByText(name).closest('li') as HTMLElement).querySelector('[data-step-dot]')?.getAttribute('data-step-dot');
    await waitFor(() => expect(dotOf('Hyperliquid')).toBe('done'));
    expect(dotOf('Gate')).toBe('pending');
  });

  const Refreshing = ({ after }: { after: StrategyLeg[] }) => {
    const [legs, setLegs] = useState(pairLegs);
    return (
      <>
        <button onClick={() => setLegs(after)}>refresh</button>
        <CloseBorosForm legs={legs} />
      </>
    );
  };

  it('keeps the closed result when the closed legs leave the book', async () => {
    server.use(...quoted(), executeReturns([legFill(MARKET, 'short'), legFill(OTHER, 'long')], []));
    renderWithClient(<Refreshing after={[]} />);
    await holdBoth();
    await screen.findByText('2 positions closed', {}, { timeout: 3_000 });
    fireEvent.click(screen.getByText('refresh'));
    expect(screen.getByText('2 positions closed')).toBeInTheDocument();
  });

  it('a part-filled leg stays closable when the closed leg leaves the book', async () => {
    const sent: { size: number }[] = [];
    server.use(
      ...quoted(),
      executeReturns(
        [
          legFill(MARKET, 'short'),
          legFill(OTHER, 'long', { filledSize: 0.004, shortfallSize: 0.006, failure: { code: 'insufficient-depth', message: 'book ran out' } }),
        ],
        [],
      ),
      http.post('/api/boros/pair/market/:id/cancel-and-close', async ({ request, params }) => {
        sent.push({ market: Number(params.id), ...((await request.json()) as object) } as never);
        return HttpResponse.json(env({ marketId: OTHER, cancelled: true, closed: true, fill: legFill(OTHER, 'long', { filledSize: 0.006 }) }));
      }),
    );
    renderWithClient(<Refreshing after={[{ ...pairLegs()[1], notionalToken: 0.006 }]} />);
    await holdBoth();
    await screen.findByText(/Filled 0\.004/, {}, { timeout: 3_000 });
    fireEvent.click(screen.getByText('refresh'));
    expect(screen.queryByText(/positions? closed/i)).toBeNull();
    await confirmClose();
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: 3_000 });
    expect(sent[0]).toMatchObject({ market: OTHER, size: 0.006 });
    expect(await screen.findByText('2 positions closed', {}, { timeout: 3_000 })).toBeInTheDocument();
  });

  it('a full close of two legs shows each leg going to zero, not one shared size', async () => {
    server.use(...quoted());
    renderWithClient(<CloseBorosForm legs={pairLegs()} />);
    await screen.findByRole('button', { name: /Close 2 positions/ });
    expect(await screen.findAllByText('0.01 ETH → 0 ETH')).toHaveLength(2);
  });

  it('a refused batch closes nothing and gives its one reason once', async () => {
    const sent: unknown[] = [];
    const closed: unknown[] = [];
    const refused = { filledSize: 0, shortfallSize: MINE, failure: { code: 'rate-deviation', message: 'rate moved too far', cause: 'batch' } };
    server.use(
      ...quoted(),
      executeReturns([legFill(MARKET, 'short', refused), legFill(OTHER, 'long', refused)], sent),
    );
    renderWithClient(<CloseBorosForm legs={pairLegs()} onClosed={() => closed.push(1)} />);
    await holdBoth();
    await waitFor(() => expect(screen.getAllByText(/rate moved too far/)).toHaveLength(1), { timeout: 3_000 });
    expect(closed).toEqual([]);
    expect(screen.queryByText(/legs closed/)).not.toBeInTheDocument();
  });

  it('a blocker on the batch is said in the server words and holds the confirm', async () => {
    server.use(
      ...quoted([
        {
          code: 'slippage-exceeds-max',
          leg: 0,
          marketId: MARKET,
          message: 'Hyperliquid ETH: this size fills 1.20% from mid, past the 0.80% max — raise the tolerance or reduce the size.',
        },
      ]),
    );
    renderWithClient(<CloseBorosForm legs={pairLegs()} />);
    expect(await screen.findByText(/past the 0\.80% max/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Close 2 positions/ })).toBeDisabled();
  });
});

describe('CloseBorosForm — a leg nothing can quote', () => {
  it('says there is no quote and what bound the close carries, and still lets it through', async () => {
    // No sibling market shares this leg's collateral and maturity, so the
    // pair simulator has nothing to quote against. The close is still valid.
    server.use(...ready());
    renderWithClient(<CloseBorosForm legs={[leg()]} />);
    expect(await screen.findByText(/No quote for this market/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Close position/ })).toBeEnabled();
  });

  it('holds the confirm while the markets are still loading', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      versionHandler(),
      agentReady(),
      http.get('/api/boros/pair/context', async () => {
        await gate;
        return HttpResponse.json(
          env({ markets: [], spreadMarkets: [], crossByToken: [], isolatedByMarket: [], defaultSlippageApr: 0.0025, maxSlippageApr: 0.1 }),
        );
      }),
    );
    renderWithClient(<CloseBorosForm legs={[leg()]} />);
    const btn = await screen.findByRole('button', { name: /Close position/ });
    expect(btn).toBeDisabled();
    expect(screen.queryByText(/No quote for this market/)).not.toBeInTheDocument();
    release();
    await waitFor(() => expect(btn).toBeEnabled());
  });
});

describe('CloseBorosForm — steps', () => {
  it('the step rows are always in view above the summary, with no fold to open', async () => {
    server.use(...ready());
    renderWithClient(<CloseBorosForm legs={[leg()]} />);
    const steps = await screen.findByRole('list');
    expect(screen.queryByRole('button', { name: /Show steps/ })).toBeNull();
    expect(screen.getByText('Est. rate')).toBeInTheDocument();
    expect(screen.queryByText('Mark')).toBeNull();
    const cost = screen.getByRole('region', { name: 'Summary' });
    expect(cost).not.toContainElement(steps);
    expect(steps.compareDocumentPosition(cost) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Slippage is already in the est. rate and PnL: no total.
    expect(cost).not.toHaveTextContent('Total cost');
    // One market, one row.
    expect(within(steps).getByRole('listitem')).toHaveTextContent(/^1Close/);
  });

  it('shows the slippage in dollars beside its percent', async () => {
    const maturity = Math.floor(Date.now() / 1000) + 60 * 86_400;
    server.use(
      versionHandler(),
      agentReady(),
      http.get('/api/boros/pair/context', () =>
        HttpResponse.json(
          env({
            markets: [{ marketId: MARKET, name: 'Gate ETH', venue: 'Gate', base: 'ETH', tokenId: 2, collateral: 'ETH', maturity, midApr: 0.08, markApr: 0.08, currentSize: 3, collateralPriceUsd: 2_000 }],
            spreadMarkets: [],
            crossByToken: [],
            isolatedByMarket: [],
            defaultSlippageApr: 0.0025,
            maxSlippageApr: 0.1,
          }),
        ),
      ),
      http.post('/api/boros/pair/simulate', () =>
        HttpResponse.json(
          env({
            simulation: {
              legs: [{ marketId: MARKET, estSlippageApr: 0.002, execApr: 0.078, shortfallSize: 0, estFillSize: 3, bookStatus: 'ok' }],
              collateralPriceUsd: 2_000,
              collateral: 'ETH',
            },
            gate: { blockers: [], warnings: [], requiresAcknowledgement: false, opposingLegs: [] },
            eligibility: { eligible: true, code: null, reason: null },
            simulatedAtMs: Date.now(),
            gasBalanceUsd: null,
          }),
        ),
      ),
    );
    renderWithClient(<CloseBorosForm legs={[{ ...leg(), notionalToken: 3, maturity }]} />);
    const cost = await screen.findByRole('region', { name: 'Summary' });
    // 3 ETH × $2,000 × 0.2% × 60 / 365.
    await waitFor(() => expect(cost).toHaveTextContent(/Slippage.*0\.2%.*\$1\.97/));
    fireEvent.click(screen.getByRole('radio', { name: '50%' }));
    await waitFor(() => expect(cost).toHaveTextContent(/Slippage.*0\.2%.*\$0\.99/));
  });
});

describe('CloseBorosForm — size presets', () => {
  it('50% halves the size and 100% restores the exact whole size', async () => {
    server.use(...ready());
    renderWithClient(<CloseBorosForm legs={[{ ...leg(), notionalToken: 0.01234567 }]} />);
    const input = (await screen.findByLabelText(/Close size, applied to all positions/)) as HTMLInputElement;
    fireEvent.click(screen.getByRole('radio', { name: '50%' }));
    expect(input.value).toBe('0.006172835');
    expect(screen.getByText('ETH · 50%')).toBeInTheDocument();
    expect(screen.getByRole('listitem')).toHaveTextContent(/^1Close0\.0061728\d* ETH/);
    fireEvent.click(screen.getByRole('radio', { name: '100%' }));
    expect(input.value).toBe('0.01234567');
    expect(screen.getByRole('listitem')).toHaveTextContent(/^1Close0\.01234567 ETH/);
  });
});

describe('CloseBorosForm — full sizes on a large book', () => {
  it.each([
    [4100, '4,100 ETH', '4,000 ETH'],
    [12_345_678.9, '12,345,678.9 ETH', '12,345,578.9 ETH'],
  ])('states a %d ETH close with every digit and commas, never compact or exponent', async (size, text, left) => {
    server.use(...ready());
    renderWithClient(<CloseBorosForm legs={[{ ...leg(), notionalToken: size }]} />);

    expect(await screen.findByRole('radio', { name: '100%' })).toBeInTheDocument();
    const input = screen.getByLabelText(/Close size, applied to all positions/) as HTMLInputElement;
    expect(input.value).not.toContain(',');
    fireEvent.change(input, { target: { value: '100' } });
    expect(await screen.findByText(`${text} → ${left}`)).toBeInTheDocument();
    fireEvent.change(input, { target: { value: '99999999' } });
    expect(await screen.findByText(`Must be above 0 and at most ${text}`)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\d(k|M) ETH|e\+/);
  });
});

describe('CloseBorosForm — a slice of a shared leg', () => {
  it('never says flat after at the max: the rest of the venue leg stays open', async () => {
    server.use(...ready());
    renderWithClient(<CloseBorosForm legs={[{ ...leg(), notionalToken: 37.3, share: 0.0734 }]} />);
    // No live size quoted: the venue's whole position is this pair's 37.3 ETH
    // over its 7.34% share (508.1744 ETH); closing all 37.3 leaves 470.8744 ETH.
    expect(await screen.findByText("508.1744 ETH → 470.8744 ETH (the rest is not this pair's)")).toBeInTheDocument();
    expect(screen.getByText("This pair's share")).toBeInTheDocument();
    expect(screen.queryByText(/→ 0 ETH/)).not.toBeInTheDocument();
  });

  const heldOnChain = (currentSize: number) =>
    http.get('/api/boros/pair/context', () =>
      HttpResponse.json(
        env({
          markets: [
            {
              marketId: MARKET,
              name: 'Gate ETH',
              venue: 'Gate',
              base: 'ETH',
              tokenId: 2,
              collateral: 'ETH',
              maturity: 1_795_737_600,
              midApr: 0.05,
              markApr: 0.05,
              maxRateDeviationApr: 0.01,
              spreadVenues: null,
              isolatedOnly: false,
              onIsolatedMargin: false,
              isolatedHasPositionOrOrders: false,
              currentSize,
              collateralPriceUsd: 2_460,
              closeOnly: false,
            },
          ],
          spreadMarkets: [],
          crossByToken: [],
          isolatedByMarket: [],
          defaultSlippageApr: 0.0025,
          maxSlippageApr: 0.1,
        }),
      ),
    );

  // This pair holds `kept`; the venue holds 2.5x that on chain, so closing
  // this pair's part at the max leaves the other 1.5x open.
  it.each([
    [0.02, '0.05 ETH → 0.03 ETH'],
    [2, '5 ETH → 3 ETH'],
    [40, '100 ETH → 60 ETH'],
    [400, '1,000 ETH → 600 ETH'],
    [2_400, '6,000 ETH → 3,600 ETH'],
  ])('S-CLOSE-08 the kept part of a part-excluded leg is never flat (%s ETH)', async (kept, text) => {
    server.use(versionHandler(), agentReady(), heldOnChain(kept * 2.5));
    renderWithClient(<CloseBorosForm legs={[{ ...leg(), notionalToken: kept, share: 1 }]} />);
    expect(await screen.findByText(`${text} (the rest is not this pair's)`)).toBeInTheDocument();
    expect(screen.queryByText(/→ 0 ETH/)).not.toBeInTheDocument();
  });

  it('flat after when the close takes the whole on-chain leg', async () => {
    server.use(versionHandler(), agentReady(), heldOnChain(2_400));
    renderWithClient(<CloseBorosForm legs={[{ ...leg(), notionalToken: 2_400, share: 1 }]} />);
    expect(await screen.findByText('2,400 ETH → 0 ETH')).toBeInTheDocument();
    expect(screen.queryByText('Flat')).not.toBeInTheDocument();
  });

  it('still says before to zero for a whole leg at the max', async () => {
    server.use(...ready());
    renderWithClient(<CloseBorosForm legs={[{ ...leg(), notionalToken: 66, share: 1 }]} />);
    expect(await screen.findByText('66 ETH → 0 ETH')).toBeInTheDocument();
  });

  it('says before to after on a part close', async () => {
    server.use(...ready());
    renderWithClient(<CloseBorosForm legs={[{ ...leg(), notionalToken: 66, share: 1 }]} />);
    fireEvent.change(await screen.findByLabelText(/Close size, applied to all positions/), { target: { value: '50' } });
    expect(await screen.findByText('66 ETH → 16 ETH')).toBeInTheDocument();
  });
});

describe('CloseBorosForm — a mixed book: two singles and one spread', () => {
  const MATURITY = 1_795_737_600;
  const row = (marketId: number, name: string, venue: string, currentSize: number, spreadVenues: [string, string] | null) => ({
    marketId,
    name,
    venue,
    base: 'ETH',
    tokenId: 2,
    collateral: 'ETH',
    maturity: MATURITY,
    midApr: 0.05,
    markApr: 0.05,
    maxRateDeviationApr: 0.01,
    spreadVenues,
    isolatedOnly: false,
    onIsolatedMargin: false,
    isolatedHasPositionOrOrders: false,
    currentSize,
    collateralPriceUsd: 2_460,
    closeOnly: false,
  });
  const book = (single: number, spread: number): StrategyLeg[] => [
    makeStrategyLeg({ marketId: 51, venue: 'HYPERLIQUID', side: 'SHORT', base: 'ETH', collateral: 'ETH', notionalToken: single, maturity: MATURITY }),
    makeStrategyLeg({ marketId: 60, venue: 'GATE', side: 'LONG', base: 'ETH', collateral: 'ETH', notionalToken: single, maturity: MATURITY }),
    makeStrategyLeg({ marketId: 59, venue: 'HYPERLIQUID', side: 'SHORT', base: 'ETH', collateral: 'ETH', notionalToken: spread, maturity: MATURITY }),
  ];
  const mixed = (single: number, spread: number, sent: BorosPairRequest[]) => [
    versionHandler(),
    agentReady(),
    http.get('/api/boros/pair/context', () =>
      HttpResponse.json(
        env({
          markets: [row(51, 'Hyperliquid ETH', 'Hyperliquid', -single, null), row(60, 'Gate ETH', 'Gate', single, null)],
          spreadMarkets: [row(59, 'ETH Spread', 'HL-GATE', -spread, ['HYPERLIQUID', 'GATE'])],
          crossByToken: [{ tokenId: 2, available: 5_000 }],
          isolatedByMarket: [],
          defaultSlippageApr: 0.0025,
          maxSlippageApr: 0.1,
        }),
      ),
    ),
    http.post('/api/boros/pair/simulate', () =>
      HttpResponse.json(
        env({
          simulation: { legs: [], collateralPriceUsd: 2_460 },
          gate: { blockers: [], warnings: [], requiresAcknowledgement: false, opposingLegs: [] },
          eligibility: { eligible: true, code: null, reason: null },
          simulatedAtMs: Date.now(),
          gasBalanceUsd: null,
        }),
      ),
    ),
    http.post('/api/boros/pair/execute', async ({ request }) => {
      const body = (await request.json()) as BorosPairRequest;
      sent.push(body);
      return HttpResponse.json(
        env({
          result: {
            legs: body.legs.map((l) => ({
              marketId: l.marketId,
              direction: l.direction,
              filledSize: l.size,
              shortfallSize: 0,
              execApr: null,
              feeSize: null,
              failure: null,
            })),
            allLegsSubmitted: true,
            hedgedSize: 0,
            unhedgedSize: 0,
            unhedgedLeg: null,
            realisedSpreadApr: null,
            partial: false,
            filledNothing: false,
          },
          estimate: {},
          warnings: [],
          replayed: false,
        }),
      );
    }),
  ];
  const holdAll = async () => {
    const btn = await screen.findByRole('button', { name: /Close 3 positions/ });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.pointerDown(btn);
  };

  it('closes three legs', async () => {
    const sent: BorosPairRequest[] = [];
    const perLeg: unknown[] = [];
    const closed: Array<[number, number]> = [];
    server.use(...mixed(0.3, 0.255, sent), closeReturns({ fill: fill(MINE) }, perLeg));
    renderWithClient(<CloseBorosForm legs={book(0.3, 0.255)} onClosed={(l, q) => closed.push([l.marketId!, q])} />);

    expect(await screen.findAllByText('ETH Spread HL-GATE')).not.toHaveLength(0);
    expect(screen.queryByText('Boros')).toBeNull();
    expect(screen.getByText('Close size · all positions')).toBeInTheDocument();
    expect(screen.getByLabelText(/Close size, applied to all positions/)).toHaveValue('0.555');
    expect(screen.queryByText(/This close spans/)).not.toBeInTheDocument();
    await holdAll();
    expect(await screen.findByText(/3 positions closed/, {}, { timeout: 3_000 })).toBeInTheDocument();

    expect(sent).toHaveLength(1);
    expect(sent[0].intent).toBe('close');
    expect(sent[0].legs.map((l) => [l.marketId, l.direction, l.size])).toEqual([
      [51, 'long', 0.3],
      [60, 'short', 0.3],
      [59, 'long', 0.255],
    ]);
    expect(new Set(sent[0].legs.map((l) => l.clientOrderId)).size).toBe(3);
    expect(perLeg).toEqual([]);
    expect(closed).toEqual([
      [51, 0.3],
      [60, 0.3],
      [59, 0.255],
    ]);
  });

  it('partial close splits by share', async () => {
    const sent: BorosPairRequest[] = [];
    server.use(...mixed(0.3, 0.255, sent));
    renderWithClient(<CloseBorosForm legs={book(0.3, 0.255)} />);
    fireEvent.change(await screen.findByLabelText(/Close size, applied to all positions/), { target: { value: '0.2775' } });
    await holdAll();
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: 3_000 });
    expect(sent[0].legs.map((l) => l.size)).toEqual([0.15, 0.15, 0.1275]);
  });

  it.each([
    ['$50', 0.0204, 0.0174, '0.0189', 0.0102, 0.0087],
    ['$6M', 2439.02439, 2073.17073, '2256.09756', 1219.512195, 1036.585365],
    ['$6M on a lot boundary', 4000.0002, 3000.0006, '3500.0004', 2000.0001, 1500.0003],
  ])('rounds each leg down to the lot at %s, never past its share', async (_, single, spread, typed, halfSingle, halfSpread) => {
    const sent: BorosPairRequest[] = [];
    server.use(...mixed(single, spread, sent));
    renderWithClient(<CloseBorosForm legs={book(single, spread)} />);
    fireEvent.change(await screen.findByLabelText(/Close size, applied to all positions/), { target: { value: typed } });
    await holdAll();
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: 3_000 });
    const sizes = sent[0].legs.map((l) => l.size);
    expect(sizes).toEqual([halfSingle, halfSingle, halfSpread]);
    [single, single, spread].forEach((held, i) => {
      expect(sizes[i]).toBeLessThanOrEqual(held / 2);
      expect(held / 2 - sizes[i]).toBeLessThan(0.0001);
    });
  });

  const wei = (n: number | string): bigint => {
    const [whole, fraction = ''] = String(n).split('.');
    return BigInt(whole + fraction.padEnd(18, '0').slice(0, 18));
  };

  it.each([
    ['$50', 0.0204, 0.0174, '0.0150822943'],
    ['$6M', 2333.1, 1983.135, '53.8183915'],
  ])('never sends a partial share above its wei floor at %s', async (_, single, spread, typed) => {
    const sent: BorosPairRequest[] = [];
    server.use(...mixed(single, spread, sent));
    renderWithClient(<CloseBorosForm legs={book(single, spread)} />);
    fireEvent.change(await screen.findByLabelText(/Close size, applied to all positions/), { target: { value: typed } });
    await holdAll();
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: 3_000 });
    const max = wei(single) + wei(spread);
    [single, single, spread].forEach((held, i) => {
      const floor = (wei(held) * wei(typed)) / max;
      const onWire = wei(sent[0].legs[i].size);
      expect(onWire <= floor).toBe(true);
      expect(floor - onWire < floor / 10n ** 14n).toBe(true);
    });
  });

  it('sends the exact open size on a whole close, not the float a share left behind', async () => {
    const sent: BorosPairRequest[] = [];
    server.use(...mixed(0.3, 0.255, sent));
    renderWithClient(<CloseBorosForm legs={book(0.29999999999999993, 0.255)} />);
    await holdAll();
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: 3_000 });
    expect(sent[0].legs.map((l) => l.size)).toEqual([0.3, 0.3, 0.255]);
  });

  const partThenFull = (single: number, spread: number, firstFills: Record<number, number>, raw: string[]) => [
    ...mixed(single, spread, []).slice(0, 4),
    http.post('/api/boros/pair/execute', async ({ request }) => {
      const text = await request.text();
      raw.push(text);
      const body = JSON.parse(text) as BorosPairRequest;
      const first = raw.length === 1;
      return HttpResponse.json(
        env({
          result: {
            legs: body.legs.map((l) => {
              const filledSize = first ? (firstFills[l.marketId] ?? l.size) : l.size;
              const short = filledSize < l.size;
              return {
                marketId: l.marketId,
                direction: l.direction,
                filledSize,
                shortfallSize: short ? l.size - filledSize : 0,
                execApr: null,
                feeSize: null,
                failure: short ? { code: 'insufficient-depth', message: 'The book ran out inside the rate bound.' } : null,
              };
            }),
            allLegsSubmitted: true,
            hedgedSize: 0,
            unhedgedSize: 0,
            unhedgedLeg: null,
            realisedSpreadApr: null,
            partial: false,
            filledNothing: false,
          },
          estimate: {},
          warnings: [],
          replayed: false,
        }),
      );
    }),
  ];

  it.each([
    ['$50', 0.0203, 0.0172, 0.01218, '0.01218', '0.00812', 0.00812],
    ['$6M', 2333.1, 1983.135, 1399.86, '1,399.86', '933.24', 933.24],
  ])('a part fill at %s retries only the remainder, in one batch', async (_, single, spread, filled, filledText, leftText, left) => {
    const raw: string[] = [];
    const closed: Array<[number, number]> = [];
    const perLeg: unknown[] = [];
    server.use(...partThenFull(single, spread, { 51: filled }, raw), closeReturns({ fill: fill(MINE) }, perLeg));
    renderWithClient(<CloseBorosForm legs={book(single, spread)} onClosed={(l, q) => closed.push([l.marketId!, q])} />);
    await holdAll();
    await waitFor(() => expect(raw).toHaveLength(1), { timeout: 3_000 });
    const first = JSON.parse(raw[0]) as BorosPairRequest;
    expect(first.legs.map((l) => [l.marketId, l.size])).toEqual([
      [51, single],
      [60, single],
      [59, spread],
    ]);
    const chip = await screen.findByText(new RegExp(`Filled ${filledText} ETH\\. ${leftText} ETH of what you asked for is still open`));
    expect(chip).toBeInTheDocument();
    expect(screen.getAllByText('Closed')).toHaveLength(2);
    expect(screen.getByLabelText(/Close size, applied to all positions/)).toHaveValue(leftText);
    expect(screen.queryByText('Close size · all positions')).toBeNull();

    await confirmClose();
    await waitFor(() => expect(raw).toHaveLength(2), { timeout: 3_000 });
    const retry = JSON.parse(raw[1]) as BorosPairRequest;
    expect(retry.legs).toHaveLength(1);
    expect(retry.legs[0]).toMatchObject({ marketId: 51, direction: 'long', size: left });
    expect(raw[1]).toContain(`"size":${leftText}`);
    expect(retry.legs[0].clientOrderId).not.toBe(first.legs[0].clientOrderId);
    expect(perLeg).toEqual([]);
    expect(await screen.findByText(/3 positions closed/, {}, { timeout: 3_000 })).toBeInTheDocument();
    expect(closed).toEqual([
      [51, filled],
      [60, single],
      [59, spread],
      [51, left],
    ]);
  });

  it('retries every leg with a remainder in one batch, each at its own size', async () => {
    const raw: string[] = [];
    server.use(...partThenFull(150, 300, { 51: 100, 60: 100, 59: 200 }, raw));
    renderWithClient(<CloseBorosForm legs={book(150, 300)} />);
    await holdAll();
    await waitFor(() => expect(raw).toHaveLength(1), { timeout: 3_000 });
    expect(await screen.findAllByText(/of what you asked for is still open/)).toHaveLength(3);
    await holdAll();
    await waitFor(() => expect(raw).toHaveLength(2), { timeout: 3_000 });
    const retry = JSON.parse(raw[1]) as BorosPairRequest;
    expect(retry.legs.map((l) => [l.marketId, l.size])).toEqual([
      [51, 50],
      [60, 50],
      [59, 100],
    ]);
  });

  it('keeps the spread name when the context has no row for it', async () => {
    server.use(...ready());
    renderWithClient(
      <CloseBorosForm legs={[{ ...book(0.3, 0.255)[2], spreadVenues: ['HYPERLIQUID', 'GATE'] }]} />,
    );
    expect(await screen.findByText('ETH Spread HL-GATE')).toBeInTheDocument();
    expect(screen.queryByText('Hyperliquid')).toBeNull();
    expect(screen.queryByText('Bundles')).toBeNull();
    expect(screen.queryByText(/perps stay open/)).toBeNull();
    expect(screen.queryByText('Perps')).toBeNull();
  });

  it('shows each leg as one step row with its close size, and under the pair picker drops the date facts', async () => {
    server.use(...ready());
    const leg = { ...book(0.3, 0.255)[2], spreadVenues: ['HYPERLIQUID', 'GATE'] as ['HYPERLIQUID', 'GATE'] };
    const full = renderWithClient(<CloseBorosForm legs={[leg]} />);
    await screen.findByText('ETH Spread HL-GATE');
    const fullRow = screen.getByText('ETH Spread HL-GATE').closest('li') as HTMLElement;
    expect(fullRow.closest('ol')).not.toBeNull();
    expect(fullRow).toHaveTextContent('SHORT');
    expect(fullRow).toHaveTextContent(/^1Close0\.255 ETH/);
    expect(fullRow).toHaveTextContent(/ · \d+d/);
    const fullText = fullRow.textContent ?? '';
    full.unmount();
    renderWithClient(<CloseBorosForm legs={[leg]} underPicker />);
    await screen.findByText('ETH Spread HL-GATE');
    const row = screen.getByText('ETH Spread HL-GATE').closest('li') as HTMLElement;
    expect((row.textContent ?? '').length).toBeLessThan(fullText.length);
    expect(row).toHaveTextContent(/^1Close0\.255 ETH/);
    expect(row).not.toHaveTextContent(/ · \d+d/);
    expect(row).toHaveTextContent(/mark/);
    expect(row).toHaveAttribute('class', expect.stringContaining('border-ink-800'));
  });

  it('warns before confirming that the perps stay open on floating funding, scaled by the share closed', async () => {
    server.use(...ready());
    renderWithClient(
      <CloseBorosForm legs={[{ ...book(0.3, 0.255)[2], spreadVenues: ['HYPERLIQUID', 'GATE'] }]} perpsUnhedged={{ qty: 4, coin: 'ETH' }} />,
    );
    const box = await screen.findByRole('region', { name: 'Before you confirm' });
    expect(within(box).getByText('Your 4 ETH of perps stay open, unhedged, on floating funding.')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Summary' })).queryByText('Perps')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: '25%' }));
    expect(await within(box).findByText('Your 1 ETH of perps stay open, unhedged, on floating funding.')).toBeInTheDocument();
  });
});

describe('CloseBorosForm, resting orders the close cancels', () => {
  beforeEach(() => {
    window.localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: ACTIVE }));
  });
  afterEach(() => window.localStorage.clear());

  const quotedWith = (cancelOrdersOn: number[] | undefined) => [
    versionHandler(),
    agentReady(),
    http.get('/api/boros/pair/context', () =>
      HttpResponse.json(
        env({
          markets: [
            {
              marketId: MARKET,
              name: 'Hyperliquid ETH',
              venue: 'Hyperliquid',
              base: 'ETH',
              tokenId: 2,
              collateral: 'ETH',
              maturity: 1_800_000_000,
              midApr: 0.09,
              markApr: 0.09,
              isolatedOnly: false,
              onIsolatedMargin: false,
              isolatedHasPositionOrOrders: false,
              currentSize: MINE,
              collateralPriceUsd: 2_460,
            },
          ],
          spreadMarkets: [],
          crossByToken: [{ tokenId: 2, available: 5 }],
          isolatedByMarket: [],
          defaultSlippageApr: 0.0025,
          maxSlippageApr: 0.1,
        }),
      ),
    ),
    http.post('/api/boros/pair/simulate', () =>
      HttpResponse.json(
        env({
          simulation: { legs: [], collateralPriceUsd: 2_460 },
          gate: { blockers: [], warnings: [], requiresAcknowledgement: false, opposingLegs: [] },
          eligibility: { eligible: true, code: null, reason: null },
          simulatedAtMs: Date.now(),
          gasBalanceUsd: null,
          ...(cancelOrdersOn ? { cancelOrdersOn } : {}),
        }),
      ),
    ),
  ];

  it('says the whole close cancels the open orders on its market', async () => {
    server.use(...quotedWith([MARKET]));
    renderWithClient(<CloseBorosForm legs={[leg()]} />);
    const label = await screen.findByText(/^Open orders · /);
    expect(label.closest('div')?.textContent).toMatch(/Cancelled$/);
    expect(screen.queryByText('Cancelled, also on the part kept')).toBeNull();
  });

  it('says a part close cancels the orders on the part kept too', async () => {
    server.use(...quotedWith([MARKET]));
    renderWithClient(<CloseBorosForm legs={[leg()]} />);
    await screen.findByText(/^Open orders · /);
    fireEvent.change(screen.getByLabelText(/Close size, applied to all positions/), { target: { value: '0.004' } });
    expect(await screen.findByText('Cancelled, also on the part kept')).toBeInTheDocument();
  });

  it('shows no row when nothing rests on the market', async () => {
    server.use(...quotedWith([]));
    renderWithClient(<CloseBorosForm legs={[leg()]} />);
    const btn = await screen.findByRole('button', { name: /Close position/ });
    await waitFor(() => expect(btn).toBeEnabled());
    expect(screen.queryByText(/^Open orders · /)).toBeNull();
  });
});
