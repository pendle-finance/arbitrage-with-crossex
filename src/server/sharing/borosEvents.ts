/**
 * Events read off a send or quote route's own request and answer: Boros
 * quotes and sends, and any send a route refused after a press. Pure: the
 * caller passes the time, the market lookup and the press id.
 */
import { randomUUID } from 'node:crypto';
import { maskOrNull } from './mask';
import { parseSymbol } from '../../core/numbers';
import { finite, isRecord, iso, orderSideOf, positionSide, runIdOf, text, unhedgedOf, wireCoin, wireId, wireLegVenue, wireSymbol, wireVenue } from './events';
import type { ActionStatus, EventExecution, EventLeg, OrderSide, SharingEvent, SubmitAction } from './types';

export type BorosRoute = 'pair' | 'roll' | 'close-market';

/** What the terminal's cached Boros market list says about a market. */
export interface BorosMarketInfo {
  maturity: number | null;
  venue: string | null;
  base: string | null;
  /** USD price of one unit of the market's size. */
  priceUsd: number | null;
}
export type BorosMarketLookup = (marketId: number) => BorosMarketInfo | null;

export interface SendContext {
  submitId?: string | null;
  market?: BorosMarketLookup;
  /** When the send reached the route. */
  sentAt?: number;
}

type Rec = Record<string, unknown>;

const recs = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const dataOf = (answer: unknown): Rec => (isRecord(answer) && isRecord(answer.data) ? answer.data : {});
const intOf = (v: unknown): number | null => {
  const n = finite(v);
  return n !== null && Number.isInteger(n) ? n : null;
};
const sideOf = (v: unknown): 'long' | 'short' | null => (v === 'long' || v === 'short' ? v : null);
/** A Boros order's direction as an order side: a long order buys the rate. */
const orderOf = (v: unknown): OrderSide | null => (v === 'long' ? 'buy' : v === 'short' ? 'sell' : null);
const opposite = (v: 'long' | 'short' | null): 'long' | 'short' | null => (v === 'long' ? 'short' : v === 'short' ? 'long' : null);

/**
 * The position a Boros leg builds or closes. A leg's `direction` is its
 * order's: closing a long sends `short`. With the quote's sizing, a trade
 * against the held position closes it; otherwise the trade's sign builds one.
 */
function positionOfLeg(direction: unknown, sizing: Rec | null, closing: boolean): 'long' | 'short' | null {
  const held = finite(sizing?.currentSize) ?? 0;
  const delta = finite(sizing?.deltaSize) ?? 0;
  if (delta !== 0 && held !== 0 && Math.sign(delta) !== Math.sign(held)) return held > 0 ? 'long' : 'short';
  if (delta !== 0) return delta > 0 ? 'long' : 'short';
  return closing ? opposite(sideOf(direction)) : sideOf(direction);
}
const times = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a * b);
const maxOf = (values: Array<number | null | undefined>): number | null => {
  const known = values.filter((v): v is number => typeof v === 'number');
  return known.length > 0 ? Math.max(...known) : null;
};
const sumOf = (values: Array<number | null | undefined>): number | null => {
  const known = values.filter((v): v is number => typeof v === 'number');
  return known.length > 0 ? known.reduce((a, b) => a + b, 0) : null;
};

/** The quote of one Boros pair or one side of a roll. */
interface Quote {
  legs: Rec[];
  priceUsd: number | null;
  sim: Rec;
}

const quoteOf = (sim: unknown): Quote | null =>
  isRecord(sim) ? { legs: recs(sim.legs), priceUsd: finite(sim.collateralPriceUsd), sim } : null;

/** A leg as quoted: the size the order trades, its estimated APR and taker fee. */
function quotedLeg(leg: Rec, priceUsd: number | null, closing: boolean, market?: BorosMarketLookup): EventLeg {
  const marketId = intOf(leg.marketId);
  const info = marketId === null ? null : (market?.(marketId) ?? null);
  const sizing = isRecord(leg.sizing) ? leg.sizing : {};
  const delta = finite(sizing.deltaSize);
  const size = delta === null ? null : Math.abs(delta);
  const price = priceUsd ?? info?.priceUsd ?? null;
  return {
    kind: 'boros',
    venue: wireLegVenue(text(leg.venue, 40)) ?? wireLegVenue(info?.venue),
    positionSide: positionOfLeg(leg.direction, sizing, closing),
    orderSide: orderOf(sizing.orderSide) ?? orderOf(leg.direction),
    notionalUsd: times(size, price),
    marketId,
    maturity: info?.maturity ?? null,
    size,
    apr: finite(leg.execApr),
    estimatedFeesUsd: times(finite(leg.takerFeeCost), price),
  };
}

/** A leg the request named, for a send the route refused before it priced anything. */
function requestedLeg(leg: Rec, closing: boolean, market?: BorosMarketLookup): EventLeg {
  const marketId = intOf(leg.marketId);
  const info = marketId === null ? null : (market?.(marketId) ?? null);
  const size = finite(leg.size);
  return {
    kind: 'boros',
    venue: wireLegVenue(info?.venue),
    positionSide: positionOfLeg(leg.direction, null, closing),
    orderSide: orderOf(leg.direction),
    notionalUsd: times(size === null ? null : Math.abs(size), info?.priceUsd ?? null),
    marketId,
    maturity: info?.maturity ?? null,
    size: size === null ? null : Math.abs(size),
  };
}

/** The request's legs, with the quote's numbers where the answer carried one. */
function sentLegs(raw: unknown, quote: Quote | null, closing: boolean, market?: BorosMarketLookup): EventLeg[] {
  return recs(raw).map((leg) => {
    const marketId = intOf(leg.marketId);
    const quoted = quote?.legs.find((q) => intOf(q.marketId) === marketId);
    return quoted ? quotedLeg(quoted, quote?.priceUsd ?? null, closing, market) : requestedLeg(leg, closing, market);
  });
}

const priceOfLeg = (leg: EventLeg): number | null =>
  leg.size && leg.notionalUsd !== null ? leg.notionalUsd / leg.size : null;

/** Adds what the venue filled to a leg. A leg whose outcome the venue never
 * told ("may have filled") has an unknown fill, not a zero one. */
function withFill(leg: EventLeg, fill: Rec | undefined, priceUsd: number | null): EventLeg {
  if (!fill) return leg;
  const price = priceUsd ?? priceOfLeg(leg);
  const unknown = isRecord(fill.failure) && fill.failure.code === 'unknown';
  return {
    ...leg,
    filledSize: unknown ? null : finite(fill.filledSize),
    avgApr: finite(fill.execApr),
    actualFeesUsd: times(finite(fill.feeSize), price),
  };
}

/** Fill APR against the quote, in bp of APR, worse for the order counted positive. */
function aprSlippageBp(legs: EventLeg[]): number | null {
  return maxOf(
    legs.map((l) => {
      if (l.apr === null || l.apr === undefined || l.avgApr === null || l.avgApr === undefined || !l.filledSize) return null;
      if (!l.orderSide) return null;
      const worse = l.orderSide === 'sell' ? l.apr - l.avgApr : l.avgApr - l.apr;
      return worse * 10_000;
    }),
  );
}

/** Legs that went to the venue. The rest keep their quote, such as a Single's untraded partner. */
const sentOnly = (legs: EventLeg[]): EventLeg[] => legs.filter((l) => l.filledSize !== undefined);

/** Null unless every sent leg reports its fee. */
const actualFeesOf = (legs: EventLeg[]): number | null => {
  const fees = sentOnly(legs).map((l) => l.actualFeesUsd);
  return fees.length > 0 && fees.every((f) => typeof f === 'number') ? sumOf(fees) : null;
};

function borosExecution(legs: EventLeg[], durationSec: number | null): EventExecution {
  return {
    aprSlippageBp: aprSlippageBp(legs),
    actualFeesUsd: actualFeesOf(legs),
    makerFillRate: null,
    makerRejects: 0,
    hedgeRejectStreak: 0,
    unhedgedSec: null,
    durationSec,
  };
}

/** Null when a sent leg's fill is unknown: a part of the size may have traded. */
const filledUsdOf = (legs: EventLeg[]): number | null => {
  const sent = sentOnly(legs);
  if (sent.some((l) => l.filledSize === null)) return null;
  return maxOf(sent.map((l) => times(l.filledSize ?? null, priceOfLeg(l))));
};

const failureOf = (fills: Rec[]): { code: string | null; message: string | null } => {
  const failed = fills.map((f) => (isRecord(f.failure) ? f.failure : null)).find((f) => f !== null);
  return { code: failed ? text(failed.code, 40) : null, message: failed && typeof failed.message === 'string' ? failed.message : null };
};

/**
 * An `action` event from a Boros send route's request and answer. A request
 * the route refused before sending (400-408) is an action only when a press
 * named it.
 */
export function borosEvent(
  route: BorosRoute,
  body: unknown,
  params: unknown,
  statusCode: number,
  answer: unknown,
  now: number,
  ctx: SendContext = {},
): SharingEvent | null {
  const submitId = ctx.submitId ?? null;
  if (statusCode >= 400 && statusCode < 409 && submitId === null) return null;
  const req = isRecord(body) ? body : {};
  const res = isRecord(answer) ? answer : {};
  const data = dataOf(answer);
  const result = isRecord(data.result) ? data.result : null;
  const market = ctx.market;

  let action: SubmitAction;
  let legs: EventLeg[];
  let quotes: Quote[];
  let reason: { code: string | null; message: string | null } = { code: null, message: null };
  // A 2xx answer that carries no result says nothing of the fill.
  let status: ActionStatus = statusCode < 300 ? 'unknown' : 'failed';

  if (route === 'roll') {
    action = 'roll';
    const exit = quoteOf(isRecord(data.exit) ? data.exit.simulation : null);
    const entry = quoteOf(isRecord(data.entry) ? data.entry.simulation : null);
    quotes = [exit, entry].filter((q): q is Quote => q !== null);
    const fills = result && isRecord(result.legs) ? result.legs : {};
    const step = (name: 'exit' | 'entry', quote: Quote | null) =>
      sentLegs(isRecord(req[name]) ? (req[name] as Rec).legs : null, quote, name === 'exit', market).map((leg) =>
        withFill(leg, isRecord(fills[`${name}:${leg.marketId}`]) ? (fills[`${name}:${leg.marketId}`] as Rec) : undefined, quote?.priceUsd ?? null),
      );
    legs = [...step('exit', exit), ...step('entry', entry)];
    if (result && statusCode < 300 && result.status === 'rolled') status = 'done';
    else if (result && statusCode < 300) {
      status = 'failed';
      const why = isRecord(result.reason) ? result.reason : {};
      reason = { code: text(why.code, 40), message: typeof why.message === 'string' ? why.message : null };
    }
  } else if (route === 'close-market') {
    action = 'close';
    const marketId = isRecord(params) ? intOf(Number(params.marketId)) : null;
    const info = marketId === null ? null : (market?.(marketId) ?? null);
    const fill = isRecord(data.fill) ? data.fill : null;
    const size = finite(req.size) ?? finite(data.openSize);
    quotes = [];
    legs =
      marketId === null
        ? []
        : [
            withFill(
              {
                kind: 'boros',
                venue: wireLegVenue(info?.venue),
                // The fill's direction is the order's: closing a long sells.
                positionSide: fill ? opposite(sideOf(fill.direction)) : null,
                orderSide: fill ? orderOf(fill.direction) : null,
                notionalUsd: times(size, info?.priceUsd ?? null),
                marketId,
                maturity: info?.maturity ?? null,
                size,
                reduceOnly: true,
              },
              fill ?? undefined,
              info?.priceUsd ?? null,
            ),
          ];
    if (fill && statusCode < 300) {
      const filled = finite(fill.filledSize) ?? 0;
      status = filled === 0 ? 'failed' : (finite(fill.shortfallSize) ?? 0) > 0 ? 'partial' : 'done';
      if (status !== 'done') reason = failureOf([fill]);
    } else if (statusCode < 300 && data.closed === false) {
      // The orders were cancelled and no position was left to close; the
      // ticket shows this as a failure.
      status = 'failed';
      reason = { code: 'nothing-to-close', message: 'No position was left to close after the orders were cancelled.' };
    }
  } else {
    action = req.intent === 'close' ? 'close' : 'open';
    const estimate = quoteOf(data.estimate);
    quotes = estimate ? [estimate] : [];
    const fills = result ? recs(result.legs) : [];
    legs = sentLegs(req.legs, estimate, req.intent === 'close', market).map((leg) =>
      withFill(leg, fills.find((f) => intOf(f.marketId) === leg.marketId), estimate?.priceUsd ?? null),
    );
    if (result && statusCode < 300) {
      status = result.filledNothing === true ? 'failed' : result.partial === true ? 'partial' : 'done';
      if (status !== 'done') reason = failureOf(fills);
    }
  }

  const error = isRecord(res.error) ? res.error : {};
  const coin =
    quotes.flatMap((q) => q.legs.map((l) => wireCoin(l.base))).find((c) => c !== null) ??
    legs.map((l) => (l.marketId === null ? null : wireCoin(market?.(l.marketId)?.base))).find((c) => c) ??
    null;
  const filled = legs.some((l) => l.filledSize !== undefined);
  const sent = sentOnly(legs);
  return {
    id: `bo-${randomUUID()}`,
    at: iso(now),
    type: 'action',
    action,
    status,
    runId: null,
    mode: null,
    coin,
    legs: legs.slice(0, 10),
    from: null,
    to: null,
    sizeUsd: maxOf(legs.map((l) => l.notionalUsd)),
    filledUsd: filled ? filledUsdOf(legs) : null,
    ...(route === 'pair' && sent.length === 2 ? { unhedgedSize: unhedgedOf(sent) } : {}),
    reasonCode: statusCode < 300 ? reason.code : text(error.category, 40),
    reason: maskOrNull(statusCode < 300 ? reason.message : typeof error.message === 'string' ? error.message : null),
    execution: filled ? borosExecution(legs, ctx.sentAt === undefined ? null : Math.max(0, (now - ctx.sentAt) / 1000)) : null,
    submitId,
    // The answer of an earlier send with the same key; its fills are counted there.
    ...(data.replayed === true ? { replayed: true } : {}),
  };
}

/** A `preview` event from a Boros pair or roll quote. */
export function borosPreviewEvent(route: 'pair' | 'roll', body: unknown, answer: unknown, now: number, market?: BorosMarketLookup): SharingEvent | null {
  const req = isRecord(body) ? body : {};
  const data = dataOf(answer);
  const quotes =
    route === 'roll'
      ? [isRecord(data.exit) ? data.exit.simulation : null, isRecord(data.entry) ? data.entry.simulation : null].map(quoteOf)
      : [quoteOf(data.simulation)];
  const known = quotes.filter((q): q is Quote => q !== null);
  if (known.length === 0) return null;
  // A roll's first quote is its exit; a pair quote closes on the close intent.
  const legs = quotes.flatMap((q, i) => {
    if (!q) return [];
    const closing = route === 'roll' ? i === 0 : req.intent === 'close';
    const traded = q.legs.filter((l) => (finite(isRecord(l.sizing) ? l.sizing.deltaSize : null) ?? 0) !== 0);
    return (traded.length > 0 ? traded : q.legs).map((l) => quotedLeg(l, q.priceUsd, closing, market));
  });
  const opening = route === 'roll' ? (quotes[1] ?? null) : (quotes[0] ?? null);
  const single = opening?.legs.filter((l) => (finite(isRecord(l.sizing) ? l.sizing.deltaSize : null) ?? 0) !== 0) ?? [];
  const fixedApr = opening ? (finite(opening.sim.estSpreadApr) ?? (single.length === 1 ? finite(single[0].execApr) : null)) : null;
  // The worst traded leg's estimated fill against its mid.
  const slippage = maxOf(
    known.flatMap((q) => q.legs.filter((l) => (finite(isRecord(l.sizing) ? l.sizing.deltaSize : null) ?? 0) !== 0).map((l) => finite(l.estSlippageApr))),
  );
  return {
    id: `pv-${randomUUID()}`,
    at: iso(now),
    type: 'preview',
    action: route === 'roll' ? 'roll' : req.intent === 'close' ? 'close' : 'open',
    runId: null,
    coin: known.flatMap((q) => q.legs.map((l) => wireCoin(l.base))).find((c) => c !== null) ?? null,
    legs: legs.slice(0, 10),
    sizeUsd: maxOf(legs.map((l) => l.notionalUsd)),
    aprSlippageBp: slippage === null ? null : slippage * 10_000,
    estimatedFeesUsd: sumOf(known.map((q) => times(finite(q.sim.costToCrossSize), q.priceUsd))),
    fixedApr,
  };
}

/** A send route a press can name, other than the Boros sends. */
export type JobRoute = 'deals' | 'deal-command' | 'rebalance' | 'rebalance-command' | 'twap' | 'twap-command' | 'transfer' | 'order-cancel';

const commandOf = (route: string): string | null => /\/:id\/(\w+)$/.exec(route)?.[1] ?? null;

const COMMAND_ROUTES = new Set<JobRoute>(['deal-command', 'rebalance-command', 'twap-command']);
export const isCommandRoute = (kind: JobRoute): boolean => COMMAND_ROUTES.has(kind);

function jobActionOf(kind: JobRoute, route: string, body: Rec): SubmitAction {
  const command = commandOf(route);
  if (kind === 'deals') return isRecord(body.a) && body.a.reduceOnly === true ? 'close' : 'open';
  if (kind === 'twap') return 'twap';
  if (kind === 'transfer') return 'transfer';
  if (kind === 'order-cancel') return 'cancel';
  if (kind === 'rebalance') {
    if (body.kind === 'delever') return 'delever';
    if (body.kind === 'twap') return 'twap';
    if (body.kind === 'realize') return isRecord(body.then) && body.then.goal === 'repay' ? 'clear-debt' : 'realize';
    return body.goal === 'repay' ? 'clear-debt' : 'rebalance';
  }
  if (command === 'fix') return body.action === 'unwind' ? 'unwind' : kind === 'twap-command' ? 'twap' : 'rebalance';
  if (command === 'resume' || command === 'abandon' || command === 'stop' || command === 'pause' || command === 'convert' || command === 'repeg') return command;
  return kind === 'twap-command' ? 'twap' : kind === 'deal-command' ? 'open' : 'rebalance';
}

/** The run a send names: its route id, or the client id a create carried. An
 * Open Orders cancel names the venue's order id, never a run: its run is the
 * deal that owns the order, when the answer names one. */
export function jobRunOf(kind: JobRoute, params: unknown, body: unknown, answer: unknown): string | null {
  if (kind === 'order-cancel') {
    const deal = text(dataOf(answer).dealId, 200);
    return deal === null ? null : runIdOf(deal);
  }
  const id = isRecord(params) ? text(params.id, 200) : null;
  const created = text(dataOf(answer).id, 200) ?? (isRecord(body) ? text(body.id, 200) : null);
  const raw = id ?? created;
  if (raw === null) return null;
  return kind === 'deals' || kind === 'deal-command' ? runIdOf(raw) : wireId(raw);
}

/** The perp legs a deal or TWAP request names, for a send the route refused. */
function requestedDealLegs(deal: Rec): EventLeg[] {
  const size = finite(deal.qty);
  return [deal.a, deal.b].filter(isRecord).flatMap((leg): EventLeg[] => {
    const symbol = text(leg.symbol, 80);
    if (symbol === null || (leg.side !== 'BUY' && leg.side !== 'SELL')) return [];
    const reduceOnly = leg.reduceOnly === true;
    return [
      {
        kind: 'perp',
        venue: wireVenue(parseSymbol(symbol).exchange),
        positionSide: positionSide(leg.side, reduceOnly),
        orderSide: orderSideOf(leg.side),
        notionalUsd: null,
        marketId: null,
        maturity: null,
        symbol: wireSymbol(symbol),
        size,
        reduceOnly,
      },
    ];
  });
}

/** An `action` event, status `failed`, for a send a route refused after a press. */
export function refusedSendEvent(
  kind: JobRoute,
  route: string,
  body: unknown,
  params: unknown,
  statusCode: number,
  answer: unknown,
  submitId: string,
  now: number,
): SharingEvent | null {
  if (statusCode < 400) return null;
  const req = isRecord(body) ? body : {};
  const error = isRecord(answer) && isRecord(answer.error) ? answer.error : {};
  const deal = kind === 'deals' ? req : kind === 'twap' && isRecord(req.deal) ? req.deal : null;
  const legs = deal ? requestedDealLegs(deal) : [];
  const dealCoin = deal && isRecord(deal.a) ? wireCoin(parseSymbol(text(deal.a.symbol, 80) ?? '').base) : null;
  return {
    id: `rf-${randomUUID()}`,
    at: iso(now),
    type: 'action',
    action: jobActionOf(kind, route, req),
    status: 'failed',
    runId: jobRunOf(kind, params, body, null),
    mode: null,
    coin: kind === 'transfer' ? wireCoin(req.coin) : dealCoin,
    legs,
    from: null,
    to: null,
    sizeUsd: null,
    filledUsd: null,
    reasonCode: text(error.category, 40) ?? `http-${statusCode}`,
    reason: maskOrNull(typeof error.message === 'string' ? error.message : null),
    execution: null,
    submitId,
    route,
    command: commandOf(route),
    httpStatus: statusCode,
  };
}

/** An `action` event, status `accepted`, for a run command the route took. A
 * command that changes no status later still has this outcome. */
export function commandAcceptedEvent(
  kind: JobRoute,
  route: string,
  body: unknown,
  params: unknown,
  statusCode: number,
  answer: unknown,
  submitId: string,
  now: number,
): SharingEvent | null {
  if (!isCommandRoute(kind) || statusCode >= 400) return null;
  return {
    id: `cm-${randomUUID()}`,
    at: iso(now),
    type: 'action',
    action: jobActionOf(kind, route, isRecord(body) ? body : {}),
    status: 'accepted',
    runId: jobRunOf(kind, params, body, answer),
    mode: null,
    coin: null,
    legs: [],
    from: null,
    to: null,
    sizeUsd: null,
    filledUsd: null,
    reasonCode: null,
    reason: null,
    execution: null,
    submitId,
    route,
    command: commandOf(route),
    httpStatus: statusCode,
  };
}

/** An Open Orders cancel the route took. A deal's order is stopped through
 * its deal, which then reports its own end. */
export function orderCancelEvent(answer: unknown, submitId: string, now: number): SharingEvent {
  return {
    id: `oc-${randomUUID()}`,
    at: iso(now),
    type: 'action',
    action: 'cancel',
    status: 'done',
    runId: jobRunOf('order-cancel', null, null, answer),
    mode: null,
    coin: null,
    legs: [],
    from: null,
    to: null,
    sizeUsd: null,
    filledUsd: null,
    reasonCode: null,
    reason: null,
    execution: null,
    submitId,
  };
}
