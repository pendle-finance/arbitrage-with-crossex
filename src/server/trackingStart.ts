import * as path from 'node:path';
import { isSupportedCoin } from '../core/coins';
import { parseSymbol } from '../core/numbers';
import { readOwnerJson, writeOwnerOnlyJson } from './secretFile';

export interface TrackingStart {
  userId: string;
  firstOpenMs: number;
  coins?: string[];
}

function parseStart(raw: unknown): TrackingStart | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.userId !== 'string' || typeof r.firstOpenMs !== 'number' || !(r.firstOpenMs > 0)) return null;
  const coins = Array.isArray(r.coins) ? r.coins.filter((c): c is string => typeof c === 'string') : undefined;
  return { userId: r.userId, firstOpenMs: r.firstOpenMs, coins };
}

export class TrackingStartFile {
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'tracking-start.json');
  }

  read(): TrackingStart | null {
    return readOwnerJson(this.file, parseStart);
  }

  write(start: TrackingStart): void {
    writeOwnerOnlyJson(this.file, start);
  }
}

export function heldOtherCoins(rows: Array<{ symbol?: string; positionQty?: string }>): string[] {
  return rows.flatMap((row) => {
    const base = parseSymbol(row.symbol ?? '').base.toUpperCase();
    return base && Number(row.positionQty) && !isSupportedCoin(base) ? [base] : [];
  });
}

export function earliestCountedOpenMs(
  rows: Array<{ symbol?: string; createTime?: string }>,
  coins: string[],
): number | null {
  let earliest: number | null = null;
  for (const row of rows) {
    const base = parseSymbol(row.symbol ?? '').base.toUpperCase();
    if (!isSupportedCoin(base) && !coins.includes(base)) continue;
    const n = Number(row.createTime);
    if (!Number.isFinite(n) || n <= 0) continue;
    const ms = n < 1e12 ? n * 1000 : n;
    if (earliest === null || ms < earliest) earliest = ms;
  }
  return earliest;
}
