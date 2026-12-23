import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RebalanceJob, SliceRunJob, TwapRunView } from '../api/types';
import { makeDealView, makeRebalanceView, realizeThenTransferView, rebalanceViews, twapHandler } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { RecoveryBanner } from './RecoveryBanner';
import { TradeFlowProvider } from './TradeFlow';

const openDealMock = vi.fn();
const openRunMock = vi.fn();
const openRebalanceMock = vi.fn();
vi.mock('../panels/rebalanceOpener', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../panels/rebalanceOpener')>()),
  useRebalanceOpener: () => openRebalanceMock,
}));
vi.mock('./TradeFlow', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./TradeFlow')>()),
  useTradeFlow: () => ({ modalOpen: false, openDeal: openDealMock, openRun: openRunMock }),
}));

afterEach(() => {
  vi.clearAllMocks();
});

/** Every band and strip on screen: a stopped or halted one is an alert, a
 * running or paused one a polite status. */
const bandsNow = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('div.border-b[role="alert"], div.border-b[role="status"]')];
const findBandNow = (): HTMLElement | undefined => bandsNow()[0];
const findBand = (timeout = 1000): Promise<HTMLElement> =>
  waitFor(
    () => {
      const first = bandsNow()[0];
      if (!first) throw new Error('no band');
      return first;
    },
    { timeout },
  );

function renderBanner(
  deals: ReturnType<typeof makeDealView>[],
  alerts: unknown[] = [],
  onOpenTab?: (tab: 'balances') => void,
) {
  server.use(
    http.get('/api/deals', () => HttpResponse.json(env(deals))),
    http.get('/api/alerts', () => HttpResponse.json(env(alerts))),
  );
  return renderWithClient(
    <TradeFlowProvider>
      <RecoveryBanner onOpenTab={onOpenTab} />
    </TradeFlowProvider>,
  );
}

function twapJob(overrides: Partial<Record<keyof RebalanceJob | keyof TwapRunView, unknown>> = {}): RebalanceJob {
  return {
    id: 'job1',
    kind: 'twap',
    status: 'running',
    twap: { slice: 3, of: 12, makerLeg: 'a' },
    legs: [
      { name: 'Gate', exchange: 'gate', symbol: 'GATE_FUTURE_ETH_USDT', side: 'LONG', reduceOnly: false },
      { name: 'Binance', exchange: 'binance', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SHORT', reduceOnly: false },
    ],
    ...overrides,
  } as unknown as RebalanceJob;
}

/** Serves a TWAP from /api/twap, a rebalance job from /api/rebalance. */
function serveRun(job: () => SliceRunJob) {
  server.use(
    ...twapHandler(() => (job().kind === 'twap' ? [job() as TwapRunView] : [])),
    http.get('/api/rebalance', () => HttpResponse.json(env({ ...makeRebalanceView(), job: job().kind === 'twap' ? null : job() }))),
  );
}

function renderTwap(job: SliceRunJob, deals: ReturnType<typeof makeDealView>[] = [], alerts: unknown[] = []) {
  serveRun(() => job);
  return renderBanner(deals, alerts);
}

describe('RecoveryBanner, a run with TWAP off', () => {
  it('a running Move cash shows the strip with its goal, round and route, and opens the modal', async () => {
    const job = rebalanceViews.accountARunning.job!;
    expect(job.kind ?? 'move').toBe('move');
    renderTwap(job);
    const strip = await findBand();
    expect(strip.textContent).toMatch(/^Move cash · .+ · (round \d+ of \d+ · )?(Convert|Spot loop|Mix)View$/);
    expect(within(strip).getByRole('status')).toBeInTheDocument();
    fireEvent.click(within(strip).getByRole('button', { name: 'View' }));
    expect(openRebalanceMock).toHaveBeenCalled();
  });

  it('a running Realize names the step, not a slice', async () => {
    const job = { ...rebalanceViews.ownerRealizeRunning.job!, slice: { index: 2, count: 2, sizeUsd: 25_000 } };
    renderTwap(job);
    expect((await findBand()).textContent).toMatch(/^Realize uPnL · Close \+ reopen .+ · 2 of 2View$/);
  });

  it('a running strip is a polite status, a stopped one an alert', async () => {
    const first = renderTwap(rebalanceViews.accountARunning.job!);
    expect(await findBand()).toHaveAttribute('role', 'status');
    first.unmount();
    renderTwap(twapJob({ status: 'halted', haltKind: 'refused' }));
    await waitFor(() => expect(findBandNow()).toHaveTextContent(/refused/));
    expect(findBandNow()).toHaveAttribute('role', 'alert');
  });

  it('a Realize planning its transfer reads as the cash moving', async () => {
    renderTwap(realizeThenTransferView('planning').job!);
    const strip = await findBand();
    expect(strip.textContent).toBe('Realize done. Moving the cash (Spot loop).View');
    expect(strip).toHaveAttribute('role', 'status');
  });

  it('a Realize on its transfer names the Clear debt round and route', async () => {
    renderTwap(realizeThenTransferView('started').job!);
    expect((await findBand()).textContent).toBe('Clear debt · Spot loop · round 1 of 2View');
  });

  it('a Realize whose transfer was paused says paused, as a status', async () => {
    renderTwap(realizeThenTransferView('started', 'paused').job!);
    const strip = await findBand();
    expect(strip.textContent).toBe('Transfer paused.View');
    expect(strip).toHaveAttribute('role', 'status');
  });

  it('a Realize whose transfer halted says the transfer stopped, as an alert', async () => {
    renderTwap(realizeThenTransferView('started', 'halted').job!);
    const strip = await findBand();
    expect(strip.textContent).toBe('Transfer stopped.View');
    expect(strip).toHaveAttribute('role', 'alert');
  });

  it('a running Delever names the pair close and its place', async () => {
    const job = rebalanceViews.deleverRunning.job!;
    expect(job.legs).toBeUndefined();
    renderTwap(job);
    const base = job.delever!.legs[0].base;
    expect((await findBand()).textContent).toMatch(new RegExp(`^Delever · ${base} pair close( · \\d+ of \\d+)?View$`));
  });

  it('a running Move cash hides its own gap reopen deal', async () => {
    const job = rebalanceViews.accountARunning.job!;
    const child = makeDealView();
    renderTwap(job, [{ ...child, pair: { ...child.pair, id: `${job.id}-g0` } }]);
    await findBand();
    expect(bandsNow()).toHaveLength(1);
  });

  it('a done Move cash shows no strip', async () => {
    renderTwap({ ...rebalanceViews.accountARunning.job!, status: 'done' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bandsNow()).toHaveLength(0);
  });
});

describe('RecoveryBanner', () => {
  it('a realize TWAP shows its own band and hides its child deals', async () => {
    const realize = twapJob({
      kind: 'realize',
      legs: [],
      realize: { legs: [{ symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', exchange: 'HYPERLIQUID', base: 'ETH' }] },
      steps: [{ name: 'Slices', status: 'running', perp: { symbol: 'HYPERLIQUID_FUTURE_ETH_USDC' } }],
    } as unknown as Partial<RebalanceJob>);
    const child = makeDealView();
    renderTwap(realize, [{ ...child, pair: { ...child.pair, id: 'job1-s3-1' } }]);
    expect(await findBand()).toHaveTextContent('TWAP · Realize uPnL · ETH · slice 3/12');
    expect(bandsNow()).toHaveLength(1);
  });

  it('a realize TWAP that a venue halted names the venue of its leg', async () => {
    const realize = twapJob({
      kind: 'realize',
      status: 'halted',
      haltKind: 'hedge-margin',
      legs: [],
      realize: { legs: [{ symbol: 'GATE_FUTURE_BTC_USDT', exchange: 'GATE', base: 'BTC' }] },
      steps: [],
    } as unknown as Partial<RebalanceJob>);
    renderTwap(realize);
    expect(await findBand()).toHaveTextContent('TWAP paused: Gate refused the hedge · Realize uPnL · BTC · slice 3/12');
  });

  it('twap band: View opens the TWAP in its own run window, not the rebalance modal', async () => {
    renderTwap(twapJob());
    expect(await findBand()).toHaveTextContent('TWAP · ETH pair open · slice 3/12');
    fireEvent.click(screen.getByRole('button', { name: 'View' }));
    expect(openRunMock).toHaveBeenCalledWith({ kind: 'twap', jobId: 'job1' });
    expect(openRebalanceMock).not.toHaveBeenCalled();
  });

  it('a realize TWAP band: View opens the rebalance modal', async () => {
    renderTwap(twapJob({ kind: 'realize', legs: [], realize: { legs: [{ symbol: 'GATE_FUTURE_BTC_USDT', exchange: 'GATE', base: 'BTC' }] }, steps: [] } as unknown as Partial<RebalanceJob>));
    fireEvent.click(within(await findBand()).getByRole('button', { name: 'View' }));
    expect(openRebalanceMock).toHaveBeenCalled();
    expect(openRunMock).not.toHaveBeenCalled();
  });

  it('shows a conditional close without a slice counter', async () => {
    renderTwap(twapJob({ twap: { slice: 0, of: 1, singleClose: true, makerLeg: 'a', maxCloseSpread: 0, spreadWait: { qty: '2', spread: null } } }));
    const strip = await findBand();
    expect(strip).toHaveTextContent('ETH spread close · Waiting for close spread');
    expect(strip).not.toHaveTextContent(/TWAP|slice/i);
  });

  it('shows the pending slice while waiting on a close spread', async () => {
    renderTwap(twapJob({ twap: { slice: 3, of: 12, makerLeg: 'a', maxCloseSpread: 0, spreadWait: { qty: '2', spread: null } } }));
    expect(await findBand()).toHaveTextContent('Waiting for close spread · Slice 4 of 12');
  });

  it('no deal band for a twap child', async () => {
    renderTwap(twapJob(), [makeDealView({ pair: { id: 'job1-s3-1', mode: 'OPENING' } })]);
    const alert = await findBand();
    expect(alert).toHaveTextContent('TWAP · ETH pair open');
    expect(alert).not.toHaveTextContent(/deal is still working/i);
  });

  it('a follow child of a later part (f<n>-<k>) stays inside the TWAP strip, with no deal band of its own', async () => {
    renderTwap(twapJob(), [makeDealView({ pair: { id: 'job1-f3-2', mode: 'OPENING' } })]);
    const alert = await findBand();
    expect(alert).toHaveTextContent('TWAP · ETH pair open');
    expect(alert).not.toHaveTextContent(/deal is still working/i);
    expect(screen.queryByText(/deal is still working/i)).toBeNull();
  });

  it('paused band', async () => {
    renderTwap(twapJob({ paused: true }));
    expect(await findBand()).toHaveTextContent('TWAP paused · ETH pair open · slice 3/12');
  });

  it('restart band', async () => {
    renderTwap(twapJob({ status: 'halted', haltKind: 'restart' }));
    expect(await findBand()).toHaveTextContent(
      'TWAP paused: app restarted · ETH pair open · slice 3/12',
    );
  });

  it('refused band', async () => {
    renderTwap(twapJob({ status: 'halted', haltKind: 'refused', twap: { slice: 4, of: 12, makerLeg: 'a' } as never }));
    expect(await findBand()).toHaveTextContent('TWAP paused: Gate refused slice 4 · ETH pair open');
  });

  it('a size refusal names the slice and the venue of the breach, not a venue refusal', async () => {
    const sizeRefusal = { slice: 7, venue: 'Binance', limit: '$20', bound: 'min' as const, wholeRest: false };
    renderTwap(twapJob({ status: 'halted', haltKind: 'refused', sizeRefusal, twap: { slice: 6, of: 12, makerLeg: 'a' } as never }));
    expect(await findBand()).toHaveTextContent("TWAP paused: slice 7 under Binance's $20 minimum · ETH pair open");
  });

  it('a close names the coin from the symbol and says close', async () => {
    const legs = twapJob().legs!.map((leg) => ({ ...leg, reduceOnly: true }));
    renderTwap(twapJob({ legs }));
    expect(await findBand()).toHaveTextContent('TWAP · ETH pair close · slice 3/12');
  });

  it('a one-leg run is named as the run view names it', async () => {
    renderTwap(twapJob({ legs: twapJob().legs!.slice(0, 1) }));
    expect(await findBand()).toHaveTextContent('TWAP · ETH long open · Gate · slice 3/12');
  });

  it('a hedge refusal names the hedge venue, not the limit venue', async () => {
    renderTwap(twapJob({ status: 'halted', haltKind: 'hedge-margin' }));
    expect(await findBand()).toHaveTextContent('TWAP paused: Binance refused the hedge · ETH pair open · slice 3/12');
  });

  it('a rest left after the last slice says opened for an open and closed for a close', async () => {
    const { unmount } = renderTwap(twapJob({ status: 'halted', haltKind: 'capped-rest' }));
    expect(await findBand()).toHaveTextContent('TWAP paused: rest not opened · ETH pair open');
    unmount();
    const legs = twapJob().legs!.map((leg) => ({ ...leg, reduceOnly: true }));
    renderTwap(twapJob({ status: 'halted', haltKind: 'capped-rest', legs }));
    expect(await findBand()).toHaveTextContent('TWAP paused: rest not closed · ETH pair close');
  });

  it('pausing reads differently from running', async () => {
    renderTwap(twapJob({ pauseRequested: true }));
    expect(await findBand()).toHaveTextContent('TWAP pausing · ETH pair open · slice 3/12');
  });

  it('a Delever TWAP halted at the Boros close shows its strip', async () => {
    const legs = twapJob().legs!.map((leg) => ({ ...leg, reduceOnly: true }));
    renderTwap(twapJob({ kind: 'delever', status: 'halted', haltKind: 'boros', legs }), [
      makeDealView({ pair: { id: 'job1-s3-1', mode: 'OPENING' } }),
    ]);
    const alert = await findBand();
    expect(alert).toHaveTextContent('TWAP paused: Boros close refused · ETH pair close');
    expect(alert).not.toHaveTextContent(/deal is still working/i);
  });

  it('a Delever or Realize TWAP halted not hedged or on margin says so, not error', async () => {
    const legs = twapJob().legs!.map((leg) => ({ ...leg, reduceOnly: true }));
    const { unmount } = renderTwap(twapJob({ kind: 'delever', status: 'halted', haltKind: 'not-hedged', notHedgedQty: 0.5, legs }));
    expect(await findBand()).toHaveTextContent('TWAP paused: not hedged · ETH pair close · slice 3/12');
    unmount();
    const realize = twapJob({
      kind: 'realize',
      status: 'halted',
      haltKind: 'margin',
      legs: [],
      realize: { legs: [{ symbol: 'GATE_FUTURE_BTC_USDT', exchange: 'GATE', base: 'BTC' }] },
      steps: [],
    } as unknown as Partial<RebalanceJob>);
    const second = renderTwap(realize);
    expect(await findBand()).toHaveTextContent('TWAP paused: not enough margin · Realize uPnL · BTC · slice 3/12');
    second.unmount();
    renderTwap(twapJob({ kind: 'delever', status: 'halted', haltKind: 'other', notHedgedQty: 0.5, legs }));
    expect(await findBand()).toHaveTextContent('TWAP paused: not hedged · ETH pair close · slice 3/12');
  });

  it('a halted plain deal still shows under the TWAP strip', async () => {
    renderTwap(twapJob(), [makeDealView({ pair: { id: 'plain1', mode: 'HALTED' } })]);
    await screen.findByText(/halted — needs you/);
    expect(bandsNow()).toHaveLength(2);
  });

  it('a standing alert from another deal shows under a paused TWAP strip', async () => {
    renderTwap(twapJob({ status: 'halted', paused: true }), [], [
      { id: 1, ts: 0, level: 'error', pairId: 'plain1', message: 'Hedge orders keep failing. The position is not hedged.', ack: 0 },
    ]);
    await screen.findByText(/Hedge orders keep failing/);
    expect(bandsNow()).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });

  it('an alert from the TWAP own child stays under the strip only', async () => {
    renderTwap(twapJob({ status: 'halted', haltKind: 'error' }), [], [
      { id: 1, ts: 0, level: 'error', pairId: 'job1-s3-1', message: 'Slice 3 stopped on an error.', ack: 0 },
    ]);
    expect(await findBand()).toHaveTextContent('TWAP stopped on an error');
    await new Promise((r) => setTimeout(r, 50));
    expect(bandsNow()).toHaveLength(1);
    expect(screen.queryByText(/Slice 3 stopped on an error/)).not.toBeInTheDocument();
  });

  it('a failed deal read says so', async () => {
    server.use(
      http.get('/api/deals', () => HttpResponse.json({ ok: false, error: { category: 'network', message: 'boom', retryable: true } }, { status: 500 })),
      http.get('/api/alerts', () => HttpResponse.json(env([]))),
    );
    renderWithClient(
      <TradeFlowProvider>
        <RecoveryBanner />
      </TradeFlowProvider>,
    );
    expect(await findBand(5000)).toHaveTextContent('Could not load live deals. One may be working.');
  });

  it('a run that ends leaves a done note', async () => {
    let job = twapJob();
    serveRun(() => job);
    renderBanner([]);
    await screen.findByText(/TWAP · ETH pair open/);
    job = twapJob({ status: 'done' });
    expect(await screen.findByText('TWAP done · ETH pair open', {}, { timeout: 4000 })).toBeInTheDocument();
  });

  it('a run a profit stop ended leaves a stopped note, not a done note', async () => {
    const realize = { kind: 'realize', legs: [], realize: { legs: [{ symbol: 'GATE_FUTURE_ETH_USDT', exchange: 'GATE', base: 'ETH' }] }, steps: [] };
    let job = twapJob(realize);
    serveRun(() => job);
    renderBanner([]);
    await screen.findByText(/TWAP · Realize uPnL · ETH/);
    job = twapJob({
      ...realize,
      status: 'done',
      profitStops: [{ symbol: 'GATE_FUTURE_ETH_USDT', exchange: 'GATE', base: 'ETH', side: 'LONG', entry: 3_000, mark: 3_001, closedQty: 0, plannedQty: 2, at: Date.now() }],
    });
    expect(await screen.findByText(/^TWAP stopped at slice .* · Realize uPnL · ETH$/, {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByText('TWAP done · Realize uPnL · ETH')).not.toBeInTheDocument();
  });

  it('two live TWAPs show a strip each and hide the child deals of both', async () => {
    const eth = twapJob();
    const btc = twapJob({
      id: 'job2',
      twap: { slice: 1, of: 4, makerLeg: 'a' },
      legs: [
        { name: 'Gate', exchange: 'gate', symbol: 'GATE_FUTURE_BTC_USDT', side: 'LONG', reduceOnly: false },
        { name: 'Binance', exchange: 'binance', symbol: 'BINANCE_FUTURE_BTC_USDT', side: 'SHORT', reduceOnly: false },
      ],
    });
    server.use(...twapHandler([btc as unknown as TwapRunView, eth as unknown as TwapRunView]));
    renderBanner([makeDealView({ pair: { id: 'job1-s3-1', mode: 'OPENING' } }), makeDealView({ pair: { id: 'job2-s1-1', mode: 'OPENING' } })]);
    expect(await screen.findByText('TWAP · ETH pair open · slice 3/12')).toBeInTheDocument();
    expect(screen.getByText('TWAP · BTC pair open · slice 1/4')).toBeInTheDocument();
    expect(bandsNow()).toHaveLength(2);
    fireEvent.click(within(bandsNow()[0]).getByRole('button', { name: 'View' }));
    expect(openRunMock).toHaveBeenCalledWith({ kind: 'twap', jobId: 'job2' });
  });

  it('a running TWAP beside a running Delever shows both strips', async () => {
    serveRun(() => rebalanceViews.deleverRunning.job!);
    server.use(...twapHandler([twapJob() as unknown as TwapRunView]));
    renderBanner([]);
    expect(await screen.findByText('TWAP · ETH pair open · slice 3/12')).toBeInTheDocument();
    expect(await screen.findByText(/^Delever · /)).toBeInTheDocument();
  });

  it('the stopped note waits until the slice has ended', async () => {
    let job = twapJob();
    serveRun(() => job);
    renderBanner([]);
    await screen.findByText(/TWAP · ETH pair open/);
    job = twapJob({ status: 'abandoned', child: { id: 'c', mode: 'STOPPING' } as never });
    await waitFor(() => expect(screen.queryByText(/TWAP · ETH pair open/)).toBeNull(), { timeout: 4000 });
    expect(screen.queryByText(/^TWAP stopped at slice/)).toBeNull();
    job = twapJob({ status: 'abandoned', child: null });
    expect(await screen.findByText(/^TWAP stopped at slice .* · ETH pair open$/, {}, { timeout: 4000 })).toBeInTheDocument();
  });

  it('never deal keeps its band', async () => {
    renderBanner([makeDealView({ pair: { id: 'plain1', mode: 'OPENING', deadlineAt: null } })]);
    expect(await findBand()).toHaveTextContent(/deal is still working/i);
    expect(screen.getByRole('button', { name: 'View' })).toBeInTheDocument();
  });

  it('renders nothing with no active deals and no alerts', async () => {
    renderBanner([]);
    await new Promise((r) => setTimeout(r, 50));
    expect(bandsNow()).toHaveLength(0);
  });

  it('surfaces a working deal after a tab reload with a way back into the live view', async () => {
    renderBanner([makeDealView({ pair: { mode: 'OPENING' } })]);
    expect(await findBand()).toHaveTextContent(/deal is still working/i);
    expect(screen.getByRole('button', { name: 'View' })).toBeInTheDocument();
  });

  it('a HALTED deal takes priority with the loud styling', async () => {
    renderBanner([
      makeDealView({ pair: { id: 'ok1', mode: 'OPENING' } }),
      makeDealView({ pair: { id: 'bad1', mode: 'HALTED' } }),
    ]);
    expect(await findBand()).toHaveTextContent(/halted — needs you/);
  });

  it('standing engine alerts render with an ack control when no deal is active', async () => {
    renderBanner([], [{ id: 1, ts: 0, level: 'error', pairId: null, message: 'hedge wall: retries failing', ack: 0 }]);
    expect(await findBand()).toHaveTextContent(/hedge wall/);
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });

  it('rebalance alert has view', async () => {
    renderBanner(
      [],
      [
        {
          id: 1,
          ts: 0,
          level: 'error',
          pairId: 'rebalance:mtzunfww',
          message: 'Rebalance stopped in round 3. 36.58 USDC is in Gate spot.',
          ack: 0,
        },
      ],
      () => {},
    );
    expect(await findBand()).toHaveTextContent(
      'Rebalance stopped in round 3. 36.58 USDC is in Gate spot.',
    );
    expect(screen.getByRole('button', { name: 'View' })).toBeInTheDocument();
  });

  it('view opens balances', async () => {
    const onOpenTab = vi.fn();
    renderBanner(
      [],
      [
        {
          id: 1,
          ts: 0,
          level: 'error',
          pairId: 'rebalance:mtzunfww',
          message: 'Rebalance stopped in round 3. 36.58 USDC is in Gate spot.',
          ack: 0,
        },
      ],
      onOpenTab,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'View' }));
    expect(onOpenTab).toHaveBeenCalledWith('balances');
  });

  it('an engine alert with a pair id opens that deal', async () => {
    renderBanner(
      [],
      [{ id: 1, ts: 0, level: 'error', pairId: 'deal-1', message: 'hedge wall: retries failing', ack: 0 }],
    );
    fireEvent.click(await screen.findByRole('button', { name: 'View' }));
    expect(openDealMock).toHaveBeenCalledWith('deal-1');
  });

  it('server alert row has view', async () => {
    renderBanner(
      [],
      [
        {
          id: 1,
          ts: 0,
          level: 'error',
          pair_id: 'rebalance:mtzunfww',
          message: 'Rebalance stopped in round 3. 36.58 USDC is in Gate spot.',
          ack: 0,
        },
      ],
      () => {},
    );
    expect(await screen.findByRole('button', { name: 'View' })).toBeInTheDocument();
  });

  describe('own account line', () => {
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
      renderTwap(twapJob());
      expect(await screen.findByText(NOTE)).toBeTruthy();
    });

    it('shows when logged out', async () => {
      server.use(agent(null));
      renderTwap(twapJob());
      expect(await screen.findByText(NOTE)).toBeTruthy();
    });

    it('is absent in normal mode', async () => {
      localStorage.setItem('crossex.strategy.v1', JSON.stringify({ address: A, walletUpgraded: true }));
      server.use(agent(A));
      renderTwap(twapJob());
      await screen.findByText(/TWAP · ETH pair open/);
      await new Promise((r) => setTimeout(r, 50));
      expect(screen.queryByText(NOTE)).toBeNull();
    });
  });
});
