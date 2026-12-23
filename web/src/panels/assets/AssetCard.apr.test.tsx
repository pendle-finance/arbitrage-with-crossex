/**
 * The asset hero's APR. A fully locked book shows its fixed rate exactly as
 * before; a book that is NOT fully locked — which used to show "—" — shows an
 * estimate instead, labelled without "(Fixed)" and split into its fixed and
 * floating parts (his call 2026-10-01).
 */
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetBorosOpen, AssetGroup, AssetPerpOpen } from '../../api/types';
import { server } from '../../test/server';
import { renderWithClient } from '../../test/utils';
import { AssetCard } from './AssetCard';
import { deriveAsset } from './assetModel';

const DAY = 86_400;
const PX = 2500;

const perp = (venue: string, side: 'LONG' | 'SHORT'): AssetPerpOpen => ({
  symbol: `${venue}_FUTURE_ETH_USDT`,
  venue,
  side,
  qty: 100,
  notionalUsd: 100 * PX,
  entryPrice: PX,
  markPrice: PX,
  leverage: 10,
  upnlUsd: 0,
  fundingUsd: 0,
  feesUsd: 0,
  imUsd: 25_000,
  openedAt: Math.floor(Date.now() / 1000) - 10 * DAY,
});

const yu = (marketId: number, venue: string, side: 'LONG' | 'SHORT', sizeToken: number, entryApr: number): AssetBorosOpen => ({
  spreadVenues: null,
  marketId,
  venue,
  side,
  sizeToken,
  maturity: Math.floor(Date.now() / 1000) + 40 * DAY,
  collateral: 'ETH',
  notionalUsd: sizeToken * PX,
  entryApr,
  markApr: entryApr,
  floatingApr: 0.09,
  settleUsd: 0,
  mtmUsd: 0,
  imUsd: sizeToken * 100,
});

/** 100 ETH long Gate / short Hyperliquid, with `locked` ETH of rate legs on each. */
const book = (locked: number): AssetGroup => ({
  base: 'ETH',
  supported: true,
  priceUsd: PX,
  earliestSec: Math.floor(Date.now() / 1000) - 10 * DAY,
  fundingApr7d: { GATE: 0.04, HYPERLIQUID: 0.1 },
  perpOpen: [perp('GATE', 'LONG'), perp('HYPERLIQUID', 'SHORT')],
  perpClosed: [],
  borosOpen: [yu(1, 'GATE', 'LONG', locked, 0.04), yu(2, 'HYPERLIQUID', 'SHORT', locked, 0.08)],
  borosHistory: [],
});

const renderCard = (group: AssetGroup) =>
  renderWithClient(
    <AssetCard
      group={group}
      derived={deriveAsset(group, {}, 0, Math.floor(Date.now() / 1000))}
      sinceSec={0}
      windowPending={false}
      storedSinceSec={undefined}
      defaultSinceSec={null}
      backfilling={false}
      supportedCoins={['ETH']}
      onChangeSince={() => {}}
      exclusions={{}}
      onExclude={() => {}}
    />,
  );

beforeEach(() => {
  server.use(
    http.get('/api/positions', () => HttpResponse.json({ positions: [] })),
    http.get('/api/boros/pair/context', () =>
      HttpResponse.json({ ok: true, data: { markets: [], crossByToken: [], isolatedByMarket: [], defaultSlippageApr: 0.005, maxSlippageApr: 0.05 } }),
    ),
  );
});

describe('the asset hero APR', () => {
  it('a fully locked book keeps "Current APR (Fixed)", its fixed rate and what it pays a day, with no split', async () => {
    renderCard(book(100));
    const label = screen.getByText('Current APR (fixed)');
    // (8% − 4%) on 100 ETH = $10,000 a year.
    expect(screen.getByText('$27.40')).toBeInTheDocument();
    expect(screen.queryByText('Floating')).not.toBeInTheDocument();
    expect(label.title).toBe('Fixed on Boros: 14.29% APR, $27.40 a day');
  });

  it('a part-locked book shows the estimate where the dash was, and its hover splits it', async () => {
    renderCard(book(60));
    expect(screen.queryByText('Current APR (fixed)')).not.toBeInTheDocument();
    // Capital: 2 × $25,000 perps + 2 × 6,000 rate legs = $62,000.
    // Fixed: (8% − 4%) on 60 ETH = $6,000. Floating: 40 ETH × (10% − 4%) = $6,000.
    expect(screen.getByText('19.35%')).toBeInTheDocument();
    expect(screen.getByText('$32.88')).toBeInTheDocument();
    // The split is in the hover only.
    expect(screen.queryByText('9.68%')).not.toBeInTheDocument();

    await userEvent.hover(screen.getByText('Current APR'));
    const tip = await screen.findByRole('tooltip');
    expect(tip).toHaveTextContent('Fixed 9.68%$16.44/day');
    expect(tip).toHaveTextContent('Floating 9.68%≈ $16.44/day');
    // Gate's LONG pays 4% on $100k = $4,000 a year; Hyperliquid's SHORT gets 10% = $10,000.
    expect(tip).toHaveTextContent(/Gate long pays 4\.00%≈ [-−]\$10\.96/);
    expect(tip).toHaveTextContent('Hyperliquid short receives 10.00%≈ $27.40');
    expect(tip.querySelector('i[style*="width"]')).toHaveStyle({ width: '50%' });
  });

  it('draws no bar when the floating part costs money', async () => {
    renderCard({ ...book(60), fundingApr7d: { GATE: 0.1, HYPERLIQUID: 0.04 } });
    await userEvent.hover(screen.getByText('Current APR'));
    const tip = await screen.findByRole('tooltip');
    expect(tip).toHaveTextContent(/Floating [-−]9\.68%≈ [-−]\$16\.44\/day/);
    expect(tip.querySelector('i')).toBeNull();
  });

  it('names the Boros side when a venue holds more Boros than perp', async () => {
    const g = book(100);
    renderCard({ ...g, borosOpen: [yu(1, 'GATE', 'LONG', 100.05, 0.04)] });
    await userEvent.hover(screen.getByText('Current APR'));
    const tip = await screen.findByRole('tooltip');
    expect(tip).toHaveTextContent('Gate Boros long receives 4.00%');
    expect(tip).toHaveTextContent('Hyperliquid short receives 10.00%');
  });

  it('shows a floating part that rounds to zero without a minus', async () => {
    renderCard({ ...book(60), fundingApr7d: { GATE: 0.10001, HYPERLIQUID: 0.1 } });
    await userEvent.hover(screen.getByText('Current APR'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Floating 0.00%');
  });
});

describe('a pair with no Boros position', () => {
  const pairPanel = () => screen.getByRole('tabpanel', { name: /^Fixed Rate Pairs/ });
  const since = Math.floor(Date.now() / 1000) - 3 * DAY;
  const unhedgedBook = (): AssetGroup => {
    const g = book(0);
    const [gate, hl] = g.perpOpen;
    return {
      ...g,
      borosOpen: [],
      perpOpen: [
        { ...gate, fundingApr24h: -0.05, unhedged: { sinceSec: since + DAY, gapQty: 100, fundingUsd: -80 } },
        { ...hl, fundingApr24h: 0.12, unhedged: { sinceSec: since, gapQty: 100, fundingUsd: 200 } },
      ],
    };
  };

  it('shows the funding rate and what it settled on each leg, and says it is unhedged once', () => {
    renderCard(unhedgedBook());
    const panel = pairPanel();
    expect(within(panel).getByText(/Boros positions missing/)).toBeInTheDocument();
    expect(panel).not.toHaveTextContent('No Boros position');
    expect(panel).not.toHaveTextContent('Missing 100 ETH');
    // −$80 on Gate and +$200 on Hyperliquid, from the earlier of the two gaps.
    expect(within(panel).getByRole('button', { name: /Unhedged since .* \$120\.00 funding/ })).toBeInTheDocument();
    const row = (re: RegExp) => within(panel).getAllByRole('row').find((r) => re.test(r.textContent ?? ''));
    expect(row(/^Gate.*7d avg/)).toHaveTextContent(/5\.00%.*7d avg.*4\.00%.*[-−]\$80\.00/);
    expect(row(/^Hyperliquid.*7d avg/)).toHaveTextContent(/12\.00%.*7d avg.*10\.00%.*\$200\.00/);
    // (10% − 4%) on $250,000 a side = $15,000 a year on $50,000 of margin.
    expect(panel).toHaveTextContent(/30\.00% floating/);
    expect(panel).toHaveTextContent(/≈ \$41\.10\/day/);
  });

  it('leaves the time and the amount out when the history of one leg is not known', () => {
    const g = unhedgedBook();
    g.perpOpen[0].unhedged = null;
    renderCard(g);
    expect(pairPanel()).not.toHaveTextContent('Unhedged since');
    expect(pairPanel()).toHaveTextContent('$200.00');
  });

  it('shows the rate a missing side could lock now', async () => {
    const market = (marketId: number, venue: string, midApr: number) => ({
      marketId, venue, base: 'ETH', symbol: `${venue}-ETH`, spreadVenues: null, maturity: Math.floor(Date.now() / 1000) + 40 * DAY,
      collateral: 'ETH', tokenId: 2, midApr, markApr: midApr, bestBid: midApr, bestAsk: midApr, floatingApr: 0.09, isolatedOnly: false,
    });
    server.use(
      http.get('/api/boros/pair/context', () =>
        HttpResponse.json({ ok: true, data: { markets: [market(1, 'Gate', 0.06), market(2, 'Hyperliquid', 0.09)], spreadMarkets: [], crossByToken: [], isolatedByMarket: [], defaultSlippageApr: 0.005, maxSlippageApr: 0.05 } }),
      ),
    );
    localStorage.setItem('crossex.strategy.v1', JSON.stringify({ address: '0x1111111111111111111111111111111111111111' }));
    renderCard(unhedgedBook());
    expect(await within(pairPanel()).findByText(/lock now:.*6\.00%/)).toHaveTextContent(/pay/i);
    expect(within(pairPanel()).getByText(/lock now:.*9\.00%/)).toHaveTextContent(/receive/i);
  });

  it('opens the fees of a pair with no Boros position', async () => {
    const view = unhedgedBook();
    view.perpOpen.forEach((p, i) => Object.assign(p, { feesUsd: 10 + i }));
    renderCard(view);
    await userEvent.click(within(pairPanel()).getByRole('button', { name: /Fees/ }));
    const fees = await screen.findByRole('dialog');
    expect(fees).toHaveTextContent('Perp entry fees−$21.00');
    expect(fees).toHaveTextContent('Est. perp exit fees');
    expect(fees).toHaveTextContent('Total fees');
  });

  it('a market with no mid rate offers no rate to lock', async () => {
    const market = (marketId: number, venue: string, midApr: number) => ({
      marketId, venue, base: 'ETH', symbol: `${venue}-ETH`, spreadVenues: null, maturity: Math.floor(Date.now() / 1000) + 40 * DAY,
      collateral: 'ETH', tokenId: 2, midApr, markApr: midApr, bestBid: midApr, bestAsk: midApr, floatingApr: 0.09, isolatedOnly: false,
    });
    server.use(
      http.get('/api/boros/pair/context', () =>
        HttpResponse.json({ ok: true, data: { markets: [market(1, 'Gate', 0), market(2, 'Hyperliquid', 0.09)], spreadMarkets: [], crossByToken: [], isolatedByMarket: [], defaultSlippageApr: 0.005, maxSlippageApr: 0.05 } }),
      ),
    );
    localStorage.setItem('crossex.strategy.v1', JSON.stringify({ address: '0x1111111111111111111111111111111111111111' }));
    renderCard(unhedgedBook());
    expect(await within(pairPanel()).findByText(/lock now:.*9\.00%/)).toBeInTheDocument();
    expect(within(pairPanel()).getAllByText(/lock now:/)).toHaveLength(1);
  });
});
