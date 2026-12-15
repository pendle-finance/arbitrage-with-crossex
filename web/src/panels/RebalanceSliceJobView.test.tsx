import { screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import type { RebalanceJob, RebalanceView } from '../api/types';
import { accountBodies, accountHandler, REBALANCE_NOW, rebalanceViews, transferHandler, transferViews, whaleRebalanceViews } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { RebalanceJobView } from './RebalanceJobView';
import { sizeText } from './rebalanceCopy';

const MARKS = [
  { symbol: 'HYPERLIQUID_FUTURE_BTC_USDC', markPrice: '90000' },
  { symbol: 'GATE_FUTURE_BTC_USDT', markPrice: '90000' },
];

function show(view: RebalanceView, over: Partial<RebalanceJob> = {}) {
  server.use(
    transferHandler(transferViews.spotZero),
    accountHandler(accountBodies.accountA),
    http.get('/api/positions', () => HttpResponse.json(env({ positions: MARKS, exposure: [] }))),
  );
  const job = { ...view.job!, ...over };
  renderWithClient(
    <RebalanceJobView job={job} view={{ ...view, job }} now={REBALANCE_NOW} holdMs={50} onResume={vi.fn()} onAbandon={vi.fn()} onTab={vi.fn()} />,
  );
  return job;
}

const sizesOf = (text: string): number[] => [...text.matchAll(/([\d,.]+) BTC/g)].map((m) => Number(m[1].replace(/,/g, '')));

function lagging(view: RebalanceView, lag: number): Partial<RebalanceJob> {
  const job = view.job!;
  const lead = job.realize!.legs[0]!;
  const other = job.delever!.legs.find((l) => l.symbol !== lead.symbol)!;
  return {
    paused: false,
    haltReason: 'Close not filled.',
    notHedgedQty: lag,
    follow: { symbol: other.symbol, exchange: other.exchange, side: other.side === 'LONG' ? 'SELL' : 'BUY', qty: lag, reduceOnly: true },
    steps: job.steps.map((step) => (step.name === 'Slices' ? { ...step, qty: lead.filledQty - lag } : step)),
  };
}

describe('SliceJobView, each perp from its own fills', () => {
  for (const [size, view, lag] of [
    ['900 BTC', rebalanceViews.deleverPausedGap, 0.5],
    ['66.7 BTC', whaleRebalanceViews.deleverPausedGap, 0.05],
  ] as const) {
    it(`a not-hedged Delever names each perp size when the follow leg lags (${size})`, () => {
      const job = show(view, lagging(view, lag));
      const lead = job.realize!.legs[0]!;
      const split = screen.getByText(/^\S+ [\d,.]+ BTC · \S+ [\d,.]+ BTC$/);
      const sizes = sizesOf(split.textContent!);
      const byLeg = job.delever!.legs.map((l) => l.before - (l.symbol === lead.symbol ? lead.filledQty : lead.filledQty - lag));
      expect(sizes[0]).toBeCloseTo(byLeg[0]!, 2);
      expect(sizes[1]).toBeCloseTo(byLeg[1]!, 2);
      expect(Math.abs(sizes[0]! - sizes[1]!)).toBeCloseTo(lag, 2);
      expect(screen.queryByText(/^[\d,.]+ BTC each$/)).toBeNull();
    });
  }
});

describe('SliceJobView, one order', () => {
  it('a one-order Delever shows no slice count and no Pause', () => {
    show(rebalanceViews.deleverRunning, { slice: { index: 1, count: 1, sizeUsd: 250_000 } });
    expect(screen.getByText('Perps')).toBeInTheDocument();
    expect(screen.queryByText(/slice 1 of 1/i)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Pause after this slice' })).toBeNull();
  });

  it('a Delever in many slices keeps the count and Pause', () => {
    show(rebalanceViews.deleverRunning);
    expect(screen.getByText(/^Perps · step \d+ of \d+$/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pause after this step' })).toBeInTheDocument();
  });

  it('a one-order Realize shows no Pause', () => {
    show(rebalanceViews.ownerRealizeRunning, { slice: { index: 1, count: 1, sizeUsd: 25_000 } });
    expect(screen.queryByRole('button', { name: 'Pause after this slice' })).toBeNull();
  });
});

describe('SliceJobView, the running icon', () => {
  it('spins beside the heading while the job runs', () => {
    show(rebalanceViews.ownerRealizeRunning);
    expect(screen.getByRole('status', { name: 'Running' }).getAttribute('class')).toContain('animate-spin');
  });

  it('is gone once the job is paused', () => {
    show(rebalanceViews.ownerRealizeRunning, { status: 'halted', paused: true });
    expect(screen.queryByRole('status', { name: 'Running' })).toBeNull();
  });
});

describe('SliceJobView, a Realize with TWAP off names the row by its step', () => {
  it('shows the close and reopen of this step and its place in the run, not a slice count', () => {
    const job = show(rebalanceViews.ownerRealizeRunning, { slice: { index: 2, count: 2, sizeUsd: 25_000 } });
    const leg = job.realize!.legs[0]!;
    expect(job.twap ?? null).toBeNull();
    expect(screen.getByText(new RegExp(`^Close \\+ reopen ${sizeText(leg.qty)} of ${sizeText(leg.positionQty)} ${leg.base} (Long|Short) · 2 of 2$`))).toBeInTheDocument();
    expect(screen.queryByText(/^Slice \d+ of \d+$/)).toBeNull();
  });

  it('shows no time left when the maker order never goes taker', () => {
    show(rebalanceViews.ownerRealizeRunning, { exec: 'maker', maker: { takerAfterSec: null, repegBehindBp: null }, slice: { index: 1, count: 2, sizeUsd: 25_000 } });
    expect(screen.queryByText(/^Est\. .* left$/)).toBeNull();
  });

  it('shows the time left when the maker order goes taker after a wait', () => {
    show(rebalanceViews.ownerRealizeRunning, { exec: 'maker', maker: { takerAfterSec: 300, repegBehindBp: null }, slice: { index: 1, count: 2, sizeUsd: 25_000 } });
    expect(screen.getByText(/^Est\. .* left$/)).toBeInTheDocument();
  });

  it('pauses after this step', () => {
    show(rebalanceViews.ownerRealizeRunning, { slice: { index: 1, count: 2, sizeUsd: 25_000 } });
    expect(screen.getByRole('button', { name: 'Pause after this step' })).toBeInTheDocument();
  });
});

describe('SliceJobView, a Delever with TWAP off says step, not slice', () => {
  it('names the perps row and the not-hedged line by step', () => {
    const job = show(rebalanceViews.deleverRunning, { twap: null, slice: { index: 1, count: 2, sizeUsd: 25_000 } });
    expect(job.twap ?? null).toBeNull();
    expect(screen.getByText('Perps · step 1 of 2')).toBeInTheDocument();
    expect(screen.getByText(/per step$/)).toBeInTheDocument();
    expect(screen.queryByText(/slice/i)).toBeNull();
  });
});

describe('SliceJobView, a done Delever', () => {
  it('shows one Hedged pair row when the perps and Boros end at the same size', () => {
    const job = show(rebalanceViews.deleverDone);
    const leg = job.delever!.legs[0]!;
    expect(job.delever!.boros.every((row) => row.before === leg.before && row.before - row.closed === leg.after)).toBe(true);
    expect(screen.getByText('Hedged pair').parentElement!.parentElement).toHaveTextContent(/^Hedged pair900(\.0+)? → 720(\.0+)? BTC each/);
    expect(screen.queryByText('Perps')).toBeNull();
  });

  it('reads a Short Boros leg by its size, so it still merges into one Hedged pair row', () => {
    const job = rebalanceViews.deleverDone.job!;
    show(rebalanceViews.deleverDone, { delever: { ...job.delever!, boros: job.delever!.boros.map((row) => ({ ...row, before: -row.before, after: -row.after })) } });
    expect(screen.getByText('Hedged pair').parentElement!.parentElement).toHaveTextContent(/^Hedged pair900(\.0+)? → 720(\.0+)? BTC each/);
  });

  it('keeps the Perps and Boros rows when Boros closed less than the perps', () => {
    const job = rebalanceViews.deleverDone.job!;
    show(rebalanceViews.deleverDone, { delever: { ...job.delever!, boros: job.delever!.boros.map((row) => ({ ...row, closed: row.closed / 2 })) } });
    expect(screen.getByText('Perps')).toBeInTheDocument();
    expect(screen.getByText(/ YU$/)).toBeInTheDocument();
    expect(screen.queryByText('Hedged pair')).toBeNull();
  });
});

describe('SliceJobView, a running Realize in its slice 1 gap', () => {
  it('shows the closed part that is not reopened yet as not hedged now', () => {
    show(rebalanceViews.ownerRealizeRunning, { notHedgedQty: 0.5 });
    expect(screen.getByText('Not hedged now').parentElement!.parentElement).toHaveTextContent(/Not hedged now\s*0\.5 ETH/);
  });

  it('shows 0 once the reopen fills', () => {
    show(rebalanceViews.ownerRealizeRunning, { notHedgedQty: 0 });
    expect(screen.getByText('Not hedged now').parentElement!.parentElement).toHaveTextContent(/Not hedged now\s*0(\.0)? ETH /);
  });
});

describe('SliceJobView, a done Realize', () => {
  it('offers Next: Move cash only while a borrow is left', () => {
    const view = rebalanceViews.ownerRealizeDone;
    expect(view.buckets.some((bucket) => bucket.borrow > 0)).toBe(true);
    show({ ...view, buckets: view.buckets.map((bucket) => ({ ...bucket, borrow: 0 })) });
    expect(screen.queryByRole('button', { name: 'Next: Move cash' })).toBeNull();
  });

  it('keeps Next: Clear debt with a borrow left', () => {
    show(rebalanceViews.ownerRealizeDone);
    expect(screen.getByRole('button', { name: 'Next: Clear debt' })).toBeInTheDocument();
  });
});

describe('SliceJobView, a Realize that hands on to its transfer', () => {
  const routeStep = (over: Partial<RebalanceJob['steps'][number]>): RebalanceJob['steps'][number] => ({
    name: 'Convert',
    text: null,
    quoteId: null,
    venueId: null,
    qty: null,
    attempt: 0,
    status: 'pending',
    startedAt: null,
    doneAt: null,
    round: null,
    planned: 500,
    arrives: null,
    borrowLeft: null,
    from: 'HYPERLIQUID',
    to: 'CROSSEX',
    phase: 'route',
    ...over,
  });
  const realized = rebalanceViews.ownerRealizeDone;
  const withRoute = (step: Partial<RebalanceJob['steps'][number]>, over: Partial<RebalanceJob> = {}): Partial<RebalanceJob> => {
    const job = realized.job!;
    return {
      steps: [...job.steps.map((row) => ({ ...row, phase: 'realize' as const })), routeStep(step)],
      stepIndex: job.steps.length,
      then: { goal: 'repay', route: 'convert', shownCostUsd: 1, state: 'started', costUsd: 1, amount: 500 },
      routeCostUsd: 0,
      ...over,
    };
  };

  it('shows the Realize result, then the transfer running under it', () => {
    show(realized, withRoute({ status: 'running', startedAt: REBALANCE_NOW - 5_000 }, { status: 'running' }));
    expect(screen.getByText(/^Realized [\d,]+ /)).toBeInTheDocument();
    expect(screen.getByText('Move cash · Clear debt')).toBeInTheDocument();
  });

  it('shows the transfer stopped with Resume when it halts', () => {
    show(realized, withRoute({ status: 'running', startedAt: REBALANCE_NOW - 5_000 }, { status: 'halted', haltReason: 'quote refused' }));
    expect(screen.getByText(/^Realized [\d,]+ /)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Resume/ })).toBeInTheDocument();
  });

  it('done: the Realize box totals both costs, real beside the estimate', () => {
    show(realized, withRoute({ status: 'done', startedAt: REBALANCE_NOW - 5_000, doneAt: REBALANCE_NOW, qty: 499 }, { status: 'done', totalCostUsd: 10, estimate: { feeUsd: 8, impactUsd: 1, totalUsd: 9 }, routeCostUsd: 1.25 }));
    expect(screen.getByText('Total cost, realize + transfer').parentElement).toHaveTextContent(/\$11\.25.*\$10\.00/);
  });

  it.each([
    [12_772, 1],
    [0.5, 0],
  ])('done with $%s of debt left: the amount and Next show %s time(s)', (debtLeftUsd, times) => {
    const job = withRoute({ status: 'done', startedAt: REBALANCE_NOW - 5_000, doneAt: REBALANCE_NOW, qty: 499 }, { status: 'done' });
    show(realized, { ...job, then: { ...job.then!, debtLeftUsd } });
    expect(screen.queryAllByText('About $12,772.00 of debt is left.')).toHaveLength(times);
    expect(screen.queryAllByRole('button', { name: /^Next: Clear debt/ })).toHaveLength(times);
  });

  it('shows no total of both while the transfer runs', () => {
    show(realized, withRoute({ status: 'running', startedAt: REBALANCE_NOW - 5_000 }, { status: 'running' }));
    expect(screen.queryByText('Total cost, realize + transfer')).toBeNull();
  });

  it('running while it plans the transfer: says it starts on its own, nothing to press', () => {
    const job = realized.job!;
    show(realized, {
      status: 'running',
      steps: job.steps.map((row) => ({ ...row, phase: 'realize' as const })),
      then: { goal: 'repay', route: 'convert', shownCostUsd: 1, state: 'planning', costUsd: 1, amount: 500 },
    });
    expect(screen.getByText('Realize done. The transfer (Convert) starts on its own; nothing to do here. You can close this window.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Resume|Next/ })).toBeNull();
  });

  it('halted while it plans the transfer: the Realize result and why the transfer did not start, with Resume and Abandon', () => {
    const reason = 'The transfer of 250,000.00 USD now costs 700.00 USD. Shown before: 526.00 USD for 250,000.00 USD. Press Resume to accept the new cost.';
    const job = realized.job!;
    show(realized, {
      status: 'halted',
      haltReason: reason,
      steps: job.steps.map((row) => ({ ...row, phase: 'realize' as const })),
      then: { goal: 'repay', route: 'convert', shownCostUsd: 1, state: 'planning', costUsd: 1, amount: 500 },
    });
    expect(screen.getByText(/^Realized [\d,]+ /)).toBeInTheDocument();
    expect(screen.getByText('The transfer (Convert) did not start.')).toBeInTheDocument();
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/^Realized [\d,]+ /);
    expect(screen.queryByRole('button', { name: 'Next: Move cash' })).toBeNull();
    expect(screen.getByRole('button', { name: /Resume/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hold to abandon' })).toBeInTheDocument();
    expect(screen.queryByText(/^Slice \d+ of \d+$/)).toBeNull();
    expect(screen.queryByText('Not hedged now')).toBeNull();
  });

  it('abandoned while it plans the transfer: says the transfer was not sent and the debt left, with nothing to resume', () => {
    const job = realized.job!;
    show(realized, {
      status: 'abandoned',
      haltReason: 'The transfer now costs 700.00 USD. Press Resume to accept the new cost.',
      steps: job.steps.map((row) => ({ ...row, phase: 'realize' as const })),
      then: { goal: 'repay', route: 'convert', shownCostUsd: 1, state: 'planning', costUsd: 1, amount: 500 },
    });
    expect(screen.getByRole('alert')).toHaveTextContent(/^Realized [\d,]+ /);
    expect(screen.getByText('Abandoned. The transfer (Convert) was not sent.')).toBeInTheDocument();
    expect(screen.getByText(/^About \$[\d,.]+ of debt is left\.$/)).toBeInTheDocument();
    expect(screen.queryByText(/Press Resume/)).toBeNull();
    expect(screen.queryByText(/left$/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Resume|Abandon|abandon/ })).toBeNull();
  });

  it('done with debt left that Clear debt cannot pay: the amount shows, Next does not', () => {
    const job = withRoute({ status: 'done', startedAt: REBALANCE_NOW - 5_000, doneAt: REBALANCE_NOW, qty: 499 }, { status: 'done' });
    const stuck = { ...realized, fullPlan: null, plans: { ...realized.plans, repay: { ...realized.plans.repay, balanced: true } } };
    show(stuck, { ...job, then: { ...job.then!, debtLeftUsd: 12_772 } });
    expect(screen.getByText('About $12,772.00 of debt is left.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Next: Move cash/ })).toBeNull();
  });

  it('says nothing was moved when the debt was already clear', () => {
    show(realized, { then: { goal: 'repay', route: 'convert', shownCostUsd: 0.5, state: 'nothing' } });
    expect(screen.getByText('The debt is already clear. Nothing was moved.')).toBeInTheDocument();
  });
});

describe('SliceJobView, a stopped Realize of a perp with no hedge', () => {
  const stopped = (hedge: string | null): Partial<RebalanceJob> => {
    const job = rebalanceViews.ownerRealizeRunning.job!;
    const lead = job.realize!.legs[0]!;
    return {
      status: 'halted',
      paused: false,
      haltKind: 'not-hedged',
      haltReason: 'Gate refused the reopen.',
      notHedgedQty: 0.2,
      unwindTarget: null,
      follow: { symbol: lead.symbol, exchange: lead.exchange, side: lead.side === 'SHORT' ? 'SELL' : 'BUY', qty: 0.2, reduceOnly: false },
      realize: { ...job.realize!, legs: [{ ...lead, hedge }, ...job.realize!.legs.slice(1)] },
    };
  };

  it('offers the hold that keeps the perp smaller', () => {
    show(rebalanceViews.ownerRealizeRunning, stopped(null));
    expect(screen.getByRole('button', { name: 'Hold to keep the Hyperliquid Short 0.2 ETH smaller' })).toBeInTheDocument();
  });

  it('offers no such hold when the perp has a hedge', () => {
    show(rebalanceViews.ownerRealizeRunning, stopped('GATE'));
    expect(screen.queryByRole('button', { name: /^Hold to keep the/ })).toBeNull();
  });
});
