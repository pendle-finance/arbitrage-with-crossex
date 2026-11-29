import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import type { EvenPlan, PlannedStep, Pool, RebalanceView, RoutePlan } from '../api/types';
import { num } from '../lib/fmt';
import { accountBodies, accountHandler, rebalanceViews, transferHandler, transferViews } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { MoveCashTab } from './MoveCashTab';

const HL_TO_CROSSEX = { from: 'HYPERLIQUID' as Pool, to: 'CROSSEX' as Pool };
const CROSSEX_TO_HL = { from: 'CROSSEX' as Pool, to: 'HYPERLIQUID' as Pool };

const round = (index: number, move: number, path: { from: Pool; to: Pool }): PlannedStep => ({
  round: index + 1, kind: 'round', buy: path.from === 'CROSSEX' ? move * 1.001 : 0, move, arrives: move - 1, borrowLeft: 0, seconds: 520, ...path,
});

const convert = (move: number, path: { from: Pool; to: Pool }): PlannedStep => ({
  round: null, kind: 'convert', buy: 0, move, arrives: move * 0.998, borrowLeft: 0, seconds: 0, ...path,
});

function withSteps(plan: EvenPlan, steps: PlannedStep[]): EvenPlan {
  const route: RoutePlan = { ...plan.routes.loop!, available: true, reason: null, steps };
  return { ...plan, balanced: false, routes: { mix: null, loop: route, convert: { ...plan.routes.convert, available: false } }, recommended: 'loop' };
}

function viewWith(repay: PlannedStep[], even: PlannedStep[]): RebalanceView {
  const book = rebalanceViews.ownerBook;
  return { ...book, plans: { ...book.plans, repay: withSteps(book.plans.repay, repay), even: withSteps(book.plans.even, even) } };
}

function show(view: RebalanceView) {
  server.use(
    transferHandler(transferViews.spotZero),
    accountHandler(accountBodies.accountA),
    http.get('/api/positions', () => HttpResponse.json(env({ positions: [], exposure: [] }))),
    http.get('/api/rebalance', () => HttpResponse.json(env(view))),
  );
  renderWithClient(<MoveCashTab view={view} holdMs={50} lock={null} onTab={vi.fn()} onStarted={vi.fn()} />);
}

const sum = (steps: PlannedStep[], pick: (step: PlannedStep) => number) => steps.reduce((total, step) => total + pick(step), 0);

describe.each([50, 6_000_000])('MoveCashWallets preset amounts at $%s', (size) => {
  const twoRounds = [round(0, size / 2, HL_TO_CROSSEX), round(1, size / 2, HL_TO_CROSSEX)];

  it('Clear debt shows the total that leaves From and lands in To over both rounds', () => {
    show(viewWith(twoRounds, twoRounds));
    expect(screen.getByRole('radio', { name: /Clear debt/ })).toBeChecked();
    expect(screen.getByText(`−${num(sum(twoRounds, (s) => s.move))} USDC`)).toBeInTheDocument();
    expect(screen.getByText(`+${num(sum(twoRounds, (s) => s.arrives))} USDT`)).toBeInTheDocument();
    expect(screen.getByText(`−${num(size)} USDC`)).toBeInTheDocument();
    expect(screen.getByText(`+${num(size - 2)} USDT`)).toBeInTheDocument();
  });

  it('Balance positions shows the plan amount on the From and To cards', async () => {
    const user = userEvent.setup();
    const even = [convert(size * 0.4, CROSSEX_TO_HL), round(0, size * 0.6, CROSSEX_TO_HL)];
    show(viewWith(twoRounds, even));
    await user.click(screen.getByRole('radio', { name: /Balance positions/ }));
    expect(screen.getByText(`−${num(size * 0.4 + size * 0.6 * 1.001)} USDT`)).toBeInTheDocument();
    expect(screen.getByText(`+${num(sum(even, (s) => s.arrives))} USDC`)).toBeInTheDocument();
    expect(sum(even, (s) => s.arrives)).toBeCloseTo(size * 0.6 - 1 + size * 0.4 * 0.998, 6);
  });
});
