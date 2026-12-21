import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetBorosHistory, AssetBorosOpen, AssetGroup, AssetPerpOpen } from '../../api/types';
import { server } from '../../test/server';
import { renderWithClient } from '../../test/utils';
import { useTradeFlowOptional } from '../../trade/TradeFlow';
import { STRATEGY_STORAGE_KEY } from '../HomeControls';
import { AssetCard } from './AssetCard';
import { deriveAsset } from './assetModel';

const ADDRESS = '0x1111111111111111111111111111111111111111';
const DAY = 86_400;
const PX = 2500;
const NOW = Math.floor(Date.now() / 1000);
const MATURITY = NOW + 50 * DAY;
const SPREAD = 59;

const perp = (venue: string, side: 'LONG' | 'SHORT', qty: number): AssetPerpOpen => ({
  symbol: `${venue}_FUTURE_ETH_USDT`,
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
  imUsd: qty * 104,
  openedAt: NOW - 2 * DAY,
});

const spreadLeg: AssetBorosOpen = {
  marketId: SPREAD,
  venue: 'HYPERLIQUID',
  spreadVenues: ['HYPERLIQUID', 'GATE'],
  side: 'SHORT',
  sizeToken: 0.555,
  maturity: MATURITY,
  collateral: 'ETH',
  notionalUsd: 0.555 * PX,
  entryApr: 0.0348,
  markApr: 0.034,
  floatingApr: 0.04,
  settleUsd: 0.05,
  mtmUsd: 0,
  imUsd: 20,
};

const spreadHistory: AssetBorosHistory = {
  marketId: SPREAD,
  venue: 'HYPERLIQUID',
  spreadVenues: ['HYPERLIQUID', 'GATE'],
  maturity: MATURITY,
  settleUsd: 12.34,
  settleFeeUsd: 0,
  tradePnlUsd: 0,
  tradeFeeUsd: 0,
};

const book = (borosOpen: AssetBorosOpen[], borosHistory: AssetBorosHistory[] = []): AssetGroup => ({
  base: 'ETH',
  supported: true,
  priceUsd: PX,
  earliestSec: NOW - 10 * DAY,
  perpOpen: [perp('HYPERLIQUID', 'SHORT', 0.555), perp('GATE', 'LONG', 0.555)],
  perpClosed: [],
  borosOpen,
  borosHistory,
});

const spreadRow = {
  marketId: SPREAD,
  name: 'ETH Spread',
  venue: 'HL-GATE',
  base: 'ETH',
  tokenId: 2,
  collateral: 'ETH',
  maturity: MATURITY,
  midApr: 0.0348,
  markApr: 0.0348,
  maxRateDeviationApr: 0.02,
  spreadVenues: ['HYPERLIQUID', 'GATE'],
  isolatedOnly: false,
  onIsolatedMargin: false,
  isolatedHasPositionOrOrders: false,
  currentSize: 0,
  collateralPriceUsd: PX,
  closeOnly: false,
};

let lastPrefill: unknown = null;
function PrefillProbe() {
  lastPrefill = useTradeFlowOptional()?.borosOpenPrefill ?? null;
  return null;
}

const cardTree = (group: AssetGroup) => (
  <>
    <AssetCard
      group={group}
      derived={deriveAsset(group, {}, 0, NOW)}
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
    <PrefillProbe />
  </>
);
const renderCard = (group: AssetGroup) => renderWithClient(cardTree(group));

const showPairs = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole('tab', { name: /^Fixed Rate Pairs/ }));
};
const showBundles = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(screen.getByRole('tab', { name: /^Funding Bundles/ }));
};
const bundleRow = (name: RegExp) => screen.getByRole('button', { name }).closest('tr') as HTMLElement;

beforeEach(() => {
  lastPrefill = null;
  localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: ADDRESS }));
  server.use(
    http.get('/api/positions', () => HttpResponse.json({ positions: [] })),
    http.get('/api/boros/pair/context', () =>
      HttpResponse.json({
        ok: true,
        data: {
          markets: [],
          spreadMarkets: [spreadRow],
          crossByToken: [],
          isolatedByMarket: [],
          defaultSlippageApr: 0.0025,
          maxSlippageApr: 0.1,
        },
      }),
    ),
  );
});

describe('AssetCard with a spread leg', () => {
  it('pair row reads HL-GATE', async () => {
    const user = userEvent.setup();
    renderCard(book([spreadLeg]));
    await showPairs(user);
    await user.click(screen.getByRole('button', { name: /^Gate\s*LONG/ }));
    const table = screen.getByRole('columnheader', { name: 'Position' }).closest('table') as HTMLElement;
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(3);
    const borosRow = rows.find((r) => within(r).queryByText('HL-GATE'))!;
    expect(within(borosRow).getByText('Boros')).toBeInTheDocument();
    expect(within(borosRow).getByText('SHORT')).toBeInTheDocument();
    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(/Hyperliquid-gate|HYPERLIQUID-GATE|HYPERLIQUID_GATE/);
  });

  it('tab reads Pairs', () => {
    renderCard(book([spreadLeg]));
    expect(screen.getByRole('tab', { name: /^Fixed Rate Pairs\s*\d+$/ })).toBeInTheDocument();
    expect(screen.queryByText(/4 Leg Pairs/)).toBeNull();
  });

  it('missing offers the spread', async () => {
    const user = userEvent.setup();
    renderCard(book([]));
    await showPairs(user);
    expect((await screen.findAllByText('Boros position missing')).length).toBeGreaterThan(0);
    const open = await screen.findByRole('button', { name: 'Open Boros position' });
    expect(screen.queryByRole('button', { name: 'Open position' })).toBeNull();
    expect(screen.queryByText('Open both Boros positions')).toBeNull();
    expect(screen.getAllByText('HL-GATE').length).toBeGreaterThan(0);
    await user.click(open);
    await waitFor(() => expect(lastPrefill).not.toBeNull());
    expect(lastPrefill).toMatchObject({ base: 'ETH', longVenue: 'GATE', shortVenue: 'HYPERLIQUID' });
  });

  it('missing with a close-only spread counts as no spread: it offers both singles', async () => {
    server.use(
      http.get('/api/boros/pair/context', () =>
        HttpResponse.json({
          ok: true,
          data: {
            markets: [],
            spreadMarkets: [{ ...spreadRow, closeOnly: true }],
            crossByToken: [],
            isolatedByMarket: [],
            defaultSlippageApr: 0.0025,
            maxSlippageApr: 0.1,
          },
        }),
      ),
    );
    const user = userEvent.setup();
    renderCard(book([]));
    await showPairs(user);
    expect(await screen.findByText('Open both Boros positions')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open Boros position' })).toBeNull();
  });

  it('missing pair shows a skeleton while the spread lookup loads', async () => {
    server.use(
      http.get('/api/boros/pair/context', async () => {
        await delay('infinite');
        return HttpResponse.json({});
      }),
    );
    const user = userEvent.setup();
    const { container } = renderCard(book([]));
    await showPairs(user);
    expect(container.querySelector('.animate-pulse.h-12')).not.toBeNull();
    expect(screen.queryByText('Open both Boros positions')).toBeNull();
    expect(screen.queryByText('Open Boros position')).toBeNull();
  });

  it('missing pair shows the dev card with Close perps while a failed spread lookup retries', async () => {
    let asked = 0;
    server.use(
      http.get('/api/boros/pair/context', () => {
        asked += 1;
        return HttpResponse.json({ ok: false, error: 'down' }, { status: 500 });
      }),
    );
    const retrying = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchInterval: false, refetchOnWindowFocus: false } },
    });
    retrying.setQueryDefaults(['boros', 'pair', 'context'], { retry: 3, retryDelay: 60_000 });
    const user = userEvent.setup();
    const { container } = renderWithClient(<QueryClientProvider client={retrying}>{cardTree(book([]))}</QueryClientProvider>);
    await showPairs(user);
    await waitFor(() => expect(asked).toBe(1));
    expect(await screen.findByText('Open both Boros positions')).toBeInTheDocument();
    expect(retrying.getQueryState(['boros', 'pair', 'context', ADDRESS])).toMatchObject({ status: 'pending', fetchFailureCount: 1 });
    expect(screen.getAllByRole('button', { name: 'Close perps' }).length).toBeGreaterThan(0);
    expect(container.querySelector('.animate-pulse.h-12')).toBeNull();
  });

  it('missing pair with no spread at its maturity offers both singles once loaded', async () => {
    server.use(
      http.get('/api/boros/pair/context', () =>
        HttpResponse.json({
          ok: true,
          data: {
            markets: [],
            spreadMarkets: [],
            crossByToken: [],
            isolatedByMarket: [],
            defaultSlippageApr: 0.0025,
            maxSlippageApr: 0.1,
          },
        }),
      ),
    );
    const user = userEvent.setup();
    const { container } = renderCard(book([]));
    await showPairs(user);
    expect(await screen.findByText('Open both Boros positions')).toBeInTheDocument();
    expect(container.querySelector('.animate-pulse.h-12')).toBeNull();
  });

  it('bundles put the spread venue first and count the spread on both cards', async () => {
    const user = userEvent.setup();
    renderCard(book([spreadLeg]));
    await showBundles(user);
    const hl = screen.getByRole('button', { name: /^Hyperliquid\s*SHORT/ });
    const gate = screen.getByRole('button', { name: /^Gate\s*LONG/ });
    expect(hl.compareDocumentPosition(gate) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(hl.textContent).toContain('1 active');
    expect(gate.textContent).toContain('1 active');
  });

  it('a venue the spread hedges stays an active bundle when its own perp is gone', async () => {
    const user = userEvent.setup();
    renderCard({ ...book([spreadLeg]), perpOpen: [perp('HYPERLIQUID', 'SHORT', 0.555)] });
    await showBundles(user);
    expect(screen.getByRole('button', { name: /^Gate Perp leg missing 1 active$/ })).toBeInTheDocument();
    expect(screen.getAllByRole('tab', { name: /^Funding Bundles\s*2$/ }).length).toBeGreaterThan(0);
    expect(screen.queryByText('Closed funding bundles')).not.toBeInTheDocument();
  });

  it('spread sits on the first venue', async () => {
    const user = userEvent.setup();
    renderCard(book([spreadLeg], [spreadHistory]));
    await showBundles(user);
    const hl = bundleRow(/^Hyperliquid\s*SHORT/);
    expect(hl.textContent).toContain('$12.34');
    expect(bundleRow(/^Gate\s*LONG/).textContent).not.toContain('12.34');
    expect(within(hl).getByText(/receive/).textContent).toMatch(/receive\s*3\.48%/);
    await user.click(screen.getByRole('button', { name: /^Hyperliquid\s*SHORT/ }));
    const spreadRows = (await screen.findAllByText('ETH Spread HL-GATE')).map((el) => el.closest('tr') as HTMLElement);
    expect(spreadRows).toHaveLength(1);
    expect(spreadRows[0].textContent).toMatch(/3\.48%/);
    expect(spreadRows[0].textContent).not.toContain('in Hyperliquid');
  });

  it('the per-leg breakdown names a spread market by its spread, on one line', async () => {
    const user = userEvent.setup();
    renderCard(book([spreadLeg], [spreadHistory]));
    await user.click(await screen.findByRole('button', { name: 'ETH PnL breakdown' }));
    await user.click(await screen.findByRole('button', { name: 'Per-leg breakdown' }));
    const modal = await screen.findByRole('dialog');
    const rows = within(modal).getAllByText('ETH Spread HL-GATE').map((el) => el.closest('tr') as HTMLElement);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('$12.34');
  });

  it('second venue shows in Hyperliquid', async () => {
    const user = userEvent.setup();
    renderCard(book([spreadLeg]));
    await showBundles(user);
    const gate = bundleRow(/^Gate\s*LONG/);
    expect(within(gate).getAllByText('—').length).toBeGreaterThan(0);
    expect(within(gate).queryByText(/receive|pay /)).toBeNull();
    await user.click(screen.getByRole('button', { name: /^Gate\s*LONG/ }));
    await waitFor(() => expect(screen.getAllByText('in Hyperliquid')).toHaveLength(2));
    for (const el of screen.getAllByText('in Hyperliquid')) {
      expect(el.closest('tr')?.textContent).toContain('HL-GATE');
    }
  });

  it('either row closes the spread', async () => {
    const user = userEvent.setup();
    renderCard(book([spreadLeg]));
    await showBundles(user);
    await user.click(screen.getByRole('button', { name: /^Gate\s*LONG/ }));
    await user.click(screen.getByRole('button', { name: /^Hyperliquid\s*SHORT/ }));
    const closes = await screen.findAllByRole('button', { name: 'Close ETH Spread HL-GATE' });
    expect(closes).toHaveLength(2);
    await user.click(closes[closes.length - 1]);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Close ETH Spread HL-GATE');
    expect(dialog.textContent).toMatch(/0\.555/);
  });

  it('the close form for a hedged spread pair is titled for the Boros leg, not the pair', async () => {
    const user = userEvent.setup();
    renderCard(book([spreadLeg]));
    await showPairs(user);
    await user.click(screen.getByRole('button', { name: /^Gate\s*LONG/ }));
    await user.click(await screen.findByRole('button', { name: 'Reduce this pair' }));
    await user.click(screen.getByRole('menuitem', { name: 'Close Boros' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toMatch(/^Close Boros position/);
    expect(dialog.textContent).not.toContain('Close pair');
  });

  // mozzarella 2026-10-14: spread and single markets are separate groups.
  const single = (marketId: number, venue: string, side: 'LONG' | 'SHORT', entryApr: number): AssetBorosOpen => ({
    ...spreadLeg,
    marketId,
    venue,
    spreadVenues: null,
    side,
    sizeToken: 0.3,
    notionalUsd: 0.3 * PX,
    entryApr,
    markApr: entryApr,
  });

  it('a spread and two singles at the same venues and term are two pairs, each closing its own legs', async () => {
    const user = userEvent.setup();
    const g = {
      ...book([spreadLeg, single(51, 'HYPERLIQUID', 'SHORT', 0.083), single(60, 'GATE', 'LONG', 0.048)]),
      perpOpen: [perp('HYPERLIQUID', 'SHORT', 0.855), perp('GATE', 'LONG', 0.855)],
    };
    renderCard(g);
    expect(screen.getByRole('tab', { name: /^Fixed Rate Pairs\s*2$/ })).toBeInTheDocument();
    await showPairs(user);
    const rows = screen.getAllByRole('button', { name: /^Gate\s*LONG/ });
    expect(rows).toHaveLength(2);
    // The spread pair names its market, so the twins read differently.
    expect(rows.filter((r) => /ETH Spread HL-GATE/.test(r.textContent ?? ''))).toHaveLength(1);
    for (const [i, legs] of [
      [0, 1],
      [1, 2],
    ] as const) {
      await user.click(screen.getAllByRole('button', { name: /^Gate\s*LONG/ })[i]);
      const reduces = await screen.findAllByRole('button', { name: 'Reduce this pair' });
      await user.click(reduces[reduces.length - 1]);
      await user.click(screen.getByRole('menuitem', { name: 'Close Boros' }));
      const dialog = await screen.findByRole('dialog');
      // One row a market, always shown: the spread pair one, the singles two.
      expect(within(dialog).getAllByText(/^mark \d/)).toHaveLength(legs);
      expect(within(dialog).queryByText(/ fixed · mark /)).not.toBeInTheDocument();
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await user.click(screen.getAllByRole('button', { name: /^Gate\s*LONG/ })[i]);
    }
  });

  it('perps plus one single offer the other single, even with a spread listed', async () => {
    const user = userEvent.setup();
    renderCard({ ...book([single(60, 'GATE', 'LONG', 0.048)]), perpOpen: [perp('HYPERLIQUID', 'SHORT', 0.3), perp('GATE', 'LONG', 0.3)] });
    await showPairs(user);
    expect(await screen.findByRole('button', { name: 'Open position' })).toHaveAttribute(
      'title',
      expect.stringMatching(/^Open only the Hyperliquid Short Boros position/),
    );
    expect(screen.queryByRole('button', { name: 'Open Boros position' })).toBeNull();
  });

  it('perps plus a part single split by size: the covered part offers the other single, the rest the spread', async () => {
    const user = userEvent.setup();
    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void errors.push(a.map(String).join(' ')));
    const part = { ...single(60, 'GATE', 'LONG', 0.048), sizeToken: 0.05, notionalUsd: 0.05 * PX };
    renderCard({ ...book([part]), perpOpen: [perp('HYPERLIQUID', 'SHORT', 0.3), perp('GATE', 'LONG', 0.3)] });
    await showPairs(user);
    const openLeg = await screen.findAllByRole('button', { name: 'Open position' });
    expect(openLeg).toHaveLength(1);
    expect(openLeg[0]).toHaveAttribute('title', expect.stringMatching(/^Open only the Hyperliquid Short Boros position, at 0\.05\b/));
    const spread = await screen.findByRole('button', { name: 'Open Boros position' });
    expect(spread).toHaveAttribute('title', expect.stringMatching(/HL-GATE position, at 0\.25\b/));
    expect(screen.queryByRole('button', { name: 'Open both Boros positions' })).toBeNull();
    await user.click(spread);
    await waitFor(() => expect(lastPrefill).not.toBeNull());
    expect(lastPrefill).toMatchObject({ longVenue: 'GATE', shortVenue: 'HYPERLIQUID', maturity: MATURITY, sizeBase: 0.25 });
    spy.mockRestore();
    expect(errors.filter((e) => /same key/.test(e))).toEqual([]);
  });

  it('the head chip says Not fully hedged when a Boros position is held but too small, not that it is missing', async () => {
    // The Gate single covers 0.05 of 0.3: a deficit, not a missing leg — the card lists it.
    const part = { ...single(60, 'GATE', 'LONG', 0.048), sizeToken: 0.05, notionalUsd: 0.05 * PX };
    renderCard({ ...book([part]), perpOpen: [perp('HYPERLIQUID', 'SHORT', 0.3), perp('GATE', 'LONG', 0.3)] });
    const head = (text: string) => screen.queryAllByText(text).filter((el) => !el.closest('div.overflow-x-auto'));
    expect(await screen.findAllByText('Not fully hedged')).not.toHaveLength(0);
    expect(head('Not fully hedged')).toHaveLength(1);
    expect(head('Boros position missing')).toHaveLength(0);
    expect(head('Boros positions missing')).toHaveLength(0);
  });

  it('a spread and 2 singles with no perps are 2 Boros-only cards with their own keys', async () => {
    const user = userEvent.setup();
    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void errors.push(a.map(String).join(' ')));
    renderCard({ ...book([spreadLeg, single(51, 'HYPERLIQUID', 'SHORT', 0.083), single(60, 'GATE', 'LONG', 0.048)]), perpOpen: [] });
    await showPairs(user);
    expect(await screen.findByRole('button', { name: 'Close Boros position' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close Boros positions' })).toBeInTheDocument();
    spy.mockRestore();
    expect(errors.filter((e) => /same key/.test(e))).toEqual([]);
  });

  it('a spread-only pair closes one Boros leg', async () => {
    const user = userEvent.setup();
    renderCard({ ...book([spreadLeg]), perpOpen: [] });
    await showPairs(user);
    const close = await screen.findByRole('button', { name: 'Close Boros position' });
    expect(close).toHaveAttribute('title', expect.stringMatching(/^Close the Boros position of this pair/));
    expect(screen.queryByRole('button', { name: 'Close Boros positions' })).toBeNull();
  });

  it('the Funding Bundles spread row draws the spread icon once', async () => {
    const user = userEvent.setup();
    renderCard(book([spreadLeg]));
    await showBundles(user);
    await user.click(screen.getByRole('button', { name: /^Hyperliquid\s*SHORT/ }));
    const borosRow = (await screen.findByText('ETH Spread HL-GATE')).closest('tr') as HTMLElement;
    expect(borosRow.querySelectorAll('img[src*="hyperliquid-gate"]')).toHaveLength(1);
  });

  it('a spread left over in Ungrouped is named as the spread, not its first venue', async () => {
    const user = userEvent.setup();
    renderCard({ ...book([{ ...spreadLeg, sizeToken: 0.005, notionalUsd: 0.005 * PX }]), perpOpen: [] });
    await showPairs(user);
    await user.click(await screen.findByText('Ungrouped positions'));
    const close = screen.getByRole('button', { name: 'Close ETH Spread HL-GATE Short YU' });
    const row = close.closest('tr') as HTMLElement;
    expect(within(row).getByText('ETH Spread HL-GATE')).toBeInTheDocument();
    expect(within(row).queryByText('Hyperliquid')).toBeNull();
  });
});

// A market held the other way: an Open there nets against it, not hedges (report 2026-10-18).
describe('a Boros leg held the other way', () => {
  const single = (venue: string, side: 'LONG' | 'SHORT', marketId: number): AssetBorosOpen => ({
    ...spreadLeg,
    marketId,
    venue,
    spreadVenues: null,
    side,
  });

  it('a spread held the other way: the card offers Close, not Open; tagged Wrong side (#71)', async () => {
    const user = userEvent.setup();
    renderCard(book([{ ...spreadLeg, side: 'LONG' }]));
    await showPairs(user);
    const tag = await screen.findByText('Wrong side');
    await user.hover(tag);
    expect(await screen.findByText("Adds to the Hyperliquid perp's funding risk. Close it, then open the hedge.")).toBeInTheDocument();
    await user.unhover(tag);
    expect(screen.queryByRole('button', { name: 'Open Boros position' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open both Boros positions' })).toBeNull();
    // Shown once: no Boros-only card offering perps the other way, no ungrouped copy.
    expect(screen.queryByRole('button', { name: 'Open both perps' })).toBeNull();
    expect(screen.queryByText('Ungrouped positions')).toBeNull();
    await user.click(within(tag.closest('tr') as HTMLElement).getByRole('button', { name: 'Close' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('a spread held the other way at a later maturity than the default: still Close, no perps the other way, tagged Wrong side (#71)', async () => {
    // Staging 2026-10-19: LONG on the 27 Nov spread while the default is the 30 Oct one.
    const user = userEvent.setup();
    renderCard(book([{ ...spreadLeg, marketId: SPREAD + 1, maturity: MATURITY + 28 * DAY, side: 'LONG' }]));
    await showPairs(user);
    expect(await screen.findByText('Wrong side')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open Boros position' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open both perps' })).toBeNull();
    expect(screen.queryByText('Ungrouped positions')).toBeNull();
  });

  it('a spread held the other way while one side holds its single: still Close, no perps the other way, tagged Wrong side (#71), and it blocks the HL single too (#18)', async () => {
    // Final review 2026-10-19: Gate holds its long single, so only the HL side is missing.
    const user = userEvent.setup();
    renderCard(book([single('GATE', 'LONG', 60), { ...spreadLeg, marketId: SPREAD + 1, maturity: MATURITY + 28 * DAY, side: 'LONG' }]));
    await showPairs(user);
    const tag = await screen.findByText('Wrong side');
    expect(within(tag.closest('tr') as HTMLElement).getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open both perps' })).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Open position' }).map((b) => b.getAttribute('aria-disabled'))).toEqual(['true']);
  });

  it('a dust leg held the other way shows its Close but does not hide the Open, tagged Wrong side (#71)', async () => {
    const user = userEvent.setup();
    renderCard(book([{ ...single('HYPERLIQUID', 'LONG', 51), sizeToken: 0.001, notionalUsd: 0.001 * PX }]));
    await showPairs(user);
    expect(await screen.findByText('Wrong side')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Boros position' })).toBeInTheDocument();
  });

  it('a single held the other way: that side has no Open position; the other side keeps its own, tagged Wrong side (#71)', async () => {
    const user = userEvent.setup();
    // Perps long Gate / short HL; Gate holds its long single, HL holds a LONG (the wrong way).
    renderCard(book([single('GATE', 'LONG', 60), single('HYPERLIQUID', 'LONG', 51)]));
    await showPairs(user);
    const tag = await screen.findByText('Wrong side');
    expect(within(tag.closest('tr') as HTMLElement).getByText('Hyperliquid')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Open position' }).map((b) => b.getAttribute('aria-disabled'))).toEqual(['true']);
    expect(screen.queryByText('Ungrouped positions')).toBeNull();
  });

  it('a leg held the right way shows no Wrong side tag (#71)', async () => {
    const user = userEvent.setup();
    renderCard(book([single('GATE', 'LONG', 60)]));
    await showPairs(user);
    expect(await screen.findByRole('button', { name: 'Open position' })).toBeInTheDocument();
    expect(screen.queryByText('Wrong side')).toBeNull();
  });
});
