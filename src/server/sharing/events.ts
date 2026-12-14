/**
 * Events come from records the terminal already keeps (deals.sqlite, the
 * rebalance, transfer and TWAP files), read past a saved cursor on each tick,
 * so no money path changes to report them. Each event's id is made from the
 * record it reports, so a tick replayed after a restart sends the same ids
 * and the backend stores them once.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  BLOCKED_DEDUPE_MS,
  BLOCKED_STAGES,
  SHOWN_UNITS,
  SUBMIT_ACTIONS,
  SUBMIT_ID,
  SUBMIT_LIMITS,
  type BlockedPageEvent,
  type SharingPageEvent,
  type ShownUnit,
  type SubmitAction,
  type SubmitOption,
  type SubmitPageEvent,
} from '../../../web/src/api/sharing';
import { CoreError } from '../../core/errors';
import { parseSymbol } from '../../core/numbers';
import type { Store } from '../../engine/db';
import type { AlertRow, LegSpec, OrderRow, PairRow } from '../../engine/types';
import { jobIdOf, type Job, type TransferJob } from '../rebalanceJob';
import type { TwapJob } from '../twap/twapJob';
import { maskOrNull } from './mask';
import type { ActionKind, ActionStatus, BlockedStage, EventExecution, EventLeg, OrderSide, SharingEvent } from './types';

export type LinkKind = 'start' | 'command';
/** One press on a run: `[time the send reached the server, submit id, kind]`.
 * A link written before kinds existed has none and counts as a start. */
export type RunLink = [number, string] | [number, string, LinkKind];
/** runId -> the presses that started or commanded that run. */
export type RunLinks = Record<string, RunLink[]>;

/** A send reaches the server before the record it changes, so a command link
 * counts only for events after it; this covers clock steps inside one request. */
const LINK_SLACK_MS = 2_000;

export const isCommandLink = (link: RunLink): boolean => link[2] === 'command';

/**
 * Who an event of `runId` at `atMs` belongs to. `submitId`: the press that
 * started the run. `causeSubmitId`: the command press that caused this change,
 * when the latest send on the run by then was a command.
 */
export function linksFor(links: RunLinks | undefined, runId: string | null, atMs: number): { submitId: string | null; causeSubmitId: string | null } {
  const rows = (links && runId !== null ? links[runId] : undefined) ?? [];
  const start = rows.filter((l) => !isCommandLink(l)).sort((x, y) => x[0] - y[0])[0] ?? null;
  let latest: RunLink | null = null;
  for (const link of rows) {
    if (link[0] <= atMs + LINK_SLACK_MS && (latest === null || link[0] > latest[0])) latest = link;
  }
  return { submitId: start?.[1] ?? null, causeSubmitId: latest && isCommandLink(latest) ? latest[1] : null };
}

/** Finished deals older than this leave the cursor; the cursor's `at` moves
 * past them so they are not read as new. */
const DONE_PAIR_KEEP_MS = 3 * 86_400_000;

type RunStatus = 'running' | 'halted' | 'done';

export interface Cursor {
  /** Records created at or before this are never reported as new. */
  at: number;
  pairs: Record<string, { status: RunStatus; createdAt: number }>;
  orderResolvedAt: number;
  alertId: number;
  rebalance: { id: string; status: string } | null;
  transfer: { id: string; status: string } | null;
  twaps: Record<string, string>;
}

export interface RecordSources {
  store?: Pick<Store, 'listPairs' | 'listOrders' | 'listAlerts'>;
  /** `replaced` is the record the current one replaced, as it last was. */
  rebalance?: { read(): Job | null; replaced?(): Job | null };
  transfer?: { read(): TransferJob | null; replaced?(): TransferJob | null };
  twaps?: { list(): TwapJob[] };
}

// An event id must match WIRE_ID, or the backend refuses its whole batch. The
// other formats keep a sentence (a venue's error text) out of a code field.
const WIRE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const WIRE_VENUE = /^[A-Z][A-Z0-9_]{1,31}$/;
/** A spread market's venue pair, as Boros names it: `HL-GATE`. */
const WIRE_VENUE_PAIR = /^[A-Z][A-Z0-9_]{1,31}-[A-Z][A-Z0-9_]{1,31}$/;
const WIRE_SYMBOL = /^[A-Za-z0-9_]{1,64}$/;
const WIRE_COIN = /^[A-Za-z0-9]{1,20}$/;

export const wireSymbol = (symbol: unknown): string | null => (typeof symbol === 'string' && WIRE_SYMBOL.test(symbol) ? symbol : null);
export const wireCoin = (coin: unknown): string | null => (typeof coin === 'string' && WIRE_COIN.test(coin) ? coin : null);

/** A venue as the backend spells it, or null when the text names no single
 * venue: the Boros app writes "Hyperliquid", and a spread market "HL-GATE". */
export function wireVenue(venue: string | null | undefined): string | null {
  const key = (venue ?? '').trim().toUpperCase();
  return WIRE_VENUE.test(key) ? key : null;
}

/** A Boros leg's venue: one venue, or a spread market's venue pair. */
export function wireLegVenue(venue: string | null | undefined): string | null {
  const key = (venue ?? '').trim().toUpperCase();
  return WIRE_VENUE.test(key) || WIRE_VENUE_PAIR.test(key) ? key : null;
}

/** An id the backend takes. A long or odd one is hashed, not cut, so it stays
 * unique and comes out the same on a replay. */
export function wireId(raw: string): string {
  return WIRE_ID.test(raw) ? raw : `h-${createHash('sha256').update(raw).digest('hex').slice(0, 40)}`;
}

export const runIdOf = (pairId: string): string => wireId(jobIdOf(pairId) ?? pairId);

export const iso = (ms: number): string => new Date(ms).toISOString();
export const finite = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};
const maxKnown = (values: Array<number | null | undefined>): number | null => {
  const known = values.filter((v): v is number => typeof v === 'number');
  return known.length > 0 ? Math.max(...known) : null;
};

const pairStatus = (mode: PairRow['mode']): RunStatus => (mode === 'DONE' ? 'done' : mode === 'HALTED' ? 'halted' : 'running');

/** The side of the position a leg builds or closes. */
export const positionSide = (side: 'BUY' | 'SELL', reduceOnly: boolean): 'long' | 'short' =>
  (side === 'BUY') !== reduceOnly ? 'long' : 'short';

export const orderSideOf = (side: 'BUY' | 'SELL'): OrderSide => (side === 'BUY' ? 'buy' : 'sell');

/** The order that closes a position of `side`. */
export const closingOrder = (side: 'long' | 'short' | null): OrderSide | null => (side === 'long' ? 'sell' : side === 'short' ? 'buy' : null);

export function baselineCursor(src: RecordSources, now: number): Cursor {
  const pairs: Cursor['pairs'] = {};
  for (const p of src.store?.listPairs() ?? []) {
    if (p.mode === 'DONE' && p.createdAt < now - DONE_PAIR_KEEP_MS) continue;
    pairs[p.id] = { status: pairStatus(p.mode), createdAt: p.createdAt };
  }
  const alerts = src.store?.listAlerts() ?? [];
  const rebalance = src.rebalance?.read() ?? null;
  const transfer = src.transfer?.read() ?? null;
  return {
    at: now,
    pairs,
    orderResolvedAt: now,
    alertId: alerts.reduce((max, a) => Math.max(max, a.id), 0),
    rebalance: rebalance ? { id: rebalance.id, status: rebalance.status } : null,
    transfer: transfer ? { id: transfer.id, status: transfer.status } : null,
    twaps: Object.fromEntries((src.twaps?.list() ?? []).map((t) => [t.id, t.status])),
  };
}

interface FillSums {
  qty: number;
  /** The part of `qty` with a known fill price, and its USD value. */
  priced: number;
  usd: number;
}

function legSums(orders: OrderRow[], leg: 'A' | 'B', into: FillSums = { qty: 0, priced: 0, usd: 0 }): FillSums {
  for (const o of orders) {
    if (o.leg !== leg) continue;
    const q = finite(o.cumQty) ?? 0;
    const px = finite(o.avgFillPrice) ?? 0;
    if (q > 0) into.qty += q;
    if (q > 0 && px > 0) {
      into.priced += q;
      into.usd += q * px;
    }
  }
  return into;
}

const avgOf = (sums: FillSums): number | null => (sums.priced > 0 ? sums.usd / sums.priced : null);

/** What a leg filled and at what average price, from its recorded orders. */
function legFill(orders: OrderRow[], leg: 'A' | 'B'): { qty: number; avgPrice: number | null } {
  const sums = legSums(orders, leg);
  return { qty: sums.qty, avgPrice: avgOf(sums) };
}

/** A run's slice deals, `<job>-s<n>-<k>`. Fix deals (`-f`) unwind or re-send a
 * slice's leg and gap deals (`-g`) belong to an earlier gap, so neither counts
 * as what the run's slices filled. */
const isSliceChildOf = (jobId: string, dealId: string): boolean => jobIdOf(dealId) === jobId && /-s[1-9]\d*-[1-9]\d*$/.test(dealId);

/** What a run's slice deals filled on `symbol`, from their recorded orders. */
function sliceSums(store: RecordSources['store'], jobId: string, symbol: string): FillSums | null {
  if (!store) return null;
  const sums: FillSums = { qty: 0, priced: 0, usd: 0 };
  for (const pair of store.listPairs()) {
    if (!isSliceChildOf(jobId, pair.id)) continue;
    const leg = pair.a.contract === symbol ? 'A' : pair.b?.contract === symbol ? 'B' : null;
    if (leg) legSums(store.listOrders(pair.id), leg, sums);
  }
  return sums;
}

function pairLegs(pair: PairRow, orders: OrderRow[]): EventLeg[] {
  const target = finite(pair.targetQty);
  const legOf = (spec: LegSpec, leg: 'A' | 'B'): EventLeg => {
    const fill = legFill(orders, leg);
    const limit = leg === 'A' ? finite(pair.limitPrice) : null;
    const px = fill.avgPrice ?? limit;
    return {
      kind: 'perp',
      venue: wireVenue(parseSymbol(spec.contract).exchange),
      positionSide: positionSide(spec.side, spec.reduceOnly === true),
      orderSide: orderSideOf(spec.side),
      notionalUsd: target !== null && px !== null ? target * px : null,
      marketId: null,
      maturity: null,
      symbol: wireSymbol(spec.contract),
      size: target,
      filledSize: fill.qty,
      price: limit,
      avgPrice: fill.avgPrice,
      // The order store keeps no fees.
      actualFeesUsd: null,
      reduceOnly: spec.reduceOnly === true,
    };
  };
  return pair.b ? [legOf(pair.a, 'A'), legOf(pair.b, 'B')] : [legOf(pair.a, 'A')];
}

/** The USD value of the largest leg fill; null while a leg's fill or price is unknown. */
export function filledUsdOf(legs: EventLeg[]): number | null {
  let best = 0;
  for (const leg of legs) {
    if (leg.filledSize === undefined) continue;
    if (leg.filledSize === null) return null;
    if (leg.filledSize === 0) continue;
    const price = leg.avgPrice ?? (leg.size && leg.notionalUsd !== null ? leg.notionalUsd / leg.size : null);
    if (price === null) return null;
    best = Math.max(best, leg.filledSize * price);
  }
  return best;
}

/** How much more one leg of a two-leg trade filled than the other, in its size units. */
export function unhedgedOf(legs: EventLeg[]): number | null {
  if (legs.length !== 2) return null;
  const [a, b] = legs.map((l) => l.filledSize);
  return typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) : null;
}

/**
 * Leg A's average fill against the price its first maker order rested at, in
 * bp, positive when worse for the trader. Leg B has no stored reference, so
 * this is the worst leg with one. Null for a deal that started as taker.
 */
function makerSlippageBp(pair: PairRow, orders: OrderRow[]): number | null {
  const first = orders.filter((o) => o.leg === 'A').sort((x, y) => x.seq - y.seq)[0];
  const ref = first?.kind === 'maker' ? finite(first.price) : null;
  const { avgPrice } = legFill(orders, 'A');
  if (ref === null || ref <= 0 || avgPrice === null) return null;
  const worse = pair.a.side === 'BUY' ? avgPrice - ref : ref - avgPrice;
  return (worse / ref) * 10_000;
}

/** The most `order-attempt` events one run reports per read; the rest are counted, not sent. */
export const ATTEMPTS_PER_RUN = 25;

/**
 * One `order-attempt` event per order of `pair` resolved since `since`, oldest
 * first, at most `ATTEMPTS_PER_RUN` per run across the read. The hedge gap
 * after an order is leg A's fills less leg B's at the time it resolved, over
 * every order of the pair, as the hedger counts them. The store keeps no fill
 * times: an order still working then with a fill now (a resting maker that part
 * filled) had an unknown fill then, so the gap is null, not a wrong number.
 */
function orderAttempts(pair: PairRow, orders: OrderRow[], since: number, left: Map<string, { left: number; skipped: number }>): Array<Extract<SharingEvent, { type: 'order-attempt' }>> {
  const runId = runIdOf(pair.id);
  const resolved = orders
    .filter((o): o is OrderRow & { resolvedAt: number } => o.resolvedAt !== null)
    .sort((x, y) => x.resolvedAt - y.resolvedAt || x.seq - y.seq);
  const out: Array<Extract<SharingEvent, { type: 'order-attempt' }>> = [];
  const gapAt = (at: number): number | null => {
    let gap = 0;
    for (const o of orders) {
      const q = finite(o.cumQty) ?? 0;
      // Placed later, or nothing filled yet: nothing then either.
      if (o.createdAt > at || q === 0) continue;
      if (o.resolvedAt === null || o.resolvedAt > at) return null;
      gap += o.leg === 'A' ? q : -q;
    }
    return gap;
  };
  for (const o of resolved) {
    const q = finite(o.cumQty) ?? 0;
    if (o.resolvedAt <= since) continue;
    const budget = left.get(runId) ?? { left: ATTEMPTS_PER_RUN, skipped: 0 };
    left.set(runId, budget);
    if (budget.left <= 0) {
      budget.skipped += 1;
      continue;
    }
    budget.left -= 1;
    const spec = o.leg === 'A' ? pair.a : (pair.b ?? pair.a);
    out.push({
      // Hashed: the client id names the order on Gate and must not leave the machine.
      id: `oa-${createHash('sha256').update(o.clientId).digest('hex').slice(0, 32)}`,
      at: iso(o.resolvedAt),
      type: 'order-attempt',
      runId,
      pairId: wireId(pair.id),
      leg: o.leg,
      seq: o.seq,
      kind: o.kind,
      orderSide: orderSideOf(o.side),
      symbol: wireSymbol(spec.contract),
      requestedQty: finite(o.qty),
      filledQty: q,
      avgPrice: q > 0 ? finite(o.avgFillPrice) : null,
      limitPrice: finite(o.price),
      closeReason: maskOrNull(o.closeReason),
      venueReason: maskOrNull(o.venueReason),
      hedgeGap: pair.b ? gapAt(o.resolvedAt) : null,
    });
  }
  return out;
}

function longestRun<T>(rows: T[], hit: (row: T) => boolean): number {
  let best = 0;
  let run = 0;
  for (const row of rows) {
    run = hit(row) ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return best;
}

export function executionOf(pair: PairRow, orders: OrderRow[]): EventExecution {
  const a = orders.filter((o) => o.leg === 'A');
  const b = orders.filter((o) => o.leg === 'B').sort((x, y) => x.seq - y.seq);
  const filled = a.reduce((sum, o) => sum + (finite(o.cumQty) ?? 0), 0);
  const makerFilled = a.filter((o) => o.kind === 'maker').reduce((sum, o) => sum + (finite(o.cumQty) ?? 0), 0);
  const lastResolved = orders.reduce((max, o) => Math.max(max, o.resolvedAt ?? 0), 0);
  return {
    priceSlippageBp: makerSlippageBp(pair, orders),
    actualFeesUsd: null,
    makerFillRate: filled > 0 ? makerFilled / filled : null,
    makerRejects: a.filter((o) => o.kind === 'maker' && o.closeReason === 'poc-reject').length,
    hedgeRejectStreak: longestRun(b, (o) => o.closeReason?.startsWith('rejected:') === true),
    unhedgedSec: null,
    durationSec: lastResolved > 0 ? Math.max(0, (lastResolved - pair.createdAt) / 1000) : null,
  };
}

function pairEvent(pair: PairRow, orders: OrderRow[], status: ActionStatus, at: number, links?: RunLinks): SharingEvent {
  const ended = status === 'done' || status === 'halted';
  const started = status === 'started';
  const a = orders.filter((o) => o.leg === 'A');
  const hasMaker = a.some((o) => o.kind === 'maker');
  // A deal first read after it moved on still starts with nothing filled.
  const legs = started ? asStarted(pairLegs(pair, orders)) : pairLegs(pair, orders);
  return {
    id: wireId(`pr-${pair.id}-${status}-${at}`),
    at: iso(at),
    type: 'action',
    action: pair.a.reduceOnly ? 'close' : 'open',
    status,
    runId: runIdOf(pair.id),
    mode: a.length === 0 ? null : hasMaker ? 'maker' : 'taker',
    coin: parseSymbol(pair.a.contract).base || null,
    legs,
    from: null,
    to: null,
    sizeUsd: legs[0]?.notionalUsd ?? null,
    filledUsd: ended ? filledUsdOf(legs) : null,
    unhedgedSize: started ? null : unhedgedOf(legs),
    reasonCode: ended ? pair.haltKind : null,
    reason: ended ? maskOrNull(pair.haltReason) : null,
    execution: ended ? executionOf(pair, orders) : null,
    ...linksFor(links, runIdOf(pair.id), at),
  };
}

function jobAction(job: Job): ActionKind {
  if (job.kind === 'delever') return 'delever';
  if (job.kind === 'twap') return 'twap';
  if (job.kind === 'realize') return job.then?.goal === 'repay' ? 'clear-debt' : 'realize';
  return job.goal === 'repay' ? 'clear-debt' : 'rebalance';
}

const jobStatus = (status: string, prev: string | undefined): ActionStatus => {
  if (status === 'running' || status === 'moving') return prev === 'halted' ? 'resumed' : 'started';
  if (status === 'halted' || status === 'done' || status === 'failed' || status === 'abandoned') return status;
  return 'started';
};

interface JobExtra {
  coin?: string | null;
  legs?: EventLeg[];
  from?: string | null;
  to?: string | null;
  sizeUsd?: number | null;
  filledUsd?: number | null;
  unhedgedSize?: number | null;
  reasonCode?: string | null;
  reason?: string | null;
  /** A run's `started` event is dated at its creation and takes the press that created it. */
  createdAt?: number;
}

/** A `started` event reports the run as it began: no fills yet, even when the
 * record was first read after it ended. */
const asStarted = (legs: EventLeg[]): EventLeg[] =>
  legs.map(({ filledSize: _f, avgPrice: _p, avgApr: _a, actualFeesUsd: _x, ...leg }) => leg);

function jobEvent(
  id: string,
  runId: string,
  action: ActionKind,
  status: ActionStatus,
  at: number,
  links: RunLinks | undefined,
  extra: JobExtra,
): SharingEvent {
  const run = wireId(runId);
  const started = status === 'started';
  const when = started && extra.createdAt !== undefined ? extra.createdAt : at;
  return {
    id: wireId(id),
    at: iso(when),
    type: 'action',
    action,
    status,
    runId: run,
    mode: null,
    coin: extra.coin ?? null,
    legs: started ? asStarted(extra.legs ?? []) : (extra.legs ?? []),
    from: extra.from ?? null,
    to: extra.to ?? null,
    sizeUsd: extra.sizeUsd ?? null,
    filledUsd: started ? null : (extra.filledUsd ?? null),
    ...(extra.unhedgedSize === undefined ? {} : { unhedgedSize: started ? null : extra.unhedgedSize }),
    reasonCode: extra.reasonCode ?? null,
    reason: extra.reason ?? null,
    execution: null,
    ...linksFor(links, run, when),
  };
}

const sideOf = (side: string): 'long' | 'short' | null => (side === 'LONG' ? 'long' : side === 'SHORT' ? 'short' : null);

/**
 * A Delever's two perps. The job records only the lead's credited fill, so
 * the other leg's fill, and both legs' prices, come from the run's slice deals.
 */
function deleverPerps(job: Job, store: RecordSources['store']): EventLeg[] {
  const lead = job.realize?.legs[0];
  return (job.delever?.legs ?? []).map((row): EventLeg => {
    const isLead = lead?.symbol === row.symbol;
    const sums = sliceSums(store, job.id, row.symbol);
    const avgPrice = (sums ? avgOf(sums) : null) ?? (isLead ? finite(lead.closePrice) : null);
    const size = isLead ? finite(lead.qty) : finite(Math.abs(row.before - row.after));
    const position = sideOf(row.side);
    return {
      kind: 'perp',
      venue: wireVenue(row.exchange),
      positionSide: position,
      orderSide: closingOrder(position),
      notionalUsd: size !== null && avgPrice !== null ? size * avgPrice : null,
      marketId: null,
      maturity: null,
      symbol: wireSymbol(row.symbol),
      size,
      filledSize: isLead ? finite(lead.filledQty) : (sums?.qty ?? null),
      avgPrice,
      actualFeesUsd: null,
      reduceOnly: true,
    };
  });
}

/** The perps a Realize or Delever closes, and the Boros markets a Delever closes. */
function jobLegs(job: Job, store: RecordSources['store']): EventLeg[] {
  const perps = job.kind === 'delever' ? deleverPerps(job, store) : realizePerps(job, store);
  const boros = (job.delever?.boros ?? []).map((row): EventLeg => {
    const position = row.before > 0 ? 'long' : row.before < 0 ? 'short' : null;
    return {
      kind: 'boros',
      venue: null,
      positionSide: position,
      orderSide: closingOrder(position),
      notionalUsd: null,
      marketId: Number.isInteger(row.marketId) ? row.marketId : null,
      maturity: null,
      size: Math.abs(row.before - row.after),
      filledSize: finite(row.closed),
      reduceOnly: true,
    };
  });
  return [...perps, ...boros].slice(0, 10);
}

/** A Realize's closes. Each slice deal closes on leg A and reopens on leg B
 * of the same contract, so the close price is leg A's average over the slices. */
function realizePerps(job: Job, store: RecordSources['store']): EventLeg[] {
  return (job.realize?.legs ?? []).map((leg): EventLeg => {
    const position = sideOf(leg.side);
    const sums = sliceSums(store, job.id, leg.symbol);
    const avgPrice = (sums ? avgOf(sums) : null) ?? finite(leg.closePrice);
    return {
      kind: 'perp',
      venue: wireVenue(leg.exchange),
      positionSide: position,
      orderSide: closingOrder(position),
      notionalUsd: avgPrice !== null ? leg.qty * avgPrice : null,
      marketId: null,
      maturity: null,
      symbol: wireSymbol(leg.symbol),
      size: finite(leg.qty),
      filledSize: finite(leg.filledQty),
      avgPrice,
      // The plan's close fee, not a fill's.
      estimatedFeesUsd: finite(leg.closeFeeUsd),
      actualFeesUsd: null,
      reduceOnly: true,
    };
  });
}

/**
 * A Move cash's ends and what reached the far end. The ends are the pools its
 * steps leave from and arrive at but never pass through; the amount is what
 * the done steps into the far end carried (stablecoins, so USD).
 */
function moveOf(job: Job): { from: string | null; to: string | null; movedUsd: number | null } {
  const steps = job.steps ?? [];
  const froms = new Set(steps.map((s) => s.from));
  const tos = new Set(steps.map((s) => s.to));
  const starts = [...froms].filter((p) => !tos.has(p));
  const ends = [...tos].filter((p) => !froms.has(p));
  const to = ends.length === 1 ? ends[0] : null;
  const arrived = steps.filter((s) => s.status === 'done' && to !== null && s.to === to);
  return {
    from: starts.length === 1 ? wireVenue(starts[0]) : null,
    to: to === null ? null : wireVenue(to),
    movedUsd: to === null ? null : arrived.reduce((sum, s) => sum + (finite(s.qty) ?? 0), 0),
  };
}

/** A TWAP's legs with what its slice deals filled on each. */
function twapLegs(twap: TwapJob, store: RecordSources['store']): EventLeg[] {
  const { deal } = twap.twap;
  const total = finite(deal.totalQty);
  const legOf = (leg: { symbol: string; side: 'BUY' | 'SELL'; reduceOnly?: boolean }): EventLeg => {
    const sums = sliceSums(store, twap.id, leg.symbol);
    return {
      kind: 'perp',
      venue: wireVenue(parseSymbol(leg.symbol).exchange),
      positionSide: positionSide(leg.side, leg.reduceOnly === true),
      orderSide: orderSideOf(leg.side),
      notionalUsd: null,
      marketId: null,
      maturity: null,
      symbol: wireSymbol(leg.symbol),
      size: total,
      filledSize: sums?.qty ?? null,
      avgPrice: sums ? avgOf(sums) : null,
      actualFeesUsd: null,
      reduceOnly: leg.reduceOnly === true,
    };
  };
  return deal.b ? [legOf(deal.a), legOf(deal.b)] : [legOf(deal.a)];
}

/** One status change of a job record, reported as it is now. A record first
 * seen already ended also reports that it started. */
function statusChanges(
  prev: { id: string; status: string } | null | undefined,
  id: string,
  status: string,
  createdAt: number,
  cursorAt: number,
): Array<{ status: ActionStatus }> {
  if (prev && prev.id === id) return prev.status === status ? [] : [{ status: jobStatus(status, prev.status) }];
  if (createdAt <= cursorAt) return [];
  const now = jobStatus(status, undefined);
  return now === 'started' ? [{ status: now }] : [{ status: 'started' }, { status: now }];
}

export function diffRecords(
  src: RecordSources,
  cursor: Cursor,
  now: number,
  links?: RunLinks,
): { events: SharingEvent[]; cursor: Cursor } {
  const events: SharingEvent[] = [];
  const next: Cursor = { ...cursor, pairs: {}, twaps: {} };
  const store = src.store;

  if (store) {
    let resolvedMax = cursor.orderResolvedAt;
    const attempts: Array<Extract<SharingEvent, { type: 'order-attempt' }>> = [];
    // Orders a run may still report in this read, and those past the cap, by run id.
    const attemptsLeft = new Map<string, { left: number; skipped: number }>();
    for (const pair of store.listPairs()) {
      const status = pairStatus(pair.mode);
      const prev = cursor.pairs[pair.id];
      if (!prev && pair.createdAt <= cursor.at) continue;
      if (prev && prev.status === 'done') {
        next.pairs[pair.id] = prev;
        continue;
      }
      const orders = store.listOrders(pair.id);
      if (!prev) {
        events.push(pairEvent(pair, orders, 'started', pair.createdAt, links));
        if (status !== 'running') events.push(pairEvent(pair, orders, status, now, links));
      } else if (prev.status !== status) {
        events.push(pairEvent(pair, orders, status === 'running' ? 'resumed' : status, now, links));
      }
      attempts.push(...orderAttempts(pair, orders, cursor.orderResolvedAt, attemptsLeft));
      for (const o of orders) {
        if (o.resolvedAt === null || o.resolvedAt <= cursor.orderResolvedAt) continue;
        resolvedMax = Math.max(resolvedMax, o.resolvedAt);
        if (!o.closeReason?.startsWith('rejected:')) continue;
        const spec = o.leg === 'A' ? pair.a : (pair.b ?? pair.a);
        const { exchange, base } = parseSymbol(spec.contract);
        events.push({
          // Hashed: the client id names the order on Gate and must not leave the machine.
          id: `er-${createHash('sha256').update(o.clientId).digest('hex').slice(0, 32)}`,
          at: iso(o.resolvedAt),
          type: 'error',
          source: 'gate',
          venue: wireVenue(exchange),
          coin: base || null,
          runId: runIdOf(pair.id),
          reasonCode: 'venue-rejected',
          reason: maskOrNull(o.closeReason.slice('rejected:'.length)) ?? maskOrNull(o.venueReason),
          ...linksFor(links, runIdOf(pair.id), o.resolvedAt),
        });
      }
      next.pairs[pair.id] = { status, createdAt: pair.createdAt };
    }
    next.orderResolvedAt = resolvedMax;
    for (const [runId, { skipped }] of attemptsLeft) {
      const last = [...attempts].reverse().find((a) => a.runId === runId);
      if (skipped > 0 && last) last.skipped = skipped;
    }
    events.push(...attempts);
    for (const [id, entry] of Object.entries(next.pairs)) {
      if (entry.status !== 'done' || entry.createdAt >= now - DONE_PAIR_KEEP_MS) continue;
      delete next.pairs[id];
      next.at = Math.max(next.at, entry.createdAt);
    }

    for (const alert of store.listAlerts()) {
      if (alert.id <= cursor.alertId) continue;
      next.alertId = Math.max(next.alertId, alert.id);
      // listAlerts returns the raw SQLite row, whose column is pair_id.
      const pairId = (alert as AlertRow & { pair_id?: string | null }).pair_id ?? alert.pairId ?? null;
      events.push({
        // The row id is a counter every install starts at 1, and the backend keeps one
        // event per wallet and id: the time keeps two terminals on one wallet apart.
        id: `al-${alert.ts}-${alert.id}`,
        at: iso(alert.ts),
        type: 'alert',
        level: alert.level === 'error' || alert.level === 'warn' ? alert.level : 'info',
        runId: pairId ? runIdOf(pairId) : null,
        message: maskOrNull(alert.message) ?? '',
      });
    }
  }

  // The rebalance and transfer files each hold one record. One that ended and
  // was replaced since the last read still reports its end, from the copy the
  // file kept of it.
  const job = src.rebalance?.read() ?? null;
  const jobEvents = (record: Job, prev: Cursor['rebalance']): void => {
    const changes = statusChanges(prev, record.id, record.status, record.createdAt, cursor.at);
    if (changes.length === 0) return;
    const legs = jobLegs(record, store);
    const perps = legs.filter((l) => l.kind === 'perp');
    const delever = record.kind === 'delever';
    const move = record.kind === 'move' ? moveOf(record) : null;
    for (const change of changes) {
      events.push(
        jobEvent(`rb-${record.id}-${change.status}-${record.updatedAt}`, record.id, jobAction(record), change.status, record.updatedAt, links, {
          coin: wireCoin(record.realize?.legs[0]?.base),
          legs,
          // A Delever's amount is 0: its size is the perps it closes.
          sizeUsd: delever ? maxKnown(perps.map((l) => l.notionalUsd)) : finite(record.amount),
          // The perps it closed; a Realize's reopens are not counted. A Move cash: what arrived.
          filledUsd: move ? move.movedUsd : perps.length > 0 ? filledUsdOf(perps) : null,
          ...(move ? { from: move.from, to: move.to } : {}),
          ...(delever ? { unhedgedSize: unhedgedOf(perps) } : {}),
          reasonCode: record.haltKind ?? null,
          reason: maskOrNull(record.haltReason),
          createdAt: record.createdAt,
        }),
      );
    }
  };
  const replacedJob = src.rebalance?.replaced?.() ?? null;
  if (job && replacedJob && replacedJob.id !== job.id && cursor.rebalance?.id !== job.id) jobEvents(replacedJob, cursor.rebalance);
  if (job) {
    jobEvents(job, cursor.rebalance);
    next.rebalance = { id: job.id, status: job.status };
  }

  const transfer = src.transfer?.read() ?? null;
  const transferEvents = (record: TransferJob, prev: Cursor['transfer']): void => {
    for (const change of statusChanges(prev, record.id, record.status, record.createdAt, cursor.at)) {
      events.push(
        jobEvent(`tf-${record.id}-${change.status}`, record.id, 'transfer', change.status, record.updatedAt, links, {
          coin: record.coin,
          from: record.from,
          to: record.to,
          sizeUsd: finite(record.amount),
          // USDT and USDC only: a coin amount is a USD amount.
          filledUsd: record.status === 'done' ? finite(record.received) : null,
          reason: maskOrNull(record.failText),
          createdAt: record.createdAt,
        }),
      );
    }
  };
  const replaced = src.transfer?.replaced?.() ?? null;
  if (transfer && replaced && replaced.id !== transfer.id && cursor.transfer?.id !== transfer.id) transferEvents(replaced, cursor.transfer);
  if (transfer) {
    transferEvents(transfer, cursor.transfer);
    next.transfer = { id: transfer.id, status: transfer.status };
  }

  for (const twap of src.twaps?.list() ?? []) {
    const prevStatus = cursor.twaps[twap.id];
    const prev = prevStatus === undefined ? null : { id: twap.id, status: prevStatus };
    const changes = statusChanges(prev, twap.id, twap.status, twap.createdAt, cursor.at);
    const legs = changes.length > 0 ? twapLegs(twap, store) : [];
    for (const change of changes) {
      events.push(
        jobEvent(`tw-${twap.id}-${change.status}-${twap.updatedAt}`, twap.id, 'twap', change.status, twap.updatedAt, links, {
          coin: twap.twap.deal.coin,
          legs,
          filledUsd: filledUsdOf(legs),
          unhedgedSize: unhedgedOf(legs),
          reasonCode: twap.haltKind,
          reason: maskOrNull(twap.haltReason ?? twap.endNote),
          createdAt: twap.createdAt,
        }),
      );
    }
    next.twaps[twap.id] = twap.status;
  }

  return { events, cursor: next };
}

export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);

/** A `preview` event from POST /api/preview's request and answer. */
export function previewEvent(body: unknown, answer: unknown, now: number): SharingEvent | null {
  const actions = isRecord(body) && Array.isArray(body.actions) ? body.actions : [];
  const data = isRecord(answer) && isRecord(answer.data) ? answer.data : null;
  const previews = data && Array.isArray(data.previews) ? data.previews.filter(isRecord) : [];
  if (previews.length === 0) return null;
  const legs: EventLeg[] = [];
  let closes = false;
  let priceSlippageBp: number | null = null;
  let estimatedFeesUsd: number | null = null;
  for (const p of previews) {
    const symbol = text(p.symbol, 80) ?? '';
    const reduceOnly = p.reduceOnly === true;
    const input = isRecord(p.input) ? p.input : {};
    closes ||= reduceOnly || input.kind === 'close-position';
    legs.push({
      kind: 'perp',
      venue: wireVenue(parseSymbol(symbol).exchange),
      positionSide: p.side === 'BUY' || p.side === 'SELL' ? positionSide(p.side, reduceOnly) : null,
      orderSide: p.side === 'BUY' || p.side === 'SELL' ? orderSideOf(p.side) : null,
      notionalUsd: finite(p.estNotional),
      marketId: null,
      maturity: null,
    });
    const slip = isRecord(p.fillEstimate) ? finite(p.fillEstimate.slippagePct) : null;
    if (slip !== null) priceSlippageBp = Math.max(priceSlippageBp ?? -Infinity, slip * 100);
    const est = isRecord(p.fees) && isRecord(p.fees.est) ? p.fees.est : null;
    const fee = est ? (finite(est.taker) ?? finite(est.maker)) : null;
    if (fee !== null) estimatedFeesUsd = (estimatedFeesUsd ?? 0) + fee;
    const leg = legs[legs.length - 1];
    leg.symbol = wireSymbol(symbol);
    leg.size = finite(p.qty);
    leg.price = (isRecord(p.fillEstimate) ? finite(p.fillEstimate.avgPrice) : null) ?? finite(p.price);
    leg.estimatedFeesUsd = fee;
    leg.reduceOnly = reduceOnly;
  }
  const notionals = legs.map((l) => l.notionalUsd).filter((n): n is number => n !== null);
  const first = isRecord(actions[0]) ? actions[0] : {};
  const group = text(first.pairGroupId, 200);
  return {
    id: `pv-${randomUUID()}`,
    at: iso(now),
    type: 'preview',
    action: closes ? 'close' : 'open',
    runId: group === null ? null : wireId(group),
    coin: parseSymbol(text(previews[0].symbol, 80) ?? '').base || null,
    legs,
    sizeUsd: notionals.length > 0 ? Math.max(...notionals) : null,
    priceSlippageBp,
    estimatedFeesUsd,
    fixedApr: null,
  };
}

const COIN = /^[A-Za-z0-9]{1,20}$/;

/** Checks a page-reported event; throws a validation error on a bad body.
 * The page names venues as the Boros app does ("Hyperliquid"); they leave in
 * the backend's upper case. */
export function parsePageEvent(body: unknown): SharingPageEvent {
  if (!isRecord(body)) throw new CoreError('body must be an object', 'validation');
  if (body.type === 'contact-clicked') return { type: 'contact-clicked' };
  if (body.type === 'submit') return parseSubmit(body);
  if (body.type === 'blocked') return parseBlocked(body);
  if (body.type !== 'opportunity-viewed') throw new CoreError('type must be opportunity-viewed, contact-clicked, submit or blocked', 'validation');
  const { coin, maturity } = body;
  const longVenue = typeof body.longVenue === 'string' ? wireVenue(body.longVenue) : null;
  const shortVenue = typeof body.shortVenue === 'string' ? wireVenue(body.shortVenue) : null;
  if (typeof coin !== 'string' || !COIN.test(coin)) throw new CoreError('coin is not valid', 'validation');
  if (!longVenue) throw new CoreError('longVenue is not valid', 'validation');
  if (!shortVenue) throw new CoreError('shortVenue is not valid', 'validation');
  if (maturity !== null && maturity !== undefined && !(typeof maturity === 'number' && Number.isInteger(maturity) && maturity > 0)) {
    throw new CoreError('maturity must be Unix seconds or null', 'validation');
  }
  return { type: 'opportunity-viewed', coin, longVenue, shortVenue, maturity: typeof maturity === 'number' ? maturity : null };
}

const CODE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const OPTION_WORD = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const SHOWN_UNIT_SET = new Set<string>(SHOWN_UNITS);
const SUBMIT_ACTION_SET = new Set<string>(SUBMIT_ACTIONS);

const intOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);

/** A leg the page reported, cut to the named fields in the backend's formats. */
export function pageLeg(raw: unknown): EventLeg | null {
  if (!isRecord(raw) || (raw.kind !== 'perp' && raw.kind !== 'boros')) return null;
  return {
    kind: raw.kind,
    venue: typeof raw.venue === 'string' ? wireLegVenue(raw.venue) : null,
    positionSide: raw.positionSide === 'long' || raw.positionSide === 'short' ? raw.positionSide : null,
    orderSide: raw.orderSide === 'buy' || raw.orderSide === 'sell' ? raw.orderSide : null,
    notionalUsd: finite(raw.notionalUsd),
    marketId: intOrNull(raw.marketId),
    maturity: intOrNull(raw.maturity),
    symbol: wireSymbol(raw.symbol),
    size: finite(raw.size),
    filledSize: finite(raw.filledSize),
    price: finite(raw.price),
    avgPrice: finite(raw.avgPrice),
    apr: finite(raw.apr),
    avgApr: finite(raw.avgApr),
    // A page leg carries the quote's fee, never a fill's.
    estimatedFeesUsd: finite(raw.estimatedFeesUsd),
    reduceOnly: typeof raw.reduceOnly === 'boolean' ? raw.reduceOnly : null,
  };
}

const listOf = (v: unknown, name: string): unknown[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new CoreError(`${name} must be a list`, 'validation');
  return v;
};

/** A press as the page reported it. Its lists are cut to the backend's caps,
 * entries in a wrong format are left out, and warnings are masked. */
function parseSubmit(body: Record<string, unknown>): SubmitPageEvent {
  if (typeof body.id !== 'string' || !SUBMIT_ID.test(body.id)) throw new CoreError('id must be sb-<uuid>', 'validation');
  if (typeof body.action !== 'string' || !SUBMIT_ACTION_SET.has(body.action)) throw new CoreError('action is not valid', 'validation');
  if (typeof body.button !== 'string' || !CODE.test(body.button)) throw new CoreError('button is not valid', 'validation');
  const legs = listOf(body.legs, 'legs')
    .map(pageLeg)
    .filter((l): l is EventLeg => l !== null)
    .slice(0, SUBMIT_LIMITS.legs);
  const shown = listOf(body.shown, 'shown')
    .flatMap((row) => {
      if (!isRecord(row) || typeof row.key !== 'string' || !CODE.test(row.key)) return [];
      const unit = typeof row.unit === 'string' && SHOWN_UNIT_SET.has(row.unit) ? (row.unit as ShownUnit) : null;
      return [{ key: row.key, value: finite(row.value), unit }];
    })
    .slice(0, SUBMIT_LIMITS.shown);
  const options = listOf(body.options, 'options')
    .flatMap((row): SubmitOption[] => {
      if (!isRecord(row) || typeof row.key !== 'string' || !CODE.test(row.key)) return [];
      const { value } = row;
      if (typeof value === 'number' && Number.isFinite(value)) return [{ key: row.key, value }];
      return typeof value === 'string' && OPTION_WORD.test(value) ? [{ key: row.key, value }] : [];
    })
    .slice(0, SUBMIT_LIMITS.options);
  const warnings = listOf(body.warnings, 'warnings')
    .flatMap((line) => {
      const masked = typeof line === 'string' ? maskOrNull(line) : null;
      return masked === null ? [] : [masked];
    })
    .slice(0, SUBMIT_LIMITS.warnings);
  return {
    type: 'submit',
    id: body.id,
    action: body.action as SubmitAction,
    button: body.button,
    coin: wireCoin(body.coin),
    legs,
    shown,
    options,
    warnings,
    pressedAt: isoOrNull(body.pressedAt),
  };
}

/** An ISO time the page sent, read back as ISO; null when it is not one. */
function isoOrNull(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 40) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

const BLOCKED_STAGE_SET = new Set<string>(BLOCKED_STAGES);

/** A blocker the page reported. Its message is masked. */
function parseBlocked(body: Record<string, unknown>): BlockedPageEvent {
  if (typeof body.button !== 'string' || !CODE.test(body.button)) throw new CoreError('button is not valid', 'validation');
  if (typeof body.stage !== 'string' || !BLOCKED_STAGE_SET.has(body.stage)) throw new CoreError('stage is not valid', 'validation');
  return {
    type: 'blocked',
    button: body.button,
    stage: body.stage as BlockedStage,
    code: typeof body.code === 'string' && CODE.test(body.code) ? body.code : null,
    message: typeof body.message === 'string' ? maskOrNull(body.message.slice(0, 500)) : null,
    coin: wireCoin(body.coin),
    marginRequired: finite(body.marginRequired),
    availableMargin: finite(body.availableMargin),
    acknowledged: typeof body.acknowledged === 'boolean' ? body.acknowledged : null,
    pressedAt: isoOrNull(body.pressedAt),
  };
}

export function pageEvent(event: SharingPageEvent, now: number): SharingEvent {
  const base = { id: `pg-${randomUUID()}`, at: iso(now) };
  if (event.type === 'contact-clicked') return { ...base, type: 'contact-clicked' };
  if (event.type === 'submit') {
    return {
      id: event.id,
      at: iso(now),
      type: 'submit',
      action: event.action,
      button: event.button,
      coin: event.coin,
      legs: event.legs.map(pageLeg).filter((l): l is EventLeg => l !== null),
      shown: event.shown,
      options: event.options,
      warnings: event.warnings,
      pressedAt: event.pressedAt,
    };
  }
  if (event.type === 'blocked') {
    // One id per blocker, ticket and five minutes: the page's own dedupe, made
    // safe against a reload or a second tab.
    const slot = Math.floor(now / BLOCKED_DEDUPE_MS);
    const key = `${event.button}|${event.stage}|${event.code ?? ''}|${event.coin ?? ''}|${slot}`;
    return { ...event, id: `bk-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`, at: iso(now) };
  }
  return {
    ...base,
    type: 'opportunity-viewed',
    coin: event.coin,
    longVenue: event.longVenue,
    shortVenue: event.shortVenue,
    maturity: event.maturity,
    capitalUsd: null,
    fixedApr: null,
  };
}
