import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RebalanceJob, RunOrderView, TwapChildView } from '../api/types';
import { makeDealView } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { RunView, twapRunProps } from './RunView';

vi.mock('./PriceImpactGraph', () => ({
  DealBookImpact: (p: { makerContract: string; hedgeContract: string | null }) => (
    <div data-testid="book-graph" data-maker={p.makerContract} data-hedge={String(p.hedgeContract)} />
  ),
}));

const at = (h: number, m: number, s = 0): number => new Date(2026, 10, 25, h, m, s).getTime();
const NOW = at(14, 20);
const CHILD_ID = 'job1-s3-1';

afterEach(() => {
  vi.restoreAllMocks();
});

function order(slice: number, kind: 'maker' | 'taker', createdAt: number, filledQty: string): RunOrderView {
  return {
    venue: kind === 'maker' ? 'Gate' : 'Hyperliquid',
    leg: kind === 'maker' ? 'A' : 'B',
    kind,
    slice,
    price: kind === 'maker' ? '1729.8' : '1730.2',
    qty: '57.803',
    filledQty,
    state: kind === 'maker' && slice === 3 ? 'OPEN' : 'CLOSED',
    createdAt,
  };
}

const ORDERS: RunOrderView[] = [
  order(3, 'taker', NOW - 10_000, '30.1'),
  order(3, 'maker', NOW - 60_000, '30.52'),
  order(2, 'taker', NOW - 300_000, '57.803'),
  order(2, 'maker', NOW - 360_000, '57.803'),
  order(1, 'taker', NOW - 600_000, '57.803'),
  order(1, 'maker', NOW - 660_000, '57.803'),
];

function restingChild(over: Partial<TwapChildView> = {}): TwapChildView {
  return {
    id: CHILD_ID,
    mode: 'OPENING',
    slice: 3,
    makerLeg: 'a',
    side: 'BUY',
    restPrice: '1729.8',
    bestPrice: '1730.15',
    behindPct: 0.0002,
    repegRefused: null,
    ...over,
  };
}

function leg(name: string, side: 'LONG' | 'SHORT', filledQty: string, avgPrice: string | null, reduceOnly = false) {
  const exchange = name.toUpperCase();
  const quote = name === 'Hyperliquid' ? 'USDC' : 'USDT';
  return { name, exchange, side, filledQty, plannedQty: '693.64', avgPrice, symbol: `${exchange}_FUTURE_ETH_${quote}`, reduceOnly };
}

function job(over: Partial<RebalanceJob> = {}, twap: Partial<NonNullable<RebalanceJob['twap']>> = {}): RebalanceJob {
  return {
    id: 'job1',
    goal: 'even',
    route: 'mix',
    amount: 693.64,
    costUsd: null,
    target: null,
    status: 'running',
    stepIndex: 0,
    steps: [],
    fundsAt: 'CROSSEX',
    haltReason: null,
    createdAt: NOW - 900_000,
    updatedAt: NOW,
    inTransit: null,
    kind: 'twap',
    haltKind: null,
    twap: {
      slice: 3,
      of: 12,
      nextAt: NOW + 130_000,
      durationSec: 3_600,
      intervalSec: 300,
      startedAt: NOW - 600_000,
      carryQty: '0',
      behindQty: '0',
      makerLeg: 'a',
      repegBehindBp: 5,
      takerAfterSec: 240,
      ...twap,
    },
    child: restingChild(),
    legs: [leg('Gate', 'LONG', '146.12', '1729.84'), leg('Hyperliquid', 'SHORT', '146.12', '1730.21')],
    fees: { readUsd: 189, estUsd: 840, est: true },
    slippage: null,
    orders: ORDERS,
    ...over,
  } as RebalanceJob;
}

const paused = (over: Partial<RebalanceJob> = {}): RebalanceJob =>
  job({ status: 'halted', paused: true, child: null, ...over }, { nextAt: null });

function renderRun(j: RebalanceJob, now = NOW, deal = makeDealView({ pair: { id: CHILD_ID } })) {
  const repegs: { id: string; body: unknown }[] = [];
  server.use(
    http.get('/api/deals/:id', () => HttpResponse.json(env(deal))),
    http.post('/api/deals/:id/repeg', async ({ params, request }) => {
      repegs.push({ id: String(params.id), body: await request.json() });
      return HttpResponse.json(env({ id: String(params.id) }));
    }),
  );
  const view = renderWithClient(<RunView {...twapRunProps(j, now)} />);
  return { ...view, repegs };
}

const rowOf = (label: string): HTMLElement => screen.getByText(label).closest('div.flex.items-baseline') as HTMLElement;

describe('RunView, TWAP running', () => {
  it('shows a conditional close without a TWAP countdown and keeps stop available', () => {
    renderRun(job({ child: null }, { singleClose: true, slice: 0, of: 1, intervalSec: 0, durationSec: 0, nextAt: null, maxCloseSpread: 0.1, spreadWait: { qty: '123.45', spread: 0.13 } }));
    expect(screen.getByText('ETH spread close')).toBeTruthy();
    expect(screen.getByText('123.45 ETH')).toBeTruthy();
    expect(screen.getByText('0.13 USD / ETH')).toBeTruthy();
    expect(screen.getByRole('button', { name: /stop/i })).toBeTruthy();
    expect(screen.queryByText(/Slice 1 of 1|Next slice in|TWAP/)).toBeNull();
  });

  it('shows the pending slice and the limit instead of a countdown during a spread wait', () => {
    renderRun(job({ child: null }, { slice: 0, nextAt: null, maxCloseSpread: 0.1, spreadWait: { qty: '5', spread: 0.13 } }));
    expect(screen.getByText('Waiting for close spread')).toBeTruthy();
    expect(screen.getByText('Slice 1 of 12')).toBeTruthy();
    expect(screen.getByText('0.13 USD / ETH')).toBeTruthy();
    expect(screen.getByText(/Close spread ≤ 0.1 USD/)).toBeTruthy();
    expect(screen.queryByText('Next slice in')).toBeNull();
  });

  it('slice and next slice rows', () => {
    renderRun(job({}, { takerAfterSec: 120 }));
    expect(screen.getByText('TWAP · ETH pair open')).toBeTruthy();
    expect(screen.getByText(/12 slices over 1h/)).toBeTruthy();
    expect(screen.getByText('Slippage')).toBeTruthy();
    expect(within(rowOf('Slice 3 of 12')).getByText('Est. about 44 min left')).toBeTruthy();
    expect(within(rowOf('Next slice in')).getByText('2m 10s')).toBeTruthy();
  });

  it('next slice from server time', () => {
    renderRun(job({}, { nextAt: NOW + 65_000 }), NOW);
    expect(within(rowOf('Next slice in')).getByText('1m 05s')).toBeTruthy();
  });

  it('a Delever halted at the Boros close shows the Boros row and the retry hold', () => {
    renderRun(
      job(
        {
          kind: 'delever',
          status: 'halted',
          haltKind: 'boros',
          boros: { refused: true, slice: 8, leftYu: 3.75, beforeYu: 900, nowYu: 873.75 },
          legs: [leg('Gate', 'LONG', '30', '1730', true), leg('Hyperliquid', 'SHORT', '30', '1730.2', true)],
        },
        {},
      ),
    );
    expect(within(rowOf('Boros')).getByText('900.00 → 873.75 YU · closes after each slice')).toBeTruthy();
    expect(screen.getByText('Boros 3.75 YU not hedged')).toBeTruthy();
    expect(screen.getByText('Boros refused the close after slice 8.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Hold to retry closing 3.75 YU on Boros' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
  });

  it('a Delever shows the perps row from before and now', () => {
    const legWith = (name: string, side: 'LONG' | 'SHORT', now: string) => ({ ...leg(name, side, '26.25', '1730', true), beforeQty: '900', nowQty: now });
    renderRun(job({ kind: 'delever', legs: [legWith('Gate', 'LONG', '873.75'), legWith('Hyperliquid', 'SHORT', '873.75')] }));
    expect(within(rowOf('Perps · each leg')).getByText('900.00 → 873.75 ETH')).toBeTruthy();
    expect(screen.queryByText('Filled · each leg')).toBeNull();
  });

  it('a Delever without before and now keeps the filled rows', () => {
    renderRun(job({ kind: 'delever', legs: [leg('Gate', 'LONG', '26.25', '1730', true), leg('Hyperliquid', 'SHORT', '26.25', '1730', true)] }));
    expect(screen.queryByText('Perps · each leg')).toBeNull();
    expect(screen.getByText('Closed · each leg')).toBeTruthy();
  });

  it('filled each leg', () => {
    renderRun(job({ legs: [leg('Gate', 'LONG', '146.12', '1730'), leg('Hyperliquid', 'SHORT', '146.12', '1730.21')] }));
    expect(within(rowOf('Filled · each leg')).getByText('146.12 / 693.64 ETH ($252,788)')).toBeTruthy();
  });

  it('filled splits when legs differ', () => {
    renderRun(job({ legs: [leg('Gate', 'LONG', '177.61', '1730'), leg('Hyperliquid', 'SHORT', '173.41', '1730.3')] }));
    expect(screen.queryByText('Filled · each leg')).toBeNull();
    expect(screen.getByText('Filled · Gate')).toBeTruthy();
    expect(screen.getByText('Filled · Hyperliquid')).toBeTruthy();
  });

  it('avg price and not hedged rows', () => {
    renderRun(job({ legs: [leg('Gate', 'LONG', '146.54', '1729.84'), leg('Hyperliquid', 'SHORT', '146.12', '1730.21')] }));
    expect(within(rowOf('Avg price · Gate')).getByText('1,729.84')).toBeTruthy();
    expect(within(rowOf('Avg price · Hyperliquid')).getByText('1,730.21')).toBeTruthy();
    expect(within(rowOf('Not hedged now')).getByText('0.42 ETH ($727)')).toBeTruthy();
  });

  it('fee row', () => {
    renderRun(job());
    expect(within(rowOf('Fee so far')).getByText('$1,029 ($189 from Gate, $840 estimated)')).toBeTruthy();
  });

  it('a filled slice with no fee read yet shows the estimate, not $0', () => {
    renderRun(job({ fees: { readUsd: 0, estUsd: 0.139, totalUsd: 0.139, est: true } }));
    expect(within(rowOf('Fee so far')).getByText('$0.14 estimated')).toBeTruthy();
  });

  it('time left counts to the last slice start plus the taker wait', () => {
    renderRun(job({}, { slice: 1, of: 2, durationSec: 300, intervalSec: 150, nextAt: NOW + 117_000, takerAfterSec: null }));
    expect(within(rowOf('Slice 1 of 2')).getByText('Est. about 2 min left')).toBeTruthy();
  });

  it('a progress bar shows how much each leg has filled', () => {
    renderRun(job());
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('21');
  });

  it('pause and hold to stop share one line, at one height', () => {
    renderRun(job());
    const pause = screen.getByRole('button', { name: 'Pause' });
    const stop = screen.getByRole('button', { name: 'Hold to stop' });
    expect(pause.parentElement).toBe(stop.parentElement);
    expect(pause.parentElement?.className.split(' ')).toContain('flex');
    expect(pause.parentElement?.className).not.toContain('flex-col');
    expect(pause.compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(pause.className.split(' ')).toEqual(expect.arrayContaining(['btn', 'flex-1']));
    expect(stop.className.split(' ')).toEqual(expect.arrayContaining(['h-9', 'text-[12px]', 'flex-1']));
  });

  it('the slippage label carries a hover with its unit', async () => {
    renderRun(job());
    fireEvent.mouseEnter(screen.getByText('Slippage'));
    expect(await screen.findByText('What the gap between the two average prices cost or saved, both legs together. Green is in your favor.')).toBeTruthy();
  });

  it('favorable is green: both legs in dollars, gap 0.37 × 146.12 matched', () => {
    renderRun(job());
    const value = within(rowOf('Slippage')).getByText(/^\+\$/);
    expect(value.textContent).toBe('+$54.06 (+0.021%)');
    expect(value.textContent).not.toMatch(/Favorable|USDT per coin/);
    expect(value.className).toContain('text-emerald-400');
  });

  it('adverse is red', () => {
    renderRun(job({ legs: [leg('Gate', 'LONG', '146.12', '1730.21'), leg('Hyperliquid', 'SHORT', '146.12', '1729.84')] }));
    const value = within(rowOf('Slippage')).getByText(/^−\$/);
    expect(value.textContent).toBe('−$54.06 (−0.021%)');
    expect(value.textContent).not.toMatch(/Adverse|USDT per coin/);
    expect(value.className).toContain('text-rose-400');
  });

  it('graph while a slice rests, in a closed Order book fold', async () => {
    renderRun(job());
    const fold = screen.getByRole('button', { name: /^Order book/ });
    expect(fold.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('book-graph')).toBeNull();
    fireEvent.click(fold);
    const graph = await screen.findByTestId('book-graph');
    expect(graph.dataset.maker).toBe('GATE_FUTURE_ETH_USDT');
    expect(graph.dataset.hedge).toBe('BINANCE_FUTURE_ETH_USDT');
  });

  it('a running TWAP between slices keeps the Order book fold, with no graph', () => {
    renderRun(job({ child: null }));
    const fold = screen.getByRole('button', { name: /^Order book/ });
    expect(fold.textContent).toContain('Shown while a limit order rests');
    fireEvent.click(fold);
    expect(screen.queryByTestId('book-graph')).toBeNull();
    expect(screen.getByText('Shown while a limit order rests')).toBeTruthy();
  });

  it('a Taker + taker run between slices has no Order book fold: no limit order ever rests', () => {
    renderRun(job({ child: null }, { takerAfterSec: 0 }));
    expect(screen.queryByRole('button', { name: /^Order book/ })).toBeNull();
  });

  it('a done TWAP says what it left under one lot', () => {
    renderRun(job({ status: 'done', child: null, endNote: '0.001 ETH left: below one lot of both markets' } as Partial<RebalanceJob>));
    expect(screen.getByRole('status')).toHaveTextContent('0.001 ETH left: below one lot of both markets');
  });

  it('no graph when nothing rests', () => {
    for (const j of [paused(), job({ status: 'done', child: null }), job({ status: 'abandoned', child: null })]) {
      const { unmount } = renderRun(j);
      expect(screen.queryByRole('button', { name: /^Order book/ })).toBeNull();
      expect(screen.queryByTestId('book-graph')).toBeNull();
      expect(screen.queryByText('To best')).toBeNull();
      unmount();
    }
  });

  it('price box label for a bid', async () => {
    renderRun(job());
    expect(await screen.findByText('Slice 3 limit · Gate')).toBeTruthy();
    expect(screen.getByText('Best bid 1,730.15 · 0.02% behind')).toBeTruthy();
  });

  it('price box label for an ask', async () => {
    renderRun(job({ child: restingChild({ side: 'SELL', bestPrice: '1730.16', behindPct: 0.0001 }) }));
    expect(await screen.findByText('Best ask 1,730.16 · 0.01% behind')).toBeTruthy();
  });

  it('to best posts repeg', async () => {
    const { repegs } = renderRun(job());
    fireEvent.click(await screen.findByText('To best'));
    await waitFor(() => expect(repegs).toHaveLength(1));
    expect(repegs[0]).toEqual({ id: CHILD_ID, body: {} });
  });

  it('orders folded by default', () => {
    renderRun(job());
    expect(screen.getByRole('button', { name: 'Orders 6' })).toBeTruthy();
    expect(screen.queryByText('Market hedge · 3')).toBeNull();
  });

  it('orders table newest first', () => {
    renderRun(job());
    fireEvent.click(screen.getByRole('button', { name: 'Orders 6' }));
    const rows = screen.getAllByRole('row');
    expect(within(rows[0]!).getByText('Venue')).toBeTruthy();
    expect(within(rows[0]!).getByText('Order')).toBeTruthy();
    expect(within(rows[0]!).getByText('Size')).toBeTruthy();
    expect(within(rows[0]!).getByText('Filled')).toBeTruthy();
    expect(within(rows[0]!).getByText('State')).toBeTruthy();
    expect(within(rows[1]!).getByText('Market hedge · 3')).toBeTruthy();
    expect(within(rows[2]!).getByText('Limit 1,729.80 · 3')).toBeTruthy();
    expect(within(rows[2]!).getByText('Open')).toBeTruthy();
    expect(within(rows[6]!).getByText('Limit 1,729.80 · 1')).toBeTruthy();
  });

  it('one keep-awake line sits above the buttons', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    renderRun(job());
    const awake = screen.getByText('Keeps this Mac awake until it ends. Closing the lid still sleeps it.');
    const pause = screen.getByRole('button', { name: 'Pause' });
    expect(awake.compareDocumentPosition(pause) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(/Runs in the app on this computer/)).toBeNull();
  });

  it('behind row', () => {
    renderRun(job({ child: restingChild({ slice: 5 }) }, { slice: 5, takerAfterSec: null, behindQty: '21.4' }));
    expect(within(rowOf('Behind · each leg')).getByText('21.40 ETH')).toBeTruthy();
  });

  it('rest row after the last slice', () => {
    const legs = [leg('Gate', 'LONG', '672.24', '1729.9'), leg('Hyperliquid', 'SHORT', '672.24', '1730.2')];
    renderRun(job({ legs, child: restingChild({ slice: 12 }) }, { slice: 12, nextAt: null, takerAfterSec: null }));
    expect(within(rowOf('Slice 12 of 12')).getByText('Limit resting · no market order')).toBeTruthy();
    expect(within(rowOf('Rest')).getByText('21.40 ETH resting until filled')).toBeTruthy();
  });

  it('a refused re-peg on the last slice says no limit rests', () => {
    const legs = [leg('Gate', 'LONG', '672.24', '1729.9'), leg('Hyperliquid', 'SHORT', '672.24', '1730.2')];
    const child = restingChild({ slice: 12, repegRefused: { kind: 'order-allowance', at: NOW - 5_000 } });
    renderRun(job({ legs, child }, { slice: 12, nextAt: null, takerAfterSec: null }));
    expect(screen.getByText('Re-peg refused by Gate · no order resting · price moves again in 1 min')).toBeTruthy();
    expect(within(rowOf('Slice 12 of 12')).getByText('No market order')).toBeTruthy();
    expect(within(rowOf('Rest')).getByText('21.40 ETH')).toBeTruthy();
    expect(screen.queryByText(/Limit resting|resting until filled/)).toBeNull();
  });

  it('a refused re-peg on the last slice with a taker step shows no resting label', () => {
    const child = restingChild({ slice: 12, repegRefused: { kind: 'order-allowance', at: NOW - 5_000 } });
    renderRun(job({ child }, { slice: 12, nextAt: null }));
    expect(screen.queryByText(/Limit resting/)).toBeNull();
  });

  it('refused re-peg line', () => {
    const child = restingChild({ makerLeg: 'b', side: 'SELL', repegRefused: { kind: 'order-allowance', at: NOW - 5_000 } });
    renderRun(job({ child }, { makerLeg: 'b', takerAfterSec: null }));
    expect(screen.getByText('Re-peg refused by Hyperliquid · no order resting · price moves again in 1 min')).toBeTruthy();
  });

  it('delever twap shows graph and price box', async () => {
    renderRun(job({ kind: 'delever', legs: [], orders: [] }));
    // The price box sits outside the fold; the graph inside it.
    expect(await screen.findByText('Slice 3 limit · Gate')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Order book/ }));
    expect(await screen.findByTestId('book-graph')).toBeTruthy();
    expect(screen.getByText('To best')).toBeTruthy();
  });
});

describe('RunView, TWAP paused and ended', () => {
  it('pausing line', () => {
    renderRun(job({ pauseRequested: true }));
    expect(screen.getByText('Pausing: cancelling the slice 3 limit and hedging what filled')).toBeTruthy();
    expect(screen.queryByTestId('book-graph')).toBeNull();
  });

  it('pausing keeps Hold to stop and drops Pause and Resume', () => {
    renderRun(job({ pauseRequested: true }));
    expect(screen.getByRole('button', { name: 'Hold to stop' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
  });

  it('paused rows', () => {
    renderRun(paused());
    expect(screen.getByText('Paused at slice 3 of 12')).toBeTruthy();
    expect(within(rowOf('On Resume')).getByText('9 slices, every 5m')).toBeTruthy();
    expect(screen.getByText('Resume')).toBeTruthy();
    expect(screen.getByText('Hold to stop')).toBeTruthy();
  });

  it('one slice left on resume says "1 slice", not "1 slices"', () => {
    renderRun(job({ status: 'halted', paused: true, child: null }, { slice: 11, of: 12, nextAt: null }));
    expect(within(rowOf('On Resume')).getByText('1 slice, every 5m')).toBeTruthy();
  });

  it('before the first fill there is no average price, and no empty dollar brackets', () => {
    const { container } = renderRun(
      job({ legs: [leg('Gate', 'LONG', '0', null), leg('Hyperliquid', 'SHORT', '0', null)], orders: [] }),
    );
    expect(container.textContent).toContain('0.00 / 693.64 ETH');
    expect(container.textContent).not.toContain('()');
  });

  it('restart line', () => {
    renderRun(paused({ paused: false, haltKind: 'restart', updatedAt: at(14, 13) }));
    expect(document.querySelector('.alert-amber')).not.toBeNull();
    expect(document.querySelector('.alert-red')).toBeNull();
    expect(
      screen.getByText('The app restarted at 14:13. Slice 3 stopped: its rest is cancelled and what filled is hedged.'),
    ).toBeTruthy();
  });

  it('sleep line', () => {
    renderRun(paused({ paused: false, haltKind: 'sleep', sleptFrom: at(14, 11), sleptTo: at(14, 51), updatedAt: at(14, 51) }));
    expect(
      screen.getByText('This computer slept from 14:11 to 14:51. Slice 3 stopped: its rest is cancelled and what filled is hedged.'),
    ).toBeTruthy();
  });

  it('a restart between slices, with nothing live, does not say a slice stopped', () => {
    const whole = ORDERS.map((o) => (o.slice === 3 ? { ...o, filledQty: '57.803', state: 'CLOSED' as const } : o));
    renderRun(paused({ paused: false, haltKind: 'restart', updatedAt: at(14, 13), orders: whole }));
    expect(screen.getByText('Restarted between slices. Nothing was live.')).toBeTruthy();
    expect(screen.queryByText(/Slice 3 stopped/)).toBeNull();
  });

  it('a sleep between slices, with nothing live, does not say a slice stopped', () => {
    const whole = ORDERS.map((o) => (o.slice === 3 ? { ...o, filledQty: '57.803', state: 'CLOSED' as const } : o));
    renderRun(paused({ paused: false, haltKind: 'sleep', sleptFrom: at(14, 11), sleptTo: at(14, 51), updatedAt: at(14, 51), orders: whole }));
    expect(screen.getByText('Slept between slices. Nothing was live.')).toBeTruthy();
    expect(screen.queryByText(/Slice 3 stopped/)).toBeNull();
  });

  it('refused slice line', () => {
    renderRun(paused({ paused: false, haltKind: 'refused', haltReason: 'Gate refused slice 4: not enough margin' }));
    expect(screen.getByText('Gate refused slice 4: not enough margin')).toBeTruthy();
    expect(screen.getByText('Gate refused slice 4: not enough margin').closest('.alert-red')).not.toBeNull();
    expect(screen.getByText('Add USDT to Gate CrossEx, then resume.')).toBeTruthy();
  });

  it('a rest wholly under a venue minimum says Resume cannot send it and offers only Stop', () => {
    const reason = "Rest 0.006 ETH is under Binance's $20 minimum. Resume cannot send it. Stop ends the run.";
    const sizeRefusal = { slice: 3, venue: 'Binance', limit: '$20', bound: 'min' as const, wholeRest: true };
    renderRun(paused({ paused: false, haltKind: 'refused', haltReason: reason, sizeRefusal }));
    expect(screen.getByText(reason).closest('.alert-red')).not.toBeNull();
    expect(screen.queryByText('Resume re-plans the rest.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Hold to stop' })).toBeTruthy();
  });

  it('a margin refusal on Hyperliquid asks for USDC', () => {
    const legs = [leg('Hyperliquid', 'LONG', '146.12', '1730'), leg('Gate', 'SHORT', '146.12', '1730.2')];
    renderRun(paused({ paused: false, haltKind: 'refused', haltReason: 'Hyperliquid refused slice 4: not enough margin', legs }));
    expect(screen.getByText('Add USDC to Hyperliquid CrossEx, then resume.')).toBeTruthy();
  });

  const hedgeRefused = () =>
    paused({
      paused: false,
      haltKind: 'hedge-margin',
      haltReason: 'Hyperliquid refused the hedge in slice 4',
      legs: [leg('Gate', 'LONG', '177.61', '1730'), leg('Hyperliquid', 'SHORT', '173.41', '1730.3')],
    });

  it('hedge refused lines', () => {
    renderRun(hedgeRefused());
    expect(screen.getByText('Hyperliquid refused the hedge in slice 4')).toBeTruthy();
    expect(screen.getByText('4.20 ETH not hedged ($7,266)')).toBeTruthy();
    expect(screen.getByText('Add USDC to Hyperliquid on CrossEx to hedge')).toBeTruthy();
  });

  it('hedge refused offers two holds', () => {
    renderRun(hedgeRefused());
    expect(screen.getByText('Hold to open Hyperliquid Short 4.20 ETH at market')).toBeTruthy();
    expect(screen.getByText('Hold to close Gate Long 4.20 ETH at market')).toBeTruthy();
    expect(screen.queryByText('Resume')).toBeNull();
  });

  it('a hedge-margin halt with nothing open and no live slice offers Resume, not holds that do nothing', () => {
    renderRun(paused({ paused: false, haltKind: 'hedge-margin', haltReason: 'Hyperliquid refused the hedge in slice 4', notHedgedQty: 0, child: null }));
    expect(screen.getByText('Resume')).toBeTruthy();
    expect(screen.queryByText(/^Hold to open/)).toBeNull();
    expect(screen.queryByText(/^Hold to close/)).toBeNull();
  });

  it('a hedge-margin halt with a gap still open keeps the holds', () => {
    renderRun({ ...hedgeRefused(), notHedgedQty: 4.2 } as RebalanceJob);
    expect(screen.getByText('Hold to open Hyperliquid Short 4.20 ETH at market')).toBeTruthy();
    expect(screen.queryByText('Resume')).toBeNull();
  });

  it('a stopped pair with its legs apart shows the not-hedged row', () => {
    const legs = [leg('Gate', 'LONG', '289.02', '1729.96'), leg('Hyperliquid', 'SHORT', '285', '1730.3')];
    renderRun(job({ status: 'abandoned', child: null, legs }, { slice: 5, nextAt: null }));
    expect(within(rowOf('Not hedged now')).getByText(/^4\.02 ETH/)).toBeTruthy();
  });

  it('a done pair with its legs apart shows the not-hedged row; an even one does not', () => {
    const apart = [leg('Gate', 'LONG', '693.64', '1730.02'), leg('Hyperliquid', 'SHORT', '690', '1730.35')];
    const { unmount } = renderRun(job({ status: 'done', child: null, legs: apart }, { slice: 12, nextAt: null }));
    expect(within(rowOf('Not hedged now')).getByText(/^3\.64 ETH/)).toBeTruthy();
    unmount();
    const even = [leg('Gate', 'LONG', '693.64', '1730.02'), leg('Hyperliquid', 'SHORT', '693.64', '1730.35')];
    renderRun(job({ status: 'done', child: null, legs: even }, { slice: 12, nextAt: null }));
    expect(screen.queryByText('Not hedged now')).toBeNull();
  });

  it('stopped rows', () => {
    const legs = [leg('Gate', 'LONG', '289.02', '1729.96'), leg('Hyperliquid', 'SHORT', '289.02', '1730.3')];
    renderRun(job({ status: 'abandoned', child: null, legs }, { slice: 5, nextAt: null }));
    expect(screen.getByText('Stopped at slice 5 of 12')).toBeTruthy();
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(within(rowOf('Opened · each leg')).getByText('289.02 / 693.64 ETH')).toBeTruthy();
    expect(within(rowOf('Not opened · each leg')).getByText('404.62 ETH')).toBeTruthy();
    expect(screen.queryByText('Hold to stop')).toBeNull();
  });

  it('stopped with the legs apart gives each venue its own rows', () => {
    const legs = [leg('Gate', 'LONG', '289.02', '1729.96'), leg('Hyperliquid', 'SHORT', '284.82', '1730.3')];
    renderRun(job({ status: 'abandoned', child: null, legs }, { slice: 5, nextAt: null }));
    expect(within(rowOf('Opened · Gate')).getByText('289.02 / 693.64 ETH')).toBeTruthy();
    expect(within(rowOf('Not opened · Gate')).getByText('404.62 ETH')).toBeTruthy();
    expect(within(rowOf('Opened · Hyperliquid')).getByText('284.82 / 693.64 ETH')).toBeTruthy();
    expect(within(rowOf('Not opened · Hyperliquid')).getByText('408.82 ETH')).toBeTruthy();
    expect(screen.queryByText(/each leg/)).toBeNull();
  });

  it('a stopped one-leg run names its venue, not each leg', () => {
    const { unmount } = renderRun(job({ status: 'abandoned', child: null, legs: [leg('Gate', 'LONG', '289.02', '1729.96')] }, { slice: 5, nextAt: null }));
    expect(within(rowOf('Opened · Gate')).getByText('289.02 / 693.64 ETH')).toBeTruthy();
    expect(screen.queryByText(/each leg/)).toBeNull();
    unmount();
    renderRun(job({ status: 'abandoned', child: null, legs: [leg('Gate', 'LONG', '289.02', '1729.96', true)] }, { slice: 5, nextAt: null }));
    expect(within(rowOf('Closed · Gate')).getByText('289.02 / 693.64 ETH')).toBeTruthy();
    expect(within(rowOf('Not closed · Gate')).getByText('404.62 ETH')).toBeTruthy();
  });

  it.each([
    ['amber when part of it filled', '289.02', 'alert-amber'],
    ['red when nothing filled', '0', 'alert-red'],
  ])('a stopped run is %s', (_, filled, tone) => {
    const legs = [leg('Gate', 'LONG', filled, '1729.96'), leg('Hyperliquid', 'SHORT', filled, '1730.3')];
    const { container } = renderRun(job({ status: 'abandoned', child: null, legs }, { slice: 5, nextAt: null }));
    expect(container.querySelector('.alert-amber, .alert-red, .alert-green')).toHaveClass(tone);
  });

  it('a done run with its legs apart is amber and names each leg', () => {
    const legs = [leg('Gate', 'LONG', '693.64', '1730.02'), leg('Hyperliquid', 'SHORT', '690', '1730.35')];
    const { container } = renderRun(job({ status: 'done', child: null, legs }, { slice: 12, nextAt: null }));
    expect(container.querySelector('.alert-amber, .alert-red, .alert-green')).toHaveClass('alert-amber');
    expect(screen.getByText(/Gate 693\.64 ETH .* \/ .*Hyperliquid 690\.00 ETH/)).toBeTruthy();
    expect(screen.queryByText(/ETH each/)).toBeNull();
  });

  it('legs that differ only by float noise are even: green, and no not-hedged row', () => {
    const legs = [leg('Gate', 'LONG', String(0.1 + 0.2), '1730.02'), leg('Hyperliquid', 'SHORT', '0.3', '1730.35')];
    const { container } = renderRun(job({ status: 'done', child: null, legs }, { slice: 12, nextAt: null }));
    expect(container.querySelector('.alert-amber, .alert-red, .alert-green')).toHaveClass('alert-green');
    expect(screen.getByText(/^Opened 0\.30* ETH each/)).toBeTruthy();
    expect(screen.queryByText('Not hedged now')).toBeNull();
  });

  it('Stop with a live slice says it is still hedging, not stopped', () => {
    const legs = [leg('Gate', 'LONG', '289.02', '1729.96'), leg('Hyperliquid', 'SHORT', '284.82', '1730.3')];
    renderRun(job({ status: 'abandoned', legs }, { slice: 5, nextAt: null }));
    expect(screen.getByText('Stopping: cancelling the slice 5 limit and hedging what filled')).toBeTruthy();
    expect(screen.getByText('Running')).toBeTruthy();
    expect(screen.queryByText(/^Stopped/)).toBeNull();
  });

  it('stopped with a gap says how much is not hedged', () => {
    const legs = [leg('Gate', 'LONG', '289.02', '1729.96'), leg('Hyperliquid', 'SHORT', '284.82', '1730.3')];
    const { unmount } = renderRun(job({ status: 'abandoned', child: null, legs }, { slice: 5, nextAt: null }));
    expect(within(rowOf('Not hedged now')).getByText('4.20 ETH ($7,266)')).toBeTruthy();
    unmount();
    renderRun(job({ status: 'abandoned', child: null }, { slice: 5, nextAt: null }));
    expect(screen.queryByText('Not hedged now')).toBeNull();
  });

  it('done rows', () => {
    const legs = [leg('Gate', 'LONG', '693.64', '1730.02'), leg('Hyperliquid', 'SHORT', '693.64', '1730.35')];
    renderRun(
      job(
        { status: 'done', child: null, legs, fees: { readUsd: 861, estUsd: 0, totalUsd: 861, est: false }, updatedAt: NOW },
        { slice: 12, nextAt: null, startedAt: NOW - 3_720_000 },
      ),
    );
    expect(screen.getByText('Opened 693.64 ETH each ($1,200,011)')).toBeTruthy();
    expect(screen.queryByText('Opened · each leg')).toBeNull();
    expect(screen.queryByText('Done')).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText('Close')).toBeNull();
    expect(screen.getByText('Avg price · Gate')).toBeTruthy();
    expect(screen.getByText('Slippage')).toBeTruthy();
    expect(within(rowOf('Fees')).getByText('$861')).toBeTruthy();
    expect(within(rowOf('Took')).getByText('1h 02m')).toBeTruthy();
  });
});

describe('RunView, Delever cost', () => {
  const legs = [leg('Gate', 'LONG', '0.11', '1631.38', true), leg('Hyperliquid', 'SHORT', '0.11', '1631.95', true)];
  const fees = { readUsd: 0.1256, estUsd: 0, totalUsd: 0.1256, est: false };

  it('a done TWAP Delever shows the real cost it paid beside the estimate', () => {
    renderRun(job({ kind: 'delever', status: 'done', child: null, legs, fees, totalCostUsd: 0.15, costUsd: 0.1725, updatedAt: NOW }, { slice: 2, of: 2, nextAt: null }));
    expect(within(rowOf('Total cost')).getByText('$0.15 (est. $0.17)')).toBeTruthy();
    expect(within(rowOf('Fees')).getByText('$0.13')).toBeTruthy();
  });

  it('a TWAP Delever shows the Boros fee and gas beside the perp fees, so the rows add up to Total cost', () => {
    const perps = { readUsd: 0.0476, estUsd: 0, totalUsd: 0.0476, est: false };
    renderRun(job({ kind: 'delever', status: 'done', child: null, legs, fees: perps, borosFeeUsd: 0.0384, totalCostUsd: 0.11, costUsd: 0.12, updatedAt: NOW }, { slice: 2, of: 2, nextAt: null }));
    expect(within(rowOf('Fees')).getByText('$0.05')).toBeTruthy();
    expect(within(rowOf('Boros fee and gas')).getByText('$0.04')).toBeTruthy();
  });

  it('a running TWAP Delever keeps the live perp fee and adds the Boros fee and gas once a close is charged', () => {
    const perps = { readUsd: 0.0238, estUsd: 0, totalUsd: 0.0238, est: false };
    renderRun(job({ kind: 'delever', status: 'running', legs, fees: perps, totalCostUsd: 0 }));
    expect(within(rowOf('Fee so far')).getByText('$0.02')).toBeTruthy();
    expect(screen.queryByText('Boros fee and gas')).toBeNull();
    cleanup();
    renderRun(job({ kind: 'delever', status: 'running', legs, fees: perps, borosFeeUsd: 0.0192, totalCostUsd: 0.05 }));
    expect(within(rowOf('Boros fee and gas')).getByText('$0.02')).toBeTruthy();
  });

  it('a stopped TWAP Delever compares the cost so far with the estimate for the part done', () => {
    const half = legs.map((l) => ({ ...l, plannedQty: '0.22' }));
    renderRun(job({ kind: 'delever', status: 'abandoned', child: null, legs: half, fees, totalCostUsd: 0.08, costUsd: 0.1725, updatedAt: NOW }, { slice: 1, of: 2, nextAt: null }));
    expect(within(rowOf('Total cost')).getByText('$0.08 (est. $0.09 for the part done)')).toBeTruthy();
  });

  it('a TWAP Delever stopped after its last fill keeps the whole estimate', () => {
    const whole = legs.map((l) => ({ ...l, plannedQty: '0.11' }));
    renderRun(job({ kind: 'delever', status: 'abandoned', child: null, legs: whole, fees, totalCostUsd: 0.15, costUsd: 0.1725, updatedAt: NOW }, { slice: 2, of: 2, nextAt: null }));
    expect(within(rowOf('Total cost')).getByText('$0.15 (est. $0.17)')).toBeTruthy();
  });

  it('a TWAP pair open has no Total cost row', () => {
    renderRun(job({ status: 'done', child: null, legs, fees, updatedAt: NOW }, { slice: 2, of: 2, nextAt: null }));
    expect(screen.queryByText('Total cost')).toBeNull();
  });
});

describe('RunView, fix round', () => {
  const closeLegs = (a: string, b: string) => [leg('Gate', 'LONG', a, '1730', true), leg('Hyperliquid', 'SHORT', b, '1730.3', true)];

  it('hedge refused on a close names the order each hold sends', () => {
    renderRun(paused({ paused: false, haltKind: 'hedge-margin', haltReason: 'Hyperliquid refused the hedge in slice 4', legs: closeLegs('177.61', '173.41') }));
    const holds = screen.getAllByRole('button').map((b) => b.textContent ?? '').filter((text) => text.includes('at market'));
    expect(holds).toEqual(['Hold to close Hyperliquid Short 4.20 ETH at market', 'Hold to open Gate Long 4.20 ETH at market']);
  });

  it('a close run reads Closed per leg', () => {
    renderRun(job({ legs: closeLegs('146.12', '140') }));
    expect(screen.getByText('Closed · Gate')).toBeTruthy();
    expect(screen.getByText('Closed · Hyperliquid')).toBeTruthy();
    expect(screen.queryByText('Filled · Gate')).toBeNull();
  });

  it('a size refusal does not ask for USDT', () => {
    renderRun(paused({ paused: false, haltKind: 'refused', haltReason: "Slice 7 is under Binance's $50 minimum" }));
    expect(screen.getByText("Slice 7 is under Binance's $50 minimum")).toBeTruthy();
    expect(screen.getByText('Resume re-plans the rest.')).toBeTruthy();
    expect(screen.queryByText(/^Add USDT/)).toBeNull();
  });

  it('paused rows carry since and left each leg', () => {
    renderRun(paused());
    expect(within(rowOf('Paused at slice 3 of 12')).getByText('Since 14:20')).toBeTruthy();
    expect(within(rowOf('Left · each leg')).getByText('547.52 ETH')).toBeTruthy();
  });

  it('next slice waits for the live slice', () => {
    renderRun(job({ child: restingChild({ mode: 'CONVERTING' }) }, { nextAt: null }));
    expect(within(rowOf('Next slice')).getByText('after slice 3 ends')).toBeTruthy();
  });

  it('capped rest is a Rest row, with no On Resume row', () => {
    const legs = closeLegs('690.64', '690.64');
    renderRun(job({ status: 'halted', child: null, haltKind: 'capped-rest', haltReason: '3 ETH not closed', legs }, { slice: 12, nextAt: null, behindQty: '3' }));
    expect(within(rowOf('Rest')).getByText('3.00 ETH not closed')).toBeTruthy();
    expect(screen.queryByText('On Resume')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a Delever run says Delever and that Boros closes after each slice', () => {
    const legs = closeLegs('26.25', '26.25');
    renderRun(job({ kind: 'delever', legs, boros: { beforeYu: 900, nowYu: 873.75, leftYu: 0, refused: false, slice: 7 } }));
    expect(screen.getByText('Delever ETH · Gate / Hyperliquid')).toBeTruthy();
    expect(within(rowOf('Boros')).getByText('900.00 → 873.75 YU · closes after each slice')).toBeTruthy();
  });

  const unhedgedDelever = (over: Partial<RebalanceJob> = {}) =>
    paused({
      kind: 'delever',
      paused: false,
      haltKind: 'error',
      haltReason: 'Slice 4 stopped on an error. Check the orders, then resume or stop.',
      legs: closeLegs('177.61', '173.41'),
      notHedgedQty: 4.2,
      follow: { symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', exchange: 'HYPERLIQUID', side: 'BUY', qty: 4.2, reduceOnly: true },
      unwindTarget: { symbol: 'GATE_FUTURE_ETH_USDT', exchange: 'GATE', side: 'BUY', qty: 4.2, reduceOnly: false },
      ...over,
    });

  it('a Delever TWAP halted with a leg not hedged shows the not-hedged line and the fix holds', async () => {
    const posts: unknown[] = [];
    server.use(
      http.post('/api/rebalance/:id/fix', async ({ request }) => {
        posts.push(await request.json());
        return HttpResponse.json(env(unhedgedDelever()));
      }),
    );
    renderRun(unhedgedDelever());
    expect(screen.getByText('4.20 ETH not hedged')).toBeTruthy();
    expect(screen.getByText('Slice 4 stopped on an error. Check the orders, then resume or stop.')).toBeTruthy();
    const holds = screen.getAllByRole('button').map((b) => b.textContent ?? '').filter((text) => text.includes('at market'));
    expect(holds).toEqual(['Hold to close Hyperliquid Short 4.20 ETH at market', 'Hold to undo the close · Gate Long 4.20 ETH at market']);
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Hold to close Hyperliquid Short 4.20 ETH at market' }));
    await waitFor(() => expect(posts).toEqual([{ action: 'market' }]), { timeout: 3000 });
  });

  it('a Delever TWAP at $6M not hedged reads the whale size, and a paused one shows no holds', () => {
    const big = { notHedgedQty: 1734.1, follow: { symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', exchange: 'HYPERLIQUID', side: 'BUY' as const, qty: 1734.1, reduceOnly: true } };
    const { unmount } = renderRun(unhedgedDelever(big));
    expect(screen.getByText('1,734.10 ETH not hedged')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Hold to close Hyperliquid Short 1,734.10 ETH at market' })).toBeTruthy();
    unmount();
    renderRun(unhedgedDelever({ paused: true, haltKind: null, haltReason: null }));
    expect(screen.queryByText(/not hedged$/)).toBeNull();
    expect(screen.queryByRole('button', { name: /at market$/ })).toBeNull();
  });

  it('a stopped Delever TWAP with a Boros gap keeps the Boros close hold', async () => {
    const posts: unknown[] = [];
    server.use(
      http.post('/api/rebalance/:id/fix', async ({ request }) => {
        posts.push(await request.json());
        return HttpResponse.json(env(unhedgedDelever()));
      }),
    );
    const legs = closeLegs('26.25', '26.25');
    renderRun(job({ kind: 'delever', status: 'abandoned', child: null, legs, borosGapYu: 52.82 }, { nextAt: null }));
    expect(screen.getByText('Boros 52.82 YU has no perp behind it')).toBeTruthy();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Hold to close 52.82 YU on Boros' }));
    await waitFor(() => expect(posts).toEqual([{ action: 'boros-retry' }]), { timeout: 3000 });
  });

  it('a stopped Delever TWAP with no Boros gap has no hold', () => {
    renderRun(job({ kind: 'delever', status: 'abandoned', child: null, legs: closeLegs('26.25', '26.25'), borosGapYu: 0 }, { nextAt: null }));
    expect(screen.queryByRole('button', { name: /on Boros$/ })).toBeNull();
  });

  it('keep-awake line off macOS', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    renderRun(job());
    expect(screen.getByText('Keep this computer awake until it ends.')).toBeTruthy();
    expect(screen.queryByText(/Keeps this Mac awake/)).toBeNull();
  });

  it('a sleep over days names the dates', () => {
    renderRun(paused({ paused: false, haltKind: 'sleep', sleptFrom: at(14, 11) - 2 * 86_400_000, sleptTo: at(14, 51), updatedAt: at(14, 51) }));
    expect(screen.getByText(/^This computer slept from 23 Nov 14:11 to 25 Nov 14:51\./)).toBeTruthy();
  });
});

describe('RunView, own account line', () => {
  const NOTE = "This TWAP runs on this terminal's Gate account.";
  const A = '0x1111111111111111111111111111111111111111';
  const B = '0x2222222222222222222222222222222222222222';
  const agent = (root: string | null) =>
    http.get('/api/boros/agent', () =>
      HttpResponse.json(env({ configured: root !== null, root, rootMasked: null, accountId: 1, expiry: null, expired: false, canProvision: true, approval: 'approved' })),
    );

  afterEach(() => localStorage.clear());

  it('shows in view-only mode', async () => {
    localStorage.setItem('crossex.strategy.v1', JSON.stringify({ address: B, walletUpgraded: true }));
    server.use(agent(A));
    renderRun(job());
    expect(await screen.findByText(NOTE)).toBeTruthy();
  });

  it('shows when logged out', async () => {
    server.use(agent(null));
    renderRun(job());
    expect(await screen.findByText(NOTE)).toBeTruthy();
  });

  it('is absent in normal mode', async () => {
    localStorage.setItem('crossex.strategy.v1', JSON.stringify({ address: A, walletUpgraded: true }));
    server.use(agent(A));
    renderRun(job());
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(NOTE)).toBeNull();
  });
});
