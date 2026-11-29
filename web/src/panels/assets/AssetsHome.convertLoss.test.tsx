import { screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import type { AssetBorosOpen, AssetGroup, AssetPerpOpen, AssetViewResponse, VenueFees } from '../../api/types';
import { agentStatus, baseHandlers } from '../../test/fixtures';
import { env, server } from '../../test/server';
import { renderWithClient } from '../../test/utils';
import { STRATEGY_STORAGE_KEY } from '../HomeControls';
import { AssetsHome } from './AssetsHome';

const ROOT = '0x1111111111111111111111111111111111111111';
const NOW = Date.UTC(2026, 8, 18, 12) / 1000;
const JUNE = Date.UTC(2026, 5, 23, 12) / 1000;
const DEC = Date.UTC(2026, 11, 25, 8) / 1000;

const perp = (notionalUsd: number): AssetPerpOpen => ({
  symbol: 'GATE_FUTURE_SOL_USDT',
  venue: 'GATE',
  side: 'LONG',
  qty: notionalUsd / 100,
  notionalUsd,
  entryPrice: 100,
  markPrice: 100,
  leverage: 5,
  upnlUsd: 0,
  fundingUsd: 3,
  feesUsd: 0,
  imUsd: notionalUsd / 5,
  openedAt: JUNE,
});

const boros = (notionalUsd: number): AssetBorosOpen => ({
  spreadVenues: null,
  marketId: 7,
  venue: 'BINANCE',
  maturity: DEC,
  collateral: 'USDT',
  side: 'LONG',
  sizeToken: notionalUsd,
  notionalUsd,
  entryApr: 0.08,
  markApr: 0.08,
  floatingApr: 0.08,
  settleUsd: 0,
  mtmUsd: 0,
  imUsd: notionalUsd / 10,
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

const view = (notionalUsd: number, convertLoss?: AssetViewResponse['convertLoss']): AssetViewResponse => ({
  sinceSec: JUNE,
  nowSec: NOW,
  defaultSinceSec: JUNE,
  assets: [group('ETH', { borosOpen: [boros(notionalUsd)] }), group('SOL', { perpOpen: [perp(notionalUsd)] })],
  supportedCoins: ['ETH', 'SOL'],
  earliestSec: JUNE,
  coverage: { settlementsFromSec: 0, perpClosedFromSec: 0, borosTxnsComplete: true, backfilling: false },
  interest: { paidUsd: 0, byCoin: {}, coversFromSec: 0, available: true },
  convertLoss,
  warnings: [],
});

function serve(body: AssetViewResponse) {
  localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: ROOT, walletUpgraded: true }));
  server.use(
    http.get('/api/boros/agent', () =>
      HttpResponse.json(env(agentStatus({ configured: true, root: ROOT, rootMasked: '0x1111…1111' }))),
    ),
    http.get('/api/fees', () => HttpResponse.json(env<VenueFees[]>([]))),
    http.get('/api/asset-prefs/:book', () => HttpResponse.json(env({ sinceByAsset: {}, exclusions: {}, legSince: {} }))),
    http.get('/api/asset-view/:address', () => HttpResponse.json(env(body))),
    ...baseHandlers(),
  );
}

async function totalShown(body: AssetViewResponse): Promise<number> {
  serve(body);
  const r = renderWithClient(<AssetsHome />);
  await screen.findByText('SOL');
  const text = r.container.querySelector('.text-\\[34px\\]')?.textContent ?? '';
  r.unmount();
  return Number(text.replace(/[^0-9.-]/g, ''));
}

afterEach(() => localStorage.clear());

describe.each([
  [50, 0.1],
  [6_000_000, 13_800],
])('Total account PnL with a Convert loss at $%d', (size, lossUsd) => {
  it('subtracts the Convert loss and shows its own line', async () => {
    const base = await totalShown(view(size));
    const after = await totalShown(view(size, { lossUsd, count: 3, coversFromSec: 0, available: true }));
    expect(after).toBeCloseTo(base - lossUsd, 2);

    serve(view(size, { lossUsd, count: 3, coversFromSec: 0, available: true }));
    renderWithClient(<AssetsHome />);
    const line = await screen.findByText(/after .* Convert loss/);
    expect(line.getAttribute('title')).toMatch(/^Convert loss\t\$.+\nConverts\t3$/);
  });

  it('shows no line and subtracts nothing when the loss is 0 or unavailable', async () => {
    const base = await totalShown(view(size));
    expect(await totalShown(view(size, { lossUsd: 0, count: 0, coversFromSec: 0, available: true }))).toBe(base);
    expect(await totalShown(view(size, { lossUsd, count: 3, coversFromSec: 0, available: false }))).toBe(base);

    serve(view(size, { lossUsd, count: 3, coversFromSec: 0, available: false }));
    renderWithClient(<AssetsHome />);
    await screen.findByText('SOL');
    expect(screen.queryByText(/Convert loss/)).toBeNull();
  });
});

describe('Convert loss line edge cases', () => {
  it('words a net Convert gain as a gain and adds it to the total', async () => {
    const base = await totalShown(view(50));
    const gain = view(50, { lossUsd: -0.5, count: 1, coversFromSec: 0, available: true });
    expect(await totalShown(gain)).toBeCloseTo(base + 0.5, 2);
    serve(gain);
    renderWithClient(<AssetsHome />);
    expect(await screen.findByText('with $0.50 Convert gain')).toBeTruthy();
  });

  it('hides a dust loss that rounds to $0.00', async () => {
    serve(view(50, { lossUsd: 0.002, count: 1, coversFromSec: 0, available: true }));
    renderWithClient(<AssetsHome />);
    await screen.findByText('SOL');
    expect(screen.queryByText(/Convert (loss|gain)/)).toBeNull();
  });
});
