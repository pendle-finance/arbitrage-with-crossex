import { useQueryClient } from '@tanstack/react-query';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetGroup, AssetPerpOpen, AssetViewResponse, VenueFees } from '../../api/types';
import { baseHandlers } from '../../test/fixtures';
import { env, server } from '../../test/server';
import { renderWithClient } from '../../test/utils';
import { STRATEGY_STORAGE_KEY } from '../HomeControls';
import { AssetsHome } from './AssetsHome';

const ADDRESS = '0x' + 'ab'.repeat(20);
const NOW = Date.UTC(2026, 8, 18, 12) / 1000;
const JUNE = Date.UTC(2026, 5, 23, 12) / 1000;

const perp = (base: string, fundingUsd: number): AssetPerpOpen => ({
  symbol: `GATE_FUTURE_${base}_USDT`,
  venue: 'GATE',
  side: 'LONG',
  qty: 1,
  notionalUsd: 100,
  entryPrice: 100,
  markPrice: 100,
  leverage: 5,
  upnlUsd: 0,
  fundingUsd,
  feesUsd: 0,
  imUsd: 20,
  openedAt: JUNE,
});

const group = (base: string, over: Partial<AssetGroup>): AssetGroup => ({
  base,
  supported: true,
  priceUsd: 100,
  earliestSec: JUNE,
  perpOpen: [],
  perpClosed: [],
  borosOpen: [],
  borosHistory: [],
  ...over,
});

const assetView: AssetViewResponse = {
  sinceSec: JUNE,
  nowSec: NOW,
  defaultSinceSec: JUNE,
  assets: [
    group('ETH', { perpOpen: [perp('ETH', 5)] }),
    group('SOL', { supported: false, perpOpen: [perp('SOL', 12)] }),
    group('BTC', {
      perpClosed: [
        {
          symbol: 'GATE_FUTURE_BTC_USDT',
          venue: 'GATE',
          closedPnlUsd: 0.2,
          fundingUsd: 0,
          feesUsd: 0,
          count: 1,
          lastClosedAt: JUNE,
          dedupedIntoOpen: false,
          rows: [],
        },
      ],
    }),
  ],
  supportedCoins: ['ETH', 'HYPE', 'BTC'],
  earliestSec: JUNE,
  coverage: { settlementsFromSec: 0, perpClosedFromSec: 0, borosTxnsComplete: true, backfilling: false },
  warnings: [],
};

let requested: URL[] = [];

describe('AssetsHome with a held coin the terminal does not support', () => {
  beforeEach(() => {
    requested = [];
    localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: ADDRESS }));
    server.use(
      ...baseHandlers(),
      http.get('/api/credentials', () => HttpResponse.json(env({ configured: true, keyMasked: 'gk_****abcd' }))),
      http.get('/api/fees', () => HttpResponse.json(env<VenueFees[]>([]))),
      http.get('/api/asset-prefs/:book', () => HttpResponse.json(env({ sinceByAsset: {}, exclusions: {}, legSince: {} }))),
      http.get('/api/asset-view/:address', ({ request }) => {
        requested.push(new URL(request.url));
        return HttpResponse.json(env(assetView));
      }),
    );
  });

  it('adds the SOL leg PnL to the totals strip, held coin counts in totals', async () => {
    renderWithClient(<AssetsHome />);
    await screen.findByText('SOL');
    const strip = screen.getAllByText('Total account PnL')[0].nextElementSibling!;
    expect(strip).toHaveTextContent('$17.20');
  });

  it('keeps every digit of a $6M SOL leg in the totals strip, held coin counts in totals', async () => {
    const whale = group('SOL', { supported: false, perpOpen: [{ ...perp('SOL', 6_000_000.37), notionalUsd: 30_000_000 }] });
    server.use(http.get('/api/asset-view/:address', () => HttpResponse.json(env({ ...assetView, assets: [whale] }))));
    renderWithClient(<AssetsHome />);
    await screen.findByText('SOL');
    const strip = screen.getAllByText('Total account PnL')[0].nextElementSibling!;
    expect(strip).toHaveTextContent('$6,000,000.37');
  });

  it('asks the server for its default date when no date is stored, held coin counts in totals', async () => {
    renderWithClient(<AssetsHome />);
    await screen.findByText('SOL');
    expect(requested.length).toBeGreaterThan(0);
    expect(requested.every((u) => !u.searchParams.has('since'))).toBe(true);
  });

  it('shows every coin as a card with no dust line, no dust fold', async () => {
    renderWithClient(<AssetsHome />);
    await screen.findByText('ETH');
    await userEvent.click(screen.getByRole('checkbox', { name: /Hide assets with no position/ }));
    await screen.findByText('BTC');
    expect(screen.queryByText(/dust asset/)).toBeNull();
  });

  const Refresh = () => {
    const client = useQueryClient();
    return <button onClick={() => void client.invalidateQueries()}>refresh</button>;
  };
  const showBook = (before: AssetGroup, after: AssetGroup[]) => {
    let assets = [before];
    server.use(http.get('/api/asset-view/:address', () => HttpResponse.json(env({ ...assetView, assets }))));
    renderWithClient(
      <>
        <Refresh />
        <AssetsHome />
      </>,
    );
    return () => {
      assets = after;
      fireEvent.click(screen.getByText('refresh'));
    };
  };

  it.each([
    ['ZEC', false, 'is listed with no position', true],
    ['ZEC', false, 'is not listed', false],
    ['ETH', true, 'is listed with no position', true],
    ['ETH', true, 'is not listed', false],
  ])('%s (supported: %s): the close window stays when the coin %s', async (base, supported, _, listed) => {
    const user = userEvent.setup();
    const pair = group(base, {
      supported,
      perpOpen: [
        { ...perp(base, 0), qty: 100, notionalUsd: 10_000 },
        { ...perp(base, 0), symbol: `OKX_FUTURE_${base}_USDT`, venue: 'OKX', side: 'SHORT', qty: 100, notionalUsd: 10_000 },
      ],
    });
    const closeAll = showBook(pair, listed ? [group(base, { supported })] : []);
    await user.click(await screen.findByRole('button', { name: 'Close perps' }));
    const dialog = screen.getByRole('dialog');
    closeAll();
    expect(await within(dialog).findByText('Closed')).toBeInTheDocument();
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /Close both/ })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Close perps' })).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByRole('button', { name: /Change the start date|PnL waterfall/ })).toBeNull();
  });

  it('the window of one Boros leg turns its button off once the leg is gone', async () => {
    const user = userEvent.setup();
    const maturity = Math.floor(Date.now() / 1000) + 60 * 86_400;
    server.use(
      http.get('/api/boros/agent', () => HttpResponse.json(env({ configured: true, expired: false, root: ADDRESS }))),
      http.get('/api/boros/pair/context', () =>
        HttpResponse.json(
          env({ markets: [], spreadMarkets: [], crossByToken: [], isolatedByMarket: [], defaultSlippageApr: 0.0025, maxSlippageApr: 0.1 }),
        ),
      ),
    );
    const single = group('ETH', {
      borosOpen: [
        {
          marketId: 7,
          venue: 'GATE',
          side: 'LONG',
          sizeToken: 12,
          maturity,
          spreadVenues: null,
          collateral: 'ETH',
          notionalUsd: 1200,
          entryApr: 0.08,
          markApr: 0.08,
          floatingApr: 0.09,
          settleUsd: 0,
          mtmUsd: 0,
          imUsd: 100,
        },
      ],
    });
    const closeAll = showBook(single, [group('ETH', {})]);
    await user.click(await screen.findByRole('button', { name: /^Ungrouped positions/ }));
    await user.click(screen.getByRole('button', { name: /^Close Gate/ }));
    const dialog = screen.getByRole('dialog');
    const hold = await within(dialog).findByRole('button', { name: 'Close position' });
    await waitFor(() => expect(hold).toBeEnabled());
    closeAll();
    expect(await within(dialog).findByText('Closed')).toBeInTheDocument();
    expect(hold).toBeDisabled();
  });
});
