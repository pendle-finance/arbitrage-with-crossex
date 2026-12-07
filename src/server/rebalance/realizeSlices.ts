import { classifyGateError } from '../../core/errors';
import { parseSymbol } from '../../core/numbers';
import { touchOf } from '../../core/estimate/books';
import { ceilCents, CONVERT_RATE, CONVERT_TO, floorCents, type Pool, poolWallet } from '../../core/rebalance/plan';
import {
  type CloseTime,
  closeSecondsOf,
  convertMinOf,
  convertToLift,
  exposureUsdOf,
  GAP_CONVERT_SEC,
  gapLotsFor,
  type GapSizing,
  liftPerConvert,
  MIN_CONVERT_RATIO,
  minQtyOf,
  nakedSecondsOf,
  PLAN_CASH_HEADROOM,
  PLAN_CONVERT_RATIO,
  positiveOf,
  sliceReserveUsd,
} from '../../core/rebalance/realize';
import { impactOf } from '../../core/rebalance/slices';
import { TIMEOUT_MIN_S, type DealRequest } from '../../engine/create';
import { hasMarginRefusalLabel } from '../../engine/decide';
import { commands } from '../../engine/loop';
import type { PairRow } from '../../engine/types';
import {
  convertSteps,
  HALT_TEXT,
  haltReasonFor,
  hedgeBeforeOf,
  type JobFollow,
  type RealizeJobLeg,
  REOPEN_HALT,
  RETRY_CONVERT_CAP,
  type SliceCut,
  type Step,
  type StepPerp,
} from '../rebalanceJob';
import { addQty, engineOf, heldSettled, lotsDownOf, nextChildId, qtyText, refusedAsTooSmall } from '../slices/child';
import { markOpenGap, settleGap } from '../slices/gap';
import type { Gate } from '../slices/pass';
import { sliceRule } from '../slices/size';
import { closeGap, closesOf, creditGapChild, creditSliceChild, feePerCoinOf, type LegKind, type LegSlices, resumeRun } from './legSlices';
import { GAP_QUOTE_RETRIES, type MoneySteps } from './moneySteps';
import { type AccountRead, bookOf, convertCapOf, isRatioLow, midOf, readAccount, type RunCtx } from './runCtx';

/** The Realize plug-in: a slice closes the lead reduce-only and reopens it
 * the other way at once. It brings the gap a margin-short slice 1 opens, the
 * Converts that fund the reopen, the profit stop and the quote budget. */

const RETRY_CONVERT_HEADROOM = 1.05;
export const FALLBACK_CONVERT_CAP = 5;
export const FALLBACK_SLICES = 5;
export const GAP_EXTRA_CLOSES = 3;
export const GAP_GROWTH_CAP = 2;
export const gapQuotesNeeded = (gapSteps: number, retrySteps: number): number => gapSteps + retrySteps * RETRY_CONVERT_CAP + GAP_QUOTE_RETRIES;

export function realizeSlices(ctx: RunCtx, money: MoneySteps, L: LegSlices) {
  const { job, deps, crossEx, halt, pauseNow, openOf } = ctx;
  const { spliceConverts, ownConvertsOf, replaceOwn, isLegRoute, convertedFor, plannedOf, quotesLeft, quoteChecksOf, checkQuotes, unsentConverts, quotesShort } = money;
  const { twap, sliceRequest, sendChild, chargeChild, capQtyOf, finishSlices, liveQtyOf, haltRefused, unsavedHalt, resumeChild, haltOnChild } = L;

  const heldOf = async (leg: RealizeJobLeg, step: Step): Promise<{ qty: number; entry: number; perCoin: number; mark: number }> => {
    const held = ((await crossEx().listCrossexPositions()).body ?? []).find((position) => position.symbol === leg.symbol);
    const qty = Math.abs(Number(held?.positionQty)) || 0;
    const live = { qty, entry: positiveOf(held?.entryPrice), perCoin: qty > 0 ? Math.abs(Number(held?.initialMargin) || 0) / qty : 0, mark: positiveOf(held?.markPrice) };
    const closed = step.cut ? addQty(leg.filledQty, -step.cut.from) : 0;
    const stored = leg.preClose;
    if (!stored || (qty > 0 && qty >= closed)) return live;
    const price = live.mark || ((await midOf(deps, leg.symbol)) ?? 0);
    return { ...live, entry: stored.entry, perCoin: stored.imRate * price, mark: price };
  };

  const storePreClose = async (leg: RealizeJobLeg): Promise<void> => {
    const held = ((await crossEx().listCrossexPositions()).body ?? []).find((position) => position.symbol === leg.symbol);
    const qty = Math.abs(Number(held?.positionQty)) || 0;
    const mark = positiveOf(held?.markPrice) || ((await midOf(deps, leg.symbol)) ?? 0);
    const margin = Math.abs(Number(held?.initialMargin)) || 0;
    if (qty > 0 && mark > 0 && margin > 0) leg.preClose = { imRate: margin / (qty * mark), entry: positiveOf(held?.entryPrice) };
  };

  const marginPerCoin = async (leg: RealizeJobLeg, step: Step): Promise<number> => (await heldOf(leg, step)).perCoin;

  const closeTime = (): CloseTime => ({ exec: job.exec, takerAfterSec: twap ? twap.takerAfterSec : job.maker?.takerAfterSec, ...(twap ? { twapIntervalSec: twap.intervalSec } : {}) });
  const sliceSeconds = (): number => closeSecondsOf(closeTime());
  const nakedSeconds = (): number => nakedSecondsOf(closeTime());

  const exposureOf = async (leg: RealizeJobLeg, account: AccountRead, mid: number): Promise<number> => {
    const held = (await crossEx().listCrossexPositions()).body ?? [];
    const lead = held.find((position) => position.symbol === leg.symbol);
    const signed = Number(lead?.positionQty) || 0;
    const sign = Math.sign(signed) || (leg.side === 'SHORT' ? -1 : 1);
    const imOf = (position: { initialMargin?: string } | undefined): number => Math.abs(Number(position?.initialMargin)) || 0;
    const hedgeImUsd = held
      .filter((position) => position.symbol !== leg.symbol && parseSymbol(position.symbol ?? '').base === leg.base && Math.sign(Number(position.positionQty)) === -sign)
      .reduce((total, position) => total + imOf(position), 0);
    const to = poolWallet(CONVERT_TO[leg.pool]);
    const debtRate = account.borrow(to) > 0 ? account.imRate(to) : 0;
    return exposureUsdOf({ legImUsd: imOf(lead), hedgeImUsd, notionalUsd: Math.abs(signed * (positiveOf(lead?.markPrice) || mid)), debtRate });
  };

  const reserveOf = async (leg: RealizeJobLeg, follow: StepPerp, qty: number, mid: number, perCoin: number, account: AccountRead, naked = false): Promise<number> => {
    const book = await bookOf(deps, leg.symbol);
    const touch = touchOf(book);
    const impactUsd = book && touch ? (impactOf(book, follow.side, touch.mid, qty)?.usd ?? 0) : 0;
    return sliceReserveUsd({ qty, price: mid, marginPerCoin: perCoin, impactUsd, seconds: sliceSeconds(), exposureUsd: await exposureOf(leg, account, mid), nakedUsd: naked ? qty * mid : 0, nakedSec: GAP_CONVERT_SEC });
  };

  const closeLeftSec = (firstAt: number): number => {
    if (job.exec !== 'maker') return 0;
    const left = Math.floor(sliceSeconds() - (deps.now() - firstAt) / 1000);
    return left >= TIMEOUT_MIN_S ? left : 0;
  };

  const gapSizingOf = async (step: Step, perp: StepPerp, leg: RealizeJobLeg, account: AccountRead, open: number, wholeLots: number, topLots: number, ratio: number, headroom: number, nakedSecOf: (extra: number) => number): Promise<GapSizing | null> => {
    const rule = await sliceRule(deps, leg.symbol);
    const { entry, perCoin, mark } = await heldOf(leg, step);
    const mid = (await midOf(deps, leg.symbol)) ?? mark;
    if (!(entry > 0) || !(mid > 0)) return null;
    const profitPerCoin = leg.side === 'SHORT' ? entry - mid : mid - entry;
    const follow = step.follow as StepPerp;
    const book = await bookOf(deps, leg.symbol);
    const touch = touchOf(book);
    const walk = (side: StepPerp['side'], size: number): number => (book && touch && size > 0 ? Math.max(0, impactOf(book, side, touch.mid, size)?.usd ?? 0) : 0);
    const exposureUsd = await exposureOf(leg, account, mid);
    const to = CONVERT_TO[leg.pool];
    const lift = liftPerConvert(account.imRate(poolWallet(to)));
    const minimum = convertMinOf(leg.pool);
    const feeRate = feePerCoinOf(job, step, leg, mid) / 2;
    const makerClose = job.exec === 'maker' && step.cut?.taker !== true && typeof leg.makerRate === 'number' ? leg.makerRate : null;
    const sender = poolWallet(leg.pool);
    const owed = account.borrow(poolWallet(to));
    const cash = account.cash(sender);
    const equity = account.equity(sender);
    const seconds = sliceSeconds();
    return {
      lot: rule.lot,
      wholeLots,
      topLots,
      minLots: Math.ceil(minQtyOf(rule.limits, rule.lot, mid) / Number(rule.lot) - 1e-9),
      ratio,
      headroom,
      marginBalance: account.margins.marginBalance,
      initialMargin: account.margins.initialMargin,
      marginPerCoin: perCoin,
      costOf: (extra) => {
        const closeUsd = makerClose === null ? extra * feeRate + walk(perp.side, extra) : extra * mid * makerClose;
        const reopen = open + extra;
        const reserve = sliceReserveUsd({ qty: reopen, price: mid, marginPerCoin: perCoin, impactUsd: walk(follow.side, reopen), seconds, exposureUsd, nakedUsd: reopen * mid, nakedSec: nakedSecOf(extra) });
        const shortUsd = open * perCoin + reserve + closeUsd - account.available;
        return { closeUsd, shortUsd, convert: convertToLift(shortUsd, lift, minimum) };
      },
      capOf: (extra, closeUsd) => Math.min(cash + extra * profitPerCoin - closeUsd, equity - closeUsd, owed / (1 - CONVERT_RATE)),
    };
  };

  const reopenNeedOf = async (step: Step, leg: RealizeJobLeg, account: AccountRead, open = openOf(leg, step)): Promise<number> => {
    const perCoin = await marginPerCoin(leg, step);
    const mid = (await midOf(deps, leg.symbol)) ?? 0;
    return open * perCoin + (await reserveOf(leg, step.follow as StepPerp, open, mid, perCoin, account, open > 0));
  };

  const reopenBareShortOf = async (step: Step, leg: RealizeJobLeg): Promise<number> => {
    const account = await readAccount(crossEx());
    return openOf(leg, step) * (await marginPerCoin(leg, step)) - account.available;
  };

  const retryConvert = async (step: Step, leg: RealizeJobLeg): Promise<void> => {
    const account = await readAccount(crossEx());
    if (isRatioLow(account)) return halt(REOPEN_HALT.ratioLow, 'margin');
    const to = CONVERT_TO[leg.pool];
    const minimum = convertMinOf(leg.pool);
    const cap = floorCents(Math.max(0, convertCapOf(account, leg.pool, to)));
    if (cap < minimum) return halt(REOPEN_HALT.noCash(leg.pool), 'margin');
    const need = await reopenNeedOf(step, leg, account);
    if (!(liftPerConvert(account.imRate(poolWallet(to))) > 0)) return halt(REOPEN_HALT.noBorrow(leg.pool), 'margin');
    spliceConverts(step, { from: leg.pool, to }, { reason: 'margin', convertAmount: retryAmountOf(leg, account, need) }, leg.symbol);
  };

  const retryAmountOf = (leg: RealizeJobLeg, account: AccountRead, need: number, cap = floorCents(Math.max(0, convertCapOf(account, leg.pool, CONVERT_TO[leg.pool])))): number => {
    const to = CONVERT_TO[leg.pool];
    const minimum = convertMinOf(leg.pool);
    return Math.min(cap, Math.max(minimum, ceilCents(convertToLift(need, liftPerConvert(account.imRate(poolWallet(to))), minimum) * RETRY_CONVERT_HEADROOM)));
  };

  const retryConvertCapped = async (step: Step, leg: RealizeJobLeg): Promise<void> => {
    if (job.retryConverts >= RETRY_CONVERT_CAP) return halt(REOPEN_HALT.convertCap, 'margin');
    const account = await readAccount(crossEx());
    if (account.borrow(poolWallet(CONVERT_TO[leg.pool])) === 0) return halt(REOPEN_HALT.noBorrow(leg.pool), 'margin');
    job.retryConverts += 1;
    return retryConvert(step, leg);
  };

  const topUp = async (step: Step, leg: RealizeJobLeg): Promise<void> => {
    if (job.topUpPending) return halt(REOPEN_HALT.marginLow, 'margin');
    if ((job.topUps ?? 0) >= RETRY_CONVERT_CAP) return halt(REOPEN_HALT.convertCap, 'margin');
    if (ctx.triedQty === null) return halt(REOPEN_HALT.noCash(leg.pool), 'margin');
    const account = await readAccount(crossEx());
    if (account.borrow(poolWallet(CONVERT_TO[leg.pool])) === 0) return halt(REOPEN_HALT.noBorrow(leg.pool), 'margin');
    if (isRatioLow(account)) return halt(REOPEN_HALT.ratioLow, 'margin');
    const to = CONVERT_TO[leg.pool];
    const minimum = convertMinOf(leg.pool);
    const cash = floorCents(Math.max(0, convertCapOf(account, leg.pool, to)));
    if (cash < minimum) return halt(REOPEN_HALT.noCash(leg.pool), 'margin');
    const mid = (await midOf(deps, leg.symbol)) ?? 0;
    const need = await reserveOf(leg, step.follow as StepPerp, ctx.triedQty, mid, await marginPerCoin(leg, step), account);
    const drain = Math.max(0, addQty(leg.qty, -leg.filledQty)) * feePerCoinOf(job, step, leg, mid);
    const lift = liftPerConvert(account.imRate(poolWallet(to)));
    if (!(lift > 0)) return halt(REOPEN_HALT.noBorrow(leg.pool), 'margin');
    const whole = ceilCents(convertToLift(need + drain, lift, minimum) * RETRY_CONVERT_HEADROOM);
    job.topUpPending = true;
    job.topUps = (job.topUps ?? 0) + 1;
    spliceConverts(step, { from: leg.pool, to }, { reason: 'margin', convertAmount: Math.min(cash, Math.max(minimum, whole)) }, leg.symbol);
  };

  const fallbackRoutesOf = (account: AccountRead, pool: Pool): { from: Pool; to: Pool }[] => {
    const other = CONVERT_TO[pool];
    const routes: { from: Pool; to: Pool }[] = [{ from: pool, to: other }, { from: other, to: pool }];
    return routes.filter(({ from, to }) => floorCents(Math.max(0, convertCapOf(account, from, to))) >= convertMinOf(from));
  };

  const fundsNextSlice = async (step: Step, leg: RealizeJobLeg, follow: StepPerp, qty: number, pairLeft: number, mid: number): Promise<boolean> => {
    if (!(qty > 0)) return true;
    const account = await readAccount(crossEx());
    const perSlice = (await reserveOf(leg, follow, qty, mid, await marginPerCoin(leg, step), account)) + (qty * feePerCoinOf(job, step, leg, mid)) / 2;
    const short = perSlice - account.available;
    if (short <= 0) return true;
    const stop = (reason: string = REOPEN_HALT.marginLow): false => {
      job.fallbackPending = false;
      halt(reason, 'margin');
      return false;
    };
    if (job.fallbackPending) return stop();
    if ((job.fallbackConverts ?? 0) >= FALLBACK_CONVERT_CAP) return stop(REOPEN_HALT.fallbackCap);
    if (isRatioLow(account)) return stop(REOPEN_HALT.ratioLow);
    const ahead = Math.min(FALLBACK_SLICES, Math.max(1, Math.ceil(pairLeft / qty - 1e-9)));
    const picked = fallbackRoutesOf(account, leg.pool)
      .map((route) => {
        const lift = liftPerConvert(account.imRate(poolWallet(route.to)));
        const minimum = convertMinOf(route.from);
        const amount = Math.min(floorCents(Math.max(0, convertCapOf(account, route.from, route.to))), convertToLift(ahead * perSlice - account.available, lift, minimum));
        return { route, lift, minimum, amount };
      })
      .find(({ lift, minimum, amount }) => lift > 0 && amount >= minimum && amount * lift >= short);
    if (!picked) return stop();
    const { route, amount } = picked;
    job.fallbackPending = true;
    job.fallbackConverts = (job.fallbackConverts ?? 0) + 1;
    spliceConverts(step, route, { reason: 'fallback', convertAmount: amount }, leg.symbol);
    return false;
  };

  const isCloseOnly = async (symbol: string): Promise<boolean> => {
    try {
      const { body } = await crossEx().listCrossexRuleSymbols({ symbols: symbol });
      const rule = (body ?? []).find((candidate) => candidate.symbol === symbol);
      return rule !== undefined && (rule.state !== 'live' || positiveOf(rule.delistTime) > 0);
    } catch {
      return false;
    }
  };

  const mayStartSlice = async (step: Step, leg: RealizeJobLeg): Promise<boolean> => {
    if (await isCloseOnly(leg.symbol)) {
      halt(REOPEN_HALT.closeOnly(leg, openOf(leg, step)));
      return false;
    }
    return true;
  };

  const retryQuotesOf = async (step: Step, leg: RealizeJobLeg, qty: number): Promise<number> => {
    const retriesLeft = Math.max(0, RETRY_CONVERT_CAP - job.retryConverts);
    if (!(qty > 0) || retriesLeft === 0) return 0;
    const account = await readAccount(crossEx());
    const { entry, mark } = await heldOf(leg, step);
    const profit = Math.max(0, qty * (leg.side === 'SHORT' ? entry - mark : mark - entry));
    const to = CONVERT_TO[leg.pool];
    const sender = poolWallet(leg.pool);
    const cash = floorCents(Math.max(0, Math.min(account.cash(sender) + profit, account.equity(sender), account.borrow(poolWallet(to)) / (1 - CONVERT_RATE))));
    if (cash < convertMinOf(leg.pool)) return 0;
    const retry = retryAmountOf(leg, account, await reopenNeedOf(step, leg, account, qty), cash);
    return convertSteps(leg.pool, to, retry).length * retriesLeft;
  };

  const mayClose = async (step: Step, leg: RealizeJobLeg, qty: number): Promise<boolean> => {
    const checks = step.cut ? [] : await quoteChecksOf();
    const retries = await retryQuotesOf(step, leg, qty);
    const need = checks.length + unsentConverts().length + retries;
    const left = quotesLeft();
    if (left < need) {
      halt(left <= 0 ? HALT_TEXT.quotesUsed : REOPEN_HALT.quotesShort(leg, left, need, retries));
      return false;
    }
    if (step.cut) return true;
    if (checks.length === 0) {
      job.quotesChecked = true;
      return true;
    }
    job.quotesChecked = await checkQuotes(checks);
    deps.jobs.write(job);
    return false;
  };

  const entryOf = async (symbol: string): Promise<number | null> => {
    const held = ((await crossEx().listCrossexPositions()).body ?? []).find((position) => position.symbol === symbol);
    return positiveOf(held?.entryPrice) || null;
  };

  const reopenOnResume = async (step: Step, leg: RealizeJobLeg, child: PairRow | null, onRefused: (step: Step, leg: RealizeJobLeg) => Promise<void> | void = (_step, refused) => haltRefused(refused)): Promise<void> => {
    ctx.resumeHalted = false;
    step.retry = null;
    const engine = engineOf(deps);
    const follow = step.follow as StepPerp;
    if (child) creditSliceChild(job, engine.store, await heldSettled(deps, child));
    if (!child) {
      await creditGapChild(deps, job);
      deps.jobs.write(job);
    }
    const open = Math.max(0, openOf(leg, step));
    const shrunk = leg.shrunkQty ?? 0;
    const lot = Number((await sliceRule(deps, leg.symbol)).lot);
    const liveLeg = await liveQtyOf(leg.symbol, leg.side);
    const expectedLeg = Math.max(0, addQty(addQty(leg.positionQty, -open), -shrunk));
    if (Math.abs(addQty(liveLeg, -expectedLeg)) >= lot / 2) return halt(REOPEN_HALT.sizeChanged(leg, liveLeg, expectedLeg));
    const hedge = hedgeBeforeOf(job, leg);
    let byHand = 0;
    if (hedge) {
      const hedgeLot = Number((await sliceRule(deps, hedge.symbol)).lot);
      const liveHedge = await liveQtyOf(hedge.symbol, hedge.side);
      const expectedHedge = Math.max(0, addQty(hedge.qty, -shrunk));
      byHand = addQty(expectedHedge, -liveHedge);
      if (byHand <= -hedgeLot / 2 || byHand >= open + hedgeLot / 2) return halt(REOPEN_HALT.hedgeChanged(leg, hedge, liveHedge, expectedHedge));
      if (byHand < hedgeLot / 2) byHand = 0;
    }
    if (child && byHand === 0) {
      commands.resumeAfterHalt(engine.store, child.id);
      engine.engineWake();
      deps.jobs.write(job);
      return;
    }
    if (child) engine.store.updatePair(child.id, { mode: 'DONE' });
    if (byHand > 0) {
      step.qty = addQty(step.qty ?? 0, byHand);
      leg.shrunkQty = addQty(shrunk, byHand);
    }
    const reopen = Math.max(0, addQty(open, -byHand));
    const target: JobFollow = { symbol: follow.symbol, exchange: follow.exchange, side: follow.side, qty: reopen, reduceOnly: follow.reduceOnly };
    deps.jobs.write(job);
    const mid = (await midOf(deps, follow.symbol)) ?? 0;
    const { done, lot: followLot } = await closeGap(deps, job, target, reopen, {
      onPart: async (filled, part) => {
        step.qty = addQty(step.qty ?? 0, filled);
        await chargeChild(part, mid);
      },
    });
    if (job.status !== 'running') {
      // A sleep halted the run while a part was out: no more parts went out.
      markOpenGap(engine.store, job);
      deps.jobs.write(job);
      return;
    }
    job.follow = target;
    job.unwindTarget = hedge ? { symbol: hedge.symbol, exchange: hedge.exchange, side: hedge.side === 'LONG' ? 'SELL' : 'BUY', qty: reopen, reduceOnly: true } : null;
    if (!settleGap(job, reopen, done, followLot)) return onRefused(step, leg);
    deps.jobs.write(job);
  };

  const gapRefused = async (step: Step, leg: RealizeJobLeg): Promise<void> => {
    const store = engineOf(deps).store;
    const child = store.getPair(`${job.id}-g${job.tagCount - 1}`);
    const labelled = child !== null && store.listOrders(child.id).some((order) => order.leg === 'A' && hasMarginRefusalLabel(order));
    let forMargin = labelled;
    try {
      forMargin ||= (await reopenBareShortOf(step, leg)) > 0;
    } catch {
      return haltRefused(leg);
    }
    if (!forMargin) return haltRefused(leg);
    if (step.cut?.failed) return halt(step.cut.failed, 'margin');
    resumeRun(job);
    return retryConvertCapped(step, leg);
  };

  const reopenGap = async (step: Step, leg: RealizeJobLeg, cut: SliceCut): Promise<void> => {
    let refused = false;
    if (cut.failed === HALT_TEXT.convertUnreachable && (await reopenBareShortOf(step, leg)) > 0) return halt(cut.failed, 'margin');
    try {
      await reopenOnResume(step, leg, null, (refusedStep, refusedLeg) => {
        refused = true;
        return gapRefused(refusedStep, refusedLeg);
      });
    } catch (err) {
      if (unsavedHalt()) return haltRefused(leg);
      const c = classifyGateError(err);
      if (c.retryable) throw err;
      if (c.category !== 'insufficient-margin') return halt(REOPEN_HALT.marginLegOpen(haltReasonFor(err), leg, openOf(leg, step)), 'not-hedged');
      if (cut.failed) return halt(cut.failed, 'margin');
      return retryConvertCapped(step, leg);
    }
    if (job.status === 'running' && !refused) {
      delete cut.gap;
      delete cut.failed;
      deps.jobs.write(job);
    }
  };

  const gapStep = async (step: Step, perp: StepPerp, leg: RealizeJobLeg, cut: SliceCut): Promise<void> => {
    const rule = await sliceRule(deps, leg.symbol);
    const lot = Number(rule.lot);
    const open = Math.max(0, openOf(leg, step));
    if (open < lot) {
      ctx.resumeHalted = false;
      if (cut.gap === 'close' && !(leg.filledQty > cut.from)) {
        step.cut = null;
        if (job.pauseRequested) return pauseNow();
        return halt(HALT_TEXT.nothingFilled);
      }
      delete cut.gap;
      deps.jobs.write(job);
      return;
    }
    if (ctx.resumeHalted) delete cut.reopenOnly;
    if (cut.gap === 'convert' && ctx.resumeHalted && cut.moreOnResume) {
      cut.gap = 'close';
      delete cut.moreOnResume;
      delete cut.failed;
    }
    if (cut.gap === 'convert') {
      if (ctx.resumeHalted) {
        delete cut.failed;
        delete cut.netTries;
        delete cut.netSince;
      }
      return reopenGap(step, leg, cut);
    }
    ctx.resumeHalted = false;
    const account = await readAccount(crossEx());
    const closed = addQty(leg.filledQty, -cut.from);
    const follow = step.follow as StepPerp;
    const capLots = Math.floor(capQtyOf(perp, follow, rule, follow.symbol === perp.symbol ? rule : await sliceRule(deps, follow.symbol), (await midOf(deps, leg.symbol)) ?? 0) / lot + 1e-9);
    const wholeLots = lotsDownOf(Math.max(0, Math.min(addQty(leg.qty, -leg.filledQty), addQty(leg.positionQty, -leg.filledQty))), rule.lot);
    const sizing = await gapSizingOf(step, perp, leg, account, open, wholeLots, Math.min(wholeLots, capLots), MIN_CONVERT_RATIO, 1, (extra) => (extra > 0 ? closeLeftSec(cut.at) : 0) + GAP_CONVERT_SEC);
    const now = sizing?.costOf(0) ?? null;
    const cap = sizing ? floorCents(Math.max(0, sizing.capOf(0, 0))) : 0;
    const ratioOk = !isRatioLow(account);
    const fits = now !== null && ratioOk && now.convert <= cap;
    let more: string | null = null;
    if (!fits && sizing && !job.pauseRequested && !deps.pollOnly && !cut.reopenOnly && cut.closedBefore !== closed && (cut.extras ?? 0) < GAP_EXTRA_CLOSES) {
      const extra = gapLotsFor(sizing, sizing.minLots);
      const total = extra === null ? 0 : addQty(closed, Number(qtyText(extra, rule.lot)));
      if (extra !== null && cut.capQty !== undefined && total > cut.capQty) {
        more = REOPEN_HALT.gapMore(leg, cut.capQty, total, closed);
        cut.capQty = total;
        cut.moreOnResume = true;
      } else if (extra !== null) {
        const before = { closedBefore: cut.closedBefore, extras: cut.extras, qty: cut.qty };
        cut.closedBefore = closed;
        cut.extras = (cut.extras ?? 0) + 1;
        cut.qty = addQty(closed, Number(qtyText(extra, rule.lot)));
        const base = sliceRequest(nextChildId(engineOf(deps).store, job.id, job.slice?.index ?? 1), perp, null, qtyText(extra, rule.lot));
        const left = closeLeftSec(cut.at);
        const req: DealRequest = base.execution !== 'maker' || typeof base.timeoutSec !== 'number' ? base : left > 0 ? { ...base, timeoutSec: left } : { id: base.id, a: base.a, b: null, qty: base.qty, execution: 'taker' };
        try {
          if (await sendChild(step, perp, req, (await midOf(deps, leg.symbol)) ?? 0, await entryOf(leg.symbol), closesOf([perp]))) return;
          Object.assign(cut, before);
          deps.jobs.write(job);
          return;
        } catch (err) {
          if (!engineOf(deps).store.getPair(req.id)) {
            Object.assign(cut, before);
            deps.jobs.write(job);
          }
          throw err;
        }
      }
    }
    cut.gap = 'convert';
    if (leg.margin) leg.margin = { ...leg.margin, firstQty: closed };
    const noLift = now !== null && !Number.isFinite(now.convert);
    if (more !== null) cut.failed = more;
    else if (!fits) cut.failed = !ratioOk ? REOPEN_HALT.ratioLow : account.borrow(poolWallet(CONVERT_TO[leg.pool])) === 0 || noLift ? REOPEN_HALT.noBorrow(leg.pool) : REOPEN_HALT.noCash(leg.pool);
    const amount = now === null || !ratioOk || noLift || more !== null ? 0 : Math.min(cap, now.convert);
    if (!(amount >= convertMinOf(leg.pool))) {
      deps.jobs.write(job);
      return;
    }
    spliceConverts(step, { from: leg.pool, to: CONVERT_TO[leg.pool] }, { reason: 'margin', convertAmount: amount }, leg.symbol);
  };

  const hedgedFirstOf = async (step: Step, leg: RealizeJobLeg, qty: number, account: AccountRead): Promise<number | null> => {
    const mid = (await midOf(deps, leg.symbol)) ?? 0;
    if (isRatioLow(account) || !(mid > 0) || !(qty > 0)) return null;
    const short = (await reserveOf(leg, step.follow as StepPerp, qty, mid, await marginPerCoin(leg, step), account)) + (qty * feePerCoinOf(job, step, leg, mid)) / 2 - account.available;
    if (!(short > 0)) return 0;
    const to = CONVERT_TO[leg.pool];
    const amount = convertToLift(short, liftPerConvert(account.imRate(poolWallet(to))), convertMinOf(leg.pool));
    return Number.isFinite(amount) && PLAN_CASH_HEADROOM * amount <= floorCents(Math.max(0, convertCapOf(account, leg.pool, to))) ? amount : null;
  };

  const sizeGapFirst = async (step: Step, perp: StepPerp, leg: RealizeJobLeg, pairLeft: number, capQty: number): Promise<boolean> => {
    const margin = leg.margin;
    if (!margin) return true;
    const rule = await sliceRule(deps, leg.symbol);
    const account = await readAccount(crossEx());
    const wholeLots = lotsDownOf(pairLeft, rule.lot);
    const topLots = Math.min(wholeLots, Math.floor(capQty / Number(rule.lot) + 1e-9));
    const sizing = await gapSizingOf(step, perp, leg, account, 0, wholeLots, topLots, PLAN_CONVERT_RATIO, PLAN_CASH_HEADROOM, nakedSeconds);
    const plannedLots = lotsDownOf(margin.firstQty, rule.lot);
    const plannedShort = sizing ? sizing.costOf(Number(qtyText(Math.min(plannedLots, topLots), rule.lot))).shortUsd : Infinity;
    if (plannedShort <= 0) {
      leg.margin = null;
      leg.gapSwitched = null;
      leg.gapPaused = false;
      deps.jobs.write(job);
      return true;
    }
    const plannedQty = Number(qtyText(Math.min(plannedLots, topLots), rule.lot));
    const hedged = await hedgedFirstOf(step, leg, plannedQty, account);
    if (hedged !== null) {
      leg.gapSwitched = null;
      leg.gapPaused = false;
      if (hedged === 0) {
        leg.margin = null;
        leg.hedgedFirstQty = plannedQty;
        deps.jobs.write(job);
        return true;
      }
      leg.margin = { ...margin, at: 'before', amount: hedged, firstQty: plannedQty };
      job.fallbackPending = true;
      spliceConverts(step, { from: leg.pool, to: CONVERT_TO[leg.pool] }, { reason: 'fallback', convertAmount: hedged }, leg.symbol);
      return false;
    }
    const lots = sizing ? (gapLotsFor(sizing, plannedLots) ?? gapLotsFor(sizing, sizing.minLots)) : null;
    if (!sizing || lots === null) {
      halt(REOPEN_HALT.gapNoFit(leg), 'margin');
      return false;
    }
    const firstQty = Number(qtyText(lots, rule.lot));
    if (leg.gapSwitched) {
      leg.margin = { ...margin, firstQty };
      halt(REOPEN_HALT.gapSwitched(leg, firstQty, leg.gapSwitched), 'margin');
      leg.gapSwitched = null;
      leg.gapPaused = true;
      deps.jobs.write(job);
      return false;
    }
    if (lots > (leg.gapPaused ? 1 : GAP_GROWTH_CAP) * plannedLots) {
      leg.margin = { ...margin, firstQty };
      leg.gapPaused = true;
      halt(REOPEN_HALT.gapGrew(leg, margin.firstQty, firstQty), 'margin');
      return false;
    }
    const cost = sizing.costOf(firstQty);
    const amount = cost.convert;
    const cash = floorCents(Math.max(0, sizing.capOf(firstQty, cost.closeUsd)));
    const chunks = (usd: number): number => convertSteps(leg.pool, CONVERT_TO[leg.pool], Math.min(usd, cash)).length;
    const retry = retryAmountOf(leg, account, await reopenNeedOf(step, leg, account, firstQty), cash);
    if (await quotesShort(gapQuotesNeeded(chunks(amount), chunks(retry)))) {
      halt(REOPEN_HALT.quotesLow(leg));
      return false;
    }
    leg.margin = { ...margin, firstQty, amount };
    deps.jobs.write(job);
    return true;
  };

  const noProfitLeft = async (step: Step, leg: RealizeJobLeg, follow: StepPerp, mid: number): Promise<boolean> => {
    const held = ((await crossEx().listCrossexPositions()).body ?? []).find((position) => position.symbol === leg.symbol);
    const entry = positiveOf(held?.entryPrice);
    const mark = positiveOf(held?.markPrice) || mid;
    if (!(entry > 0) || !(mark > 0)) return false;
    const perCoin = leg.side === 'SHORT' ? entry - mark : mark - entry;
    if (perCoin > feePerCoinOf(job, step, leg, mark)) return false;
    const stop = { symbol: leg.symbol, exchange: leg.exchange, base: leg.base, side: leg.side, entry, mark, closedQty: leg.filledQty, plannedQty: leg.qty, at: deps.now() };
    job.profitStops = [...(job.profitStops ?? []), stop];
    trimLegConverts(step, leg);
    finishSlices(step, leg, follow);
    return true;
  };

  const trimLegConverts = (step: Step, leg: RealizeJobLeg): void => {
    const own = ownConvertsOf(step).filter((convert) => isLegRoute(convert, leg));
    if (own.length === 0) return;
    const share = leg.qty > 0 ? Math.min(1, leg.filledQty / leg.qty) : 0;
    const total = leg.convert?.amount ?? plannedOf(own);
    const converted = convertedFor(leg, 0, false);
    replaceOwn(own, floorCents(Math.max(0, total * share - converted)), leg.symbol);
  };

  /** The Realize leg of a slice step as a `LegKind`. */
  const kindOf = (step: Step, perp: StepPerp, follow: StepPerp, leg: RealizeJobLeg): LegKind => {
    const firstQty = (k: number): number => (k === 1 ? (leg.margin?.firstQty ?? leg.hedgedFirstQty ?? 0) : 0);
    return {
      closes: closesOf([perp]),
      firstQty,
      onStart: () => {
        if (job.openFills) delete job.openFills[perp.symbol];
      },
      gapCut: (k, qty) => (k === 1 && leg.margin?.at === 'gap' ? { gap: 'close' as const, capQty: (leg.gapPaused ? 1 : GAP_GROWTH_CAP) * (leg.margin?.firstQty ?? Number(qty)) } : null),
      entry: () => entryOf(leg.symbol),
      beforeSend: () => storePreClose(leg),
      afterSend: (inGap) => {
        if (inGap && leg.gapPaused) {
          leg.gapPaused = false;
          deps.jobs.write(job);
        }
      },
      onHalted: async (child) => {
        if (ctx.resumeHalted) return reopenOnResume(step, leg, child);
        if (step.retry && child.haltKind === 'hedge-margin') return resumeChild(step, child);
        if (child.haltKind === 'hedge-margin') return retryConvertCapped(step, leg);
        haltOnChild(child);
      },
      afterWrite: async (child): Promise<Gate> => {
        const store = engineOf(deps).store;
        if (step.cut?.gap === 'close' && !(leg.filledQty > step.cut.from) && refusedAsTooSmall(store, child)) {
          step.cut = null;
          finishSlices(step, leg, follow);
          return 'stop';
        }
        if (step.cut?.gap && job.status === 'running') {
          await gapStep(step, perp, leg, step.cut);
          return 'stop';
        }
        return 'go';
      },
      beforePause: async (): Promise<Gate> => {
        if (step.cut?.gap) {
          await gapStep(step, perp, leg, step.cut);
          return 'stop';
        }
        if (ctx.resumeHalted && openOf(leg, step) > 0) {
          await reopenOnResume(step, leg, null);
          return 'stop';
        }
        return 'go';
      },
      pairLeftOf: (left) => left.leadLeft,
      beforeSlice: async ({ pairLeft, lot, rule, mid, capQty }): Promise<Gate> => {
        // A `-g` reopen part the run has not booked yet (a crash) is booked
        // first, so its fill matches the close it reopens before the slice
        // start drops what is left unmatched on this perp.
        if (deps.twap?.store.getPair(`${job.id}-g${job.tagCount}`)) {
          await creditGapChild(deps, job);
          return 'stop';
        }
        if (await noProfitLeft(step, leg, follow, mid)) return 'stop';
        if (!(await mayStartSlice(step, leg))) return 'stop';
        const inGapFirst = !step.cut && leg.margin?.at === 'gap';
        if (inGapFirst && !(await sizeGapFirst(step, perp, leg, pairLeft, capQty))) return 'stop';
        const gapFirst = inGapFirst && leg.margin?.at === 'gap';
        const qty = gapFirst ? 0 : L.sliceQtyOf(step, pairLeft, lot, rule, mid, capQty, { firstQty }).qty;
        if (!gapFirst && !(await fundsNextSlice(step, leg, follow, qty, pairLeft, mid))) return 'stop';
        if (!(await mayClose(step, leg, qty))) return 'stop';
        return 'go';
      },
      onMarginRefused: () => topUp(step, leg),
    };
  };

  return { kindOf };
}
