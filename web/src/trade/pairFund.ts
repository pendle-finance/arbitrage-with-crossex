import type { BorosPairBlocker, BorosPairFunding } from '../api/types';

export function pairFundVerdict(
  funding: BorosPairFunding[] | null | undefined,
  blockers: BorosPairBlocker[],
  waiting: boolean,
): boolean | null {
  if (waiting) return null;
  const rows = funding ?? [];
  const short = blockers.some((b) => b.code.endsWith('short-margin')) || rows.some((f) => f.availableAfter !== null && f.availableAfter < 0);
  if (short) return false;
  const unknown = rows.length === 0 || rows.some((f) => f.availableAfter === null) || blockers.some((b) => b.code === 'margin-unknown');
  return unknown ? null : true;
}
