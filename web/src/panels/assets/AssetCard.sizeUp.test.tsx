import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetBorosOpen, AssetGroup, AssetPerpOpen, BorosPairMarketRow } from '../../api/types';
import { blockedReason } from '../../test/blockedReason';
import { agentStatus } from '../../test/fixtures';
import { env, server } from '../../test/server';
import { renderWithClient } from '../../test/utils';
import { useTradeFlowOptional, type StrategyWizardIntent } from '../../trade/TradeFlow';
import { STRATEGY_STORAGE_KEY } from '../HomeControls';
import { AssetCard } from './AssetCard';
import { deriveAsset, type AssetDerived } from './assetModel';

const ADDRESS = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const DAY = 86_400;
const PX = 2500;
const NOW = Date.UTC(2026, 11, 17) / 1000;
const MATURITY = Date.UTC(2027, 0, 29, 8) / 1000;
const SPREAD = 59;

const perp = (venue: string, side: 'LONG' | 'SHORT', qty: number, base = 'ETH'): AssetPerpOpen => ({
  symbol: `${venue}_FUTURE_${base}_USDT`,
  venue,
  side,
  qty,
  notionalUsd: qty * PX,
  entryPrice: PX,
  markPrice: PX,
  leverage: 10,
  upnlUsd: 0,
  fundingUsd: 0,
  feesUsd: 0,
  imUsd: qty * 250,
  openedAt: NOW - 10 * DAY,
});

const yu = (marketId: number, venue: string, side: 'LONG' | 'SHORT', sizeToken: number, over: Partial<AssetBorosOpen> = {}): AssetBorosOpen => ({
  marketId,
  venue,
  side,
  sizeToken,
  maturity: MATURITY,
  spreadVenues: null,
  collateral: 'ETH',
  notionalUsd: sizeToken * PX,
  entryApr: 0.08,
  markApr: 0.08,
  floatingApr: 0.09,
  settleUsd: 0,
  mtmUsd: 0,
  imUsd: sizeToken * 100,
  ...over,
});

const spreadLeg = yu(SPREAD, 'HYPERLIQUID', 'SHORT', 4, { spreadVenues: ['HYPERLIQUID', 'GATE'] });

const group = (borosOpen: AssetBorosOpen[], over: Partial<AssetGroup> = {}): AssetGroup => ({
  base: 'ETH',
  supported: true,
  priceUsd: PX,
  earliestSec: NOW - 10 * DAY,
  perpOpen: [perp('GATE', 'LONG', 4), perp('HYPERLIQUID', 'SHORT', 4)],
  perpClosed: [],
  borosOpen,
  borosHistory: [],
  ...over,
});
const SINGLES = group([yu(1, 'GATE', 'LONG', 4), yu(2, 'HYPERLIQUID', 'SHORT', 4)]);

const row = (marketId: number, venue: string, over: Partial<BorosPairMarketRow> = {}): BorosPairMarketRow => ({
  marketId,
  name: `${venue} ETH`,
  venue,
  base: 'ETH',
  tokenId: 2,
  collateral: 'ETH',
  maturity: MATURITY,
  midApr: 0.08,
  markApr: 0.08,
  maxRateDeviationApr: 0.02,
  spreadVenues: null,
  isolatedOnly: false,
  onIsolatedMargin: false,
  isolatedHasPositionOrOrders: false,
  currentSize: 0,
  collateralPriceUsd: PX,
  closeOnly: false,
  ...over,
});
const spreadRow = (over: Partial<BorosPairMarketRow> = {}) =>
  row(SPREAD, 'HL-GATE', { name: 'ETH Spread', spreadVenues: ['HYPERLIQUID', 'GATE'], currentSize: -4, ...over });

const serveMarkets = (markets: BorosPairMarketRow[], spreadMarkets: BorosPairMarketRow[] = []) =>
  server.use(
    http.get('/api/boros/pair/context', () =>
      HttpResponse.json({
        ok: true,
        data: { markets, spreadMarkets, crossByToken: [], isolatedByMarket: [], defaultSlippageApr: 0.0025, maxSlippageApr: 0.1 },
      }),
    ),
  );

let wizard: StrategyWizardIntent | null = null;
function WizardProbe() {
  wizard = useTradeFlowOptional()?.wizard ?? null;
  return null;
}

const renderCard = (g: AssetGroup, derived: AssetDerived = deriveAsset(g, {}, 0, NOW)) =>
  renderWithClient(
    <>
      <AssetCard
        group={g}
        derived={derived}
        sinceSec={0}
        windowPending={false}
        storedSinceSec={undefined}
        defaultSinceSec={null}
        backfilling={false}
        supportedCoins={['ETH']}
        onChangeSince={() => {}}
        exclusions={{}}
        onExclude={() => {}}
      />
      <WizardProbe />
    </>,
  );

const openPair = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole('tab', { name: /^Fixed Rate Pairs/ }));
  const panel = screen.getByRole('tabpanel', { name: /^Fixed Rate Pairs/ });
  await user.click(within(panel).getByRole('button', { name: /Gate\s*LONG \/ Hyperliquid\s*SHORT/ }));
  return panel;
};

const offReason = async (g: AssetGroup, derived?: AssetDerived) => {
  const user = userEvent.setup();
  renderCard(g, derived);
  const panel = await openPair(user);
  const button = await within(panel).findByRole('button', { name: 'Size up' });
  expect(button).toHaveAttribute('aria-disabled', 'true');
  return blockedReason(user, button);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW * 1000);
  wizard = null;
  localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: ADDRESS }));
  server.use(http.get('/api/positions', () => HttpResponse.json({ positions: [] })));
  serveMarkets([row(1, 'GATE'), row(2, 'HYPERLIQUID')]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('AssetCard, Size up on a group', () => {
  it('a 4-leg group has Size up', async () => {
    const user = userEvent.setup();
    renderCard(SINGLES);
    const panel = await openPair(user);
    const sizeUp = within(panel).getByRole('button', { name: 'Size up' });
    const reduce = within(panel).getByRole('button', { name: 'Reduce this pair' });
    expect(sizeUp.compareDocumentPosition(reduce) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await vi.waitFor(() => expect(sizeUp).not.toHaveAttribute('aria-disabled', 'true'));
    await user.click(sizeUp);
    expect(wizard).toEqual({
      base: 'ETH',
      borosLongVenue: 'GATE',
      borosShortVenue: 'HYPERLIQUID',
      maturity: MATURITY,
      crossexLongVenue: 'GATE',
      crossexShortVenue: 'HYPERLIQUID',
      sizeUp: { marketIds: [1, 2], groupSize: 4 },
    });
  });

  it('a spread group sizes up on the spread, in the base coin', async () => {
    serveMarkets([], [spreadRow()]);
    const user = userEvent.setup();
    renderCard(group([spreadLeg]));
    const panel = await openPair(user);
    const sizeUp = within(panel).getByRole('button', { name: 'Size up' });
    await vi.waitFor(() => expect(sizeUp).not.toHaveAttribute('aria-disabled', 'true'));
    await user.click(sizeUp);
    expect(wizard?.sizeUp).toEqual({ marketIds: [SPREAD], groupSize: 4 });
  });

  it('only a 4-leg group has Size up', async () => {
    const user = userEvent.setup();
    renderCard(group([yu(1, 'GATE', 'LONG', 4)]));
    await user.click(screen.getByRole('tab', { name: /^Fixed Rate Pairs/ }));
    const panel = screen.getByRole('tabpanel', { name: /^Fixed Rate Pairs/ });
    expect(within(panel).queryByRole('button', { name: 'Size up' })).toBeNull();
    const derived = deriveAsset(SINGLES, {}, 0, NOW);
    const noShortBoros = {
      ...derived,
      pairs: derived.pairs.map((p) => ({ ...p, legs: p.legs.filter((l) => !(l.kind === 'yu' && l.side === 'SHORT')) })),
    };
    const { unmount } = renderCard(SINGLES, noShortBoros);
    const panels = screen.getAllByRole('tabpanel', { name: /^Fixed Rate Pairs/ });
    expect(within(panels[1]).queryByRole('button', { name: 'Size up' })).toBeNull();
    unmount();
  });

  it('a watched wallet has no Size up', async () => {
    localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: ADDRESS, walletUpgraded: true }));
    server.use(http.get('/api/boros/agent', () => HttpResponse.json(env(agentStatus({ configured: true, root: OTHER, rootMasked: '0x2222…2222' })))));
    const user = userEvent.setup();
    renderCard(SINGLES);
    const panel = await openPair(user);
    await vi.waitFor(() => expect(within(panel).queryByRole('button', { name: 'Size up' })).toBeNull());
    expect(within(panel).getByRole('button', { name: 'Reduce this pair' })).toBeInTheDocument();
  });

  it('off when the date takes no orders', async () => {
    serveMarkets([row(1, 'GATE', { closeOnly: true }), row(2, 'HYPERLIQUID', { closeOnly: true })], [spreadRow({ currentSize: 0, closeOnly: true })]);
    expect(await offReason(SINGLES)).toBe('Boros takes no new orders for 29 Jan 2027.');
  });

  it('off when a size up would close a position', async () => {
    serveMarkets([row(1, 'GATE', { currentSize: -0.5 }), row(2, 'HYPERLIQUID')], [spreadRow({ closeOnly: true })]);
    expect(await offReason(group([spreadLeg]))).toBe('You hold the opposite Boros position for 29 Jan 2027.');
  });

  it('says when the markets are not read', async () => {
    server.use(
      http.get('/api/boros/pair/context', async () => {
        await delay('infinite');
        return HttpResponse.json({});
      }),
    );
    expect(await offReason(SINGLES)).toBe('Loading Boros markets.');
    cleanup();
    server.use(http.get('/api/boros/pair/context', () => HttpResponse.json({ ok: false, error: { code: 'X', message: 'down' } }, { status: 500 })));
    const user = userEvent.setup();
    renderCard(SINGLES);
    const panel = await openPair(user);
    const button = within(panel).getByRole('button', { name: 'Size up' });
    await vi.waitFor(async () => {
      await user.hover(button);
      expect((await screen.findByRole('tooltip')).textContent).toBe('Boros markets did not load.');
    });
  });

  it('off on isolated margin', async () => {
    expect(await offReason(group([yu(1, 'GATE', 'LONG', 4, { marginMode: 'isolated' }), yu(2, 'HYPERLIQUID', 'SHORT', 4)]))).toBe(
      'This Boros position is on isolated margin. Switch it to cross margin on Boros first.',
    );
  });

  it('off with two markets on one side', async () => {
    const derived = deriveAsset(SINGLES, {}, 0, NOW);
    const twoLong = {
      ...derived,
      pairs: derived.pairs.map((p) => {
        const long = p.legs.find((l) => l.kind === 'yu' && l.side === 'LONG')!;
        return { ...p, legs: [...p.legs, { ...long, marketId: 3 }] };
      }),
    };
    expect(await offReason(SINGLES, twoLong)).toBe('Size up needs one Boros position per side. This group has two.');
  });

  it('off for a coin the app cannot open', async () => {
    const sol = group([yu(1, 'GATE', 'LONG', 4, { collateral: 'USDT' }), yu(2, 'HYPERLIQUID', 'SHORT', 4, { collateral: 'USDT' })], {
      base: 'SOL',
      supported: false,
      perpOpen: [perp('GATE', 'LONG', 4, 'SOL'), perp('HYPERLIQUID', 'SHORT', 4, 'SOL')],
    });
    expect(await offReason(sol)).toBe('The app cannot open SOL on Boros.');
  });
});
