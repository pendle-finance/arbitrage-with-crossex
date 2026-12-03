import type { Pool, RebalanceBucket, RoutePlan } from '../api/types';
import { borrowingBuckets } from '../lib/borrow';
import { poolKey } from './rebalanceCopy';
import { borrowLeftOf, keyOf, sharedCoin } from './RebalanceHovers';

export const bucketOf = (buckets: RebalanceBucket[], pool: Pool) => buckets.find((b) => keyOf(b) === poolKey(pool));
export const unique = (pools: Pool[]): Pool[] => [...new Set(pools)];

export function flowOf(buckets: RebalanceBucket[], route: RoutePlan, to: Pool[]) {
  const borrowing = borrowingBuckets(buckets).filter((b) => to.some((pool) => keyOf(b) === poolKey(pool)));
  const left = borrowing.reduce((total, b) => {
    const after = route.after.find((w) => keyOf(w) === keyOf(b));
    return total + (after ? borrowLeftOf(b, after) : b.borrow);
  }, 0);
  return { borrowCoin: sharedCoin(borrowing), hasBorrow: borrowing.length > 0, left };
}
