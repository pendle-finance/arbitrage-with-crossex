import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { rebalanceViews, rebased } from '../test/fixtures';
import { RealizeTally } from './ClearDebtSteps';

describe('RealizeTally', () => {
  it('names the route alone on an off Continue that clears nothing yet', () => {
    // A $22 debt with no cash to move yet: the route clears nothing.
    const base = rebalanceViews.exampleC;
    const view = {
      ...base,
      buckets: rebased(base.buckets, {
        'USDT/CROSSEX': { cash: -22.18, upnl: 0, equity: -22.18, borrow: 22.18, imHeldUsd: 4.44, mmHeldUsd: 2.22, interestPerDayUsd: 0.04, ratePerYear: 0.06 },
      }),
      plans: { ...base.plans, repay: { ...base.plans.repay, balanced: true } },
    };
    render(<RealizeTally view={view} route="convert" onContinue={() => {}} />);
    const next = screen.getByRole('button', { name: /^Continue to/ });
    expect(next).toBeDisabled();
    expect(next).not.toHaveTextContent('%');
  });
});
