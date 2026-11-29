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
import { poolKey } from './rebalanceCopy';

const HL_TO_CROSSEX = { from: 'HYPERLIQUID' as Pool, to: 'CROSSEX' as Pool };
const CROSSEX_TO_HL = { from: 'CROSSEX' as Pool, to: 'HYPERLIQUID' as Pool };
const SPOT_FEE = 0.001;

const round = (index: number, move: number, path: { from: Pool; to: Pool }): PlannedStep => ({
  round: index + 1, kind: 'round', buy: path.from === 'CROSSEX' ? move : 0, move, arrives: move - 1, borrowLeft: 0, seconds: 520, ...path,
});

const book = rebalanceViews.ownerBook;

function withSteps(plan: EvenPlan, steps: PlannedStep[], moved: Partial<Record<Pool, number>>): EvenPlan {
  const after = book.buckets.map((b) => {
    const pool = (Object.keys(moved) as Pool[]).find((p) => poolKey(p) === `${b.coin}/${b.venue}`);
    const delta = pool ? moved[pool]! : 0;
    return { coin: b.coin, venue: b.venue, cash: b.cash + delta, equity: b.equity + delta };
  });
  const route: RoutePlan = { ...plan.routes.loop!, available: true, reason: null, steps, after };
  return { ...plan, balanced: false, routes: { mix: null, loop: route, convert: { ...plan.routes.convert, available: false } }, recommended: 'loop' };
}

function show(repay: EvenPlan, even: EvenPlan) {
  const view: RebalanceView = { ...book, plans: { ...book.plans, repay, even } };
  server.use(
    transferHandler(transferViews.spotZero),
    accountHandler(accountBodies.accountA),
    http.get('/api/positions', () => HttpResponse.json(env({ positions: [], exposure: [] }))),
    http.get('/api/rebalance', () => HttpResponse.json(env(view))),
  );
  renderWithClient(<MoveCashTab view={view} holdMs={50} lock={null} onTab={vi.fn()} onStarted={vi.fn()} />);
}

describe.each([50, 6_000_000])('MoveCashWallets amounts at $%s', (size) => {
  const twoRounds = [round(0, size / 2, HL_TO_CROSSEX), round(1, size / 2, HL_TO_CROSSEX)];
  const landsUsdt = (size - 2) * (1 - SPOT_FEE);
  const intoCrossex = { HYPERLIQUID: -size, CROSSEX: landsUsdt };

  it('Clear debt shows the cash that leaves From and the USDT that lands in To after the spot sale', () => {
    show(withSteps(book.plans.repay, twoRounds, intoCrossex), withSteps(book.plans.even, twoRounds, intoCrossex));
    expect(screen.getByRole('radio', { name: /Clear debt/ })).toBeChecked();
    expect(screen.getByText(`−${num(size)} USDC`)).toBeInTheDocument();
    expect(screen.getByText(`+${num(landsUsdt)} USDT`)).toBeInTheDocument();
    expect(screen.queryByText(`+${num(size - 2)} USDT`)).not.toBeInTheDocument();
  });

  it('Balance positions shows the USDT spent with its spot fee, not the USDC bought', async () => {
    const user = userEvent.setup();
    const even = [round(0, size, CROSSEX_TO_HL)];
    const spends = size * (1 + SPOT_FEE);
    show(withSteps(book.plans.repay, twoRounds, intoCrossex), withSteps(book.plans.even, even, { CROSSEX: -spends, HYPERLIQUID: size - 1 }));
    await user.click(screen.getByRole('radio', { name: /Balance positions/ }));
    expect(screen.getByText(`−${num(spends)} USDT`)).toBeInTheDocument();
    expect(screen.getByText(`+${num(size - 1)} USDC`)).toBeInTheDocument();
  });
});
