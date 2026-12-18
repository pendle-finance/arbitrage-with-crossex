import { useRef } from 'react';

const WINDOW_MS = 60_000;
const SAME_SIZE = 0.1;

interface Read {
  at: number;
  sizes: number[];
  value: number;
}

export type RecentMean = (key: string, sizes: number[], value: number) => number;

const sameSizes = (a: number[], b: number[]): boolean =>
  a.length === b.length && a.every((size, index) => Math.abs(size - b[index]) <= SAME_SIZE * Math.abs(b[index]));

/**
 * The mean of a figure over the reads of the last minute, so one thin book
 * does not make it jump. `readAt` is when the read shown now landed, null
 * while there is none: the figure is then averaged but not kept. A read at
 * another size is left out, so a new amount is never averaged with the old.
 */
export function useRecentMean(readAt: number | null): RecentMean {
  const kept = useRef(new Map<string, Read[]>());
  return (key, sizes, value) => {
    const reads = kept.current.get(key) ?? [];
    if (readAt !== null && !reads.some((read) => read.at === readAt)) {
      const recent = [...reads, { at: readAt, sizes, value }].filter((read) => read.at > readAt - WINDOW_MS);
      kept.current.set(key, recent);
      return meanOf(recent, sizes, value);
    }
    return meanOf(reads, sizes, value);
  };
}

function meanOf(reads: Read[], sizes: number[], value: number): number {
  const same = reads.filter((read) => sameSizes(read.sizes, sizes));
  return same.length > 0 ? same.reduce((total, read) => total + read.value, 0) / same.length : value;
}
