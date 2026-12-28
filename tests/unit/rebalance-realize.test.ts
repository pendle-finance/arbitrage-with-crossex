import { describe, expect, it } from 'vitest';
import { deepenBook, type NormalizedBook, sigFigsWidth, touchOf } from '../../src/core/estimate/books';
import { walkBook } from '../../src/core/estimate/fill';
import { floorToStep } from '../../src/core/numbers';
import {
  bucketsFrom,
  CONVERT_MAX,
  fullPlanOf,
  planFor,
  REPAY_GOAL,
  realizeCostOf,
  realizeTabEstimateOf,
  realizeTabOf,
  type TwapSearch,
  twapJobsOf,
  realizeTwapNeedOf,
} from '../../src/core/rebalance/plan';
import {
  capsUsdOf,
  convertToLift,
  DRIFT_DEFAULT_SEC,
  exposureUsdOf,
  sliceReserveUsd,
  liftPerConvert,
  planRealize,
  type RealizeInput,
  type RealizeLeg,
  type RealizePlan,
  realizedNetUsd,
  realizeEstimateOf,
  realizeFeePerCoin,
  slicedEstimateOf,
  twapEstimateOf,
} from '../../src/core/rebalance/realize';
import { resolveFeeRates } from '../../src/core/estimate/fees';
import { costOf, sliceOf } from '../../web/src/panels/realizeTabCost';
import { newJob } from '../../src/server/rebalanceJob';
import { type SliceOption, twapQtysFor } from '../../src/core/rebalance/slices';
import { splitSlices } from '../../src/core/twap';
import {
  bookBb43,
  bookC0df,
  ETH_MARK,
  ethUp,
  FEE_ROWS,
  GATE_ETH,
  HL_ETH,
  ownerBook,
  OWNER_HL_ETH,
  perp,
  PERP_RULES,
  type RealizeBook,
  realizeBook,
  twoLegs,
} from './fixtures/realize-books';

/** The recorded books come from accounts where Gate held 20% of a borrow. */
const RECORDED_IM_RATE = 0.2;

const tabOf = (book: RealizeBook) => realizeTabOf(book.buckets, book.account, book.inputs, null);

const fullOf = (book: RealizeBook) => fullPlanOf(book.buckets, book.account, book.inputs);

const clearDebtOf = (book: RealizeBook): RealizePlan => {
  const realize = tabOf(book)?.clearDebt;
  if (!realize) throw new Error('no clear debt realize');
  return realize;
};

const OWNER_EVEN_MOVE = 45_314 - (45_314 - 29_812) / 2;

const bookInput = (book: RealizeBook, pool: 'HYPERLIQUID' | 'CROSSEX', moveUsd: number, over: Partial<RealizeInput> = {}): RealizeInput => {
  const payer = pool === 'HYPERLIQUID' ? book.spec.usdc : book.spec.usdt;
  const receiver = pool === 'HYPERLIQUID' ? book.spec.usdt : book.spec.usdc;
  return {
    pool,
    moveUsd,
    cashUsd: Math.max(0, payer.cash),
    borrowUsd: Math.max(0, -receiver.cash),
    borrowImRate: RECORDED_IM_RATE,
    availableMargin: book.spec.availableMargin,
    perps: book.spec.perps,
    books: book.spec.books,
    feeRows: FEE_ROWS,
    rules: PERP_RULES,
    ...over,
  };
};

const ownerRealize = (over: Partial<RealizeInput> = {}): RealizePlan => {
  const realize = planRealize(bookInput(ownerBook(), 'HYPERLIQUID', OWNER_EVEN_MOVE, over));
  if (!realize) throw new Error('no realize');
  return realize;
};

const costsOf = (legs: RealizeLeg[]): number => legs.reduce((total, leg) => total + leg.realizedUsd - realizedNetUsd(leg), 0);

const OWNER_ETH = 'HYPERLIQUID_FUTURE_ETH_USDC';

function input(over: Partial<RealizeInput>): RealizeInput {
  return {
    pool: 'HYPERLIQUID',
    moveUsd: 10_000,
    cashUsd: 0,
    borrowUsd: 1_000_000,
    borrowImRate: RECORDED_IM_RATE,
    availableMargin: 1_000_000,
    perps: [perp(OWNER_ETH, -66, 2_460, 1_821)],
    books: { [OWNER_ETH]: OWNER_HL_ETH },
    feeRows: FEE_ROWS,
    rules: PERP_RULES,
    ...over,
  };
}

const flatBook = (mid: number, half: number, size: number): NormalizedBook => ({
  bids: [[mid - half, size]],
  asks: [[mid + half, size]],
  ts: 0,
});

describe('planRealize on the owner book', () => {
  it('sizes one order to the need', () => {
    const realize = ownerRealize();
    expect(realize.legs).toHaveLength(1);
    expect(realize.legs[0]).toMatchObject({ exchange: 'HYPERLIQUID', base: 'ETH', side: 'SHORT', positionQty: 66 });
    expect(realize.legs[0].qty).toBe(54.0842);
    expect(realize.refused).toBeNull();
  });

  it('no realize when cash covers', () => {
    const owner = ownerBook();
    expect(planRealize(bookInput(owner, 'HYPERLIQUID', 3_000))).toBeNull();
    const plan = planFor(owner.buckets, owner.account, owner.inputs, { kind: 'custom', from: 'HYPERLIQUID', to: 'CROSSEX', amount: 3_000 });
    expect(plan.realize).toBeNull();
    const steps = plan.routes[plan.recommended ?? 'convert']?.steps ?? [];
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.every((step) => step.kind === 'round' || step.kind === 'convert')).toBe(true);
  });

  it('one order realizes qty times the move', () => {
    const leg = ownerRealize().legs[0];
    expect(Math.abs(leg.realizedUsd - leg.qty * (2_460 - 1_821))).toBeLessThanOrEqual(0.01);
  });

  it('converts just enough for the reopen', () => {
    const leg = ownerRealize().legs[0];
    const amount = leg.convert?.amount ?? 0;
    const lift = liftPerConvert(RECORDED_IM_RATE);
    const closeUsd = leg.closeFeeUsd + leg.closeImpactUsd;
    const input = bookInput(ownerBook(), 'HYPERLIQUID', OWNER_EVEN_MOVE);
    const imOf = (perp: { initialMargin?: string }) => Math.abs(Number(perp.initialMargin) || 0);
    const lead = input.perps.find((perp) => perp.symbol === leg.symbol)!;
    const hedgeImUsd = input.perps
      .filter((perp) => perp !== lead && perp.symbol?.includes('_ETH_') && Math.sign(Number(perp.positionQty)) === -Math.sign(Number(lead.positionQty)))
      .reduce((total, perp) => total + imOf(perp), 0);
    const exposureUsd = exposureUsdOf({ legImUsd: imOf(lead), hedgeImUsd, notionalUsd: Math.abs(Number(lead.positionQty)) * 1_821, debtRate: input.borrowUsd > 0 ? RECORDED_IM_RATE : 0 });
    const reserve = sliceReserveUsd({ qty: leg.qty, price: 1_821, marginPerCoin: 1_821 * 0.05, impactUsd: leg.reopenImpactUsd, seconds: DRIFT_DEFAULT_SEC, exposureUsd, nakedUsd: leg.qty * 1_821 });
    const passes = (converted: number) => -1_284 + converted * lift - closeUsd >= reserve;
    expect(lift).toBeCloseTo(0.2 * (1 - 0.0023) - 0.0023, 12);
    expect(leg.margin).toMatchObject({ at: 'gap', amount, firstQty: leg.qty });
    expect(amount).toBeGreaterThan(0);
    expect(passes(amount)).toBe(true);
    expect(passes(amount - 1)).toBe(false);
    expect(passes(amount - 0.01)).toBe(false);
  });

  it('fees at the account\'s taker rate', () => {
    const leg = ownerRealize().legs[0];
    expect(Math.abs(leg.closeFeeUsd - leg.qty * 1_821 * 0.00042)).toBeLessThanOrEqual(0.01);
    expect(Math.abs(leg.reopenFeeUsd - leg.qty * 1_821 * 0.00042)).toBeLessThanOrEqual(0.01);
  });

  it('impact walks both sides', () => {
    const leg = ownerRealize().legs[0];
    const mid = touchOf(OWNER_HL_ETH)?.mid ?? 0;
    const close = walkBook(OWNER_HL_ETH.asks, leg.qty);
    const reopen = walkBook(OWNER_HL_ETH.bids, leg.qty);
    expect(close && reopen).toBeTruthy();
    expect(leg.closeImpactUsd).toBeCloseTo(((close?.avgPrice ?? 0) - mid) * leg.qty, 6);
    expect(leg.reopenImpactUsd).toBeCloseTo((mid - (reopen?.avgPrice ?? 0)) * leg.qty, 6);
    expect(leg.impactBp).toBeCloseTo(((leg.closeImpactUsd + leg.reopenImpactUsd) / (leg.qty * mid)) * 10_000, 9);
  });

  it('realized cash covers the move and the fees', () => {
    const legs = ownerRealize().legs;
    const move = 45_314 - (45_314 - 29_812) / 2;
    const realized = legs.reduce((total, leg) => total + leg.realizedUsd, 0);
    expect(realized + 3_140).toBeGreaterThanOrEqual(move + costsOf(legs) - 1);
  });

  it('rounds the order up to the venue minimum', () => {
    const owner = ownerBook();
    const roomy = realizeBook({ ...owner.spec, availableMargin: 50_000 });
    const realize = planRealize(bookInput(roomy, 'HYPERLIQUID', 3_141));
    if (!realize) throw new Error('no realize');
    const leg = realize.legs[0];
    expect(realize.refused).toBeNull();
    expect(leg.convert).toBeNull();
    const lots = leg.qty / 0.0001;
    expect(Math.abs(lots - Math.round(lots))).toBeLessThan(1e-6);
    expect(leg.qty).toBeGreaterThanOrEqual(0.0001);
    expect(leg.qty * 1_821).toBeGreaterThanOrEqual(10);
    expect((leg.qty - 0.0001) * 1_821).toBeLessThan(10);
  });

  it('a small realize at negative free margin closes enough for its Convert to lift the reopen', () => {
    const realize = ownerRealize({ moveUsd: 3_141 });
    const leg = realize.legs[0];
    expect(realize.refused).toBeNull();
    expect(leg.margin?.at).toBe('gap');
    expect(leg.margin?.amount ?? 0).toBeLessThanOrEqual(3_140 + leg.qty * 639);
    expect(-1_284 + liftPerConvert(RECORDED_IM_RATE) * (leg.margin?.amount ?? 0) - leg.closeFeeUsd - leg.closeImpactUsd).toBeGreaterThanOrEqual(leg.reopenFeeUsd + leg.reopenImpactUsd);
  });

  it('parses the signed gate position strings', () => {
    const realize = planRealize(
      input({ perps: [{ symbol: OWNER_ETH, positionQty: '-66.0', entryPrice: '2460', markPrice: '1821', initialMargin: '6009.3' }] }),
    );
    expect(realize?.legs[0]).toMatchObject({ side: 'SHORT', positionQty: 66 });
    expect(realize?.legs[0].realizedUsd).toBeCloseTo((realize?.legs[0].qty ?? 0) * 639, 6);
  });
});

describe('planRealize leg order', () => {
  it('most-moved leg pays first, then the next', () => {
    const realize = clearDebtOf(twoLegs());
    expect(realize.legs.map((leg) => leg.base)).toEqual(['ETH', 'BTC']);
    expect(realize.legs[0].qty).toBe(20);
    expect(realize.legs[1].qty).toBeLessThan(2);
  });

  describe('pays the cheapest leg per dollar first, not the most-moved', () => {
    const ethMovedMore = () => {
      const book = twoLegs();
      const moved = (symbol: string) => {
        const p = book.spec.perps.find((row) => row.symbol === symbol)!;
        return Math.abs(Number(p.entryPrice) - Number(p.markPrice)) / Number(p.markPrice);
      };
      expect(moved('HYPERLIQUID_FUTURE_ETH_USDC')).toBeGreaterThan(moved('HYPERLIQUID_FUTURE_BTC_USDC'));
      return book;
    };
    const planOf = (over: Partial<RealizeInput>) => {
      const plan = planRealize(bookInput(ethMovedMore(), 'HYPERLIQUID', 15_000, over));
      if (!plan) throw new Error('no realize');
      return plan;
    };

    it('on equal rates and deep books the most-moved leg is also the cheapest', () => {
      expect(planOf({}).legs[0].base).toBe('ETH');
    });

    it('a more-moved leg on a thin book pays after the cheaper one', () => {
      const book = twoLegs();
      const plan = planOf({ books: { ...book.spec.books, HYPERLIQUID_FUTURE_ETH_USDC: flatBook(ETH_MARK, 100, 1_000) } });
      expect(plan.legs[0].base).toBe('BTC');
      expect(plan.refused).toBeNull();
    });

    it('a more-moved leg with a high special taker rate pays after the cheaper one', () => {
      const feeRows = FEE_ROWS.map((row) =>
        row.exchangeType === 'HYPERLIQUID'
          ? { ...row, specialFeeList: [{ symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', makerFeeRate: '0.03', takerFeeRate: '0.03' }] }
          : row,
      );
      const plan = planOf({ feeRows });
      expect(plan.legs[0].base).toBe('BTC');
      expect(plan.refused).toBeNull();
    });

    it('under a maker close, legs rank by the maker close fee with no close impact', () => {
      const feeRows = FEE_ROWS.map((row) =>
        row.exchangeType === 'HYPERLIQUID'
          ? {
              ...row,
              specialFeeList: [
                { symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', makerFeeRate: '0.001', takerFeeRate: '0.0002' },
                { symbol: 'HYPERLIQUID_FUTURE_BTC_USDC', makerFeeRate: '0', takerFeeRate: '0.0005' },
              ],
            }
          : row,
      );
      const eth = perp(OWNER_ETH, -400, 2_500, 2_000);
      const btc = perp('HYPERLIQUID_FUTURE_BTC_USDC', -5, 70_000, 60_000);
      const books = { [OWNER_ETH]: flatBook(2_000, 0.1, 10_000), HYPERLIQUID_FUTURE_BTC_USDC: flatBook(60_000, 3, 1_000) };
      const lead = (exec: RealizeInput['exec']) => planRealize(input({ moveUsd: 20_000, perps: [eth, btc], books, feeRows, exec }))?.legs.map((leg) => leg.base);
      expect(lead('market')).toEqual(['ETH']);
      expect(lead('maker')).toEqual(['BTC']);
    });

    const HL_BTC_SYM = 'HYPERLIQUID_FUTURE_BTC_USDC';
    const twoLevel = (mid: number, nearHalf: number, nearSize: number, farHalf: number, farSize: number): NormalizedBook => ({
      bids: [[mid - nearHalf, nearSize], [mid - farHalf, farSize]],
      asks: [[mid + nearHalf, nearSize], [mid + farHalf, farSize]],
      ts: 0,
    });
    const costOfPlan = (plan: RealizePlan | null): number => costsOf(plan?.legs ?? []);

    it('compares whole plans: a dearer leg first can make the whole plan cheaper', () => {
      const eth = perp(OWNER_ETH, -400, 2_500, 2_000);
      const btc = perp(HL_BTC_SYM, -5, 70_000, 60_000);
      const books = { [OWNER_ETH]: twoLevel(2_000, 0.5, 150, 60, 1_000), [HL_BTC_SYM]: flatBook(60_000, 500, 100) };
      const plan = planRealize(input({ moveUsd: 100_000, perps: [eth, btc], books }));
      const ethOnly = planRealize(input({ moveUsd: 100_000, perps: [eth], books }));
      expect(ethOnly?.refused).toBeNull();
      expect(plan?.refused).toBeNull();
      expect(plan?.legs.map((leg) => leg.base)).toEqual(['BTC', 'ETH']);
      expect(costOfPlan(plan)).toBeLessThan(costOfPlan(ethOnly) * 0.8);
    });

    it('with TWAP on, a leg whose whole order runs past the book but whose slices fit is not sent last', () => {
      const eth = perp(OWNER_ETH, -400, 2_500, 2_000);
      const btc = perp(HL_BTC_SYM, -5, 70_000, 60_000);
      const books = { [OWNER_ETH]: flatBook(2_000, 0.5, 100), [HL_BTC_SYM]: flatBook(60_000, 300, 100) };
      const plan = planRealize(input({ moveUsd: 60_000, perps: [eth, btc], books, twapSlices: 4 }));
      expect(plan?.refused).toBeNull();
      expect(plan?.legs[0].base).toBe('ETH');
    });

    it('with TWAP on, legs rank by the impact of their slices, not one whole-order walk', () => {
      const eth = perp(OWNER_ETH, -1_000, 2_200, 2_000);
      const btc = perp(HL_BTC_SYM, -50, 64_800, 60_000);
      const books = { [OWNER_ETH]: twoLevel(2_000, 0.2, 60, 8, 10_000), [HL_BTC_SYM]: flatBook(60_000, 120, 1_000) };
      const run = (twapSlices?: number) => planRealize(input({ moveUsd: 100_000, perps: [eth, btc], books, twapSlices }));
      expect(run()?.legs[0].base).toBe('BTC');
      const sliced = run(10);
      expect(sliced?.refused).toBeNull();
      expect(sliced?.legs.map((leg) => leg.base)).toEqual(['ETH']);
    });

    it('flags a usable one-order plan when a past-book plan is cheaper in TWAP, so TWAP turns on', () => {
      const eth = perp(OWNER_ETH, -1_000, 2_200, 2_000);
      const btc = perp(HL_BTC_SYM, -50, 64_800, 60_000);
      const books = { [OWNER_ETH]: flatBook(2_000, 0.5, 100), [HL_BTC_SYM]: flatBook(60_000, 30, 1_000) };
      const plan = planRealize(input({ moveUsd: 100_000, perps: [eth, btc], books }));
      expect(plan?.refused).toBeNull();
      expect(plan?.legs.map((leg) => leg.base)).toEqual(['BTC']);
      expect(plan?.twapCheaperAt).toBeGreaterThan(1);
      expect(realizeTwapNeedOf(plan ?? null, books)).toEqual({ on: true, slices: plan?.twapCheaperAt });
      const sliced = planRealize(input({ moveUsd: 100_000, perps: [eth, btc], books, twapSlices: 10 }));
      expect(sliced?.refused).toBeNull();
      expect(sliced?.legs.map((leg) => leg.base)).toEqual(['ETH']);
    });

    it('drops the past-book plan when its TWAP run costs more than a one-order plan', () => {
      const eth = perp(OWNER_ETH, -1_000, 2_200, 2_000);
      const btc = perp(HL_BTC_SYM, -50, 64_800, 60_000);
      const books = { [OWNER_ETH]: flatBook(2_000, 10, 100), [HL_BTC_SYM]: flatBook(60_000, 30, 1_000) };
      const plan = planRealize(input({ moveUsd: 100_000, perps: [eth, btc], books }));
      expect(plan?.refused).toBeNull();
      expect(plan?.legs.map((leg) => leg.base)).toEqual(['BTC']);
      expect(plan?.twapCheaperAt).toBeUndefined();
    });

    const ladder = (mid: number, step: number, size: number): NormalizedBook => ({
      bids: Array.from({ length: 2_000 }, (_, k): [number, number] => [mid - step * (k + 1), size]),
      asks: Array.from({ length: 2_000 }, (_, k): [number, number] => [mid + step * (k + 1), size]),
      ts: 0,
    });

    it('with TWAP on, a plan of two legs is priced with the slice count split across its legs', () => {
      const eth = perp(OWNER_ETH, -1_000, 2_200, 2_000);
      const btc = perp(HL_BTC_SYM, -15, 64_800, 60_000);
      const books = { [OWNER_ETH]: ladder(2_000, 0.2, 10), [HL_BTC_SYM]: ladder(60_000, 6, 1 / 6) };
      const twapCostOf = (plan: RealizePlan | null): number => {
        const covered = (plan?.legs ?? []).reduce((total, leg) => total + realizedNetUsd(leg), 0);
        if (!plan || plan.refused || covered < 100_000) return Infinity;
        const usd = plan.legs.map((leg) => leg.qty * (leg.base === 'ETH' ? 2_000 : 60_000));
        const counts = plan.legs.length === 1 ? [10] : splitSlices(10, usd).map((count) => Math.max(2, count));
        const qtys = Object.fromEntries(plan.legs.map((leg, index) => [leg.symbol, twapQtysFor(leg.qty, counts[index], leg.base === 'ETH' ? '0.0001' : '0.00001', 0, Infinity)]));
        return twapEstimateOf(plan, 'market', books, qtys).totalUsd;
      };
      const planOn = (perps: RealizeInput['perps']) => planRealize(input({ moveUsd: 100_000, perps, books, twapSlices: 10 }));
      const picked = twapCostOf(planOn([eth, btc]));
      const alone = Math.min(twapCostOf(planOn([eth])), twapCostOf(planOn([btc])));
      expect(Number.isFinite(picked)).toBe(true);
      expect(picked).toBeLessThanOrEqual(alone + 0.01);
    });

    it('a leg with no book sorts last, so a cheaper leg that covers the need adds no refusal', () => {
      const book = twoLegs();
      const plan = planOf({ books: { ...book.spec.books, HYPERLIQUID_FUTURE_ETH_USDC: null } });
      expect(plan.legs.map((leg) => leg.base)).toEqual(['BTC']);
      expect(plan.refused).toBeNull();
    });
  });

  it('two legs clear the debt', () => {
    expect(fullOf(twoLegs())).toMatchObject({ clearsBorrow: true, needsRealize: true, refused: null });
  });

  it.each([
    ['owner', ownerBook()],
    ['two legs', twoLegs()],
    ['bb43', bookBb43()],
    ['c0df', bookC0df()],
  ] as const)('the debt plan realizes in one cash wallet only, as one realize run does: %s', (_, book) => {
    const plan = planFor(book.buckets, book.account, book.inputs, REPAY_GOAL);
    expect(new Set((plan.realize?.legs ?? []).map((leg) => leg.pool)).size).toBeLessThanOrEqual(1);
    const tab = tabOf(book);
    if (plan.realize && tab?.clearDebt) expect(tab.clearDebt.legs.map((leg) => leg.symbol)).toEqual(plan.realize.legs.map((leg) => leg.symbol));
  });

  it.each([
    ['owner', ownerBook()],
    ['two legs', twoLegs()],
  ] as const)('the debt plan the transfer after a Realize reads plans the route alone, on the cash there is now: %s', (_, book) => {
    const plan = planFor(book.buckets, book.account, book.inputs, REPAY_GOAL);
    expect(plan.realize ?? null).toBeNull();
    expect(plan.balanced).toBe(false);
  });

  it('prices the realize with each route on its own', () => {
    const full = fullOf(twoLegs())!;
    expect(full.routes.convert).toBeDefined();
    for (const each of Object.values(full.routes)) expect(each!.costUsd).toBeGreaterThanOrEqual(full.realizeCostUsd);
    expect(full.routes[full.route]!.costUsd).toBe(full.costUsd);
    expect(full.routes[full.route]!.debtLeftUsd < 1).toBe(full.clearsBorrow);
  });

  it('switches leg when the first cannot fund its convert', () => {
    const realize = clearDebtOf(bookBb43());
    expect(realize.legs[0].base).toBe('BTC');
    expect(realize.legs[0].positionQty).toBeCloseTo(92.7, 1);
    expect(Math.abs(realize.legs[0].qty - 62.03773)).toBeLessThanOrEqual(0.00001);
    expect(realize.legs[0].margin?.at).toBe('gap');
    expect(realize.legs.some((leg) => leg.base === 'ETH')).toBe(false);
    expect(realize.refused).toBeNull();
  });

  it('splits a convert above 500,000', () => {
    const convert = clearDebtOf(bookBb43()).legs[0].convert;
    expect(convert?.amount).toBeGreaterThan(CONVERT_MAX);
    expect(convert?.count).toBe(Math.ceil((convert?.amount ?? 0) / CONVERT_MAX));
    expect(convert?.count).toBe(3);
  });

  it('gate long pays when eth rises', () => {
    const up = ethUp();
    const leg = planRealize(bookInput(up, 'CROSSEX', 42_900 - (42_900 - 18_400) / 2))?.legs[0];
    expect(leg).toMatchObject({ exchange: 'GATE', base: 'ETH', side: 'LONG', pool: 'CROSSEX' });
    expect(Math.abs((leg?.qty ?? 0) - 47.369)).toBeLessThanOrEqual(0.001);
    expect(clearDebtOf(up).legs[0]).toMatchObject({ exchange: 'GATE', base: 'ETH', side: 'LONG', pool: 'CROSSEX' });
    expect(fullOf(up)?.clearsBorrow).toBe(true);
  });
});

describe('planRealize sizes and refusals', () => {
  it('one order per leg, no cap', () => {
    const realize = planRealize(
      input({
        moveUsd: 1_917_000,
        perps: [perp(OWNER_ETH, -3_300, ETH_MARK + 639, ETH_MARK)],
        books: { [OWNER_ETH]: HL_ETH },
      }),
    );
    expect(realize?.legs).toHaveLength(1);
    expect(realize?.legs[0].qty).toBeGreaterThanOrEqual(3_000);
    expect(realize?.legs[0].qty).toBeLessThan(3_100);
    expect(realize?.refused).toBeNull();
  });

  it('no bp limit in refusals', () => {
    const realize = clearDebtOf(bookC0df());
    expect(realize.legs.map((leg) => `${leg.exchange} ${leg.base}`)).toEqual(['GATE BTC', 'GATE ETH']);
    expect(Math.abs(realize.legs[1].impactBp - 42.8)).toBeLessThanOrEqual(0.1);
    expect(realize.refused).toMatchObject({ reason: 'no-margin', bp: null });
    const at = (half: number) =>
      planRealize(input({ moveUsd: 1_000, perps: [perp(OWNER_ETH, -10, 1_200, 1_000)], books: { [OWNER_ETH]: flatBook(1_000, half, 100) } }));
    const wide = at(1.255);
    expect(wide?.legs[0].impactBp).toBeCloseTo(25.1, 9);
    expect(wide?.refused).toBeNull();
    const refusals = [
      planRealize(input({ books: { [OWNER_ETH]: null } }))?.refused,
      planRealize(input({ availableMargin: -1_000_000 }))?.refused,
      planRealize(input({ feeRows: [] }))?.refused,
      planRealize(hlShortInput(1_000_000, { rules: { HYPERLIQUID_FUTURE_ETH_USDC: { lotSize: '0.0001', minSize: '1', maxMarketSize: '0.5' } } }))
        ?.refused,
    ];
    expect(refusals.map((refused) => refused?.reason)).toEqual(['past-book', 'no-margin', 'no-fee-rate', 'over-cap']);
    for (const refused of refusals) expect(Object.keys(refused ?? {})).not.toContain('maxBp');
  });

  it('refuses an order past the fetched book', () => {
    const thin = planRealize(input({ books: { [OWNER_ETH]: flatBook(1_821, 0.5, 1) } }));
    expect(thin?.refused).toEqual({ reason: 'past-book', bp: null });
    const unread = planRealize(input({ books: { [OWNER_ETH]: null } }));
    expect(unread?.refused).toEqual({ reason: 'past-book', bp: null });
  });

  it('refuses when no leg can fund its convert', () => {
    const realize = planRealize(input({ availableMargin: -1_000_000 }));
    expect(realize?.legs[0].convert?.amount).toBeGreaterThan(10_000);
    expect(realize?.refused).toMatchObject({ reason: 'no-margin', bp: null, margin: { availableUsd: -1_000_000 } });
    expect(realize?.refused?.margin?.requiredUsd).toBeGreaterThan(0);
  });

  it('no realize when closing loses money even with no Convert', () => {
    // 0.08% profit against a 0.084% Hyperliquid round-trip fee, with margin to spare.
    const thin = planRealize(input({ perps: [perp(OWNER_ETH, -66, 1_821 * 1.0008, 1_821)] }));
    expect(thin).toBeNull();
  });

  it('never realizes a USDC perp outside Hyperliquid and Lighter', () => {
    const owner = ownerBook();
    const perps = [perp('BINANCE_FUTURE_ETH_USDC', 66, 1_000, 1_821)];
    const book = { ...owner, inputs: { ...owner.inputs, perps } };
    expect(tabOf(book)).toBeNull();
    expect(fullOf(book)?.needsRealize).toBe(false);
    expect(planRealize(input({ pool: 'CROSSEX', perps }))).toBeNull();
  });

  it.each(['BINANCE', 'BYBIT', 'OKX', 'ASTER'])('realizes a %s USDT leg into USDT · CrossEx', (exchange) => {
    const symbol = `${exchange}_FUTURE_ETH_USDT`;
    const realize = planRealize(
      input({
        pool: 'CROSSEX',
        perps: [perp(symbol, 66, 1_000, 1_821)],
        books: { [symbol]: GATE_ETH },
        feeRows: [...FEE_ROWS, { exchangeType: exchange, futureMakerFee: '0.0002', futureTakerFee: '0.0005' }],
        rules: { ...PERP_RULES, [symbol]: PERP_RULES.GATE_FUTURE_ETH_USDT },
      }),
    );
    expect(realize?.refused).toBeNull();
    expect(realize?.legs[0]).toMatchObject({ pool: 'CROSSEX', symbol, exchange });
    expect(sumNet(realize?.legs ?? [])).toBeGreaterThanOrEqual(10_000 - 0.02);
  });

  it('realizes a lighter USDC leg into the Lighter wallet', () => {
    const symbol = 'LIGHTER_FUTURE_ETH_USDC';
    const realize = planRealize(
      input({
        pool: 'LIGHTER',
        perps: [perp(symbol, -66, 2_460, 1_821)],
        books: { [symbol]: OWNER_HL_ETH },
        feeRows: [...FEE_ROWS, { exchangeType: 'LIGHTER', futureMakerFee: '0', futureTakerFee: '0' }],
        rules: { ...PERP_RULES, [symbol]: PERP_RULES.HYPERLIQUID_FUTURE_ETH_USDC },
      }),
    );
    expect(realize?.refused).toBeNull();
    expect(realize?.legs[0]).toMatchObject({ pool: 'LIGHTER', symbol });
    expect(sumNet(realize?.legs ?? [])).toBeGreaterThanOrEqual(10_000 - 0.02);
  });
});

describe('planRealize and the free Hyperliquid borrow', () => {
  it('no realize under the free hyperliquid borrow', () => {
    expect(fullOf(ethUp(9_000))).toBeNull();
    expect(tabOf(ethUp(9_000))?.clearDebt).toBeNull();
  });

  it('the realize tab offers all uPnL without a charged borrow', () => {
    expect(tabOf(ethUp(9_000))?.all?.legs[0]).toMatchObject({ exchange: 'GATE', side: 'LONG' });
  });
});

describe('planRealize at size', () => {
  const RUNGS = [50, 5_000, 100_000, 1_000_000, 6_000_000];

  it.each([
    { borrowImRate: 0.2, shortShare: 0.05 },
    { borrowImRate: 0.1, shortShare: 0.02 },
  ])('realize at every rung of the size ladder, a borrow held at $borrowImRate', ({ borrowImRate, shortShare }) => {
    for (const rung of RUNGS) {
      const positionQty = Number((rung / ETH_MARK).toFixed(4));
      const cashUsd = 0.25 * rung;
      const moveUsd = cashUsd + 0.3189 * rung;
      const realize = planRealize(
        input({
          moveUsd,
          cashUsd,
          borrowUsd: rung,
          borrowImRate,
          availableMargin: 25 - shortShare * rung,
          perps: [perp(OWNER_ETH, -positionQty, ETH_MARK + 639, ETH_MARK)],
          books: { [OWNER_ETH]: HL_ETH },
        }),
      );
      expect(realize?.refused, `rung ${rung}`).toBeNull();
      expect(realize?.legs, `rung ${rung}`).toHaveLength(1);
      const leg = realize?.legs[0];
      if (!leg) throw new Error(`no leg at rung ${rung}`);
      const lots = leg.qty / 0.0001;
      expect(Math.abs(lots - Math.round(lots)), `rung ${rung}`).toBeLessThan(1e-6);
      expect(leg.qty, `rung ${rung}`).toBeLessThanOrEqual(positionQty);
      expect(cashUsd + realizedNetUsd(leg), `rung ${rung}`).toBeGreaterThanOrEqual(moveUsd - 0.01);
      const freed = liftPerConvert(borrowImRate) * (leg.margin?.amount ?? 0);
      expect(25 - shortShare * rung + freed - leg.closeFeeUsd - leg.closeImpactUsd, `rung ${rung}`).toBeGreaterThanOrEqual(leg.reopenFeeUsd + leg.reopenImpactUsd);
      const amount = leg.convert?.amount ?? 0;
      expect(leg.convert?.count ?? 0, `rung ${rung}`).toBe(Math.ceil(amount / CONVERT_MAX));
      if (rung === 6_000_000) {
        expect(leg.qty).toBeGreaterThan(1_000);
        expect(leg.convert?.count).toBeGreaterThan(1);
      }
    }
  });
});

describe('scale ladder: planRealize', () => {
  it.each([50, 5_000, 100_000, 1_000_000, 6_000_000])('a $%d realize writes a job whose Converts and close qty match the plan', (rung) => {
    const positionQty = Number((rung / ETH_MARK).toFixed(4));
    const cashUsd = 0.25 * rung;
    const realize = planRealize(
      input({
        moveUsd: cashUsd + 0.3189 * rung,
        cashUsd,
        borrowUsd: rung,
        availableMargin: 25 - 0.1 * rung,
        perps: [perp(OWNER_ETH, -positionQty, ETH_MARK + 639, ETH_MARK)],
        books: { [OWNER_ETH]: HL_ETH },
      }),
    );
    if (!realize) throw new Error(`no realize at rung ${rung}`);
    const leg = realize.legs[0];
    const job = newJob({ route: 'convert', steps: [], amount: 0, costUsd: 0, target: [], userId: null, realize }, 0);
    const converts = job.steps.filter((step) => step.name === 'Convert');
    const amount = leg.convert?.amount ?? 0;
    expect(Math.round(amount * 100) / 100).toBe(amount);
    expect(converts).toHaveLength(leg.convert?.count ?? 0);
    expect(converts.every((step) => (step.planned ?? 0) <= CONVERT_MAX)).toBe(true);
    expect(converts.reduce((total, step) => total + Math.round((step.planned ?? 0) * 100), 0)).toBe(Math.round(amount * 100));
    expect(job.steps.map((step) => step.name)).toEqual(['Slices', ...converts.map(() => 'Convert')]);
    expect(floorToStep(job.steps[0].planned ?? 0, '0.0001')).toBe(leg.qty.toFixed(4));
    expect(job.realize?.legs[0].qty).toBe(leg.qty);
  });
});

const LADDER = [50, 5_000, 100_000, 1_000_000, 6_000_000];

const evenBook = (mid: number, levels: number, size: number): NormalizedBook => ({
  bids: Array.from({ length: levels }, (_, i): [number, number] => [mid - 0.05 - i * 0.1, size]),
  asks: Array.from({ length: levels }, (_, i): [number, number] => [mid + 0.05 + i * 0.1, size]),
  ts: 0,
});

const hlShortInput = (need: number, extra: Partial<RealizeInput> = {}, maxLeverage?: string): RealizeInput => {
  const positionQty = Math.max(1, (need / 200) * 1.5);
  return {
    pool: 'HYPERLIQUID',
    moveUsd: need + 100,
    cashUsd: 100,
    borrowUsd: need * 2,
    availableMargin: 1e9,
    perps: [
      {
        symbol: 'HYPERLIQUID_FUTURE_ETH_USDC',
        positionQty: String(-positionQty),
        entryPrice: '3000',
        markPrice: '2800',
        initialMargin: String((positionQty * 2800) / 25),
        maxLeverage,
      },
    ],
    books: { HYPERLIQUID_FUTURE_ETH_USDC: evenBook(2800, 2000, 500) },
    feeRows: FEE_ROWS,
    rules: { HYPERLIQUID_FUTURE_ETH_USDC: { lotSize: '0.0001', minSize: '0.0001' } },
    ...extra,
  };
};

describe('realize fix round', () => {
  it('the market cap judges one slice, not the whole order', () => {
    const caps = [
      ['5', 500_000],
      ['10', 2_000_000],
      ['20', 5_000_000],
      ['25', 30_000_000],
    ] as const;
    let overCapOrders = 0;
    for (const need of LADDER) {
      for (const [leverage, capUsd] of caps) {
        const plan = planRealize(hlShortInput(need, {}, leverage));
        if ((plan?.legs[0].qty ?? 0) * 2800 > capUsd) overCapOrders += 1;
        expect(plan?.refused).toBeNull();
      }
    }
    expect(overCapOrders).toBeGreaterThan(4);
    const minOverCap = { HYPERLIQUID_FUTURE_ETH_USDC: { lotSize: '0.0001', minSize: '1', maxMarketSize: '0.5' } };
    expect(planRealize(hlShortInput(5_000, { rules: minOverCap }))?.refused).toEqual({ reason: 'over-cap', bp: null, capUsd: 1_400 });
    const gate = (maxMarketSize: string): RealizeInput => ({
      ...hlShortInput(1_000_000),
      pool: 'CROSSEX',
      perps: [perp('GATE_FUTURE_ETH_USDT', -7_500, 3_000, 2_800)],
      books: { GATE_FUTURE_ETH_USDT: evenBook(2800, 2000, 500) },
      rules: { GATE_FUTURE_ETH_USDT: { lotSize: '0.001', minSize: '0.001', maxMarketSize } },
    });
    expect(planRealize(gate('100'))?.refused).toBeNull();
    expect(planRealize(gate('100000'))?.refused).toBeNull();
  });

  it('past-book judges one slice: a $1M order on a 30 ETH book is refused as one order', () => {
    const thin = { books: { HYPERLIQUID_FUTURE_ETH_USDC: evenBook(2800, 3, 10) } };
    const plan = planRealize(hlShortInput(1_000_000, thin));
    expect((plan?.legs[0].qty ?? 0) * 2800).toBeGreaterThan(1_000_000);
    expect(plan?.refused).toEqual({ reason: 'past-book', bp: null });
    expect(planRealize(hlShortInput(50, thin))?.refused).toBeNull();
  });

  it('past-book judges the TWAP slice: a 150 ETH close on a 30 ETH book is refused as one order and in 4 slices, fine in 10', () => {
    const thin = { books: { HYPERLIQUID_FUTURE_ETH_USDC: evenBook(2800, 3, 10) } };
    const planOf = (twapSlices?: number) => planRealize(hlShortInput(20_000, { ...thin, twapSlices }));
    expect(planOf()?.refused).toEqual({ reason: 'past-book', bp: null });
    expect(planOf(4)?.legs[0].qty).toBeGreaterThan(4 * 30);
    expect(planOf(4)?.refused).toEqual({ reason: 'past-book', bp: null });
    expect(planOf(10)?.legs[0].qty).toBe(150);
    expect(planOf(10)?.refused).toBeNull();
    expect(planOf(40)?.refused).toBeNull();
  });

  it('stores each perp cap: Hyperliquid by max leverage, Gate by its max market size', () => {
    const caps = capsUsdOf(
      [
        { symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', markPrice: '3000', maxLeverage: '10' },
        { symbol: 'HYPERLIQUID_FUTURE_BTC_USDC', markPrice: '60000', maxLeverage: '40' },
        { symbol: 'GATE_FUTURE_ETH_USDT', markPrice: '3000', maxLeverage: '25' },
        { symbol: 'GATE_FUTURE_BTC_USDT', markPrice: '60000' },
        { symbol: 'LIGHTER_FUTURE_ETH_USDC', markPrice: '0' },
      ],
      { GATE_FUTURE_ETH_USDT: { maxMarketSize: '100' } },
    );
    expect(caps).toEqual({ HYPERLIQUID_FUTURE_ETH_USDC: 2_000_000, HYPERLIQUID_FUTURE_BTC_USDC: 30_000_000, GATE_FUTURE_ETH_USDT: 300_000 });
  });

  it('a refused realize still carries the plain cash move', () => {
    const book = ownerBook();
    const refused = { ...book.inputs, books: {} };
    const full = fullPlanOf(book.buckets, book.account, refused);
    expect(full).toMatchObject({ clearsBorrow: false, needsRealize: true, realizeCostUsd: 0, refused: { reason: 'past-book' } });
    expect(full?.moveCostUsd).toBeGreaterThan(0);
    expect(full?.costUsd).toBe(full?.moveCostUsd);
    const plan = planFor(book.buckets, book.account, refused, REPAY_GOAL);
    expect(plan.realize).toBeNull();
    expect(plan.balanced).toBe(false);
    expect(plan.moves).toBeGreaterThan(3_000);
    expect(plan.moves).toBeLessThanOrEqual(3_140);
  });

  it('a missing fee rate refuses the realize', () => {
    for (const need of LADDER) {
      const nothing = { feeUsd: 0, impactUsd: 0, totalUsd: 0 };
      expect(planRealize(hlShortInput(need, { feeRows: [] }))).toEqual({
        legs: [],
        refused: { reason: 'no-fee-rate', bp: null },
        estimates: { maker: nothing, market: nothing },
      });
    }
    const book = ownerBook();
    const noFee = { ...book.inputs, feeRows: [FEE_ROWS[1]] };
    const full = fullPlanOf(book.buckets, book.account, noFee);
    expect(full).toMatchObject({ clearsBorrow: false, realizeCostUsd: 0, refused: { reason: 'no-fee-rate' } });
    expect(full?.costUsd).toBe(full?.moveCostUsd);
    const tab = realizeTabOf(book.buckets, book.account, noFee, null);
    expect(tab?.clearDebt).toMatchObject({ legs: [], refused: { reason: 'no-fee-rate' } });
    const plan = planFor(book.buckets, book.account, noFee, REPAY_GOAL);
    expect(plan.realize).toBeNull();
    expect(plan.balanced).toBe(false);
    expect(plan.moves).toBeGreaterThan(3_000);
    expect(plan.moves).toBeLessThanOrEqual(3_140);
  });

  it('a plan convert under 11 USDC is raised to 11 and still lifts the short', () => {
    const lift = liftPerConvert(RECORDED_IM_RATE);
    for (const need of LADDER) {
      expect(convertToLift(0.01, lift, 11)).toBe(11);
      expect(convertToLift(0, lift, 11)).toBe(0);
      const big = convertToLift(need, lift, 11);
      expect(big).toBeGreaterThanOrEqual(11);
      expect(big * lift).toBeGreaterThanOrEqual(need);
      expect((big - 0.01) * lift).toBeLessThan(need);
    }
  });

  it('clear debt realizes when the paying wallet holds no cash', () => {
    const gateRealize = clearDebtOf(ethUp());
    expect(gateRealize.refused).toBeNull();
    expect(gateRealize.legs[0].pool).toBe('CROSSEX');
    const owner = ownerBook();
    const assets = (owner.account.assets ?? []).map((asset) =>
      asset.coin === 'USDC' && asset.exchangeType === 'HYPERLIQUID'
        ? { ...asset, balance: '0', availableBalance: '0', equity: asset.upnl }
        : asset,
    );
    const account = { ...owner.account, assets };
    const buckets = bucketsFrom(account, [{ coin: 'USDT', exchangeType: 'CROSSEX', hourInterestRate: '0.000006' }], {});
    const noCash = { ...owner, account, buckets };
    const realize = clearDebtOf(noCash);
    expect(realize.refused).toBeNull();
    expect(realize.legs[0].pool).toBe('HYPERLIQUID');
    expect(sumNet(realize.legs)).toBeGreaterThan(29_000);
    expect(fullOf(noCash)?.clearsBorrow).toBe(true);
  });

  it('clear debt realizes at every rung when the paying wallet holds no cash', () => {
    for (const debt of LADDER) {
      const qty = Math.max(1, (debt / 200) * 3);
      const realize = clearDebtOf(realizeBookOf(debt, qty));
      expect(realize.refused, `rung ${debt}`).toBeNull();
      expect(sumNet(realize.legs), `rung ${debt}`).toBeGreaterThanOrEqual(debt - 0.02);
    }
  });

  it('a Lighter wallet with more equity keeps the Hyperliquid realize', () => {
    const owner = realizeBookOf(60_000, 66, 3_140);
    const lighter = {
      coin: 'USDC',
      exchangeType: 'LIGHTER',
      balance: '0',
      availableBalance: '0',
      upnl: '80000',
      equity: '80000',
      liability: '0',
      borrowingInitialMargin: '0',
      borrowingMaintenanceMargin: '0',
    };
    const account = { ...owner.account, assets: [...(owner.account.assets ?? []), lighter] };
    const buckets = bucketsFrom(account, [{ coin: 'USDT', exchangeType: 'CROSSEX', hourInterestRate: '0.000006' }], {});
    const inputs = {
      ...owner.inputs,
      notional: { 'USDT/CROSSEX': 120_000, 'USDC/HYPERLIQUID': 120_000, 'USDC/LIGHTER': 120_000 },
    };
    const tab = realizeTabOf(buckets, account, inputs, null);
    expect(tab?.pool).toBe('HYPERLIQUID');
    expect(tab?.clearDebt?.refused).toBeNull();
    expect(tab?.clearDebt?.legs[0].pool).toBe('HYPERLIQUID');
  });
});

describe('Realize on a Lighter paying leg', () => {
  it('clears the debt from Lighter uPnL and plans the move out of Lighter', () => {
    const hl = realizeBookOf(60_000, 400);
    const swap = (text: string) => text.replace('HYPERLIQUID', 'LIGHTER');
    const account = { ...hl.account, assets: (hl.account.assets ?? []).map((asset) => ({ ...asset, exchangeType: swap(asset.exchangeType ?? '') })) };
    const symbol = 'LIGHTER_FUTURE_ETH_USDC';
    const book: RealizeBook = {
      ...hl,
      account,
      buckets: bucketsFrom(account, [{ coin: 'USDT', exchangeType: 'CROSSEX', hourInterestRate: '0.000006' }], {}),
      inputs: {
        ...hl.inputs,
        notional: { 'USDT/CROSSEX': 400 * 2_800, 'USDC/LIGHTER': 400 * 2_800 },
        perps: [perp(symbol, -400, 3_000, 2_800), perp('GATE_FUTURE_ETH_USDT', 400, 2_800, 2_800)],
        books: { [symbol]: evenBook(2800, 2000, 500), GATE_FUTURE_ETH_USDT: evenBook(2800, 2000, 500) },
        feeRows: [...FEE_ROWS, { exchangeType: 'LIGHTER', futureMakerFee: '0', futureTakerFee: '0' }],
        perpRules: { ...PERP_RULES, [symbol]: PERP_RULES.HYPERLIQUID_FUTURE_ETH_USDC },
      },
    };
    const tab = tabOf(book);
    expect(tab?.pool).toBe('LIGHTER');
    expect(tab?.clearDebt?.refused).toBeNull();
    expect(tab?.clearDebt?.legs[0]).toMatchObject({ pool: 'LIGHTER', symbol });
    expect(sumNet(tab?.clearDebt?.legs ?? [])).toBeGreaterThanOrEqual(60_000 - 0.02);
    const routes = tab?.transfers.clearDebt?.routes ?? {};
    expect(Object.keys(routes).length).toBeGreaterThan(0);
    expect(Math.max(...Object.values(routes).map((route) => route?.moveUsd ?? 0))).toBeGreaterThan(59_000);
  });
});

function sumNet(legs: RealizeLeg[]): number {
  return legs.reduce((total, leg) => total + realizedNetUsd(leg), 0);
}

function realizeBookOf(debt: number, qty: number, cash = 0): RealizeBook {
  const upnl = qty * 200;
  const owner = ownerBook();
  const asset = (coin: string, venue: string, balance: number, profit: number) => ({
    coin,
    exchangeType: venue,
    balance: String(balance),
    availableBalance: String(Math.max(0, balance)),
    upnl: String(profit),
    equity: String(balance + profit),
    liability: String(Math.max(0, -balance)),
    borrowingInitialMargin: String(Math.max(0, -balance) * RECORDED_IM_RATE),
    borrowingMaintenanceMargin: String(Math.max(0, -balance) * 0.1),
  });
  const account = {
    availableMargin: '1000000000',
    marginBalance: String(cash + upnl - debt + 1e9),
    initialMargin: '0',
    assets: [asset('USDT', 'CROSSEX', -debt, 0), asset('USDC', 'HYPERLIQUID', cash, upnl)],
  };
  return {
    spec: owner.spec,
    account,
    buckets: bucketsFrom(account, [{ coin: 'USDT', exchangeType: 'CROSSEX', hourInterestRate: '0.000006' }], {}),
    inputs: {
      ...owner.inputs,
      notional: { 'USDT/CROSSEX': qty * 2_800, 'USDC/HYPERLIQUID': qty * 2_800 },
      perps: [perp('HYPERLIQUID_FUTURE_ETH_USDC', -qty, 3_000, 2_800), perp('GATE_FUTURE_ETH_USDT', qty, 2_800, 2_800)],
      books: { HYPERLIQUID_FUTURE_ETH_USDC: evenBook(2800, 2000, 500), GATE_FUTURE_ETH_USDT: evenBook(2800, 2000, 500) },
      availableMargin: 1e9,
    },
  };
}

function lopsidedOf(book: RealizeBook, bidSize = 5): RealizeBook {
  const thin = (mid: number): NormalizedBook => ({ ...evenBook(mid, 2000, 500), bids: evenBook(mid, 2000, bidSize).bids });
  return { ...book, inputs: { ...book.inputs, books: { HYPERLIQUID_FUTURE_ETH_USDC: thin(2800), GATE_FUTURE_ETH_USDT: thin(2800) } } };
}

describe('Realize TWAP default: the cheapest plan with time priced in', () => {
  const slicesOf = (span: { durationSec: number; intervalSec: number }) => Math.round(span.durationSec / span.intervalSec);

  it.each([
    ['$50', realizeBookOf(50, 1)],
    ['$1M on a deep book', realizeBookOf(1_000_000, 7_500)],
    ['owner book', ownerBook()],
  ] as const)('keeps TWAP off on the %s: slicing saves less than its extra fees and time', (_, book) => {
    const tab = tabOf(book);
    expect(tab?.twapDefault.clearDebt.onBy).toEqual({ maker: false, market: false });
    expect(tab?.twapDefault.all.onBy).toEqual({ maker: false, market: false });
    expect(tab?.twapDefault.clearDebt.on).toBe(false);
  });

  it('turns TWAP on for a book with thin bids, and the Borrow card prices the TWAP plan', () => {
    const book = lopsidedOf(realizeBookOf(1_000_000, 7_500));
    const tab = tabOf(book);
    const full = fullOf(book);
    if (!tab?.clearDebt || !full) throw new Error('no plan');
    expect(tab.twapDefault.clearDebt.onBy).toEqual({ maker: true, market: true });
    expect(full.realizeCostUsd).toBeLessThan(realizeTabEstimateOf(tab, 'clearDebt', tab.clearDebt, 'maker').totalUsd / 10);
  });

  it.each([
    ['one order on the owner book', ownerBook(), null],
    ['3 slices at $6M', realizeBookOf(6_000_000, 45_000), 3],
  ] as const)('the debt plan prices the realize form\'s own default run: %s', (_, book, slices) => {
    const tab = tabOf(book);
    if (!tab?.clearDebt) throw new Error('no plan');
    expect(tab.clearDebtSlices).toBe(slices);
    expect(tab.twapDefault.clearDebt.on).toBe(slices !== null);
    if (slices !== null) expect(slicesOf(tab.twapDefault.clearDebt.maker)).toBe(slices);
    const full = fullPlanOf(book.buckets, book.account, book.inputs, undefined, tab.clearDebtSlices)!;
    if (slices === null) expect(full.realizeCostUsd).toBeCloseTo(realizeTabEstimateOf(tab, 'clearDebt', tab.clearDebt, 'maker').totalUsd, 2);
    expect(full.clearsBorrow).toBe(true);
    expect(full.routes[full.route]!.costUsd).toBe(full.costUsd);
    expect(full.routes[full.route]!.debtLeftUsd).toBeLessThan(1);
  });

  it('a shorter slice interval costs less time, so Market slices at least as finely as Limit', () => {
    const pick = tabOf(lopsidedOf(realizeBookOf(1_000_000, 7_500)))?.twapDefault.clearDebt;
    if (!pick) throw new Error('no pick');
    expect(slicesOf(pick.market)).toBeGreaterThanOrEqual(slicesOf(pick.maker));
  });

  it('at $6M, 3 slices clear the debt for less than one order, so TWAP turns on at 3', () => {
    const book = realizeBookOf(6_000_000, 45_000);
    const tab = tabOf(book);
    const full = fullOf(book);
    if (!tab || !full) throw new Error('no plan');
    expect(tab.twapDefault.clearDebt.onBy).toEqual({ maker: true, market: true });
    expect(slicesOf(tab.twapDefault.clearDebt.maker)).toBe(3);
    expect(slicesOf(tab.twapDefault.clearDebt.market)).toBe(3);
    expect(full.clearsBorrow).toBe(true);
    for (const span of [tab.twapDefault.clearDebt.maker, tab.twapDefault.clearDebt.market]) {
      expect(slicesOf(span)).toBeLessThanOrEqual(100);
      expect(span.durationSec).toBeLessThanOrEqual(86_400);
    }
  });

  it('$1M of debt on 50-ETH bids: Clear debt picks 4 slices, which a list of dollar slice sizes misses', () => {
    const tab = tabOf(lopsidedOf(realizeBookOf(1_000_000, 7_500), 50));
    if (!tab) throw new Error('no tab');
    expect(tab.twapDefault.clearDebt.onBy).toEqual({ maker: true, market: true });
    expect(slicesOf(tab.twapDefault.clearDebt.maker)).toBe(4);
    expect(slicesOf(tab.twapDefault.clearDebt.market)).toBe(4);
  });

  it('two legs and an HL ETH book too thin for one order: All turns TWAP on at 2 slices, not at a high count', () => {
    const ladder = (mid: number, levels: number, size: number, tick: number): NormalizedBook => ({
      bids: Array.from({ length: levels }, (_, i): [number, number] => [mid - tick / 2 - i * tick, size]),
      asks: Array.from({ length: levels }, (_, i): [number, number] => [mid + tick / 2 + i * tick, size]),
      ts: 0,
    });
    const upnl = 3_000 * 200 + 100 * 6_000;
    const book = realizeBook({
      usdt: { cash: -1_000_000, upnl: 0 },
      usdc: { cash: 0, upnl },
      availableMargin: 1e9,
      notionalUsd: 3_000 * 2_800 + 100 * 64_000,
      perps: [
        perp('HYPERLIQUID_FUTURE_ETH_USDC', -3_000, 3_000, 2_800),
        perp('GATE_FUTURE_ETH_USDT', 3_000, 2_800, 2_800),
        perp('HYPERLIQUID_FUTURE_BTC_USDC', -100, 70_000, 64_000),
        perp('GATE_FUTURE_BTC_USDT', 100, 64_000, 64_000),
      ],
      books: {
        HYPERLIQUID_FUTURE_ETH_USDC: ladder(2_800, 400, 5, 0.1),
        GATE_FUTURE_ETH_USDT: ladder(2_800, 3_000, 500, 0.1),
        HYPERLIQUID_FUTURE_BTC_USDC: ladder(64_000, 3_000, 20, 1),
        GATE_FUTURE_BTC_USDT: ladder(64_000, 3_000, 20, 1),
      },
    });
    const tab = tabOf(book);
    if (!tab) throw new Error('no tab');
    expect(tab.all?.refused?.reason).toBe('past-book');
    expect(tab.twapDefault.all.onBy).toEqual({ maker: true, market: true });
    expect(slicesOf(tab.twapDefault.all.maker)).toBe(2);
  });

  it('when the bids thin at the same size, the next poll finds the new best count, not one slice more', () => {
    const tabAt = (bidSize: number, search?: TwapSearch) => {
      const book = lopsidedOf(realizeBookOf(1_000_000, 7_500), bidSize);
      return realizeTabOf(book.buckets, book.account, { ...book.inputs, realizeExec: 'maker' }, 250_000, undefined, search)?.twapDefault.custom;
    };
    const search: TwapSearch = { memo: new Map(), frozen: false };
    tabAt(50, search);
    const thin = tabAt(10);
    if (!thin) throw new Error('no pick');
    expect(slicesOf(thin.maker)).toBeGreaterThan(40);
    expect(tabAt(10, search)).toEqual(thin);
  });

  it('a later poll starts from the last pick and gives the same default; during a job it plans only that pick, or the full set when nothing is kept', () => {
    const book = lopsidedOf(realizeBookOf(1_000_000, 7_500), 50);
    const search: TwapSearch = { memo: new Map(), frozen: false };
    const cold = realizeTabOf(book.buckets, book.account, book.inputs, null, undefined, search)?.twapDefault;
    const warm = realizeTabOf(book.buckets, book.account, book.inputs, null, undefined, search)?.twapDefault;
    const frozen = realizeTabOf(book.buckets, book.account, book.inputs, null, undefined, { ...search, frozen: true })?.twapDefault;
    expect(cold).toEqual(tabOf(book)?.twapDefault);
    expect(warm).toEqual(cold);
    expect(frozen).toEqual(cold);
    const afterRestart = { memo: new Map(), frozen: true };
    expect(realizeTabOf(book.buckets, book.account, book.inputs, null, undefined, afterRestart)?.twapDefault).toEqual(cold);
    expect(fullPlanOf(book.buckets, book.account, book.inputs, afterRestart)).toEqual(fullOf(book));
    expect([...search.memo].find(([key]) => key.startsWith('clearDebt:maker:'))?.[1].slices).toBe(4);
  });

  const scanner = (paused = () => false) => {
    const steps: (() => void)[] = [];
    const added: string[] = [];
    const jobs = twapJobsOf((run) => steps.push(run), paused);
    let clock = 0;
    const search: TwapSearch = {
      memo: new Map(),
      frozen: false,
      panel: true,
      now: () => clock,
      jobs: {
        ...jobs,
        add: (key, run) => {
          added.push(key);
          return jobs.add(key, run);
        },
      },
    };
    return {
      search,
      drain: () => {
        while (steps.length > 0) steps.shift()?.();
      },
      added: (prefix = '') => added.filter((key) => key.startsWith(prefix)).length,
      later: (ms: number) => {
        clock += ms;
      },
      scanOf: (prefix: string) => [...search.memo].find(([key]) => key.startsWith(prefix))?.[1].scan ?? null,
    };
  };

  it('the background scan plans every count; the next poll serves its pick with the same default as a full search', () => {
    const book = lopsidedOf(realizeBookOf(1_000_000, 7_500), 50);
    const inputs = { ...book.inputs, realizeExec: 'maker' as const };
    const run = scanner();
    const cold = realizeTabOf(book.buckets, book.account, inputs, null, undefined, run.search)?.twapDefault;
    run.drain();
    const scan = run.scanOf('clearDebt:maker:');
    expect(scan?.best).toBe(4);
    expect(run.scanOf('clearDebt:market:')).not.toBeNull();
    const added = run.added();
    const served = realizeTabOf(book.buckets, book.account, inputs, null, undefined, run.search)?.twapDefault;
    expect(served?.clearDebt.maker).toEqual(cold?.clearDebt.maker);
    expect(served?.clearDebt.onBy?.maker).toEqual(cold?.clearDebt.onBy?.maker);
    expect(run.added()).toBe(added);
  });

  it('a new scan starts on a 1% mark move or after 60 s, not on a quiet poll', () => {
    const book = lopsidedOf(realizeBookOf(1_000_000, 7_500), 50);
    const inputs = { ...book.inputs, realizeExec: 'maker' as const };
    const run = scanner();
    const poll = (at = inputs) => realizeTabOf(book.buckets, book.account, at, null, undefined, run.search);
    poll();
    run.drain();
    const quiet = run.added('all:maker:');
    poll();
    const nudged = (by: number) => ({ ...inputs, perps: (inputs.perps ?? []).map((p) => ({ ...p, markPrice: String(Number(p.markPrice) * by) })) });
    poll(nudged(1.0005));
    poll(nudged(0.9995));
    expect(run.added('all:maker:')).toBe(quiet);
    poll({ ...inputs, availableMargin: (inputs.availableMargin ?? 0) * 0.5 });
    expect(run.added('all:maker:')).toBeGreaterThan(quiet);
    run.drain();
    poll();
    run.drain();
    const back = run.added('all:maker:');
    poll();
    expect(run.added('all:maker:')).toBe(back);
    const moved = nudged(1.01);
    poll(moved);
    expect(run.added('all:maker:')).toBeGreaterThan(quiet);
    run.drain();
    const settled = run.added('all:maker:');
    run.later(61_000);
    poll(moved);
    expect(run.added('all:maker:')).toBeGreaterThan(settled);
  });

  it('taker-after "never", a number and not set keep three entries', () => {
    const book = lopsidedOf(realizeBookOf(1_000_000, 7_500), 50);
    const run = scanner();
    for (const realizeTakerAfterSec of [undefined, null, 30]) {
      realizeTabOf(book.buckets, book.account, { ...book.inputs, realizeExec: 'maker', realizeTakerAfterSec }, null, undefined, run.search);
    }
    const keys = [...run.search.memo.keys()].filter((key) => key.startsWith('clearDebt:maker:'));
    expect(keys.map((key) => key.split('|')[1]).sort()).toEqual(['', '30', 'never']);
  });

  it('with TWAP on, a poll still searches and rescans after a 1% move, so the default is not the old pick', () => {
    const book = lopsidedOf(realizeBookOf(1_000_000, 7_500), 50);
    const run = scanner();
    const on = { realizeExec: 'maker' as const, twapSlices: 4, twapSliceSec: 300 };
    realizeTabOf(book.buckets, book.account, { ...book.inputs, ...on }, null, undefined, run.search);
    run.drain();
    const moved = { ...book.inputs, perps: (book.inputs.perps ?? []).map((p) => ({ ...p, markPrice: String(Number(p.markPrice) * 1.01) })) };
    const next = realizeTabOf(book.buckets, book.account, { ...moved, ...on }, null, undefined, run.search)?.twapDefault.clearDebt;
    const cold = realizeTabOf(book.buckets, book.account, { ...moved, realizeExec: 'maker' }, null)?.twapDefault.clearDebt;
    expect(next?.maker).toEqual(cold?.maker);
    run.drain();
    expect(run.scanOf('clearDebt:maker:')?.best).toBe(slicesOf(cold!.maker));
  });

  it('no scan runs while the money lock is held', () => {
    const book = lopsidedOf(realizeBookOf(1_000_000, 7_500), 50);
    const run = scanner(() => true);
    realizeTabOf(book.buckets, book.account, { ...book.inputs, realizeExec: 'maker' }, null, undefined, run.search);
    run.drain();
    expect(run.scanOf('clearDebt:maker:')).toBeNull();
  });

  it('when the money lock ends, the next poll queues the dropped scan at once', () => {
    const book = lopsidedOf(realizeBookOf(1_000_000, 7_500), 50);
    let locked = true;
    const run = scanner(() => locked);
    const poll = () => realizeTabOf(book.buckets, book.account, { ...book.inputs, realizeExec: 'maker' }, null, undefined, run.search);
    poll();
    run.drain();
    const dropped = run.added('clearDebt:maker:');
    locked = false;
    poll();
    expect(run.added('clearDebt:maker:')).toBeGreaterThan(dropped);
    run.drain();
    expect(run.scanOf('clearDebt:maker:')).not.toBeNull();
  });

  it('a perp with no mark price does not stop the scan from being served', () => {
    const book = lopsidedOf(realizeBookOf(1_000_000, 7_500), 50);
    const flat = { ...(book.inputs.perps ?? [])[0], symbol: 'GATE_FUTURE_SOL_USDT', positionQty: '0', markPrice: undefined };
    const inputs = { ...book.inputs, realizeExec: 'maker' as const, perps: [...(book.inputs.perps ?? []), flat] };
    const run = scanner();
    const poll = () => realizeTabOf(book.buckets, book.account, inputs, null, undefined, run.search);
    poll();
    run.drain();
    expect(run.scanOf('clearDebt:maker:')).not.toBeNull();
    const added = run.added();
    poll();
    expect(run.added()).toBe(added);
  });

  it('a new custom amount replaces the last amount scan instead of adding a key', () => {
    const book = lopsidedOf(realizeBookOf(1_000_000, 7_500), 10);
    const inputs = { ...book.inputs, realizeExec: 'maker' as const };
    const run = scanner();
    realizeTabOf(book.buckets, book.account, inputs, 250_000, undefined, run.search);
    run.drain();
    realizeTabOf(book.buckets, book.account, inputs, 260_000, undefined, run.search);
    expect([...run.search.memo.keys()].filter((key) => key.startsWith('custom:maker:'))).toHaveLength(1);
    run.drain();
    const cold = realizeTabOf(book.buckets, book.account, inputs, 260_000)?.twapDefault.custom;
    expect(run.scanOf('custom:maker:')?.bestOn).toBe(cold ? slicesOf(cold.maker) : null);
  });

  it('when free margin drops, the next poll still finds the funded slice count', () => {
    const base = realizeBookOf(20_000, 300);
    const inputs = { ...base.inputs, realizeExec: 'market' as const };
    const run = scanner();
    realizeTabOf(base.buckets, base.account, inputs, null, undefined, run.search);
    run.drain();
    const thin = { ...inputs, availableMargin: 400 };
    const next = realizeTabOf(base.buckets, base.account, thin, null, undefined, run.search)?.twapDefault.clearDebt;
    const cold = realizeTabOf(base.buckets, base.account, thin, null)?.twapDefault.clearDebt;
    expect(next?.onBy?.market).toBe(true);
    expect(next?.market).toEqual(cold?.market);
  });

  it('the first poll gives the exec not on screen its searched pick, not the one order', () => {
    const book = lopsidedOf(realizeBookOf(1_000_000, 7_500), 50);
    const run = scanner();
    const first = realizeTabOf(book.buckets, book.account, { ...book.inputs, realizeExec: 'maker' }, null, undefined, run.search)?.twapDefault.clearDebt;
    const cold = realizeTabOf(book.buckets, book.account, { ...book.inputs, realizeExec: 'market' }, null)?.twapDefault.clearDebt;
    expect(first?.onBy?.market).toBe(cold?.onBy?.market);
    expect(first?.market).toEqual(cold?.market);
  });

  it('with a per-order cap, quiet polls keep the full-search pick and start no new scan', () => {
    const base = lopsidedOf(realizeBookOf(1_000_000, 7_500), 50);
    const capped = Object.fromEntries(Object.entries(base.inputs.perpRules ?? {}).map(([symbol, rule]) => [symbol, { ...rule, maxMarketSize: '600' }]));
    const inputs = { ...base.inputs, realizeExec: 'maker' as const, perpRules: capped };
    const cold = realizeTabOf(base.buckets, base.account, inputs, null)?.twapDefault.clearDebt;
    expect(slicesOf(cold!.maker)).toBeGreaterThan(4);
    const run = scanner();
    const poll = () => realizeTabOf(base.buckets, base.account, inputs, null, undefined, run.search)?.twapDefault.clearDebt;
    poll();
    run.drain();
    poll();
    run.drain();
    const added = run.added('clearDebt:maker:');
    for (let i = 0; i < 4; i += 1) {
      expect(poll()?.maker).toEqual(cold?.maker);
      run.drain();
    }
    expect(run.added('clearDebt:maker:')).toBe(added);
    expect(run.scanOf('clearDebt:maker:')?.bestOn).toBe(slicesOf(cold!.maker));
  });

  it('a new user never gets the last user scan', () => {
    const book = lopsidedOf(realizeBookOf(1_000_000, 7_500), 50);
    const run = scanner();
    const inputs = { ...book.inputs, realizeExec: 'maker' as const };
    realizeTabOf(book.buckets, book.account, inputs, null, undefined, { ...run.search, user: 'a' });
    run.drain();
    expect(run.scanOf('clearDebt:maker:')).not.toBeNull();
    realizeTabOf(book.buckets, book.account, inputs, null, undefined, { ...run.search, user: 'b', frozen: true });
    expect(run.scanOf('clearDebt:maker:')).toBeNull();
  });

  it('the scan of a thin book matches the full search of every count', () => {
    const book = lopsidedOf(realizeBookOf(1_000_000, 7_500), 10);
    const inputs = { ...book.inputs, realizeExec: 'maker' as const };
    const run = scanner();
    realizeTabOf(book.buckets, book.account, inputs, 250_000, undefined, run.search);
    run.drain();
    const scan = run.scanOf('custom:maker:');
    const cold = realizeTabOf(book.buckets, book.account, inputs, 250_000)?.twapDefault.custom;
    expect(scan?.bestOn).toBe(cold ? slicesOf(cold.maker) : null);
  });

  it('a book thinner than one $25k slice still gives the Borrow card a TWAP plan, at the slice count the book allows', () => {
    const base = realizeBookOf(20_000, 100);
    const thin = (book: NormalizedBook): NormalizedBook => ({ ...book, bids: book.bids.slice(0, 4).map(([price]): [number, number] => [price, 2]) });
    const book = { ...base, inputs: { ...base.inputs, books: Object.fromEntries(Object.entries(base.inputs.books ?? {}).map(([symbol, b]) => [symbol, thin(b as NormalizedBook)])) } } as typeof base;
    const tab = tabOf(book);
    const full = fullOf(book);
    if (!tab?.clearDebt || !full) throw new Error('no plan');
    const pick = tab.twapDefault.clearDebt;
    expect(pick.onBy?.maker).toBe(true);
    expect(full.refused).toBeNull();
    const slices = slicesOf(pick.maker);
    const shown = realizeTabOf(book.buckets, book.account, { ...book.inputs, twapSlices: slices }, null);
    if (!shown?.clearDebt) throw new Error('no TWAP plan');
    expect(full.realizeCostUsd).toBeCloseTo(realizeCostOf(shown.clearDebt, 'maker', book.inputs, slices).totalUsd, 2);
  });

  it('a custom amount the TWAP plans cannot reach keeps TWAP off', () => {
    const book = realizeBookOf(0, 10);
    const tab = realizeTabOf(book.buckets, book.account, book.inputs, 1_900);
    if (!tab?.custom) throw new Error('no custom plan');
    expect(sumNet(tab.custom.legs)).toBeGreaterThanOrEqual(1_900 - 0.01);
    expect(tab.twapDefault.custom.onBy).toEqual({ maker: false, market: false });
  });

  it('with little free margin, the Market pick plans each slice count at the Market interval, as the dialog sends it', () => {
    const base = realizeBookOf(20_000, 300);
    const book = { ...base, inputs: { ...base.inputs, availableMargin: 400 } };
    const tab = tabOf(book);
    expect(tab?.clearDebt?.refused?.reason).toBe('no-margin');
    const pick = tab?.twapDefault.clearDebt;
    if (!pick) throw new Error('no pick');
    expect(pick.onBy?.market).toBe(true);
    const slices = slicesOf(pick.market);
    const shown = realizeTabOf(book.buckets, book.account, { ...book.inputs, realizeExec: 'market', twapSlices: slices, twapSliceSec: pick.market.durationSec / slices }, null);
    expect(shown?.clearDebt?.refused).toBeNull();
  });
});

describe('realize cost per slice, the same figure as the dialog', () => {
  const books = [
    ['owner book', ownerBook()],
    ['$1M debt', realizeBookOf(1_000_000, 7_500)],
    ['$6M debt', realizeBookOf(6_000_000, 45_000)],
    ['$50 debt', realizeBookOf(50, 1)],
    ['$1M debt on a book with thin bids', lopsidedOf(realizeBookOf(1_000_000, 7_500))],
  ] as const;

  it.each(books)('server and web price Clear debt, All and Custom alike, each with its own orders, on the %s', (_, book) => {
    const tab = realizeTabOf(book.buckets, book.account, book.inputs, 25);
    if (!tab) throw new Error('no realize tab');
    const targets = (['clearDebt', 'all', 'custom'] as const).filter((key) => tab[key]?.legs.length);
    expect(targets).toContain('custom');
    for (const key of targets) {
      const plan = tab[key]!;
      const option = tab.slices[key];
      expect(option?.notHedgedMaxQty).toBeLessThanOrEqual(plan.legs[0]!.qty + 1e-9);
      for (const exec of ['maker', 'market'] as const) {
        const web = costOf(plan, exec, sliceOf(option));
        expect(realizeTabEstimateOf(tab, key, plan, exec)).toEqual(slicedEstimateOf(plan, exec, option));
        expect(realizeTabEstimateOf(tab, key, plan, exec).totalUsd).toBeCloseTo(web.totalUsd, 9);
      }
      if (_.includes('thin bids') && key !== 'custom') expect(option!.reopenImpactUsd).not.toBeCloseTo(option!.impactUsd, 2);
    }
  });

  it('a slice prices the close walk only at market and the reopen walk always', () => {
    const plan = {
      legs: [{ closeImpactUsd: 10, reopenImpactUsd: 4 }],
      estimates: { maker: { feeUsd: 1, impactUsd: 4, totalUsd: 5 }, market: { feeUsd: 2, impactUsd: 14, totalUsd: 16 } },
    } as unknown as RealizePlan;
    const slice = { impactUsd: 3, reopenImpactUsd: 7, count: 2, notHedgedMaxQty: 1 };
    expect(slicedEstimateOf(plan, 'maker', slice)).toEqual({ feeUsd: 1, impactUsd: 7, totalUsd: 8 });
    expect(slicedEstimateOf(plan, 'market', slice)).toEqual({ feeUsd: 2, impactUsd: 10, totalUsd: 12 });
  });

  it('without TWAP, a gap slice 1 of 15 BTC walks at its own size: $1,080 plus 5 slices of $90 is $1,530, not the even $720', () => {
    const margin = { at: 'gap' as const, amount: 500, firstQty: 15, impactUsd: 1_080, impactBp: 0, closeWalkUsd: 1_100, reopenWalkUsd: 1_080 };
    const lead = { qty: 40, closeImpactUsd: 3_100, reopenImpactUsd: 3_000, margin, closeFeeUsd: 0, reopenFeeUsd: 0 };
    const plan = {
      legs: [lead],
      estimates: { maker: { feeUsd: 0, impactUsd: 3_000, totalUsd: 3_000 }, market: { feeUsd: 0, impactUsd: 6_100, totalUsd: 6_100 } },
    } as unknown as RealizePlan;
    const option = { sizeUsd: 5, impactUsd: 760, reopenImpactUsd: 720, count: 8, notHedgedMaxQty: 5, notHedgedMaxUsd: 5 } as unknown as SliceOption;
    expect(slicedEstimateOf(plan, 'maker', option).impactUsd).toBeCloseTo(1_080 + 5 * 90, 9);
    expect(slicedEstimateOf(plan, 'market', option).impactUsd).toBeCloseTo(1_100 + 1_080 + 5 * (95 + 90), 9);
    const web = (exec: 'maker' | 'market') => costOf(plan as never, exec, sliceOf(option as never)).impactUsd;
    expect(web('maker')).toBeCloseTo(1_530, 9);
    expect(web('market')).toBeCloseTo(3_105, 9);
    expect(slicedEstimateOf({ ...plan, legs: [{ ...lead, margin: null }] } as unknown as RealizePlan, 'maker', option).impactUsd).toBeCloseTo(720, 9);
  });

  it('All is priced with its own orders while Clear debt has legs, and an amount with no book keeps its whole estimate', () => {
    const tab = tabOf(ownerBook());
    if (!tab?.all || !tab.clearDebt?.legs.length || !tab.slices.all) throw new Error('needs both plans');
    expect(tab.slices.all).not.toEqual(tab.slices.clearDebt);
    expect(realizeTabEstimateOf(tab, 'all', tab.all, 'market')).toEqual(slicedEstimateOf(tab.all, 'market', tab.slices.all));
    expect(realizeTabEstimateOf({ slices: { ...tab.slices, all: null } }, 'all', tab.all, 'market')).toEqual(tab.all.estimates.market);
  });

  it.each(books)('the Borrow card realize cost equals the dialog default on the %s', (_, book) => {
    const inputs = { ...book.inputs, realizeExec: 'maker' as const };
    const tab = realizeTabOf(book.buckets, book.account, inputs, null);
    const full = fullOf(book);
    if (!tab?.clearDebt?.legs.length || !full) throw new Error('no clear debt plan');
    const pick = tab.twapDefault.clearDebt;
    const slices = pick.onBy?.maker ? Math.round(pick.maker.durationSec / pick.maker.intervalSec) : null;
    const shown = slices === null ? tab : realizeTabOf(book.buckets, book.account, { ...inputs, twapSlices: slices, twapSliceSec: pick.maker.durationSec / slices }, null);
    if (!shown?.clearDebt) throw new Error('no TWAP plan');
    const dialog = slices === null ? realizeTabEstimateOf(tab, 'clearDebt', tab.clearDebt, 'maker').totalUsd : realizeCostOf(shown.clearDebt, 'maker', inputs, slices).totalUsd;
    expect(full.realizeCostUsd).toBeCloseTo(dialog, 2);
  });
});

describe('realize estimate per order mode', () => {
  const R1_FEES = [{ exchangeType: 'HYPERLIQUID', futureMakerFee: '0.0002', futureTakerFee: '0.0005' }];
  const r1 = (): RealizePlan | null =>
    planRealize(
      input({
        moveUsd: 1_000_000,
        perps: [perp(OWNER_ETH, -10, 3_900, 3_390)],
        books: { [OWNER_ETH]: flatBook(3_390, 0.5, 100) },
        feeRows: R1_FEES,
      }),
    );

  it('limit + hedge estimate', () => {
    const plan = r1();
    const leg = plan?.legs[0];
    if (!plan || !leg) throw new Error('no realize');
    expect(plan.refused).toBeNull();
    expect(leg.qty * 3_390).toBeCloseTo(33_900, 6);
    expect(leg.convert).toBeNull();
    expect(plan.estimates.maker.feeUsd).toBeCloseTo(23.73, 9);
    expect(plan.estimates.maker.impactUsd).toBeCloseTo(leg.reopenImpactUsd, 9);
    expect(plan.estimates.maker.impactUsd).toBeCloseTo(5, 9);
    expect(plan.estimates.maker.totalUsd).toBeCloseTo(28.73, 9);
    expect(realizeEstimateOf(plan, 'maker')).toEqual(plan.estimates.maker);
  });

  it('market estimate', () => {
    const plan = r1();
    const leg = plan?.legs[0];
    if (!plan || !leg) throw new Error('no realize');
    expect(plan.estimates.market.feeUsd).toBeCloseTo(33.9, 9);
    expect(plan.estimates.market.impactUsd).toBeCloseTo(leg.closeImpactUsd + leg.reopenImpactUsd, 9);
    expect(plan.estimates.market.impactUsd).toBeCloseTo(10, 9);
    expect(plan.estimates.market.totalUsd).toBeCloseTo(43.9, 9);
    expect(realizeEstimateOf(plan, 'market')).toEqual(plan.estimates.market);
  });

  it('a Convert fee counts in both estimates', () => {
    const plan = ownerRealize();
    const leg = plan.legs[0];
    const convertFee = leg.convert?.feeUsd ?? 0;
    expect(convertFee).toBeGreaterThan(0);
    expect(plan.estimates.maker.feeUsd).toBeCloseTo(leg.closeMakerFeeUsd + leg.reopenFeeUsd + convertFee, 9);
    expect(plan.estimates.market.feeUsd).toBeCloseTo(leg.closeFeeUsd + leg.reopenFeeUsd + convertFee, 9);
    expect(plan.estimates.maker.totalUsd).toBeLessThan(plan.estimates.market.totalUsd);
  });

  it.each(LADDER)('a $%d realize prices the maker close below the market close', (need) => {
    const plan = planRealize(hlShortInput(need));
    if (!plan) throw new Error(`no realize at ${need}`);
    expect(plan.refused).toBeNull();
    const { maker, market } = plan.estimates;
    expect(market.totalUsd - maker.totalUsd).toBeCloseTo(
      plan.legs.reduce((total, leg) => total + leg.closeFeeUsd - leg.closeMakerFeeUsd + leg.closeImpactUsd, 0),
      6,
    );
    expect(maker.totalUsd).toBeLessThan(market.totalUsd);
  });
});

const DEPTH_MID = 2800;

const depthSide = (sigFigs?: number): NormalizedBook => {
  const at = (step: number, size: number, edge: number): NormalizedBook => ({
    bids: Array.from({ length: 20 }, (_, i): [number, number] => [DEPTH_MID - edge - i * step, size]),
    asks: Array.from({ length: 20 }, (_, i): [number, number] => [DEPTH_MID + edge + i * step, size]),
    ts: 0,
  });
  if (sigFigs === undefined) return at(0.1, 15, 0.05);
  const step = sigFigsWidth(sigFigs)(DEPTH_MID);
  return at(step, 15 * step * 10, step);
};

describe('realize without a price impact cap', () => {
  it('no price impact refusal', () => {
    const deep = [4, 3].reduce((book, sigFigs) => deepenBook(book, depthSide(sigFigs), sigFigsWidth(sigFigs)), depthSide());
    const plan = planRealize(hlShortInput(1_000_000, { books: { HYPERLIQUID_FUTURE_ETH_USDC: deep } }));
    expect(plan?.refused).toBeNull();
    expect(plan?.legs).toHaveLength(1);
    expect(Math.round((plan?.legs[0].impactBp ?? 0) * 10) / 10).toBe(187.5);
    expect(plan?.estimates.market.impactUsd).toBeGreaterThan(plan?.estimates.maker.impactUsd ?? Infinity);
  });
});

describe('realize TWAP default', () => {
  it('a $1M realize on a deep book stays one order', () => {
    const book = realizeBookOf(1_000_000, 7_500);
    const tab = realizeTabOf(book.buckets, book.account, book.inputs, null);
    expect(tab?.twapDefault.clearDebt.on).toBe(false);
    expect(tab?.twapDefault.all.on).toBe(false);
  });

  it('a $1M realize on thin bids turns TWAP on, sized from the book, with slices summed over the legs', () => {
    const book = lopsidedOf(realizeBookOf(1_000_000, 7_500));
    const tab = realizeTabOf(book.buckets, book.account, book.inputs, null);
    const twap = tab!.twapDefault.clearDebt;
    expect(twap.on).toBe(true);
    expect(twap.maker.intervalSec).toBe(300);
    expect(twap.market.intervalSec).toBe(60);
    expect(twap.maker.durationSec / twap.maker.intervalSec).toBeGreaterThanOrEqual(2);
    expect(twap.maker.durationSec).toBeLessThanOrEqual(86_400);
  });

  it('no plan gives the off default', () => {
    const book = realizeBookOf(1_000_000, 7_500);
    const tab = realizeTabOf(book.buckets, book.account, book.inputs, null);
    expect(tab?.twapDefault.custom.on).toBe(false);
  });
});

describe('the Realize fee rule is saved on the job', () => {
  it('the plan leg carries the venue taker rate, and the job keeps it for the profit stop', () => {
    const roomy = realizeBook({ ...ownerBook().spec, availableMargin: 50_000 });
    const realize = planRealize(bookInput(roomy, 'HYPERLIQUID', 3_141));
    if (!realize) throw new Error('no realize');
    const rate = resolveFeeRates(FEE_ROWS, realize.legs[0].symbol)?.takerRate;
    expect(rate).toBeGreaterThan(0);
    expect(realize.legs[0].takerRate).toBe(rate);
    const job = newJob({ route: 'mix', steps: [], amount: 0, costUsd: 0, target: [], userId: null, realize }, 1);
    expect(job.realize?.legs[0].takerRate).toBe(rate);
    expect(realizeFeePerCoin(60_000, 0.0005)).toBeCloseTo(60, 9);
  });
});
