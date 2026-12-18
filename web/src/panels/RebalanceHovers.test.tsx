import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { EvenPlan, GoalKind, RebalanceBucket, RebalanceView } from '../api/types';
import { rebalanceViews, rebased } from '../test/fixtures';
import { borrowFacts, clearedShareOf, defaultGoal, Facts, hasGain, isNotWorthIt, isWorthIt, paybackDays, pickedRoute, realizeFeeUsd, realizeImpactUsd } from './RebalanceHovers';
import { fmtUsd } from '../lib/fmt';
import { costPartsUsd } from './RebalanceHovers';
import { RebalanceInfo, roundOf, RouteRow, stopsPerDayOf, totalCostUsd, worthChip, worthLine } from './RebalanceHovers';

function show(buckets: RebalanceBucket[]) {
  return render(<Facts items={borrowFacts(buckets)} />);
}

const withBorrow = (buckets: RebalanceBucket[], key: string, borrow: number, interestPerDayUsd: number) =>
  rebased(buckets, { [key]: { cash: -borrow, equity: -borrow, borrow, interestPerDayUsd } });

function fact(label: string): HTMLElement {
  const dt = screen.getByText(label).closest('dt');
  return dt?.parentElement as HTMLElement;
}

const lines = (label: string): string[] => [...fact(label).querySelectorAll('dd')].map((dd) => dd.textContent ?? '');

/** The per-wallet lines sit in a hover on the figure, never under it. */
async function hoverRows(label: string): Promise<{ rows: { name: string; value: string }[]; grid: Element | null }> {
  expect(fact(label).querySelector('[data-fact-rows]')).toBeNull();
  const trigger = within(fact(label).querySelector('dd') as HTMLElement).queryByRole('button');
  if (!trigger) return { rows: [], grid: null };
  const user = userEvent.setup();
  await user.hover(trigger);
  const card = await screen.findByRole('tooltip');
  const grid = card.querySelector(`[data-fact-rows]`);
  const spans = [...(grid?.querySelectorAll('span') ?? [])];
  const out: { name: string; value: string }[] = [];
  for (let i = 0; i < spans.length; i += 2) out.push({ name: spans[i].textContent ?? '', value: spans[i + 1].textContent ?? '' });
  const kept = grid?.cloneNode(true) as Element | null;
  await user.unhover(trigger);
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  return { rows: out, grid: kept };
}

const rows = async (label: string) => (await hoverRows(label)).rows;

describe('the share of the debt a route clears', () => {
  const shareOf = (borrow: number, left: number): number => {
    const hl = { ...rebalanceViews.twoBorrows.buckets.find((b) => b.venue === 'HYPERLIQUID')!, cash: -borrow, upnl: 0, equity: -borrow, borrow };
    const after = [{ coin: hl.coin, venue: hl.venue, cash: -left, equity: -left }];
    return clearedShareOf([hl], { ...rebalanceViews.twoBorrows.plans.repay.routes.convert, after });
  };

  it('counts all the debt, also the 10,000 USDC Hyperliquid lends free', () => {
    expect(shareOf(30_000, 9_900)).toBeCloseTo(0.67, 9);
    expect(shareOf(8_000, 2_000)).toBeCloseTo(0.75, 9);
    expect(shareOf(30_000, 0)).toBe(1);
  });
});

describe('borrow facts', () => {
  it('facts with no borrow: three facts, no Liquidation, no hovers on the figures', () => {
    const { container } = show(rebalanceViews.accountB.buckets);

    expect([...container.querySelectorAll('dt')].map((dt) => dt.textContent)).toEqual(['Debt', 'Interest now', 'Interest paid']);
    expect(lines('Debt')).toEqual(['None']);
    expect(lines('Interest now')[0]).toBe('$0.00 an hour');
    expect(lines('Interest paid')).toEqual(['$0.00']);
    for (const label of ['Debt', 'Interest now', 'Interest paid']) {
      expect(within(fact(label).querySelector('dd') as HTMLElement).queryByRole('button')).toBeNull();
    }
  });

  it('one borrowing wallet', () => {
    show(rebalanceViews.oneBorrow.buckets);

    expect(lines('Debt')).toEqual(['132.00 USDC', 'USDC · Lighter']);
  });

  it('two borrowing wallets', async () => {
    show(rebalanceViews.twoBorrows.buckets);

    expect(lines('Debt')).toEqual(['244.00 USDC']);
    expect(await rows('Debt')).toEqual([
      { name: 'Lighter', value: '132.00' },
      { name: 'Hyperliquid', value: '112.00' },
    ]);
  });

  it('two borrowing wallets render aligned rows in the hover', async () => {
    show(rebalanceViews.twoBorrows.buckets);

    const borrowingValues = [...((await hoverRows('Debt')).grid?.querySelectorAll('span:nth-child(2n)') ?? [])];
    const interestValues = [...((await hoverRows('Interest now')).grid?.querySelectorAll('span:nth-child(2n)') ?? [])];
    expect(borrowingValues).toHaveLength(2);
    expect(interestValues).toHaveLength(3);
    for (const span of borrowingValues) expect(span.className).toContain('text-right');
    for (const span of interestValues) expect(span.className).not.toContain('text-right');
  });

  it('a figure with a hover keeps its colour: amber for a borrow and its interest, white for interest paid', () => {
    show(rebased(rebalanceViews.twoBorrows.buckets, { 'USDC/LIGHTER': { interestPaidUsd: 1.55 } }));

    const figure = (label: string) => within(fact(label).querySelector('dd') as HTMLElement).getByRole('button').firstElementChild;
    expect(figure('Debt')).toHaveClass('text-amber-300');
    expect(figure('Interest now')).toHaveClass('text-amber-300');
    expect(figure('Interest paid')).toHaveClass('text-ink-100');
  });

  it('interest per wallet', async () => {
    show(rebalanceViews.twoBorrows.buckets);

    expect(lines('Interest now')).toEqual(['$0.0017 an hour']);
    expect(await rows('Interest now')).toEqual([
      { name: 'Lighter', value: '$0.0017 an hour' },
      { name: '', value: '$0.04 a day' },
      { name: 'Hyperliquid', value: '$0.00 an hour' },
    ]);
  });

  it('a Hyperliquid borrow under 10,000 USDC costs $0.00 an hour', async () => {
    show(rebalanceViews.hyperliquidFreeBorrow.buckets);

    expect(lines('Debt')).toEqual(['4,200.00 USDC', 'USDC · Hyperliquid']);
    expect(lines('Interest now')).toEqual(['$0.00 an hour']);
    expect(await rows('Interest now')).toEqual([{ name: 'Hyperliquid', value: '$0.00 an hour' }]);
  });

  it('a failed rate read on a charged borrow reads rate unknown', async () => {
    show(rebased(rebalanceViews.oneBorrow.buckets, { 'USDC/LIGHTER': { ratePerYear: null, interestPerDayUsd: 0 } }));

    expect(await rows('Interest now')).toEqual([{ name: 'Lighter', value: 'Rate unknown' }]);
  });

  it('a failed rate read on a Hyperliquid borrow under 10,000 USDC still costs $0.00 an hour', async () => {
    show(rebased(rebalanceViews.hyperliquidFreeBorrow.buckets, { 'USDC/HYPERLIQUID': { ratePerYear: null, interestPerDayUsd: 0 } }));

    expect(await rows('Interest now')).toEqual([{ name: 'Hyperliquid', value: '$0.00 an hour' }]);
  });

  it('Interest now hover shows the rate for every wallet, even with no borrow', async () => {
    show(rebalanceViews.interestPaidSplit.buckets);
    expect(lines('Debt')[0]).toBe('None');

    await userEvent.hover(screen.getByRole('button', { name: 'Interest now' }));
    const card = await screen.findByRole('tooltip');

    const lighterRow = within(card).getByText('USDC · Lighter').closest('tr')!;
    expect(within(lighterRow).getByText('10.95% a year')).toBeInTheDocument();
    const crossexRow = within(card).getByText('USDT · CrossEx').closest('tr')!;
    expect(within(crossexRow).getByText('5.64% a year')).toBeInTheDocument();
    const hyperliquidRow = within(card).getByText('USDC · Hyperliquid').closest('tr')!;
    expect(within(hyperliquidRow).getByText('5.00% a year')).toBeInTheDocument();
  });

  it('lighter charges from the first dollar', async () => {
    show(rebalanceViews.oneBorrow.buckets);

    expect(await rows('Interest now')).toEqual([
      { name: 'Lighter', value: '$0.0017 an hour' },
      { name: '', value: '$0.04 a day' },
    ]);
  });

  it('borrow comes from liability', async () => {
    const { unmount } = show(rebalanceViews.gainOverNegativeCash.buckets);
    expect(lines('Debt')[0]).toBe('None');
    unmount();

    show(rebalanceViews.twoBorrows.buckets);
    expect((await rows('Debt')).find((row) => row.name === 'Hyperliquid')?.value).toBe('112.00');
  });

  it('interest paid per wallet', async () => {
    show(rebalanceViews.interestPaidSplit.buckets);

    expect(lines('Interest paid')).toEqual(['$1.86']);
    expect(lines('Interest paid').join(' ')).not.toMatch(/all time/);
    expect(await rows('Interest paid')).toEqual([
      { name: 'Lighter', value: '$1.55' },
      { name: 'Hyperliquid', value: '$0.31' },
    ]);
  });

  it('borrow under one dollar', async () => {
    show(rebalanceViews.borrowUnderOne.buckets);

    expect(lines('Debt')).toEqual(['0.40 USDC', 'USDC · Hyperliquid']);
    expect(await rows('Interest now')).toEqual([{ name: 'Hyperliquid', value: '$0.00 an hour' }]);
  });

  it('USDC borrow over 10,000 shows the hourly cost', async () => {
    show(withBorrow(rebalanceViews.accountA.buckets, 'USDC/HYPERLIQUID', 12_000, 0.27));

    expect(lines('Debt')[0]).toBe('12,000.00 USDC');
    expect(lines('Interest now')[0]).toBe('$0.0113 an hour');
    expect(await rows('Interest now')).toEqual([
      { name: 'Hyperliquid', value: '$0.0113 an hour' },
      { name: '', value: '$0.27 a day' },
    ]);
  });

  it('a 2,000 USDT borrow shows $0.0129 an hour', async () => {
    show(withBorrow(rebalanceViews.exampleE.buckets, 'USDT/CROSSEX', 2_000, 0.31));

    expect(lines('Debt')[0]).toBe('2,000.00 USDT');
    expect(lines('Interest now')[0]).toBe('$0.0129 an hour');
    expect(await rows('Interest now')).toEqual([
      { name: 'CrossEx', value: '$0.0129 an hour' },
      { name: '', value: '$0.31 a day' },
    ]);
  });

  it('interest an hour of $1 or more shows 2 decimals', () => {
    show(withBorrow(rebalanceViews.exampleE.buckets, 'USDT/CROSSEX', 500_000, 77.28));

    expect(lines('Interest now')[0]).toBe('$3.22 an hour');
  });

  it('interest an hour above zero and under $0.0001 reads under $0.0001', () => {
    show(withBorrow(rebalanceViews.exampleE.buckets, 'USDT/CROSSEX', 5, 0.001));

    expect(lines('Interest now')[0]).toBe('under $0.0001 an hour');
  });

  it('interest paid stays after the borrow is repaid', async () => {
    show(rebased(rebalanceViews.exampleC.buckets, { 'USDC/HYPERLIQUID': { interestPaidUsd: 3.2 } }));

    expect(lines('Interest paid')).toEqual(['$3.20']);
    expect(await rows('Interest paid')).toEqual([{ name: 'Hyperliquid', value: '$3.20' }]);
    expect(lines('Debt')[0]).toBe('None');
    expect(lines('Interest now')[0]).toBe('$0.00 an hour');
  });
});

describe('the current round', () => {
  it('round of the current step, null past the last step', () => {
    const job = rebalanceViews.accountARunning.job!;

    expect(roundOf(job)).toBe(3);
    expect(roundOf({ ...job, stepIndex: job.steps.length })).toBeNull();
  });
});

describe('route and wallet rules the card and the modal share', () => {
  it('picks the first open route, starting from the pick', () => {
    const plan = rebalanceViews.twoBorrows.plans.even;
    expect(pickedRoute(plan, null).name).toBe('mix');
    expect(pickedRoute(plan, 'convert').route).toBe(plan.routes.convert);
    expect(pickedRoute(rebalanceViews.hiddenRoute.plans.even, 'loop').name).not.toBe('loop');
  });
});

describe('the 30-day rule the card and the modal share', () => {
  const oneBorrow = rebalanceViews.oneBorrow;
  const route = pickedRoute(oneBorrow.plans.even, null).route;
  // The route repays the whole Lighter borrow, so it stops all of its interest.
  const lighterAt = (interestPerDayUsd: number) => rebased(oneBorrow.buckets, { 'USDC/LIGHTER': { interestPerDayUsd } });
  const at = (costUsd: number, savesPerDayUsd = route.savesPerDayUsd) => ({ ...route, costUsd, savesPerDayUsd });
  const plan = oneBorrow.plans.even;
  const planAs = (kind: GoalKind, noLegs = false): EvenPlan => ({
    ...plan,
    goal: kind === 'custom' ? { kind, from: 'HYPERLIQUID', to: 'LIGHTER', amount: 132 } : { kind },
    noLegs,
  });

  it('a fee up to 30 whole days of the interest it stops is worth it, and a cent more is not', () => {
    expect(isWorthIt(plan, at(3), lighterAt(0.1))).toBe(true);
    expect(isWorthIt(plan, at(3.01), lighterAt(0.1))).toBe(false);
    expect(isWorthIt(plan, at(20), lighterAt(0.1))).toBe(false);
    expect(isWorthIt(plan, at(12_000), lighterAt(400))).toBe(true);
    expect(isWorthIt(plan, at(12_000.01), lighterAt(400))).toBe(false);
    expect(worthLine(plan, at(3), lighterAt(0.1))).toEqual({ text: 'Rebalance recommended.', tone: 'act', advice: 'worth', sub: 'The fee equals 30 days of the interest it saves.' });
  });

  it('weighs the interest each wallet stops, not the daily saving the server rounds to cents', () => {
    // 114.70 USDC borrowed on Lighter at 10.95% a year costs 0.03441 a day. The server sends 0.03.
    const small = rebased(oneBorrow.buckets, {
      'USDC/LIGHTER': { cash: -114.7, equity: -114.7, borrow: 114.7, interestPerDayUsd: (114.7 * 0.1095) / 365 },
    });
    expect(worthLine(plan, at(1, 0.03), small)).toEqual({ text: 'Rebalance recommended.', tone: 'act', advice: 'worth', sub: 'The fee equals 30 days of the interest it saves.' });
    // 16 USDC costs 0.0048 a day. The server sends 0.00.
    const tiny = rebased(oneBorrow.buckets, { 'USDC/LIGHTER': { cash: -16, equity: -16, borrow: 16, interestPerDayUsd: 0.0048 } });
    expect(worthLine(plan, at(0.03, 0), tiny)).toEqual({ text: 'Rebalance recommended.', tone: 'act', advice: 'worth', sub: 'The fee equals 7 days of the interest it saves.' });
  });

  it('a wallet in profit owes its cash, not minus its equity: the route stops only the part it repays', () => {
    // Cash -500 and +200 unrealized: equity -300, but Gate lends 500. Sending 300 repays 300 of 500.
    const inProfit = rebased(oneBorrow.buckets, {
      'USDC/LIGHTER': { cash: -500, upnl: 200, equity: -300, borrow: 500, interestPerDayUsd: 0.15 },
    });
    const sends300 = (costUsd: number) => ({
      ...at(costUsd),
      after: route.after.map((w) => (w.venue === 'LIGHTER' ? { ...w, cash: -200, equity: 0 } : w)),
    });
    expect(stopsPerDayOf(sends300(3.5), inProfit)).toBeCloseTo(0.09, 10);
    expect(worthLine(plan, sends300(3.5), inProfit)?.tone).toBe('warn');
    expect(worthLine(plan, sends300(2.7), inProfit)).toEqual({
      text: 'Rebalance recommended.',
      tone: 'act',
      advice: 'worth',
      sub: 'The fee equals 30 days of the interest it saves.',
    });
  });

  it('the line and the rule never disagree at the edge: a fee just past 30 days reads not worth it', () => {
    // 1.20 against 0.03999 a day is 30.008 days, so the line would say 31 days.
    expect(isWorthIt(plan, at(1.2), lighterAt(0.03999))).toBe(false);
    expect(worthLine(plan, at(1.2), lighterAt(0.03999))?.tone).toBe('warn');
    expect(worthLine(plan, at(1.19), lighterAt(0.03999))).toEqual({
      text: 'Rebalance recommended.',
      tone: 'act',
      advice: 'worth',
      sub: 'The fee equals 30 days of the interest it saves.',
    });
  });

  it('a route that stops no interest is not worth any fee, and a free route gives no line', () => {
    const free = rebased(oneBorrow.buckets, { 'USDC/LIGHTER': { cash: -16, equity: -16, borrow: 16, interestPerDayUsd: 0.0048 } });
    const keepsBorrow = { ...at(0.46), after: route.after.map((w) => (w.venue === 'LIGHTER' ? { ...w, cash: -16, equity: -16 } : w)) };
    expect(isNotWorthIt(plan, keepsBorrow, free)).toBe(true);
    expect(isWorthIt(plan, at(0), lighterAt(0.1))).toBe(true);
    expect(worthLine(plan, at(0), lighterAt(0.1))).toBeNull();
  });

  it('says less than a day and 1 day', () => {
    expect(worthLine(plan, at(0.03), lighterAt(0.04))?.sub).toBe('The fee equals less than a day of the interest it saves.');
    expect(worthLine(plan, at(0.04), lighterAt(0.04))?.sub).toBe('The fee equals 1 day of the interest it saves.');
    expect(worthLine(plan, at(0.05), lighterAt(0.04))?.sub).toBe('The fee equals 2 days of the interest it saves.');
  });

  it('a borrow inside its free allowance keeps the blue no-interest line, whatever the goal', () => {
    const free = rebased(oneBorrow.buckets, {
      'USDC/HYPERLIQUID': { borrow: 5000, equity: -5000, cash: -5000, interestPerDayUsd: 0, ratePerYear: 0.05 },
      'USDC/LIGHTER': { borrow: 0, equity: 100, cash: 100, interestPerDayUsd: 0, imHeldUsd: 0, mmHeldUsd: 0 },
    });
    for (const goal of ['even', 'repay'] as const) {
      expect(worthLine(planAs(goal), at(20), free)).toEqual({ text: 'No interest yet. Nothing to move.', tone: 'info' });
    }
  });

  it('says no borrow with no borrow, and names the failure when a borrow rate cannot be read', () => {
    expect(isNotWorthIt(plan, at(20), rebalanceViews.accountB.buckets)).toBe(false);
    expect(worthLine(plan, at(20), rebalanceViews.accountB.buckets)).toEqual({ text: 'No debt. Nothing to move.', tone: 'info' });
    const unknown = rebased(oneBorrow.buckets, { 'USDC/LIGHTER': { ratePerYear: null, interestPerDayUsd: 0 } });
    expect(isNotWorthIt(plan, at(20), unknown)).toBe(false);
    // An unreadable rate is an error, not silence: the dialog still prices a fee.
    expect(worthLine(plan, at(20), unknown)).toEqual({ text: 'Could not read the interest rate on the debt. Check the fee before you move anything.', tone: 'warn' });
  });

  it('with no legs the borrow blocks a withdrawal, so no fee is weighed — whatever goal asks', () => {
    const withdrawBlocked = { text: 'Clear debt recommended.', tone: 'act', advice: 'worth', sub: 'You cannot withdraw cash while a wallet is in debt.' };
    for (const goal of ['repay', 'custom', 'even'] as const) {
      expect(worthLine(planAs(goal, true), at(3), lighterAt(0.1))).toEqual(withdrawBlocked);
    }
    // A fee that dwarfs the interest still says repay: the cash is stuck either way.
    expect(worthLine(planAs('repay', true), at(500), lighterAt(0.1))).toEqual(withdrawBlocked);
  });

  it('with legs the fee-versus-interest weighing applies to a custom move as well', () => {
    expect(worthLine(planAs('custom'), at(3), lighterAt(0.1))?.sub).toBe('The fee equals 30 days of the interest it saves.');
    expect(worthLine(planAs('custom'), at(500), lighterAt(0.1))?.tone).toBe('warn');
  });
});

describe('total cost counts the profit step', () => {
  const pickedOf = (view: RebalanceView, goal: 'even' | 'repay' = 'even') => {
    const plan = view.plans[goal];
    return { plan, route: pickedRoute(plan, null).route, buckets: view.buckets };
  };
  const wholeDays = (view: RebalanceView, goal: 'even' | 'repay' = 'even') => {
    const { plan, route, buckets } = pickedOf(view, goal);
    return Math.ceil(paybackDays(plan, route, buckets) ?? Number.NaN);
  };

  it('total cost is step 1 fees plus its price impact plus the route cost', () => {
    const { plan, route } = pickedOf(rebalanceViews.ownerBook);
    expect(realizeFeeUsd(plan)).toBeCloseTo(102.39, 2);
    expect(realizeImpactUsd(plan)).toBeCloseTo(18.88, 2);
    expect(Math.abs(totalCostUsd(plan, route) - (102.39 + 18.88 + route.costUsd))).toBeLessThan(0.01);
  });

  it('total cost at $6M of book counts both Converts and both legs', () => {
    const { plan, route } = pickedOf(rebalanceViews.ownerConvertSplit, 'repay');
    expect(realizeFeeUsd(plan)).toBeCloseTo(1591.91 * 2 + 1911, 2);
    expect(realizeImpactUsd(plan)).toBeCloseTo(557.87 + 557.86, 2);
    expect(Math.abs(totalCostUsd(plan, route) - (5094.82 + 1115.73 + route.costUsd))).toBeLessThan(0.01);
    expect(wholeDays(rebalanceViews.ownerConvertSplit, 'repay')).toBe(25);
  });

  it('a plan with no profit step costs the route alone', () => {
    const { plan, route } = pickedOf(rebalanceViews.oneBorrow);
    expect(realizeFeeUsd(plan)).toBe(0);
    expect(realizeImpactUsd(plan)).toBe(0);
    expect(totalCostUsd(plan, route)).toBe(route.costUsd);
  });

  it('payback days count step 1: 26 on the owner book, 57 with ETH up, 45 not worth it', () => {
    expect(wholeDays(rebalanceViews.ownerBook)).toBe(26);
    expect(wholeDays(rebalanceViews.ethUp)).toBe(57);
    expect(wholeDays(rebalanceViews.notWorthIt, 'repay')).toBe(45);
  });

  it('the card verdict gives the same days as the modal', () => {
    const { plan, route, buckets } = pickedOf(rebalanceViews.ethUp);
    expect(worthLine(plan, route, buckets)).toEqual({
      text: 'Not worth it yet.',
      tone: 'warn',
      advice: 'notWorth',
    });
    const owner = pickedOf(rebalanceViews.ownerBook);
    expect(worthLine(owner.plan, owner.route, owner.buckets)?.sub).toBe('The fee equals 26 days of the interest it saves.');
  });

  it('worth it at 30 days or less, not worth it yet above', () => {
    const chip = (view: RebalanceView, goal: 'even' | 'repay' = 'even') => {
      const { plan, route, buckets } = pickedOf(view, goal);
      return worthChip(plan, route, buckets);
    };
    expect(chip(rebalanceViews.ownerBook)).toBe('worth');
    expect(chip(rebalanceViews.ethUp)).toBe('notYet');
    expect(chip(rebalanceViews.notWorthIt, 'repay')).toBe('notYet');
    expect(chip(rebalanceViews.accountB)).toBeNull();
  });

  it('a route with no steps after step 1 still gets a verdict from step 1 alone', () => {
    const { plan, route, buckets } = pickedOf(rebalanceViews.ownerBook);
    const empty = { ...route, costUsd: 0, priceImpactUsd: 0, steps: [] };
    expect(totalCostUsd(plan, empty)).toBeCloseTo(121.27, 2);
    expect(Math.ceil(paybackDays(plan, empty, buckets) ?? Number.NaN)).toBe(25);
    expect(worthChip(plan, empty, buckets)).toBe('worth');
  });
});

describe('the fee cell', () => {
  const rowText = (view: RebalanceView, route: 'loop' | 'convert') =>
    render(<RouteRow route={route} plan={view.plans.even} checked={false} onPick={() => {}} />).container.textContent;

  it('route rows show the total cost, then the fee and price impact under it', () => {
    const plan = rebalanceViews.ownerBook.plans.even;
    for (const route of ['loop', 'convert'] as const) {
      const { feeUsd, impactUsd, totalUsd } = costPartsUsd(plan, plan.routes[route]!);
      const row = rowText(rebalanceViews.ownerBook, route);
      expect(feeUsd + impactUsd).toBeCloseTo(totalUsd, 6);
      expect(row).toContain(fmtUsd(totalUsd));
      expect(row).toContain(`Fee ${fmtUsd(feeUsd)} · Price impact ${fmtUsd(impactUsd)}`);
    }
    const flat = rebalanceViews.accountA.plans.even;
    render(<RouteRow route="convert" plan={flat} checked={false} onPick={() => {}} />);
    expect(screen.getByText(/Price impact \$0\.00/)).toBeInTheDocument();
  });

  it.each([
    [13.11, 3, '+$10.11', 'Fee $3.00 · Price impact +$13.11', 'text-emerald-400'],
    [13.09, 23.85, '−$10.76', 'Fee $23.85 · Price impact +$13.09', 'text-rose-400'],
  ])('a price gain of %d on a fee of %d reads as %s', (priceGainUsd, costUsd, total, parts, tone) => {
    const base = rebalanceViews.accountA.plans.even;
    const plan = { ...base, realize: null, routes: { ...base.routes, convert: { ...base.routes.convert, available: true, reason: null, costUsd, priceImpactUsd: 0, priceGainUsd } } };
    const { container } = render(<RouteRow route="convert" plan={plan} checked={false} signs onPick={() => {}} />);
    expect(container.textContent).toContain(total);
    expect(container.textContent).toContain(parts);
    expect(screen.getByText(total)).toHaveClass(tone);
    expect(hasGain({ ...plan, routes: { ...plan.routes, mix: null, loop: null } })).toBe(priceGainUsd > costUsd);
    expect(totalCostUsd(plan, plan.routes.convert)).toBe(costUsd);
  });

  it('a route that gains is worth it, and reads no days of interest', () => {
    const { plan, route, buckets } = { plan: rebalanceViews.twoBorrows.plans.repay, route: rebalanceViews.twoBorrows.plans.repay.routes.convert, buckets: rebalanceViews.twoBorrows.buckets };
    const gains = { ...route, priceGainUsd: route.costUsd + 5 };
    expect(isWorthIt(plan, gains, buckets)).toBe(true);
    expect(worthLine(plan, gains, buckets)).toEqual({ text: 'Clear debt recommended.', tone: 'act', advice: 'worth' });
  });
});

describe('defaultGoal — the card leads with whatever is worth doing', () => {
  const view = rebalanceViews.twoBorrows;
  const dear = (plan: typeof view.plans.even, costUsd: number) => ({
    ...plan,
    routes: Object.fromEntries(
      Object.entries(plan.routes).map(([k, r]) => [k, r && { ...r, costUsd }]),
    ) as typeof plan.routes,
  });

  it('leads with the preset whose verdict asks for the move', () => {
    // Both have work; only clearing the debt is worth its fee.
    const plans = { ...view.plans, even: dear(view.plans.even, 500), repay: dear(view.plans.even, 0.5) };
    expect(defaultGoal({ ...view, plans })).toBe('repay');
  });

  it('keeps Rebalance when it is worth doing', () => {
    const plans = { ...view.plans, even: dear(view.plans.even, 0.5), repay: dear(view.plans.even, 0.5) };
    expect(defaultGoal({ ...view, plans })).toBe('even');
  });

  it('keeps Rebalance when neither is worth doing', () => {
    const plans = { ...view.plans, even: dear(view.plans.even, 500), repay: dear(view.plans.even, 500) };
    expect(defaultGoal({ ...view, plans })).toBe('even');
  });

  it('falls to the preset that has anything to do at all', () => {
    const idle = { ...view.plans.even, balanced: true };
    const busy = dear(view.plans.even, 0.5);
    expect(defaultGoal({ ...view, plans: { ...view.plans, even: idle, repay: busy } })).toBe('repay');
    expect(defaultGoal({ ...view, plans: { ...view.plans, even: busy, repay: idle } })).toBe('even');
    // Nothing to do anywhere keeps the feature's own name.
    expect(defaultGoal({ ...view, plans: { ...view.plans, even: idle, repay: idle } })).toBe('even');
  });
});

describe('Borrow info hover', () => {
  it('shows the three canvas lines in order, and no wallet or route table', async () => {
    const user = userEvent.setup();
    render(<RebalanceInfo />);
    const trigger = screen.getByRole('button', { name: 'Clear debt' });
    await user.hover(trigger);
    const card = await screen.findByRole('tooltip');
    expect([...card.querySelectorAll('p')].map((p) => p.textContent)).toEqual([
      'A wallet below zero is in debt to CrossEx and pays interest on it.',
      'Clear debt lists every way to clear it and what each costs. If cash is short, it picks Realize uPnL, then a transfer.',
      'Realize uPnL closes and reopens a leg in profit. Its uPnL becomes cash. Size and pair PnL unchanged, except fees.',
    ]);
    expect(card.querySelector('table')).toBeNull();
  });
});
