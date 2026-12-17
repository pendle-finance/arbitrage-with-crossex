import { STABLE_COIN_RE } from '../routes/assetView';
import type { Snapshot, SnapshotBalance } from './types';

/** The backend refuses a request body over 100 KB (102,400 bytes). The budget
 * leaves room for the rest of the body and for the backend's own count. */
export const SNAPSHOT_BUDGET_BYTES = 90_000;

export const FIT_SECTIONS = ['deals', 'perps', 'boros', 'balances', 'borosAccounts'] as const;
export type FitSection = (typeof FIT_SECTIONS)[number];

export interface SectionCount {
  kept: number;
  total: number;
}

type Fittable = Pick<Snapshot, Exclude<FitSection, 'deals'>> & { deals: Array<{ notionalUsd: number }> | null };

export interface FittedSnapshot<S extends Fittable = Snapshot> {
  snapshot: S;
  /** Size of the snapshot as read, before any row was left out. */
  bytes: number;
  /** Position rows (deals, perps, Boros) kept, out of the total. */
  kept: number;
  total: number;
  omitted: Partial<Record<FitSection, SectionCount>>;
}

export const sizeOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

function balanceUsdOf(snapshot: Fittable, row: SnapshotBalance): number | null {
  if (row.equity === null) return null;
  if (STABLE_COIN_RE.test(row.coin)) return Math.abs(row.equity);
  const mark = (snapshot.perps ?? []).find((p) => p.coin === row.coin && p.markPrice !== null)?.markPrice;
  return mark === undefined || mark === null ? null : Math.abs(row.equity * mark);
}

export function fitSnapshot<S extends Fittable>(snapshot: S, budget = SNAPSHOT_BUDGET_BYTES): FittedSnapshot<S> {
  const bytes = sizeOf(snapshot);
  const positions: Array<{ row: object; usd: number }> = [
    ...(snapshot.deals ?? []).map((row) => ({ row, usd: Math.abs(row.notionalUsd) })),
    ...(snapshot.perps ?? []).map((row) => ({ row, usd: Math.abs(row.notionalUsd ?? 0) })),
    ...(snapshot.boros ?? []).map((row) => ({ row, usd: Math.abs(row.notionalUsd) })),
  ];
  const total = positions.length;
  if (bytes <= budget) return { snapshot, bytes, kept: total, total, omitted: {} };

  const balances = (snapshot.balances ?? []).map((row) => ({ row, usd: balanceUsdOf(snapshot, row) }));
  const order: object[] = [
    ...[...positions].sort((a, b) => a.usd - b.usd).map((p) => p.row),
    ...balances
      .filter((b): b is { row: SnapshotBalance; usd: number } => b.usd !== null)
      .sort((a, b) => a.usd - b.usd)
      .map((b) => b.row),
    ...balances.filter((b) => b.usd === null).map((b) => b.row),
    ...[...(snapshot.borosAccounts ?? [])].sort((a, b) => Math.abs(a.equityUsd ?? 0) - Math.abs(b.equityUsd ?? 0)),
  ];
  const left = new Set<object>();
  let size = bytes;
  for (const row of order) {
    if (size <= budget) break;
    left.add(row);
    size -= sizeOf(row) + 1;
  }
  const keep = <T extends object>(list: T[] | null): T[] | null => list && list.filter((row) => !left.has(row));
  const fitted: S = {
    ...snapshot,
    deals: keep(snapshot.deals),
    perps: keep(snapshot.perps),
    boros: keep(snapshot.boros),
    balances: keep(snapshot.balances),
    borosAccounts: keep(snapshot.borosAccounts),
  };
  const omitted: Partial<Record<FitSection, SectionCount>> = {};
  for (const section of FIT_SECTIONS) {
    const had = snapshot[section]?.length ?? 0;
    const has = fitted[section]?.length ?? 0;
    if (has < had) omitted[section] = { kept: has, total: had };
  }
  const leftPositions = positions.filter((p) => left.has(p.row)).length;
  return { snapshot: fitted, bytes, kept: total - leftPositions, total, omitted };
}
