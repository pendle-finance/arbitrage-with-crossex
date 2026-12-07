import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import type { SymbolRule } from '../api/types';
import { BTC_BINANCE, BTC_HYPERLIQUID, ETH_GATE } from '../test/fixtures';
import { env, server } from '../test/server';
import { optionLabels, waitForOptions } from '../test/picker';
import { renderWithClient } from '../test/utils';
import { PairTicket } from './PairTicket';
import { SingleTicket } from './SingleTicket';
import { coinOptions, searchCoins } from './SymbolCombobox';

const HYPE_GATE: SymbolRule = { ...ETH_GATE, symbol: 'GATE_FUTURE_HYPE_USDT', base: 'HYPE' };
const HYPE_BINANCE: SymbolRule = { ...BTC_BINANCE, symbol: 'BINANCE_FUTURE_HYPE_USDT', base: 'HYPE' };

describe('quick-pick coins', () => {
  it('pair mode: clicking HYPE sets the coin and shows the venue rows', async () => {
    server.use(
      http.get('/api/symbols', ({ request }) => {
        const base = new URL(request.url).searchParams.get('base');
        return HttpResponse.json(env(base === 'HYPE' ? [HYPE_GATE, HYPE_BINANCE] : []));
      }),
    );
    renderWithClient(<PairTicket />);

    await userEvent.click(screen.getByRole('button', { name: 'HYPE' }));

    const user = userEvent.setup();
    await waitForOptions(user, 'Long venue');
    expect(await optionLabels(user, 'Long venue')).toEqual(['Gate', 'Binance']);
    expect(await optionLabels(user, 'Short venue')).toEqual(['Gate', 'Binance']);
    // The active quick-pick is marked as pressed.
    expect(screen.getByRole('button', { name: 'HYPE' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('offers ETH, BTC and HYPE as quick picks, then Other', () => {
    renderWithClient(<PairTicket />);

    const chips = within(screen.getByRole('group', { name: 'Coin' })).getAllByRole('button');
    expect(chips).toHaveLength(4);
    ['ETH', 'BTC', 'HYPE', 'Other'].forEach((coin, i) => expect(chips[i]).toHaveAccessibleName(coin));
  });

  it("single mode: clicking ETH lists ETH's venues in the leg's venue box", async () => {
    server.use(http.get('/api/symbols', () => HttpResponse.json(env([ETH_GATE]))));
    renderWithClient(<SingleTicket />);

    await userEvent.click(screen.getByRole('button', { name: 'ETH' }));

    const user = userEvent.setup();
    await waitForOptions(user, 'Long venue');
    expect(await optionLabels(user, 'Long venue')).toEqual(['Gate']);
  });
});

// ---------------------------------------------------------------------------
// "Other": every coin CrossEx lists perps for
// ---------------------------------------------------------------------------

const rule = (exchange: string, base: string, quote = 'USDT'): SymbolRule => ({
  ...ETH_GATE,
  symbol: `${exchange}_FUTURE_${base}_${quote}`,
  exchange,
  base,
  quote,
});
/** The whole listing: SOL and DOGE on two venues, WIF on Gate only, and a
 * ratio listing (ETHBTC) that is not a coin. */
const LISTING: SymbolRule[] = [
  ETH_GATE,
  BTC_BINANCE,
  BTC_HYPERLIQUID,
  rule('GATE', 'SOL'),
  rule('BINANCE', 'SOL'),
  rule('GATE', 'DOGE'),
  rule('HYPERLIQUID', 'DOGE', 'USDC'),
  rule('GATE', 'WIF'),
  rule('GATE', 'ETHBTC'),
];
const listing = () =>
  http.get('/api/symbols', ({ request }) => {
    const base = new URL(request.url).searchParams.get('base');
    return HttpResponse.json(env(base ? LISTING.filter((r) => r.base === base) : LISTING));
  });

const openOther = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole('button', { name: 'Other' }));
  const box = await screen.findByRole('combobox', { name: 'Search coins' });
  await waitFor(() => expect(screen.queryByText('Loading coins…')).not.toBeInTheDocument());
  return box;
};
const shownCoins = () =>
  within(screen.getByRole('listbox', { name: 'Search coins' }))
    .queryAllByRole('option')
    .map((o) => o.getAttribute('data-value'));

describe('Other coin search', () => {
  it('lists every coin with its venues, drops ratio listings, and filters by name, any case', () => {
    const options = coinOptions(LISTING);
    expect(options.map((o) => o.base)).toEqual(['BTC', 'DOGE', 'ETH', 'SOL', 'WIF']);
    expect(options.find((o) => o.base === 'DOGE')?.venues).toEqual(['GATE', 'HYPERLIQUID']);
    // Exact name first, then names that start with it, then the rest.
    const ranked = coinOptions([rule('GATE', 'SOLV'), rule('GATE', 'SOL'), rule('GATE', 'ASOL')]);
    expect(searchCoins(ranked, 'sol').map((o) => o.base)).toEqual(['SOL', 'SOLV', 'ASOL']);
    expect(searchCoins(options, 'xyz')).toEqual([]);
  });

  it('pair ticket: type, Enter picks the coin; the chip shows it; the venues are that coin\'s', async () => {
    server.use(listing());
    const user = userEvent.setup();
    renderWithClient(<PairTicket />);

    const box = await openOther(user);
    await user.type(box, 'sO');
    expect(shownCoins()).toEqual(['SOL']);
    await user.keyboard('{Enter}');

    // The search closed; the Other chip now names SOL and is the pressed one.
    expect(screen.queryByRole('combobox', { name: 'Search coins' })).not.toBeInTheDocument();
    const chip = screen.getByRole('button', { name: 'Other coin: SOL' });
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'ETH' })).toHaveAttribute('aria-pressed', 'false');

    await waitForOptions(user, 'Long venue');
    expect(await optionLabels(user, 'Long venue')).toEqual(['Gate', 'Binance']);
    expect(await optionLabels(user, 'Short venue')).toEqual(['Gate', 'Binance']);

    // A quick chip takes over again, and the Other chip goes back to "Other".
    await user.click(screen.getByRole('button', { name: 'BTC' }));
    expect(screen.getByRole('button', { name: 'Other' })).toHaveAttribute('aria-pressed', 'false');
  });

  it.each([
    ['pair', PairTicket],
    ['single', SingleTicket],
  ])('the %s ticket says a searched coin has no Telegram alerts, and a quick coin says nothing', async (_, Ticket) => {
    server.use(listing());
    const user = userEvent.setup();
    renderWithClient(<Ticket />);
    await user.type(await openOther(user), 'sol');
    expect(screen.queryByText(/No Telegram alerts/)).not.toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(screen.getByText('No Telegram alerts for SOL.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'ETH' }));
    expect(screen.queryByText(/No Telegram alerts/)).not.toBeInTheDocument();
  });

  it('arrows move, Enter picks the lit row, Escape closes without picking', async () => {
    server.use(listing());
    const user = userEvent.setup();
    renderWithClient(<SingleTicket />);

    const box = await openOther(user);
    // Empty query: every coin, A–Z.
    expect(shownCoins()).toEqual(['BTC', 'DOGE', 'ETH', 'SOL', 'WIF']);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('combobox', { name: 'Search coins' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Other' })).toHaveAttribute('aria-pressed', 'false');

    await openOther(user);
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(screen.getByRole('combobox', { name: 'Search coins' })).toHaveAttribute('aria-activedescendant', expect.stringMatching(/-ETH$/));
    await user.keyboard('{ArrowUp}{Enter}');
    expect(screen.getByRole('button', { name: 'Other coin: DOGE' })).toHaveAttribute('aria-pressed', 'true');
    void box;
  });

  it('says so when nothing matches', async () => {
    server.use(listing());
    const user = userEvent.setup();
    renderWithClient(<PairTicket />);
    const box = await openOther(user);
    await user.type(box, 'xyz');
    expect(screen.getByText('No CrossEx perps for “xyz”')).toBeInTheDocument();
    expect(shownCoins()).toEqual([]);
    await user.keyboard('{Enter}');
    expect(screen.getByRole('combobox', { name: 'Search coins' })).toBeInTheDocument();
  });

  it('a coin on one venue cannot make a pair: listed, not pickable; the single ticket takes it', async () => {
    server.use(listing());
    const user = userEvent.setup();
    const pair = renderWithClient(<PairTicket />);
    let box = await openOther(user);
    await user.type(box, 'wif');
    const wif = within(screen.getByRole('listbox', { name: 'Search coins' })).getByRole('option');
    expect(wif).toHaveAttribute('aria-disabled', 'true');
    expect(wif).toHaveTextContent('Only on Gate · a pair needs two venues');
    expect(within(wif).getByText('Only on Gate · a pair needs two venues')).not.toHaveClass('truncate');
    await user.keyboard('{Enter}');
    await user.click(wif);
    expect(screen.queryByRole('button', { name: 'Other coin: WIF' })).not.toBeInTheDocument();
    pair.unmount();

    renderWithClient(<SingleTicket />);
    box = await openOther(user);
    await user.type(box, 'wif');
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Other coin: WIF' })).toHaveAttribute('aria-pressed', 'true');
    await waitForOptions(user, 'Long venue');
    expect(await optionLabels(user, 'Long venue')).toEqual(['Gate']);
  });
});
