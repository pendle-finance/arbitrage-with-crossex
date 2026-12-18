import { resolveFeeRates, type VenueFeeRow } from '../../core/estimate/fees';
import { positiveOf } from '../../core/rebalance/realize';
import type { OrderRow, PairRow } from '../../engine/types';
import type { Job } from '../rebalanceJob';
import { filledOf, type SliceEngine } from './child';

export const MAKER_FEE_BP = 2;
export const TAKER_FEE_BP = 5;

function feeRateOf(feeRows: VenueFeeRow[], contract: string | undefined, kind: OrderRow['kind']): number {
  const rates = contract === undefined ? null : resolveFeeRates(feeRows, contract);
  const rate = rates === null ? NaN : kind === 'maker' ? rates.makerRate : rates.takerRate;
  if (Number.isFinite(rate)) return rate;
  return (kind === 'maker' ? MAKER_FEE_BP : TAKER_FEE_BP) / 10_000;
}

/** A deal's fee from its fills and the account's rates, for a deal whose
 * fills the venue's trade history does not list yet. */
export const estimateFeeUsd = (pair: PairRow | undefined, orders: OrderRow[], feeRows: VenueFeeRow[]): number =>
  orders.reduce((total, order) => {
    const usd = Number(order.cumQty) * Number(order.avgFillPrice);
    if (!Number.isFinite(usd)) return total;
    const contract = order.leg === 'A' ? pair?.a.contract : pair?.b?.contract;
    return total + usd * feeRateOf(feeRows, contract, order.kind);
  }, 0);

/** The cost fields a run keeps as its children fill. */
export type CostHost = Pick<Job, 'feeSoFarUsd' | 'priceCostUsd' | 'totalCostUsd' | 'openFills' | 'costRefs'>;

/** How a run prices what a fill moved: `matched` books the gap between a
 * close and its reopen (Realize); `signed-move` books each fill against the
 * mid when it was sent (Delever). */
export type CostPolicy = 'matched' | 'signed-move';

/** The price cost of a fill matched against the fills on the other side of
 * the same contract; an unmatched fill waits for its match. */
function matchedGapUsd(host: CostHost, symbol: string, side: 'BUY' | 'SELL', qty: number, avg: number): number {
  if (!(qty > 0) || !(avg > 0)) return 0;
  const open = (host.openFills ??= {});
  const held = open[symbol];
  if (!held || held.side === side || !(held.qty > 0)) {
    open[symbol] = held && held.side === side ? { side, qty: held.qty + qty, usd: held.usd + qty * avg } : { side, qty, usd: qty * avg };
    return 0;
  }
  const heldAvg = held.usd / held.qty;
  const matched = Math.min(qty, held.qty);
  const cost = matched * (held.side === 'BUY' ? heldAvg - avg : avg - heldAvg);
  const rest = held.qty - matched;
  if (rest > 1e-12) open[symbol] = { side: held.side, qty: rest, usd: rest * heldAvg };
  else if (qty - matched > 1e-12) open[symbol] = { side, qty: qty - matched, usd: (qty - matched) * avg };
  else delete open[symbol];
  return cost;
}

function signedMoveUsd(host: CostHost, pair: PairRow, filled: { a: number; b: number }, mid: number, midB: number, moved: (leg: 'A' | 'B', side: 'BUY' | 'SELL', qty: number, ref: number) => number): number {
  const refs = (host.costRefs ??= {});
  const refOf = (symbol: string, given: number): number => {
    if (given > 0) refs[symbol] = given;
    return refs[symbol] ?? 0;
  };
  const refA = refOf(pair.a.contract, mid);
  const refB = pair.b ? refOf(pair.b.contract, midB) : 0;
  if (!(refA > 0) || (pair.b && !(refB > 0))) return 0;
  return moved('A', pair.a.side, filled.a, refA) + (pair.b ? moved('B', pair.b.side, filled.b, refB) : 0);
}

/** Adds a child's fee and price cost to the run's cost so far. Each child is
 * charged once, right after it ends, so a fee not listed yet is estimated. */
export async function chargeChildCost(engine: SliceEngine, host: CostHost, pair: PairRow, policy: CostPolicy, mid: number, midB = mid): Promise<void> {
  const fees = await engine.readFees([pair.id]).catch(() => ({}) as Record<string, number>);
  const fee = Number.isFinite(fees[pair.id])
    ? Math.abs(fees[pair.id])
    : estimateFeeUsd(pair, engine.store.listOrders(pair.id), (await engine.feeRows?.().catch(() => [])) ?? []);
  const filled = filledOf(engine.store, pair);
  const avgOf = (leg: 'A' | 'B'): number => positiveOf(engine.store.avgFillPrice(pair.id, leg) ?? '');
  const moved = (leg: 'A' | 'B', side: 'BUY' | 'SELL', qty: number, ref: number): number => {
    const avg = avgOf(leg);
    if (!(avg > 0) || !(ref > 0)) return 0;
    return qty * (side === 'BUY' ? avg - ref : ref - avg);
  };
  const impact =
    policy === 'matched'
      ? matchedGapUsd(host, pair.a.contract, pair.a.side, filled.a, avgOf('A')) + (pair.b ? matchedGapUsd(host, pair.b.contract, pair.b.side, filled.b, avgOf('B')) : 0)
      : signedMoveUsd(host, pair, filled, mid, midB, moved);
  host.feeSoFarUsd += fee;
  host.priceCostUsd = (host.priceCostUsd ?? 0) + impact;
  host.totalCostUsd = (host.totalCostUsd ?? 0) + fee + impact;
}
