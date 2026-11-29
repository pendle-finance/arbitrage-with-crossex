import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { StepRow } from './RebalanceBits';
import { PlanSteps, StepsFold } from './RebalancePlanBits';

const step = (key: string, state: StepRow['state']): StepRow =>
  ({ key, coin: 'USDT', text: `step ${key}`, sub: null, right: '1s', state, progress: null }) as unknown as StepRow;

describe('StepsFold', () => {
  it('starts folded and folds even one step', () => {
    render(<StepsFold rows={[step('a', 'pending')]} />);
    const toggle = screen.getByRole('button', { name: 'Show steps' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('step a')).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText('step a')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide steps' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('keeps a running step in sight while folded', () => {
    render(<StepsFold rows={[step('a', 'done'), step('b', 'running')]} />);
    expect(screen.queryByText('step a')).toBeNull();
    expect(screen.getByText('step b')).toBeInTheDocument();
  });
});

describe('PlanSteps', () => {
  it('folds its rows behind Show steps', () => {
    render(<PlanSteps rows={[{ key: 'a', icon: null, text: 'Sell 1 ETH', usd: 2 }]} />);
    expect(screen.queryByText('Sell 1 ETH')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show steps' }));
    expect(screen.getByText('Sell 1 ETH')).toBeInTheDocument();
    expect(screen.getByText('Cost')).toBeInTheDocument();
  });
});
