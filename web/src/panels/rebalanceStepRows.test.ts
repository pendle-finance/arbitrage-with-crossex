import { describe, expect, it } from 'vitest';
import type { RebalanceJob, RebalanceStep } from '../api/types';
import { rebalanceViews } from '../test/fixtures';
import { jobSecondsLeft, roundSeconds } from './rebalanceStepRows';

const NOW = 10_000_000;

function job(rounds: { status: RebalanceStep['status']; startedAt?: number }[], convertAfter: boolean): RebalanceJob {
  const base = rebalanceViews.accountARunning.job!;
  const template = base.steps.find((step) => step.round !== null)!;
  const steps = rounds.map((round, i) => ({ ...template, round: i + 1, status: round.status, startedAt: round.startedAt ?? null, doneAt: round.status === 'done' ? NOW : null }));
  const convert = { ...template, name: 'Convert', round: null, status: 'pending', startedAt: null, doneAt: null } as RebalanceStep;
  const all = convertAfter ? [...steps, convert] : steps;
  return { ...base, status: 'running', steps: all, stepIndex: rounds.findIndex((round) => round.status === 'running') };
}

describe('jobSecondsLeft', () => {
  const each = (): number => {
    const step = rebalanceViews.accountARunning.job!.steps.find((s) => s.round !== null)!;
    return roundSeconds(step.from, step.to);
  };

  it('is the running round left plus the pending rounds, however long the done rounds took', () => {
    const running = job([{ status: 'done' }, { status: 'done' }, { status: 'running', startedAt: NOW - 39_000 }, { status: 'pending' }], true);
    expect(jobSecondsLeft(running, NOW)).toBeCloseTo(each() - 39 + each(), 6);
  });

  it('a round past its estimate adds nothing, so only the pending rounds remain', () => {
    const late = job([{ status: 'running', startedAt: NOW - 2 * each() * 1000 }, { status: 'pending' }], false);
    expect(jobSecondsLeft(late, NOW)).toBeCloseTo(each(), 6);
  });

  it('the last round shows its own time left, not less', () => {
    const last = job([{ status: 'done' }, { status: 'done' }, { status: 'done' }, { status: 'running', startedAt: NOW - 39_000 }], true);
    expect(jobSecondsLeft(last, NOW)).toBeCloseTo(each() - 39, 6);
  });
});
