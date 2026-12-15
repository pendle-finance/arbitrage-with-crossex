import { fireEvent, screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import type { AssetBorosOpen, AssetGroup, AssetPerpOpen, AssetViewResponse, VenueFees } from '../../api/types';
import { agentStatus, baseHandlers } from '../../test/fixtures';
import { env, server } from '../../test/server';
import { renderWithClient } from '../../test/utils';
import { fmtUsd } from '../../lib/fmt';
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

async function breakdownOf(body: AssetViewResponse): Promise<string[]> {
  serve(body);
  renderWithClient(<AssetsHome />);
  fireEvent.click(await screen.findByRole('button', { name: 'PnL breakdown' }));
  const card = document.querySelector('[data-pnl-breakdown]')!;
  return [...card.children].map((c) => c.textContent ?? '').filter((s) => s !== '');
}

const coins = (rows: string[]) => rows.slice(0, 4);

describe.each([
  [50, 0.1],
  [6_000_000, 13_800],
])('Total account PnL with a Convert loss at $%d', (size, lossUsd) => {
  it('subtracts the Convert loss, and the breakdown rows add up to the total', async () => {
    const base = await totalShown(view(size));
    const body = view(size, { lossUsd, count: 3, coversFromSec: 0, available: true });
    const after = await totalShown(body);
    expect(after).toBeCloseTo(base - lossUsd, 2);

    const rows = await breakdownOf(body);
    expect(coins(rows).filter((_, i) => i % 2 === 0).sort()).toEqual([expect.stringMatching(/ETH$/), expect.stringMatching(/SOL$/)]);
    expect(rows.slice(4)).toEqual(['Convert loss (3 Converts)', fmtUsd(-lossUsd), 'Total', fmtUsd(after)]);
    const coinSum = coins(rows)
      .filter((_, i) => i % 2 === 1)
      .reduce((sum, v) => sum + Number(v.replace(/[^0-9.-]/g, '')), 0);
    expect(coinSum - lossUsd).toBeCloseTo(after, 1);
  });

  it('subtracts nothing and lists no cost row when the loss is 0 or unavailable', async () => {
    const base = await totalShown(view(size));
    expect(await totalShown(view(size, { lossUsd: 0, count: 0, coversFromSec: 0, available: true }))).toBe(base);
    expect(await totalShown(view(size, { lossUsd, count: 3, coversFromSec: 0, available: false }))).toBe(base);

    const rows = await breakdownOf(view(size, { lossUsd, count: 3, coversFromSec: 0, available: false }));
    expect(rows.slice(4)).toEqual(['Total', fmtUsd(base)]);
  });
});

describe('PnL breakdown edge cases', () => {
  it('names the three coins that moved PnL most and sums the rest into Others', async () => {
    const pnl = { ETH: 1, SOL: -50, BTC: 30, XAU: 0.5, HYPE: 20 };
    const body = view(50);
    body.assets = Object.entries(pnl).map(([base, fundingUsd]) => group(base, { perpOpen: [{ ...perp(50), symbol: `GATE_FUTURE_${base}_USDT`, fundingUsd }] }));
    const total = await totalShown(body);
    const rows = await breakdownOf(body);
    const head = rows.slice(0, 8);
    expect(head.filter((_, i) => i % 2 === 0)).toEqual([
      expect.stringMatching(/SOL$/),
      expect.stringMatching(/BTC$/),
      expect.stringMatching(/HYPE$/),
      'Others (2)',
    ]);
    expect(head[7]).toBe(fmtUsd(1.5));
    expect(rows.slice(8)).toEqual(['Total', fmtUsd(total)]);
  });

  it('keeps a single leftover coin on its own row', async () => {
    const body = view(50);
    body.assets = ['ETH', 'SOL', 'BTC', 'HYPE'].map((base) => group(base, { perpOpen: [{ ...perp(50), symbol: `GATE_FUTURE_${base}_USDT` }] }));
    const rows = await breakdownOf(body);
    expect(rows).not.toContain('Others (1)');
    expect(rows.filter((r) => /(ETH|SOL|BTC|HYPE)$/.test(r))).toHaveLength(4);
  });

  it('lists a net Convert gain as a gain and adds it to the total', async () => {
    const base = await totalShown(view(50));
    const gain = view(50, { lossUsd: -0.5, count: 1, coversFromSec: 0, available: true });
    expect(await totalShown(gain)).toBeCloseTo(base + 0.5, 2);
    expect((await breakdownOf(gain)).slice(4, 6)).toEqual(['Convert gain (1 Convert)', '$0.50']);
  });

  it('lists no row for a dust loss that rounds to $0.00', async () => {
    const rows = await breakdownOf(view(50, { lossUsd: 0.002, count: 1, coversFromSec: 0, available: true }));
    expect(rows.slice(4, 5)).toEqual(['Total']);
  });

  it('lists borrow interest and the Convert loss under the coins, with no text line beside the total', async () => {
    const body = { ...view(50, { lossUsd: 32.47, count: 14, coversFromSec: 0, available: true }), interest: { paidUsd: 38.29, byCoin: { USDT: 38.29 }, coversFromSec: 0, available: true } };
    const total = await totalShown(body);
    const rows = await breakdownOf(body);
    expect(rows.slice(4)).toEqual(['Borrow interest', '-$38.29', 'Convert loss (14 Converts)', '-$32.47', 'Total', fmtUsd(total)]);
    expect(screen.queryByText(/after .* (borrow interest|costs|Convert loss)/)).toBeNull();
  });
});
