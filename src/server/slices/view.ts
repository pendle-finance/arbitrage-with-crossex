import { prettyVenue } from '../../../web/src/lib/fmt';
import { dealSlippage } from '../../../web/src/trade/dealSlippage';
import { resolveFeeRates, type VenueFeeRow } from '../../core/estimate/fees';
import { parseSymbol } from '../../core/numbers';
import { takerAfterCapSec } from '../../core/twap';
import { project } from '../../engine/decide';
import { type Fx, FX_DECIMALS, FX_ZERO, fx, fxMax, fxStr } from '../../engine/fx';
import { isOrderAllowanceRefusal } from '../../engine/loop';
import { type OrderRow, type PairMode, type PairRow, type Side } from '../../engine/types';
import { childIdFor, isChildOf, type Job, type JobTwap, SLICE_STEP } from '../rebalanceJob';
import type { TwapJob } from '../twap/twapJob';
import { childrenOf, type SliceEngine } from './child';
import { MAKER_FEE_BP, TAKER_FEE_BP } from './cost';

/** The run view: what a TWAP, or a sliced Realize or Delever, shows while it
 * runs, read from its children. */
export interface ChildDealView {
  pair: PairRow;
  orders: OrderRow[];
  feeUsd: number | null;
  bestPrice?: string | null;
}

export interface TwapView {
  singleClose?: boolean;
  maxCloseSpread?: number;
  spreadWait?: { qty: string; spread: number | null };
  slice: number;
  of: number;
  nextAt: number | null;
  durationSec: number;
  intervalSec: number;
  startedAt: number;
  carryQty: string;
  behindQty: string;
  makerLeg: 'a' | 'b';
  repegBehindBp: number | null;
  takerAfterSec: number | null;
}

export interface TwapChildView {
  id: string;
  mode: PairMode;
  slice: number;
  makerLeg: 'a' | 'b';
  side: Side;
  restPrice: string | null;
  bestPrice: string | null;
  behindPct: number | null;
  repegRefused: { kind: string; at: number } | null;
}

export interface RunLegView {
  name: string;
  exchange: string;
  symbol: string;
  reduceOnly: boolean;
  side: 'LONG' | 'SHORT';
  filledQty: string;
  plannedQty: string;
  avgPrice: string | null;
  beforeQty?: string;
  nowQty?: string;
}

export interface RunOrderView {
  venue: string;
  leg: 'A' | 'B';
  kind: 'maker' | 'taker';
  slice: number | null;
  price: string | null;
  qty: string;
  filledQty: string;
  state: OrderRow['state'];
  createdAt: number;
}

export interface TwapBorosView {
  refused: boolean;
  slice: number;
  leftYu: number;
  beforeYu: number;
  nowYu: number;
}

export interface TwapJobView {
  twap: TwapView | null;
  child: TwapChildView | null;
  legs: RunLegView[];
  fees: { readUsd: number; estUsd: number; totalUsd: number; est: boolean };
  slippage: { pct: number; usd: number } | null;
  orders: RunOrderView[];
  boros: TwapBorosView | null;
}

const SLICE_NUMBER = /-[sf](\d+)(?:-\d+)?$/;

const exchangeOf = (symbol: string): string => parseSymbol(symbol).exchange;

export const isSlicedTwap = (job: Job): boolean => (job.kind === 'delever' || job.kind === 'realize') && Boolean(job.deleverTwap);

export async function loadTwapChildren(deps: Pick<SliceEngine, 'store' | 'readFees'>, job: { id: string }): Promise<ChildDealView[]> {
  const pairs = childrenOf(deps.store, job);
  const fees: Record<string, number> = pairs.length > 0 ? await deps.readFees(pairs.map((pair) => pair.id)).catch(() => ({}) as Record<string, number>) : {};
  return pairs.map((pair) => ({
    pair,
    orders: deps.store.listOrders(pair.id),
    feeUsd: Object.hasOwn(fees, pair.id) && Number.isFinite(fees[pair.id]) ? fees[pair.id] : null,
  }));
}

const sliceOfId = (id: string): number | null => {
  const match = SLICE_NUMBER.exec(id);
  return match ? Number(match[1]) : null;
};

function legOrders(view: ChildDealView, symbol: string): OrderRow[] {
  if (view.pair.a.contract === symbol) return view.orders.filter((order) => order.leg === 'A');
  if (view.pair.b?.contract === symbol) return view.orders.filter((order) => order.leg === 'B');
  return [];
}

function fillsOf(orders: OrderRow[]): { qty: Fx; usd: number } {
  return orders.reduce(
    (sum, order) => ({
      qty: sum.qty + fx(order.cumQty),
      usd: sum.usd + Number(order.cumQty) * Number(order.avgFillPrice),
    }),
    { qty: FX_ZERO, usd: 0 },
  );
}

const avgOf = (fills: { qty: Fx; usd: number }): number | null => {
  const qty = Number(fxStr(fills.qty));
  return qty > 0 && fills.usd > 0 ? fills.usd / qty : null;
};

function perpSideOf(side: Side, reduceOnly: boolean | undefined): 'LONG' | 'SHORT' {
  return (side === 'BUY') !== (reduceOnly === true) ? 'LONG' : 'SHORT';
}

interface LegPlan {
  symbol: string;
  side: Side;
  reduceOnly: boolean;
  plannedQty: string;
  beforeQty?: number;
}

function legsOf(plans: LegPlan[], children: ChildDealView[]): RunLegView[] {
  return plans.map((plan) => {
    const orders = children.flatMap((view) => legOrders(view, plan.symbol));
    const fills = fillsOf(orders.filter((order) => order.side === plan.side));
    const back = fillsOf(orders.filter((order) => order.side !== plan.side));
    const avg = avgOf(fills);
    const exchange = exchangeOf(plan.symbol);
    const filledQty = fxMax(FX_ZERO, fills.qty - back.qty);
    return {
      name: prettyVenue(exchange),
      exchange,
      symbol: plan.symbol,
      reduceOnly: plan.reduceOnly,
      side: perpSideOf(plan.side, plan.reduceOnly),
      filledQty: fxStr(filledQty),
      plannedQty: plan.plannedQty,
      avgPrice: avg === null ? null : String(avg),
      ...(plan.beforeQty === undefined
        ? {}
        : { beforeQty: qtyOf(plan.beforeQty), nowQty: qtyOf(plan.beforeQty - Number(fxStr(filledQty))) }),
    };
  });
}

const twapLegPlans = (twap: JobTwap): LegPlan[] =>
  [twap.deal.a, ...(twap.deal.b ? [twap.deal.b] : [])].map((leg) => ({
    symbol: leg.symbol,
    side: leg.side,
    reduceOnly: leg.reduceOnly === true,
    plannedQty: twap.deal.totalQty,
  }));

const qtyOf = (n: number): string => fxStr(fx(Math.max(0, n).toFixed(FX_DECIMALS)));

function deleverLegPlans(job: Job): LegPlan[] {
  const lead = job.realize?.legs[0];
  const legs = job.delever?.legs ?? [];
  const ordered = lead ? [...legs].sort((x, y) => Number(y.symbol === lead.symbol) - Number(x.symbol === lead.symbol)) : legs;
  return ordered.map((leg) => ({
    symbol: leg.symbol,
    side: leg.side === 'LONG' ? 'SELL' : 'BUY',
    reduceOnly: true,
    beforeQty: leg.before,
    plannedQty: qtyOf(lead && leg.symbol === lead.symbol ? lead.qty : leg.closeAll === true ? leg.before : leg.before - leg.after),
  }));
}

function feeRateOf(feeRows: VenueFeeRow[], contract: string | undefined, kind: OrderRow['kind']): number {
  const rates = contract === undefined ? null : resolveFeeRates(feeRows, contract);
  const rate = rates === null ? NaN : kind === 'maker' ? rates.makerRate : rates.takerRate;
  if (Number.isFinite(rate)) return rate;
  return (kind === 'maker' ? MAKER_FEE_BP : TAKER_FEE_BP) / 10_000;
}

export function feesOf(children: (Pick<ChildDealView, 'orders' | 'feeUsd'> & { pair?: PairRow })[], feeRows: VenueFeeRow[] = []): TwapJobView['fees'] {
  let readUsd = 0;
  let estUsd = 0;
  for (const view of children) {
    if (view.feeUsd !== null) {
      readUsd += view.feeUsd;
      continue;
    }
    for (const order of view.orders) {
      const contract = order.leg === 'A' ? view.pair?.a.contract : view.pair?.b?.contract;
      estUsd += Number(order.cumQty) * Number(order.avgFillPrice) * feeRateOf(feeRows, contract, order.kind);
    }
  }
  return { readUsd, estUsd, totalUsd: readUsd + estUsd, est: estUsd > 0 };
}

function slippageOf(legs: RunLegView[]): TwapJobView['slippage'] {
  const [first, second] = legs;
  if (!first || !second) return null;
  const [long, short] = first.side === 'LONG' ? [first, second] : [second, first];
  const slip = dealSlippage({
    longAvg: Number(long.avgPrice),
    shortAvg: Number(short.avgPrice),
    qty: Math.min(Number(first.filledQty), Number(second.filledQty)),
    close: first.reduceOnly,
  });
  return slip ? { usd: slip.usd, pct: slip.pct } : null;
}

function ordersOf(legA: string | null, children: ChildDealView[]): RunOrderView[] {
  return children
    .flatMap(({ pair, orders }) =>
      orders.map((order): RunOrderView => {
        const contract = order.leg === 'A' ? pair.a.contract : (pair.b?.contract ?? pair.a.contract);
        return {
          venue: prettyVenue(exchangeOf(contract)),
          leg: legA === null ? order.leg : contract === legA ? 'A' : 'B',
          kind: order.kind,
          slice: sliceOfId(pair.id),
          price: order.kind === 'maker' ? order.price : order.cumQty === '0' ? order.price : order.avgFillPrice,
          qty: order.qty,
          filledQty: order.cumQty,
          state: order.state,
          createdAt: order.createdAt,
        };
      }),
    )
    .sort((a, b) => b.createdAt - a.createdAt);
}

function childViewOf(id: string | null, slice: number, makerLeg: 'a' | 'b', children: ChildDealView[]): TwapChildView | null {
  const view = id === null ? undefined : children.find((row) => row.pair.id === id);
  if (!view || view.pair.mode === 'DONE') return null;
  const { pair } = view;
  const maker = project(pair, view.orders).makerOrder;
  const restPrice = maker?.state === 'OPEN' ? maker.price : pair.limitPrice;
  const bestPrice = view.bestPrice ?? null;
  const best = Number(bestPrice);
  const rest = Number(restPrice);
  const gap = pair.a.side === 'BUY' ? best - rest : rest - best;
  const behindPct = bestPrice !== null && restPrice !== null && best > 0 && rest > 0 ? Math.max(0, gap / best) : null;
  return {
    id: pair.id,
    mode: pair.mode,
    slice,
    makerLeg,
    side: pair.a.side,
    restPrice,
    bestPrice,
    behindPct,
    repegRefused: repegRefusalOf(view.orders),
  };
}

export function repegRefusalOf(orders: OrderRow[]): TwapChildView['repegRefused'] {
  const last = orders
    .filter((order) => order.leg === 'A' && order.kind === 'maker' && order.state !== 'PENDING')
    .reduce<OrderRow | null>((top, order) => (top && top.seq > order.seq ? top : order), null);
  const label = last?.state === 'DEAD' && last.closeReason?.startsWith('rejected:') ? last.closeReason.slice('rejected:'.length) : null;
  if (!last || label === null || !isOrderAllowanceRefusal(label)) return null;
  return { kind: 'order-allowance', at: last.resolvedAt ?? last.createdAt };
}

function borosViewOf(job: Job, slice: number): TwapBorosView | null {
  const rows = job.delever?.boros ?? [];
  if (rows.length === 0) return null;
  const beforeYu = rows.reduce((sum, row) => sum + Math.abs(row.before), 0);
  const closedYu = rows.reduce((sum, row) => sum + row.closed, 0);
  return {
    refused: job.status === 'halted' && job.haltKind === 'boros',
    slice,
    leftYu: job.borosLeftYu,
    beforeYu,
    nowYu: Math.max(0, beforeYu - closedYu),
  };
}

const EMPTY_VIEW: TwapJobView = {
  twap: null,
  child: null,
  legs: [],
  fees: { readUsd: 0, estUsd: 0, totalUsd: 0, est: false },
  slippage: null,
  orders: [],
  boros: null,
};

function deleverViewOf(job: Job, own: ChildDealView[], feeRows: VenueFeeRow[]): TwapJobView {
  const plan = job.deleverTwap;
  if (!plan) return EMPTY_VIEW;
  const current = job.steps[job.stepIndex];
  const step = current?.name === SLICE_STEP ? current : job.steps.find((candidate) => candidate.name === SLICE_STEP);
  const slice = step && step.startedAt !== null ? (job.slice?.index ?? 0) : 0;
  const sliceLive = job.status === 'running' && step?.status !== 'done' && Boolean(step?.cut);
  const plans = deleverLegPlans(job);
  const latest = own.at(-1)?.pair ?? null;
  const legs = legsOf(plans, own);
  return {
    twap: {
      slice,
      of: Math.max(plan.slices, job.slice?.count ?? 0, slice),
      nextAt: sliceLive && step?.cut ? step.cut.at + plan.intervalSec * 1000 : null,
      durationSec: plan.durationSec,
      intervalSec: plan.intervalSec,
      startedAt: step?.startedAt ?? job.createdAt,
      carryQty: '0',
      behindQty: '0',
      makerLeg: 'a',
      repegBehindBp: latest?.repegBehindBp ?? null,
      takerAfterSec: job.exec === 'market' ? 0 : plan.takerAfterSec === undefined ? takerAfterCapSec(plan.intervalSec) : plan.takerAfterSec,
    },
    child: childViewOf(step?.status === 'done' ? null : (step?.lead?.text ?? null), slice, 'a', own),
    legs,
    fees: feesOf(own, feeRows),
    slippage: slippageOf(legs),
    orders: ordersOf(null, own),
    boros: borosViewOf(job, slice),
  };
}

/** The run view of a TWAP, or of a sliced Realize or Delever. */
export function twapViewOf(job: Job | TwapJob, children: ChildDealView[], feeRows: VenueFeeRow[] = []): TwapJobView {
  const own = children.filter((view) => isChildOf(job.id, view.pair.id));
  if (job.kind !== 'twap') return isSlicedTwap(job) ? deleverViewOf(job, own, feeRows) : EMPTY_VIEW;
  const twap = job.twap;
  if (!twap) return EMPTY_VIEW;
  const legs = legsOf(twapLegPlans(twap), own);
  return {
    twap: {
      singleClose: twap.singleClose,
      maxCloseSpread: twap.maxCloseSpread,
      spreadWait: job.status === 'running' ? twap.spreadWait : undefined,
      slice: twap.sliceIndex,
      of: Math.max(twap.slices, twap.sliceIndex),
      nextAt: twap.nextAt,
      durationSec: twap.durationSec,
      intervalSec: twap.intervalSec,
      startedAt: twap.startedAt,
      carryQty: twap.carryQty,
      behindQty: twap.behindQty,
      makerLeg: twap.makerLeg,
      repegBehindBp: twap.repegBehindBp,
      takerAfterSec: twap.takerAfterSec,
    },
    child: childViewOf(childIdFor(job.id, twap.sliceIndex, 1), twap.sliceIndex, twap.makerLeg, own),
    legs,
    fees: feesOf(own, feeRows),
    slippage: slippageOf(legs),
    orders: ordersOf(twap.deal.a.symbol, own),
    boros: null,
  };
}
