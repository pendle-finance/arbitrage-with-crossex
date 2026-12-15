import { useEffect, useRef, useState } from 'react';
import type { TwapInput } from '../api/types';
import { takerAfterSec, type TakerAfter } from './MakerSettings';

const TAKER_AFTER_DEFAULT: TakerAfter = { kind: '5m', sec: 300 };

export interface TakerAfterState {
  takerAfter: TakerAfter;
  sec: number | null;
  picked: boolean;
  pick: (v: TakerAfter) => void;
  follow: (v: TakerAfter) => void;
}

export function useTakerAfter(): TakerAfterState {
  const [takerAfter, setTakerAfter] = useState<TakerAfter>(TAKER_AFTER_DEFAULT);
  const [picked, setPicked] = useState(false);
  return {
    takerAfter,
    sec: takerAfterSec(takerAfter),
    picked,
    pick: (v) => {
      setTakerAfter(v);
      setPicked(true);
    },
    follow: (v) => {
      setTakerAfter(v);
      setPicked(false);
    },
  };
}

/** Mirrors the server's TAKER_AFTER_RATIO (src/core/twap.ts). */
const TAKER_AFTER_RATIO = 0.8;

/** The longest a TWAP slice may rest before taker: 80% of its interval, as
 * the server caps it. */
export function twapTakerCapSec(input: TwapInput): number | null {
  const { durationSec, slices } = input;
  if (durationSec === undefined || slices === undefined || !(slices > 0)) return null;
  return Math.floor((durationSec / slices) * TAKER_AFTER_RATIO);
}

/**
 * While TWAP is on, Taker after follows the slice interval: any change to the
 * duration or the slice count sets it to Custom at 80% of the new interval,
 * read off the typed inputs so it moves before the plan answers. The plan's
 * own cap bounds it when the server split the order into more slices. A pick
 * stays until the next change to the duration or slices.
 */
export function useTwapTakerAfter(taker: TakerAfterState, twapOn: boolean, planTakerSec: number | null, input: TwapInput): boolean {
  const { takerAfter, sec, picked, follow } = taker;
  const typedCap = twapTakerCapSec(input);
  const capSec = typedCap === null ? planTakerSec : planTakerSec === null ? typedCap : Math.min(typedCap, planTakerSec);
  // A new duration or slice count resets Taker after, a pick included; a plan
  // answer only moves a value the trader did not pick, or a preset over the cap.
  const typed = useRef(typedCap);
  useEffect(() => {
    const retyped = typed.current !== typedCap;
    typed.current = typedCap;
    if (!twapOn) {
      if (!picked) follow(TAKER_AFTER_DEFAULT);
      return;
    }
    if (capSec === null) return;
    const presetOver = takerAfter.kind !== 'custom' && sec !== null && sec > capSec;
    if (retyped || !picked || presetOver) follow({ kind: 'custom', sec: capSec });
  }, [twapOn, typedCap, capSec]);
  const cap = twapOn ? capSec : null;
  return (takerAfter.kind === 'custom' && takerAfter.sec === null) || (cap !== null && sec !== null && sec > cap);
}
