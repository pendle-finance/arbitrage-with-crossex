import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import type { RebalanceJob, RebalanceView } from '../api/types';
import { accountBodies, accountHandler, REBALANCE_NOW, rebalanceViews, transferHandler, transferViews, whaleRebalanceViews } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { RebalanceJobView } from './RebalanceJobView';

const MARKS = [
  { symbol: 'HYPERLIQUID_FUTURE_BTC_USDC', markPrice: '90000' },
  { symbol: 'GATE_FUTURE_BTC_USDT', markPrice: '90000' },
];

interface Submit {
  type: string;
  id: string;
  action: string;
  button: string;
  shown: { key: string; value: number | null; unit: string | null }[];
  options: { key: string; value: string | number }[];
}

function lagging(view: RebalanceView, lag: number): RebalanceJob {
  const job = view.job!;
  const lead = job.realize!.legs[0]!;
  const other = job.delever!.legs.find((l) => l.symbol !== lead.symbol)!;
  return {
    ...job,
    paused: false,
    haltReason: 'Close not filled.',
    notHedgedQty: lag,
    follow: { symbol: other.symbol, exchange: other.exchange, side: other.side === 'LONG' ? 'SELL' : 'BUY', qty: lag, reduceOnly: true },
    steps: job.steps.map((step) => (step.name === 'Slices' ? { ...step, qty: lead.filledQty - lag } : step)),
  };
}

function pressMarketFix(view: RebalanceView, lag: number, sharingOn: boolean) {
  const events: Submit[] = [];
  const sends: { body: unknown; submit: string | null }[] = [];
  const job = lagging(view, lag);
  server.use(
    transferHandler(transferViews.spotZero),
    accountHandler(accountBodies.accountA),
    http.get('/api/positions', () => HttpResponse.json(env({ positions: MARKS, exposure: [] }))),
    http.post('/api/sharing/events', async ({ request }) => {
      events.push((await request.json()) as Submit);
      return new HttpResponse(null, { status: 204 });
    }),
    http.post('/api/rebalance/:id/fix', async ({ request }) => {
      sends.push({ body: await request.json(), submit: request.headers.get('x-sharing-submit') });
      return HttpResponse.json(env(job));
    }),
  );
  renderWithClient(
    <RebalanceJobView job={job} view={{ ...view, job }} now={REBALANCE_NOW} holdMs={50} onResume={vi.fn()} onAbandon={vi.fn()} onTab={vi.fn()} />,
    { sharingOn },
  );
  fireEvent.pointerDown(screen.getAllByRole('button', { name: /at market$/ })[0]!);
  return { events, sends };
}

describe('a rebalance fix hold records its submit', () => {
  for (const [size, view, lag] of [
    ['$50 scale', rebalanceViews.deleverPausedGap, 0.0005],
    ['$6M scale', whaleRebalanceViews.deleverPausedGap, 66.7],
  ] as const) {
    it(`with sharing on, one submit event names the press and the fix send carries its id (${size})`, async () => {
      const { events, sends } = pressMarketFix(view, lag, true);
      await waitFor(() => expect(sends).toHaveLength(1), { timeout: 3000 });
      await waitFor(() => expect(events).toHaveLength(1));
      const [event] = events;
      expect(event).toMatchObject({ type: 'submit', action: 'delever', button: 'job-fix-market' });
      expect(event!.id).toMatch(/^sb-/);
      expect(event!.shown).toContainEqual({ key: 'qty', value: lag, unit: 'coin' });
      expect(event!.options).toContainEqual({ key: 'fix', value: 'market' });
      expect(sends[0]).toEqual({ body: { action: 'market' }, submit: event!.id });
    });
  }

  it('with sharing off, no event and no submit header', async () => {
    const { events, sends } = pressMarketFix(rebalanceViews.deleverPausedGap, 0.5, false);
    await waitFor(() => expect(sends).toHaveLength(1), { timeout: 3000 });
    expect(sends[0]).toEqual({ body: { action: 'market' }, submit: null });
    expect(events).toHaveLength(0);
  });
});
