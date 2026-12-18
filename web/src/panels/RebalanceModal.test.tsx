import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAccount, usePositions, useRebalance, useTransfer } from '../api/queries';
import type { CrossexAccount, PositionsResponse, RebalanceStep, RebalanceView, TransferView } from '../api/types';
import type { Pool, RebalanceBucket, RebalanceJob, RoutePlan, RouteName, SliceOption } from '../api/types';
import { plansOf, accountBodies, accountHandler, positionsBodies, REBALANCE_NOW, rebalanceViews, rebased, transferOf, whaleRebalanceViews } from '../test/fixtures';
import { extraRebalanceViews, transferHandler, transferViews, twapFixtures, twapHandler } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { fmtUsd, num, sigGrouped } from '../lib/fmt';
import { rebalanceHandler } from '../test/fixtures';
import { RebalanceModal, RebalanceModalHost } from './RebalanceModal';
import { DebtOptions } from './RebalanceMethods';
import { RebalanceOpenerProvider, useRebalanceOpener, type RebalanceTab } from './rebalanceOpener';
import { shownTwapDuration } from '../test/twapDuration';
import { readFillCard } from '../test/fillCards';

const NO_POSITIONS: PositionsResponse = { positions: [], exposure: [] };

interface Over {
  transfer?: TransferView;
  account?: CrossexAccount;
  positions?: PositionsResponse;
  holdMs?: number;
}

function serve(over: Over) {
  server.use(
    transferHandler(over.transfer ?? transferViews.spotZero),
    accountHandler(over.account ?? accountBodies.accountA),
    http.get('/api/positions', () => HttpResponse.json(env(over.positions ?? NO_POSITIONS))),
  );
}

function show(view: RebalanceView, over: Over = {}) {
  serve(over);
  const onClose = vi.fn();
  const onTransfer = vi.fn();
  renderWithClient(<RebalanceModal view={view} onClose={onClose} onTransfer={onTransfer} holdMs={over.holdMs} />);
  return { onClose, onTransfer };
}

let poll: () => void = () => {};

function Polled({ views, onClose, holdMs }: { views: RebalanceView[]; onClose: () => void; holdMs?: number }) {
  const [index, setIndex] = useState(0);
  poll = () => setIndex(1);
  return <RebalanceModal view={views[index]} onClose={onClose} holdMs={holdMs} />;
}

function showPolled(views: RebalanceView[], over: Over = {}) {
  serve(over);
  const onClose = vi.fn();
  renderWithClient(<Polled views={views} onClose={onClose} holdMs={over.holdMs} />);
  return { onClose, next: async () => act(async () => poll()) };
}

const dialog = () => screen.getByRole('dialog');

const facts = (): Record<string, string> =>
  Object.fromEntries(
    [...dialog().querySelectorAll('dt')].map((dt) => [dt.textContent ?? '', dt.nextElementSibling?.textContent ?? '']),
  );

const subs = (label: string): string[] => {
  const dt = [...dialog().querySelectorAll('dt')].find((node) => node.textContent === label);
  return [...(dt?.parentElement?.querySelectorAll('dd') ?? [])].slice(1).map((dd) => dd.textContent ?? '');
};

const rowOf = (name: string) => screen.getByRole('radio', { name }).closest('label') as HTMLElement;

// The preset toggle is a radiogroup too, so route radios are read inside theirs.
const routeGroup = () => within(dialog()).getByRole('radiogroup', { name: 'Route' });

const pickedRow = () => within(routeGroup()).getByRole('radio', { checked: true }).closest('label') as HTMLElement;

const HOLD = /^Hold to (rebalance|clear debt|move)/;
const holdButton = () => screen.getByRole('button', { name: HOLD });

interface StartBody {
  route: string;
  costUsd: number;
}

function starts(): StartBody[] {
  const sent: StartBody[] = [];
  server.use(
    http.post('/api/rebalance', async ({ request }) => {
      sent.push((await request.json()) as StartBody);
      return HttpResponse.json(env({ id: rebalanceViews.accountADone.job.id }));
    }),
  );
  return sent;
}

function refuseStart(status: number, error: Record<string, unknown>): StartBody[] {
  const sent: StartBody[] = [];
  server.use(
    http.post('/api/rebalance', async ({ request }) => {
      sent.push((await request.json()) as StartBody);
      return HttpResponse.json({ ok: false, error }, { status });
    }),
  );
  return sent;
}

const PLAN_CHANGED_TEXT = 'The plan changed. Check the new route before you rebalance.';

const PLAN_CHANGED_ERROR = { category: 'validation', label: 'PLAN_CHANGED', message: PLAN_CHANGED_TEXT, retryable: true };

function Live({ holdMs }: { holdMs?: number }) {
  const view = useRebalance().data;
  return view ? <RebalanceModal view={view} onClose={() => undefined} holdMs={holdMs} /> : null;
}

function commands(answered: Promise<void> = Promise.resolve()): string[] {
  const sent: string[] = [];
  server.use(
    http.post('/api/rebalance/:id/:command', async ({ params }) => {
      sent.push(`${String(params.command)} ${String(params.id)}`);
      await answered;
      return HttpResponse.json(env(rebalanceViews.accountAHalted.job));
    }),
  );
  return sent;
}

function held(): { answer: () => void; answered: Promise<void> } {
  let answer: () => void = () => undefined;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  return { answer, answered };
}

const HALTED_ID = rebalanceViews.accountAHalted.job.id;

const line = (text: string) => screen.queryByText((_, el) => el?.tagName === 'P' && el.textContent === text);

const routeNames = () =>
  within(routeGroup()).getAllByRole('radio')
    .map((radio) => document.getElementById(radio.getAttribute('aria-labelledby') ?? '')?.textContent);

const innerItems = (): HTMLElement[] => {
  const items = within(dialog()).getAllByRole('listitem');
  const nested = items.filter((item) => item.parentElement?.closest('li'));
  return nested.length > 0 ? nested : items;
};

const stepTexts = () =>
  innerItems().map((row) =>
    [...row.children]
      .flatMap((el) => (el.children.length > 1 ? [...el.children] : [el]))
      .map((el) => el.textContent)
      .filter(Boolean),
  );

const moreSteps = () => screen.queryByRole('button', { name: 'Show steps' });

async function openSteps(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement[]> {
  const more = moreSteps();
  if (more) await user.click(more);
  return innerItems();
}

function Loaded() {
  const reads = [useTransfer().data, useAccount().data, usePositions().data];
  return reads.every(Boolean) ? <span>reads loaded</span> : null;
}

async function hoverCard(user: ReturnType<typeof userEvent.setup>, name: string | RegExp) {
  const [trigger] = await within(dialog()).findAllByRole('button', { name });
  const card = await waitFor(async () => {
    if (!screen.queryByRole('tooltip')) {
      await user.unhover(trigger);
      await user.hover(trigger);
    }
    return screen.getByRole('tooltip');
  });
  const shown = {
    text: card.textContent ?? '',
    terms: [...card.querySelectorAll('dt')].map((dt) => dt.textContent),
  };
  await user.unhover(trigger);
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  return shown;
}






function withMixCost(costUsd: number): RebalanceView {
  const view = rebalanceViews.twoBorrows;
  return { ...view, plans: plansOf({ ...view.plans.even, routes: { ...view.plans.even.routes, mix: { ...view.plans.even.routes.mix!, costUsd } } }) };
}

function withLoopTime(seconds: number): RebalanceView {
  const view = rebalanceViews.twoBorrows;
  const loop = { ...view.plans.even.routes.mix!, seconds, costUsd: 3.41 };
  return { ...view, plans: plansOf({ ...view.plans.even, recommended: 'loop', routes: { ...view.plans.even.routes, loop } }) };
}


const resumeButton = () => within(dialog()).getByRole('button', { name: /^Resum/ });

const abandonButton = () => within(dialog()).getByRole('button', { name: 'Hold to abandon' });

describe('RebalanceModal plan state', () => {
  beforeEach(() => {
    vi.setSystemTime(REBALANCE_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens in a modal that holds the options and locks the page behind it', async () => {
    show(rebalanceViews.twoBorrows);
    const modal = dialog();
    expect(modal).toHaveAttribute('aria-modal', 'true');
    expect(document.body.style.overflow).toBe('hidden');
    expect(within(modal).getByRole('radiogroup', { name: 'Route' })).toBeInTheDocument();
    expect(holdButton()).toBeInTheDocument();
  });

  it('opens with every route listed, the recommended one selected with its time and fee in the row', async () => {
    show(rebalanceViews.twoBorrows);
    expect(within(routeGroup()).getAllByRole('radio')).toHaveLength(2);
    expect(screen.getByRole('radio', { name: 'Spot loop + Convert' })).toBeChecked();
    expect(within(pickedRow()).getByText('Recommended')).toBeInTheDocument();
    expect(pickedRow()).toHaveTextContent('about 2 min');
    expect(pickedRow()).toHaveTextContent('Fee $0.46');
  });

  it.each([
    [30, 'about 30s'],
    [900, 'about 15 min'],
    [62520, 'about 17h 22m'],
  ])('the picked route row carries the fee and the %i second estimate', (seconds, time) => {
    show(withLoopTime(seconds));
    expect(pickedRow()).toHaveTextContent('Fee $3.41');
    expect(pickedRow()).toHaveTextContent(time);
  });

  it('says the route once: no summary line above the hold', () => {
    show(withLoopTime(62520));
    expect(within(dialog()).queryByText(/^Spot loop · Fee/)).toBeNull();
  });

  it('clicking the selected route row opens every route', async () => {
    const user = userEvent.setup();
    show(rebalanceViews.twoBorrows);
    await user.click(pickedRow());
    expect(within(routeGroup()).getAllByRole('radio')).toHaveLength(2);
    expect(screen.getByRole('radio', { name: 'Spot loop + Convert' })).toBeChecked();
  });

  it('opens every route inline in the same modal', async () => {
    show(rebalanceViews.twoBorrows);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(within(dialog()).getByRole('radiogroup', { name: 'Route' })).toBeInTheDocument();
    expect(within(routeGroup()).getAllByRole('radio').map((radio) => radio.getAttribute('value') ?? radio.id)).toHaveLength(2);
    expect(screen.getByRole('radio', { name: 'Spot loop + Convert' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Convert' })).toBeInTheDocument();
  });

  it('greys a hidden route and shows its reason in place of its time', async () => {
    show(rebalanceViews.hiddenRoute);
    const row = rowOf('Spot loop');
    expect(screen.getByRole('radio', { name: 'Spot loop' })).toBeDisabled();
    expect(row.textContent).toContain('Gate paused USDC transfers.');
    expect(row.textContent).not.toContain('about');
  });

  it('picking a route row keeps every route open and moves the selection, with no separate control', async () => {
    const user = userEvent.setup();
    show(rebalanceViews.twoBorrows);
    expect(screen.queryByRole('button', { name: 'Keep the recommended one' })).toBeNull();
    await user.click(screen.getByRole('radio', { name: 'Convert' }));
    expect(within(routeGroup()).getAllByRole('radio')).toHaveLength(2);
    expect(screen.getByRole('radio', { name: 'Convert' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Spot loop + Convert' })).not.toBeChecked();
    expect(screen.queryByRole('button', { name: 'Show all routes' })).toBeNull();
    await user.click(screen.getByRole('radio', { name: 'Spot loop + Convert' }));
    expect(within(routeGroup()).getAllByRole('radio')).toHaveLength(2);
    expect(pickedRow()).toHaveTextContent('Fee $0.46');
  });

  it('hides Show all routes when one route is on the wire, and its row opens nothing', async () => {
    const user = userEvent.setup();
    show(rebalanceViews.oneRouteOnly);
    expect(screen.queryByRole('button', { name: 'Show all routes' })).toBeNull();
    expect(screen.getByRole('radio', { name: 'Convert' })).toBeChecked();
    expect(pickedRow()).toHaveTextContent('Instant');
    expect(pickedRow()).toHaveTextContent('Fee $0.02');
    await user.click(pickedRow());
    expect(within(routeGroup()).getAllByRole('radio')).toHaveLength(1);
  });

  it('folds two steps behind Show steps, over one hold to confirm button', async () => {
    const user = userEvent.setup();
    show(rebalanceViews.twoBorrows);
    expect(within(dialog()).queryAllByRole('listitem')).toHaveLength(0);
    expect(moreSteps()).toBeInTheDocument();
    expect(await openSteps(user)).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: HOLD })).toHaveLength(1);
  });

  it('carries only what the decision needs, never the Debt or Interest paid facts', async () => {
    show(rebalanceViews.twoBorrows, { account: accountBodies.ethTwoVenues, positions: positionsBodies.ethTwoVenues });
    await screen.findByText('Pays back in');
    // "Debt" may label a row in the After box; the card's facts strip (a dl) never shows here.
    expect([...document.querySelectorAll('dt')].map((dt) => dt.textContent)).not.toContain('Debt');
    expect(screen.queryByText('Interest paid')).toBeNull();
    expect(screen.queryByText('Interest now')).toBeNull();
  });

  it('explains a round and why more than one in the step control hover', async () => {
    const user = userEvent.setup();
    show(rebalanceViews.twoBorrows);
    expect((await hoverCard(user, /^A round is one trip/)).text).toBe(
      'A round is one trip through Gate spot, capped by your free margin. Gate locks $48.80 of initial margin for your debt. Each round repays some of it, so the next round is bigger.',
    );
  });

  it('replaces the hold with Refresh route when the picked route moves money differently', async () => {
    const plan = rebalanceViews.twoBorrows.plans.even;
    const mix = plan.routes.mix!;
    const elsewhere: RebalanceView = {
      ...rebalanceViews.twoBorrows,
      plans: plansOf({ ...plan, routes: { ...plan.routes, mix: { ...mix, steps: mix.steps.map((step) => ({ ...step, to: 'HYPERLIQUID' as const })) } } }),
    };
    const user = userEvent.setup();
    const { next } = showPolled([rebalanceViews.twoBorrows, elsewhere]);
    expect(holdButton()).toBeEnabled();
    await next();
    expect(screen.queryByRole('button', { name: HOLD })).toBeNull();
    expect(screen.getByRole('button', { name: 'Refresh route' })).toHaveClass('w-full');
    await user.click(screen.getByRole('button', { name: 'Refresh route' }));
    expect(holdButton()).toBeEnabled();
  });

  it('replaces the hold with Refresh route when the plan went stale on a cost change', async () => {
    const user = userEvent.setup();
    const { next } = showPolled([rebalanceViews.twoBorrows, withMixCost(4.12)]);
    expect(pickedRow()).toHaveTextContent('Fee $0.46');
    expect(holdButton()).toBeEnabled();
    await next();
    expect(pickedRow()).toHaveTextContent('Fee $4.12');
    expect(screen.queryByRole('button', { name: HOLD })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Refresh route' }));
    expect(holdButton()).toBeEnabled();
  });

  it('keeps the hold, the picked route and the row order when a poll only re-ranks the routes', async () => {
    // A poll every few seconds re-ranked two close routes and swapped the
    // hold for Refresh route before the trader could pick.
    const view = rebalanceViews.twoBorrows;
    const { next } = showPolled([view, { ...view, plans: plansOf({ ...view.plans.even, recommended: 'convert' }) }]);
    const order = () => within(routeGroup()).getAllByRole('radio').map((r) => r.getAttribute('aria-labelledby') && document.getElementById(r.getAttribute('aria-labelledby')!)?.textContent);
    const before = order();
    const picked = screen.getAllByRole('radio').find((r) => (r as HTMLInputElement).checked);
    await next();
    expect(holdButton()).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Refresh route' })).toBeNull();
    expect(screen.getAllByRole('radio').find((r) => (r as HTMLInputElement).checked)).toBe(picked);
    expect(order()).toEqual(before);
  });

  it('a fee that rose inside the server band, under a dollar and 5%, keeps the hold live', async () => {
    const { next } = showPolled([rebalanceViews.twoBorrows, withMixCost(1.4)]);
    await next();
    expect(pickedRow()).toHaveTextContent('Fee $1.40');
    expect(holdButton()).toBeEnabled();
  });

  it('a fee that rose by more than a dollar is a new plan', async () => {
    const { next } = showPolled([rebalanceViews.twoBorrows, withMixCost(1.47)]);
    await next();
    expect(pickedRow()).toHaveTextContent('Fee $1.47');
    expect(screen.queryByRole('button', { name: HOLD })).toBeNull();
    expect(screen.getByRole('button', { name: 'Refresh route' })).toBeInTheDocument();
  });

  it('a fee that fell keeps the hold live', async () => {
    const { next } = showPolled([rebalanceViews.twoBorrows, withMixCost(0.1)]);
    await next();
    expect(pickedRow()).toHaveTextContent('Fee $0.10');
    expect(holdButton()).toBeEnabled();
  });

  it('a cost change under one cent keeps the hold live', async () => {
    const { next } = showPolled([rebalanceViews.twoBorrows, withMixCost(0.463)]);
    await next();
    expect(pickedRow()).toHaveTextContent('Fee $0.46');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(holdButton()).toBeEnabled();
  });

  it('hold waits for a moving transfer or a running deal', async () => {
    show(rebalanceViews.twoBorrows, { transfer: transferViews.moving });
    expect(await within(dialog()).findByText('Transfer running')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Hold to/ })).toBeNull();
    cleanup();

    show(rebalanceViews.twoBorrows, { transfer: transferViews.lockDeal });
    expect(await within(dialog()).findByText('Deal running')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Hold to/ })).toBeNull();
  });
});

describe('RebalanceModal run states', () => {
  beforeEach(() => {
    vi.setSystemTime(REBALANCE_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a move whose last round is past its usual time reads Longer than usual, never about 0s', async () => {
    const running = rebalanceViews.accountARunning;
    const steps = running.job!.steps.map((step) => (step.round !== null && step.round < 5 ? { ...step, status: 'done' as const } : step.round === 5 ? { ...step, status: 'running' as const, startedAt: REBALANCE_NOW - 3 * 3_600_000 } : step));
    const last = steps.findIndex((step) => step.round === 5);
    show({ ...running, job: { ...running.job!, createdAt: REBALANCE_NOW - 3 * 3_600_000, steps, stepIndex: last } });
    expect(facts()['Time left']).toBe('Longer than usual');
  });

  it('shows the running state: route, round, time left, progress, wallets and the money on the way', async () => {
    show(rebalanceViews.accountARunning);
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(facts()).toEqual({ Route: 'Spot loop', Round: '3 of 5', 'Time left': 'about 6 min' });
    expect(subs('Time left')).toEqual(['4m 58s passed']);
    expect(screen.getByRole('progressbar')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Now' })).toBeNull();
    expect(dialog().textContent).toContain('Move 36.58 USDC to the CrossEx Hyperliquid wallet');
  });

  it('says the running job keeps going after the modal closes', async () => {
    const { onClose } = show(rebalanceViews.accountARunning);
    expect(
      within(dialog()).getByText('Started 4m 58s ago. You can close this. The move keeps going.'),
    ).toBeInTheDocument();
    // The run's state sits on the title line.
    expect(within(dialog()).getByText('Running')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows a halted state: the reason, where the money is, then Resume and Abandon', async () => {
    show(rebalanceViews.accountAHalted);
    expect(screen.getByText('Stopped')).toBeInTheDocument();
    expect(screen.getByRole('alert').textContent).toBe(
      'Stopped in round 3 of 5.Gate paused transfers into the CrossEx Hyperliquid wallet.',
    );
    expect(screen.queryByRole('group', { name: 'Where your money is' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Hold to abandon' })).toBeEnabled();
    expect(within(dialog()).getByText('Abandon leaves the 36.58 USDC in Gate spot.')).toBeInTheDocument();
  });

  it('says the key cannot read Spot and shows no zero for an unknown balance', async () => {
    show(rebalanceViews.accountAHalted, { transfer: transferViews.noSpot });
    expect(await screen.findByText('Set Spot Trading to Read Only to see Gate spot balances.')).toBeInTheDocument();
    const note = within(dialog()).getByText('Abandon leaves the 36.58 USDC in Gate spot. This key cannot read Gate spot.');
    expect(note).toBeInTheDocument();
    expect(dialog().textContent).not.toMatch(/\$0\.00/);
  });

  it('flips to the finished state while open, and does not close itself', async () => {
    const running = rebalanceViews.accountARunning.job;
    const done: RebalanceView = {
      ...rebalanceViews.accountARunning,
      job: {
        ...running,
        status: 'done',
        inTransit: null,
        totalCostUsd: 0.25,
        steps: running.steps.map(
          (step): RebalanceStep =>
            step.status === 'done'
              ? step
              : { ...step, status: 'done', qty: step.arrives ?? step.planned, doneAt: running.updatedAt },
        ),
      },
    };
    const { onClose, next } = showPolled([rebalanceViews.accountARunning, done]);
    expect(screen.getByText('Running')).toBeInTheDocument();
    await next();
    expect(screen.getAllByText('Done')[0]).toBeInTheDocument();
    expect(screen.getByText('Moved $175.63')).toBeInTheDocument();
    expect(facts()).toEqual({ Route: 'Spot loop', Took: '4m 18s', 'Total cost': '$0.25 (est. $0.26)' });
    expect(screen.queryByRole('group', { name: 'Now' })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    // A Move cash run moves no position: its confirmation has Done only.
    expect(within(dialog()).getByRole('button', { name: 'Done' })).toBeInTheDocument();
    expect(within(dialog()).queryByRole('button', { name: 'View position' })).toBeNull();
  });

  it('a move started from the form that opened on Realize uPnL shows its run', async () => {
    expect(rebalanceViews.ownerAccount.fullPlan?.needsRealize).toBe(true);
    const { next } = showPolled([rebalanceViews.ownerAccount, { ...rebalanceViews.ownerAccount, job: rebalanceViews.accountARunning.job }]);
    expect(screen.queryByRole('progressbar')).toBeNull();
    await next();
    expect(screen.getByRole('progressbar')).toBeInTheDocument();
    expect(facts().Route).toBe('Spot loop');
  });

  const doneWith = (edit: (b: RebalanceBucket) => RebalanceBucket, leftUsd: number) => {
    const running = rebalanceViews.accountARunning;
    const job = running.job!;
    expect(job.steps.every((step) => step.to === 'HYPERLIQUID')).toBe(true);
    const steps = job.steps.map((step): RebalanceStep => (step.status === 'done' ? step : { ...step, status: 'done', qty: step.arrives ?? step.planned, doneAt: job.updatedAt }));
    return showPolled([running, { ...running, buckets: running.buckets.map(edit), job: { ...job, goal: 'repay', status: 'done', inTransit: null, steps, leftUsd } }]);
  };
  const hlBorrow = (borrow: number) => (b: RebalanceBucket): RebalanceBucket =>
    b.coin === 'USDC' && b.venue === 'HYPERLIQUID' ? { ...b, borrow, ratePerYear: 0.1, interestPerDayUsd: (Math.max(0, borrow - 10_000) * 0.1) / 365 } : b;

  it('a done move that could not move all of its plan says how much was not moved and what the receiving wallet still pays a day', async () => {
    const { next } = doneWith(hlBorrow(60_000), 8.01);
    await next();
    expect(screen.getByText('Moved $175.63 of $175.88')).toBeInTheDocument();
    expect(facts()['Not moved']).toBe('$8.01 · $0.0022 a day');
  });

  it('a done move whose leftover sits inside the free Hyperliquid borrow shows no daily cost', async () => {
    const { next } = doneWith(hlBorrow(9_000), 8.01);
    await next();
    expect(facts()['Not moved']).toBe('$8.01');
  });

  it('a done move shows the real cost it paid beside the estimate held', async () => {
    const running = rebalanceViews.accountARunning;
    const job = running.job!;
    const steps = job.steps.map((step): RebalanceStep => (step.status === 'done' ? step : { ...step, status: 'done', qty: step.arrives ?? step.planned, doneAt: job.updatedAt }));
    const { next } = showPolled([running, { ...running, job: { ...job, status: 'done', inTransit: null, steps, totalCostUsd: 0.12, costUsd: 0.26 } }]);
    await next();
    expect(facts()['Total cost']).toBe('$0.12 (est. $0.26)');
  });

  it('a done move with no real cost on file shows no cost row', async () => {
    const running = rebalanceViews.accountARunning;
    const job = running.job!;
    const steps = job.steps.map((step): RebalanceStep => (step.status === 'done' ? step : { ...step, status: 'done', qty: step.arrives ?? step.planned, doneAt: job.updatedAt }));
    const { next } = showPolled([running, { ...running, job: { ...job, status: 'done', inTransit: null, steps, totalCostUsd: null, costUsd: 0.26 } }]);
    await next();
    expect(facts()['Total cost']).toBeUndefined();
  });

  it('a done move says how much USDC is left in USDC · Gate', async () => {
    const { next } = doneWith((b) => (b.coin === 'USDC' && b.venue === 'GATE' ? { ...b, cash: 400 } : b), 400);
    await next();
    expect(screen.getByText(/USDC is in USDC · Gate\. It counts as margin/)).toHaveTextContent('400');
  });

  it('a done move with nothing left out shows no Not moved line', async () => {
    const running = rebalanceViews.accountARunning;
    const job = running.job!;
    const steps = job.steps.map((step): RebalanceStep => (step.status === 'done' ? step : { ...step, status: 'done', qty: step.arrives ?? step.planned, doneAt: job.updatedAt }));
    const { next } = showPolled([running, { ...running, job: { ...job, status: 'done', inTransit: null, steps, leftUsd: 0.5 } }]);
    await next();
    expect(screen.getByText('Moved $175.63')).toBeInTheDocument();
    expect(facts()['Not moved']).toBeUndefined();
  });
});

const USDT_WAY = { from: 'HYPERLIQUID', to: 'CROSSEX' } as const;
const USDC_WAY = { from: 'CROSSEX', to: 'HYPERLIQUID' } as const;

const landedStep = (
  name: string,
  qty: number,
  round: number | null,
  way: Pick<RebalanceStep, 'from' | 'to'>,
): RebalanceStep => ({ ...rebalanceViews.accountADone.job.steps[1], ...way, name, qty, round, planned: qty });

const doneJob = (route: RouteName, amount: number, costUsd: number, steps: RebalanceStep[]): RebalanceJob => ({
  ...rebalanceViews.accountADone.job,
  route,
  amount,
  costUsd,
  steps,
  stepIndex: steps.length - 1,
});

const TOWARD_USDT_MIX = doneJob('mix', 1745.44, 3.5, [
  landedStep('From Hyperliquid', 744.44, 1, USDT_WAY),
  landedStep('To Gate', 744.44, 1, USDT_WAY),
  landedStep('Sell USDC', 700, 1, USDT_WAY),
  landedStep('Sell USDC', 44.44, 1, USDT_WAY),
  landedStep('Sell USDC', 120, null, USDT_WAY),
  landedStep('Convert', 998, null, USDT_WAY),
]);

const FULL_50 = doneJob('loop', 50, 0.1, [
  landedStep('Buy USDC', 50, 1, USDC_WAY),
  landedStep('To spot', 50, 1, USDC_WAY),
  landedStep('To Hyperliquid', 49.95, 1, USDC_WAY),
]);

const SHORT_50 = doneJob('loop', 50, 0.1, [
  landedStep('Buy USDC', 30.02, 1, USDC_WAY),
  landedStep('To spot', 30.02, 1, USDC_WAY),
  landedStep('To Hyperliquid', 29.97, 1, USDC_WAY),
  landedStep('Buy USDC', 0, 2, USDC_WAY),
  landedStep('To spot', 0, 2, USDC_WAY),
  landedStep('To Hyperliquid', 0, 2, USDC_WAY),
]);

const SHORT_6M = doneJob('loop', 6_000_000, 3_000, [
  landedStep('From Hyperliquid', 5_999_999, 1, USDT_WAY),
  landedStep('To Gate', 5_999_999, 1, USDT_WAY),
  landedStep('Sell USDC', 1_103_426.61, 1, USDT_WAY),
]);

const QUOTE_6M = doneJob('convert', 6_000_000, 12_000, [
  landedStep('Sell USDC', 250_000, null, USDC_WAY),
  ...Array.from({ length: 12 }, () => landedStep('Convert', 498_500, null, USDC_WAY)),
]);

const QUOTE_6M_FRACTIONS = doneJob('convert', 6_000_000, 12_000, [
  ...Array.from({ length: 12 }, () => landedStep('Convert', 498_500.009, null, USDC_WAY)),
]);

const HELD_SHORT_6M = doneJob('loop', 4_896_572.39, 1_000, [
  landedStep('From Hyperliquid', 4_896_572.39, 1, USDT_WAY),
  { ...landedStep('To Gate', 4_896_572.39, 1, USDT_WAY), cashBefore: 2_937_943.43 },
  landedStep('Sell USDC', 2_937_943.43, 1, USDT_WAY),
  landedStep('Sell USDC', 2_937_943.43, 1, USDT_WAY),
]);

const HELD_SHORT_50 = doneJob('loop', 50, 1.1, [
  landedStep('From Hyperliquid', 50, 1, USDT_WAY),
  { ...landedStep('To Gate', 50, 1, USDT_WAY), cashBefore: 30 },
  landedStep('Sell USDC', 60, 1, USDT_WAY),
]);

const HELD_FULL = doneJob('loop', 1245.44, 2.5, [
  landedStep('From Hyperliquid', 744.44, 1, USDT_WAY),
  { ...landedStep('To Gate', 744.44, 1, USDT_WAY), cashBefore: 120.5 },
  landedStep('Sell USDC', 700, 1, USDT_WAY),
  landedStep('Sell USDC', 164.94, 1, USDT_WAY),
  landedStep('From Hyperliquid', 499, 2, USDT_WAY),
  { ...landedStep('To Gate', 499, 2, USDT_WAY), cashBefore: 0 },
  landedStep('Sell USDC', 499, 2, USDT_WAY),
]);

const HELD_FULL_6M = doneJob('loop', 4_896_573.39, 1_500, [
  landedStep('From Hyperliquid', 4_896_572.39, 1, USDT_WAY),
  { ...landedStep('To Gate', 4_896_572.39, 1, USDT_WAY), cashBefore: 2_937_943.43 },
  landedStep('Sell USDC', 7_834_515.82, 1, USDT_WAY),
]);

const HELD_LEGACY_50 = doneJob('loop', 50, 1.1, [
  landedStep('From Hyperliquid', 50, 1, USDT_WAY),
  landedStep('To Gate', 50, 1, USDT_WAY),
  landedStep('Sell USDC', 60, 1, USDT_WAY),
]);

const SELL_ONLY = doneJob('loop', 50, 0.1, [landedStep('Sell USDC', 49.9, 1, USDT_WAY)]);

describe('RebalanceModal is it worth it', () => {
  it('no borrow keeps the outline hold with its plain label, never anyway', () => {
    show(rebalanceViews.accountB);
    const hold = screen.getByRole('button', { name: HOLD });
    expect(hold.className).toContain('bg-transparent');
    expect(screen.queryByText(/anyway/)).toBeNull();
  });
});

describe('RebalanceModal moved amount', () => {
  async function finish(job: RebalanceJob) {
    const view = rebalanceViews.accountADone;
    const { next } = showPolled([{ ...view, job: { ...job, status: 'running' } }, { ...view, job }]);
    await next();
  }

  it.each([
    ['a Convert after an inserted Sell', 'Done', '$175.58', rebalanceViews.accountADone.job],
    ['the balancedDone fixture', 'Done', '$477.24', rebalanceViews.balancedDone.job],
    ['the mixDone fixture', 'Done', '$10,839.23', rebalanceViews.mixDone.job],
    ['the lighterConvertDone fixture', 'Done', '$498.00', rebalanceViews.lighterConvertDone.job],
    ['a toward-USDT loop, then a Convert after an inserted Sell', 'Done', '$1,742.44', TOWARD_USDT_MIX],
    ['$50 that all landed', 'Done', '$49.95', FULL_50],
    ['$50 that moved 29.97', 'Done', '$29.97', SHORT_50],
    ['$6M with a round of 4,896,572.39 unsold', 'Done', '$1,103,426.61', SHORT_6M],
    ['$6M Convert in 12 chunks of 500,000, each quoted 0.3% under spot', 'Done', '$5,982,000.00', QUOTE_6M],
    ['$6M Convert in 12 chunks that each landed 498,500.009, added before rounding', 'Done', '$5,982,000.10', QUOTE_6M_FRACTIONS],
    ['the short Account A fixture', 'Done', '$105.56', rebalanceViews.accountADoneShort.job],
    ['$6M round that sold held cash and left 1,958,628.96', 'Done', '$2,937,943.43', HELD_SHORT_6M],
    ['$50 round that sold held cash and left 20', 'Done', '$30.00', HELD_SHORT_50],
    ['a toward-USDT loop whose Sells cover held cash', 'Done', '$1,243.44', HELD_FULL],
    ['$6M round whose Sells cover held cash', 'Done', '$4,896,572.39', HELD_FULL_6M],
    ['a 1.6.1 round with no held cash on record', 'Done', '$50.00', HELD_LEGACY_50],
    ['a round Sell with no To Gate', 'Done', '$49.90', SELL_ONLY],
  ])('%s: chip %s, Moved %s', async (_, chip, moved, job) => {
    await finish(job);
    // "Balanced" is the green chip, "Done" is not. The tone token is `grass`
    // (the house green) — the chip no longer spells it `emerald`.
    expect(screen.getAllByText(chip).length).toBeGreaterThan(0);
    expect(screen.queryByText('Balanced')).toBeNull();
    expect(screen.getByText(`Moved ${moved}`)).toBeInTheDocument();
  });
});

describe('RebalanceModal money controls', () => {
  it('hold sends the picked route', async () => {
    const user = userEvent.setup();
    const sent = starts();
    show(rebalanceViews.exampleD, { holdMs: 50 });
    await user.click(screen.getByRole('radio', { name: 'Convert' }));
    expect(within(dialog()).getByText('Convert')).toBeInTheDocument();
    fireEvent.pointerDown(holdButton());
    await waitFor(() => expect(sent).toEqual([{ kind: 'move', goal: 'even', route: 'convert', costUsd: rebalanceViews.exampleD.plans.even.routes.convert.costUsd }]));
  });

  it('the hold sends the cost of the route on screen', async () => {
    const sent = starts();
    show(withMixCost(4.12), { holdMs: 50 });
    expect(pickedRow()).toHaveTextContent('Fee $4.12');
    fireEvent.pointerDown(holdButton());
    await waitFor(() => expect(sent).toEqual([{ kind: 'move', goal: 'even', route: 'mix', costUsd: 4.12 }]));
  });

  it('a plan-changed refusal swaps the hold for Refresh route, so it cannot be sent twice', async () => {
    const sent = refuseStart(409, PLAN_CHANGED_ERROR);
    show(rebalanceViews.twoBorrows, { holdMs: 50 });
    fireEvent.pointerDown(holdButton());
    // The refusal makes the quote stale, which now swaps the hold out for
    // Refresh route — so a second submit is impossible, rather than merely
    // disabled. The guard itself (setAccepted(null)) is unchanged.
    expect(await screen.findByRole('button', { name: 'Refresh route' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: HOLD })).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(sent).toHaveLength(1);
  });

  it('after a plan-changed refusal, the new plan loads and Refresh route holds at its cost', async () => {
    const user = userEvent.setup();
    const shownCost = rebalanceViews.twoBorrows.plans.even.routes.mix!.costUsd;
    const sent: StartBody[] = [];
    let refused = false;
    serve({});
    server.use(
      http.get('/api/rebalance', () => HttpResponse.json(env(refused ? withMixCost(4.12) : rebalanceViews.twoBorrows))),
      http.post('/api/rebalance', async ({ request }) => {
        sent.push((await request.json()) as StartBody);
        if (refused) return HttpResponse.json(env({ id: rebalanceViews.accountADone.job.id }));
        refused = true;
        return HttpResponse.json({ ok: false, error: PLAN_CHANGED_ERROR }, { status: 409 });
      }),
    );
    renderWithClient(<Live holdMs={50} />);
    const group = await within(await screen.findByRole('dialog')).findByRole('radiogroup', { name: 'Route' });
    expect(within(group).getByRole('radio', { checked: true })).toBeInTheDocument();
    expect(pickedRow()).toHaveTextContent('Fee $0.46');
    fireEvent.pointerDown(holdButton());
    await waitFor(() => expect(pickedRow()).toHaveTextContent('Fee $4.12'));
    expect(screen.queryByRole('button', { name: HOLD })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Refresh route' }));
    expect(screen.queryByRole('button', { name: 'Refresh route' })).toBeNull();
    expect(holdButton()).toBeEnabled();
    fireEvent.pointerDown(holdButton());
    await waitFor(() =>
      expect(sent).toEqual([
        { kind: 'move', goal: 'even', route: 'mix', costUsd: shownCost },
        { kind: 'move', goal: 'even', route: 'mix', costUsd: 4.12 },
      ]),
    );
  });

  it('any other refusal shows its message and no plan-changed state', async () => {
    refuseStart(409, { category: 'validation', message: 'Rebalance waits until the transfer ends.', retryable: true });
    show(rebalanceViews.twoBorrows, { holdMs: 50 });
    fireEvent.pointerDown(holdButton());
    expect((await screen.findByRole('alert')).textContent).toBe('Rebalance waits until the transfer ends.');
    expect(screen.queryByRole('button', { name: 'Use the new plan' })).toBeNull();
    expect(screen.queryByText(PLAN_CHANGED_TEXT)).toBeNull();
    await waitFor(() => expect(holdButton()).toBeEnabled());
  });

  it('clicking a blocked row picks nothing', async () => {
    const user = userEvent.setup();
    const sent = starts();
    show(rebalanceViews.accountABlocked, { holdMs: 50 });
    await user.click(within(rowOf('Spot loop')).getByText('Spot loop'));
    expect(screen.getByRole('radio', { name: 'Spot loop' })).not.toBeChecked();
    expect(screen.getByRole('radio', { name: 'Convert' })).toBeChecked();
    fireEvent.pointerDown(holdButton());
    await waitFor(() => expect(sent).toEqual([{ kind: 'move', goal: 'even', route: 'convert', costUsd: rebalanceViews.accountABlocked.plans.even.routes.convert.costUsd }]));
  });

  it('blocked row is disabled and shows its reason', async () => {
    show(rebalanceViews.accountABlocked);
    expect(screen.getByRole('radio', { name: 'Spot loop' })).toBeDisabled();
    expect(rowOf('Spot loop')).toHaveTextContent('Gate paused USDC transfers.');
    expect(rowOf('Spot loop')).not.toHaveTextContent('5 rounds');
  });

  it('next run opens on recommended', async () => {
    const user = userEvent.setup();
    const sent = starts();
    const { next } = showPolled([rebalanceViews.accountA, rebalanceViews.accountADone], { holdMs: 50 });
    await user.click(screen.getByRole('radio', { name: 'Convert' }));
    fireEvent.pointerDown(holdButton());
    await waitFor(() => expect(sent).toEqual([{ kind: 'move', goal: 'even', route: 'convert', costUsd: rebalanceViews.accountA.plans.even.routes.convert.costUsd }]));
    await next();
    expect((await screen.findAllByText('Done'))[0]).toBeInTheDocument();
    expect(facts().Route).toBe('Convert');
    cleanup();

    show(rebalanceViews.accountA);
    expect(within(routeGroup()).getAllByRole('radio')).toHaveLength(2);
    expect(screen.getByRole('radio', { name: 'Spot loop' })).toBeChecked();
    expect(within(dialog()).getByText('Recommended')).toBeInTheDocument();
  });

  it('refused hold shows the server message', async () => {
    refuseStart(409, { category: 'validation', message: 'Already even.', retryable: false });
    show(rebalanceViews.accountA, { holdMs: 50 });
    fireEvent.pointerDown(holdButton());
    expect((await screen.findByRole('alert')).textContent).toBe('Already even.');
    expect(within(dialog()).getByText('Spot loop')).toBeInTheDocument();
    await waitFor(() => expect(holdButton()).toBeEnabled());
  });

  it("a start error toast carries Gate's hint", async () => {
    refuseStart(401, {
      category: 'auth',
      message: 'Gate refused the API key.',
      hint: 'Check it in Settings.',
      retryable: false,
    });
    show(rebalanceViews.accountA, { holdMs: 50 });
    fireEvent.pointerDown(holdButton());
    expect((await screen.findByRole('alert')).textContent).toBe('Gate refused the API key. Check it in Settings.');
  });
});

describe('RebalanceModal stopped controls', () => {
  beforeEach(() => {
    vi.setSystemTime(REBALANCE_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('no stop while running', async () => {
    show(rebalanceViews.accountARunning);
    expect(facts().Round).toBe('3 of 5');
    expect(within(dialog()).queryByRole('button', { name: /^(Stop|Cancel|Abandon|Resume)$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: HOLD })).toBeNull();
  });

  it('halted buttons', async () => {
    show(rebalanceViews.accountAHalted);
    const resume = within(dialog()).getAllByRole('button', { name: 'Resume' });
    const abandon = within(dialog()).getAllByRole('button', { name: 'Hold to abandon' });
    expect(resume.map((el) => el.tagName)).toEqual(['BUTTON']);
    expect(abandon.map((el) => el.tagName)).toEqual(['BUTTON']);
    expect(screen.queryByRole('button', { name: HOLD })).toBeNull();
  });

  it('clicking the Resume text sends resume', async () => {
    const user = userEvent.setup();
    const sent = commands();
    show(rebalanceViews.accountAHalted);
    await user.click(within(resumeButton()).getByText('Resume'));
    await waitFor(() => expect(sent).toEqual([`resume ${HALTED_ID}`]));
  });

  it('resume reads Resuming while it runs', async () => {
    const user = userEvent.setup();
    const { answer, answered } = held();
    commands(answered);
    show(rebalanceViews.accountAHalted);
    const resume = resumeButton();
    await user.click(resume);
    await waitFor(() => expect(resume).toHaveAccessibleName('Resuming'));
    expect(resume.textContent).toBe('Resuming');
    answer();
    await waitFor(() => expect(resume).toHaveAccessibleName('Resume'));
  });

  it('buttons off while a command is pending', async () => {
    const user = userEvent.setup();
    const { answer, answered } = held();
    const sent = commands(answered);
    show(rebalanceViews.accountAHalted);
    const resume = resumeButton();
    const abandon = abandonButton();
    await user.click(resume);
    await waitFor(() => expect(resume).toBeDisabled());
    expect(abandon).toBeDisabled();
    await waitFor(() => expect(sent).toEqual([`resume ${HALTED_ID}`]));
    await user.click(abandon);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toEqual([`resume ${HALTED_ID}`]);
    answer();
    await waitFor(() => expect(resume).toBeEnabled());
    expect(abandon).toBeEnabled();
  });

  it('halted buttons press from the keyboard', async () => {
    const user = userEvent.setup();
    const sent = commands();
    show(rebalanceViews.accountAHalted);
    for (const name of ['Resume']) {
      const button = within(dialog()).getByRole('button', { name });
      await waitFor(() => expect(button).toBeEnabled());
      button.focus();
      await user.keyboard('{Enter}');
      await waitFor(() => expect(sent).toContain(`${name.toLowerCase()} ${HALTED_ID}`));
    }
  });

});

describe('RebalanceModal where the money is', () => {
  beforeEach(() => {
    vi.setSystemTime(REBALANCE_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('halted with the money inside CrossEx', async () => {
    show(rebalanceViews.haltedInside);
    expect(screen.getByRole('alert').textContent).toBe(
      'Stopped in round 3 of 5.The app restarted during the run. Nothing failed. Press Resume.',
    );
    expect(screen.queryByRole('group', { name: 'Where your money is' })).toBeNull();
    expect(within(dialog()).getByText('End the rebalance for good. Funds stay where they are.')).toBeInTheDocument();
  });

  it('halted toward USDT on the way', async () => {
    const running = rebalanceViews.exampleERunning;
    show({
      ...running,
      job: {
        ...running.job,
        status: 'halted',
        haltReason: 'The app restarted during the run. Nothing failed. Press Resume.',
        inTransit: { coin: 'USDC', qty: 745.44, at: 'MOVING' },
      },
    });
    expect(within(dialog()).getByText('Abandon leaves 745.44 USDC in transit. It is not margin until it lands.')).toBeInTheDocument();
  });

  it('after abandon line', async () => {
    const user = userEvent.setup();
    const { onTransfer } = show(rebalanceViews.accountAAbandoned, { transfer: transferViews.noSpot });
    await waitFor(() => expect(line('The last rebalance left 36.58 USDC in Gate spot.')).toBeInTheDocument());
    await user.click(within(dialog()).getByRole('button', { name: 'Transfer' }));
    expect(onTransfer).toHaveBeenCalledWith('USDC', 'CROSSEX_HYPERLIQUID');
  });

  it('abandoned with money moving to Gate spot keeps the leftover line', async () => {
    const user = userEvent.setup();
    const running = rebalanceViews.exampleERunning;
    const moving = { coin: 'USDC', qty: 745.44, at: 'MOVING' } as const;
    const { onTransfer } = show(
      { ...running, job: { ...running.job, status: 'abandoned', inTransit: moving } },
      { transfer: transferViews.noSpot },
    );
    await waitFor(() => expect(line('The last rebalance left 745.44 USDC in Gate spot.')).toBeInTheDocument());
    await user.click(within(dialog()).getByRole('button', { name: 'Transfer' }));
    expect(onTransfer).toHaveBeenCalledWith('USDC', 'CROSSEX_GATE');
    cleanup();

    const intoCrossex = rebalanceViews.exampleEAbandoned;
    serve({ transfer: transferViews.noSpot });
    renderWithClient(
      <>
        <RebalanceModal
          view={{ ...intoCrossex, job: { ...intoCrossex.job, inTransit: { ...moving, qty: 744.44 } } }}
          onClose={vi.fn()}
        />
        <Loaded />
      </>,
    );
    await screen.findByText('reads loaded');
    expect(intoCrossex.job.steps[intoCrossex.job.stepIndex].name).toBe('To Gate');
    expect(screen.queryByText(/The last rebalance left/)).toBeNull();
  });

  it('money a stopped move to Lighter left in Gate spot goes to the Lighter wallet', async () => {
    const user = userEvent.setup();
    const { onTransfer } = show(rebalanceViews.lighterAcrossAbandoned, { transfer: transferViews.noSpot });
    await waitFor(() => expect(line('The last rebalance left 499.00 USDC in Gate spot.')).toBeInTheDocument());
    await user.click(within(dialog()).getByRole('button', { name: 'Transfer' }));
    expect(onTransfer).toHaveBeenCalledWith('USDC', 'CROSSEX_LIGHTER');
  });

  it('a two-half Convert that stopped, then finished, reads as one Convert', async () => {
    const done = rebalanceViews.lighterConvertDone;
    const halted: RebalanceView = {
      ...rebalanceViews.lighterAcross,
      job: {
        ...done.job,
        status: 'halted',
        stepIndex: 1,
        haltReason: 'Convert quote was more than 0.3% under the Gate spot price.',
        steps: [done.job.steps[0], { ...done.job.steps[1], qty: null, status: 'pending', startedAt: null, doneAt: null }],
      },
    };
    const { next } = showPolled([halted, done]);
    expect(screen.getByRole('alert').textContent).toBe('Stopped at Convert.Convert quote was more than 0.3% under the Gate spot price.');
    await next();
    expect(screen.getAllByText('Done')[0]).toBeInTheDocument();
    expect(screen.getByText('Moved $498.00')).toBeInTheDocument();
    expect(facts()).toEqual({ Route: 'Convert', Took: '2s', 'Total cost': '$2.00 (est. $2.00)' });
    await openSteps(userEvent.setup());
    const rows = within(dialog()).getAllByRole('listitem');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain(
      'Convert 500.00 USDC from the CrossEx Hyperliquid wallet to the CrossEx Lighter wallet',
    );
  });
});

describe('RebalanceModal route and step content', () => {
  beforeEach(() => {
    vi.setSystemTime(REBALANCE_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('D lists its route rows, recommended first', async () => {
    show(rebalanceViews.exampleD);
    expect(routeNames()).toEqual(['Spot loop + Convert', 'Convert']);
  });

  it('D recommended is picked', async () => {
    show(rebalanceViews.exampleD);
    expect(within(dialog()).getByText('Spot loop + Convert')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Spot loop + Convert' })).toBeChecked();
  });

  it('D tag on mix only', async () => {
    show(rebalanceViews.exampleD);
    const tags = within(dialog()).getAllByText('Recommended');
    expect(tags).toHaveLength(1);
    expect(rowOf('Spot loop + Convert')).toContainElement(tags[0]);
  });

  it('A two route rows', async () => {
    show(rebalanceViews.accountA);
    expect(routeNames()).toEqual(['Spot loop', 'Convert']);
  });

  it('A tag on spot loop', async () => {
    show(rebalanceViews.accountA);
    const tags = within(dialog()).getAllByText('Recommended');
    expect(tags).toHaveLength(1);
    expect(rowOf('Spot loop')).toContainElement(tags[0]);
  });

  it('D mix row text', async () => {
    show(rebalanceViews.exampleD);
    expect(rowOf('Spot loop + Convert')).toHaveTextContent('about 13 min');
    expect(rowOf('Spot loop + Convert').textContent).not.toMatch(/\d+ rounds?/);
    expect(rowOf('Spot loop + Convert')).toHaveTextContent('$15.68');
  });

  it('E mix row text', async () => {
    show(rebalanceViews.exampleE);
    expect(rowOf('Spot loop + Convert')).toHaveTextContent('about 6.5 min');
    expect(rowOf('Spot loop + Convert')).toHaveTextContent('$2.04');
  });

  it('clicking anywhere in a route row picks it and keeps every route open', async () => {
    const user = userEvent.setup();
    show(rebalanceViews.exampleD);
    await user.click(within(rowOf('Convert')).getByText('Convert'));
    expect(screen.getByRole('radio', { name: 'Convert' })).toBeChecked();
    expect(within(routeGroup()).getAllByRole('radio')).toHaveLength(2);
    await user.click(within(rowOf('Spot loop + Convert')).getByText('Recommended'));
    expect(screen.getByRole('radio', { name: 'Spot loop + Convert' })).toBeChecked();
    await user.click(within(rowOf('Convert')).getByText('Instant'));
    expect(screen.getByRole('radio', { name: 'Convert' })).toBeChecked();
    await user.click(within(rowOf('Spot loop + Convert')).getByText('about 13 min'));
    expect(screen.getByRole('radio', { name: 'Spot loop + Convert' })).toBeChecked();
    expect(within(routeGroup()).getAllByRole('radio')).toHaveLength(2);
  });

  it('five steps fold behind Show steps, which opens all five, and Hide steps folds again', async () => {
    const user = userEvent.setup();
    show(rebalanceViews.accountA);
    expect(within(dialog()).queryAllByRole('listitem')).toHaveLength(0);
    expect(moreSteps()).toBeInTheDocument();
    expect(await openSteps(user)).toHaveLength(5);
    await user.click(screen.getByRole('button', { name: 'Hide steps' }));
    expect(within(dialog()).queryAllByRole('listitem')).toHaveLength(0);
  });

  it('round 4 text', async () => {
    const user = userEvent.setup();
    show(rebalanceViews.accountA);
    const row = (await openSteps(user))[3];
    expect(within(row).getByText('Buy 23.77 USDC, move 44.71 USDC to the CrossEx Hyperliquid wallet')).toBeInTheDocument();
  });

  it('a planned step row carries no arrives or borrow line', async () => {
    const user = userEvent.setup();
    show(rebalanceViews.accountA);
    await openSteps(user);
    expect(within(dialog()).queryByText(/arrives|debt left|borrow paid/)).toBeNull();
  });

  it('a done job row carries no arrives line', async () => {
    const user = userEvent.setup();
    const job = rebalanceViews.balancedDone.job;
    const running: RebalanceView = {
      ...rebalanceViews.accountB,
      job: {
        ...job,
        status: 'running',
        steps: job.steps.map((step, index): RebalanceStep => {
          if (index === 2) return { ...step, qty: null, status: 'running', doneAt: null };
          return step;
        }),
      },
    };
    const { next } = showPolled([running, { ...rebalanceViews.accountB, job }]);
    await next();
    expect(screen.getAllByText('Done')[0]).toBeInTheDocument();
    const [row] = await openSteps(user);
    expect(within(row).queryByText(/arrives/)).toBeNull();
  });

  it('running mix at the Convert row', async () => {
    const user = userEvent.setup();
    const job = rebalanceViews.exampleDRunningConvert.job;
    show({
      ...rebalanceViews.exampleDRunningConvert,
      job: {
        ...job,
        stepIndex: 17,
        steps: job.steps.map((step, index): RebalanceStep => {
          if (index === 17) return { ...step, qty: null, status: 'running', doneAt: null };
          if (index === 18) return { ...step, status: 'pending', startedAt: null };
          return step;
        }),
      },
    });
    let rows = await openSteps(user);
    expect(rows).toHaveLength(7);
    expect(within(rows[6]).getByText('Instant')).toBeInTheDocument();
    expect(facts().Round).toBe('6 of 6');
    cleanup();

    show(rebalanceViews.exampleDRunningConvert);
    expect(facts().Route).toBe('Spot loop + Convert');
    expect(facts()).not.toHaveProperty('Round');
    rows = await openSteps(user);
    expect(rows[6]).toHaveAttribute('aria-current', 'step');
    expect(within(rows[6]).getByText('Convert 7,521.59 USDT to USDC in the CrossEx Hyperliquid wallet')).toBeInTheDocument();
  });

  it('running round shows its leg', async () => {
    const user = userEvent.setup();
    show(rebalanceViews.accountARunning);
    const rows = await openSteps(user);
    expect(within(rows[2]).getByText('Gate spot to the CrossEx Hyperliquid wallet')).toBeInTheDocument();
    expect(within(rows[3]).queryByText(/arrives/)).toBeNull();
  });

  it('each step names the wallet it moves to', async () => {
    const user = userEvent.setup();
    show(rebalanceViews.lighterSplit);
    await openSteps(user);
    expect(stepTexts()).toEqual([
      ['1', 'Buy 249.83 USDC, move it to the CrossEx Hyperliquid wallet', 'about 2 min'],
      ['2', 'Convert 250.29 USDT to USDC in the CrossEx Lighter wallet', 'Instant'],
    ]);
    await user.click(screen.getByRole('radio', { name: 'Spot loop' }));
    expect(stepTexts()).toEqual([
      ['1', 'Buy 249.63 USDC, move it to the CrossEx Hyperliquid wallet', 'about 2 min'],
      ['2', 'Buy 250.61 USDC, move it to the CrossEx Lighter wallet', 'about 4 min'],
    ]);
  });

  it('a running move from Hyperliquid to Lighter shows one round with its leg and time', async () => {
    const user = userEvent.setup();
    show(rebalanceViews.lighterAcrossRunning);
    expect(facts()).toMatchObject({ Route: 'Spot loop', Round: '1 of 1' });
    expect(subs('Time left')).toEqual(['6m 40s passed']);
    await openSteps(user);
    expect(stepTexts()).toEqual([
      [
        'Move 500.00 USDC from the CrossEx Hyperliquid wallet to the CrossEx Lighter wallet',
        'Gate spot to the CrossEx Lighter wallet',
        '6m 40s of about 10 min',
      ],
    ]);
  });
});

describe('RebalanceModal hovers and facts', () => {
  it('lists the recommended route first, then the rest by cost, with no rounds text', async () => {
    const view = rebalanceViews.accountA;
    show({ ...view, plans: plansOf({ ...view.plans.even, recommended: 'convert' }) });
    expect(routeNames()).toEqual(['Convert', 'Spot loop']);
    expect(dialog().textContent).not.toMatch(/\d+ rounds?/);
  });

  it('ranks the rows below Recommended by fee plus time, as the recommendation does', async () => {
    // Loop $20 over 4 h scores about $74 against Convert's $40 instant: by fee
    // alone Loop sits above Convert, by fee plus time it sits below.
    const view = rebalanceViews.twoBorrows;
    const routes = view.plans.even.routes;
    const mix = { ...routes.mix!, costUsd: 5, seconds: 600 };
    const loop = { ...routes.mix!, costUsd: 20, seconds: 4 * 3600 };
    const convert = { ...routes.convert!, costUsd: 40, seconds: 0 };
    show({ ...view, plans: plansOf({ ...view.plans.even, recommended: 'mix', routes: { mix, loop, convert } }) });
    expect(routeNames().slice(1)).toEqual(['Convert', 'Spot loop']);
  });

  it('the step control names the margin the borrow holds', async () => {
    const user = userEvent.setup();
    show(rebalanceViews.exampleD);
    expect((await hoverCard(user, /^A round is one trip/)).text).toContain('Gate locks $1,922.48 of initial margin for your debt.');
  });

  it('recommended hover', async () => {
    const user = userEvent.setup();
    show(rebalanceViews.exampleD);
    expect((await hoverCard(user, 'Recommended')).text).toBe('Best balance of fee and time: a longer route has to save more, and each extra hour counts for more than the last.');
    expect((await hoverCard(user, 'Recommended')).text).toBe('Best balance of fee and time: a longer route has to save more, and each extra hour counts for more than the last.');
  });

  it('blocked reason has no hover', async () => {
    show(rebalanceViews.accountABlocked);
    const reason = within(dialog()).getByText('Gate paused USDC transfers.');
    expect(reason.closest('[role="button"]')).toBeNull();
    expect(reason.closest('.border-dotted')).toBeNull();
  });

  it('every term in the modal has its hover', async () => {
    const user = userEvent.setup();
    const check = async (terms: [string, string][]) => {
      for (const [name, text] of terms) expect((await hoverCard(user, name)).text).toContain(text);
    };

    show(rebalanceViews.accountA, { transfer: transferViews.accountB });
    await within(dialog()).findByRole('button', { name: 'Transfer' });
    await check([
      ['Recommended', 'Best balance of fee and time: a longer route has to save more, and each extra hour counts for more than the last.'],
      ['Gate spot', 'Not margin.'],
    ]);
    await check([
      [
        'Spot loop',
        'Buy USDC in CrossEx, move it through Gate spot into the CrossEx Hyperliquid wallet. Gate has no direct transfer between CrossEx wallets. Repeats in rounds.',
      ],
      ['Convert', 'Instant swap between your CrossEx USDT and USDC wallets. 0.2% fee.'],
    ]);
    cleanup();

    show(rebalanceViews.exampleD);
    await check([
      ['Spot loop + Convert', 'Spot loop for up to 6 rounds, then Convert the rest.'],
    ]);
  }, 60_000);

  it('hovers for a move into two wallets', async () => {
    const user = userEvent.setup();
    show(rebalanceViews.lighterSplit);
    expect((await hoverCard(user, 'Spot loop')).text).toBe(
      'Buy USDC in CrossEx, move it through Gate spot into the CrossEx Hyperliquid wallet and the CrossEx Lighter wallet. Gate has no direct transfer between CrossEx wallets. Repeats in rounds.',
    );
  });

  it('hovers for a move from Hyperliquid to Lighter', async () => {
    const user = userEvent.setup();
    show(rebalanceViews.lighterAcross);
    expect((await hoverCard(user, 'Spot loop')).text).toBe(
      'Move USDC from the CrossEx Hyperliquid wallet through Gate spot into the CrossEx Lighter wallet. Gate has no direct transfer between CrossEx wallets. Repeats in rounds.',
    );
    expect((await hoverCard(user, 'Convert')).text).toBe(
      'Instant swap between your CrossEx USDT and USDC wallets. 0.2% fee. USDC between Hyperliquid and Lighter swaps twice, through USDT.',
    );
  });










});

describe('RebalanceModal Gate spot lines', () => {
  it('one spot line per coin', async () => {
    const user = userEvent.setup();
    const { onTransfer } = show(rebalanceViews.accountB, { transfer: transferViews.spotBoth });
    await waitFor(() => expect(within(dialog()).getAllByRole('button', { name: 'Transfer' })).toHaveLength(2));
    const lines = [...dialog().querySelectorAll('p')]
      .map((p) => p.textContent)
      .filter((text) => text?.startsWith('Gate spot has'));
    expect(lines).toEqual([
      'Gate spot has 318.42 USDT. Move it in to use it.',
      'Gate spot has 25.00 USDC. Move it in to use it.',
    ]);
    await user.click(within(dialog()).getAllByRole('button', { name: 'Transfer' })[1]);
    expect(onTransfer).toHaveBeenCalledWith('USDC', 'CROSSEX_HYPERLIQUID');
  });

  it('spot money line', async () => {
    const user = userEvent.setup();
    const { onTransfer } = show(rebalanceViews.accountB, { transfer: transferViews.accountB });
    await waitFor(() => expect(line('Gate spot has 318.42 USDT. Move it in to use it.')).toBeInTheDocument());
    await user.click(within(dialog()).getByRole('button', { name: 'Transfer' }));
    expect(onTransfer).toHaveBeenCalledWith('USDT', 'CROSSEX');
  });

  it('the spot money line sits above the pinned hold, so nothing scrolls under it', async () => {
    show(rebalanceViews.accountB, { transfer: transferViews.accountB });
    await waitFor(() => expect(line('Gate spot has 318.42 USDT. Move it in to use it.')).toBeInTheDocument());
    const spot = line('Gate spot has 318.42 USDT. Move it in to use it.') as HTMLElement;
    const hold = within(dialog()).getByRole('button', { name: /^Hold to/ });
    expect(spot.compareDocumentPosition(hold) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('no spot line under 1', async () => {
    serve({ transfer: transferViews.spotDust });
    renderWithClient(
      <>
        <RebalanceModal view={rebalanceViews.accountB} onClose={vi.fn()} />
        <Loaded />
      </>,
    );
    await screen.findByText('reads loaded');
    expect(within(dialog()).queryByRole('button', { name: 'Transfer' })).toBeNull();
    expect(within(dialog()).queryByText(/Gate spot has/)).toBeNull();
  });
});

// No legs, one borrow: the state the Rebalance card used to answer with
// "Nothing to rebalance" while the interest line above it kept counting.
const EXAMPLE_C = rebalanceViews.exampleC;
const NO_LEGS_BORROW: RebalanceView = {
  buckets: rebased(EXAMPLE_C.buckets, {
    'USDT/CROSSEX': { cash: -22.18, upnl: 0, equity: -22.18, borrow: 22.18, imHeldUsd: 4.44, mmHeldUsd: 2.22, interestPerDayUsd: 0.04, ratePerYear: 0.06 },
  }),
  plans: {
    even: { ...EXAMPLE_C.plans.repay, goal: { kind: 'even' }, noLegs: true },
    repay: {
      ...EXAMPLE_C.plans.even,
      goal: { kind: 'repay' },
      noLegs: true,
      targets: [
        { coin: 'USDT', venue: 'CROSSEX', equity: 0 },
        { coin: 'USDC', venue: 'HYPERLIQUID', equity: 203.64 },
      ],
    },
    custom: null,
  },
  job: null,
};

describe('RebalanceModal presets and custom amount', () => {
  const presets = () => within(dialog()).getByRole('radiogroup', { name: 'Preset' });

  it('opens on Clear debt when the card leads with it, with Balance positions off and every label worded for it', () => {
    show(NO_LEGS_BORROW);
    expect(within(presets()).getByRole('radio', { name: /^Clear debt/ })).toBeChecked();
    const even = within(presets()).getByRole('radio', { name: 'Balance positions' });
    expect(even).toBeDisabled();
    expect(even).toHaveAttribute('title', 'No open positions');
    expect(screen.getByRole('button', { name: 'Hold to move' })).toBeInTheDocument();
    expect(within(dialog()).queryByText('Position share')).toBeNull();
  });

  it('stuck by margin with legs: the dialog names the cause the card names, never a short wallet', () => {
    // The even split is off and nothing moves, but the wallets are not
    // short: what would move is margin for open positions. The card says
    // so; the preset hover and the body must not say "$203.64 more than the
    // wallet holds." (audit 2026-09-24).
    show({
      ...rebalanceViews.balancedNoJob,
      plans: plansOf({ ...rebalanceViews.balancedNoJob.plans.even, shortOfEven: 203.64 }),
    });
    const even = within(presets()).getByRole('radio', { name: 'Balance positions' });
    expect(even).toBeDisabled();
    expect(even).toHaveAttribute('title', 'Equity unbalanced but no available cash to move.');
    expect(within(dialog()).queryByText(/more than the wallet holds/)).toBeNull();
    expect(within(dialog()).queryByText(/\$203\.64/)).toBeNull();
  });

  it('with legs, opens on Balance positions', () => {
    show(rebalanceViews.twoBorrows);
    expect(within(presets()).getByRole('radio', { name: 'Balance positions' })).toBeChecked();
    expect(within(presets()).getByRole('radio', { name: /^Clear debt/ })).toBeDisabled();
    expect(holdButton()).toBeInTheDocument();
  });

  it('Custom amount turns the line into fields seeded from the preset, prices the move, and the hold sends it', async () => {
    const user = userEvent.setup();
    const view = NO_LEGS_BORROW;
    const custom = { ...view.plans.repay, goal: { kind: 'custom' as const, from: 'HYPERLIQUID' as const, to: 'CROSSEX' as const, amount: 50 } };
    server.use(
      http.get('/api/rebalance', ({ request }) => {
        const url = new URL(request.url);
        return HttpResponse.json(env(url.searchParams.get('from') ? { ...view, plans: { ...view.plans, custom } } : view));
      }),
    );
    const sent = starts();
    show(view, { holdMs: 50 });
    await user.click(screen.getByRole('radio', { name: 'Custom amount' }));
    expect(within(presets()).getByRole('radio', { checked: true })).toHaveAccessibleName('Custom amount');
    expect(screen.getByRole('textbox', { name: 'Amount' })).toHaveValue('22.18');
    expect(screen.getByRole('button', { name: 'From' })).toHaveTextContent('USDC · Hyperliquid');
    expect(screen.getByRole('button', { name: 'To' })).toHaveTextContent('USDT · CrossEx');
    await user.clear(screen.getByRole('textbox', { name: 'Amount' }));
    await user.type(screen.getByRole('textbox', { name: 'Amount' }), '50');
    const hold = await screen.findByRole('button', { name: /^Hold to move/ }, { timeout: 3000 });
    expect(within(dialog()).queryByText('Position share')).toBeNull();
    fireEvent.pointerDown(hold);
    await waitFor(() =>
      expect(sent).toEqual([{ kind: 'move', goal: 'custom', route: 'convert', costUsd: 0.04, from: 'HYPERLIQUID', to: 'CROSSEX', amount: 50 }]),
    );
  });

  it('a Clear debt press records the cash the screen shows leaving', async () => {
    const events: { button: string; shown: { key: string; value: number | null }[] }[] = [];
    starts();
    serve({});
    server.use(
      http.post('/api/sharing/events', async ({ request }) => {
        events.push((await request.json()) as (typeof events)[number]);
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const view = NO_LEGS_BORROW;
    renderWithClient(<RebalanceModal view={view} onClose={vi.fn()} holdMs={50} />, { sharingOn: true });
    const hold = await screen.findByRole('button', { name: /^Hold to move/ });
    await waitFor(() => expect(hold).toBeEnabled());
    fireEvent.pointerDown(hold);
    await waitFor(() => expect(events).toHaveLength(1));
    const amount = events[0]!.shown.find((row) => row.key === 'amount')!.value;
    const route = view.plans.repay.routes.convert!;
    const cashOf = (rows: { coin: string; venue: string; cash: number }[]) => rows.find((w) => w.coin === 'USDC' && w.venue === 'HYPERLIQUID')!.cash;
    expect(events[0]!.button).toBe('clear-debt');
    expect(amount).toBeGreaterThan(0);
    expect(amount).toBeCloseTo(cashOf(view.buckets) - cashOf(route.after), 6);
  });

  it('a second edit takes its own quote: the hold waits while it is priced, then returns, never Refresh route', async () => {
    const user = userEvent.setup();
    const view = NO_LEGS_BORROW;
    // Echo the amount asked for, so each edit brings back a different quote.
    server.use(
      http.get('/api/rebalance', ({ request }) => {
        const amount = Number(new URL(request.url).searchParams.get('amount'));
        if (!amount) return HttpResponse.json(env(view));
        const custom = { ...view.plans.repay, goal: { kind: 'custom' as const, from: 'HYPERLIQUID' as const, to: 'CROSSEX' as const, amount } };
        return HttpResponse.json(env({ ...view, plans: { ...view.plans, custom } }));
      }),
    );
    const sent = starts();
    show(view, { holdMs: 50 });
    await user.click(screen.getByRole('radio', { name: 'Custom amount' }));
    await user.clear(screen.getByRole('textbox', { name: 'Amount' }));
    await user.type(screen.getByRole('textbox', { name: 'Amount' }), '50');
    await waitFor(() => expect(screen.getByRole('button', { name: /^Hold to move/ })).toBeEnabled(), { timeout: 3000 });
    await user.clear(screen.getByRole('textbox', { name: 'Amount' }));
    await user.type(screen.getByRole('textbox', { name: 'Amount' }), '60');
    // The last quote stays on screen, but it was priced for 50: the hold
    // waits rather than send it, and says why.
    expect(screen.getByRole('button', { name: 'Refreshing…' })).toBeDisabled();
    await waitFor(() => expect(screen.getByRole('button', { name: /^Hold to move/ })).toBeEnabled(), { timeout: 3000 });
    expect(screen.queryByRole('button', { name: 'Refresh route' })).toBeNull();
    expect(screen.queryByText('Refreshing…')).toBeNull();
    fireEvent.pointerDown(screen.getByRole('button', { name: /^Hold to move/ }));
    await waitFor(() => expect(sent).toEqual([expect.objectContaining({ goal: 'custom', amount: 60 })]));
  });

  it('a custom quote that moves under the dialog while it polls still asks for Refresh route', async () => {
    const user = userEvent.setup();
    const view = NO_LEGS_BORROW;
    let costUsd = 0.04;
    server.use(
      http.get('/api/rebalance', ({ request }) => {
        const amount = Number(new URL(request.url).searchParams.get('amount'));
        if (!amount) return HttpResponse.json(env(view));
        const repay = view.plans.repay;
        const custom = {
          ...repay,
          goal: { kind: 'custom' as const, from: 'HYPERLIQUID' as const, to: 'CROSSEX' as const, amount },
          routes: { ...repay.routes, convert: { ...repay.routes.convert, costUsd } },
        };
        return HttpResponse.json(env({ ...view, plans: { ...view.plans, custom } }));
      }),
    );
    show(view, { holdMs: 50 });
    await user.click(screen.getByRole('radio', { name: 'Custom amount' }));
    await user.clear(screen.getByRole('textbox', { name: 'Amount' }));
    await user.type(screen.getByRole('textbox', { name: 'Amount' }), '50');
    await waitFor(() => expect(screen.getByRole('button', { name: /^Hold to move/ })).toBeEnabled(), { timeout: 3000 });
    costUsd = 9;
    // Quotes poll every 10 s.
    expect(await screen.findByRole('button', { name: 'Refresh route' }, { timeout: 12_000 })).toBeInTheDocument();
  }, 20_000);

  it('an empty custom amount asks for one, and Use a preset goes back', async () => {
    const user = userEvent.setup();
    show(NO_LEGS_BORROW);
    await user.click(screen.getByRole('radio', { name: 'Custom amount' }));
    await user.clear(screen.getByRole('textbox', { name: 'Amount' }));
    expect(await screen.findByText('Type an amount to move.', {}, { timeout: 2000 })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Hold to/ })).toBeNull();
    await user.click(screen.getByRole('radio', { name: /^Clear debt/ }));
    expect(within(presets()).getByRole('radio', { name: /^Clear debt/ })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Hold to move' })).toBeInTheDocument();
  });

  it('a running or finished job names its goal', async () => {
    const running = rebalanceViews.accountARunning;
    show({ ...running, job: { ...running.job, goal: 'repay' } });
    expect(screen.getByText('Move cash · Clear debt')).toBeInTheDocument();
    cleanup();
    const done = rebalanceViews.convertDone;
    show({ ...done, job: { ...done.job, goal: 'custom' } });
  });
});

function customPlans(plans: Record<number, RebalanceView['plans']['custom']>) {
  const view = rebalanceViews.ownerBook;
  server.use(
    http.get('/api/rebalance', ({ request }) => {
      const amount = Number(new URL(request.url).searchParams.get('amount'));
      const custom = plans[amount] ?? null;
      return HttpResponse.json(env(custom ? { ...view, plans: { ...view.plans, custom } } : view));
    }),
  );
}

async function typeCustom(user: ReturnType<typeof userEvent.setup>, amount: string) {
  await user.clear(screen.getByRole('textbox', { name: 'Amount' }));
  await user.type(screen.getByRole('textbox', { name: 'Amount' }), amount);
}

describe('RebalanceModal close and reopen, before the hold', () => {

  it('days line is the After card last row: Pays back in, then the days in the After column', () => {
    show(rebalanceViews.ownerBook);
    const last = screen.getByRole('table').lastElementChild as HTMLElement;
    expect(last.getAttribute('role')).toBe('row');
    expect(last.className).toContain('border-t');
    expect(within(last).getByRole('rowheader').textContent).toBe('Pays back in');
    const cell = within(last).getByRole('cell');
    expect(cell.dataset.column).toBe('after');
    expect(cell.textContent).toBe('21 days');
  });

  it('above the most shows the amber line, and above the most disables the hold', async () => {
    const user = userEvent.setup();
    const custom = rebalanceViews.ownerBook.plans.custom!;
    customPlans({ 50000: { ...custom, goal: { kind: 'custom', from: 'HYPERLIQUID', to: 'CROSSEX', amount: 50000 } } });
    show(rebalanceViews.ownerBook);
    await user.click(screen.getByRole('radio', { name: 'Custom amount' }));
    await typeCustom(user, '50000');
    expect(await screen.findByText('Up to 3,140.00 USDC from this wallet.', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Hold to move/ })).toBeDisabled();
    expect(screen.queryByText('Total cost')).toBeNull();
  });

  it('the cap line keeps cents and never rounds above the cap', async () => {
    const user = userEvent.setup();
    const custom = rebalanceViews.ownerBook.plans.custom!;
    customPlans({ 3140.9: { ...custom, goal: { kind: 'custom', from: 'HYPERLIQUID', to: 'CROSSEX', amount: 3140.9 }, customMaxUsd: 3140.678 } });
    show(rebalanceViews.ownerBook);
    await user.click(screen.getByRole('radio', { name: 'Custom amount' }));
    await typeCustom(user, '3140.9');
    expect(await screen.findByText('Up to 3,140.67 USDC from this wallet.', {}, { timeout: 3000 })).toBeInTheDocument();
  });

  it('above the most on a $6,000,000 book names the whole 10,500,000 cap', async () => {
    const user = userEvent.setup();
    const custom = whaleRebalanceViews.realizeWhale.plans.custom!;
    customPlans({ 12000000: { ...custom, goal: { kind: 'custom', from: 'HYPERLIQUID', to: 'CROSSEX', amount: 12000000 } } });
    show(whaleRebalanceViews.realizeWhale);
    await user.click(screen.getByRole('radio', { name: 'Custom amount' }));
    await typeCustom(user, '12000000');
    expect(await screen.findByText('Up to 10,500,000.00 USDC from this wallet.', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Hold to move/ })).toBeDisabled();
  });

});

function showOn(view: RebalanceView, tab?: RebalanceTab) {
  serve({});
  renderWithClient(<RebalanceModal view={view} tab={tab} onClose={vi.fn()} />);
}

/** Past the method pick, into realizing first's step 1. */
const startSteps = () => fireEvent.click(screen.getByRole('button', { name: /^Start: realize uPnL/ }));
function showSteps(view: RebalanceView, tab?: RebalanceTab) {
  showOn(view, tab);
  startSteps();
}

/** A clearing method in the form's Method list, by the start of its name. */
const methodRadio = (name: string) => within(screen.getByRole('radiogroup', { name: 'Method' })).getByRole('radio', { name: new RegExp(`^${name}`) });
const showAllMethods = () => {
  const more = screen.queryByRole('button', { name: 'Show all options' });
  if (more) fireEvent.click(more);
};
const showFewerMethods = () => fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
const methodNames = () =>
  within(screen.getByRole('radiogroup', { name: 'Method' }))
    .getAllByRole('radio')
    .map((radio) => radio.textContent!.match(/^(Realize uPnL, then )?(Spot loop \+ Convert|Spot loop|Convert)/)![0]);
/** Six ways to clear it: Spot loop blocked on the cash alone, Realize then Spot loop recommended. */
const manyWays = (best: RouteName = 'loop'): RebalanceView => {
  const base = rebalanceViews.recommendedRealize;
  const { convert } = base.plans.repay.routes;
  const loop = { ...convert, available: false, reason: 'Gate paused USDC transfers.' };
  const repay = { ...base.plans.repay, routes: { loop, mix: convert, convert } };
  const each = (costUsd: number) => ({ costUsd, debtLeftUsd: 0, days: 3 });
  return { ...base, plans: { ...base.plans, repay }, fullPlan: { ...base.fullPlan!, route: best, routes: { loop: each(21), mix: each(23), convert: each(24) } } };
};
const heading = () => within(dialog()).getByRole('heading');
const boxOf = (label: string) => screen.getByText(label, { selector: 'span' }).closest('.card') as HTMLElement;
const owner = rebalanceViews.ownerAccount;
const amountPresets = () => within(screen.getByRole('radiogroup', { name: 'Amount presets' })).getAllByRole('radio');
const pastBookOf = (o: SliceOption | null): SliceOption | null => o && { ...o, pastBook: true };

function Opener({ tab }: { tab?: RebalanceTab }) {
  const open = useRebalanceOpener();
  return <button type="button" onClick={() => open(tab ? { tab } : undefined)}>open</button>;
}

describe('RebalanceModal flow', () => {
  it('no tabs: the goal, then every way to clear the debt, titled by the goal; no Delever among them', () => {
    showOn(owner);
    expect(heading()).toHaveTextContent('Clear debt');
    showAllMethods();
    const methods = within(screen.getByRole('radiogroup', { name: 'Method' })).getAllByRole('radio');
    expect(methods.map((m) => m.textContent?.match(/^(Convert|Realize uPnL, then Convert)/)?.[0])).toEqual(['Realize uPnL, then Convert', 'Convert']);
    expect(within(dialog()).queryByRole('radio', { name: /^Delever/ })).toBeNull();
    // The route is picked here: no second Route list.
    expect(screen.queryByRole('radiogroup', { name: 'Route' })).toBeNull();
  });

  it('each way says whether it clears the debt and what it costs', () => {
    showOn(owner);
    showAllMethods();
    const realize = methodRadio('Realize uPnL, then Convert');
    expect(realize).toHaveTextContent(owner.fullPlan!.clearsBorrow ? 'Clears debt' : /Clears part|Blocked/);
    // The cost, then the same cost read as days of the debt's interest.
    expect(realize).toHaveTextContent(new RegExp(`${fmtUsd(owner.fullPlan!.routes!.convert!.costUsd).replace(/[$.]/g, '\\$&')}(\\d+ days?|less than a day) of interest$`));
    expect(methodRadio('Convert')).toHaveTextContent(/(Clears debt|Clears \d+%)\$[\d,.]+(\d+ days?|less than a day) of interest$/);
  });

  it('the plan run reads the same days of interest as the card', () => {
    showOn(owner);
    const days = owner.fullPlan!.days!;
    expect(methodRadio('Realize uPnL, then Convert')).toHaveTextContent(new RegExp(`${days} days of interest$`));
  });

  it('when one way gains, every way shows its sign, and the gain reads no days of interest', () => {
    const full = owner.fullPlan!;
    showOn({ ...owner, fullPlan: { ...full, routes: { ...full.routes, convert: { ...full.routes!.convert!, costUsd: -10.11, days: 0 } } } });
    showAllMethods();
    expect(methodRadio('Realize uPnL, then Convert')).toHaveTextContent(/\+\$10\.11est\. gain$/);
    expect(methodRadio('Convert')).toHaveTextContent(/−\$[\d,.]+(\d+ days?|less than a day) of interest$/);
  });

  it('a refused realize says why in the row, under its name', () => {
    showOn(extraRebalanceViews.refusedNoFeeRate);
    const realize = methodRadio('Realize uPnL, then Convert');
    expect(realize).toBeDisabled();
    expect(realize).toHaveTextContent('fee rate not loaded');
    expect(realize).not.toHaveAttribute('title');
  });

  it('arrow keys move the pick between the ways that can run, with one tab stop', async () => {
    const user = userEvent.setup();
    showOn(owner);
    showAllMethods();
    const radios = within(screen.getByRole('radiogroup', { name: 'Method' })).getAllByRole('radio');
    const live = radios.filter((r) => !(r as HTMLButtonElement).disabled);
    expect(live.length).toBeGreaterThan(1);
    const checked = live.find((r) => r.getAttribute('aria-checked') === 'true')!;
    expect(radios.filter((r) => r.tabIndex === 0)).toEqual([checked]);
    checked.focus();
    await user.keyboard('{ArrowDown}');
    const next = live[(live.indexOf(checked) + 1) % live.length];
    expect(next).toHaveAttribute('aria-checked', 'true');
    expect(next).toHaveFocus();
    expect(radios.filter((r) => r.tabIndex === 0)).toEqual([next]);
    await user.keyboard('{ArrowUp}');
    expect(checked).toHaveAttribute('aria-checked', 'true');
    expect(checked).toHaveFocus();
  });

  it('realizing first, when the cash alone clears it, shows greyed out as unnecessary', () => {
    showOn(rebalanceViews.recommendedCashOnly);
    showAllMethods();
    const realize = methodRadio('Realize uPnL, then Convert');
    expect(realize).toBeDisabled();
    // Why it is off is said in the row, not in a hover.
    expect(realize).toHaveTextContent('Not needed: cash clears it');
    expect(realize).not.toHaveAttribute('title');
    expect(methodRadio('Convert')).toHaveAttribute('aria-checked', 'true');
  });

  it('the method list opens with every way, the recommended one first; Show fewer keeps it alone', () => {
    showOn(manyWays());
    expect(methodNames()).toHaveLength(6);
    expect(methodNames()[0]).toBe('Realize uPnL, then Spot loop');
    expect(methodRadio('Realize uPnL, then Spot loop(?! \\+)')).toHaveTextContent('Recommended');
    expect(screen.getByRole('button', { name: 'Show fewer' })).toHaveAttribute('aria-expanded', 'true');
    showFewerMethods();
    expect(methodNames()).toEqual(['Realize uPnL, then Spot loop']);
  });

  it('all options: the recommended way, then the ways that can run, then the greyed ones; a poll moves no row', async () => {
    const { next } = showPolled([manyWays(), manyWays('mix')]);
    showAllMethods();
    const order = ['Realize uPnL, then Spot loop', 'Spot loop + Convert', 'Convert', 'Realize uPnL, then Spot loop + Convert', 'Realize uPnL, then Convert', 'Spot loop'];
    expect(methodNames()).toEqual(order);
    expect(methodRadio('Spot loop(?! \\+)')).toBeDisabled();
    await next();
    await waitFor(() => expect(methodRadio('Realize uPnL, then Spot loop \\+ Convert')).toHaveTextContent('Recommended'));
    expect(methodNames()).toEqual(order);
    expect(screen.getByRole('button', { name: 'Show fewer' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('a picked way stays in the closed list, and the arrow keys walk only the rows shown', async () => {
    const user = userEvent.setup();
    showOn(manyWays());
    showFewerMethods();
    methodRadio('Realize uPnL, then Spot loop').focus();
    await user.keyboard('{ArrowDown}');
    expect(methodRadio('Realize uPnL, then Spot loop')).toHaveAttribute('aria-checked', 'true');
    showAllMethods();
    await user.click(methodRadio('Convert'));
    await user.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(methodNames()).toEqual(['Realize uPnL, then Spot loop', 'Convert']);
    expect(methodRadio('Convert')).toHaveAttribute('aria-checked', 'true');
    methodRadio('Convert').focus();
    await user.keyboard('{ArrowDown}');
    expect(methodNames()).toEqual(['Realize uPnL, then Spot loop']);
    expect(methodRadio('Realize uPnL, then Spot loop')).toHaveFocus();
  });

  it('with no way to recommend, every row shows with its reason and no button', () => {
    const base = manyWays();
    const off = { ...base.plans.repay.routes.convert, available: false, reason: 'Gate paused USDC transfers.' };
    const repay = { ...base.plans.repay, routes: { loop: off, mix: null, convert: off }, recommended: null };
    showOn({ ...base, plans: { ...base.plans, repay }, fullPlan: { ...base.fullPlan!, refused: { reason: 'no-margin', bp: null } } });
    expect(methodNames()).toEqual(['Spot loop', 'Convert', 'Realize uPnL, then Spot loop', 'Realize uPnL, then Spot loop + Convert', 'Realize uPnL, then Convert']);
    expect(methodRadio('Convert')).toHaveTextContent('Gate paused USDC transfers.');
    expect(screen.queryByRole('button', { name: /Show all options|Show fewer/ })).toBeNull();
  });

  it('cash short and no profit: the Realize row says there is no profit, not that the cash clears it', () => {
    for (const realize of [rebalanceViews.cashShort.realize, null]) {
      showOn({ ...rebalanceViews.cashShort, realize });
      showAllMethods();
      const row = methodRadio('Realize uPnL, then Convert');
      expect(row).toBeDisabled();
      expect(row).toHaveTextContent('No profit to realize');
      expect(row).not.toHaveTextContent('Not needed');
      expect(methodRadio('Convert')).toHaveAttribute('aria-checked', 'true');
      cleanup();
    }
  });

  it('cash short with profit the plan does not realize: the Realize row claims neither', () => {
    const realize = rebalanceViews.recommendedRealize.realize;
    for (const fullPlan of [rebalanceViews.cashShort.fullPlan, null]) {
      showOn({ ...rebalanceViews.cashShort, realize, fullPlan });
      showAllMethods();
      const row = methodRadio('Realize uPnL, then Convert');
      expect(row).toBeDisabled();
      expect(row).toHaveTextContent('Not in this plan');
      expect(row).not.toHaveTextContent(/No profit|Not needed/);
      cleanup();
    }
  });

  it('an abandoned delever with a boros gap opens on its run, as the Delever dialog, with the close hold', async () => {
    showOn(extraRebalanceViews.deleverAbandonedGap);
    expect(heading()).toHaveTextContent('Delever');
    expect(within(dialog()).queryByRole('radiogroup', { name: 'Method' })).toBeNull();
    expect(await screen.findByText(/^Boros [\d.,]+ YU has no perp behind it$/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Hold to close [\d.,]+ YU on Boros/ })).toBeInTheDocument();
  });

  it('an abandoned delever with the boros gap closed opens on the form and locks nothing', async () => {
    const view = extraRebalanceViews.deleverAbandonedGap;
    showOn({ ...view, job: { ...view.job!, borosGapYu: 0 } });
    expect(heading()).not.toHaveTextContent('Delever');
    expect(screen.queryByText('New deals and transfers wait until it ends.')).toBeNull();
  });

  it('a running job titles the dialog by what it does, not by the form', () => {
    showOn(rebalanceViews.ownerRealizeRunning);
    expect(heading()).toHaveTextContent('Clear debt');
    cleanup();
    showOn(rebalanceViews.accountARunning);
    expect(rebalanceViews.accountARunning.job!.goal).toBe('even');
    expect(heading()).toHaveTextContent('Move cash');
    cleanup();
    showOn({ ...rebalanceViews.accountARunning, job: { ...rebalanceViews.accountARunning.job!, goal: 'repay' } });
    expect(heading()).toHaveTextContent('Clear debt');
  });

  it('a Realize done in full is headed Done; one a profit stop cut short, Partly filled', async () => {
    const running = rebalanceViews.ownerRealizeRunning;
    const done = rebalanceViews.ownerRealizeDone;
    const headOf = async (job: RebalanceJob) => {
      const { next } = showPolled([running, { ...done, job }]);
      await next();
      const head = await within(dialog()).findByText(/^(Done|Partly filled)$/, { selector: 'span.font-semibold' });
      const text = head.textContent;
      cleanup();
      return text;
    };
    expect(await headOf(done.job!)).toBe('Done');
    const lead = done.job!.realize!.legs[0]!;
    const stop = { symbol: lead.symbol, exchange: lead.exchange, base: lead.base, side: lead.side, entry: 1, mark: 1, closedQty: 0.1, plannedQty: 0.2, at: 1 };
    expect(await headOf({ ...done.job!, profitStops: [stop] })).toBe('Partly filled');
  });

  it('Next after a Realize goes back to step 1 of the realize steps, with the tally', async () => {
    const done = rebalanceViews.ownerRealizeDone;
    const { next: poll } = showPolled([rebalanceViews.ownerRealizeRunning, done]);
    await poll();
    fireEvent.click(await within(dialog()).findByRole('button', { name: 'Next: Clear debt' }));
    expect(within(dialog()).queryByRole('radiogroup', { name: 'Method' })).toBeNull();
    expect(within(dialog()).getByRole('listitem', { current: 'step' })).toHaveTextContent('Realize uPnL');
    expect(within(dialog()).getByText('Cash for the debt')).toBeInTheDocument();
  });

  it('View position is grey only while Next: Clear debt is on screen', async () => {
    const done = rebalanceViews.ownerRealizeDone;
    const primary = async (view: RebalanceView) => {
      const { next } = showPolled([rebalanceViews.ownerRealizeRunning, view]);
      await next();
      const position = await within(dialog()).findByRole('button', { name: 'View position' });
      const shown = { next: within(dialog()).queryByRole('button', { name: 'Next: Clear debt' }) !== null, blue: position.className.includes('btn-primary') };
      cleanup();
      return shown;
    };
    expect(await primary(done)).toEqual({ next: true, blue: false });
    expect(await primary({ ...done, buckets: done.buckets.map((bucket) => ({ ...bucket, borrow: 0 })) })).toEqual({ next: false, blue: true });
  });

  it('a TWAP delever run shows its chip on the title line', () => {
    showOn(twapFixtures.normal.deleverRunning.rebalance);
    expect(heading()).toHaveTextContent('Delever');
    expect(within(dialog()).getAllByText('Running').length).toBeGreaterThan(0);
  });

  const REASON = 'Clear debt cannot move cash now. The debt is still open.';
  const noCash = (over: Partial<RebalanceView> = {}): RebalanceView => {
    const { repay } = owner.plans;
    const idle = { ...repay.routes.convert, available: false, reason: REASON, costUsd: 0, steps: [] };
    return { ...owner, plans: { ...owner.plans, repay: { ...repay, balanced: true, moves: 0, recommended: null, routes: { mix: null, loop: idle, convert: idle } } }, ...over };
  };
  const presetOf = (name: RegExp) => within(screen.getByRole('radiogroup', { name: 'Preset' })).getByRole('radio', { name });

  it('with no cash and uPnL that pays, Clear debt opens on the Realize form, and again after a visit to Custom', () => {
    showOn(noCash());
    expect(presetOf(/Clear debt/)).toBeEnabled();
    expect(methodRadio('Realize uPnL')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('button', { name: /^Start: realize uPnL/ })).toBeInTheDocument();
    fireEvent.click(presetOf(/Custom/));
    expect(screen.queryByRole('button', { name: /^Start: realize uPnL/ })).toBeNull();
    fireEvent.click(presetOf(/Clear debt/));
    expect(methodRadio('Realize uPnL')).toHaveAttribute('aria-checked', 'true');
    startSteps();
    expect(screen.getByRole('textbox', { name: 'Amount to realize' })).toBeInTheDocument();
  });

  it('with no cash and a refused Realize, the Realize rows show and say why', () => {
    showOn(noCash({ fullPlan: { ...owner.fullPlan!, routes: {}, clearsBorrow: false, refused: { reason: 'no-margin', bp: null } } }));
    expect(presetOf(/Clear debt/)).toBeEnabled();
    expect(methodNames()).toEqual(['Spot loop', 'Convert', 'Realize uPnL, then Spot loop', 'Realize uPnL, then Convert']);
    expect(methodRadio('Realize uPnL, then Convert')).toHaveTextContent('no margin to reopen');
    expect(methodRadio('Convert')).toHaveTextContent(REASON);
  });

  it('a row reads the share its route clears, and never 100% with debt left', () => {
    const withLeft = (borrow: number, left: number): RebalanceView => {
      const { convert } = owner.plans.repay.routes;
      const usdt = (usd: number) => ({ cash: -usd, equity: -usd });
      const after = convert.after.map((w) => (w.coin === 'USDT' ? { ...w, ...usdt(left) } : w));
      const repay = { ...owner.plans.repay, routes: { mix: null, loop: null, convert: { ...convert, after } } };
      return { ...owner, plans: { ...owner.plans, repay }, buckets: owner.buckets.map((b) => (b.coin === 'USDT' ? { ...b, ...usdt(borrow), borrow } : b)) };
    };
    for (const [left, text] of [[60_000, 'Clears 40%'], [200, 'Clears 99%']] as const) {
      showOn(withLeft(100_000, left));
      showAllMethods();
      expect(methodRadio('Convert')).toHaveTextContent(text);
      cleanup();
    }
  });

  it('a Realize row that leaves debt open reads Clears part, also when that debt pays no interest', () => {
    const full = owner.fullPlan!;
    const rowAt = (debtLeftUsd: number) => {
      showOn({ ...owner, fullPlan: { ...full, clearsBorrow: true, routes: { convert: { ...full.routes!.convert!, debtLeftUsd } } } });
      const text = methodRadio('Realize uPnL, then Convert').textContent;
      cleanup();
      return text;
    };
    expect(rowAt(5_000)).toContain('Clears part');
    expect(rowAt(0)).toContain('Clears debt');
  });

  it('a Realize row that is not the plan run reads its own days of interest', () => {
    const full = owner.fullPlan!;
    const convert = { costUsd: full.costUsd + 5, debtLeftUsd: 0, days: 77 };
    showOn({ ...owner, fullPlan: { ...full, routes: { convert } } });
    expect(methodRadio('Realize uPnL, then Convert')).toHaveTextContent(/77 days of interest$/);
  });

  it('with no cash and no Realize, Clear debt is off and its hover says the debt is open', () => {
    showOn(noCash({ fullPlan: null }));
    expect(presetOf(/Clear debt/)).toBeDisabled();
    expect(presetOf(/Clear debt/)).toHaveAttribute('title', REASON);
  });

  it('a poll that finds no Realize needed keeps step 1 and its checked row, so Continue moves on', async () => {
    const unneeded = { ...owner, fullPlan: { ...owner.fullPlan!, needsRealize: false } };
    const { next } = showPolled([owner, unneeded]);
    startSteps();
    await next();
    await waitFor(() => expect(within(dialog()).getByRole('button', { name: /^Continue to/ })).toBeInTheDocument());
    expect(within(dialog()).getByRole('listitem', { current: 'step' })).toHaveTextContent('Realize uPnL');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Change method' }));
    expect(methodRadio('Realize uPnL')).toBeDisabled();
    expect(methodRadio('Realize uPnL')).toHaveAttribute('aria-checked', 'true');
    const group = screen.getByRole('radiogroup', { name: 'Method' });
    expect(within(group).getAllByRole('radio', { checked: true })).toHaveLength(1);
  });

  it('a row that cannot run never reads checked; a realize row made unneeded by its own realize does', () => {
    const unneeded = { ...owner, fullPlan: { ...owner.fullPlan!, needsRealize: false } };
    renderWithClient(<DebtOptions view={unneeded} plan={unneeded.plans.repay} value={{ realize: true, route: 'convert' }} onChange={vi.fn()} />);
    const realizeRow = within(screen.getByRole('radiogroup', { name: 'Method' })).getByRole('radio', { name: /^Realize uPnL/ });
    expect(realizeRow).toBeDisabled();
    expect(realizeRow).toHaveAttribute('aria-checked', 'true');
    cleanup();
    const blocked = noCash();
    renderWithClient(<DebtOptions view={blocked} plan={blocked.plans.repay} value={{ realize: false, route: 'convert' }} onChange={vi.fn()} />);
    const group = screen.getByRole('radiogroup', { name: 'Method' });
    fireEvent.click(within(group).queryByRole('button', { name: 'Show all options' }) ?? group);
    const convertRow = within(screen.getByRole('radiogroup', { name: 'Method' })).getByRole('radio', { name: /^Convert/ });
    expect(convertRow).toBeDisabled();
    expect(convertRow).toHaveAttribute('aria-checked', 'false');
  });

  it('opens on the way that clears it', () => {
    showOn(owner);
    expect(methodRadio('Realize uPnL')).toHaveAttribute('aria-checked', 'true');
    cleanup();
    showOn(owner, 'move');
    expect(methodRadio('Convert')).toHaveAttribute('aria-checked', 'true');
  });

  it('opens on the method that clears it from the opener, or on the one the opener names', async () => {
    serve({});
    server.use(rebalanceHandler(owner));
    renderWithClient(
      <RebalanceOpenerProvider>
        <Opener />
        <RebalanceModalHost />
      </RebalanceOpenerProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'open' }));
    expect(await screen.findByRole('radio', { name: /^Realize uPnL, then Convert/ })).toHaveAttribute('aria-checked', 'true');
    cleanup();
    serve({});
    server.use(rebalanceHandler(owner));
    renderWithClient(
      <RebalanceOpenerProvider>
        <Opener tab="move" />
        <RebalanceModalHost />
      </RebalanceOpenerProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'open' }));
    expect(await screen.findByRole('radio', { name: /^Convert/ })).toHaveAttribute('aria-checked', 'true');
  });

  it('a running job opens on its run, in place of the form', () => {
    showOn(rebalanceViews.ownerRealizeRunning, 'move');
    expect(within(dialog()).queryByRole('radiogroup', { name: 'Method' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Hold to realize/ })).toBeNull();
    cleanup();
    showOn({ ...owner, job: rebalanceViews.moveRunning.job });
    expect(within(dialog()).queryByRole('radiogroup', { name: 'Method' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Hold to/ })).toBeNull();
  });
});

describe('RebalanceModal Move cash tab', () => {
  it('from row', () => {
    showOn(owner, 'move');
    const from = boxOf('From');
    expect(from.textContent).toContain('USDC · Hyperliquid');
    expect(from.textContent).toContain('−55.98 USDC');
    expect(boxOf('After').textContent).toContain('55.98');
  });

  it('to row', () => {
    showOn(owner, 'move');
    const to = boxOf('To');
    expect(to.textContent).toContain('USDT · CrossEx');
    expect(to.textContent).toContain('repays the debt');
    const route = owner.plans.repay.routes.convert;
    const usdtAfter = route.after.find((row) => row.venue === 'CROSSEX')!.equity;
    const usdtBefore = owner.buckets.find((bucket) => bucket.venue === 'CROSSEX')!.equity;
    expect(to.textContent).toContain('+55.87 USDT');
    expect(boxOf('After').textContent).toContain(num(usdtBefore));
    expect(boxOf('After').textContent).toContain(num(usdtAfter));
  });

  it('no separate Cost box: the picked route row carries the total, fee and price impact', async () => {
    showOn(owner, 'move');
    expect(screen.queryByText('Total cost')).toBeNull();
    await userEvent.click(screen.getByRole('radio', { name: /^Balance positions/ }));
    const routes = screen.getByRole('radiogroup', { name: 'Route' });
    expect(routes.textContent).toMatch(/\$[\d,.]+.*Fee \$[\d,.]+.*Price impact \$[\d,.]+/);
  });

  it('interest a month in move cash', () => {
    showOn(rebalanceViews.recommendedCashOnly, 'move');
    const row = screen.getByText('Interest a month').parentElement!.parentElement as HTMLElement;
    expect(row.textContent).toMatch(/\$28\.80.*\$0\.00/);
  });

  it('cash short line', async () => {
    showOn(rebalanceViews.cashShort, 'move');
    await userEvent.click(screen.getByRole('radio', { name: /^Clear debt/ }));
    expect(screen.getByText(/^[\d,.]+ USDT of debt left\. No more cash in USDC · Hyperliquid\.$/)).toBeInTheDocument();
  });

  it('picking a realize-first way offers Start; Start opens its two steps alone, and Change method comes back', async () => {
    showOn(owner, 'move');
    await userEvent.click(methodRadio('Realize uPnL, then Convert'));
    expect(methodRadio('Realize uPnL, then Convert')).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('radiogroup', { name: 'Amount presets' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Start: realize uPnL, then Convert' }));
    expect(screen.queryByRole('radiogroup', { name: 'Method' })).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: 'Preset' })).toBeNull();
    expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Realize uPnL');
    const presets = screen.getByRole('radiogroup', { name: 'Amount presets' });
    const hold = screen.getByRole('button', { name: /^Hold to realize/ });
    const next = screen.getByRole('button', { name: /^Continue to Convert/ });
    expect(presets.compareDocumentPosition(hold) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(hold.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Change method' }));
    showAllMethods();
    await userEvent.click(methodRadio('Convert'));
    expect(methodRadio('Convert')).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('radiogroup', { name: 'Amount presets' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Start: / })).toBeNull();
  });

  it('Continue opens step 2 on the picked route, and Back returns to step 1', async () => {
    showOn(owner, 'move');
    await userEvent.click(methodRadio('Realize uPnL, then Convert'));
    await userEvent.click(screen.getByRole('button', { name: 'Start: realize uPnL, then Convert' }));
    await userEvent.click(screen.getByRole('button', { name: /^Continue to Convert/ }));
    expect(screen.getByRole('listitem', { current: 'step' })).toHaveTextContent('Convert');
    expect(screen.queryByRole('radiogroup', { name: 'Amount presets' })).toBeNull();
    expect(screen.getByRole('button', { name: HOLD })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Back to Realize uPnL' }));
    expect(screen.getByRole('radiogroup', { name: 'Amount presets' })).toBeInTheDocument();
  });

  // Picks Realize, then Spot loop, goes to step 2, and a poll closes Spot loop.
  const loseLoopInStep2 = async () => {
      const withLoop = (loop: Partial<RoutePlan>): RebalanceView => {
        const repay = owner.plans.repay;
        const base = repay.routes.loop ?? { ...repay.routes.convert };
        const full = owner.fullPlan!;
        // The server leaves a closed route out of the realize plan.
        const { loop: _, ...open } = full.routes ?? {};
        return {
          ...owner,
          fullPlan: { ...full, route: 'convert', routes: loop.available ? { ...open, loop: full.routes?.loop ?? full.routes?.convert } : open },
          plans: { ...owner.plans, repay: { ...repay, routes: { ...repay.routes, loop: { ...base, ...loop } } } },
        };
      };
      const { next } = showPolled([withLoop({ available: true, reason: null }), withLoop({ available: false, reason: 'USDC deposits are paused on Gate.' })]);
      showAllMethods();
      await userEvent.click(methodRadio('Realize uPnL, then Spot loop'));
      await userEvent.click(screen.getByRole('button', { name: 'Start: realize uPnL, then Spot loop' }));
      await userEvent.click(screen.getByRole('button', { name: /^Continue to Spot loop/ }));
      expect(screen.getByRole('button', { name: HOLD })).toBeInTheDocument();
      expect(screen.queryAllByText('After').length).toBeGreaterThan(0);
      await next();
      expect(screen.queryByRole('button', { name: HOLD })).toBeNull();
      expect(screen.queryAllByText('After')).toHaveLength(0);
      expect(screen.queryByRole('button', { name: /Refresh/ })).toBeNull();
      expect(screen.getByText('Spot loop is not available now: USDC deposits are paused on Gate.')).toBeInTheDocument();
  };

  it('step 2 shows why, and no hold, when a poll takes away the method picked in step 1', async () => {
    await loseLoopInStep2();
    expect(screen.getAllByRole('button', { name: 'Change method' })).toHaveLength(2);
    await userEvent.click(screen.getAllByRole('button', { name: 'Change method' }).at(-1)!);
    expect(screen.getByRole('radiogroup', { name: 'Method' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start: realize uPnL, then Spot loop' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Start: realize uPnL, then Convert' })).toBeEnabled();
  });

  it('the Change method link in the step bar also picks an open method once the picked one is gone', async () => {
    await loseLoopInStep2();
    await userEvent.click(screen.getAllByRole('button', { name: 'Change method' })[0]!);
    expect(screen.queryByRole('button', { name: 'Start: realize uPnL, then Spot loop' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Start: realize uPnL, then Convert' })).toBeEnabled();
  });

  it('move blocked by IM links delever', async () => {
    const view = rebalanceViews.imFull;
    const fromCrossex = (plan: typeof view.plans.repay) => ({
      ...plan,
      routes: { ...plan.routes, convert: { ...plan.routes.convert, steps: plan.routes.convert.steps.map((step) => ({ ...step, from: 'CROSSEX' as const, to: 'HYPERLIQUID' as const })) } },
    });
    showOn({ ...view, plans: { ...view.plans, repay: fromCrossex(view.plans.repay), even: fromCrossex(view.plans.even) } }, 'move');
    expect(screen.getByText('IM used 91.4%')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: HOLD })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Delever a pair' }));
    expect(heading()).toHaveTextContent('Delever');
  });
});

describe('RebalanceModal Realize uPnL tab', () => {
  const orders = () => within(screen.getByRole('radiogroup', { name: 'How to fill' })).getAllByRole('radio');
  it('Realize shows no Max not hedged, as a row, a column or a yellow warning', () => {
    showSteps(owner);
    expect(screen.queryByText('Max not hedged')).toBeNull();
    expect(screen.queryByText(/Not hedged/)).toBeNull();
    expect(document.querySelector('.text-gold')).toBeNull();
  });

  it('Maker + taker has the order settings, and the start sends them; Taker + taker has none', async () => {
    serve({});
    const sent = starts();
    renderWithClient(<RebalanceModal view={owner} onClose={vi.fn()} holdMs={50} />);
    startSteps();
    fireEvent.click(screen.getByRole('button', { name: /Order settings/ }));
    fireEvent.click(await screen.findByRole('radio', { name: 'Never' }));
    fireEvent.click(await screen.findByRole('radio', { name: 'Off' }));
    const hold = screen.getByRole('button', { name: 'Hold to realize' });
    await waitFor(() => expect(hold).toBeEnabled());
    fireEvent.pointerDown(hold);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect((sent[0] as { maker?: unknown }).maker).toEqual({ takerAfterSec: null, repegBehindBp: null });
    await userEvent.click(orders()[1]!);
    expect(screen.queryByRole('button', { name: /Order settings/ })).toBeNull();
  });

  it('a 10 min wait before taker shows as about 10 min for the one order', async () => {
    showSteps(owner);
    fireEvent.click(screen.getByRole('button', { name: /Order settings/ }));
    fireEvent.click(await screen.findByRole('radio', { name: '10m' }));
    expect(readFillCard(orders()[0]!).time).toBe('about 10 min');
  });

  it('maker + taker first and default, as one order with no slices', () => {
    showSteps(owner);
    const maker = readFillCard(orders()[0]!);
    expect(maker.title).toBe('Maker + taker');
    expect(maker.cost).toMatch(/^\$[\d,.]+$/);
    expect(maker.time).toMatch(/^about \d/);
    expect(maker.time).not.toContain('a slice');
    expect(orders()[0]).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('switch', { name: 'Split the close' })).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: 'Slice size' })).toBeNull();
  });

  it('taker + taker second, as one order', () => {
    showSteps(owner);
    const market = readFillCard(orders()[1]!);
    expect(market.title).toBe('Taker + taker');
    expect(market.cost).toMatch(/^\$[\d,.]+$/);
    expect(market.time).toMatch(/^about \d/);
    expect(market.time).not.toContain('a slice');
  });

  it('TWAP starts off when the server says one order is fine', () => {
    showSteps(owner);
    expect(screen.getByRole('switch', { name: 'TWAP' })).toHaveAttribute('aria-checked', 'false');
  });

  it('a $6M realize the server marks for TWAP starts with TWAP on at the server span, and Market takes the Market span', async () => {
    const view = whaleRebalanceViews.realizeWhale;
    const on = { on: true, maker: { durationSec: 36_000, intervalSec: 300 }, market: { durationSec: 7_200, intervalSec: 60 } };
    const marked = { ...view, realize: { ...view.realize!, twapDefault: { clearDebt: on, all: on, custom: on } } };
    const asked: URLSearchParams[] = [];
    serve({});
    server.use(http.get('/api/rebalance', ({ request }) => {
      asked.push(new URL(request.url).searchParams);
      return HttpResponse.json(env(marked));
    }));
    renderWithClient(<RebalanceModal view={marked} tab="realize" onClose={vi.fn()} />);
    startSteps();
    expect(marked.realize.clearDebt!.legs[0]!.realizedUsd).toBeGreaterThan(5_900_000);
    await waitFor(() => expect(screen.getByRole('switch', { name: 'TWAP' })).toHaveAttribute('aria-checked', 'true'));
    expect(shownTwapDuration()).toBe('10h');
    expect(screen.getByRole('textbox', { name: 'Slices' })).toHaveValue('120');
    await waitFor(() => expect(asked.some((q) => q.get('twapDurationSec') === '36000' && q.get('twapSlices') === '120')).toBe(true));
    await userEvent.click(orders()[1]!);
    await waitFor(() => expect(shownTwapDuration()).toBe('2h'));
    expect(screen.getByRole('textbox', { name: 'Slices' })).toHaveValue('120');
  });

  it('a trader who turns the suggested TWAP off keeps it off', async () => {
    const view = whaleRebalanceViews.realizeWhale;
    const on = { on: true, maker: { durationSec: 36_000, intervalSec: 300 }, market: { durationSec: 7_200, intervalSec: 60 } };
    const marked = { ...view, realize: { ...view.realize!, twapDefault: { clearDebt: on, all: on, custom: on } } };
    serve({});
    server.use(http.get('/api/rebalance', () => HttpResponse.json(env(marked))));
    renderWithClient(<RebalanceModal view={marked} tab="realize" onClose={vi.fn()} />);
    startSteps();
    const toggle = screen.getByRole('switch', { name: 'TWAP' });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await userEvent.click(orders()[1]!);
    await userEvent.click(amountPresets()[1]!);
    expect(screen.getByRole('switch', { name: 'TWAP' })).toHaveAttribute('aria-checked', 'false');
  });

  it('realize amount: the box holds the lit preset, and typing lights none', async () => {
    const asked: string[] = [];
    serve({});
    server.use(http.get('/api/rebalance', ({ request }) => {
      asked.push(new URL(request.url).search);
      return HttpResponse.json(env(owner));
    }));
    renderWithClient(<RebalanceModal view={owner} onClose={vi.fn()} />);
    startSteps();
    const chips = amountPresets();
    expect(chips.map((chip) => chip.textContent)).toEqual([expect.stringMatching(/^Debt \([\d,]+ USDC\)$/), expect.stringMatching(/^All \([\d,]+ USDC\)$/)]);
    expect(chips[0]).toHaveAttribute('aria-checked', 'true');
    const box = screen.getByRole('textbox', { name: 'Amount to realize' });
    expect(box).toHaveValue(chips[0]!.textContent!.match(/[\d,]+/)![0].replaceAll(',', ''));
    await userEvent.click(chips[1]!);
    const allText = chips[1]!.textContent!.match(/[\d,]+/)![0].replaceAll(',', '');
    expect(box).toHaveValue(allText);
    await userEvent.type(box, '{backspace}');
    expect(amountPresets().every((chip) => chip.getAttribute('aria-checked') === 'false')).toBe(true);
    expect(screen.queryByText('Type an amount to realize.')).toBeNull();
    await userEvent.type(box, allText.slice(-1));
    expect(amountPresets()[1]).toHaveAttribute('aria-checked', 'true');
    await userEvent.clear(box);
    await userEvent.type(box, '999999999');
    expect(amountPresets().every((chip) => chip.getAttribute('aria-checked') === 'false')).toBe(true);
    await waitFor(() => expect(asked.some((search) => search.includes('realizeUsd='))).toBe(true));
    const query = new URLSearchParams(asked.find((search) => search.includes('realizeUsd=')));
    expect(Number(query.get('realizeUsd'))).toBeLessThan(999999999);
    expect(query.get('realizeExchange')).toBe('HYPERLIQUID');
  });

  it('realize exchange: one exchange with a winning leg shows the same picker, with that one exchange', async () => {
    showSteps(owner);
    const picker = screen.getByRole('button', { name: 'Exchange' });
    expect(picker).toHaveTextContent(/^USDC · HyperliquiduPnL [\d,]+ USDC$/);
    expect(picker.querySelector(".text-emerald-400")).not.toBeNull();
    await userEvent.click(picker);
    const options = within(screen.getByRole('listbox', { name: 'Exchange' })).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([expect.stringMatching(/^USDC · HyperliquiduPnL [\d,]+ USDC$/)]);
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
  });

  it('realize exchange: two USDT exchanges in profit are separate rows, and the pick prices and starts on that exchange', async () => {
    const accounts = [
      { exchange: 'HYPERLIQUID', pool: 'HYPERLIQUID' as Pool, upnlUsd: 9_000 },
      { exchange: 'GATE', pool: 'CROSSEX' as Pool, upnlUsd: 3_000 },
      { exchange: 'BINANCE', pool: 'CROSSEX' as Pool, upnlUsd: 1_500 },
    ];
    const many = { ...owner, realize: { ...owner.realize!, pools: ['HYPERLIQUID', 'CROSSEX'] as Pool[], accounts } };
    const onBinance = { ...many, realize: { ...many.realize, exchange: 'BINANCE', pool: 'CROSSEX' as Pool, clearDebt: null } };
    const asked: string[] = [];
    serve({});
    const sent = starts();
    server.use(http.get('/api/rebalance', ({ request }) => {
      const search = new URL(request.url).search;
      asked.push(search);
      return HttpResponse.json(env(search.includes('realizeExchange=BINANCE') ? onBinance : many));
    }));
    renderWithClient(<RebalanceModal view={many} onClose={vi.fn()} holdMs={50} />);
    startSteps();
    await userEvent.click(screen.getByRole('button', { name: 'Exchange' }));
    const options = within(screen.getByRole('listbox', { name: 'Exchange' })).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([
      expect.stringMatching(/^USDC · HyperliquiduPnL [\d,]+ USDC$/),
      expect.stringMatching(/^Gate · USDT · CrossExuPnL 3,000 USDT$/),
      expect.stringMatching(/^Binance · USDT · CrossExuPnL 1,500 USDT$/),
    ]);
    await userEvent.click(options[2]);
    await waitFor(() => expect(asked.some((search) => search.includes('realizeExchange=BINANCE'))).toBe(true));
    const chips = await waitFor(() => {
      const found = amountPresets();
      expect(found[0]).toBeDisabled();
      expect(found[0]).toHaveTextContent(/^Debt \(0 USDT\)$/);
      return found;
    });
    expect(chips[1]).toHaveAttribute('aria-checked', 'true');
    fireEvent.pointerDown(screen.getByRole('button', { name: /^Hold to realize/ }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ kind: 'realize', realizeTarget: 'all', realizeExchange: 'BINANCE' });
  });

  it('realize All: the After box shows the Convert paying down the borrow in the target wallet', async () => {
    showSteps(owner);
    const chips = amountPresets();
    await userEvent.click(chips[1]!);
    const legs = owner.realize!.all!.legs;
    const landed = legs.reduce((total, leg) => total + (leg.convert ? leg.convert.amount - leg.convert.feeUsd : 0), 0);
    const borrow = owner.buckets.find((b) => b.coin === 'USDT' && b.venue === 'CROSSEX')!.borrow;
    expect(landed).toBeGreaterThan(0);
    const usdt = await screen.findByRole('rowgroup', { name: 'USDT · CrossEx' });
    const row = within(usdt).getAllByRole('row').find((r) => within(r).queryByRole('rowheader')?.textContent === 'Debt')!;
    const [before, after] = within(row).getAllByRole('cell');
    expect(before!.textContent).toBe(sigGrouped(borrow));
    expect(after!.textContent).toBe(num(Math.max(0, borrow - landed)));
  });

  it('realize hold label', async () => {
    showSteps(owner);
    expect(await screen.findByRole('button', { name: 'Hold to realize' })).toBeInTheDocument();
  });

  it('Clear debt step 1 keeps the hold in place, above the debt card', async () => {
    showSteps(owner);
    const footer = (await screen.findByRole('button', { name: 'Hold to realize' })).closest('.border-t')!;
    expect(footer.className).not.toMatch(/\bsticky\b|-mb-5/);
    expect(footer.compareDocumentPosition(within(dialog()).getByText('Cash for the debt')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('while a new custom amount prices, the hold reads Refreshing and nothing above or below it moves', async () => {
    serve({});
    server.use(http.get('/api/rebalance', () => new Promise(() => {})));
    renderWithClient(<RebalanceModal view={owner} onClose={vi.fn()} />);
    startSteps();
    await screen.findByRole('switch', { name: 'TWAP' });
    const box = screen.getByRole('textbox', { name: 'Amount to realize' });
    await userEvent.clear(box);
    await userEvent.type(box, '5000');
    expect(screen.queryByRole('button', { name: /^Hold to realize/ })).toBeNull();
    expect(screen.getAllByText('Refreshing…')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /Refreshing…/ })).toBeDisabled();
  });

  it('a slice row marked past the book does not block a plan the server priced as fine', async () => {
    const slices = owner.realize!.slices;
    const marked = { ...owner, realize: { ...owner.realize!, slices: { ...slices, clearDebt: pastBookOf(slices.clearDebt), all: pastBookOf(slices.all) } } };
    showSteps(marked);
    expect(await screen.findByRole('button', { name: 'Hold to realize' })).toBeInTheDocument();
    expect(screen.queryByText('Turn on TWAP to close it in parts.')).toBeNull();
  });

  it('a small Custom amount behind a preset past the book can start', async () => {
    const refused = rebalanceViews.realizeRefused;
    const priced = { ...refused, realize: { ...refused.realize!, custom: owner.realize!.clearDebt, transfers: { ...refused.realize!.transfers, custom: transferOf({ borrow: 7169.33, cash: 55.98 }, 500) } } };
    serve({});
    server.use(http.get('/api/rebalance', () => HttpResponse.json(env(priced))));
    renderWithClient(<RebalanceModal view={refused} onClose={vi.fn()} />);
    startSteps();
    expect(screen.getByText('Turn on TWAP to close it in parts.')).toBeInTheDocument();
    const box = screen.getByRole('textbox', { name: 'Amount to realize' });
    await userEvent.clear(box);
    await userEvent.type(box, '500');
    expect(await screen.findByRole('button', { name: 'Hold to realize' }, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByText('Turn on TWAP to close it in parts.')).toBeNull();
  });

  it('with TWAP on and its plan still pricing, the one order refusal does not show', async () => {
    serve({});
    server.use(http.get('/api/rebalance', () => new Promise(() => {})));
    renderWithClient(<RebalanceModal view={rebalanceViews.realizeRefused} onClose={vi.fn()} />);
    startSteps();
    expect(screen.getByText('Turn on TWAP to close it in parts.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
    expect(screen.queryByText('Turn on TWAP to close it in parts.')).toBeNull();
  });

  it('with TWAP on and its slices still past the book, the tab asks for a smaller amount', async () => {
    const refused = rebalanceViews.realizeRefused;
    serve({});
    server.use(http.get('/api/rebalance', () => HttpResponse.json(env(refused))));
    renderWithClient(<RebalanceModal view={refused} onClose={vi.fn()} />);
    startSteps();
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
    expect(await screen.findByText('Pick a smaller Custom amount.')).toBeInTheDocument();
    expect(screen.queryByText('Turn on TWAP to close it in parts.')).toBeNull();
  });

  it('a realize past the book shows why in place of the hold and keeps the TWAP switch', () => {
    showSteps(rebalanceViews.realizeRefused);
    expect(screen.queryByRole('button', { name: /^Hold to realize/ })).toBeNull();
    expect(screen.getAllByText('Order book too thin to price.').length).toBeGreaterThan(0);
    expect(screen.getByText('Turn on TWAP to close it in parts.')).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'How to fill' })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'TWAP' })).toBeInTheDocument();
  });

  it('a margin refusal wins over a thin book, and hides the orders', () => {
    const view = rebalanceViews.imFull;
    const slices = view.realize!.slices;
    showSteps({ ...view, realize: { ...view.realize!, slices: { clearDebt: pastBookOf(slices.clearDebt), all: pastBookOf(slices.all), custom: pastBookOf(slices.custom) } } });
    expect(screen.queryByText('Order book too thin to price.')).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: 'How to fill' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Hold to realize/ })).toBeNull();
  });

});

describe('RebalanceModal TWAP run', () => {
  const closeText = () => within(dialog()).queryByText('Close', { selector: 'button' });

  // A TWAP order is an order run, not a rebalance: it shows in the form that
  // sent it (or its own run window), never in this modal.
  it('a stopped TWAP order shows no run here, only the form, and locks nothing', () => {
    show(twapFixtures.normal.stopped.rebalance);
    expect(screen.queryByText(/^Stopped at slice/)).toBeNull();
    expect(closeText()).toBeNull();
    expect(within(dialog()).getByRole('radiogroup', { name: 'Preset' })).toBeInTheDocument();
    expect(within(dialog()).queryByText('New deals and transfers wait until it ends.')).toBeNull();
  });

  it('a done TWAP order shows no result here, only the form', () => {
    show(twapFixtures.normal.done.rebalance);
    expect(screen.queryByText('Took')).toBeNull();
    expect(within(dialog()).queryByRole('button', { name: 'View position' })).toBeNull();
    expect(within(dialog()).getByRole('radiogroup', { name: 'Preset' })).toBeInTheDocument();
  });

  // A TWAP runs in its own store: Clear debt, Realize and Delever do not wait
  // for it. The server refuses only a run on one of its contracts.
  it('a running TWAP order shows no run view and leaves the forms open', async () => {
    show(twapFixtures.normal.running.rebalance);
    server.use(...twapHandler([twapFixtures.normal.running.twap!]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(within(dialog()).queryByText(/^Slice \d+ of \d+$/)).toBeNull();
    expect(within(dialog()).queryByText(/^(Paused|Stopped|Running|Not hedged)$/)).toBeNull();
    expect(within(dialog()).queryByText('New deals and transfers wait until it ends.')).toBeNull();
    expect(within(dialog()).getByRole('radiogroup', { name: 'Preset' })).toBeInTheDocument();
  });

  it('a halted TWAP order leaves the forms open too, with no state chip', async () => {
    show(twapFixtures.normal.refused.rebalance);
    server.use(...twapHandler([twapFixtures.normal.refused.twap!]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(within(dialog()).queryByText(/^(Paused|Stopped|Running|Not hedged)$/)).toBeNull();
    expect(within(dialog()).queryByText('New deals and transfers wait until it ends.')).toBeNull();
    expect(within(dialog()).getByRole('radiogroup', { name: 'Preset' })).toBeInTheDocument();
  });

  it('a delever that finishes while open ends on the confirmation, with View position as its one way out', async () => {
    const { onClose, next } = showPolled([rebalanceViews.deleverRunning, rebalanceViews.deleverDone]);
    expect(within(dialog()).queryByRole('button', { name: 'View position' })).toBeNull();
    await next();
    expect(within(dialog()).getAllByText('Done').length).toBeGreaterThan(0);
    expect(within(dialog()).queryByRole('button', { name: 'Done' })).toBeNull();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'View position' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    const opened: unknown[] = [];
    const listen = (e: Event) => opened.push((e as CustomEvent).detail);
    window.addEventListener('crossex:open-tab', listen);
    fireEvent.click(within(dialog()).getByRole('button', { name: 'View position' }));
    window.removeEventListener('crossex:open-tab', listen);
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(opened).toEqual(['positions']);
  });

  it('a refused pause on a slice run says why', async () => {
    server.use(
      http.post('/api/rebalance/:id/pause', () =>
        HttpResponse.json({ ok: false, error: { category: 'validation', label: 'NOT_RUNNING', message: 'Nothing to pause.', retryable: false } }, { status: 409 }),
      ),
    );
    show(rebalanceViews.deleverRunning);
    fireEvent.click(screen.getByRole('button', { name: 'Pause after this step' }));
    expect(await screen.findByText('Nothing to pause.')).toBeTruthy();
  });
});
