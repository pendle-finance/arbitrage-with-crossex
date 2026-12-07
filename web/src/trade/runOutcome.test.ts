import { describe, expect, it } from 'vitest';
import type { RunLegView } from '../api/types';
import { makeDealView } from '../test/fixtures';
import { dealLegs, leftAfter, nextSizeOf, outcomeOf, type RunLeg, sameQty, twapLegs } from './runOutcome';

const legs = (...rows: [asked: number, filled: number][]): RunLeg[] =>
  rows.map(([asked, filled], i) => ({ side: i === 0 ? 'LONG' : 'SHORT', asked, filled }));

const twap = (status: 'done' | 'abandoned', planned: string, ...filled: string[]) =>
  twapLegs({
    status,
    legs: filled.map((filledQty, i) => ({ side: i === 0 ? 'LONG' : 'SHORT', plannedQty: planned, filledQty }) as RunLegView),
  });

describe('outcomeOf', () => {
  it.each([
    ['a single, all of it', legs([10, 10]), 'done'],
    ['a single, part of it', legs([10, 4]), 'part'],
    ['a single, nothing', legs([10, 0]), 'stopped'],
    ['a pair, all of it', legs([10, 10], [10, 10]), 'done'],
    ['a pair with a gap', legs([10, 10], [10, 7]), 'part'],
    ['a pair cut short with no gap', legs([10, 5], [10, 5]), 'part'],
    ['a split close with one leg closed', legs([10, 10], [12, 0]), 'part'],
    ['a split close, both closed', legs([10, 10], [12, 12]), 'done'],
    ['a TWAP done with a rest under one lot', twap('done', '10', '9.9995', '9.9995'), 'done'],
    ['a TWAP done with a gap', twap('done', '10', '10', '9.9'), 'part'],
    ['a TWAP stopped half way', twap('abandoned', '10', '5', '5'), 'part'],
    ['a TWAP stopped with one leg open', twap('abandoned', '10', '10', '0'), 'part'],
    ['a TWAP stopped with nothing filled', twap('abandoned', '10', '0', '0'), 'stopped'],
    ['a TWAP stopped after everything filled', twap('abandoned', '10', '10', '10'), 'done'],
    ['no leg read yet', [], 'stopped'],
  ])('%s', (_, run, outcome) => {
    expect(outcomeOf(run)).toBe(outcome);
  });

  it('three slices of 0.1 against 0.3, over or under by float noise, are done', () => {
    const sum = 0.1 + 0.1 + 0.1;
    expect(sum).not.toBe(0.3);
    expect(outcomeOf(legs([0.3, sum]))).toBe('done');
    expect(outcomeOf(legs([sum, 0.3]))).toBe('done');
  });

  it('two legs of a done TWAP that differ only by float noise are done', () => {
    expect(outcomeOf(twap('done', '0.6', String(0.1 + 0.2 + 0.3), String(0.3 + 0.2 + 0.1)))).toBe('done');
    expect(sameQty(0.1 + 0.2 + 0.3, 0.3 + 0.2 + 0.1)).toBe(true);
  });

  it('a gap of one small lot is a gap, also on a large order', () => {
    expect(outcomeOf(legs([0.3, 0.29999]))).toBe('part');
    expect(outcomeOf(legs([2_400.1234, 2_400.1234], [2_400.1234, 2_400.1233]))).toBe('part');
    expect(sameQty(2_400.1234, 2_400.1233)).toBe(false);
  });
});

describe('dealLegs', () => {
  it('a single order is one leg, whatever the projection calls not hedged', () => {
    const view = makeDealView({ pair: { b: null, targetQty: '10' }, projection: { aFilled: '10', bFilled: '0', unhedged: '10' } });
    expect(outcomeOf(dealLegs(view))).toBe('done');
  });

  it('names the position each leg changes, not its order side', () => {
    const base = makeDealView();
    const close = makeDealView({ pair: { a: { ...base.pair.a, side: 'SELL', reduceOnly: true }, b: null } });
    expect(dealLegs(close).map((l) => l.side)).toEqual(['LONG']);
  });
});

describe('the hedge still to open', () => {
  const run = (left: { LONG: number; SHORT: number }, size: number, sent: number, long: [number, number], short: [number, number]) =>
    leftAfter(left, size, sent, legs(long, short));

  it('50 of 100 leaves 50, and the second 50 leaves nothing', () => {
    const left = run({ LONG: 100, SHORT: 100 }, 100, 100, [100, 50], [100, 50]);
    expect(nextSizeOf(left)).toBe(50);
    expect(run(left, 100, 50, [50, 50], [50, 50])).toEqual({ LONG: 0, SHORT: 0 });
  });

  it('tries add up: 3 of 10, then 4 of the 7 left, leaves 3', () => {
    const first = run({ LONG: 10, SHORT: 10 }, 10, 10, [10, 3], [10, 3]);
    expect(nextSizeOf(first)).toBe(7);
    const second = run(first, 10, 7, [7, 4], [7, 4]);
    expect(nextSizeOf(second)).toBe(3);
    expect(run(second, 10, 3, [3, 3], [3, 3])).toEqual({ LONG: 0, SHORT: 0 });
  });

  it('tries add up for a dollar size filled in coins: $300 of $1,000, then $400 of the $700 left, leaves $300', () => {
    const first = run({ LONG: 1_000, SHORT: 1_000 }, 1_000, 1_000, [25, 7.5], [25, 7.5]);
    expect(nextSizeOf(first)).toBe(700);
    const second = run(first, 1_000, 700, [17.5, 10], [17.5, 10]);
    expect(nextSizeOf(second)).toBe(300);
  });

  it('nothing filled leaves the whole size', () => {
    expect(nextSizeOf(run({ LONG: 100, SHORT: 100 }, 100, 100, [100, 0], [100, 0]))).toBe(100);
  });

  it('legs filled apart: the next size never opens the fuller leg past the plan', () => {
    const left = run({ LONG: 100, SHORT: 100 }, 100, 100, [100, 60], [100, 40]);
    expect(left).toEqual({ LONG: 40, SHORT: 60 });
    expect(nextSizeOf(left)).toBe(40);
    const after = run(left, 100, 40, [40, 40], [40, 40]);
    expect(after).toEqual({ LONG: 0, SHORT: 20 });
    expect(nextSizeOf(after)).toBe(0);
  });

  it('a dollar size takes its share from the coin fill', () => {
    expect(nextSizeOf(run({ LONG: 1_000, SHORT: 1_000 }, 1_000, 1_000, [0.4, 0.1], [0.4, 0.1]))).toBe(750);
  });

  it('a size the box rounds leaves no crumb', () => {
    const left = run({ LONG: 100, SHORT: 100 }, 100, 100, [3, 2], [3, 2]);
    const sent = nextSizeOf(left);
    expect(sent).toBe(33.333333);
    expect(run(left, 100, sent, [33.33, 33.33], [33.33, 33.33])).toEqual({ LONG: 0, SHORT: 0 });
  });

  it('float noise in the fills leaves no crumb', () => {
    const sum = 0.1 + 0.2;
    expect(run({ LONG: 0.3, SHORT: 0.3 }, 0.3, 0.3, [sum, 0.3], [0.3, sum])).toEqual({ LONG: 0, SHORT: 0 });
  });
});
