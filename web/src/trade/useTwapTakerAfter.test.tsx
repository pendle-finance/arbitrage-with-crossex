import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { TwapInput } from '../api/types';
import { twapTakerCapSec, useTakerAfter, useTwapTakerAfter } from './useTwapTakerAfter';

function useBoth(props: { on: boolean; planSec: number | null; input: TwapInput }) {
  const taker = useTakerAfter();
  const blocked = useTwapTakerAfter(taker, props.on, props.planSec, props.input);
  return { taker, blocked };
}

describe('Taker after under TWAP', () => {
  it('is 80% of the interval read off the duration and the slices', () => {
    expect(twapTakerCapSec({ durationSec: 4 * 3_600, slices: 12 })).toBe(960);
    expect(twapTakerCapSec({ durationSec: 3_600 })).toBeNull();
  });

  it('turning TWAP on sets Custom at the cap before any plan answers', () => {
    const { result, rerender } = renderHook(useBoth, { initialProps: { on: false, planSec: null, input: { durationSec: 4 * 3_600, slices: 12 } } });
    expect(result.current.taker.takerAfter).toEqual({ kind: '5m', sec: 300 });
    rerender({ on: true, planSec: null, input: { durationSec: 4 * 3_600, slices: 12 } });
    expect(result.current.taker.takerAfter).toEqual({ kind: 'custom', sec: 960 });
  });

  it('a preset picked before TWAP over the cap moves to Custom at the cap', () => {
    const input = { durationSec: 3_600, slices: 12 };
    const { result, rerender } = renderHook(useBoth, { initialProps: { on: false, planSec: null, input } });
    act(() => result.current.taker.pick({ kind: '10m', sec: 600 }));
    rerender({ on: true, planSec: null, input });
    expect(result.current.taker.takerAfter).toEqual({ kind: 'custom', sec: 240 });
    expect(result.current.blocked).toBe(false);
  });

  it('a new duration or slice count resets a pick; a plan answer leaves it', () => {
    const input = { durationSec: 4 * 3_600, slices: 12 };
    const { result, rerender } = renderHook(useBoth, { initialProps: { on: true, planSec: 960, input } });
    act(() => result.current.taker.pick({ kind: 'never', sec: null }));
    rerender({ on: true, planSec: 900, input });
    expect(result.current.taker.takerAfter).toEqual({ kind: 'never', sec: null });
    rerender({ on: true, planSec: 900, input: { durationSec: 2 * 3_600, slices: 12 } });
    expect(result.current.taker.takerAfter).toEqual({ kind: 'custom', sec: 480 });
  });

  it('the plan bounds the cap when the server splits into more slices', () => {
    const { result } = renderHook(useBoth, { initialProps: { on: true, planSec: 600, input: { durationSec: 4 * 3_600, slices: 12 } } });
    expect(result.current.taker.takerAfter).toEqual({ kind: 'custom', sec: 600 });
  });
});
