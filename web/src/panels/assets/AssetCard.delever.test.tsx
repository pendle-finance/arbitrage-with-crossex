import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetBorosOpen, AssetGroup, AssetPerpOpen, RebalanceJob } from '../../api/types';
import { server, env } from '../../test/server';
import { makeRebalanceView, rebalanceHandler } from '../../test/fixtures';
import { renderWithClient } from '../../test/utils';
import { RebalanceOpenerProvider, useRebalanceOpenState } from '../rebalanceOpener';
import { AssetCard } from './AssetCard';
import { deriveAsset, type AssetDerived } from './assetModel';
import { openPairKey } from './pairs';

const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const MATURITY = NOW + 90 * DAY;

const perp = (venue: string, side: 'LONG' | 'SHORT', qty: number): AssetPerpOpen => ({
  symbol: `${venue}_FUTURE_ETH_USDT`,
  venue,
  side,
  qty,
  notionalUsd: qty * 2500,
  entryPrice: 2500,
  markPrice: 2500,
  leverage: 10,
  upnlUsd: 0,
  fundingUsd: 0,
  feesUsd: 0,
  imUsd: qty * 250,
  openedAt: NOW - 10 * DAY,
});

const yu = (marketId: number, venue: string, side: 'LONG' | 'SHORT', sizeToken: number): AssetBorosOpen => ({
  marketId,
  venue,
  side,
  sizeToken,
  maturity: MATURITY,
  spreadVenues: null,
  collateral: 'ETH',
  notionalUsd: sizeToken * 2500,
  entryApr: 0.08,
  markApr: 0.08,
  floatingApr: 0.09,
  settleUsd: 0,
  mtmUsd: 0,
  imUsd: sizeToken * 100,
});

const GROUP: AssetGroup = {
  base: 'ETH',
  supported: true,
  priceUsd: 2500,
  earliestSec: NOW - 10 * DAY,
  perpOpen: [perp('GATE', 'LONG', 100), perp('HYPERLIQUID', 'SHORT', 100)],
  perpClosed: [],
  borosOpen: [yu(1, 'GATE', 'LONG', 100), yu(2, 'HYPERLIQUID', 'SHORT', 100)],
  borosHistory: [],
};

const derivedOf = (unit: 'base' | 'usd' = 'base'): AssetDerived => {
  const derived = deriveAsset(GROUP, {}, 0, NOW);
  return { ...derived, pairs: derived.pairs.map((p) => ({ ...p, unit })) };
};

function OpenState() {
  const state = useRebalanceOpenState();
  return <output aria-label="opener">{state.open ? `${state.tab}|${state.pairKey}` : 'closed'}</output>;
}

const renderCard = (derived: AssetDerived) =>
  renderWithClient(
    <RebalanceOpenerProvider>
      <OpenState />
      <AssetCard
        group={GROUP}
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
    </RebalanceOpenerProvider>,
  );

const openPair = async () => {
  const panel = screen.getByRole('tabpanel', { name: /^Fixed Rate Pairs/ });
  await userEvent.click(within(panel).getByRole('button', { name: /Gate LONG \/ Hyperliquid SHORT/ }));
  return panel;
};

const deleverJob = (over: Partial<RebalanceJob>): RebalanceJob => ({
  id: 'delv0001',
  goal: 'even',
  route: 'convert',
  amount: 0,
  costUsd: 40,
  target: null,
  status: 'running',
  stepIndex: 0,
  steps: [],
  fundsAt: 'CROSSEX',
  haltReason: null,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  inTransit: null,
  kind: 'delever',
  slice: { index: 3, count: 7, sizeUsd: 250_000 },
  delever: {
    pct: 20,
    legs: [
      { symbol: 'GATE_FUTURE_ETH_USDT', exchange: 'GATE', base: 'ETH', side: 'LONG', before: 100, after: 90 },
      { symbol: 'HYPERLIQUID_FUTURE_ETH_USDT', exchange: 'HYPERLIQUID', base: 'ETH', side: 'SHORT', before: 100, after: 90 },
    ],
    boros: [
      { marketId: 1, before: 100, after: 100, closed: 0 },
      { marketId: 2, before: 100, after: 100, closed: 0 },
    ],
  },
  ...over,
});

const withJob = (job: RebalanceJob | null) => {
  const served = { done: false };
  server.use(
    http.get('/api/rebalance', () => {
      served.done = true;
      return HttpResponse.json(env({ ...makeRebalanceView(), job }));
    }),
  );
  return served;
};

/** The pill once the pair is open. It reads no rebalance job (a job never
 * changes or blocks it), so there is nothing else to wait for. */
/** Delever, Close perps and Close Boros sit in the pair's Reduce menu. */
const openReduce = async (panel: HTMLElement) => {
  await userEvent.click(within(panel).getByRole('button', { name: 'Reduce this pair' }));
  return screen.getByRole('menu', { name: 'Reduce this pair' });
};

const pillAfterLoad = async () => {
  const panel = await openPair();
  await act(async () => {});
  const menu = await openReduce(panel);
  return within(menu).getByRole('menuitem', { name: /^(Delever|Slice|Pausing|Paused|Stopped|Running)/ });
};

beforeEach(() => {
  server.use(
    http.get('/api/positions', () => HttpResponse.json(env({ positions: [], exposure: [] }))),
    http.get('/api/boros/pair/context', () =>
      HttpResponse.json(env({ markets: [], crossByToken: [], isolatedByMarket: [], defaultSlippageApr: 0.005, maxSlippageApr: 0.05 })),
    ),
    rebalanceHandler(),
  );
});

describe('AssetCard — Delever on the pair row', () => {
  it('delever before close perps, each saying what stays open', async () => {
    renderCard(derivedOf());
    const menu = await openReduce(await openPair());
    const delever = within(menu).getByRole('menuitem', { name: 'Delever' });
    const closePerps = within(menu).getByRole('menuitem', { name: 'Close perps' });
    const closeBoros = within(menu).getByRole('menuitem', { name: 'Close Boros' });
    expect(delever.compareDocumentPosition(closePerps) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(delever).not.toHaveAttribute('aria-disabled');
    expect(delever).toHaveAccessibleDescription('Shrinks perps and Boros together');
    expect(closePerps).toHaveAccessibleDescription('Boros stays open');
    expect(closeBoros).toHaveAccessibleDescription('Perps stay open');
  });

  it('delever disabled on dollar pairs', async () => {
    renderCard(derivedOf('usd'));
    const menu = await openReduce(await openPair());
    const delever = within(menu).getByRole('menuitem', { name: 'Delever' });
    const closePerps = within(menu).getByRole('menuitem', { name: 'Close perps' });
    expect(delever).toHaveAttribute('aria-disabled', 'true');
    expect(closePerps).toHaveAttribute('aria-disabled', 'true');
    expect(within(menu).getByRole('menuitem', { name: 'Close Boros' })).not.toHaveAttribute('aria-disabled');
    const reason = 'This market sizes in USD. Close its perps from the Funding Bundles tab.';
    expect(delever).toHaveAccessibleDescription(`Shrinks perps and Boros together ${reason}`);
    await userEvent.hover(delever);
    expect(within(menu).getByText(reason, { selector: 'p' })).toBeInTheDocument();
    await userEvent.click(delever);
    expect(screen.getByLabelText('opener')).toHaveTextContent('closed');
  });

  it('opens delever with the pair', async () => {
    const derived = derivedOf();
    renderCard(derived);
    const panel = await openPair();
    expect(screen.getByLabelText('opener')).toHaveTextContent('closed');
    const menu = await openReduce(panel);
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Delever' }));
    expect(screen.getByLabelText('opener')).toHaveTextContent(`delever|${openPairKey('ETH', derived.pairs[0])}`);
  });

  it('a running, pausing, paused or stopped delever keeps the item as Delever, and the item opens the run', async () => {
    const jobs: RebalanceJob[] = [
      deleverJob({}),
      deleverJob({ pauseRequested: true }),
      deleverJob({ status: 'halted', paused: true }),
      deleverJob({ status: 'halted', slice: null, haltReason: 'Boros filled only part of the close.' }),
    ];
    for (const job of jobs) {
      withJob(job);
      const derived = derivedOf();
      const view = renderCard(derived);
      const panel = await openPair();
      const menu = await openReduce(panel);
      const pill = await within(menu).findByRole('menuitem', { name: 'Delever' });
      expect(within(panel).queryByRole('button', { name: /Slice|Stopped/ })).toBeNull();
      expect(within(menu).queryByRole('menuitem', { name: /Slice|Stopped/ })).toBeNull();
      await userEvent.click(pill);
      expect(screen.getByLabelText('opener')).toHaveTextContent(`delever|${openPairKey('ETH', derived.pairs[0])}`);
      view.unmount();
    }
  });

  it('a delever on another pair, a done job or a move job leaves the item as Delever', async () => {
    const other = deleverJob({});
    const cases: RebalanceJob[] = [
      { ...other, delever: { ...other.delever!, boros: [{ marketId: 9, before: 100, after: 100, closed: 0 }] } },
      deleverJob({ status: 'done' }),
      deleverJob({ status: 'abandoned' }),
      deleverJob({ kind: 'move', delever: null }),
    ];
    for (const job of cases) {
      withJob(job);
      const view = renderCard(derivedOf());
      const pill = await pillAfterLoad();
      expect(pill).toHaveAccessibleName('Delever');
      expect(pill).not.toHaveAttribute('aria-disabled');
      view.unmount();
    }
  });
});
