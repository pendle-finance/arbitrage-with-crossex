/**
 * Boros two-leg market ticket. The things worth pinning are the ones that stop
 * a user putting on the wrong exposure: the worst-case spread leads and moves
 * with the tolerance, ineligible markets stay visible WITH their reason, the
 * §4 acknowledgement gates confirm and retracts when the trade changes, and a
 * partial fill is reported as a residual rather than a success.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STRATEGY_STORAGE_KEY } from '../panels/HomeControls';
import { installFakeWallet, removeFakeWallet } from '../test/fakeWallet';
import { server } from '../test/server';
import { fmtDateLocal, fmtDateShort } from '../lib/fmt';
import { optionLabels, pickOption, waitForOptions } from '../test/picker';
import { renderWithClient } from '../test/utils';
import { SPREAD_OPP_MARKET_ID, SPREAD_OPP_MATURITY } from '../test/fixtures';
import { resetBlockedSeen } from '../lib/track';
import { BorosPairTicket } from './BorosPairTicket';
import { useTradeFlow, type BorosOpenPrefill } from './TradeFlow';

const ADDRESS = '0x1111111111111111111111111111111111111111';
const HL = 155;
const BN = 158;
const MATURITY = 1_800_000_000;

const env = <T,>(data: T) => ({ ok: true, data, meta: { ts: Date.now() } });

/** A chip in the Coin or Maturity row, by its leading text. */
const chip = (group: 'Coin' | 'Maturity', text: string) =>
  within(screen.getByRole('group', { name: group }))
    .getAllByRole('button')
    .find((b) => b.textContent?.startsWith(text)) as HTMLButtonElement;

const marketRow = (over: Record<string, unknown> = {}) => ({
  marketId: HL,
  name: 'Hyperliquid ETH 31 Aug 2026',
  venue: 'Hyperliquid',
  base: 'ETH',
  tokenId: 3,
  collateral: 'USDT',
  maturity: MATURITY,
  midApr: 0.09,
  markApr: 0.09,
  isolatedOnly: false,
  onIsolatedMargin: false,
  isolatedHasPositionOrOrders: false,
  currentSize: 0,
  collateralPriceUsd: 1,
  ...over,
});

const context = (over: Record<string, unknown> = {}) => ({
  markets: [
    marketRow(),
    marketRow({ marketId: BN, name: 'Binance ETHUSDT 31 Aug 2026', venue: 'Binance', midApr: 0.045 }),
    // Same collateral, DIFFERENT maturity — must be listed but unselectable.
    marketRow({
      marketId: 300,
      name: 'Bybit ETH 30 Sep 2026',
      venue: 'Bybit',
      maturity: MATURITY + 86_400,
    }),
    // Same maturity, DIFFERENT collateral.
    marketRow({ marketId: 400, name: 'OKX BTC 31 Aug 2026', venue: 'OKX', base: 'BTC', tokenId: 1, collateral: 'BTC' }),
  ],
  crossByToken: [{ tokenId: 3, available: 500_000 }],
  isolatedByMarket: [],
  defaultSlippageApr: 0.0025,
  maxSlippageApr: 0.1,
  ...over,
});

const simLeg = (over: Record<string, unknown> = {}) => ({
  marketId: HL,
  marketName: 'Hyperliquid ETH 31 Aug 2026',
  venue: 'Hyperliquid',
  base: 'ETH',
  direction: 'short',
  execApr: 0.09,
  worstApr: 0.0875,
  estFillSize: 100_000,
  shortfallSize: 0,
  bookStatus: 'ok',
  marginRequired: 700,
  slippageApr: 0.0025,
  sizing: {
    currentSize: 0,
    deltaSize: -100_000,
    resultingSize: -100_000,
    opposing: false,
    flips: false,
    clampedToClose: false,
    orderSide: 'short',
  },
  ...over,
});

const simulation = (over: Record<string, unknown> = {}) => ({
  legs: [simLeg(), simLeg({
    marketId: BN,
    marketName: 'Binance ETHUSDT 31 Aug 2026',
    venue: 'Binance',
    direction: 'long',
    execApr: 0.042,
    worstApr: 0.0445,
    marginRequired: 620,
    sizing: {
      currentSize: 0,
      deltaSize: 100_000,
      resultingSize: 100_000,
      opposing: false,
      flips: false,
      clampedToClose: false,
      orderSide: 'long',
    },
  })],
  receiveLeg: 0,
  estSpreadApr: 0.045,
  worstSpreadApr: 0.04,
  costToCrossSize: 8.2,
  feeDragApr: 0.003,
  marginRequiredTotal: 1_320,
  hedgedSize: 100_000,
  unhedgedSize: 0,
  collateral: 'USDT',
  collateralPriceUsd: 1,
  secondsToMaturity: 2_592_000,
  reasons: [],
  ...over,
});

/** Leg A 60k of 100k, leg B full — 40k surplus sitting on leg B. */
const partialExecute = () =>
  HttpResponse.json(
    env({
      result: {
        legs: [{ marketId: HL, direction: 'short', filledSize: 60_000, shortfallSize: 40_000, execApr: 0.089, feeSize: 2, failure: null }, { marketId: BN, direction: 'long', filledSize: 100_000, shortfallSize: 0, execApr: 0.042, feeSize: 4, failure: null }],
        hedgedSize: 60_000,
        unhedgedSize: 40_000,
        unhedgedLeg: 1,
        realisedSpreadApr: 0.044,
        partial: true,
        allLegsSubmitted: true,
      },
      estimate: simulation(),
      warnings: [],
    }),
  );

const gate = (over: Record<string, unknown> = {}) => ({
  blockers: [],
  warnings: [],
  requiresAcknowledgement: false,
  opposingLegs: [],
  ...over,
});

/** Install the two reads the panel makes. `onSimulate` sees each request body. */
const agentStatus = (over: Record<string, unknown> = {}) => ({
  configured: true,
  root: ADDRESS,
  rootMasked: '0x1111…1111',
  accountId: 0,
  expiry: null,
  expired: false,
  canProvision: true,
  ...over,
});

function handlers(opts: {
  ctx?: Record<string, unknown>;
  sim?: Record<string, unknown>;
  gate?: Record<string, unknown>;
  onSimulate?: (body: Record<string, unknown>) => void;
  gasBalanceUsd?: number | null;
  agent?: Record<string, unknown>;
  simulatedAtMs?: number;
  execute?: () => Response | Promise<Response>;
  onExecute?: (body: Record<string, unknown>) => void;
} = {}) {
  return [
    http.get('/api/boros/agent', () => HttpResponse.json(env(agentStatus(opts.agent)))),
    http.get('/api/boros/pair/context', () => HttpResponse.json(env(context(opts.ctx)))),
    http.post('/api/boros/pair/simulate', async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      opts.onSimulate?.(body);
      return HttpResponse.json(
        env({
          simulation: simulation(opts.sim),
          gate: gate(opts.gate),
          eligibility: { eligible: true, code: null, reason: null },
          simulatedAtMs: opts.simulatedAtMs ?? Date.now(),
          gasBalanceUsd: opts.gasBalanceUsd ?? null,
        }),
      );
    }),
    http.post('/api/boros/pair/execute', async ({ request }) => {
      opts.onExecute?.((await request.json()) as Record<string, unknown>);
      if (opts.execute) return opts.execute();
      return HttpResponse.json(
        env({
          result: {
            legs: [{ marketId: HL, direction: 'short', filledSize: 100_000, shortfallSize: 0, execApr: 0.09, feeSize: 4, failure: null }, { marketId: BN, direction: 'long', filledSize: 100_000, shortfallSize: 0, execApr: 0.042, feeSize: 4, failure: null }],
            hedgedSize: 100_000,
            unhedgedSize: 0,
            unhedgedLeg: null,
            realisedSpreadApr: 0.045,
            partial: false,
            allLegsSubmitted: true,
          },
          estimate: simulation(),
          warnings: [],
        }),
      );
    }),
  ];
}

/** Fill in the form far enough that a simulation is requested. */
async function fillTicket(user: ReturnType<typeof userEvent.setup>) {
  // The selects are disabled and empty until the context query lands.
  await waitForOptions(user, 'Market A');
  await pickOption(user, 'Market A', String(HL));
  await pickOption(user, 'Market B', String(BN));
  await user.type(screen.getByLabelText(/^Size per market/), '100000');
}

beforeEach(() => {
  window.localStorage.setItem(
    STRATEGY_STORAGE_KEY,
    JSON.stringify({ address: ADDRESS }),
  );
});

describe('BorosPairTicket', () => {
  it('uses the AGENT\'s root even when no address is tracked locally', async () => {
    // The agent's root is the account the orders hit; requiring the user to
    // re-enter the same address in Settings was pure friction.
    window.localStorage.clear();
    const bodies: Record<string, unknown>[] = [];
    server.use(...handlers({ onSimulate: (b) => bodies.push(b) }));
    const user = userEvent.setup();
    renderWithClient(<BorosPairTicket />);

    await fillTicket(user);
    await waitFor(() => expect(bodies.length).toBeGreaterThan(0));
    expect((bodies[0] as { address: string }).address).toBe(ADDRESS);
  });

  it('a view-only wallet prices itself and asks to log in', async () => {
    const other = '0x2222222222222222222222222222222222222222';
    window.localStorage.setItem(
      STRATEGY_STORAGE_KEY,
      JSON.stringify({ address: other, walletUpgraded: true }),
    );
    const bodies: Record<string, unknown>[] = [];
    server.use(...handlers({ onSimulate: (b) => bodies.push(b) }));
    const user = userEvent.setup();
    renderWithClient(<BorosPairTicket />);

    await fillTicket(user);
    await waitFor(() => expect(bodies.length).toBeGreaterThan(0));
    expect((bodies[0] as { address: string }).address).toBe(other);
    expect(screen.getByRole('button', { name: 'Log in to trade 0x2222…2222' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Confirm/ })).toBeNull();
  });

  it('a view-only wallet: no wallet card, the Log in button is the one action', async () => {
    const other = '0x2222222222222222222222222222222222222222';
    window.localStorage.setItem(
      STRATEGY_STORAGE_KEY,
      JSON.stringify({ address: other, walletUpgraded: true }),
    );
    server.use(...handlers({ agent: { expiry: 1_900_000_000 } }));
    renderWithClient(<BorosPairTicket />);

    expect(await screen.findByRole('button', { name: 'Log in to trade 0x2222…2222' })).toBeInTheDocument();
    // The header chip says View only; the ticket does not repeat it.
    expect(screen.queryByText('View-only')).toBeNull();
    expect(screen.queryByText('Logged in')).toBeNull();
    expect(screen.queryByText('0x1111…1111')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Connect wallet' })).toBeNull();
    expect(screen.getAllByRole('button', { name: /Log in to trade/ })).toHaveLength(1);
  });

  it('a wallet with no agent: the Log in button is the one action, no card', async () => {
    const other = '0x2222222222222222222222222222222222222222';
    window.localStorage.setItem(
      STRATEGY_STORAGE_KEY,
      JSON.stringify({ address: other, walletUpgraded: true }),
    );
    server.use(...handlers({ agent: { configured: false, root: null, rootMasked: null } }));
    renderWithClient(<BorosPairTicket />);

    expect(await screen.findByRole('button', { name: 'Log in to trade 0x2222…2222' })).toBeInTheDocument();
    expect(screen.queryByText(/Log in once/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Connect wallet' })).toBeNull();
    expect(screen.getAllByRole('button', { name: /Log in to trade/ })).toHaveLength(1);
  });

  it('a browser wallet switch with no agent turns the ticket to Log in', async () => {
    const other = '0x2222222222222222222222222222222222222222';
    window.localStorage.setItem(
      STRATEGY_STORAGE_KEY,
      JSON.stringify({ address: ADDRESS, walletUpgraded: true, followWallet: true }),
    );
    const wallet = installFakeWallet({ accounts: [ADDRESS] });
    server.use(...handlers({ agent: { expiry: 1_900_000_000 } }));
    renderWithClient(<BorosPairTicket />);

    expect(await screen.findByRole('button', { name: /Confirm/ })).toBeInTheDocument();
    await waitFor(() => expect(wallet.listenerCount()).toBe(1));
    act(() => wallet.emitAccounts([other]));

    expect(await screen.findByRole('button', { name: 'Log in to trade 0x2222…2222' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Confirm/ })).toBeNull();
    removeFakeWallet();
  });

  it('the wallet that trades shows no wallet card: Confirm is the action', async () => {
    server.use(...handlers({ agent: { expiry: 1_900_000_000 } }));
    renderWithClient(<BorosPairTicket />);

    expect(await screen.findByRole('button', { name: /Confirm/ })).toBeInTheDocument();
    expect(screen.queryByText('Logged in')).toBeNull();
    expect(screen.queryByText('0x1111…1111')).toBeNull();
    // Log out lives in Settings, not in the ticket.
    expect(screen.queryByRole('button', { name: 'Log out' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Log in to trade/ })).toBeNull();
  });

  it('falls back to the tracked address when no agent is configured', async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      ...handlers({
        onSimulate: (b) => bodies.push(b),
        agent: { configured: false, root: null, rootMasked: null },
      }),
    );
    const user = userEvent.setup();
    renderWithClient(<BorosPairTicket />);

    await fillTicket(user);
    await waitFor(() => expect(bodies.length).toBeGreaterThan(0));
    expect((bodies[0] as { address: string }).address).toBe(ADDRESS);
  });

  it('asks for one only when there is neither an agent nor a tracked address', async () => {
    window.localStorage.clear();
    server.use(...handlers({ agent: { configured: false, root: null, rootMasked: null } }));
    renderWithClient(<BorosPairTicket />);
    // No browser wallet in this test, so the card says how to get one.
    expect(await screen.findByText('Install Rabby or MetaMask, then reload.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Market A')).not.toBeInTheDocument();
  });

  it('states each leg\'s side as a label — a spread has one long and one short', () => {
    // The legs are coupled (§2 flips B whenever A moves) and which side each
    // takes follows from the pair being a spread, so the sides are stated,
    // never offered as a choice.
    server.use(...handlers());
    renderWithClient(<BorosPairTicket />);

    return waitFor(() => {
      const labels = screen.getAllByText(/^(LONG|SHORT)$/);
      expect(labels).toHaveLength(2);
      // One of each — never two legs on the same side.
      expect(new Set(labels.map((l) => l.textContent))).toEqual(new Set(['LONG', 'SHORT']));
    });
  });

  it('lists one option per market whatever its maturity, names its collateral, and drops a different collateral', async () => {
    // §2: the markets come first — one option per venue market for the coin,
    // whatever its maturity — and once a leg is picked the other lists only
    // markets sharing its collateral.
    const user = userEvent.setup();
    server.use(...handlers());
    renderWithClient(<BorosPairTicket />);
    await waitForOptions(user, 'Market A');
    await pickOption(user, 'Market A', String(HL));
    expect(chip('Coin', 'ETH')).toHaveAttribute('aria-pressed', 'true');

    const labels = await optionLabels(user, 'Market B');
    // Collateral named, no date — and a market at another maturity is still a market.
    expect(labels).toEqual(['Binance ETHUSDT · USDT', 'Bybit ETH · USDT']);
  });

  it('leads with the estimated spread and shows the worst case beneath it', async () => {
    const user = userEvent.setup();
    server.use(...handlers());
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    expect(await screen.findByText('Est. spread after settlement fees')).toBeInTheDocument();
    expect(screen.getByText('4.50%')).toBeInTheDocument(); // estimate — the lead
    // Both are net; the pre-cost 4.8% must appear nowhere. That the figures
    // ARE net is the property worth pinning — the caption saying so was
    // removed as noise, but a gross number leaking here would be a bug.
    expect(screen.queryByText('4.80%')).not.toBeInTheDocument();
  });

  it('offers the SIZE the collateral funds, not the collateral: both legs out of one cross bucket', async () => {
    // 500 USDT free; opening costs 0.03 per unit on HL and 0.02 on Binance.
    // As a pair both come out of the one cross bucket: 500 / 0.05 = 10,000
    // per leg. Alone, HL funds 500 / 0.03 ≈ 16,667.
    const user = userEvent.setup();
    server.use(
      ...handlers({
        ctx: {
          markets: [
            marketRow({ openCostPerSize: 0.03 }),
            marketRow({ marketId: BN, name: 'Binance ETHUSDT 31 Aug 2026', venue: 'Binance', midApr: 0.045, openCostPerSize: 0.02 }),
          ],
          crossByToken: [{ tokenId: 3, available: 500 }],
        },
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);
    const slider = await screen.findByRole('slider', { name: 'Share of max size' });
    expect(slider.getAttribute('title')).toMatch(/^Max 10,000 USDT — /);
    // The typed 100,000 is past the max, so the slider already sits at 100.
    fireEvent.change(slider, { target: { value: '50' } });
    expect((screen.getByLabelText(/^Size per market/) as HTMLInputElement).value).toBe('5000');
    fireEvent.change(slider, { target: { value: '100' } });
    expect((screen.getByLabelText(/^Size per market/) as HTMLInputElement).value).toBe('10000');

    await user.click(screen.getByRole('radio', { name: 'Single' }));
    await waitFor(() =>
      expect(screen.getByRole('slider', { name: 'Share of max size' }).getAttribute('title')).toMatch(/^Max 16,666\.6/),
    );
  });

  it('Single mode sends one leg, borrowing an eligible partner for the pair shape', async () => {
    // The route refuses a request whose legs name the same market, and will
    // not walk either book for one — so a single-leg ticket borrows a real
    // partner and zeroes it with onlyLeg rather than duplicating leg A.
    const user = userEvent.setup();
    const bodies: Record<string, unknown>[] = [];
    server.use(...handlers({ onSimulate: (b) => bodies.push(b) }));
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);
    await waitFor(() => expect(bodies.length).toBeGreaterThan(0));

    await user.click(screen.getByRole('radio', { name: 'Single' }));
    await waitFor(() => {
      const last = bodies[bodies.length - 1] as { onlyLeg?: number; legs: { marketId: number }[] };
      expect(last.onlyLeg).toBe(0);
      // A real second market, never a duplicate of leg A.
      expect(last.legs[1].marketId).not.toBe(last.legs[0].marketId);
    });
  });

  it('Single mode sends the leg alone when no other single shares its collateral and date', async () => {
    const user = userEvent.setup();
    const bodies: Record<string, unknown>[] = [];
    server.use(
      ...handlers({
        onSimulate: (b) => bodies.push(b),
        ctx: {
          markets: [
            marketRow(),
            marketRow({ marketId: BN, name: 'Binance ETHUSDT 31 Aug 2026', venue: 'Binance', maturity: MATURITY + 86_400 }),
          ],
        },
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);
    await user.click(screen.getByRole('radio', { name: 'Single' }));
    await waitFor(() => {
      const last = bodies[bodies.length - 1] as { onlyLeg?: number; legs: { marketId: number }[] };
      expect(last.legs.map((l) => l.marketId)).toEqual([HL]);
      expect(last.onlyLeg).toBeUndefined();
    });
  });

  it('seeds the tolerance from half each market\'s max rate deviation', async () => {
    // The venue caps how far one trade may move the rate; a bound wider than
    // that can never fill, so half of it is the natural default. Across a
    // spread both legs must clear their own cap, so the seed is the mean of
    // the two halves — floored to 1 s.f. so it never rounds UP past the cap.
    const user = userEvent.setup();
    const bodies: Record<string, unknown>[] = [];
    server.use(
      ...handlers({
        onSimulate: (b) => bodies.push(b),
        ctx: {
          markets: [
            marketRow({ maxRateDeviationApr: 0.0164 }),
            marketRow({
              marketId: BN,
              name: 'Binance ETHUSDT 31 Aug 2026',
              venue: 'Binance',
              midApr: 0.045,
              maxRateDeviationApr: 0.0164,
            }),
          ],
        },
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);
    await waitFor(() => expect(bodies.length).toBeGreaterThan(0));

    // 1.64% cap ⇒ half is 0.82% ⇒ floored to 1 s.f. = 0.8% = 0.008 APR.
    const last = bodies[bodies.length - 1] as { legs: { slippageApr: number }[] };
    expect(last.legs[0].slippageApr).toBeCloseTo(0.008, 9);
  });

  it('sends the tolerance as an APR fraction derived from a PERCENT, per leg', async () => {
    const user = userEvent.setup();
    const bodies: Record<string, unknown>[] = [];
    server.use(...handlers({ onSimulate: (b) => bodies.push(b) }));
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);
    await waitFor(() => expect(bodies.length).toBeGreaterThan(0));

    // The seed is half each market's max rate deviation; this fixture carries
    // no cap, so it falls back to 0.25% → 0.0025 APR on both legs.
    const first = bodies[bodies.length - 1] as { legs: { slippageApr: number }[] };
    expect(first.legs[0].slippageApr).toBeCloseTo(0.0025, 9);
    expect(first.legs[1].slippageApr).toBeCloseTo(0.0025, 9);

    // Per-leg override: leg A alone widens.
    // The tolerance controls sit behind the "Max:" disclosure now.
    await user.click(screen.getByTitle(/Max slippage per market|Change max slippage/));
    await user.click(screen.getByRole('button', { name: 'Set each market separately' }));
    const slipA = screen.getByLabelText('Market A %');
    await user.clear(slipA);
    await user.type(slipA, '0.8');

    await waitFor(() => {
      const last = bodies[bodies.length - 1] as { legs: { slippageApr: number }[] };
      expect(last.legs[0].slippageApr).toBeCloseTo(0.008, 9);
      expect(last.legs[1].slippageApr).toBeCloseTo(0.0025, 9);
    });
  });

  it('shows the position arithmetic against the whole netted position', async () => {
    const user = userEvent.setup();
    server.use(
      ...handlers({
        sim: {
          legs: [simLeg({
            sizing: {
              currentSize: 150_000,
              deltaSize: -100_000,
              resultingSize: 50_000,
              opposing: true,
              flips: false,
              clampedToClose: false,
              orderSide: 'short',
            },
          }), simulation().legs[1]],
        },
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    // Presented as "current → resulting" per leg, the way the Boros app shows
    // it: the heading and the three-column grid are gone, so what is pinned is
    // that each market's ENDING position is on screen and that the netting
    // rule is still stated somewhere the user can reach it.
    expect((await screen.findAllByTitle(/whole position there/i)).length).toBe(2);
    expect(screen.getAllByText(/→/).length).toBeGreaterThan(0);
    const netted = (await screen.findAllByTitle(/whole position there/i))[0];
    expect(netted).toHaveTextContent(/150,000/);
    expect(netted).toHaveTextContent(/50,000/);
  });

  it('Can it fund? shows on an open and hides in Reduce-only mode', async () => {
    const user = userEvent.setup();
    server.use(...handlers({}));
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);
    expect(await screen.findByRole('region', { name: 'Can it fund?' })).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'Reduce-only' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Can it fund?' })).toBeNull());
    await user.click(screen.getByRole('checkbox', { name: 'Reduce-only' }));
    expect(await screen.findByRole('region', { name: 'Can it fund?' })).toBeInTheDocument();
  });

  it('Can it fund? stays when the trade can fund: a tick and available margin before → after, the top-up beside it in the summary', async () => {
    const user = userEvent.setup();
    server.use(...handlers({ gate: { funding: [{ marketId: null, availableBefore: 5_000, availableAfter: 3_680, suggestedTopUp: 200 }] } }));
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);
    const after = await screen.findByRole('region', { name: 'Summary' });
    await waitFor(() => expect(after).toHaveTextContent(/Suggested top-up amount\s*\+200/));
    const card = screen.getByRole('region', { name: 'Can it fund?' });
    await waitFor(() => expect(within(card).getByRole('img', { name: 'Enough margin' })).toHaveClass('text-grass'));
    expect(card).toHaveTextContent(/Available margin\s*5,000\s*→\s*3,680 USDT/);
    expect(after).toContainElement(card);
    // Slippage is already in the est. spread: no dollar figure, no total.
    expect(after).toHaveTextContent(/SlippageEst\. (—|\d[\d.]*%) \/ Max \d[\d.]*% APRTrade fee/);
    expect(after).not.toHaveTextContent('Total cost');
  });

  it('Can it fund? when short shows a red cross, the available margin now and the top-up with its account', async () => {
    const user = userEvent.setup();
    server.use(...handlers({ gate: { funding: [{ marketId: null, availableBefore: 1_000, availableAfter: -320, suggestedTopUp: 500 }] } }));
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);
    const card = await screen.findByRole('region', { name: 'Can it fund?' });
    await waitFor(() => expect(card).toHaveTextContent(/Top up\s*320 USDT ≈ \$320 · Cross/));
    expect(card).toHaveTextContent(/Available margin\s*1,000 USDT/);
    expect(card).not.toHaveTextContent('→');
    expect(within(card).getByRole('img', { name: /./ })).toHaveClass('text-guava');
    const after = screen.getByRole('region', { name: 'Summary' });
    expect(after).toHaveTextContent(/Suggested top-up amount\s*\+500/);
    expect(after).toContainElement(card);
  });

  it('blocks confirm behind the acknowledgement, and retracts it when the trade changes', async () => {
    const user = userEvent.setup();
    server.use(
      ...handlers({
        gate: {
          requiresAcknowledgement: true,
          opposingLegs: [0],
          blockers: [{ code: 'flip-unacknowledged', message: 'Tick the acknowledgement.' }],
        },
        sim: {
          legs: [simLeg({
            sizing: {
              currentSize: 40_000,
              deltaSize: -100_000,
              resultingSize: -60_000,
              opposing: true,
              flips: true,
              clampedToClose: false,
              orderSide: 'short',
            },
          }), simulation().legs[1]],
        },
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    const box = await screen.findByRole('checkbox', { name: /I understand/ });
    // The copy names the market, the held size and what happens to it.
    expect(screen.getByText(/closes my existing Hyperliquid ETH 31 Aug 2026 long position of 40,000/i))
      .toBeInTheDocument();
    expect(screen.getByText(/opens 60,000 USDT in the opposite direction/i)).toBeInTheDocument();
    expect(box).not.toBeChecked();

    await user.click(box);
    expect(box).toBeChecked();

    // Changing the size changes WHAT is being acknowledged — it must not carry.
    await user.type(screen.getByLabelText(/^Size per market/), '0');
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /I understand/ })).not.toBeChecked());
  });

  it('names the venue and both markets before anything is sent', async () => {
    const user = userEvent.setup();
    server.use(...handlers());
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    const confirm = await screen.findByRole('button', { name: /2 Boros market orders/i });
    expect(confirm).toBeInTheDocument();
    // The button states the COUNT ("2 Boros market orders"); the market cards
    // name the two markets, so the selects carry them by accessible name.
    expect(screen.getByLabelText('Market A')).toHaveTextContent('Hyperliquid ETH · USDT');
    expect(screen.getByLabelText('Market B')).toHaveTextContent('Binance ETHUSDT · USDT');
    // Atomic acceptance is the promise; a full fill is NOT. Both halves must
    // still be stated together — overselling the batch is the failure mode —
    // so the hover is asserted to carry BOTH clauses, not just the reassuring
    // one. It now lives on the confirm control itself.
    const atomicity = confirm.getAttribute("title") ?? "";
    expect(atomicity).toMatch(/Sent together/i);
    expect(atomicity).toMatch(/can still fill short/i);
  });

  it('blocks a size the books cannot fill whole, and offers the largest that does', async () => {
    // Orders are fill-or-kill: no part fill, so no "would be left unhedged".
    const user = userEvent.setup();
    const sizes: unknown[] = [];
    server.use(
      ...handlers({
        sim: { hedgedSize: 60_000, unhedgedSize: 40_000 },
        gate: {
          blockers: [
            {
              code: 'insufficient-depth',
              leg: 1,
              message: 'Binance ETHUSDT 31 Aug 2026: not enough liquidity to fill this size whole.',
              maxSize: 60_123.456,
            },
          ],
        },
        onSimulate: (body) => sizes.push((body.legs as { size: number }[])[0].size),
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    // The button says why, disabled, as the Boros app does; the box under
    // the estimate keeps only the size that fills.
    expect(await screen.findByRole('button', { name: 'Insufficient liquidity' })).toBeDisabled();
    expect(screen.getByText('Max fillable size:')).toBeInTheDocument();
    expect(screen.queryByText(/not enough liquidity to fill this size whole/)).not.toBeInTheDocument();
    expect(screen.queryByText(/would be left unhedged/)).not.toBeInTheDocument();
    // Rounded DOWN, never up past what fills.
    await user.click(screen.getByRole('button', { name: '60,120 USDT' }));
    expect(screen.getByLabelText(/^Size per market/)).toHaveValue('60120');
    await waitFor(() => expect(sizes).toContain(60_120));
  });

  it('renders ETH-collateral sizes at real precision, never rounded to 0', async () => {
    // The bug this pins: a 0.01 ETH ticket showed "0" everywhere — est. fill,
    // margin, trade and resulting position — because the columns were formatted
    // at a fixed 0dp that only suits USDT-scale numbers.
    const user = userEvent.setup();
    server.use(
      ...handlers({
        sim: {
          collateral: 'ETH',
          collateralPriceUsd: 3_000,
          legs: [simLeg({
            estFillSize: 0.01,
            marginRequired: 0.00042,
            sizing: {
              currentSize: 0,
              deltaSize: -0.01,
              resultingSize: -0.01,
              opposing: false,
              flips: false,
              clampedToClose: false,
              orderSide: 'short',
            },
          }), simLeg({
            marketId: BN,
            direction: 'long',
            estFillSize: 0.01,
            marginRequired: 0.00031,
            sizing: {
              currentSize: 0,
              deltaSize: 0.01,
              resultingSize: 0.01,
              opposing: false,
              flips: false,
              clampedToClose: false,
              orderSide: 'long',
            },
          })],
          marginRequiredTotal: 0.00073,
          hedgedSize: 0.01,
        },
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    await screen.findByText('Est. spread after settlement fees');
    // The COMBINED margin survives at ETH scale; the per-leg margins are its
    // hover.
    expect(screen.getByText(/0\.00073/)).toBeInTheDocument();
    // The position lines keep their MAGNITUDE at this scale — direction is
    // carried by colour now, so the sign is gone but "0.01" must not round
    // away to a bare 0, which is the actual bug this pins.
    expect(screen.getAllByText(/0\.01/).length).toBeGreaterThan(0);
    expect(screen.queryByText('0 → 0')).not.toBeInTheDocument();
    // Opposite sides stay distinguishable: one leg green, one red.
    const long = document.querySelectorAll('.text-emerald-300');
    const short = document.querySelectorAll('.text-rose-300');
    expect(long.length).toBeGreaterThan(0);
    expect(short.length).toBeGreaterThan(0);
  });

  it('groups whale-scale sizes with thousands commas, never bare or compact', async () => {
    const user = userEvent.setup();
    server.use(
      ...handlers({
        sim: {
          collateral: 'ETH',
          collateralPriceUsd: 3_000,
          legs: [simLeg({
            sizing: {
              currentSize: 0,
              deltaSize: -4_100,
              resultingSize: -4_100,
              opposing: false,
              flips: false,
              clampedToClose: false,
              orderSide: 'short',
            },
          }), simLeg({
            marketId: BN,
            marketName: 'Binance ETHUSDT 31 Aug 2026',
            venue: 'Binance',
            direction: 'long',
            sizing: {
              currentSize: 0,
              deltaSize: 4_100,
              resultingSize: 4_100,
              opposing: false,
              flips: false,
              clampedToClose: false,
              orderSide: 'long',
            },
          })],
          hedgedSize: 4_100,
        },
      }),
    );
    const { container } = renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    await screen.findByText('Est. spread after settlement fees');
    expect(screen.getAllByText(/4,100/).length).toBeGreaterThan(0);
    expect(container.textContent).not.toContain('4100');
    expect(container.textContent).not.toContain('4.1k');
  });

  it('groups a 12,345,678.9 ETH size in full, never scientific or compact', async () => {
    const user = userEvent.setup();
    server.use(
      ...handlers({
        sim: {
          collateral: 'ETH',
          collateralPriceUsd: 3_000,
          legs: [simLeg({
            sizing: {
              currentSize: 0,
              deltaSize: -12_345_678.9,
              resultingSize: -12_345_678.9,
              opposing: false,
              flips: false,
              clampedToClose: false,
              orderSide: 'short',
            },
          }), simLeg({
            marketId: BN,
            marketName: 'Binance ETHUSDT 31 Aug 2026',
            venue: 'Binance',
            direction: 'long',
            sizing: {
              currentSize: 0,
              deltaSize: 12_345_678.9,
              resultingSize: 12_345_678.9,
              opposing: false,
              flips: false,
              clampedToClose: false,
              orderSide: 'long',
            },
          })],
          hedgedSize: 12_345_678.9,
        },
      }),
    );
    const { container } = renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    await screen.findByText('Est. spread after settlement fees');
    expect(screen.getAllByText(/12,345,678\.9/).length).toBeGreaterThan(0);
    expect(container.textContent).not.toMatch(/e\+/i);
    expect(container.textContent).not.toContain('12345678.9');
    expect(container.textContent).not.toContain('12,345,679');
    expect(container.textContent).not.toMatch(/12M\b/);
  });

  it('shows the venue’s own words when a leg is rejected outright', async () => {
    // 'rejected' is the catch-all: without the message the user gets a
    // one-word label and no way to tell what went wrong.
    const user = userEvent.setup();
    server.use(
      ...handlers({
        execute: () =>
          HttpResponse.json(
            env({
              result: {
                legs: [{
                  marketId: HL,
                  direction: 'short',
                  filledSize: 0,
                  shortfallSize: 0.01,
                  execApr: null,
                  feeSize: null,
                  failure: { code: 'rejected', message: 'MarketNotEntered(155)' },
                }, {
                  marketId: BN,
                  direction: 'long',
                  filledSize: 0,
                  shortfallSize: 0.01,
                  execApr: null,
                  feeSize: null,
                  failure: { code: 'rejected', message: 'MarketNotEntered(158)' },
                }],
                hedgedSize: 0,
                unhedgedSize: 0,
                unhedgedLeg: null,
                realisedSpreadApr: null,
                partial: true,
                allLegsSubmitted: true,
              },
              estimate: simulation(),
              warnings: [],
            }),
          ),
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    const confirm = await screen.findByRole('button', { name: /2 Boros market orders/i });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(screen.queryByRole('status')).toBeInTheDocument(), { timeout: 3_000 });

    const report = within(screen.getByRole('status'));
    expect(report.getAllByText('Rejected').length).toBe(2);
    // The actual venue error, verbatim — that is the whole diagnostic.
    expect(report.getAllByText('MarketNotEntered(155)').length).toBe(1);
    expect(report.getAllByText(/its own message is below/i).length).toBe(2);
  });

  it('names a gas failure as gas, not as margin', async () => {
    const user = userEvent.setup();
    const failed = (marketId: number, direction: string) => ({
      marketId,
      direction,
      filledSize: 0,
      shortfallSize: 100_000,
      execApr: null,
      feeSize: null,
      failure: { code: 'no-gas', message: 'Top up at least ~$10 to trade' },
    });
    server.use(
      ...handlers({
        execute: () =>
          HttpResponse.json(
            env({
              result: {
                legs: [failed(HL, 'short'), failed(BN, 'long')],
                hedgedSize: 0,
                unhedgedSize: 0,
                unhedgedLeg: null,
                realisedSpreadApr: null,
                partial: true,
                allLegsSubmitted: true,
              },
              estimate: simulation(),
              warnings: [],
            }),
          ),
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    const confirm = await screen.findByRole('button', { name: /2 Boros market orders/i });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(screen.queryByRole('status')).toBeInTheDocument(), { timeout: 3_000 });

    const report = within(screen.getByRole('status'));
    expect(report.getAllByText('No prepaid gas').length).toBe(2);
    expect(report.getAllByText(/kept apart from collateral/i).length).toBe(2);
  });

  it('renders nothing about gas when the balance covers the order', async () => {
    const user = userEvent.setup();
    server.use(...handlers({ gasBalanceUsd: 25 }));
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    // Pair ticket: the fee covers both legs, and the label says so.
    await screen.findByText('Trade fee · 2 markets');
    expect(screen.queryByText(/prepaid gas/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Top up gas/i })).not.toBeInTheDocument();
  });

  it('says an unreadable gas balance is unknown, and offers no top-up for it', async () => {
    const user = userEvent.setup();
    server.use(
      ...handlers({
        gasBalanceUsd: null,
        gate: {
          warnings: [
            'Prepaid gas on this Boros account could not be read, so this order may still be refused for gas. This is gas, not trading collateral: topping up your margin will not fix it.',
          ],
        },
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    expect(await screen.findByText(/could not be read/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Top up gas/i })).not.toBeInTheDocument();
  });

  /** This used to be a blocker, and it was a dead end: the only remedy was a
   * top-up the ticket refused to send until you had already made it. The order
   * now carries its own, so an empty balance is said and not enforced. */
  it('says an empty gas balance tops itself up, and does not block the confirm', async () => {
    const user = userEvent.setup();
    server.use(
      ...handlers({
        gasBalanceUsd: 0,
        gate: {
          warnings: [
            'Prepaid gas on this Boros account is empty, so this order tops it up as it sends. That takes about $1.00 from your Boros USDT balance, on top of the margin for these legs.',
          ],
        },
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    expect(await screen.findByText(/tops it up as it sends/i)).toBeInTheDocument();
    expect(screen.getByText(/Boros USDT balance/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Confirm/i })).toBeEnabled();
  });

  it('offers no manual top-up on a low balance: the order tops itself up', async () => {
    const user = userEvent.setup();
    server.use(
      ...handlers({
        gasBalanceUsd: 0.05,
        gate: {
          warnings: [
            'Prepaid gas on this Boros account is low, about $0.05, so this order tops it up as it sends.',
          ],
        },
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    expect(await screen.findByText(/tops it up as it sends/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Top up gas/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /Top up gas/i })).toBeNull();
    expect(screen.getByRole('button', { name: /Confirm/i })).toBeEnabled();
  });

  it('says reduce-only is enforced by sizing, not by the venue', async () => {
    const user = userEvent.setup();
    server.use(...handlers());
    renderWithClient(<BorosPairTicket />);
    await waitForOptions(user, 'Market A');
    // The option's accessible name carries its "reduce-only" sub-label.
    await user.click(screen.getByRole('checkbox', { name: 'Reduce-only' }));
    // Whose guarantee "reduce-only" is still qualified — on the badge that
    // makes the claim, instead of a paragraph shown every time Close is picked.
    expect(screen.getByTitle(/Boros has no reduce-only order/i)).toBeInTheDocument();
  });

  it('surfaces a server blocker with its shortfall framed as a top-up', async () => {
    const user = userEvent.setup();
    server.use(
      ...handlers({
        gate: {
          blockers: [
            {
              code: 'cross-short-margin',
              message: 'Cross margin is short 320.00 USDT for both legs together.',
              shortfall: 320,
            },
          ],
        },
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    expect(await screen.findByText(/Cross margin is short 320.00 USDT/)).toBeInTheDocument();
    // One line: the message carries the whole meaning ("short X to open
    // both legs"), so the second sentence was removed.
    expect(screen.queryByText(/that is the top-up/i)).not.toBeInTheDocument();
  });

  it('sends an isolated leg to Boros — no close button this app could never honour', async () => {
    const user = userEvent.setup();
    server.use(
      ...handlers({
        gate: {
          blockers: [
            {
              code: 'isolated-must-switch',
              leg: 0,
              marketId: HL,
              message:
                'Hyperliquid ETH 31 Aug 2026 is on isolated margin with an open position/order. Switch it to cross margin to trade this pair.',
            },
          ],
        },
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    expect(await screen.findByText(/Switch it to cross margin/i)).toBeInTheDocument();
    // The close route refuses an isolated position, so the remedy is a link
    // to the market on Boros — the old hold button could only ever fail.
    expect(screen.getByRole('link', { name: 'on Boros' })).toHaveAttribute(
      'href',
      `https://boros.pendle.finance/markets/${HL}`,
    );
    expect(screen.queryByRole('button', { name: /Cancel orders & close position/i })).not.toBeInTheDocument();
  });

  it('reports a partial fill as a residual with three follow-up actions', async () => {
    const user = userEvent.setup();
    server.use(
      ...handlers({
        execute: () =>
          HttpResponse.json(
            env({
              result: {
                legs: [{
                  marketId: HL,
                  direction: 'short',
                  filledSize: 60_000,
                  shortfallSize: 40_000,
                  execApr: 0.089,
                  feeSize: 2,
                  failure: { code: 'insufficient-depth', message: 'thin' },
                }, { marketId: BN, direction: 'long', filledSize: 100_000, shortfallSize: 0, execApr: 0.042, feeSize: 4, failure: null }],
                hedgedSize: 60_000,
                unhedgedSize: 40_000,
                unhedgedLeg: 1,
                realisedSpreadApr: 0.044,
                partial: true,
                allLegsSubmitted: true,
              },
              estimate: simulation(),
              warnings: [],
            }),
          ),
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    const confirm = await screen.findByRole('button', { name: /2 Boros market orders/i });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    // Hold-to-confirm: press, wait out the gate, release.
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(screen.queryByRole('status')).toBeInTheDocument(), { timeout: 3_000 });

    const report = within(screen.getByRole('status'));
    expect(report.getByText('Partly filled')).toBeInTheDocument();
    expect(report.getByText(/40,000 USDT on market B is unhedged/i)).toBeInTheDocument();
    expect(report.getByText(/not enough depth/i)).toBeInTheDocument();
    expect(report.getByText(/^Binance ETHUSDT 31 Aug 2026 · /)).toBeInTheDocument();
    expect(report.queryByText(/^Leg [AB] · /)).not.toBeInTheDocument();
    expect(report.queryByText('Fee')).not.toBeInTheDocument();
    for (const label of ['Complete now at market', 'Retry', 'Leave it']) {
      expect(report.getByRole('button', { name: label })).toBeInTheDocument();
    }
  });

  it('reads as a ONE-leg trade when the simulation sizes the other leg to zero, whatever the toggle says', async () => {
    // Pair mode, but leg B is already at its target: it walks no book and has
    // no rate. The readouts used to take the pair branch — "Estimated spread —",
    // "Max" = both tolerances, fee "(2 legs)" — for an order that is one leg.
    const user = userEvent.setup();
    server.use(
      ...handlers({
        sim: {
          legs: [simulation().legs[0], simLeg({
            marketId: BN,
            marketName: 'Binance ETHUSDT 31 Aug 2026',
            venue: 'Binance',
            direction: 'long',
            execApr: null,
            worstApr: null,
            marginRequired: null,
            sizing: { currentSize: 100_000, deltaSize: 0, resultingSize: 100_000, opposing: false, flips: false, clampedToClose: false, orderSide: 'long' },
          })],
          estSpreadApr: null,
          worstSpreadApr: null,
          slippageApr: null,
        },
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    expect(await screen.findByText('Estimated rate')).toBeInTheDocument();
    expect(screen.queryByText('Est. spread after settlement fees')).not.toBeInTheDocument();
    expect(screen.queryByText('Trade fee · 2 markets')).not.toBeInTheDocument();
  });

  it('a pair that came back with NO imbalance offers Retry, never Complete', async () => {
    // Both legs failed: partial, but nothing is unhedged and there is no
    // deficient leg. "Complete now" used to default that null to leg A and
    // arm a single leg at the full target size — a naked rate bet.
    const user = userEvent.setup();
    const bothFailed = (marketId: number, direction: 'short' | 'long') => ({
      marketId,
      direction,
      filledSize: 0,
      shortfallSize: 100_000,
      execApr: null,
      feeSize: null,
      failure: { code: 'insufficient-depth', message: 'batch reverted' },
    });
    server.use(
      ...handlers({
        execute: () =>
          HttpResponse.json(
            env({
              result: {
                legs: [bothFailed(HL, 'short'), bothFailed(BN, 'long')],
                hedgedSize: 0,
                unhedgedSize: 0,
                unhedgedLeg: null,
                realisedSpreadApr: null,
                partial: true,
                allLegsSubmitted: true,
              },
              estimate: simulation(),
              warnings: [],
            }),
          ),
      }),
    );
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    const confirm = await screen.findByRole('button', { name: /2 Boros market orders/i });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(screen.queryByRole('status')).toBeInTheDocument(), { timeout: 3_000 });

    const report = within(screen.getByRole('status'));
    expect(report.queryByRole('button', { name: 'Complete now at market' })).not.toBeInTheDocument();
    expect(report.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('completes the DEFICIENT leg only — never re-arms both', async () => {
    const user = userEvent.setup();
    const bodies: Record<string, unknown>[] = [];
    server.use(...handlers({ onSimulate: (b) => bodies.push(b), execute: partialExecute }));
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    const confirm = await screen.findByRole('button', { name: /2 Boros market orders/i });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(screen.queryByRole('status')).toBeInTheDocument(), { timeout: 3_000 });

    await user.click(screen.getByRole('button', { name: 'Complete now at market' }));

    // Leg B carries the surplus, so leg A is the one still short — arming both
    // at 40k (the old behaviour) would have grown the book at the same
    // imbalance and doubled the exposure.
    expect(screen.getByLabelText(/^Size per market/)).toHaveValue('40000');
    expect(screen.getByText(/Completing market A only/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /complete market A/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /2 Boros market orders/i })).not.toBeInTheDocument();

    // …and the request says so, so the server trades one leg.
    await waitFor(() => {
      const last = bodies[bodies.length - 1] as { onlyLeg?: number; legs: { size: number }[] };
      expect(last.onlyLeg).toBe(0);
      expect(last.legs[0].size).toBe(40_000);
    });
  });

  describe('a completion trades only the part-filled pair', () => {
    // Leg B filled less, so Complete arms leg B: the leg Single mode hides.
    const legBShort = () =>
      HttpResponse.json(
        env({
          result: {
            legs: [
              { marketId: HL, direction: 'short', filledSize: 100_000, shortfallSize: 0, execApr: 0.089, feeSize: 2, failure: null },
              { marketId: BN, direction: 'long', filledSize: 60_000, shortfallSize: 40_000, execApr: 0.042, feeSize: 4, failure: null },
            ],
            hedgedSize: 60_000,
            unhedgedSize: 40_000,
            unhedgedLeg: 0,
            realisedSpreadApr: 0.044,
            partial: true,
            allLegsSubmitted: true,
          },
          estimate: simulation(),
          warnings: [],
        }),
      );
    const sendPair = async (user: ReturnType<typeof userEvent.setup>) => {
      await fillTicket(user);
      const confirm = await screen.findByRole('button', { name: /2 Boros market orders/i });
      await waitFor(() => expect(confirm).not.toBeDisabled());
      await user.pointer({ keys: '[MouseLeft>]', target: confirm });
      await waitFor(() => expect(screen.getByRole('button', { name: 'Complete now at market' })).toBeInTheDocument(), { timeout: 3_000 });
    };

    it('Complete and Retry wait while the form shows another trade, and complete on the pair once it is back', async () => {
      const user = userEvent.setup();
      const bodies: Record<string, unknown>[] = [];
      server.use(...handlers({ onSimulate: (b) => bodies.push(b), execute: legBShort }));
      renderWithClient(<BorosPairTicket />);
      await sendPair(user);

      await user.click(screen.getByRole('radio', { name: 'Single' }));
      expect(screen.getByRole('button', { name: 'Complete now at market' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled();
      expect(screen.getByText(/no longer shows this trade/)).toBeInTheDocument();

      await user.click(screen.getByRole('radio', { name: 'Pair' }));
      // Complete sets its own size, so an empty box does not block it.
      await user.clear(screen.getByLabelText(/^Size per market/));
      expect(screen.getByRole('button', { name: 'Complete now at market' })).toBeEnabled();
      expect(screen.queryByText(/no longer shows this trade/)).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Complete now at market' }));
      await waitFor(() => {
        const last = bodies[bodies.length - 1] as { onlyLeg?: number; legs: { marketId: number }[] };
        expect(last.onlyLeg).toBe(1);
        expect(last.legs.map((l) => l.marketId)).toEqual([HL, BN]);
      });
    });

    it('an armed completion ends on a switch to Single', async () => {
      const user = userEvent.setup();
      const bodies: Record<string, unknown>[] = [];
      server.use(...handlers({ onSimulate: (b) => bodies.push(b), execute: legBShort }));
      renderWithClient(<BorosPairTicket />);
      await sendPair(user);
      await user.click(screen.getByRole('button', { name: 'Complete now at market' }));
      expect(screen.getByText(/Completing market B only/i)).toBeInTheDocument();

      await user.click(screen.getByRole('radio', { name: 'Single' }));
      expect(screen.queryByText(/Completing market B only/i)).not.toBeInTheDocument();
      // The 40k residual was for leg B; on leg A it would widen the gap.
      expect(screen.getByLabelText(/^Size/)).toHaveValue('');
    });

    it('dismissing the report after a completion sends both markets next time', async () => {
      const user = userEvent.setup();
      const bodies: Record<string, unknown>[] = [];
      // The completion sends leg B alone, and its report has that one leg.
      let sends = 0;
      const execute = () =>
        ++sends === 1
          ? legBShort()
          : HttpResponse.json(
              env({
                result: {
                  legs: [{ marketId: BN, direction: 'long', filledSize: 30_000, shortfallSize: 10_000, execApr: 0.042, feeSize: 1, failure: null }],
                  hedgedSize: 0,
                  unhedgedSize: 0,
                  unhedgedLeg: null,
                  realisedSpreadApr: null,
                  partial: true,
                  allLegsSubmitted: true,
                },
                estimate: simulation(),
                warnings: [],
              }),
            );
      server.use(...handlers({ onSimulate: (b) => bodies.push(b), execute }));
      renderWithClient(<BorosPairTicket />);
      await sendPair(user);
      await user.click(screen.getByRole('button', { name: 'Complete now at market' }));
      expect(screen.getByText(/Completing market B only/i)).toBeInTheDocument();

      // The completion part-fills too; the trader dismisses it.
      const confirm = await screen.findByRole('button', { name: /complete market B/i });
      await waitFor(() => expect(confirm).not.toBeDisabled());
      await user.pointer({ keys: '[MouseLeft>]', target: confirm });
      await user.click(await screen.findByRole('button', { name: 'Dismiss' }, { timeout: 3_000 }));

      expect(screen.queryByText(/Completing market B only/i)).not.toBeInTheDocument();
      await user.type(screen.getByLabelText(/^Size per market/), '1000');
      await waitFor(() => {
        const last = bodies[bodies.length - 1] as { onlyLeg?: number | null };
        expect(last.onlyLeg ?? null).toBeNull();
      });
    });

    it("a card's Open ends the report and starts the card's trade", async () => {
      const user = userEvent.setup();
      server.use(...handlers({ execute: legBShort }));
      renderWithClient(
        <BorosPrefillHarness prefill={{ base: 'ETH', longVenue: 'Binance', shortVenue: 'Hyperliquid', size: 1000 }} />,
      );
      await sendPair(user);

      await user.click(screen.getByRole('button', { name: 'fire' }));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Complete now at market' })).not.toBeInTheDocument());
      expect(screen.getByRole('button', { name: /Boros market order/i })).toBeInTheDocument();
    });
  });

  it('retries only the LEG that fell short — never on top of a finished fill', async () => {
    const user = userEvent.setup();
    const bodies: Record<string, unknown>[] = [];
    server.use(...handlers({ onSimulate: (b) => bodies.push(b), execute: partialExecute }));
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    const confirm = await screen.findByRole('button', { name: /2 Boros market orders/i });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(screen.queryByRole('status')).toBeInTheDocument(), { timeout: 3_000 });

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    // Leg A fell 40k short and leg B filled in FULL — re-arming BOTH legs at
    // 40k would trade 40k on top of leg B's finished fill. Only the short leg
    // re-arms, as a single-leg completion.
    expect(screen.getByLabelText(/^Size per market/)).toHaveValue('40000');
    expect(screen.getByText(/Completing market A only/i)).toBeInTheDocument();
  });

  it('retries BOTH legs at the smaller shortfall when both fell short', async () => {
    /** Leg A 60k of 100k, leg B 75k of 100k — both short, by different amounts. */
    const bothShort = () =>
      HttpResponse.json(
        env({
          result: {
            legs: [{ marketId: HL, direction: 'short', filledSize: 60_000, shortfallSize: 40_000, execApr: 0.089, feeSize: 2, failure: null }, { marketId: BN, direction: 'long', filledSize: 75_000, shortfallSize: 25_000, execApr: 0.042, feeSize: 3, failure: null }],
            hedgedSize: 60_000,
            unhedgedSize: 15_000,
            unhedgedLeg: 1,
            realisedSpreadApr: 0.044,
            partial: true,
            allLegsSubmitted: true,
          },
          estimate: simulation(),
          warnings: [],
        }),
      );
    const user = userEvent.setup();
    server.use(...handlers({ execute: bothShort }));
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    const confirm = await screen.findByRole('button', { name: /2 Boros market orders/i });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(screen.queryByRole('status')).toBeInTheDocument(), { timeout: 3_000 });

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    // One shared size must not overshoot EITHER leg's own gap, so the smaller
    // shortfall re-arms both; the leftover imbalance is what Complete is for.
    expect(screen.getByLabelText(/^Size per market/)).toHaveValue('25000');
    expect(screen.queryByText(/Completing leg/i)).not.toBeInTheDocument();
  });

  it('blocks confirm when the QUOTE has sat too long — not on server clock skew', async () => {
    // /simulate judges freshness against the timestamp it just made, so its age
    // is always 0 there — only the client can catch a quote going cold, and it
    // must measure on ONE clock (its own receive time): a fresh quote from a
    // server whose clock runs a minute behind must NOT read as stale.
    const user = userEvent.setup();
    server.use(...handlers({ simulatedAtMs: Date.now() - 60_000 }));
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    const confirm = await screen.findByRole('button', { name: /2 Boros market orders/i });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    expect(screen.queryByText(/quote is out of date/i)).not.toBeInTheDocument();

    // Now let the quote actually sit: further refetches fail (keeping the last
    // good quote and its receive time) while the client clock runs past the
    // max age — the ticket's own 1s ticker picks the skewed time up.
    server.use(http.post('/api/boros/pair/simulate', () => HttpResponse.error()));
    const realNow = Date.now.bind(Date);
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 13_000);
    try {
      expect(await screen.findByText(/quote is out of date/i, undefined, { timeout: 3_000 })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /2 Boros market orders/i })).toBeDisabled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('sends distinct idempotency keys, one per leg', async () => {
    const user = userEvent.setup();
    const sent: Record<string, unknown>[] = [];
    server.use(...handlers({ onExecute: (b) => sent.push(b) }));
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    const confirm = await screen.findByRole('button', { name: /2 Boros market orders/i });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(sent.length).toBe(1), { timeout: 3_000 });

    const body = sent[0] as { legs: { clientOrderId?: string }[] };
    expect(body.legs[0].clientOrderId).toBeTruthy();
    expect(body.legs[1].clientOrderId).toBeTruthy();
    expect(body.legs[0].clientOrderId).not.toBe(body.legs[1].clientOrderId);
  });
});

describe('BorosPairTicket — data sharing', () => {
  it('records the press with the quote it showed, and the send names it', async () => {
    const user = userEvent.setup();
    const events: Array<Record<string, unknown>> = [];
    const sends: Array<string | null> = [];
    server.use(
      ...handlers({ onExecute: () => undefined }),
      http.post('/api/sharing/events', async ({ request }) => {
        events.push((await request.json()) as Record<string, unknown>);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    server.use(
      http.post('/api/boros/pair/execute', ({ request }) => {
        sends.push(request.headers.get('x-sharing-submit'));
        return HttpResponse.json(env({ result: { legs: [], hedgedSize: 0, unhedgedSize: 0, unhedgedLeg: null, realisedSpreadApr: null, partial: false, filledNothing: false, allLegsSubmitted: true }, estimate: simulation(), warnings: [] }));
      }),
    );
    renderWithClient(<BorosPairTicket />, { sharingOn: true });
    await fillTicket(user);

    const confirm = await screen.findByRole('button', { name: /2 Boros market orders/i });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(sends).toHaveLength(1), { timeout: 3_000 });
    await waitFor(() => expect(events).toHaveLength(1));

    const event = events[0] as { id: string; legs: Array<Record<string, unknown>>; shown: Array<{ key: string; unit: string }>; options: unknown[] };
    expect(event).toMatchObject({ type: 'submit', action: 'open', button: 'boros-pair', coin: 'ETH' });
    expect(event.legs.map((l) => l.marketId)).toEqual([HL, BN]);
    expect(event.legs[0]).toMatchObject({ kind: 'boros', maturity: expect.any(Number), size: 100_000 });
    expect(event.shown).toContainEqual(expect.objectContaining({ key: 'estSpreadApr', unit: 'apr' }));
    expect(event.shown).toContainEqual(expect.objectContaining({ key: 'feesUsd', unit: 'usd' }));
    expect(event.shown).toContainEqual(expect.objectContaining({ key: 'availableBefore', unit: 'coin' }));
    expect(event.shown).toContainEqual(expect.objectContaining({ key: 'availableAfter', unit: 'coin' }));
    expect(event.options).toContainEqual({ key: 'intent', value: 'open' });
    expect(sends).toEqual([event.id]);
  });
});

describe('BorosPairTicket — blocked presses', () => {
  beforeEach(() => resetBlockedSeen());

  it('records a press on a margin-blocked button once, with the margin it needs and has', async () => {
    const user = userEvent.setup();
    const events: Array<Record<string, unknown>> = [];
    server.use(
      ...handlers({
        gate: {
          blockers: [{ code: 'cross-short-margin', message: 'Cross margin is short 320.00 USDT for both legs together.', shortfall: 320, maxSize: 10 }],
        },
      }),
      http.post('/api/sharing/events', async ({ request }) => {
        events.push((await request.json()) as Record<string, unknown>);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    renderWithClient(<BorosPairTicket />, { sharingOn: true });
    await fillTicket(user);
    await screen.findByText(/Cross margin is short 320.00 USDT/);
    const held = screen.getAllByRole('button').find((b) => b.hasAttribute('disabled') && /margin/i.test(b.textContent ?? ''));
    expect(held).toBeTruthy();
    fireEvent.pointerDown(held!);
    fireEvent.pointerDown(held!);
    await waitFor(() => expect(events.filter((e) => e.type === 'blocked')).toHaveLength(1));
    expect(events.find((e) => e.type === 'blocked')).toMatchObject({
      button: 'boros-pair',
      stage: 'press',
      code: 'cross-short-margin',
      coin: 'ETH',
      marginRequired: expect.any(Number),
      pressedAt: expect.any(String),
    });
    expect(events.filter((e) => e.type === 'submit')).toEqual([]);
  });
});

describe('BorosPairTicket — market list', () => {
  it('keeps a held position on an unsupported coin, for closing', async () => {
    server.use(
      ...handlers({
        ctx: context({
          markets: [
            marketRow(),
            marketRow({ marketId: BN, name: 'Binance ETHUSDT 31 Aug 2026', venue: 'Binance', midApr: 0.045 }),
            marketRow({
              marketId: 500,
              name: 'Hyperliquid SOL 31 Aug 2026',
              venue: 'Hyperliquid',
              base: 'SOL',
              tokenId: 9,
              collateral: 'SOL',
              currentSize: 250,
            }),
          ],
        }),
      }),
    );
    renderWithClient(<BorosPairTicket />);
    const user = userEvent.setup();

    await waitForOptions(user, 'Market A');
    expect(await optionLabels(user, 'Market A')).toContain('Hyperliquid SOL · SOL');
  });
});

describe('BorosPairTicket — the size unit', () => {
  it('names the collateral as soon as a leg is picked, before any simulation', async () => {
    // There is no simulation until a size is typed, and a size field labelled
    // "(collateral)" tells the user nothing about what to type into it.
    server.use(...handlers());
    const user = userEvent.setup();
    renderWithClient(<BorosPairTicket />);
    await waitForOptions(user, 'Market A');
    expect(screen.getByText(/^Size per market$/)).toBeInTheDocument();

    await pickOption(user, 'Market A', String(HL));
    expect(screen.getByLabelText('Size per market (USDT)')).toBeInTheDocument();
    expect(screen.queryByText(/\(collateral\)/)).not.toBeInTheDocument();
  });

  it('follows the picked market into another collateral zone', async () => {
    server.use(...handlers());
    const user = userEvent.setup();
    renderWithClient(<BorosPairTicket />);
    await waitForOptions(user, 'Market A');
    await pickOption(user, 'Market A', '400');
    expect(screen.getByLabelText('Size per market (BTC)')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Card cue prefill ("Open the Boros legs") — maturity agreement
// ---------------------------------------------------------------------------

function BorosPrefillHarness({
  prefill,
  guided,
  sizeLabel,
}: {
  prefill: Omit<BorosOpenPrefill, 'nonce'>;
  guided?: boolean;
  sizeLabel?: string;
}) {
  const flow = useTradeFlow();
  return (
    <>
      <button type="button" onClick={() => flow.prefillBorosOpen(prefill)}>
        fire
      </button>
      <BorosPairTicket guided={guided} sizeLabel={sizeLabel} />
    </>
  );
}

describe('BorosPairTicket — the cue prefill lands both legs on ONE maturity', () => {
  /**
   * The shape that broke live: the cue fires from a card with NO Boros legs,
   * so it carries no maturity, and each venue lists a different set. Gate had
   * exactly one ETH market (the later one is absent) while Hyperliquid listed
   * the FAR maturity first — so resolving each leg independently armed
   * Gate-near against HL-far, a pair that cannot trade.
   */
  const SEP = MATURITY;
  const DEC = MATURITY + 90 * 86_400;
  const twoVenues = () =>
    handlers({
      ctx: context({
        markets: [
          // Hyperliquid lists the FAR maturity first — the list order that
          // produced the bug.
          marketRow({ marketId: 901, name: 'Hyperliquid ETH Dec', venue: 'Hyperliquid', maturity: DEC }),
          marketRow({ marketId: 902, name: 'Hyperliquid ETH Sep', venue: 'Hyperliquid', maturity: SEP }),
          // Gate lists only the near one.
          marketRow({ marketId: 903, name: 'Gate ETH Sep', venue: 'Gate', maturity: SEP }),
        ],
      }),
    });

  it("picks the maturity the two venues SHARE, not each venue's first row", async () => {
    server.use(...twoVenues());
    const user = userEvent.setup();
    renderWithClient(
      <BorosPrefillHarness
        prefill={{ base: 'ETH', longVenue: 'Gate', shortVenue: 'Hyperliquid', size: 1000 }}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'fire' }));

    // Both legs on 902/903 (Sep). Before the fix leg B armed 901 (Dec) and the
    // ticket reported "different maturity" about a pair nobody chose.
    await waitFor(() => expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '903'));
    expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '902');
    expect(screen.queryByText(/different maturity/)).not.toBeInTheDocument();
  });

  it('arms neither leg when the venues share no maturity', async () => {
    // An impossible pair must stay unarmed: a ticket holding two markets that
    // cannot trade together is worse than an empty one.
    server.use(
      ...handlers({
        ctx: context({
          markets: [
            marketRow({ marketId: 911, name: 'Hyperliquid ETH Dec', venue: 'Hyperliquid', maturity: DEC }),
            marketRow({ marketId: 912, name: 'Gate ETH Sep', venue: 'Gate', maturity: SEP }),
          ],
        }),
      }),
    );
    const user = userEvent.setup();
    renderWithClient(
      <BorosPrefillHarness
        prefill={{ base: 'ETH', longVenue: 'Gate', shortVenue: 'Hyperliquid', size: 1000 }}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'fire' }));

    await waitFor(() => expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', ''));
    expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '');
  });
});

describe('BorosPairTicket — a leg the venue already holds at another date', () => {
  const EARLY = MATURITY - 30 * 86_400;
  const held = 'Hyperliquid SHORT holds 10 ETH at 30 Oct.';
  const prefill = (room: number): Omit<BorosOpenPrefill, 'nonce'> => ({
    base: 'ETH',
    longVenue: null,
    shortVenue: 'Hyperliquid',
    maturity: MATURITY,
    size: 4000,
    overlaps: [{ venue: 'HYPERLIQUID', side: 'SHORT', held, room, roomBase: room / 1000, legs: [{ size: 10_000, sizeBase: 10, maturity: EARLY }] }],
  });
  const oneVenue = () =>
    handlers({ ctx: context({ markets: [marketRow({ marketId: 902, name: 'Hyperliquid ETH Sep', venue: 'Hyperliquid' })] }) });

  it('says how much the open covers twice, and until when, at the size typed', async () => {
    server.use(...oneVenue());
    const user = userEvent.setup();
    renderWithClient(<BorosPrefillHarness prefill={prefill(0)} />);
    await user.click(screen.getByRole('button', { name: 'fire' }));
    const until = fmtDateShort(EARLY);
    expect(await screen.findByText(`${held} This open covers $4,000 twice until ${until}.`)).toBeInTheDocument();
    const box = screen.getByRole('textbox', { name: /size/i });
    await user.clear(box);
    await user.type(box, '2500');
    expect(await screen.findByText(`${held} This open covers $2,500 twice until ${until}.`)).toBeInTheDocument();
  });

  it('says nothing while the open fits in what the perp still lacks', async () => {
    server.use(...oneVenue());
    const user = userEvent.setup();
    renderWithClient(<BorosPrefillHarness prefill={prefill(4000)} />);
    await user.click(screen.getByRole('button', { name: 'fire' }));
    const box = screen.getByRole('textbox', { name: /size/i });
    await waitFor(() => expect(box).toHaveValue('4000'));
    expect(screen.queryByText(/twice until/)).not.toBeInTheDocument();
    await user.clear(box);
    await user.type(box, '5000');
    expect(await screen.findByText(`${held} This open covers $1,000 twice until ${fmtDateShort(EARLY)}.`)).toBeInTheDocument();
  });
});

describe('BorosPairTicket — coin, then markets, then a maturity they share', () => {
  // ED-6567: the cue pre-fills a maturity but must not lock it. The Maturity
  // chips move BOTH legs to their own markets at the new date, so the user
  // never has to unselect the legs to change it.
  const SEP = MATURITY;
  const DEC = MATURITY + 90 * 86_400;

  it('moves both legs to their venues\' Dec markets when the maturity changes', async () => {
    server.use(
      ...handlers({
        ctx: context({
          markets: [
            marketRow({ marketId: 920, name: 'Gate ETH Sep', venue: 'Gate', maturity: SEP }),
            marketRow({ marketId: 921, name: 'Gate ETH Dec', venue: 'Gate', maturity: DEC }),
            marketRow({ marketId: 922, name: 'Hyperliquid ETH Sep', venue: 'Hyperliquid', maturity: SEP }),
            marketRow({ marketId: 923, name: 'Hyperliquid ETH Dec', venue: 'Hyperliquid', maturity: DEC }),
          ],
        }),
      }),
    );
    const user = userEvent.setup();
    renderWithClient(
      <BorosPrefillHarness prefill={{ base: 'ETH', longVenue: 'Gate', shortVenue: 'Hyperliquid', size: 1000 }} />,
    );
    await user.click(screen.getByRole('button', { name: 'fire' }));

    // The cue lands both legs on the shared Sep maturity, and the picker says so.
    await waitFor(() => expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '920'));
    expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '922');
    expect(chip('Maturity', fmtDateLocal(SEP))).toHaveAttribute('aria-pressed', 'true');

    await user.click(chip('Maturity', fmtDateLocal(DEC)));
    await waitFor(() => expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '921'));
    expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '923');
  });

  it('settles both legs on a maturity the two markets share when a market is picked', async () => {
    // Gate lists Sep and Dec, Lighter only Dec: picking Lighter for leg B moves
    // leg A to Gate's Dec, and the chips offer only Dec.
    server.use(
      ...handlers({
        ctx: context({
          markets: [
            marketRow({ marketId: 960, name: 'Gate ETH Sep', venue: 'Gate', maturity: SEP }),
            marketRow({ marketId: 961, name: 'Gate ETH Dec', venue: 'Gate', maturity: DEC }),
            marketRow({ marketId: 962, name: 'Lighter ETH Dec', venue: 'Lighter', maturity: DEC }),
          ],
        }),
      }),
    );
    const user = userEvent.setup();
    renderWithClient(<BorosPairTicket />);
    await waitForOptions(user, 'Market A');
    await pickOption(user, 'Market A', '960');
    await pickOption(user, 'Market B', '962');

    expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '961');
    expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '962');
    const dates = within(screen.getByRole('group', { name: 'Maturity' })).getAllByRole('button').map((b) => b.textContent);
    expect(dates).toEqual([expect.stringContaining(fmtDateLocal(DEC))]);
  });

  it('says there is no pair when the two markets share no maturity, and quotes nothing', async () => {
    const quoted: unknown[] = [];
    server.use(
      ...handlers({
        ctx: context({
          markets: [
            marketRow({ marketId: 970, name: 'Gate ETH Dec', venue: 'Gate', maturity: DEC }),
            marketRow({ marketId: 971, name: 'Hyperliquid ETH Sep', venue: 'Hyperliquid', maturity: SEP }),
          ],
        }),
      }),
      http.post('/api/boros/pair/simulate', async ({ request }) => {
        quoted.push(await request.json());
        return HttpResponse.json({ ok: false, error: { category: 'validation', message: 'no', retryable: false } }, { status: 409 });
      }),
    );
    const user = userEvent.setup();
    renderWithClient(<BorosPairTicket />);
    await waitForOptions(user, 'Market A');
    await pickOption(user, 'Market A', '970');
    await pickOption(user, 'Market B', '971');
    await user.type(screen.getByLabelText(/^Size per market/), '1000');

    expect(
      await screen.findByText("Gate ETH Dec · USDT and Hyperliquid ETH Sep · USDT share no maturity, so they can't be paired."),
    ).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Maturity' })).toBeNull();
    await new Promise((r) => setTimeout(r, 400));
    expect(quoted).toHaveLength(0);
  });

  it('offers the coins Boros lists, and a coin narrows both legs to its markets', async () => {
    const user = userEvent.setup();
    server.use(...handlers());
    renderWithClient(<BorosPairTicket />);
    await waitFor(() => expect(within(screen.getByRole('group', { name: 'Coin' })).getAllByRole('button').length).toBeGreaterThan(0));
    const coins = within(screen.getByRole('group', { name: 'Coin' })).getAllByRole('button').map((b) => b.textContent);
    expect(coins).toEqual(['ETH', 'BTC']);
    // No Maturity row until a coin is chosen.
    expect(screen.queryByRole('group', { name: 'Maturity' })).toBeNull();

    await user.click(chip('Coin', 'BTC'));
    const options = await optionLabels(user, 'Market A');
    expect(options).toEqual(['OKX BTC · BTC']);
  });

  it('clears the legs when the coin changes', async () => {
    const user = userEvent.setup();
    server.use(...handlers());
    renderWithClient(<BorosPairTicket />);
    await waitForOptions(user, 'Market A');
    await pickOption(user, 'Market A', String(HL));
    expect(chip('Coin', 'ETH')).toHaveAttribute('aria-pressed', 'true');

    await user.click(chip('Coin', 'BTC'));
    expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '');
    expect(chip('Coin', 'BTC')).toHaveAttribute('aria-pressed', 'true');
  });

  it('reads two same-named markets apart by their collateral', async () => {
    // Hyperliquid lists BTC once against BTC and once against USDT, under the
    // same name; only the collateral tells them apart.
    server.use(
      ...handlers({
        ctx: context({
          markets: [
            marketRow({ marketId: 950, name: 'Hyperliquid BTC 31 Aug 2026', base: 'BTC', tokenId: 1, collateral: 'BTC' }),
            marketRow({ marketId: 951, name: 'Hyperliquid BTC 31 Aug 2026', base: 'BTC', tokenId: 3, collateral: 'USDT' }),
          ],
        }),
      }),
    );
    renderWithClient(<BorosPairTicket />);
    const user = userEvent.setup();
    await waitForOptions(user, 'Market A');
    const labels = await optionLabels(user, 'Market A');
    expect(labels).toEqual(['Hyperliquid BTC · BTC', 'Hyperliquid BTC · USDT']);
  });
});

describe('BorosPairTicket — target mode and a close-only market', () => {
  it('disables Confirm when the target would grow a close-only leg', async () => {
    server.use(
      ...handlers({
        ctx: context({
          markets: [
            marketRow({ closeOnly: true }),
            marketRow({ marketId: BN, name: 'Binance ETHUSDT 31 Aug 2026', venue: 'Binance' }),
          ],
        }),
      }),
    );
    const user = userEvent.setup();
    renderWithClient(
      <BorosPrefillHarness
        guided
        prefill={{ base: 'ETH', longVenue: 'Hyperliquid', shortVenue: 'Binance', size: 1000 }}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'fire' }));

    const btn = await screen.findByRole('button', {
      name: 'Market A takes closes only. Tick Reduce-only.',
    });
    expect(btn).toBeDisabled();
  });
});

describe('BorosPairTicket — slippage is stated, not silently clamped', () => {
  it('blocks confirm when the typed slippage exceeds the cap', async () => {
    /**
     * `pctToApr` clamps to MAX_SLIP_PCT, so typing 50 left "50" on screen while
     * 10 went on the wire — and clamping client-side made the server's own
     * "reject, never silently coerce" guard unreachable. The number shown must
     * be the number sent, or the user must be told it is not.
     */
    server.use(...handlers());
    const user = userEvent.setup();
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    await user.click(screen.getByTitle(/Max slippage per market|Change max slippage/));
    const slip = screen.getByLabelText(/Max slippage/);
    await user.clear(slip);
    await user.type(slip, '50');

    expect(await screen.findByText(/Max slippage must be above 0/)).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Confirm/ })).toBeDisabled(),
    );
  });

  it('blocks confirm on a typed ZERO — the seeded default must not go out silently', async () => {
    /**
     * The check used to be one-sided: only `> MAX_SLIP_PCT` was flagged, while
     * a typed 0 (or a cleared box, or a negative) fell through to `pctToApr`'s
     * fallback — the order went out carrying the SEEDED default as its rate
     * bound, a bound the user explicitly did not choose, with "0" on screen.
     */
    server.use(...handlers());
    const user = userEvent.setup();
    renderWithClient(<BorosPairTicket />);
    await fillTicket(user);

    await user.click(screen.getByTitle(/Max slippage per market|Change max slippage/));
    const slip = screen.getByLabelText(/Max slippage/);
    await user.clear(slip);
    await user.type(slip, '0');

    expect(await screen.findByText(/Max slippage must be above 0/)).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Confirm/ })).toBeDisabled(),
    );

    // A cleared box is the same dishonesty — empty on screen, seed on the wire.
    await user.clear(slip);
    expect(await screen.findByText(/Max slippage must be above 0/)).toBeInTheDocument();
  });
});

describe('BorosPairTicket — spread ticket', () => {
  const spreadRow = (over: Record<string, unknown> = {}) =>
    marketRow({
      marketId: SPREAD_OPP_MARKET_ID,
      name: 'ETH Spread HL-GATE 27 Nov 2026',
      venue: 'HL-GATE',
      tokenId: 2,
      collateral: 'ETH',
      maturity: SPREAD_OPP_MATURITY,
      midApr: 0.0348,
      markApr: 0.0348,
      collateralPriceUsd: 2_500,
      spreadVenues: ['HYPERLIQUID', 'GATE'],
      closeOnly: false,
      ...over,
    });
  const spreadHandlers = (
    onSimulate: (b: Record<string, unknown>) => void,
    extra: {
      available?: number;
      execute?: () => Response;
      onExecute?: (b: Record<string, unknown>) => void;
      spread?: Record<string, unknown>;
      gasBalanceUsd?: number;
      extraMarkets?: ReturnType<typeof marketRow>[];
      extraSpreads?: ReturnType<typeof marketRow>[];
      singles?: Record<string, unknown>;
      gateSingle?: Record<string, unknown>;
    } = {},
  ) =>
    handlers({
      onSimulate,
      execute: extra.execute,
      onExecute: extra.onExecute,
      gasBalanceUsd: extra.gasBalanceUsd,
      ctx: context({
        markets: [
          marketRow({ marketId: 209, name: 'Hyperliquid ETH 27 Nov 2026', venue: 'Hyperliquid', tokenId: 2, collateral: 'ETH', maturity: SPREAD_OPP_MATURITY, ...extra.singles }),
          marketRow({ marketId: 211, name: 'Gate ETHUSDT 27 Nov 2026', venue: 'Gate', tokenId: 2, collateral: 'ETH', maturity: SPREAD_OPP_MATURITY, ...extra.singles, ...extra.gateSingle }),
          ...(extra.extraMarkets ?? []),
        ],
        spreadMarkets: [spreadRow(extra.spread), ...(extra.extraSpreads ?? [])],
        crossByToken: [{ tokenId: 2, available: extra.available ?? 10 }],
      }),
      sim: {
        legs: [
          simLeg({
            marketId: SPREAD_OPP_MARKET_ID,
            marketName: 'ETH Spread HL-GATE 27 Nov 2026',
            venue: 'HL-GATE',
            execApr: 0.0285,
            liquidationApr: 0.051,
            marginRequired: 0.000864,
            sizing: { currentSize: 0, deltaSize: -0.121, resultingSize: -0.121, opposing: false, flips: false, clampedToClose: false, orderSide: 'short' },
          }),
        ],
        estSpreadApr: 0.0265,
        marginRequiredTotal: 0.000864,
        costToCrossSize: 0.000017,
        collateral: 'ETH',
        collateralPriceUsd: 2_500,
      },
    });

  it.each([
    ['paused', { closeOnly: true, paused: true }],
    ['close-only', { closeOnly: true, paused: false }],
  ])('a %s spread is treated as no spread: the wizard prefill arms the two singles', async (_label, spread) => {
    const bodies: Record<string, unknown>[] = [];
    server.use(...spreadHandlers((b) => bodies.push(b), { spread }));
    const user = userEvent.setup();
    renderWithClient(
      <BorosPrefillHarness
        guided
        prefill={{ base: 'ETH', longVenue: 'Gate', shortVenue: 'Hyperliquid', maturity: SPREAD_OPP_MATURITY, size: 300, sizeBase: 0.121 }}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'fire' }));
    expect(await screen.findByRole('button', { name: /Confirm · 2 Boros market orders/ })).toBeInTheDocument();
    expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '211');
    expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '209');
    expect(screen.queryByText('ETH Spread HL-GATE')).not.toBeInTheDocument();
    expect(screen.queryByText(/Tick Reduce-only/)).not.toBeInTheDocument();
    await waitFor(() => expect(bodies.length).toBeGreaterThan(0));
    expect((bodies[bodies.length - 1] as { legs: { marketId: number }[] }).legs.map((l) => l.marketId)).toEqual([211, 209]);
  });

  it('arms the one spread market, with one liquidation row and one Boros order', async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(...spreadHandlers((b) => bodies.push(b)));
    const user = userEvent.setup();
    renderWithClient(
      <BorosPrefillHarness
        guided
        prefill={{ base: 'ETH', longVenue: 'Gate', shortVenue: 'Hyperliquid', maturity: SPREAD_OPP_MATURITY, size: 300, sizeBase: 0.121 }}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'fire' }));

    // The wizard shows the one spread market row with its side, and nothing
    // else: no single-market slots and no "Trade on" line.
    const market = await screen.findByTitle('ETH Spread HL-GATE 27 Nov 2026');
    expect(market).toHaveTextContent('ETH Spread HL-GATE');
    expect(market).toHaveTextContent('SHORT');
    expect(screen.queryByLabelText('Market A')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Market B')).not.toBeInTheDocument();
    expect(screen.queryByText('Trade on')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/^Size \(ETH\)/)).toHaveValue('0.121');

    expect(await screen.findByText('Liquidation APR')).toBeInTheDocument();
    expect(screen.queryByText(/ liquidation APR$/)).not.toBeInTheDocument();
    expect(screen.getByText('Margin usage')).toBeInTheDocument();
    expect(screen.getByText('Trade fee')).toBeInTheDocument();
    expect(screen.getByText('Est. spread after settlement fees')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Confirm · 1 Boros market order/ })).toBeInTheDocument();

    await waitFor(() => expect(bodies.length).toBeGreaterThan(0));
    const last = bodies[bodies.length - 1] as { legs: { marketId: number; direction: string; size: number }[]; onlyLeg?: number };
    expect(last.legs).toEqual([expect.objectContaining({ marketId: SPREAD_OPP_MARKET_ID, direction: 'short', size: 0.121 })]);
    expect(last.onlyLeg).toBeUndefined();
  });

  it('a $6M spread open that fills 60% offers Retry the rest, and the retry sends exactly the other 40%', async () => {
    const SIZE = 2_333;
    const FILLED = 1_399.8;
    const REST = 933.2;
    const spreadFill = (filledSize: number, shortfallSize: number) =>
      HttpResponse.json(
        env({
          result: {
            legs: [
              {
                marketId: SPREAD_OPP_MARKET_ID,
                direction: 'short',
                filledSize,
                shortfallSize,
                execApr: 0.0285,
                feeSize: 1,
                failure: shortfallSize > 0 ? { code: 'insufficient-depth', message: 'thin' } : null,
              },
            ],
            hedgedSize: filledSize,
            unhedgedSize: 0,
            unhedgedLeg: null,
            realisedSpreadApr: null,
            partial: shortfallSize > 0,
            filledNothing: false,
            allLegsSubmitted: true,
          },
          estimate: null,
          warnings: [],
        }),
      );
    const answers = [() => spreadFill(FILLED, REST), () => spreadFill(REST, 0)];
    let call = 0;
    const sent: { legs: { marketId: number; direction: string; size: number }[]; onlyLeg?: number }[] = [];
    server.use(
      ...spreadHandlers(() => undefined, {
        available: 3_000,
        execute: () => answers[Math.min(call++, answers.length - 1)](),
        onExecute: (b) => sent.push(b as (typeof sent)[number]),
      }),
    );
    const user = userEvent.setup();
    renderWithClient(
      <BorosPrefillHarness
        guided
        prefill={{ base: 'ETH', longVenue: 'Gate', shortVenue: 'Hyperliquid', maturity: SPREAD_OPP_MATURITY, size: SIZE * 2_500, sizeBase: SIZE }}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'fire' }));
    expect(await screen.findByTitle('ETH Spread HL-GATE 27 Nov 2026')).toHaveTextContent('ETH Spread HL-GATE');
    expect(screen.getByLabelText(/^Size \(ETH\)/)).toHaveValue(String(SIZE));

    const confirm = await screen.findByRole('button', { name: /Confirm · 1 Boros market order/ });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(screen.queryByRole('status')).toBeInTheDocument(), { timeout: 3_000 });

    const report = within(screen.getByRole('status'));
    /** A report row's value, read off its label. */
    const rowValue = (r: typeof report, label: string) => r.getByText(label).nextElementSibling?.textContent;
    expect(report.getByText('Partly filled')).toBeInTheDocument();
    // The head line is the market alone; side, size and rate are rows under it.
    expect(report.getByText('ETH Spread HL-GATE 27 Nov 2026')).toBeInTheDocument();
    expect(rowValue(report, 'Side')).toBe('Short');
    expect(rowValue(report, 'Size')).toBe('1,399.8 ETH');
    expect(rowValue(report, 'Rate')).toBe('2.85%');
    expect(report.queryByText('Fee')).not.toBeInTheDocument();
    expect(report.queryByRole('button', { name: 'Complete now at market' })).not.toBeInTheDocument();
    await user.click(report.getByRole('button', { name: 'Retry the rest' }));

    await waitFor(() => expect(screen.getByLabelText(/^Size \(ETH\)/)).toHaveValue(String(REST)));
    const retry = await screen.findByRole('button', { name: /Confirm · 1 Boros market order/ });
    await waitFor(() => expect(retry).not.toBeDisabled());
    await user.pointer({ keys: '[MouseLeft>]', target: retry });
    await waitFor(() => expect(sent).toHaveLength(2), { timeout: 3_000 });

    expect(sent[0].legs).toEqual([expect.objectContaining({ marketId: SPREAD_OPP_MARKET_ID, direction: 'short', size: SIZE })]);
    expect(sent[1].legs).toEqual([expect.objectContaining({ marketId: SPREAD_OPP_MARKET_ID, direction: 'short', size: REST })]);
    expect(sent[1].onlyLeg).toBeUndefined();
    expect(sent[0].legs[0].size * 0.6 + sent[1].legs[0].size).toBeCloseTo(SIZE, 6);

    const receipt = within(await screen.findByRole('status'));
    expect(await receipt.findByText('Filled')).toBeInTheDocument();
    expect(receipt.getByText('ETH Spread HL-GATE 27 Nov 2026')).toBeInTheDocument();
    expect(rowValue(receipt, 'Side')).toBe('Short');
    expect(rowValue(receipt, 'Size')).toBe('933.2 ETH');
    expect(receipt.getByText('Fee')).toBeInTheDocument();
    expect(receipt.getByText('0.000017 ETH')).toBeInTheDocument();
  });

  /** The "Trade on" line naming the spread the order goes to, when it shows. */
  const tradeOn = () => screen.queryByText('ETH Spread HL-GATE');
  /** The free ticket short Hyperliquid: Gate in slot A (long), Hyperliquid in slot B (short). */
  const pickShortHl = async (user: ReturnType<typeof userEvent.setup>) => {
    renderWithClient(<BorosPairTicket />);
    await waitForOptions(user, 'Market A');
    await pickOption(user, 'Market A', '211');
    await pickOption(user, 'Market B', '209');
  };
  type SimBody = { legs: { marketId: number; direction: string; size: number }[] };

  it('defaults a picked Pair to its spread market and sends one order on it', async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(...spreadHandlers((b) => bodies.push(b)));
    const user = userEvent.setup();
    await pickShortHl(user);

    // One layout either way: the pickers keep the singles, and "Trade on" says the spread takes the order.
    await waitFor(() => expect(tradeOn()).toBeInTheDocument());
    expect(screen.getByText('Trade on')).toBeInTheDocument();
    expect(tradeOn()?.closest('a')).toHaveAttribute('href', expect.stringContaining(String(SPREAD_OPP_MARKET_ID)));
    expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '211');
    expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '209');
    expect(screen.getByRole('group', { name: 'Maturity' })).toBeInTheDocument();
    expect(screen.queryByText(/1 Boros order instead of 2/)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText(/^Size \(ETH\)/), '0.121');

    await waitFor(() => expect(bodies.length).toBeGreaterThan(0));
    const last = bodies[bodies.length - 1] as SimBody;
    // Short on Hyperliquid (slot B) = short the spread, whose first venue is Hyperliquid.
    expect(last.legs).toEqual([expect.objectContaining({ marketId: SPREAD_OPP_MARKET_ID, direction: 'short', size: 0.121 })]);
    expect(await screen.findByRole('button', { name: /Confirm · 1 Boros market order/ })).toBeInTheDocument();
  });

  it('reads the side from the spread\'s own leg order, whichever venue it lists first', async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(
      ...spreadHandlers((b) => bodies.push(b), {
        spread: { name: 'ETH Spread GATE-HL 27 Nov 2026', venue: 'GATE-HL', spreadVenues: ['GATE', 'HYPERLIQUID'] },
      }),
    );
    const user = userEvent.setup();
    await pickShortHl(user);
    await waitFor(() => expect(screen.getByText('ETH Spread GATE-HL')).toBeInTheDocument());
    await user.type(screen.getByLabelText(/^Size \(ETH\)/), '0.121');
    // Short on Hyperliquid = short leg 2 = long a spread listed Gate first.
    await waitFor(() =>
      expect((bodies[bodies.length - 1] as SimBody | undefined)?.legs).toEqual([
        expect.objectContaining({ marketId: SPREAD_OPP_MARKET_ID, direction: 'long', size: 0.121 }),
      ]),
    );
  });

  it('offers no way to put a pair with a tradable spread on its singles', async () => {
    server.use(...spreadHandlers(() => {}));
    const user = userEvent.setup();
    await pickShortHl(user);
    await waitFor(() => expect(tradeOn()).toBeInTheDocument());
    expect(screen.queryByRole('radiogroup', { name: 'Trade on' })).not.toBeInTheDocument();
    expect(screen.queryByText('2 single markets')).not.toBeInTheDocument();
    // Re-picking the same singles lands back on the spread.
    await pickOption(user, 'Market A', '211');
    await waitFor(() => expect(tradeOn()).toBeInTheDocument());
    expect(await screen.findByRole('button', { name: /Confirm · 1 Boros market order/ })).toBeInTheDocument();
  });

  it('swaps sides on the spread, and the singles behind it follow', async () => {
    const bodies: Record<string, unknown>[] = [];
    server.use(...spreadHandlers((b) => bodies.push(b)));
    const user = userEvent.setup();
    await pickShortHl(user);
    await waitFor(() => expect(tradeOn()).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Swap markets' }));
    // The pickers show the singles in their new slots.
    expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '209');
    expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '211');
    await user.type(screen.getByLabelText(/^Size \(ETH\)/), '0.121');
    await waitFor(() =>
      expect((bodies[bodies.length - 1] as SimBody | undefined)?.legs).toEqual([
        expect.objectContaining({ marketId: SPREAD_OPP_MARKET_ID, direction: 'long' }),
      ]),
    );

    // Single trades leg A alone: the spread hands back its first single
    // (Hyperliquid, now in slot A) instead of clearing the pick.
    await user.click(screen.getByRole('radio', { name: 'Single' }));
    expect(screen.getByRole('button', { name: 'Market' })).toHaveAttribute('data-value', '209');
    expect(tradeOn()).not.toBeInTheDocument();
  });

  it.each([
    ['paused', { closeOnly: true, paused: true }],
    ['close-only', { closeOnly: true, paused: false }],
  ])('keeps the singles when the spread is %s', async (_label, spread) => {
    server.use(...spreadHandlers(() => {}, { spread }));
    const user = userEvent.setup();
    await pickShortHl(user);
    expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '211');
    expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '209');
    expect(tradeOn()).not.toBeInTheDocument();
  });

  it('a close goes back to the singles when the spread holds nothing', async () => {
    server.use(...spreadHandlers(() => {}));
    const user = userEvent.setup();
    await pickShortHl(user);
    await waitFor(() => expect(tradeOn()).toBeInTheDocument());
    await user.click(screen.getByRole('checkbox', { name: 'Reduce-only' }));
    await waitFor(() => expect(tradeOn()).not.toBeInTheDocument());
    expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '211');
    expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '209');
  });

  it('a close stays on the spread when the spread holds the position', async () => {
    server.use(...spreadHandlers(() => {}, { spread: { currentSize: -0.121 } }));
    const user = userEvent.setup();
    await pickShortHl(user);
    await waitFor(() => expect(tradeOn()).toBeInTheDocument());
    await user.click(screen.getByRole('checkbox', { name: 'Reduce-only' }));
    expect(tradeOn()).toBeInTheDocument();
  });

  // Owner 2026-10-16, case 7: a close stays on a spread that holds a position.
  it('a close stays on the spread when both singles are held too', async () => {
    server.use(...spreadHandlers(() => {}, { spread: { currentSize: 0.05 }, singles: { currentSize: 0.2 } }));
    const user = userEvent.setup();
    await pickShortHl(user);
    await waitFor(() => expect(tradeOn()).toBeInTheDocument());
    await user.click(screen.getByRole('checkbox', { name: 'Reduce-only' }));
    expect(tradeOn()).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('slider', { name: 'Share of max size' }).getAttribute('title')).toMatch(/^Max 0\.05 ETH/),
    );
  });

  it('a 3.64 spread with one 0.36 Gate single held: Reduce-only stays on the spread, max 3.64', async () => {
    server.use(...spreadHandlers(() => {}, { spread: { currentSize: 3.64 }, gateSingle: { currentSize: 0.36 } }));
    const user = userEvent.setup();
    await pickShortHl(user);
    await waitFor(() => expect(tradeOn()).toBeInTheDocument());
    await user.click(screen.getByRole('checkbox', { name: 'Reduce-only' }));
    expect(tradeOn()).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('slider', { name: 'Share of max size' }).getAttribute('title')).toMatch(/^Max 3\.64 ETH/),
    );
  });

  it('a close with one single held and an empty spread goes to the singles', async () => {
    server.use(...spreadHandlers(() => {}, { gateSingle: { currentSize: 0.36 } }));
    const user = userEvent.setup();
    await pickShortHl(user);
    await waitFor(() => expect(tradeOn()).toBeInTheDocument());
    await user.click(screen.getByRole('checkbox', { name: 'Reduce-only' }));
    await waitFor(() => expect(tradeOn()).not.toBeInTheDocument());
    expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '211');
    expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '209');
  });

  it('an open with a single held still trades on the spread (ED-6607)', async () => {
    server.use(...spreadHandlers(() => {}, { spread: { currentSize: 3.64 }, gateSingle: { currentSize: 0.36 } }));
    const user = userEvent.setup();
    await pickShortHl(user);
    await waitFor(() => expect(tradeOn()).toBeInTheDocument());
    expect(screen.getByRole('checkbox', { name: 'Reduce-only' })).not.toBeChecked();
    expect(await screen.findByRole('button', { name: /Confirm · 1 Boros market order/ })).toBeInTheDocument();
  });

  it('offers a date only the spread lists (no Gate single then) and sends the order on that spread', async () => {
    const bodies: Record<string, unknown>[] = [];
    const LATER = SPREAD_OPP_MATURITY + 64 * 86_400;
    server.use(
      ...spreadHandlers((b) => bodies.push(b), {
        extraMarkets: [marketRow({ marketId: 219, name: 'Hyperliquid ETH 29 Jan 2027', venue: 'Hyperliquid', tokenId: 2, collateral: 'ETH', maturity: LATER })],
        extraSpreads: [spreadRow({ marketId: 299, name: 'ETH Spread HL-GATE 29 Jan 2027', maturity: LATER })],
      }),
    );
    const user = userEvent.setup();
    await pickShortHl(user);
    await waitFor(() => expect(tradeOn()).toBeInTheDocument());
    const chips = () => within(screen.getByRole('group', { name: 'Maturity' })).getAllByRole('button');
    expect(chips()).toHaveLength(2);
    await user.type(screen.getByLabelText(/^Size \(ETH\)/), '0.121');

    await user.click(chips()[1]);
    expect(chips()[1]).toHaveAttribute('aria-pressed', 'true');
    expect(tradeOn()).toBeInTheDocument();
    expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '211');
    expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '209');
    await waitFor(() =>
      expect((bodies[bodies.length - 1] as SimBody).legs).toEqual([expect.objectContaining({ marketId: 299, direction: 'short', size: 0.121 })]),
    );

    await user.click(chips()[0]);
    expect(chips()[0]).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() =>
      expect((bodies[bodies.length - 1] as SimBody).legs).toEqual([expect.objectContaining({ marketId: SPREAD_OPP_MARKET_ID, direction: 'short' })]),
    );
  });

  describe('Single back to Pair after leg A moved on its own', () => {
    const LATER = SPREAD_OPP_MATURITY + 64 * 86_400;
    const janSetup = (bodies: Record<string, unknown>[], spread: Record<string, unknown> = {}) =>
      server.use(
        ...spreadHandlers((b) => bodies.push(b), {
          extraMarkets: [marketRow({ marketId: 219, name: 'Hyperliquid ETH 29 Jan 2027', venue: 'Hyperliquid', tokenId: 2, collateral: 'ETH', maturity: LATER })],
          extraSpreads: [spreadRow({ marketId: 299, name: 'ETH Spread HL-GATE 29 Jan 2027', maturity: LATER, ...spread })],
        }),
      );
    const chips = () => within(screen.getByRole('group', { name: 'Maturity' })).getAllByRole('button');
    const optionKeys = async (user: ReturnType<typeof userEvent.setup>, label: string) => {
      await user.click(screen.getByRole('button', { name: label }));
      const list = await screen.findByRole('listbox', { name: label });
      const keys = [...list.querySelectorAll<HTMLElement>('[data-value]')].map((o) => o.dataset.value ?? '');
      await user.keyboard('{Escape}');
      return keys;
    };

    it('the same holds when the trade rail owns the Pair/Single switch', async () => {
      const bodies: Record<string, unknown>[] = [];
      janSetup(bodies);
      const user = userEvent.setup();
      function RailHarness() {
        const [mode, setMode] = useState<'pair' | 'single'>('pair');
        return (
          <>
            <button type="button" onClick={() => setMode('single')}>rail single</button>
            <button type="button" onClick={() => setMode('pair')}>rail pair</button>
            <BorosPairTicket mode={mode} onModeChange={setMode} />
          </>
        );
      }
      renderWithClient(<RailHarness />);
      await waitForOptions(user, 'Market A');
      await pickOption(user, 'Market A', '211');
      await pickOption(user, 'Market B', '209');
      await waitFor(() => expect(tradeOn()).toBeInTheDocument());
      await user.click(screen.getByRole('button', { name: 'rail single' }));
      await pickOption(user, 'Market', '209');
      await user.click(screen.getByRole('button', { name: 'rail pair' }));

      expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '209');
      expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '');
      expect(await optionKeys(user, 'Market B')).toContain('211');
    });

    it('leg B on the same venue as the new leg A clears, and both pickers list every venue', async () => {
      const bodies: Record<string, unknown>[] = [];
      janSetup(bodies);
      const user = userEvent.setup();
      await pickShortHl(user);
      await waitFor(() => expect(tradeOn()).toBeInTheDocument());
      await user.click(screen.getByRole('radio', { name: 'Single' }));
      await pickOption(user, 'Market', '209');
      await user.click(screen.getByRole('radio', { name: 'Pair' }));

      expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '209');
      expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '');
      expect(await optionKeys(user, 'Market B')).toContain('211');
      expect(screen.queryByText(/cannot offset itself/)).not.toBeInTheDocument();
      await pickOption(user, 'Market B', '211');
      await waitFor(() => expect(tradeOn()).toBeInTheDocument());
    });

    it('leg A moved to a date leg B lacks takes the spread at that date', async () => {
      const bodies: Record<string, unknown>[] = [];
      janSetup(bodies);
      const user = userEvent.setup();
      await pickShortHl(user);
      await waitFor(() => expect(tradeOn()).toBeInTheDocument());
      // Swap so HL is leg A, then Single keeps HL and moves it to Jan.
      await user.click(screen.getByRole('button', { name: /swap/i }));
      await user.click(screen.getByRole('radio', { name: 'Single' }));
      expect(screen.getByRole('button', { name: 'Market' })).toHaveAttribute('data-value', '209');
      await user.click(chips()[1]);
      expect(screen.getByRole('button', { name: 'Market' })).toHaveAttribute('data-value', '219');
      await user.click(screen.getByRole('radio', { name: 'Pair' }));

      expect(chips()[1]).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '219');
      expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '211');
      await user.type(screen.getByLabelText(/^Size \(ETH\)/), '0.121');
      await waitFor(() =>
        expect((bodies[bodies.length - 1] as SimBody).legs).toEqual([expect.objectContaining({ marketId: 299, size: 0.121 })]),
      );
    });

    it('a spread at a date only it lists stays picked when it stops taking the trade, never moving to another date', async () => {
      const bodies: Record<string, unknown>[] = [];
      janSetup(bodies);
      const user = userEvent.setup();
      await pickShortHl(user);
      await waitFor(() => expect(tradeOn()).toBeInTheDocument());
      await user.click(chips()[1]);
      expect(chips()[1]).toHaveAttribute('aria-pressed', 'true');
      // Reduce-only with no Jan spread held: the spread no longer takes it.
      await user.click(screen.getByRole('checkbox', { name: 'Reduce-only' }));

      expect(tradeOn()).toBeInTheDocument();
      expect(chips()).toHaveLength(2);
      expect(chips()[1]).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('button', { name: /Confirm/ })).toBeDisabled();
    });

    it('clicking Pair while Pair is on leaves a Jan spread pick alone', async () => {
      const bodies: Record<string, unknown>[] = [];
      janSetup(bodies);
      const user = userEvent.setup();
      await pickShortHl(user);
      await waitFor(() => expect(tradeOn()).toBeInTheDocument());
      await user.type(screen.getByLabelText(/^Size \(ETH\)/), '0.121');
      await user.click(chips()[1]);
      await user.click(screen.getByRole('radio', { name: 'Pair' }));

      expect(chips()[1]).toHaveAttribute('aria-pressed', 'true');
      await waitFor(() =>
        expect((bodies[bodies.length - 1] as SimBody).legs).toEqual([expect.objectContaining({ marketId: 299, size: 0.121 })]),
      );
    });
  });

  it('keeps the two single markets when the venues list no spread at that maturity', async () => {
    const bodies: Record<string, unknown>[] = [];
    const LATER = SPREAD_OPP_MATURITY + 86_400;
    server.use(
      ...spreadHandlers((b) => bodies.push(b), {
        extraMarkets: [
          marketRow({ marketId: 219, name: 'Hyperliquid ETH 28 Nov 2026', venue: 'Hyperliquid', tokenId: 2, collateral: 'ETH', maturity: LATER }),
          marketRow({ marketId: 221, name: 'Gate ETHUSDT 28 Nov 2026', venue: 'Gate', tokenId: 2, collateral: 'ETH', maturity: LATER }),
        ],
      }),
    );
    const user = userEvent.setup();
    renderWithClient(
      <BorosPrefillHarness
        prefill={{ base: 'ETH', longVenue: 'Gate', shortVenue: 'Hyperliquid', maturity: SPREAD_OPP_MATURITY + 86_400, size: 300 }}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'fire' }));

    expect(await screen.findByText('Market A')).toBeInTheDocument();
    expect(screen.queryByText(/Spread HL-GATE/)).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /HL-GATE/ })).not.toBeInTheDocument();
  });

  it('a prefill after a hand-picked spread shows the prefilled pair, not the singles picked before', async () => {
    const bodies: Record<string, unknown>[] = [];
    const LATER = SPREAD_OPP_MATURITY + 86_400;
    server.use(
      ...spreadHandlers((b) => bodies.push(b), {
        extraMarkets: [
          marketRow({ marketId: 219, name: 'Hyperliquid ETH 28 Nov 2026', venue: 'Hyperliquid', tokenId: 2, collateral: 'ETH', maturity: LATER }),
          marketRow({ marketId: 221, name: 'Gate ETHUSDT 28 Nov 2026', venue: 'Gate', tokenId: 2, collateral: 'ETH', maturity: LATER }),
        ],
      }),
    );
    const user = userEvent.setup();
    renderWithClient(
      <BorosPrefillHarness prefill={{ base: 'ETH', longVenue: 'Gate', shortVenue: 'Hyperliquid', maturity: LATER, size: 300, sizeBase: 0.121 }} />,
    );
    await waitForOptions(user, 'Market A');
    await pickOption(user, 'Market A', '209');
    await pickOption(user, 'Market B', '211');
    await waitFor(() => expect(tradeOn()).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: 'fire' }));
    await waitFor(() => expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '221'));
    expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '219');
    expect(tradeOn()).not.toBeInTheDocument();
    await waitFor(() =>
      expect((bodies[bodies.length - 1] as SimBody).legs.map((l) => l.marketId)).toEqual([221, 219]),
    );
  });

  describe('a size up, armed by market id', () => {
    const LATER = SPREAD_OPP_MATURITY + 86_400;
    const laterMarkets = [
      marketRow({ marketId: 219, name: 'Hyperliquid ETH 28 Nov 2026', venue: 'Hyperliquid', tokenId: 2, collateral: 'ETH', maturity: LATER }),
      marketRow({ marketId: 221, name: 'Gate ETHUSDT 28 Nov 2026', venue: 'Gate', tokenId: 2, collateral: 'ETH', maturity: LATER }),
    ];
    const sizeUp = { base: 'ETH', longVenue: 'Gate', shortVenue: 'Hyperliquid', maturity: SPREAD_OPP_MATURITY, marketIds: [211, 209], sizeBase: 0.121 };

    it('a size up never moves to another date', async () => {
      const bodies: Record<string, unknown>[] = [];
      server.use(...spreadHandlers((b) => bodies.push(b), { singles: { closeOnly: true }, spread: { closeOnly: true }, extraMarkets: laterMarkets }));
      const user = userEvent.setup();
      renderWithClient(<BorosPrefillHarness prefill={sizeUp} />);
      await waitForOptions(user, 'Market A');
      await user.click(screen.getByRole('button', { name: 'fire' }));

      await waitFor(() => expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', ''));
      expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '');
      expect(bodies.flatMap((b) => (b as SimBody).legs.map((l) => l.marketId))).not.toContain(219);
      expect(bodies.flatMap((b) => (b as SimBody).legs.map((l) => l.marketId))).not.toContain(221);
    });

    it('keeps the two singles it was given while the spread at that date is open', async () => {
      const bodies: Record<string, unknown>[] = [];
      server.use(...spreadHandlers((b) => bodies.push(b), { available: 100 }));
      const user = userEvent.setup();
      renderWithClient(<BorosPrefillHarness prefill={sizeUp} />);
      await waitForOptions(user, 'Market A');
      await user.click(screen.getByRole('button', { name: 'fire' }));

      await waitFor(() => expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '211'));
      expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', '209');
      await waitFor(() => expect((bodies[bodies.length - 1] as SimBody).legs.map((l) => l.marketId)).toEqual([211, 209]));
      expect(tradeOn()).not.toBeInTheDocument();
    });

    it('starts with no size, under the label it was given', async () => {
      server.use(...spreadHandlers(() => {}));
      const user = userEvent.setup();
      renderWithClient(<BorosPrefillHarness prefill={{ ...sizeUp, marketIds: [SPREAD_OPP_MARKET_ID], sizeBase: undefined }} sizeLabel="Size to add" />);
      await waitForOptions(user, 'Market A');
      await user.click(screen.getByRole('button', { name: 'fire' }));

      const box = await screen.findByLabelText('Size to add');
      expect(box).toHaveValue('');
      expect(await screen.findByRole('button', { name: 'Enter a size to trade' })).toBeDisabled();
    });

    it('shows the size held on that market before a size is typed, from the live Boros position', async () => {
      server.use(...spreadHandlers(() => {}, { spread: { currentSize: -4 }, gateSingle: { currentSize: 0.36 } }));
      const user = userEvent.setup();
      renderWithClient(
        <BorosPrefillHarness guided prefill={{ ...sizeUp, marketIds: [SPREAD_OPP_MARKET_ID], sizeBase: undefined }} sizeLabel="Size to add" />,
      );
      await user.click(screen.getByRole('button', { name: 'fire' }));
      await screen.findByLabelText('Size to add');
      await waitFor(() =>
        expect(screen.getAllByText('Position').map((el) => el.parentElement?.textContent?.replace(/\s+/g, ''))).toEqual(['Position4ETH']),
      );
    });
  });
});

describe('BorosPairTicket, a full fill with onExit', () => {
  const fullExecute = () =>
    HttpResponse.json(
      env({
        result: {
          legs: [
            { marketId: HL, direction: 'short', filledSize: 100_000, shortfallSize: 0, execApr: 0.089, feeSize: 2, failure: null },
            { marketId: BN, direction: 'long', filledSize: 100_000, shortfallSize: 0, execApr: 0.042, feeSize: 4, failure: null },
          ],
          hedgedSize: 100_000,
          unhedgedSize: 0,
          unhedgedLeg: null,
          realisedSpreadApr: 0.047,
          partial: false,
          allLegsSubmitted: true,
        },
        estimate: simulation(),
        warnings: [],
      }),
    );

  async function send(user: ReturnType<typeof userEvent.setup>) {
    await fillTicket(user);
    const confirm = await screen.findByRole('button', { name: /2 Boros market orders/i });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
  }

  it('replaces the whole ticket with the confirmation: Done head, the fill report, View position alone', async () => {
    const user = userEvent.setup();
    server.use(...handlers({ execute: fullExecute }));
    const onExit = vi.fn();
    const onConfirmed = vi.fn();
    renderWithClient(<BorosPairTicket onExit={onExit} onConfirmed={onConfirmed} />);
    await send(user);

    const viewPosition = await screen.findByRole('button', { name: 'View position' }, { timeout: 3_000 });
    expect(viewPosition).toBeInTheDocument();
    expect(screen.getByRole('status')).toBeInTheDocument(); // the fill report
    expect(screen.queryByRole('button', { name: /2 Boros market orders/i })).toBeNull();
    expect(onConfirmed).toHaveBeenLastCalledWith(true);
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    await user.click(viewPosition);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('without onExit the report stays under the form', async () => {
    const user = userEvent.setup();
    server.use(...handlers({ execute: fullExecute }));
    renderWithClient(<BorosPairTicket />);
    await send(user);
    await waitFor(() => expect(screen.queryByRole('status')).toBeInTheDocument(), { timeout: 3_000 });
    expect(screen.queryByRole('button', { name: 'View position' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
  });

  it('a partial fill keeps the form, for Complete and Retry, even with onExit', async () => {
    const user = userEvent.setup();
    server.use(...handlers({ execute: partialExecute }));
    renderWithClient(<BorosPairTicket onExit={vi.fn()} />);
    await send(user);
    await waitFor(() => expect(screen.queryByRole('status')).toBeInTheDocument(), { timeout: 3_000 });
    expect(within(screen.getByRole('status')).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View position' })).toBeNull();
  });
});

describe('BorosPairTicket, a replayed answer', () => {
  it('reports a replay to onExecuted with the order ids it sent', async () => {
    const sent: Record<string, unknown>[] = [];
    const replayed = () =>
      HttpResponse.json(
        env({
          result: {
            legs: [{ marketId: HL, direction: 'short', filledSize: 100_000, shortfallSize: 0, execApr: 0.09, feeSize: 4, failure: null }, { marketId: BN, direction: 'long', filledSize: 100_000, shortfallSize: 0, execApr: 0.042, feeSize: 4, failure: null }],
            hedgedSize: 100_000,
            unhedgedSize: 0,
            unhedgedLeg: null,
            realisedSpreadApr: 0.045,
            partial: false,
            allLegsSubmitted: true,
          },
          estimate: simulation(),
          warnings: [],
          replayed: true,
        }),
      );
    server.use(...handlers({ execute: replayed, onExecute: (b) => sent.push(b) }));
    const onExecuted = vi.fn();
    const user = userEvent.setup();
    renderWithClient(<BorosPairTicket onExecuted={onExecuted} />);
    await fillTicket(user);
    const confirm = await screen.findByRole('button', { name: /2 Boros market orders/i });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });

    await waitFor(() => expect(onExecuted).toHaveBeenCalledTimes(1), { timeout: 3_000 });
    const ids = (sent[0].legs as { clientOrderId: string }[]).map((l) => l.clientOrderId);
    expect(ids).toHaveLength(2);
    expect(onExecuted.mock.calls[0][4]).toEqual({ orderIds: ids, replayed: true });
  });
});
