import { type BorosOrderBook, norm18 } from '../boros/client';
import { walkBorosBook } from '../boros/opportunities';
import { CoreError } from '../errors';
import { type NormalizedBook, touchOf } from '../estimate/books';
import { type MakerLegInput, pickMakerLeg } from '../estimate/makerLeg';
import { feeRowsForTier } from '../estimate/crossexFeeTiers';
import { resolveFeeRates, type VenueFeeRow } from '../estimate/fees';
import { makerInputOf } from '../estimate/fill';
import { commonLotOf, floorToStep, roundToStep } from '../numbers';
import { type AccountLike, imUsedOf, type Pool } from './plan';
import { lotOf, marketCapUsd, minQtyOf, type PerpRule, type PerpSide, positiveOf, type RealizeExec } from './realize';
import { impactOf, oneOrderUsdOf, type SliceOption, sliceOptions, sliceQtys } from './slices';

export interface DeleverRequest {
  perps: { symbol: string; qty: number }[];
  boros: { marketId: number; size: number }[];
  exec: RealizeExec;
}

export interface DeleverEstimate {
  feePerpsUsd: number;
  feeBorosUsd: number;
  impactUsd: number;
  impactBorosUsd: number;
  totalUsd: number;
}

export interface DeleverPlan {
  legs: { symbol: string; exchange: string; base: string; side: PerpSide; before: number; after: number; closeQty: number; closeAll: boolean }[];
  boros: { marketId: number; before: number; after: number; closeSize: number }[];
  imUsed: { account: Pool; before: number; after: number }[];
  makerLeg: 0 | 1;
  sliceOptions: SliceOption[];
  defaultSliceUsd: number;
  estimates: Record<RealizeExec, DeleverEstimate>;
  notHedgedMaxQty: number;
  notHedgedMaxUsd: number;
  refused: DeleverRefusal | null;
}

export type DeleverRefusal =
  | { reason: 'below-min'; venue: string; minQty: number; coin: string }
  | { reason: 'same-side'; coin: string };

export interface DeleverInput {
  request: DeleverRequest;
  positions: {
    symbol: string;
    exchange: string;
    base: string;
    side: PerpSide;
    qty: number;
    markPrice: number;
    initialMargin: number;
    maxLeverage?: string;
  }[];
  boros: {
    marketId: number;
    size: number;
    book: BorosOrderBook | null;
    collateralPriceUsd: number;
    feeRate: number;
    yearsToMaturity: number;
  }[];
  books: Record<string, NormalizedBook | null>;
  feeRows: VenueFeeRow[];
  rules: Record<string, PerpRule>;
  account: AccountLike;
}

interface Leg {
  symbol: string;
  exchange: string;
  base: string;
  side: PerpSide;
  held: number;
  asked: number;
  mark: number;
  maxLeverage?: string;
  initialMargin: number;
  rule: PerpRule;
  lot: string;
  makerRate: number;
  takerRate: number;
  book: NormalizedBook;
  mid: number;
}

interface BorosLeg {
  marketId: number;
  before: number;
  after: number;
  closeSize: number;
  feeUsd: number;
  impactUsd: number;
}

function ratesOf(feeRows: VenueFeeRow[], symbol: string, exchange: string): { makerRate: number; takerRate: number } {
  const rates = resolveFeeRates(feeRows, symbol) ?? resolveFeeRates(feeRowsForTier('vip0', [exchange]), symbol);
  return { makerRate: rates?.makerRate ?? 0, takerRate: rates?.takerRate ?? 0 };
}

function legOf(input: DeleverInput, asked: DeleverRequest['perps'][number]): Leg {
  const position = input.positions.find((row) => row.symbol === asked.symbol);
  if (!position) throw new CoreError(`No open position on ${asked.symbol}.`);
  if (!(position.markPrice > 0)) throw new CoreError(`No mark price for ${asked.symbol}.`);
  const book = input.books[asked.symbol] ?? null;
  const touch = touchOf(book);
  if (!book || !touch) throw new CoreError(`No order book for ${asked.symbol}.`);
  const rule = input.rules[asked.symbol] ?? {};
  return {
    symbol: position.symbol,
    exchange: position.exchange,
    base: position.base,
    side: position.side,
    held: positiveOf(Math.abs(position.qty)),
    asked: positiveOf(asked.qty),
    mark: position.markPrice,
    maxLeverage: position.maxLeverage,
    initialMargin: positiveOf(position.initialMargin),
    rule,
    lot: lotOf(rule),
    ...ratesOf(input.feeRows, position.symbol, position.exchange),
    book,
    mid: touch.mid,
  };
}

const closeSideOf = (leg: Leg): 'BUY' | 'SELL' => (leg.side === 'LONG' ? 'SELL' : 'BUY');

function sameSizeOf(legs: Leg[], lot: string): number {
  const held = Math.min(...legs.map((leg) => leg.held));
  const want = Math.min(held, ...legs.map((leg) => leg.asked));
  const qty = Number(roundToStep(want, lot, 'down'));
  return qty > held ? Number(floorToStep(held, lot)) : qty;
}

function closesWhole(legs: Leg[], leg: Leg, closeQty: number, lot: string): boolean {
  const pair = Math.min(...legs.map((row) => row.held));
  const fine = legs.map((row) => row.lot).reduce((a, b) => (Number(b) < Number(a) ? b : a));
  const underLot = (qty: number): boolean => Number(roundToStep(qty, fine, 'nearest')) < Number(lot);
  return underLot(pair - closeQty) && underLot(leg.held - pair);
}

function impactUsdOf(leg: Leg, qtys: number[]): number {
  return qtys.reduce((total, qty) => total + (impactOf(leg.book, closeSideOf(leg), leg.mid, qty)?.usd ?? 0), 0);
}

const closeInputOf = (leg: Leg, qty: number): MakerLegInput => makerInputOf(leg.book, closeSideOf(leg), leg.mid, qty, leg);

function borosMidOf(book: BorosOrderBook): number | null {
  const bid = book.bids[0]?.[0];
  const ask = book.asks[0]?.[0];
  return Number.isFinite(bid) && Number.isFinite(ask) ? (bid + ask) / 2 : null;
}

function borosImpactAprOf(levels: Array<[number, number]>, size: number, mid: number | null): number {
  const walk = walkBorosBook(levels, size, 1);
  if (!walk) return 0;
  const valid = levels.filter(([apr, levelSize]) => Number.isFinite(apr) && levelSize > 0);
  const best = valid[0][0];
  const worst = valid[valid.length - 1][0];
  const avgApr = (walk.execApr * walk.filledUsd + worst * (size - walk.filledUsd)) / size;
  return Math.abs(avgApr - (mid ?? best));
}

function borosLegOf(input: DeleverInput, asked: DeleverRequest['boros'][number]): BorosLeg {
  const live = input.boros.find((row) => row.marketId === asked.marketId);
  if (!live) throw new CoreError(`No open Boros position on market ${asked.marketId}.`);
  const held = positiveOf(Math.abs(live.size));
  const closeSize = Math.min(held, positiveOf(asked.size));
  const sign = live.size < 0 ? -1 : 1;
  const notionalYears = closeSize * positiveOf(live.collateralPriceUsd) * positiveOf(live.yearsToMaturity);
  const levels = live.book ? (live.size < 0 ? live.book.asks : live.book.bids) : [];
  const impactApr = live.book && closeSize > 0 ? borosImpactAprOf(levels, closeSize, borosMidOf(live.book)) : 0;
  return {
    marketId: live.marketId,
    before: live.size,
    after: sign * (held - closeSize),
    closeSize,
    feeUsd: positiveOf(live.feeRate) * notionalYears,
    impactUsd: impactApr * notionalYears,
  };
}

function imUsedAfterOf(account: AccountLike, legs: Leg[], closeQtys: number[]): DeleverPlan['imUsed'] {
  const marginBalance = Number(account.marginBalance);
  const initialMargin = Math.max(0, Number(account.initialMargin) || 0);
  const freed = legs.reduce((total, leg, index) => total + (leg.held > 0 ? leg.initialMargin * (closeQtys[index] / leg.held) : 0), 0);
  return imUsedOf(account).map((row) => ({
    account: row.account,
    before: row.pct,
    after: marginBalance > 0 ? Math.max(0, initialMargin - freed) / marginBalance : row.pct,
  }));
}

function refusalOf(legs: Leg[], closeQty: number): DeleverRefusal | null {
  if (legs[0].side === legs[1].side) return { reason: 'same-side', coin: legs[0].base };
  const short = legs
    .map((leg) => ({ leg, minQty: minQtyOf(leg.rule, leg.lot, leg.mark) }))
    .filter(({ minQty }) => closeQty < minQty)
    .sort((a, b) => b.minQty - a.minQty)[0];
  return short ? { reason: 'below-min', venue: short.leg.exchange, minQty: short.minQty, coin: short.leg.base } : null;
}

function assertDistinct(request: DeleverRequest): void {
  const [a, b] = request.perps;
  if (!a || !b || request.perps.length !== 2 || a.symbol === b.symbol) throw new CoreError('A Delever closes two perps.');
  const markets = request.boros.map((leg) => leg.marketId);
  if (new Set(markets).size !== markets.length) throw new CoreError('A Boros market is listed twice.');
}

export function planDelever(input: DeleverInput, twapQtys?: number[]): DeleverPlan {
  const { request } = input;
  assertDistinct(request);
  const legs = request.perps.map((asked) => legOf(input, asked));
  if (legs[0].base !== legs[1].base) throw new CoreError('Both perps of a Delever must be on the same coin.');
  // The run slices both perps on the step each can trade, so the plan sizes on it too.
  const lot = commonLotOf(legs.map((leg) => leg.lot));
  const closeQty = sameSizeOf(legs, lot);
  const makerLeg = pickMakerLeg(closeInputOf(legs[0], closeQty), closeInputOf(legs[1], closeQty)).leg === 'a' ? 0 : 1;
  const lead = legs[makerLeg];
  const follow = legs[makerLeg === 0 ? 1 : 0];
  const minQty = Math.max(...legs.map((leg) => minQtyOf(leg.rule, lot, leg.mark)));
  const mid = follow.mid;
  const slice = { book: follow.book, side: closeSideOf(follow), mid };
  const maxUsd = Math.min(...legs.map((leg) => marketCapUsd({ maxLeverage: leg.maxLeverage }, leg.rule, leg.exchange, leg.mark)));
  const defaultSliceUsd = oneOrderUsdOf(maxUsd);
  const chosenUsd = Math.min(defaultSliceUsd, maxUsd);
  const qtys = twapQtys && twapQtys.length > 0 ? twapQtys : sliceQtys(closeQty, chosenUsd > 0 ? chosenUsd / mid : 0, minQty, lot);
  const notHedgedMaxQty = qtys.reduce((max, qty) => Math.max(max, qty), 0);
  const whole = legs.map((leg) => closeQty > 0 && closesWhole(legs, leg, closeQty, lot));
  const heldOf = (marketId: number): number => Math.abs(input.boros.find((row) => row.marketId === marketId)?.size ?? 0);
  const pairQty = Math.min(...legs.map((leg) => leg.held));
  const borosAsked = (asked: DeleverRequest['boros'][number]): DeleverRequest['boros'][number] => {
    const held = heldOf(asked.marketId);
    const sliver = pairQty > 0 ? ((held * Number(lot)) / pairQty) * (1 + 1e-9) : 0;
    return whole.every(Boolean) && asked.size > 0 && held - asked.size <= sliver ? { ...asked, size: held } : asked;
  };
  const boros = request.boros.map((asked) => borosLegOf(input, borosAsked(asked)));
  const feeBorosUsd = boros.reduce((total, leg) => total + leg.feeUsd, 0);
  const borosImpactUsd = boros.reduce((total, leg) => total + leg.impactUsd, 0);
  const feeOf = (leg: Leg, rate: number): number => closeQty * leg.mark * rate;
  const estimateOf = (feePerpsUsd: number, perpImpactUsd: number): DeleverEstimate => {
    const impactUsd = perpImpactUsd + borosImpactUsd;
    return { feePerpsUsd, feeBorosUsd, impactUsd, impactBorosUsd: borosImpactUsd, totalUsd: feePerpsUsd + feeBorosUsd + impactUsd };
  };
  const followImpactUsd = impactUsdOf(follow, qtys);
  const leadPastBook = (qty: number): boolean => request.exec === 'market' && (impactOf(lead.book, closeSideOf(lead), lead.mid, qty)?.pastBook ?? true);
  const options = sliceOptions({ ...slice, totalQty: closeQty, minQty, lot, maxUsd }).map((option) =>
    option.pastBook || !leadPastBook(option.notHedgedMaxQty) ? option : { ...option, pastBook: true },
  );
  return {
    legs: legs.map((leg, index) => ({
      symbol: leg.symbol,
      exchange: leg.exchange,
      base: leg.base,
      side: leg.side,
      before: leg.held,
      after: whole[index] ? 0 : Number(roundToStep(leg.held - closeQty, leg.lot, 'nearest')),
      closeQty,
      closeAll: whole[index],
    })),
    boros: boros.map(({ marketId, before, after, closeSize }) => ({ marketId, before, after, closeSize })),
    imUsed: imUsedAfterOf(input.account, legs, legs.map((leg, index) => (whole[index] ? leg.held : closeQty))),
    makerLeg,
    sliceOptions: options,
    defaultSliceUsd,
    estimates: {
      maker: estimateOf(feeOf(lead, lead.makerRate) + feeOf(follow, follow.takerRate), followImpactUsd),
      market: estimateOf(
        feeOf(lead, lead.takerRate) + feeOf(follow, follow.takerRate),
        impactUsdOf(lead, qtys) + followImpactUsd,
      ),
    },
    notHedgedMaxQty,
    notHedgedMaxUsd: notHedgedMaxQty * mid,
    refused: refusalOf(legs, closeQty),
  };
}

export interface BorosCloseSend {
  sentAt: number;
  midApr: number | null;
  walkApr: number | null;
}

export interface BorosCloseCostInput {
  marketId: number;
  direction: 'long' | 'short';
  late: { size: number; sends: BorosCloseSend[] };
  fresh: { size: number; send: BorosCloseSend } | null;
  skip: string[];
  skipTx?: string[];
  dueTx?: string[];
}

export interface BorosCloseCost {
  feeUsd: number;
  impactUsd: number;
  ids: string[];
  txHashes: string[];
  complete: boolean;
}

export type BorosCloseCharge = BorosCloseCost & { gasUsd: number; gasTxs: string[]; gasDue: string[] };

export interface BorosFillRow {
  id: string;
  time: number;
  fee: string;
  prevPositionS: string;
  postPositionS: string;
  fixedApr: number;
  txHash?: string;
}

const BOROS_CLOCK_SLACK_SEC = 5;

export function borosCloseCostOf(
  input: BorosCloseCostInput,
  fills: BorosFillRow[] | null,
  market: { feeRate: number; priceUsd: number; yearsAt: (sec: number) => number },
  nowSec: number,
): BorosCloseCost {
  const sign = input.direction === 'long' ? 1 : -1;
  const gapUsd = (rate: number, mid: number | null, size: number, years: number): number =>
    mid !== null && Number.isFinite(rate) && Number.isFinite(mid) ? sign * (rate - mid) * size * years * market.priceUsd : 0;
  const sizeOf = (t: BorosFillRow): number => norm18(t.postPositionS) - norm18(t.prevPositionS);
  const skip = new Set(input.skip);
  const own = (fills ?? []).filter((t) => !skip.has(t.id) && sign * sizeOf(t) > 0).sort((a, b) => a.time - b.time);
  const dust = Math.max(1e-9, (input.late.size + (input.fresh?.size ?? 0)) * 1e-6);
  const startOf = (send: BorosCloseSend): number => Math.floor(send.sentAt / 1000) - BOROS_CLOCK_SLACK_SEC;
  const used = new Set<string>();
  const ids: string[] = [];
  const txHashes = new Set<string>();
  let feeUsd = 0;
  let impactUsd = 0;
  const take = (send: BorosCloseSend, untilSec: number, want: number): number => {
    let left = want;
    for (const t of own) {
      if (left <= dust) break;
      if (used.has(t.id) || t.time < startOf(send) || t.time >= untilSec) continue;
      const whole = Math.abs(sizeOf(t));
      const qty = Math.min(whole, left);
      used.add(t.id);
      ids.push(t.id);
      if (t.txHash) txHashes.add(t.txHash);
      feeUsd += norm18(t.fee) * (qty / whole) * market.priceUsd;
      impactUsd += gapUsd(t.fixedApr, send.midApr, qty, market.yearsAt(t.time));
      left -= qty;
    }
    return want - left;
  };
  const late = [...input.late.sends].sort((a, b) => a.sentAt - b.sentAt);
  let lateLeft = input.late.size;
  late.forEach((send, i) => {
    const next = late[i + 1] ?? input.fresh?.send;
    lateLeft -= take(send, next ? startOf(next) : Number.POSITIVE_INFINITY, lateLeft);
  });
  const years = market.yearsAt(nowSec);
  const estimate = (send: BorosCloseSend, size: number): void => {
    feeUsd += size * market.feeRate * market.priceUsd * years;
    if (send.walkApr !== null) impactUsd += gapUsd(send.walkApr, send.midApr, size, years);
  };
  if (fills === null && late[0]) estimate(late[0], lateLeft);
  if (!input.fresh) return { feeUsd, impactUsd, ids, txHashes: [...txHashes], complete: fills !== null };
  const { send, size } = input.fresh;
  const rest = size - take(send, Number.POSITIVE_INFINITY, size);
  estimate(send, rest);
  return { feeUsd, impactUsd, ids, txHashes: [...txHashes], complete: fills !== null && rest <= dust };
}

