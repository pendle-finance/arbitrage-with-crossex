import type { Snapshot } from './types';

/** The backend refuses a request body over 100 KB (102,400 bytes). The budget
 * leaves room for the rest of the body and for the backend's own count. */
export const SNAPSHOT_BUDGET_BYTES = 90_000;

export interface FittedSnapshot {
  snapshot: Snapshot;
  /** Size of the snapshot as read, before any row was left out. */
  bytes: number;
  /** Position rows (deals, perps, Boros) kept, out of the total. */
  kept: number;
  total: number;
}

const sizeOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/**
 * Leaves out the smallest positions until the snapshot fits the budget, so a
 * very large book still sends its largest positions, its totals and its
 * liquidation lines instead of nothing.
 */
export function fitSnapshot(snapshot: Snapshot, budget = SNAPSHOT_BUDGET_BYTES): FittedSnapshot {
  const bytes = sizeOf(snapshot);
  const rows: Array<{ row: object; usd: number }> = [
    ...(snapshot.deals ?? []).map((row) => ({ row, usd: Math.abs(row.notionalUsd) })),
    ...(snapshot.perps ?? []).map((row) => ({ row, usd: Math.abs(row.notionalUsd ?? 0) })),
    ...(snapshot.boros ?? []).map((row) => ({ row, usd: Math.abs(row.notionalUsd) })),
  ];
  const total = rows.length;
  if (bytes <= budget) return { snapshot, bytes, kept: total, total };

  const left = new Set<object>();
  let size = bytes;
  for (const { row } of [...rows].sort((a, b) => a.usd - b.usd)) {
    if (size <= budget) break;
    left.add(row);
    // The row and the comma before it.
    size -= sizeOf(row) + 1;
  }
  const keep = <T extends object>(list: T[] | null): T[] | null => list && list.filter((row) => !left.has(row));
  return {
    snapshot: { ...snapshot, deals: keep(snapshot.deals), perps: keep(snapshot.perps), boros: keep(snapshot.boros) },
    bytes,
    kept: total - left.size,
    total,
  };
}
