/**
 * Events come from records the terminal already keeps (deals.sqlite, the
 * rebalance, transfer and TWAP files), read past a saved cursor on each tick,
 * so no money path changes to report them. Each event's id is made from the
 * record it reports, so a tick replayed after a restart sends the same ids
 * and the backend stores them once.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { SharingPageEvent } from '../../../web/src/api/sharing';
import { CoreError } from '../../core/errors';
import { parseSymbol } from '../../core/numbers';
import type { Store } from '../../engine/db';
import type { AlertRow, LegSpec, OrderRow, PairRow } from '../../engine/types';
import { jobIdOf, type Job, type TransferJob } from '../rebalanceJob';
import type { TwapJob } from '../twap/twapJob';
import { maskOrNull } from './mask';
import type { ActionKind, ActionStatus, EventExecution, EventLeg, SharingEvent } from './types';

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
  rebalance?: { read(): Job | null };
  transfer?: { read(): TransferJob | null };
  twaps?: { list(): TwapJob[] };
}

// The backend's formats. One event that breaks them is refused with its whole batch.
const WIRE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const WIRE_VENUE = /^[A-Z][A-Z0-9_]{1,31}$/;

/** A venue as the backend spells it, or null when the text names no single
 * venue: the Boros app writes "Hyperliquid", and a spread market "HL-GATE". */
export function wireVenue(venue: string | null | undefined): string | null {
  const key = (venue ?? '').trim().toUpperCase();
  return WIRE_VENUE.test(key) ? key : null;
}

/** An id the backend takes. A long or odd one is hashed, not cut, so it stays
 * unique and comes out the same on a replay. */
export function wireId(raw: string): string {
  return WIRE_ID.test(raw) ? raw : `h-${createHash('sha256').update(raw).digest('hex').slice(0, 40)}`;
}

const runIdOf = (pairId: string): string => wireId(jobIdOf(pairId) ?? pairId);

const iso = (ms: number): string => new Date(ms).toISOString();
const finite = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

const pairStatus = (mode: PairRow['mode']): RunStatus => (mode === 'DONE' ? 'done' : mode === 'HALTED' ? 'halted' : 'running');

/** The side of the position a leg builds or closes. */
const positionSide = (side: 'BUY' | 'SELL', reduceOnly: boolean): 'long' | 'short' =>
  (side === 'BUY') !== reduceOnly ? 'long' : 'short';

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

function legPrice(orders: OrderRow[], pair: PairRow, leg: 'A' | 'B'): number | null {
  let qty = 0;
  let usd = 0;
  for (const o of orders) {
    if (o.leg !== leg) continue;
    const q = finite(o.cumQty) ?? 0;
    const px = finite(o.avgFillPrice) ?? 0;
    if (q > 0 && px > 0) {
      qty += q;
      usd += q * px;
    }
  }
  if (qty > 0) return usd / qty;
  return leg === 'A' ? finite(pair.limitPrice) : null;
}

function pairLegs(pair: PairRow, orders: OrderRow[]): EventLeg[] {
  const target = finite(pair.targetQty);
  const legOf = (spec: LegSpec, leg: 'A' | 'B'): EventLeg => {
    const px = legPrice(orders, pair, leg);
    return {
      kind: 'perp',
      venue: wireVenue(parseSymbol(spec.contract).exchange),
      side: positionSide(spec.side, spec.reduceOnly === true),
      notionalUsd: target !== null && px !== null ? target * px : null,
      marketId: null,
      maturity: null,
    };
  };
  return pair.b ? [legOf(pair.a, 'A'), legOf(pair.b, 'B')] : [legOf(pair.a, 'A')];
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
    slippageBp: null,
    feesUsd: null,
    makerFillRate: filled > 0 ? makerFilled / filled : null,
    makerRejects: a.filter((o) => o.kind === 'maker' && o.closeReason === 'poc-reject').length,
    hedgeRejectStreak: longestRun(b, (o) => o.closeReason?.startsWith('rejected:') === true),
    unhedgedSec: null,
    durationSec: lastResolved > 0 ? Math.max(0, (lastResolved - pair.createdAt) / 1000) : null,
  };
}

function pairEvent(pair: PairRow, orders: OrderRow[], status: ActionStatus, at: number): SharingEvent {
  const ended = status === 'done' || status === 'halted';
  const a = orders.filter((o) => o.leg === 'A');
  const hasMaker = a.some((o) => o.kind === 'maker');
  const legs = pairLegs(pair, orders);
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
    filledUsd: ended ? a.reduce((sum, o) => sum + (finite(o.cumQty) ?? 0) * (finite(o.avgFillPrice) ?? 0), 0) : null,
    reasonCode: ended ? pair.haltKind : null,
    reason: ended ? maskOrNull(pair.haltReason) : null,
    execution: ended ? executionOf(pair, orders) : null,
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

function jobEvent(
  id: string,
  action: ActionKind,
  status: ActionStatus,
  at: number,
  extra: { coin?: string | null; from?: string | null; to?: string | null; sizeUsd?: number | null; reasonCode?: string | null; reason?: string | null },
): SharingEvent {
  return {
    id: wireId(id),
    at: iso(at),
    type: 'action',
    action,
    status,
    runId: null,
    mode: null,
    coin: extra.coin ?? null,
    legs: [],
    from: extra.from ?? null,
    to: extra.to ?? null,
    sizeUsd: extra.sizeUsd ?? null,
    filledUsd: null,
    reasonCode: extra.reasonCode ?? null,
    reason: extra.reason ?? null,
    execution: null,
  };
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

export function diffRecords(src: RecordSources, cursor: Cursor, now: number): { events: SharingEvent[]; cursor: Cursor } {
  const events: SharingEvent[] = [];
  const next: Cursor = { ...cursor, pairs: {}, twaps: {} };
  const store = src.store;

  if (store) {
    let resolvedMax = cursor.orderResolvedAt;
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
        events.push(pairEvent(pair, orders, 'started', pair.createdAt));
        if (status !== 'running') events.push(pairEvent(pair, orders, status, now));
      } else if (prev.status !== status) {
        events.push(pairEvent(pair, orders, status === 'running' ? 'resumed' : status, now));
      }
      for (const o of orders) {
        if (o.resolvedAt === null || o.resolvedAt <= cursor.orderResolvedAt) continue;
        resolvedMax = Math.max(resolvedMax, o.resolvedAt);
        if (!o.closeReason?.startsWith('rejected:')) continue;
        const spec = o.leg === 'A' ? pair.a : (pair.b ?? pair.a);
        const { exchange, base } = parseSymbol(spec.contract);
        events.push({
          id: wireId(`er-${o.clientId}`),
          at: iso(o.resolvedAt),
          type: 'error',
          source: 'gate',
          venue: wireVenue(exchange),
          coin: base || null,
          runId: runIdOf(pair.id),
          reasonCode: 'venue-rejected',
          reason: maskOrNull(o.closeReason.slice('rejected:'.length)) ?? maskOrNull(o.venueReason),
        });
      }
      next.pairs[pair.id] = { status, createdAt: pair.createdAt };
    }
    next.orderResolvedAt = resolvedMax;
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

  const job = src.rebalance?.read() ?? null;
  if (job) {
    for (const change of statusChanges(cursor.rebalance, job.id, job.status, job.createdAt, cursor.at)) {
      events.push(
        jobEvent(`rb-${job.id}-${change.status}-${job.updatedAt}`, jobAction(job), change.status, job.updatedAt, {
          sizeUsd: finite(job.amount),
          reasonCode: job.haltKind ?? null,
          reason: maskOrNull(job.haltReason),
        }),
      );
    }
    next.rebalance = { id: job.id, status: job.status };
  }

  const transfer = src.transfer?.read() ?? null;
  if (transfer) {
    for (const change of statusChanges(cursor.transfer, transfer.id, transfer.status, transfer.createdAt, cursor.at)) {
      events.push(
        jobEvent(`tf-${transfer.id}-${change.status}`, 'transfer', change.status, transfer.updatedAt, {
          coin: transfer.coin,
          from: transfer.from,
          to: transfer.to,
          sizeUsd: finite(transfer.amount),
          reason: maskOrNull(transfer.failText),
        }),
      );
    }
    next.transfer = { id: transfer.id, status: transfer.status };
  }

  for (const twap of src.twaps?.list() ?? []) {
    const prevStatus = cursor.twaps[twap.id];
    const prev = prevStatus === undefined ? null : { id: twap.id, status: prevStatus };
    for (const change of statusChanges(prev, twap.id, twap.status, twap.createdAt, cursor.at)) {
      events.push(
        jobEvent(`tw-${twap.id}-${change.status}-${twap.updatedAt}`, 'twap', change.status, twap.updatedAt, {
          coin: twap.twap.deal.coin,
          reasonCode: twap.haltKind,
          reason: maskOrNull(twap.haltReason ?? twap.endNote),
        }),
      );
    }
    next.twaps[twap.id] = twap.status;
  }

  return { events, cursor: next };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);

/** A `preview` event from POST /api/preview's request and answer. */
export function previewEvent(body: unknown, answer: unknown, now: number): SharingEvent | null {
  const actions = isRecord(body) && Array.isArray(body.actions) ? body.actions : [];
  const data = isRecord(answer) && isRecord(answer.data) ? answer.data : null;
  const previews = data && Array.isArray(data.previews) ? data.previews.filter(isRecord) : [];
  if (previews.length === 0) return null;
  const legs: EventLeg[] = [];
  let closes = false;
  let slippageBp: number | null = null;
  let feesUsd: number | null = null;
  for (const p of previews) {
    const symbol = text(p.symbol, 80) ?? '';
    const reduceOnly = p.reduceOnly === true;
    const input = isRecord(p.input) ? p.input : {};
    closes ||= reduceOnly || input.kind === 'close-position';
    legs.push({
      kind: 'perp',
      venue: wireVenue(parseSymbol(symbol).exchange),
      side: p.side === 'BUY' || p.side === 'SELL' ? positionSide(p.side, reduceOnly) : null,
      notionalUsd: finite(p.estNotional),
      marketId: null,
      maturity: null,
    });
    const slip = isRecord(p.fillEstimate) ? finite(p.fillEstimate.slippagePct) : null;
    if (slip !== null) slippageBp = Math.max(slippageBp ?? -Infinity, slip * 100);
    const est = isRecord(p.fees) && isRecord(p.fees.est) ? p.fees.est : null;
    const fee = est ? (finite(est.taker) ?? finite(est.maker)) : null;
    if (fee !== null) feesUsd = (feesUsd ?? 0) + fee;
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
    slippageBp,
    feesUsd,
    fixedApr: null,
  };
}

export type BorosRoute = 'pair' | 'roll' | 'close-market';

function borosLegs(raw: unknown, venues: Map<number, string>): EventLeg[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRecord).map((l) => {
    const marketId = finite(l.marketId);
    return {
      kind: 'boros',
      venue: marketId !== null ? (venues.get(marketId) ?? null) : null,
      side: l.direction === 'long' || l.direction === 'short' ? l.direction : null,
      notionalUsd: null,
      marketId: marketId !== null && Number.isInteger(marketId) ? marketId : null,
      maturity: null,
    };
  });
}

/** An `action` event from a Boros send route's request and answer. Bad
 * requests the route refused before sending are not actions. */
export function borosEvent(
  route: BorosRoute,
  body: unknown,
  params: unknown,
  statusCode: number,
  answer: unknown,
  now: number,
): SharingEvent | null {
  if (statusCode >= 400 && statusCode < 409) return null;
  const req = isRecord(body) ? body : {};
  const res = isRecord(answer) ? answer : {};
  const data = isRecord(res.data) ? res.data : {};
  const estimateLegs = [data.estimate, isRecord(data.exit) ? data.exit.simulation : null, isRecord(data.entry) ? data.entry.simulation : null]
    .flatMap((sim) => (isRecord(sim) && Array.isArray(sim.legs) ? sim.legs.filter(isRecord) : []));
  const venues = new Map<number, string>();
  let coin: string | null = null;
  for (const leg of estimateLegs) {
    const id = finite(leg.marketId);
    const venue = wireVenue(text(leg.venue, 40));
    if (id !== null && venue) venues.set(id, venue);
    coin ??= text(leg.base, 20);
  }

  let action: ActionKind;
  let legs: EventLeg[];
  if (route === 'roll') {
    action = 'roll';
    legs = [
      ...borosLegs(isRecord(req.exit) ? req.exit.legs : null, venues),
      ...borosLegs(isRecord(req.entry) ? req.entry.legs : null, venues),
    ];
  } else if (route === 'close-market') {
    action = 'close';
    const marketId = isRecord(params) ? finite(params.marketId) : null;
    legs = marketId === null ? [] : borosLegs([{ marketId }], venues);
  } else {
    action = req.intent === 'close' ? 'close' : 'open';
    legs = borosLegs(req.legs, venues);
  }

  let status: ActionStatus = 'failed';
  if (statusCode < 300) {
    const result = isRecord(data.result) ? data.result : {};
    status = result.filledNothing === true ? 'failed' : result.partial === true ? 'partial' : 'done';
  }
  const error = isRecord(res.error) ? res.error : {};
  return {
    id: `bo-${randomUUID()}`,
    at: iso(now),
    type: 'action',
    action,
    status,
    runId: null,
    mode: null,
    coin,
    legs,
    from: null,
    to: null,
    sizeUsd: null,
    filledUsd: null,
    reasonCode: statusCode < 300 ? null : text(error.category, 40),
    reason: statusCode < 300 ? null : maskOrNull(typeof error.message === 'string' ? error.message : null),
    execution: null,
  };
}

const COIN = /^[A-Za-z0-9]{1,20}$/;

/** Checks a page-reported event; throws a validation error on a bad body.
 * The page names venues as the Boros app does ("Hyperliquid"); they leave in
 * the backend's upper case. */
export function parsePageEvent(body: unknown): SharingPageEvent {
  if (!isRecord(body)) throw new CoreError('body must be an object', 'validation');
  if (body.type === 'contact-clicked') return { type: 'contact-clicked' };
  if (body.type !== 'opportunity-viewed') throw new CoreError('type must be opportunity-viewed or contact-clicked', 'validation');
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

export function pageEvent(event: SharingPageEvent, now: number): SharingEvent {
  const base = { id: `pg-${randomUUID()}`, at: iso(now) };
  if (event.type === 'contact-clicked') return { ...base, type: 'contact-clicked' };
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
