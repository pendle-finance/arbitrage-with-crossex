import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useRecentMean } from './useRecentMean';

const setup = () => {
  const hook = renderHook(({ at }: { at: number | null }) => useRecentMean(at), { initialProps: { at: 0 as number | null } });
  return (at: number | null, value: number, sizes = [10], key = 'clear') => {
    hook.rerender({ at });
    return hook.result.current(key, sizes, value);
  };
};

describe('useRecentMean', () => {
  it('averages the reads there are, and drops one a minute old', () => {
    const read = setup();
    expect(read(0, 2)).toBe(2);
    expect(read(10_000, 8)).toBe(5);
    expect(read(60_000, 2)).toBe(5);
    expect(read(70_000, 2)).toBe(2);
  });

  it('counts a read once, however often the screen draws', () => {
    const read = setup();
    read(0, 2);
    read(0, 2);
    read(0, 2);
    expect(read(10_000, 8)).toBe(5);
  });

  it('a read at another size, or of another choice, is left out', () => {
    const read = setup();
    read(0, 2, [10]);
    expect(read(10_000, 40, [20])).toBe(40);
    expect(read(20_000, 8, [10.5])).toBe(5);
    expect(read(20_000, 1, [10], 'all')).toBe(1);
    expect(read(30_000, 3, [10, 4])).toBe(3);
  });

  it('with no read yet, shows the average without keeping the figure', () => {
    const read = setup();
    expect(read(null, 9)).toBe(9);
    read(0, 2);
    expect(read(null, 9)).toBe(2);
    expect(read(10_000, 4)).toBe(3);
  });
});
