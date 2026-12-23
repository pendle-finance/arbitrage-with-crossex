import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Clients } from '../../src/core/clients';
import { floorToStep } from '../../src/core/numbers';
import { closeSecondsOf, DRIFT_DEFAULT_SEC, driftShareOf, exposureUsdOf, GAP_CONVERT_SEC, liftPerConvert, realizeEstimateOf, sliceReserveUsd, type RealizeLeg, type RealizePlan } from '../../src/core/rebalance/realize';
import { impactOf } from '../../src/core/rebalance/slices';

const LIFT = liftPerConvert(0.2);
import type { NormalizedBook } from '../../src/core/estimate/books';
import { pickMakerLeg } from '../../src/core/estimate/makerLeg';
import type { DealRequest } from '../../src/engine/create';
import { Store } from '../../src/engine/db';
import { project } from '../../src/engine/decide';
import type { OrderRow, PairMode, PairRow } from '../../src/engine/types';
import { setBorosGap } from '../../src/server/rebalance/legs';
import { sleepHaltSliced as sleepHaltTwap } from '../../src/server/rebalance/legSlices';
import type { TwapRunDeps } from '../../src/server/rebalance/runCtx';
import { estimateFeeUsd, TAKER_FEE_BP } from '../../src/server/slices/cost';
import { SLEEP_TEXT } from '../../src/server/slices/halt';
import { closeInParts, markOpenGap } from '../../src/server/slices/gap';
import { CLOSE_NOT_REDUCE_ONLY, type FixDeps } from '../../src/server/slices/child';
import { newTwapJob, type TwapJob, TwapStore } from '../../src/server/twap/twapJob';
import { fixTwap } from '../../src/server/twap/twapRunner';
import { closeBorosLegs, MAY_HAVE_FILLED, type BorosCloseDeps, type BorosCloseInput } from '../../src/server/borosClose';
import { CoreError } from '../../src/core/errors';
import {
  bookLevels,
  buyableUsdc,
  buyCostUsdt,
  ceilCents,
  CONVERT_MAX,
  floorCents,
  nearestCents,
  PAIR_CONVERT_MAX,
  spotOrderMax,
  type PlannedStep,
} from '../../src/core/rebalance/plan';
import { TtlCache } from '../../src/server/cache';
import {
  asRealize,
  CONVERT_QUOTES_PER_DAY,
  convertSteps,
  HALT_TEXT,
  JobFile,
  newJob,
  REOPEN_HALT,
  TO_USDC_STEPS,
  ADD_BACK_FIRST,
  addBackPartText,
  bannerFor,
  borosPartText,
  borosWaitText,
  DAY_MS,
  FIX_UNCONFIRMED,
  MAKER_REST_MS,
  RETRY_CONVERT_CAP,
  type DeleverJobInput,
  type Job,
  type RouteName,
} from '../../src/server/rebalanceJob';
import {
  BALANCE_LAG_MS,
  CHECK_QUOTE_TRIES,
  CONVERT_GAP_MS,
  HL_TRANSFER_TIMEOUT_MS,
  LOOKUP_RETRY_MS,
  LOOKUP_WINDOW_MS,
  POLL_MS,
  QUOTE_FLOOR,
  QUOTE_RECHECK_MS,
  quoteFloor,
  applyFix,
  costLeftChild,
  creditGapChild,
  endHaltedChildren,
  BOROS_LATE_SEND_MS,
  BOROS_OTHER_WALLET_TEXT,
  cancelRestingLead,
  FALLBACK_CONVERT_CAP,
  GAP_EXTRA_CLOSES,
  GAP_NET_MS,
  GAP_GROWTH_CAP,
  gapQuotesNeeded,
  GAP_QUOTE_RETRIES,
  runJob,
  STEP_TIMEOUT_MS,
  tagFor,
  type BorosRunnerDeps,
  PLAN_NEXT_MS,
  PLAN_NEXT_UNREAD,
  type PlanNext,
  type RunnerDeps,
} from '../../src/server/rebalanceRunner';
import type { BorosCloseCostInput } from '../../src/core/rebalance/delever';
import { clientsWith } from '../helpers/fake-clients';

type Handler = (arg: never) => Promise<unknown>;

const borosSpy = vi.hoisted(() => ({ calls: [] as { input: unknown; gateCalls: number }[], gateCalls: (): number => 0 }));
vi.mock('../../src/server/borosClose', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/server/borosClose')>()),
  closeBorosLegs: vi.fn(async (_deps: unknown, input: { legs: { marketId: number; size: number }[]; onSend?: (mids: { marketId: number; midApr: number | null; walkApr: number | null }[]) => void }) => {
    borosSpy.calls.push({ input, gateCalls: borosSpy.gateCalls() });
    input.onSend?.(input.legs.map((leg) => ({ marketId: leg.marketId, midApr: null, walkApr: null })));
    return { filled: input.legs, rest: input.legs.map((leg) => ({ marketId: leg.marketId, size: 0 })), held: [] };
  }),
}));
type CrossExApi = Clients['crossEx'];
type RequestOf<K extends keyof CrossExApi> = CrossExApi[K] extends (...args: infer A) => unknown
  ? Required<NonNullable<A[0]>>
  : never;

function fakeClock() {
  let t = 1_000_000;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

function seq(...items: unknown[]): Handler {
  let i = 0;
  return async () => {
    const item = items[Math.min(i, items.length - 1)];
    i += 1;
    return typeof item === 'function' ? item() : item;
  };
}

const gateError = (status: number, label: string, message: string) => () => {
  throw Object.assign(new Error(message), { response: { status, data: { label, message } } });
};

const created = (orderId: string) => ({ body: { orderId, text: 't' } });
const order = (state: string, executedQty: string, orderId = 'o1', extra: Record<string, string> = {}) => ({
  body: { orderId, state, executedQty, ...extra },
});
const networkError = () => {
  throw Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' });
};
const tx = (txId: string) => ({ body: { txId, text: 't' } });
const row = (id: string, status: string, extra: Record<string, string> = {}) => ({
  id,
  status,
  amount: '11.99000',
  ...extra,
});
const rows = (...list: unknown[]) => ({ body: list });
const quote = (quoteId: string, toAmount: string) => ({
  body: { quoteId, validMs: '5000', fromAmount: '12', toAmount, price: '0.998' },
});

const convertRow = (orderId: string, quoteId: string, symbol: string, executedAmount: string) => ({
  orderId,
  symbol,
  text: quoteId,
  side: 'SELL',
  state: 'FILLED',
  executedAmount,
});

const INVALID_FROM = gateError(400, 'CONVERT_TRADE_QUOTE_FROM_AMOUNT_INVALID_ERROR', 'Invalid fromAmount');

function quotesAt(toAmount: (from: number) => number): Handler {
  let count = 0;
  return async (arg: RequestOf<'createCrossexConvertQuote'>) => {
    const { fromAmount } = arg.crossexConvertQuoteRequest;
    if (Number(fromAmount) > CONVERT_MAX) return INVALID_FROM();
    count += 1;
    return {
      body: { quoteId: `q${count}`, validMs: '5000', fromAmount, toAmount: String(toAmount(Number(fromAmount))), price: '0.998' },
    };
  };
}

function ordersInTurn(): Handler {
  let count = 0;
  return async (arg: RequestOf<'createCrossexConvertOrder'>) => {
    count += 1;
    return { body: { orderId: `c${count}`, text: arg.crossexConvertOrderRequest.quoteId } };
  };
}

const chunkCount = (amount: number, cap = CONVERT_MAX): number => Math.max(1, Math.ceil(floorCents(amount) / cap));
const firstChunk = (amount: number): number => floorCents(convertSteps('CROSSEX', 'HYPERLIQUID', amount)[0].planned ?? 0);

const account = (
  over: {
    marginBalance?: number;
    initialMargin?: number;
    usdt?: number;
    gate?: number;
    hyperliquid?: number;
    hyperliquidEquity?: number;
    lighter?: number;
    availableMargin?: number;
  } = {},
) => {
  const wallet = (coin: string, exchangeType: string, balance: number, equity = balance) => ({
    coin,
    exchangeType,
    balance: String(balance),
    equity: String(equity),
  });
  return {
    body: {
      availableMargin: String(over.availableMargin ?? 0),
      marginBalance: String(over.marginBalance ?? 10_000),
      initialMargin: String(over.initialMargin ?? 0),
      assets: [
        wallet('USDT', 'CROSSEX', over.usdt ?? 1_000),
        wallet('USDC', 'GATE', over.gate ?? 0),
        wallet('USDC', 'HYPERLIQUID', over.hyperliquid ?? 0, over.hyperliquidEquity),
        wallet('USDC', 'LIGHTER', over.lighter ?? 0),
      ],
    },
  };
};

type Direction = 'toUsdc' | 'toUsdt';
type Planned = Omit<PlannedStep, 'from' | 'to'>;
const MOVE: Record<Direction, Pick<PlannedStep, 'from' | 'to'>> = {
  toUsdc: { from: 'CROSSEX', to: 'HYPERLIQUID' },
  toUsdt: { from: 'HYPERLIQUID', to: 'CROSSEX' },
};

const accountA = account({ marginBalance: 57.45, initialMargin: 29.41, usdt: 92.54, gate: 111.96, hyperliquid: -147.05 });

const round = (n: number, move: number, buy = 0): Planned => ({
  round: n,
  kind: 'round',
  buy,
  move,
  arrives: move - 0.05,
  borrowLeft: 0,
  seconds: 130,
});
const convert = (move: number): Planned => ({
  round: null,
  kind: 'convert',
  buy: 0,
  move,
  arrives: move * 0.998,
  borrowLeft: 0,
  seconds: 0,
});

const accountALoop: Planned[] = [
  { round: 1, kind: 'round', buy: 0, move: 24.51, arrives: 24.46, borrowLeft: 122.59, seconds: 130 },
  { round: 2, kind: 'round', buy: 0, move: 29.93, arrives: 29.88, borrowLeft: 92.71, seconds: 130 },
  { round: 3, kind: 'round', buy: 0, move: 36.58, arrives: 36.53, borrowLeft: 56.19, seconds: 130 },
  { round: 4, kind: 'round', buy: 23.77, move: 44.71, arrives: 44.66, borrowLeft: 11.53, seconds: 130 },
  { round: 5, kind: 'round', buy: 40.15, move: 40.15, arrives: 40.1, borrowLeft: 0, seconds: 130 },
];

interface PlanInput {
  direction?: Direction;
  route: RouteName;
  steps: (Planned | PlannedStep)[];
  realize?: RealizePlan;
}

const between = (from: PlannedStep['from'], to: PlannedStep['to'], step: Planned): PlannedStep => ({ ...step, from, to });

const oneRound: PlanInput = { route: 'loop', steps: [round(1, 12, 12)] };

function happyLoop(): Record<string, Handler> {
  const x1 = row('x1', 'SUCCESS', { actualReceive: '11.99' });
  return {
    getCrossexAccount: seq(account({ gate: 0 }), account({ gate: 11.99 })),
    createCrossexOrder: seq(created('o1')),
    getCrossexOrder: seq(order('OPEN', '0'), order('FILLED', '11.99')),
    createCrossexTransfer: seq(tx('x1'), tx('x2')),
    listCrossexTransfers: seq(
      rows(),
      rows(row('x1', 'PENDING')),
      rows(x1),
      rows(x1, row('x2', 'PENDING')),
      rows(x1, row('x2', 'SUCCESS', { actualReceive: '11.94' })),
    ),
  };
}

function harness(
  clock: ReturnType<typeof fakeClock>,
  plan: PlanInput,
  handlers: Record<string, Handler>,
  edit?: (job: Job) => void,
) {
  const calls: Record<string, unknown[]> = {};
  const sequence: string[] = [];
  const recorded = (name: string, fn: Handler): Handler => async (arg: never) => {
    (calls[name] ??= []).push(arg);
    sequence.push(name);
    return fn(arg);
  };
  const crossEx: Record<string, Handler> = {};
  for (const [name, fn] of Object.entries(handlers)) {
    if (name !== 'listTickers' && name !== 'listOrderBook') crossEx[name] = recorded(name, fn);
  }
  const spot = {
    listTickers: recorded('listTickers', handlers.listTickers ?? seq({ body: [{ highestBid: '0.9999', lowestAsk: '1.0001' }] })),
    ...(handlers.listOrderBook ? { listOrderBook: recorded('listOrderBook', handlers.listOrderBook) } : {}),
  };
  const clients = Object.assign(clientsWith(crossEx), { spot });
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'rebalance-'));
  const jobs = new JobFile(dir, clock.now);
  const amount = plan.steps.reduce((total, step) => total + step.move, 0);
  const job = newJob(
    {
      route: plan.route,
      steps: plan.steps.map((step) => ({ ...MOVE[plan.direction ?? 'toUsdc'], ...step })),
      amount,
      costUsd: 0,
      target: [],
      userId: null,
      realize: plan.realize ?? null,
    },
    clock.now(),
  );
  edit?.(job);
  jobs.write(job);
  const cache = new TtlCache();
  const onHalt = vi.fn();
  const deps = { clients: () => clients, jobs, cache, now: clock.now, sleep: clock.sleep, onHalt };
  const count = (name: string) => calls[name]?.length ?? 0;
  const sent = <K extends keyof CrossExApi & string>(name: K): RequestOf<K>[] => (calls[name] ?? []) as RequestOf<K>[];
  const transfers = () => sent('createCrossexTransfer').map((arg) => arg.crossexTransferRequest);
  return { dir, job, jobs, cache, calls, sequence, count, sent, transfers, deps, onHalt, run: () => runJob(deps) };
}

const doneStep = (job: Job, index: number, patch: { venueId: string; qty: number; at: number }): void => {
  job.tagCount = Math.max(job.tagCount, index);
  Object.assign(job.steps[index], {
    text: tagFor(job.id, index),
    venueId: patch.venueId,
    qty: patch.qty,
    status: 'done',
    startedAt: patch.at,
    doneAt: patch.at,
  });
};

function resumeAtLastTransfer(job: Job, at: number, patch: Partial<Job['steps'][number]>): void {
  doneStep(job, 0, { venueId: 'o1', qty: 11.99, at });
  doneStep(job, 1, { venueId: 'x1', qty: 11.99, at });
  Object.assign(job.steps[2], { text: tagFor(job.id, 2), status: 'running', startedAt: at, ...patch });
  job.tagCount = 2;
  job.stepIndex = 2;
  job.fundsAt = 'SPOT';
}

function atConvert(job: Job, at: number): void {
  doneStep(job, 0, { venueId: 'o1', qty: 0, at });
  doneStep(job, 1, { venueId: 'x1', qty: job.steps[1].planned ?? 0, at });
  doneStep(job, 2, { venueId: 'x2', qty: job.steps[2].planned ?? 0, at });
  job.stepIndex = 3;
  job.fundsAt = 'HYPERLIQUID';
}

describe('runJob rounds at the fresh fit', () => {
  it('A round 1 transfer fits Gate limit', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: accountALoop }, {
      getCrossexAccount: seq(accountA),
      createCrossexTransfer: seq(tx('x1')),
      listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
    });

    await h.run();

    expect(h.transfers()[0]).toEqual({
      coin: 'USDC',
      amount: '24.51',
      from: 'CROSSEX_GATE',
      to: 'SPOT',
      text: tagFor(h.job.id, 1),
    });
    expect(Number(h.transfers()[0].amount)).toBeLessThan(25.08);
  });

  it('round shrinks to fresh fit', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, 30)] }, {
      getCrossexAccount: seq(account({ marginBalance: 20, gate: 111.96 })),
      createCrossexTransfer: seq(tx('x1')),
      listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
    });

    await h.run();

    expect(h.transfers()).toHaveLength(1);
    expect(h.transfers()[0]).toMatchObject({ amount: '20', from: 'CROSSEX_GATE', to: 'SPOT' });
    expect(h.jobs.read()!.steps.slice(1, 3).map((s) => s.planned)).toEqual([20, 20]);
  });

  it('a mix round cut to 20 moves 20, keeps the planned Convert of 50 and keeps 10 as left', async () => {
    const h = harness(fakeClock(), { route: 'mix', steps: [round(1, 30), convert(50)] }, {
      getCrossexAccount: seq(
        account({ marginBalance: 20, gate: 20 }),
        account({ marginBalance: 20, gate: 20 }),
        account({ gate: 0 }),
      ),
      createCrossexTransfer: seq(tx('x1'), tx('x2')),
      listCrossexTransfers: seq(
        rows(row('x1', 'SUCCESS', { actualReceive: '20' })),
        rows(row('x2', 'SUCCESS', { actualReceive: '19.95' })),
      ),
      createCrossexConvertQuote: seq(quote('q1', '49.9')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.leftUsd).toBe(10);
    expect(job.steps.map((step) => step.name)).toEqual([...TO_USDC_STEPS, 'Convert']);
    expect(job.steps.at(-1)).toMatchObject({ name: 'Convert', planned: 50 });
    expect(h.sent('createCrossexConvertQuote')[0].crossexConvertQuoteRequest.fromAmount).toBe('50');
    expect(h.transfers().map((t) => t.amount)).toEqual(['20', '20']);
  });

  it.each([
    [19, 11],
    [20, 10],
  ])('a loop round cut by margin to %d moves what fits, adds no round and no Convert, and keeps %d as left', async (fits, left) => {
    const steps = [1, 2, 3, 4, 5].map((n) => round(n, 30));
    const h = harness(fakeClock(), { route: 'loop', steps }, {
      getCrossexAccount: seq(account({ marginBalance: fits, gate: 200 })),
      createCrossexTransfer: seq(tx('x1')),
      listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.steps).toHaveLength(15);
    expect(job.steps.map((step) => step.round)).toEqual([1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5]);
    expect(job.steps.filter((step) => step.name === 'Convert')).toEqual([]);
    expect(job.leftUsd).toBe(left);
    expect(h.transfers()[0]).toMatchObject({ amount: String(fits), from: 'CROSSEX_GATE', to: 'SPOT' });
  });

  it('a loop round cut by 10 keeps the planned Convert of 50 and keeps 10 as left', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, 30), convert(50)] }, {
      getCrossexAccount: seq(account({ marginBalance: 20, gate: 200 })),
      createCrossexTransfer: seq(tx('x1')),
      listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.steps.map((step) => step.name)).toEqual([...TO_USDC_STEPS, 'Convert']);
    expect(job.steps.at(-1)).toMatchObject({ name: 'Convert', planned: 50 });
    expect(job.leftUsd).toBe(10);
  });

  it('loop shrink under 1 adds no round and keeps the 0.5 as left', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, 30)] }, {
      getCrossexAccount: seq(account({ marginBalance: 29.5, gate: 200 })),
      createCrossexTransfer: seq(tx('x1')),
      listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.steps).toHaveLength(3);
    expect(job.leftUsd).toBe(0.5);
    expect(h.transfers()[0]).toMatchObject({ amount: '29.5', from: 'CROSSEX_GATE', to: 'SPOT' });
  });

  it('mix shrink under 1 leaves Convert alone', async () => {
    const h = harness(fakeClock(), { route: 'mix', steps: [round(1, 30), convert(50)] }, {
      getCrossexAccount: seq(account({ marginBalance: 29.5, gate: 200 })),
      createCrossexTransfer: seq(tx('x1')),
      listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
    });

    await h.run();

    expect(h.jobs.read()!.steps.at(-1)).toMatchObject({ name: 'Convert', planned: 50 });
    expect(h.transfers()[0].amount).toBe('29.5');
  });

  it('a shrink rewrites the round figures, leaves round 2 as planned and keeps 10 as left', async () => {
    const steps: Planned[] = [
      { round: 1, kind: 'round', buy: 0, move: 30, arrives: 29.95, borrowLeft: 40, seconds: 130 },
      { round: 2, kind: 'round', buy: 0, move: 30, arrives: 29.95, borrowLeft: 10, seconds: 130 },
    ];
    const h = harness(fakeClock(), { route: 'loop', steps }, {
      getCrossexAccount: seq(account({ marginBalance: 20, gate: 200 })),
      createCrossexTransfer: seq(tx('x1')),
      listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
    });

    await h.run();

    const job = h.jobs.read()!;
    const figures = job.steps.map(({ name, round: r, planned, arrives, borrowLeft }) => ({ name, round: r, planned, arrives, borrowLeft }));
    expect(figures).toEqual([
      { name: 'Buy USDC', round: 1, planned: 0, arrives: null, borrowLeft: null },
      { name: 'To spot', round: 1, planned: 20, arrives: null, borrowLeft: null },
      { name: 'To Hyperliquid', round: 1, planned: 20, arrives: 19.95, borrowLeft: null },
      { name: 'Buy USDC', round: 2, planned: 0, arrives: null, borrowLeft: null },
      { name: 'To spot', round: 2, planned: 30, arrives: null, borrowLeft: null },
      { name: 'To Hyperliquid', round: 2, planned: 30, arrives: 29.95, borrowLeft: null },
    ]);
    expect(job.leftUsd).toBe(10);
  });

  it('a shrink toward USDT sets what arrives after the 1 USDC fee, adds no Convert and keeps 10 as left', async () => {
    const h = harness(fakeClock(), { direction: 'toUsdt', route: 'loop', steps: [round(1, 30)] }, {
      getCrossexAccount: seq(account({ marginBalance: 20, hyperliquid: 200 })),
      createCrossexTransfer: seq(tx('x1')),
      listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
    });

    await h.run();

    const job = h.jobs.read()!;
    const figures = job.steps.map(({ name, round: r, planned, borrowLeft }) => ({ name, round: r, planned, borrowLeft }));
    expect(figures).toEqual([
      { name: 'From Hyperliquid', round: 1, planned: 20, borrowLeft: null },
      { name: 'To Gate', round: 1, planned: 19, borrowLeft: null },
      { name: 'Sell USDC', round: 1, planned: 19, borrowLeft: null },
    ]);
    expect(job.leftUsd).toBe(10);
    expect(h.transfers()[0]).toMatchObject({ amount: '20', from: 'CROSSEX_HYPERLIQUID', to: 'SPOT' });
  });

  it('a move that would open a borrow shrinks at the fresh check, adds no Convert and keeps 3.86 as left', async () => {
    const h = harness(fakeClock(), { direction: 'toUsdt', route: 'loop', steps: [round(1, 30)] }, {
      getCrossexAccount: seq(account({ marginBalance: 32, hyperliquid: 30, hyperliquidEquity: 0 })),
      createCrossexTransfer: seq(tx('x1')),
      listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
    });

    await h.run();

    expect(h.transfers()).toHaveLength(1);
    expect(h.transfers()[0]).toMatchObject({ amount: '26.14', from: 'CROSSEX_HYPERLIQUID', to: 'SPOT' });
    expect(h.jobs.read()!.steps.map((step) => step.name)).toEqual(['From Hyperliquid', 'To Gate', 'Sell USDC']);
    expect(h.jobs.read()!.leftUsd).toBe(3.86);
  });

  it('loop stops under 11', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, 30), round(2, 30)] }, {
      getCrossexAccount: seq(account({ marginBalance: 8, gate: 200 })),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('halted');
    expect(job.haltReason).toBe('Not enough free margin for the next round.');
    expect(job.stepIndex).toBe(0);
    expect(h.onHalt).toHaveBeenCalledTimes(1);
  });

  it('a loop round short of cash halts with the cash text', async () => {
    const h = harness(fakeClock(), { direction: 'toUsdt', route: 'loop', steps: [round(1, 30)] }, {
      getCrossexAccount: seq(account({ hyperliquid: 5 })),
      createCrossexTransfer: seq(tx('x1')),
    });

    await h.run();

    expect(h.jobs.read()).toMatchObject({ status: 'halted', stepIndex: 0, haltReason: 'Not enough cash for an 11 USDC round.' });
    expect(h.count('createCrossexTransfer')).toBe(0);
  });

  it('mix under 11 drops the remaining rounds', async () => {
    const h = harness(fakeClock(), { route: 'mix', steps: [round(1, 30), round(2, 40), convert(50)] }, {
      getCrossexAccount: seq(account({ marginBalance: 8, gate: 0 })),
      createCrossexConvertQuote: seq(quote('q1', '49.9')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.steps.map((s) => s.name)).toEqual(['Convert']);
    expect(job.status).toBe('done');
    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.count('createCrossexTransfer')).toBe(0);
  });

  it('mix under 11 converts only the planned 50 and keeps both dropped rounds, 70, as left', async () => {
    const h = harness(fakeClock(), { route: 'mix', steps: [round(1, 30), round(2, 40), convert(50)] }, {
      getCrossexAccount: seq(account({ marginBalance: 8, gate: 0 })),
      createCrossexConvertQuote: seq(quote('q1', '49.9')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', leftUsd: 70 });
    expect(job.steps).toHaveLength(1);
    expect(job.steps[0]).toMatchObject({ name: 'Convert', planned: 50, status: 'done' });
    expect(h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest.fromAmount)).toEqual(['50']);
  });

  it('sent step skips the fit check', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      { route: 'loop', steps: [round(1, 24.51)] },
      {
        getCrossexAccount: seq(account({ marginBalance: 0 })),
        createCrossexTransfer: seq(tx('x2')),
        listCrossexTransfers: seq(
          rows(row('x1', 'SUCCESS', { actualReceive: '24.51' })),
          rows(row('x2', 'SUCCESS', { actualReceive: '24.46' })),
        ),
      },
      (job) => {
        doneStep(job, 0, { venueId: 'o1', qty: 0, at: clock.now() });
        Object.assign(job.steps[1], { text: tagFor(job.id, 1), venueId: 'x1', status: 'running', startedAt: clock.now() });
        job.stepIndex = 1;
        job.fundsAt = 'GATE';
      },
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.steps[1]).toMatchObject({ venueId: 'x1', qty: 24.51, status: 'done' });
    expect(h.count('getCrossexAccount')).toBe(0);
    expect(h.transfers()).toHaveLength(1);
  });

  it('buy under 11 sends no Hyperliquid transfer', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, 11, 11)] }, {
      getCrossexAccount: seq(account({ gate: 0 }), account({ gate: 10.98 })),
      createCrossexOrder: seq(created('o1')),
      getCrossexOrder: seq(order('FILLED', '10.98')),
      createCrossexTransfer: seq(tx('x1')),
    });

    await h.run();

    expect(h.jobs.read()!.steps[0]).toMatchObject({ status: 'done', qty: 10.98 });
    expect(h.count('createCrossexTransfer')).toBe(0);
  });

  it('halt text for a short buy', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, 11, 11)] }, {
      getCrossexAccount: seq(account({ gate: 0 }), account({ gate: 10.98 })),
      createCrossexOrder: seq(created('o1')),
      getCrossexOrder: seq(order('FILLED', '10.98')),
    });

    await h.run();

    expect(h.jobs.read()).toMatchObject({ status: 'halted', stepIndex: 1, haltReason: 'The USDC buy filled under 11 USDC.' });
  });

  it('a buy that lands a cent short sends what landed and adds no round', async () => {
    const h = harness(fakeClock(), oneRound, happyLoop());

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.steps).toHaveLength(3);
    expect(job.steps.map((s) => s.planned)).toEqual([12, 11.99, 11.99]);
  });
});

describe('runJob Gate bucket', () => {
  it('Gate bucket first no buy', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: accountALoop }, {
      getCrossexAccount: seq(accountA),
      createCrossexOrder: seq(created('o1')),
      createCrossexTransfer: seq(tx('x1')),
      listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
    });

    await h.run();

    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.jobs.read()!.steps[0]).toMatchObject({ name: 'Buy USDC', status: 'done', qty: 0, venueId: null, text: null });
    expect(h.jobs.read()!.steps[0].doneAt).toBeTypeOf('number');
  });

  it('buy meets the quote minimum', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, 11, 2)] }, {
      getCrossexAccount: seq(account({ gate: 9 }), account({ gate: 11.99 })),
      createCrossexOrder: seq(created('o1')),
      getCrossexOrder: seq(order('FILLED', '2.99')),
      createCrossexTransfer: seq(tx('x1')),
      listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
    });

    await h.run();

    expect(h.sent('createCrossexOrder')[0].crossexOrderRequest).toEqual({
      symbol: 'GATE_SPOT_USDC_USDT',
      side: 'BUY',
      type: 'MARKET',
      quoteQty: '3',
      text: tagFor(h.job.id, 1),
    });
    expect(h.transfers()[0].amount).toBe('11');
  });

  it('buy covers the round at the ask', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, 11, 11)] }, {
      getCrossexAccount: seq(account({ gate: 0 })),
      createCrossexOrder: seq(created('o1')),
      getCrossexOrder: seq(order('REJECT', '0')),
    });

    await h.run();

    expect(h.sent('createCrossexOrder')[0].crossexOrderRequest.quoteQty).toBe('11.01');
    expect(h.calls.listTickers[0]).toEqual({ currencyPair: 'USDC_USDT' });
  });

  it('buy uses the rest when the ask is missing', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, 11, 11)] }, {
      getCrossexAccount: seq(account({ gate: 0 })),
      listTickers: seq({ body: [] }),
      createCrossexOrder: seq(created('o1')),
      getCrossexOrder: seq(order('REJECT', '0')),
    });

    await h.run();

    expect(h.sent('createCrossexOrder')[0].crossexOrderRequest.quoteQty).toBe('11');
  });

  it('sells the Gate bucket the plan showed before Convert', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      { route: 'mix', steps: [round(1, 30), convert(50)] },
      {
        getCrossexAccount: seq(account({ gate: 20.93 }), account({ gate: 20.93 }), account({ gate: 0, usdt: 1_020.92 })),
        createCrossexOrder: seq(created('o5')),
        getCrossexOrder: seq(order('FILLED', '20.93', 'o5', { executedAmount: '20.92' })),
        createCrossexConvertQuote: seq(quote('q1', '49.9')),
        createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
      },
      (job) => {
        atConvert(job, clock.now());
        job.idleSaleUsd = 20.93;
      },
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(h.sent('createCrossexOrder')[0].crossexOrderRequest).toEqual({
      symbol: 'GATE_SPOT_USDC_USDT',
      side: 'SELL',
      type: 'MARKET',
      qty: '20.93',
      text: tagFor(job.id, 3),
    });
    expect(h.sequence.indexOf('createCrossexOrder')).toBeLessThan(h.sequence.indexOf('createCrossexConvertQuote'));
    expect(job.steps.slice(3).map(({ name, round: r, planned, qty }) => ({ name, round: r, planned, qty }))).toEqual([
      { name: 'Sell USDC', round: null, planned: 20.93, qty: 20.92 },
      { name: 'Convert', round: null, planned: 50, qty: 49.9 },
    ]);
    expect(h.calls.listTickers[0]).toEqual({ currencyPair: 'USDC_USDT' });
  });

  it('no sell under the quote minimum', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      { route: 'mix', steps: [round(1, 30), convert(50)] },
      {
        getCrossexAccount: seq(account({ gate: 2.5 })),
        createCrossexOrder: seq(created('o5')),
        createCrossexConvertQuote: seq(quote('q1', '49.9')),
        createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
      },
      (job) => atConvert(job, clock.now()),
    );

    await h.run();

    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.count('createCrossexConvertQuote')).toBe(1);
    expect(h.jobs.read()!.steps.map((s) => s.name)).toEqual(['Buy USDC', 'To spot', 'To Hyperliquid', 'Convert']);
  });

  it('never reads the bid for Gate bucket dust under 1', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      { route: 'mix', steps: [round(1, 30), convert(50)] },
      {
        getCrossexAccount: seq(account({ gate: 0.29 })),
        createCrossexConvertQuote: seq(quote('q1', '49.9')),
        createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
      },
      (job) => atConvert(job, clock.now()),
    );

    await h.run();

    expect(h.jobs.read()!.status).toBe('done');
    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.count('listTickers')).toBe(1);
    expect(h.sequence.indexOf('listTickers')).toBe(h.sequence.indexOf('createCrossexConvertQuote') - 1);
  });

  it('sells the Gate bucket the plan showed before Convert toward USDT', async () => {
    const h = harness(fakeClock(), { direction: 'toUsdt', route: 'convert', steps: [convert(50)] }, {
      getCrossexAccount: seq(
        account({ gate: 20.93, hyperliquid: 60 }),
        account({ gate: 20.93, hyperliquid: 60 }),
        account({ gate: 0, hyperliquid: 60 }),
      ),
      createCrossexOrder: seq(created('o5')),
      getCrossexOrder: seq(order('FILLED', '20.93', 'o5', { executedAmount: '20.92' })),
      createCrossexConvertQuote: seq(quote('q1', '49.9')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    }, (job) => {
      job.idleSaleUsd = 20.93;
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
    expect(job.steps.map(({ name, round: r, planned, qty }) => ({ name, round: r, planned, qty }))).toEqual([
      { name: 'Sell USDC', round: null, planned: 20.93, qty: 20.92 },
      { name: 'Convert', round: null, planned: 50, qty: 49.9 },
    ]);
    expect(h.sent('createCrossexOrder')[0].crossexOrderRequest).toMatchObject({ side: 'SELL', qty: '20.93' });
    expect(h.sent('createCrossexConvertQuote')[0].crossexConvertQuoteRequest).toMatchObject({ fromCoin: 'USDC', fromAmount: '50' });
    expect(h.sequence.indexOf('createCrossexOrder')).toBeLessThan(h.sequence.indexOf('createCrossexConvertQuote'));
  });

  it.each([
    [0, 0.11],
    [null, null],
  ])('a Convert move that starts at cost %s ends at %s: the Sell spread plus what the quote gave less', async (start, want) => {
    const h = harness(fakeClock(), { direction: 'toUsdt', route: 'convert', steps: [convert(50)] }, {
      getCrossexAccount: seq(
        account({ gate: 20.93, hyperliquid: 60 }),
        account({ gate: 20.93, hyperliquid: 60 }),
        account({ gate: 0, hyperliquid: 60 }),
      ),
      createCrossexOrder: seq(created('o5')),
      getCrossexOrder: seq(order('FILLED', '20.93', 'o5', { executedAmount: '20.92' })),
      createCrossexConvertQuote: seq(quote('q1', '49.9')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    }, (job) => {
      job.idleSaleUsd = 20.93;
      job.totalCostUsd = start;
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    if (want === null) expect(job.totalCostUsd).toBeNull();
    else expect(job.totalCostUsd).toBeCloseTo(want, 6);
  });

  it('a round Sell USDC sells the whole Gate bucket', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      { direction: 'toUsdt', route: 'loop', steps: [round(1, 20)] },
      {
        getCrossexAccount: seq(account({ gate: 24.87 }), account({ gate: 0 })),
        createCrossexOrder: seq(created('o3')),
        getCrossexOrder: seq(order('FILLED', '24.87', 'o3', { executedAmount: '24.86' })),
      },
      (job) => {
        doneStep(job, 0, { venueId: 'x1', qty: 20, at: clock.now() });
        doneStep(job, 1, { venueId: 'x2', qty: 19, at: clock.now() });
        job.stepIndex = 2;
        job.fundsAt = 'GATE';
      },
    );

    await h.run();

    expect(h.sent('createCrossexOrder')).toHaveLength(1);
    expect(h.sent('createCrossexOrder')[0].crossexOrderRequest).toMatchObject({ side: 'SELL', qty: '24.87' });
    expect(h.jobs.read()).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
  });

  it('a Sell USDC inserted after dropped rounds gets a tag no earlier step had', async () => {
    const clock = fakeClock();
    const earlier: string[] = [];
    const h = harness(
      clock,
      { route: 'mix', steps: [round(1, 30), round(2, 30), convert(50)] },
      {
        getCrossexAccount: seq(account({ marginBalance: 8, gate: 20.93 })),
        createCrossexOrder: seq(created('o5')),
        getCrossexOrder: seq(order('REJECT', '0', 'o5')),
      },
      (job) => {
        for (const index of [0, 1, 2]) doneStep(job, index, { venueId: `v${index}`, qty: 30, at: clock.now() });
        job.tagCount = 3;
        earlier.push(...job.steps.slice(0, 3).map((step) => step.text!), tagFor(job.id, 3));
        Object.assign(job.steps[3], { attempt: 1, status: 'running', startedAt: clock.now() });
        job.stepIndex = 3;
        job.fundsAt = 'GATE';
        job.idleSaleUsd = 20.93;
      },
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job.steps.map((step) => step.name)).toEqual([...TO_USDC_STEPS, 'Sell USDC', 'Convert']);
    const tag = h.sent('createCrossexOrder')[0].crossexOrderRequest.text;
    expect(tag).toBe(tagFor(job.id, 4));
    expect(earlier).not.toContain(tag);
  });
});

describe('runJob Convert', () => {
  it('quote floor uses the step amount', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      { route: 'mix', steps: [round(1, 316.19), convert(7_521.59)] },
      {
        getCrossexAccount: seq(account({ usdt: 12_081.77, gate: 0 })),
        createCrossexConvertQuote: seq(quote('q1', '7506.55')),
        createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
      },
      (job) => atConvert(job, clock.now()),
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job.amount).toBeCloseTo(7_837.78, 2);
    expect(h.sent('createCrossexConvertQuote')[0].crossexConvertQuoteRequest.fromAmount).toBe('7521.59');
    expect(h.count('createCrossexConvertOrder')).toBe(1);
    expect(job.status).toBe('done');
  });

  it('halt on a poor quote', async () => {
    const below = String(quoteFloor(12, 'USDC', { ask: 1.0001, bid: 0.9999 }) - 0.01);
    const h = harness(fakeClock(), { route: 'convert', steps: [convert(12)] }, {
      getCrossexAccount: seq(account()),
      createCrossexConvertQuote: seq(quote('q1', below)),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('halted');
    expect(job.haltReason).toBe('Convert quote was more than 0.3% under the Gate spot price.');
    expect(job.steps[0].quoteId).toBeNull();
    expect(job.steps[0].venueId).toBeNull();
    expect(h.count('createCrossexConvertOrder')).toBe(0);
    expect(h.onHalt).toHaveBeenCalledTimes(1);
  });

  it('quotes, sends the order, and is done with one step', async () => {
    const h = harness(fakeClock(), { route: 'convert', steps: [convert(12)] }, {
      getCrossexAccount: seq(account()),
      createCrossexConvertQuote: seq(quote('q1', '11.976')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    });
    await h.cache.get('account', 60_000, async () => 'old');

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.steps).toHaveLength(1);
    expect(job.fundsAt).toBe('HYPERLIQUID');
    expect(job.steps[0]).toMatchObject({
      name: 'Convert',
      text: tagFor(job.id, 1),
      quoteId: 'q1',
      venueId: 'c1',
      qty: 11.976,
      status: 'done',
    });
    expect(h.sent('createCrossexConvertQuote')[0].crossexConvertQuoteRequest).toEqual({
      exchangeType: 'HYPERLIQUID',
      fromCoin: 'USDT',
      toCoin: 'USDC',
      fromAmount: '12',
    });
    expect(h.sent('createCrossexConvertOrder')[0].crossexConvertOrderRequest).toEqual({ quoteId: 'q1' });
    expect(h.count('getCrossexOrder')).toBe(0);
    const { value } = await h.cache.get('account', 60_000, async () => 'new');
    expect(value).toBe('new');
  });

  it('sends no more than the sending wallet cash, and floors the quote at what it sends', async () => {
    const h = harness(fakeClock(), { direction: 'toUsdt', route: 'convert', steps: [convert(50)] }, {
      getCrossexAccount: seq(account({ hyperliquid: 22.18 })),
      createCrossexConvertQuote: seq(quote('q1', '22.13')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    });

    await h.run();

    expect(h.sent('createCrossexConvertQuote')[0].crossexConvertQuoteRequest).toEqual({
      exchangeType: 'HYPERLIQUID',
      fromCoin: 'USDC',
      toCoin: 'USDT',
      fromAmount: '22.18',
    });
    expect(h.jobs.read()).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
  });

  it('holds the quote id on disk before the order call, so a lost response is found on Gate by that id and nothing is sent twice', async () => {
    const h = harness(fakeClock(), { route: 'convert', steps: [convert(12)] }, {
      getCrossexAccount: seq(account()),
      createCrossexConvertQuote: seq(quote('q1', '11.976')),
      createCrossexConvertOrder: seq(networkError, { body: { orderId: 'c9', text: 'q1' } }),
      getCrossexOrder: seq(order('FILLED', '12', 'c1', { executedAmount: '11.976' })),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.steps[0]).toMatchObject({ quoteId: 'q1', venueId: 'c1', qty: 11.976, status: 'done' });
    expect(h.count('createCrossexConvertOrder')).toBe(1);
    expect(h.count('createCrossexConvertQuote')).toBe(1);
    expect(h.calls.getCrossexOrder).toEqual(['q1', 'c1']);
    expect(job.steps[0].doneAt! - job.steps[0].startedAt!).toBe(POLL_MS);
  });

  it('a lost Convert order Gate does not list for 2 min halts with the not-listed text, and a resume that misses again re-quotes and sends once more', async () => {
    const clock = fakeClock();
    const h = harness(clock, { route: 'convert', steps: [convert(12)] }, {
      getCrossexAccount: seq(account()),
      createCrossexConvertQuote: seq(quote('q1', '11.976'), quote('q2', '11.97')),
      createCrossexConvertOrder: seq(networkError, { body: { orderId: 'c2', text: 'q2' } }),
      getCrossexOrder: seq(gateError(404, 'ORDER_NOT_FOUND', 'order not found')),
      listCrossexOpenOrders: seq({ body: [] }),
      listCrossexHistoryOrders: seq({ body: [convertRow('c0', 'q0', 'HYPERLIQUID_CONVERT_USDT_USDC', '5')] }),
    });

    await h.run();

    const halted = h.jobs.read()!;
    expect(halted).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.notListed });
    expect(halted.steps[0]).toMatchObject({ quoteId: 'q1', venueId: null, status: 'running' });
    expect(halted.steps[0]).not.toHaveProperty('sentAt');
    expect(h.count('createCrossexConvertQuote')).toBe(1);
    expect(h.count('createCrossexConvertOrder')).toBe(1);
    expect(h.calls.getCrossexOrder).toEqual(Array(LOOKUP_WINDOW_MS / LOOKUP_RETRY_MS + 1).fill('q1'));
    expect(h.onHalt).toHaveBeenCalledTimes(1);

    await resumeRun(h, clock);

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.steps[0]).toMatchObject({ quoteId: 'q2', venueId: 'c2', qty: 11.97, status: 'done' });
    expect(h.count('createCrossexConvertQuote')).toBe(2);
    expect(h.count('createCrossexConvertOrder')).toBe(2);
    expect(h.calls.getCrossexOrder).toEqual(Array(2 * (LOOKUP_WINDOW_MS / LOOKUP_RETRY_MS + 1)).fill('q1'));
    const history = { symbol: 'HYPERLIQUID_CONVERT_USDT_USDC', from: job.createdAt - 600_000, limit: 100, page: 1 };
    expect(h.calls.listCrossexHistoryOrders).toEqual([history, history]);
    expect(job.steps[0].doneAt! - job.steps[0].startedAt!).toBe(LOOKUP_WINDOW_MS);
  });

  it('a Convert Gate lists in its order history by quote id is adopted and never sent twice', async () => {
    const h = harness(fakeClock(), { route: 'convert', steps: [convert(12)] }, {
      getCrossexAccount: seq(account()),
      createCrossexConvertQuote: seq(quote('q1', '11.976'), quote('q2', '11.97')),
      createCrossexConvertOrder: seq(networkError, { body: { orderId: 'c2', text: 'q2' } }),
      getCrossexOrder: async (id: string) =>
        id === 'c1'
          ? order('FILLED', '12', 'c1', { executedAmount: '11.97' })
          : gateError(404, 'ORDER_NOT_FOUND', 'order not found')(),
      listCrossexOpenOrders: seq({ body: [] }),
      listCrossexHistoryOrders: seq({
        body: [
          convertRow('c0', 'q0', 'HYPERLIQUID_CONVERT_USDT_USDC', '5'),
          convertRow('c1', 'q1', 'HYPERLIQUID_CONVERT_USDT_USDC', '11.97'),
        ],
      }),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'HYPERLIQUID' });
    expect(job.steps[0]).toMatchObject({ quoteId: 'q1', venueId: 'c1', qty: 11.97, status: 'done' });
    expect(h.count('createCrossexConvertQuote')).toBe(1);
    expect(h.count('createCrossexConvertOrder')).toBe(1);
  });

  it('a Convert halts and sends nothing when the order history cannot be read', async () => {
    const h = harness(fakeClock(), { direction: 'toUsdt', route: 'convert', steps: [convert(20)] }, {
      getCrossexAccount: seq(account({ hyperliquid: 60 })),
      createCrossexConvertQuote: seq(quote('q1', '19.96'), quote('q2', '19.95')),
      createCrossexConvertOrder: seq(networkError, { body: { orderId: 'c2', text: 'q2' } }),
      getCrossexOrder: seq(gateError(404, 'ORDER_NOT_FOUND', 'order not found')),
      listCrossexOpenOrders: seq({ body: [] }),
      listCrossexHistoryOrders: async (arg: { symbol: string }) => {
        if (arg.symbol === 'HYPERLIQUID_CONVERT_USDC_USDT') return networkError();
        return { body: [] };
      },
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.unconfirmed });
    expect(job.steps[0]).toMatchObject({ quoteId: 'q1', venueId: null });
    expect(h.count('createCrossexConvertQuote')).toBe(1);
    expect(h.count('createCrossexConvertOrder')).toBe(1);
    expect(h.sent('listCrossexHistoryOrders').map((arg) => arg.symbol)).toEqual(['HYPERLIQUID_CONVERT_USDC_USDT']);
  });

  it('a refused Convert order clears its quote id and quoted amount, so a resume quotes again', async () => {
    const h = harness(fakeClock(), { route: 'convert', steps: [convert(12)] }, {
      getCrossexAccount: seq(account()),
      createCrossexConvertQuote: seq(quote('q1', '11.976'), quote('q2', '11.97')),
      createCrossexConvertOrder: seq(gateError(400, 'CONVERT_QUOTE_EXPIRED', 'quote expired'), {
        body: { orderId: 'c2', text: 'q2' },
      }),
    });

    await h.run();

    const halted = h.jobs.read()!;
    expect(halted).toMatchObject({ status: 'halted', haltReason: 'Quote expired.' });
    expect(halted.steps[0]).toMatchObject({ quoteId: null, qty: null });

    halted.status = 'running';
    halted.haltReason = null;
    h.jobs.write(halted);
    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.steps[0]).toMatchObject({ quoteId: 'q2', venueId: 'c2', qty: 11.97, status: 'done' });
    expect(h.count('getCrossexOrder')).toBe(0);
    expect(h.count('createCrossexConvertOrder')).toBe(2);
  });

  it('a rate-limited Convert quote halts with the daily quote text and sends no order, and a resume quotes again', async () => {
    const h = harness(fakeClock(), { route: 'convert', steps: [convert(12)] }, {
      getCrossexAccount: seq(account()),
      createCrossexConvertQuote: seq(gateError(429, 'TOO_MANY_REQUESTS', 'Too Many Requests'), quote('q2', '11.97')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c2', text: 'q2' } }),
    });

    await h.run();

    const halted = h.jobs.read()!;
    expect(halted).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.quotesUsed });
    expect(halted.haltReason).toBe(
      "Gate allows 100 Convert quotes a day, and this account has used them. Nothing was sent. Press Resume later. Gate's count clears within 24 hours.",
    );
    expect(halted.steps[0]).toMatchObject({ quoteId: null, venueId: null, qty: null });
    expect(halted.steps[0]).not.toHaveProperty('sentAt');
    expect(h.count('createCrossexConvertQuote')).toBe(1);
    expect(h.count('createCrossexConvertOrder')).toBe(0);
    expect(h.onHalt).toHaveBeenCalledTimes(1);

    halted.status = 'running';
    halted.haltReason = null;
    h.jobs.write(halted);
    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.steps[0]).toMatchObject({ quoteId: 'q2', venueId: 'c2', qty: 11.97, status: 'done' });
    expect(h.count('getCrossexOrder')).toBe(0);
    expect(h.count('createCrossexConvertQuote')).toBe(2);
    expect(h.count('createCrossexConvertOrder')).toBe(1);
  });
});

describe('runJob paces Convert quotes', () => {
  const pacedConvert = (plan: PlanInput, account_: unknown) => {
    const clock = fakeClock();
    const quotedAt: number[] = [];
    const quotes = quotesAt((from) => floorCents(from * 0.998));
    let orders = 0;
    const h = harness(clock, plan, {
      getCrossexAccount: seq(account_),
      createCrossexConvertQuote: async (arg: RequestOf<'createCrossexConvertQuote'>) => {
        quotedAt.push(clock.now());
        return quotes(arg as never);
      },
      createCrossexConvertOrder: async () => {
        orders += 1;
        return { body: { orderId: `c${orders}`, text: `q${orders}` } };
      },
    });
    return { ...h, start: clock.now(), quotedAt };
  };

  const expectPaced = (quotedAt: number[]): void => {
    quotedAt.slice(1).forEach((at, index) => expect(at - quotedAt[index]).toBeGreaterThanOrEqual(CONVERT_GAP_MS));
    for (const at of quotedAt) expect(quotedAt.filter((other) => other >= at && other < at + 10_000).length).toBeLessThanOrEqual(5);
  };

  it.each(RUNGS)('a Convert of %d USDT asks for its first quote at once and each later part at least 2 s after the one before', async (amount) => {
    const h = pacedConvert({ route: 'convert', steps: [convert(amount)] }, account({ ...WHALE, usdt: 2 * amount }));

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'HYPERLIQUID' });
    expect(h.quotedAt).toHaveLength(chunkCount(amount));
    expect(h.quotedAt[0] - h.start).toBeLessThan(CONVERT_GAP_MS);
    expectPaced(h.quotedAt);
    expect(h.count('createCrossexConvertOrder')).toBe(chunkCount(amount));
  });

  it.each(RUNGS)('a Convert of %d USDC from Hyperliquid to Lighter paces each half, and each half still sends what the one before returned', async (amount) => {
    const h = pacedConvert(
      { route: 'convert', steps: [between('HYPERLIQUID', 'LIGHTER', convert(amount))] },
      account({ ...WHALE, hyperliquid: 2 * amount }),
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'LIGHTER' });
    expect(h.quotedAt).toHaveLength(job.steps.length);
    expect(h.quotedAt[0] - h.start).toBeLessThan(CONVERT_GAP_MS);
    expectPaced(h.quotedAt);
    job.steps.forEach((step, index) => {
      if (step.name !== 'Convert to USDC') return;
      expect(Number(h.sent('createCrossexConvertQuote')[index].crossexConvertQuoteRequest.fromAmount)).toBeLessThanOrEqual(job.steps[index - 1].qty!);
    });
  });
});

describe('runJob transfers', () => {
  it('no actualReceive takes off the fee', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      { direction: 'toUsdt', route: 'loop', steps: [round(1, 11)] },
      {
        getCrossexAccount: seq(account()),
        createCrossexTransfer: seq(tx('x2')),
        listCrossexTransfers: seq(rows(row('x1', 'SUCCESS', { amount: '11' })), rows(row('x2', 'FAILED'))),
      },
      (job) => {
        Object.assign(job.steps[0], { text: tagFor(job.id, 0), venueId: 'x1', status: 'running', startedAt: clock.now() });
      },
    );

    await h.run();

    expect(h.jobs.read()!.steps[0]).toMatchObject({ name: 'From Hyperliquid', status: 'done', qty: 10 });
    expect(h.transfers()[0]).toMatchObject({ amount: '10', from: 'SPOT', to: 'CROSSEX_GATE' });
  });

  it('numeric id matches', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      oneRound,
      { listCrossexTransfers: seq({ body: [{ id: 123, status: 'SUCCESS', amount: '11.99', actualReceive: '11.94' }] }) },
      (job) => resumeAtLastTransfer(job, clock.now(), { venueId: '123' }),
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job.steps[2]).toMatchObject({ status: 'done', venueId: '123', qty: 11.94 });
    expect(job.status).toBe('done');
  });

  it('lookups run for 2 min', async () => {
    const clock = fakeClock();
    let sentAt = -1;
    const lookups: number[] = [];
    const h = harness(clock, { route: 'loop', steps: [round(1, 12)] }, {
      getCrossexAccount: seq(account({ gate: 200 })),
      createCrossexTransfer: async (arg: { crossexTransferRequest: { to: string } }) => {
        if (arg.crossexTransferRequest.to === 'SPOT') {
          sentAt = clock.now();
          return networkError();
        }
        return tx('x2');
      },
      listCrossexTransfers: async () => {
        lookups.push(clock.now());
        if (sentAt < 0 || clock.now() - sentAt < 60_000) return rows();
        return rows(
          row('x1', 'SUCCESS', { text: tagFor((1_000_000).toString(36), 1), actualReceive: '12' }),
          row('x2', 'SUCCESS', { actualReceive: '11.95' }),
        );
      },
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.steps[1]).toMatchObject({ venueId: 'x1', qty: 12 });
    expect(h.transfers().filter((t) => t.text === tagFor(job.id, 1))).toHaveLength(1);
    const adoptedAt = lookups.findIndex((at) => at - sentAt >= 60_000);
    expect(lookups[adoptedAt] - sentAt).toBeGreaterThanOrEqual(60_000);
    expect(lookups[adoptedAt] - lookups[0]).toBeLessThan(LOOKUP_WINDOW_MS);
    expect(lookups[1] - lookups[0]).toBe(LOOKUP_RETRY_MS);
  });

  it('runs to done with three venue ids and the qty chain 12 → 11.99 → 11.99 → 11.94', async () => {
    const h = harness(fakeClock(), oneRound, happyLoop());
    await h.cache.get('account', 60_000, async () => 'old');

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.haltReason).toBeNull();
    expect(job.stepIndex).toBe(2);
    expect(job.fundsAt).toBe('HYPERLIQUID');
    expect(job.steps.map((s) => s.venueId)).toEqual(['o1', 'x1', 'x2']);
    expect(job.steps.map((s) => s.qty)).toEqual([11.99, 11.99, 11.94]);
    expect(job.steps.map((s) => s.status)).toEqual(['done', 'done', 'done']);
    expect(h.sent('createCrossexOrder')[0].crossexOrderRequest).toEqual({
      symbol: 'GATE_SPOT_USDC_USDT',
      side: 'BUY',
      type: 'MARKET',
      quoteQty: '12.01',
      text: tagFor(job.id, 1),
    });
    expect(h.transfers()).toEqual([
      { coin: 'USDC', amount: '11.99', from: 'CROSSEX_GATE', to: 'SPOT', text: tagFor(job.id, 2) },
      { coin: 'USDC', amount: '11.99', from: 'SPOT', to: 'CROSSEX_HYPERLIQUID', text: tagFor(job.id, 3) },
    ]);
    expect(h.calls.listCrossexTransfers[0]).toEqual({ coin: 'USDC', limit: 100 });
    expect(h.onHalt).not.toHaveBeenCalled();

    const onDisk = JSON.parse(fs.readFileSync(path.join(h.dir, 'rebalance.json'), 'utf8')) as Job;
    expect(onDisk.status).toBe('done');
    expect(onDisk.steps.map((s) => s.venueId)).toEqual(['o1', 'x1', 'x2']);

    const { value } = await h.cache.get('account', 60_000, async () => 'new');
    expect(value).toBe('new');
  });

  it('halts on a transfer SUCCESS that received nothing', async () => {
    const h = harness(fakeClock(), oneRound, {
      ...happyLoop(),
      listCrossexTransfers: seq(rows(row('x1', 'SUCCESS', { amount: '0' }))),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('halted');
    expect(job.haltReason).toBe('Gate shows this transfer as done, but nothing arrived. Check your Gate wallets.');
    expect(job.fundsAt).toBe('GATE');
    expect(job.steps[1].venueId).toBe('x1');
  });

  it('halts on a CANCELLED transfer and clears its ids for a fresh send', async () => {
    const h = harness(fakeClock(), oneRound, {
      ...happyLoop(),
      listCrossexTransfers: seq(rows(row('x1', 'CANCELLED'))),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('halted');
    expect(job.haltReason).toBe('Transfer failed.');
    expect(job.steps[1].venueId).toBeNull();
    expect(job.steps[1].text).toBeNull();
    expect(job.steps[1]).not.toHaveProperty('sentAt');
  });

  it('adopts a transfer by tag on the next pass when the send response has no txId', async () => {
    const id = (1_000_000).toString(36);
    const x1 = row('x1', 'SUCCESS', { actualReceive: '11.99', text: tagFor(id, 2) });
    const h = harness(fakeClock(), oneRound, {
      ...happyLoop(),
      createCrossexTransfer: seq({ body: { text: 't' } }, tx('x2')),
      listCrossexTransfers: seq(rows(x1), rows(x1), rows(x1, row('x2', 'SUCCESS', { actualReceive: '11.94' }))),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.id).toBe(id);
    expect(job.status).toBe('done');
    expect(job.steps.map((s) => s.venueId)).toEqual(['o1', 'x1', 'x2']);
    expect(h.count('createCrossexTransfer')).toBe(2);
  });

  it('halts on a FAILED transfer with its reason and fundsAt GATE, and a resume sends one new transfer', async () => {
    const h = harness(fakeClock(), oneRound, {
      ...happyLoop(),
      createCrossexTransfer: seq(tx('x1'), tx('x2'), tx('x3')),
      listCrossexTransfers: seq(
        rows(row('x1', 'FAILED', { failReason: 'insufficient balance' })),
        rows(row('x2', 'SUCCESS', { actualReceive: '11.99' })),
        rows(row('x3', 'SUCCESS', { actualReceive: '11.94' })),
      ),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('halted');
    expect(job.haltReason).toBe('Transfer failed: insufficient balance.');
    expect(job.fundsAt).toBe('GATE');
    expect(job.stepIndex).toBe(1);
    expect(job.steps[0].status).toBe('done');
    expect(job.steps[1].venueId).toBeNull();
    expect(job.steps[1].text).toBeNull();
    expect(h.count('createCrossexTransfer')).toBe(1);
    expect(h.onHalt).toHaveBeenCalledTimes(1);

    job.status = 'running';
    job.haltReason = null;
    h.jobs.write(job);
    await h.run();

    const resumed = h.jobs.read()!;
    expect(resumed.steps[1].attempt).toBe(1);
    expect(h.transfers()[1].text).toBe(tagFor(job.id, 3));
    expect(resumed.status).toBe('done');
    expect(resumed.steps.map((s) => s.venueId)).toEqual(['o1', 'x2', 'x3']);
    expect(h.count('createCrossexTransfer')).toBe(3);
  });

  it('a refused To spot halts with the margin text', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: accountALoop }, {
      getCrossexAccount: seq(accountA),
      createCrossexTransfer: seq(
        gateError(422, 'TRANSFER_AMOUNT_INSUFFICIENT', 'Insufficient transferAvailable, transferAvailable: 25.08'),
      ),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', stepIndex: 1, fundsAt: 'GATE' });
    expect(job.haltReason).toBe('Gate refused the move: free margin or wallet cash is too low.');
    expect(h.count('createCrossexTransfer')).toBe(1);
  });

  it('a spot step refused for spot balance names what Gate spot has', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      oneRound,
      {
        createCrossexTransfer: seq(
          gateError(422, 'TRANSFER_AMOUNT_INSUFFICIENT', 'Insufficient transferAvailable, transferAvailable: 12.5'),
        ),
      },
      (job) => {
        doneStep(job, 0, { venueId: 'o1', qty: 13, at: clock.now() });
        doneStep(job, 1, { venueId: 'x1', qty: 13, at: clock.now() });
        job.stepIndex = 2;
        job.fundsAt = 'SPOT';
      },
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', stepIndex: 2, fundsAt: 'SPOT' });
    expect(job.steps[2].name).toBe('To Hyperliquid');
    expect(job.haltReason).toBe('Gate spot has only 12.50 USDC.');
    expect(h.transfers()).toEqual([
      { coin: 'USDC', amount: '13', from: 'SPOT', to: 'CROSSEX_HYPERLIQUID', text: tagFor(job.id, 2) },
    ]);
  });

  it('a transfer that rounds to 0 sends nothing and halts', async () => {
    const clock = fakeClock();
    const h = harness(clock, oneRound, happyLoop(), (job) => {
      doneStep(job, 0, { venueId: 'o1', qty: 11.99, at: clock.now() });
      doneStep(job, 1, { venueId: 'x1', qty: 0.000004, at: clock.now() });
      job.stepIndex = 2;
      job.fundsAt = 'SPOT';
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', stepIndex: 2, haltReason: HALT_TEXT.cashTooLow });
    expect(job.steps[2].text).toBeNull();
    expect(h.count('createCrossexTransfer')).toBe(0);
  });
});

describe('runJob halts', () => {
  it('calls onHalt once, after the halted job is on disk', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, 30)] }, {
      getCrossexAccount: seq(account({ marginBalance: 8, gate: 200 })),
    });
    const seen: unknown[] = [];
    h.onHalt.mockImplementation((job: Job) => {
      const onDisk = JSON.parse(fs.readFileSync(path.join(h.dir, 'rebalance.json'), 'utf8')) as Job;
      seen.push({ status: job.status, onDisk: onDisk.status, reason: onDisk.haltReason });
    });

    await h.run();

    expect(seen).toEqual([{ status: 'halted', onDisk: 'halted', reason: HALT_TEXT.marginTooLow }]);
  });

  it('halts when the order ends terminal with nothing filled', async () => {
    const h = harness(fakeClock(), oneRound, { ...happyLoop(), getCrossexOrder: seq(order('REJECT', '0')) });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('halted');
    expect(job.haltReason).toBe('Gate closed the order with nothing filled. Nothing moved. Press Resume to try again.');
    expect(job.fundsAt).toBe('CROSSEX');
    expect(job.stepIndex).toBe(0);
    expect(job.steps[0].venueId).toBeNull();
    expect(job.steps[0].text).toBeNull();
    expect(job.steps[0].status).toBe('running');
    expect(job.steps[0]).not.toHaveProperty('cashBefore');
    expect(h.count('createCrossexTransfer')).toBe(0);
    expect(h.onHalt).toHaveBeenCalledWith(expect.objectContaining({ id: job.id, status: 'halted' }));
  });

  it('subtracts a USDC fee from the executed qty', async () => {
    const h = harness(fakeClock(), oneRound, {
      ...happyLoop(),
      getCrossexAccount: seq(account({ gate: 0 }), account({ gate: 11.978 })),
      getCrossexOrder: seq(order('FILLED', '11.99', 'o1', { feeCoin: 'USDC', fee: '0.012' })),
      listCrossexTransfers: seq(
        rows(row('x1', 'SUCCESS', { actualReceive: '11.97' })),
        rows(row('x2', 'SUCCESS', { actualReceive: '11.92' })),
      ),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.steps[0].qty).toBe(11.978);
    expect(h.transfers()[0].amount).toBe('11.97');
  });

  it('a Move cash job costs what each step really lost: the Buy, its fee and the transfer fee', async () => {
    const h = harness(fakeClock(), oneRound, {
      ...happyLoop(),
      getCrossexAccount: seq(account({ gate: 0 }), account({ gate: 11.978 })),
      getCrossexOrder: seq(order('FILLED', '11.99', 'o1', { executedAmount: '12.0084', feeCoin: 'USDC', fee: '0.012' })),
      listCrossexTransfers: seq(
        rows(row('x1', 'SUCCESS', { amount: '11.97', actualReceive: '11.97' })),
        rows(row('x2', 'SUCCESS', { amount: '11.97', actualReceive: '11.92' })),
      ),
    });
    expect(h.job.totalCostUsd).toBe(0);

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.totalCostUsd).toBeCloseTo(nearestCents(12.0084 - 11.978) + 0.05, 2);
  });

  it('keeps a USDT fee out of the executed qty', async () => {
    const h = harness(fakeClock(), oneRound, {
      ...happyLoop(),
      getCrossexOrder: seq(order('FILLED', '11.99', 'o1', { feeCoin: 'USDT', fee: '0.012' })),
    });

    await h.run();

    expect(h.jobs.read()!.steps[0].qty).toBe(11.99);
  });

  it('keeps polling through an ACTIVE state and finishes on FILLED', async () => {
    const h = harness(fakeClock(), oneRound, {
      ...happyLoop(),
      getCrossexOrder: seq(order('ACTIVE', '0'), order('ACTIVE', '0'), order('FILLED', '11.99')),
    });

    await h.run();

    expect(h.jobs.read()!.status).toBe('done');
    expect(h.count('getCrossexOrder')).toBe(3);
  });

  it('treats a 404 on a poll as transient and finishes on the next FILLED', async () => {
    const h = harness(fakeClock(), oneRound, {
      ...happyLoop(),
      getCrossexOrder: seq(gateError(404, 'ORDER_NOT_FOUND', 'order not found'), order('FILLED', '11.99')),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.haltReason).toBeNull();
    expect(h.count('getCrossexOrder')).toBe(2);
  });

  it('halts on a step name it does not know before any venue call', async () => {
    const h = harness(fakeClock(), oneRound, happyLoop(), (job) => {
      job.steps[0].name = 'Bogus';
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('halted');
    expect(job.haltReason).toBe('unknown step Bogus');
    expect(h.count('getCrossexAccount')).toBe(0);
    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.count('createCrossexTransfer')).toBe(0);
  });

  it('halts with the timeout text after 600 s without a terminal state', async () => {
    const clock = fakeClock();
    const h = harness(clock, oneRound, { ...happyLoop(), getCrossexOrder: seq(order('OPEN', '0')) });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('halted');
    expect(job.haltReason).toBe('Gate took too long on this step. Press Resume to check again.');
    expect(job.fundsAt).toBe('CROSSEX');
    expect(job.steps[0].venueId).toBe('o1');
    expect(job.steps[0].text).toBe(tagFor(job.id, 1));
    expect(clock.now() - job.steps[0].startedAt!).toBe(STEP_TIMEOUT_MS + POLL_MS);
    expect(h.count('getCrossexOrder')).toBe(STEP_TIMEOUT_MS / POLL_MS + 1);
    expect(h.count('createCrossexOrder')).toBe(1);
  });

  it('halts on a 4xx label at send with the message and the hint', async () => {
    const h = harness(fakeClock(), oneRound, {
      ...happyLoop(),
      createCrossexOrder: seq(gateError(401, 'INVALID_KEY', 'invalid key')),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('halted');
    expect(job.haltReason).toBe('Gate refused the API key. Check it in Settings.');
    expect(job.fundsAt).toBe('CROSSEX');
    expect(job.steps[0].text).toBe(tagFor(job.id, 1));
    expect(job.steps[0].venueId).toBeNull();
    expect(h.count('createCrossexOrder')).toBe(1);
    expect(h.count('getCrossexOrder')).toBe(0);
  });

  it('halts on a 4xx label without a hint with the message alone', async () => {
    const h = harness(fakeClock(), oneRound, {
      ...happyLoop(),
      createCrossexOrder: seq(gateError(400, 'TRADE_INVALID_QUOTE_ORDER_QTY', 'bad qty')),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('halted');
    expect(job.haltReason).toBe('Bad qty.');
    expect(h.count('createCrossexOrder')).toBe(1);
  });

  it('a rate-limited Buy USDC order halts with the rate-limit text, and a resume looks the tag up, then buys once', async () => {
    const clock = fakeClock();
    const h = harness(clock, oneRound, {
      ...happyLoop(),
      getCrossexAccount: seq(account({ gate: 0 }), account({ gate: 0 }), account({ gate: 11.99 })),
      createCrossexOrder: seq(gateError(429, 'TOO_MANY_REQUESTS', 'Too Many Requests'), created('o1')),
      getCrossexOrder: seq(
        gateError(404, 'ORDER_NOT_FOUND', 'order not found'),
        gateError(404, 'ORDER_NOT_FOUND', 'order not found'),
        gateError(404, 'ORDER_NOT_FOUND', 'order not found'),
        gateError(404, 'ORDER_NOT_FOUND', 'order not found'),
        gateError(404, 'ORDER_NOT_FOUND', 'order not found'),
        gateError(404, 'ORDER_NOT_FOUND', 'order not found'),
        gateError(404, 'ORDER_NOT_FOUND', 'order not found'),
        gateError(404, 'ORDER_NOT_FOUND', 'order not found'),
        gateError(404, 'ORDER_NOT_FOUND', 'order not found'),
        gateError(404, 'ORDER_NOT_FOUND', 'order not found'),
        gateError(404, 'ORDER_NOT_FOUND', 'order not found'),
        gateError(404, 'ORDER_NOT_FOUND', 'order not found'),
        gateError(404, 'ORDER_NOT_FOUND', 'order not found'),
        order('OPEN', '0'),
        order('FILLED', '11.99'),
      ),
      listCrossexOpenOrders: seq({ body: [] }),
      listCrossexHistoryOrders: seq({ body: [] }),
    });

    await h.run();

    const halted = h.jobs.read()!;
    expect(halted).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.rateLimited, stepIndex: 0 });
    expect(halted.steps[0]).toMatchObject({ text: tagFor(halted.id, 1), venueId: null });
    expect(halted.steps[0]).not.toHaveProperty('sentAt');
    expect(h.count('createCrossexOrder')).toBe(1);
    expect(h.count('getCrossexOrder')).toBe(0);
    expect(h.onHalt).toHaveBeenCalledTimes(1);

    await resumeRun(h, clock);

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'HYPERLIQUID' });
    expect(job.steps[0]).toMatchObject({ venueId: 'o1', qty: 11.99, status: 'done' });
    expect(h.count('createCrossexOrder')).toBe(2);
    expect(h.sent('createCrossexOrder').map((arg) => arg.crossexOrderRequest.text)).toEqual([tagFor(job.id, 1), tagFor(job.id, 1)]);
    expect(h.onHalt).toHaveBeenCalledTimes(1);
  });

  it('waits one POLL_MS after a rate-limited poll and reads again with no state change', async () => {
    const h = harness(fakeClock(), oneRound, {
      ...happyLoop(),
      getCrossexOrder: seq(gateError(429, 'TOO_MANY_REQUESTS', 'slow down'), order('FILLED', '11.99')),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(h.count('getCrossexOrder')).toBe(2);
    expect(job.steps[0].doneAt! - job.steps[0].startedAt!).toBe(POLL_MS);
  });

  it('halts when the account read has no margin balance and sends nothing', async () => {
    const h = harness(fakeClock(), oneRound, {
      ...happyLoop(),
      getCrossexAccount: seq({ body: { marginBalance: 'x', initialMargin: '0', assets: [] } }),
    });

    await h.run();

    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: 'Gate did not send the margin balance. Press Resume to try again.' });
    expect(h.count('createCrossexOrder')).toBe(0);
  });

  it('finds the order by tag after a 5xx at send and does not send again', async () => {
    const clock = fakeClock();
    const lookups: number[] = [];
    const h = harness(clock, oneRound, {
      ...happyLoop(),
      createCrossexOrder: seq(gateError(500, 'INTERNAL', 'boom')),
      getCrossexOrder: async (id: string) => {
        if (id.startsWith('t-')) lookups.push(clock.now());
        return order('FILLED', '11.99');
      },
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(h.count('createCrossexOrder')).toBe(1);
    expect(job.steps[0].venueId).toBe('o1');
    expect(lookups).toEqual([job.steps[0].startedAt! + POLL_MS]);
    expect(h.calls.getCrossexOrder[0]).toBe(tagFor(job.id, 1));
  });
});

describe('runJob resumed steps send nothing twice', () => {
  it('a step with a venueId makes one read and no send', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      oneRound,
      {
        ...happyLoop(),
        listCrossexTransfers: seq(rows(row('x2', 'SUCCESS', { actualReceive: '11.94' }))),
      },
      (job) => resumeAtLastTransfer(job, clock.now(), { venueId: 'x2' }),
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.fundsAt).toBe('HYPERLIQUID');
    expect(job.steps[2].qty).toBe(11.94);
    expect(h.count('listCrossexTransfers')).toBe(1);
    expect(h.count('createCrossexTransfer')).toBe(0);
    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.count('getCrossexOrder')).toBe(0);
    expect(h.count('getCrossexAccount')).toBe(0);
  });

  it('a Buy step with text only, found on lookup, records the id and sends nothing', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      oneRound,
      { ...happyLoop(), getCrossexAccount: seq(account({ gate: 11.99 })), getCrossexOrder: seq(order('FILLED', '11.99', 'o1')) },
      (job) => {
        job.steps[0].text = tagFor(job.id, 0);
        job.steps[0].status = 'running';
        job.steps[0].startedAt = clock.now();
      },
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.steps[0].venueId).toBe('o1');
    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.calls.getCrossexOrder).toEqual([tagFor(job.id, 0), 'o1']);
  });

  it('a transfer step with text only, found on lookup, records the id and sends nothing', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      oneRound,
      {
        ...happyLoop(),
        listCrossexTransfers: seq(rows(row('x2', 'SUCCESS', { actualReceive: '11.94', text: 'tag2' }))),
      },
      (job) => resumeAtLastTransfer(job, clock.now(), { text: 'tag2' }),
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.steps[2].venueId).toBe('x2');
    expect(job.steps[2].qty).toBe(11.94);
    expect(h.count('createCrossexTransfer')).toBe(0);
    expect(h.count('listCrossexTransfers')).toBe(2);
  });

  it('a Buy step sent but not found for 2 min looks up every 10 s and halts, and a resume that misses again sends once', async () => {
    const clock = fakeClock();
    const lookups: number[] = [];
    let sentAt = -1;
    const h = harness(
      clock,
      oneRound,
      {
        ...happyLoop(),
        createCrossexOrder: async () => {
          sentAt = clock.now();
          return created('o1');
        },
        getCrossexOrder: async (id: string) => {
          if (id === 'o1') return order('FILLED', '11.99');
          lookups.push(clock.now());
          return gateError(404, 'ORDER_NOT_FOUND', 'order not found')();
        },
        listCrossexOpenOrders: seq({ body: [] }),
        listCrossexHistoryOrders: seq({ body: [] }),
      },
      (job) => {
        job.steps[0].text = tagFor(job.id, 0);
        job.steps[0].status = 'running';
        job.steps[0].startedAt = clock.now();
        job.steps[0].sentAt = clock.now();
      },
    );
    const t0 = clock.now();
    const window = Array.from({ length: LOOKUP_WINDOW_MS / LOOKUP_RETRY_MS + 1 }, (_, i) => i * LOOKUP_RETRY_MS);

    await h.run();

    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.notListed, stepIndex: 0 });
    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.count('getCrossexAccount')).toBe(0);
    expect(lookups).toEqual(window.map((at) => t0 + at));
    const t1 = clock.now();

    await resumeRun(h, clock);

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.steps[0].venueId).toBe('o1');
    expect(h.count('createCrossexOrder')).toBe(1);
    expect(lookups).toEqual([...window.map((at) => t0 + at), ...window.map((at) => t1 + at)]);
    expect(sentAt).toBe(t1 + LOOKUP_WINDOW_MS);
  });

  it('a Buy step Gate lists in its order history is adopted and never sent twice', async () => {
    const clock = fakeClock();
    let tag = '';
    const h = harness(
      clock,
      oneRound,
      {
        ...happyLoop(),
        getCrossexAccount: seq(account({ gate: 11.99 })),
        getCrossexOrder: async (id: string) =>
          id === 'o7' ? order('FILLED', '11.99', 'o7') : gateError(404, 'ORDER_NOT_FOUND', 'order not found')(),
        listCrossexOpenOrders: seq({ body: [{ orderId: 'o8', text: 't-other' }] }),
        listCrossexHistoryOrders: async () => ({ body: [{ orderId: 'o6', text: 't-other' }, { orderId: 'o7', text: tag }] }),
      },
      (job) => {
        tag = tagFor(job.id, 1);
        Object.assign(job.steps[0], { text: tag, status: 'running', startedAt: clock.now() });
        job.tagCount = 1;
      },
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.steps[0]).toMatchObject({ venueId: 'o7', qty: 11.99, status: 'done' });
    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.calls.listCrossexOpenOrders).toEqual([{ symbol: 'GATE_SPOT_USDC_USDT' }]);
    expect(h.calls.listCrossexHistoryOrders).toEqual([
      { symbol: 'GATE_SPOT_USDC_USDT', from: job.createdAt - 600_000, limit: 100, page: 1 },
    ]);
  });

  it('a Buy step missing from open orders and every history page is sent once', async () => {
    const clock = fakeClock();
    const others = Array.from({ length: 100 }, (_, i) => ({ orderId: `h${i}`, text: `t-other${i}` }));
    const h = harness(
      clock,
      oneRound,
      {
        ...happyLoop(),
        getCrossexOrder: async (id: string) =>
          id === 'o1' ? order('FILLED', '11.99') : gateError(404, 'ORDER_NOT_FOUND', 'order not found')(),
        listCrossexOpenOrders: seq({ body: [] }),
        listCrossexHistoryOrders: seq({ body: others }, { body: others.slice(0, 3) }),
      },
      (job) => {
        Object.assign(job.steps[0], { text: tagFor(job.id, 1), status: 'running', startedAt: clock.now() });
        job.tagCount = 1;
      },
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(h.sent('createCrossexOrder').map((arg) => arg.crossexOrderRequest.text)).toEqual([tagFor(job.id, 1)]);
    expect(h.sent('listCrossexHistoryOrders').map((arg) => arg.page)).toEqual([1, 2]);
  });

  it('a Buy step halts and sends nothing when the order history cannot be read', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      oneRound,
      {
        ...happyLoop(),
        getCrossexOrder: seq(gateError(404, 'ORDER_NOT_FOUND', 'order not found')),
        listCrossexOpenOrders: seq({ body: [] }),
        listCrossexHistoryOrders: seq(networkError),
      },
      (job) => {
        Object.assign(job.steps[0], { text: tagFor(job.id, 1), status: 'running', startedAt: clock.now() });
        job.tagCount = 1;
      },
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.unconfirmed });
    expect(job.steps[0]).toMatchObject({ text: tagFor(job.id, 1), venueId: null });
    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.onHalt).toHaveBeenCalledTimes(1);
  });

  it('a Buy step halts and sends nothing when the order history runs past the page cap', async () => {
    const clock = fakeClock();
    const others = Array.from({ length: 100 }, (_, i) => ({ orderId: `h${i}`, text: `t-other${i}` }));
    const h = harness(
      clock,
      oneRound,
      {
        ...happyLoop(),
        getCrossexOrder: seq(gateError(404, 'ORDER_NOT_FOUND', 'order not found')),
        listCrossexOpenOrders: seq({ body: [] }),
        listCrossexHistoryOrders: seq({ body: others }),
      },
      (job) => {
        Object.assign(job.steps[0], { text: tagFor(job.id, 1), status: 'running', startedAt: clock.now() });
        job.tagCount = 1;
      },
    );

    await h.run();

    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.unconfirmed });
    expect(h.count('listCrossexHistoryOrders')).toBe(50);
    expect(h.count('createCrossexOrder')).toBe(0);
  });

  it('a Sell USDC step sent but not listed halts, and a resume that misses again sells only the cash left in USDC · Gate', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      { direction: 'toUsdt', route: 'loop', steps: [round(1, 20)] },
      {
        getCrossexAccount: seq(account({ gate: 32.349 }), account({ gate: 0.009 })),
        getCrossexOrder: async (id: string) =>
          id === 'o3'
            ? order('FILLED', '12.34', 'o3', { executedAmount: '12.33' })
            : gateError(404, 'ORDER_NOT_FOUND', 'order not found')(),
        listCrossexOpenOrders: seq({ body: [] }),
        listCrossexHistoryOrders: seq({ body: [] }),
        createCrossexOrder: seq(created('o3')),
      },
      (job) => {
        doneStep(job, 0, { venueId: 'x1', qty: 20, at: clock.now() });
        doneStep(job, 1, { venueId: 'x2', qty: 19, at: clock.now() });
        job.steps[1].cashBefore = 20;
        Object.assign(job.steps[2], { text: tagFor(job.id, 2), status: 'running', startedAt: clock.now(), sentAt: clock.now() });
        job.tagCount = 2;
        job.stepIndex = 2;
        job.fundsAt = 'GATE';
      },
    );

    await h.run();

    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.notListed, stepIndex: 2 });
    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.count('getCrossexAccount')).toBe(0);

    await resumeRun(h, clock);

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(h.sent('createCrossexOrder')).toHaveLength(1);
    expect(h.sent('createCrossexOrder')[0].crossexOrderRequest).toMatchObject({ side: 'SELL', qty: '32.34', text: tagFor(job.id, 2) });
    expect(h.count('listCrossexHistoryOrders')).toBe(2);
    const read = h.sequence.indexOf('getCrossexAccount');
    expect(read).toBeGreaterThan(h.sequence.lastIndexOf('listCrossexHistoryOrders'));
    expect(read).toBeLessThan(h.sequence.indexOf('createCrossexOrder'));
  });

  it('a convert step with a quoteId that Gate knows adopts the order and sends nothing', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      { route: 'convert', steps: [convert(12)] },
      {
        getCrossexAccount: seq(account()),
        createCrossexConvertQuote: seq(quote('q2', '11.976')),
        createCrossexConvertOrder: seq({ body: { orderId: 'c2', text: 'q2' } }),
        getCrossexOrder: seq(order('FILLED', '12', 'c1', { executedAmount: '11.97' })),
      },
      (job) => {
        Object.assign(job.steps[0], { text: tagFor(job.id, 0), quoteId: 'q1', qty: 11.976, status: 'running', startedAt: clock.now() });
      },
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.fundsAt).toBe('HYPERLIQUID');
    expect(job.steps[0]).toMatchObject({ quoteId: 'q1', venueId: 'c1', qty: 11.97, status: 'done' });
    expect(h.calls.getCrossexOrder).toEqual(['q1', 'c1']);
    expect(h.count('createCrossexConvertQuote')).toBe(0);
    expect(h.count('createCrossexConvertOrder')).toBe(0);
  });

  it('a convert step sent with a quoteId Gate does not know halts, and a resume that misses again re-quotes and sends once', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      { route: 'convert', steps: [convert(12)] },
      {
        getCrossexAccount: seq(account()),
        createCrossexConvertQuote: seq(quote('q2', '11.97')),
        createCrossexConvertOrder: seq({ body: { orderId: 'c2', text: 'q2' } }),
        getCrossexOrder: seq(gateError(404, 'ORDER_NOT_FOUND', 'order not found')),
        listCrossexOpenOrders: seq({ body: [] }),
        listCrossexHistoryOrders: seq({ body: [convertRow('c0', 'q0', 'HYPERLIQUID_CONVERT_USDT_USDC', '5')] }),
      },
      (job) => {
        Object.assign(job.steps[0], {
          text: tagFor(job.id, 0),
          quoteId: 'q1',
          qty: 11.976,
          status: 'running',
          startedAt: clock.now(),
          sentAt: clock.now(),
        });
      },
    );

    await h.run();

    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.notListed });
    expect(h.jobs.read()!.steps[0]).toMatchObject({ quoteId: 'q1', venueId: null });
    expect(h.count('getCrossexAccount')).toBe(0);
    expect(h.count('createCrossexConvertQuote')).toBe(0);
    expect(h.count('createCrossexConvertOrder')).toBe(0);

    await resumeRun(h, clock);

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.steps[0]).toMatchObject({ quoteId: 'q2', venueId: 'c2', qty: 11.97, status: 'done' });
    expect(h.calls.getCrossexOrder).toEqual(Array(2 * (LOOKUP_WINDOW_MS / LOOKUP_RETRY_MS + 1)).fill('q1'));
    expect(h.count('createCrossexConvertQuote')).toBe(1);
    expect(h.count('createCrossexConvertOrder')).toBe(1);
  });

  it('a poll-only run adopts nothing new and halts before it would send', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      oneRound,
      {
        ...happyLoop(),
        getCrossexOrder: seq(gateError(404, 'ORDER_NOT_FOUND', 'order not found')),
        listCrossexOpenOrders: seq({ body: [] }),
        listCrossexHistoryOrders: seq({ body: [] }),
      },
      (job) => {
        Object.assign(job.steps[0], { text: tagFor(job.id, 1), status: 'running', startedAt: clock.now() });
        job.tagCount = 1;
      },
    );

    await runJob({ ...h.deps, pollOnly: true });

    expect(h.jobs.read()).toMatchObject({ status: 'halted', stepIndex: 0, haltReason: HALT_TEXT.restart });
    expect(h.count('listCrossexHistoryOrders')).toBe(1);
    expect(h.count('getCrossexAccount')).toBe(0);
    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.onHalt).toHaveBeenCalledTimes(1);
  });

  it('a poll-only run lands a sent step, then halts before the next send', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      { route: 'loop', steps: [round(1, 12), round(2, 12)] },
      { listCrossexTransfers: seq(rows(row('x2', 'PENDING')), rows(row('x2', 'SUCCESS', { actualReceive: '11.94' }))) },
      (job) => resumeAtLastTransfer(job, clock.now(), { venueId: 'x2' }),
    );

    await runJob({ ...h.deps, pollOnly: true });

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', stepIndex: 3, fundsAt: 'HYPERLIQUID', haltReason: HALT_TEXT.restart });
    expect(job.steps[2]).toMatchObject({ status: 'done', qty: 11.94 });
    expect(h.sequence).toEqual(['listCrossexTransfers', 'listCrossexTransfers']);
  });

  it('a convert step with a tag and no quoteId never reached Gate: it quotes and sends with no lookup', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      { route: 'convert', steps: [convert(12)] },
      {
        getCrossexAccount: seq(account()),
        createCrossexConvertQuote: seq(quote('q1', '11.976')),
        createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
      },
      (job) => {
        Object.assign(job.steps[0], { text: tagFor(job.id, 0), status: 'running', startedAt: clock.now() });
      },
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.steps[0]).toMatchObject({ quoteId: 'q1', venueId: 'c1', qty: 11.976, status: 'done' });
    expect(h.count('getCrossexOrder')).toBe(0);
    expect(h.count('createCrossexConvertOrder')).toBe(1);
  });
});

describe('runJob Lighter and moves between venue wallets', () => {
  const intoLighter = (n: number, move: number, buy = 0): PlannedStep =>
    between('CROSSEX', 'LIGHTER', { ...round(n, move, buy), arrives: Math.round((move - 1.03) * 100) / 100, seconds: 235 });

  it('a round into Lighter sends To Lighter from Gate spot and takes off the 1.03 fee when Gate lists no actualReceive', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: [intoLighter(1, 12)] }, {
      getCrossexAccount: seq(account({ gate: 12 })),
      createCrossexTransfer: seq(tx('x1'), tx('x2')),
      listCrossexTransfers: seq(
        rows(row('x1', 'SUCCESS', { amount: '12', actualReceive: '12' })),
        rows(row('x2', 'SUCCESS', { amount: '12' })),
      ),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'LIGHTER' });
    expect(job.steps.map(({ name, qty }) => ({ name, qty }))).toEqual([
      { name: 'Buy USDC', qty: 0 },
      { name: 'To spot', qty: 12 },
      { name: 'To Lighter', qty: 10.97 },
    ]);
    expect(h.transfers()).toMatchObject([
      { coin: 'USDC', amount: '12', from: 'CROSSEX_GATE', to: 'SPOT' },
      { coin: 'USDC', amount: '12', from: 'SPOT', to: 'CROSSEX_LIGHTER' },
    ]);
    expect(h.count('createCrossexOrder')).toBe(0);
  });

  it('a round out of Lighter sends the Lighter wallet cash to Gate spot with no fee, then sells it on Gate', async () => {
    const steps = [between('LIGHTER', 'CROSSEX', { ...round(1, 20), arrives: 20, seconds: 185 })];
    const h = harness(fakeClock(), { route: 'loop', steps }, {
      getCrossexAccount: seq(
        account({ lighter: 60 }),
        account({ lighter: 40, gate: 0 }),
        account({ lighter: 40, gate: 20 }),
        account({ lighter: 40, gate: 0 }),
      ),
      createCrossexTransfer: seq(tx('x1'), tx('x2')),
      listCrossexTransfers: seq(rows(row('x1', 'SUCCESS', { amount: '20' })), rows(row('x2', 'SUCCESS', { amount: '20' }))),
      createCrossexOrder: seq(created('o1')),
      getCrossexOrder: seq(order('FILLED', '20', 'o1', { executedAmount: '19.99' })),
    });

    expect(h.job.fundsAt).toBe('LIGHTER');

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
    expect(job.steps.map(({ name, qty }) => ({ name, qty }))).toEqual([
      { name: 'From Lighter', qty: 20 },
      { name: 'To Gate', qty: 20 },
      { name: 'Sell USDC', qty: 19.99 },
    ]);
    expect(h.transfers()).toMatchObject([
      { coin: 'USDC', amount: '20', from: 'CROSSEX_LIGHTER', to: 'SPOT' },
      { coin: 'USDC', amount: '20', from: 'SPOT', to: 'CROSSEX_GATE' },
    ]);
    expect(h.sent('createCrossexOrder')[0].crossexOrderRequest).toMatchObject({ side: 'SELL' });
  });

  it('a move into Lighter waits 30 min before the timeout halt, as Hyperliquid does', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      { route: 'loop', steps: [intoLighter(1, 12)] },
      { listCrossexTransfers: seq(rows(row('x2', 'PENDING'))) },
      (job) => {
        doneStep(job, 0, { venueId: 'o1', qty: 0, at: clock.now() });
        doneStep(job, 1, { venueId: 'x1', qty: 12, at: clock.now() });
        Object.assign(job.steps[2], { text: tagFor(job.id, 2), venueId: 'x2', status: 'running', startedAt: clock.now() });
        Object.assign(job, { stepIndex: 2, fundsAt: 'SPOT' });
      },
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.timeout, fundsAt: 'SPOT' });
    expect(clock.now() - job.steps[2].startedAt!).toBe(HL_TRANSFER_TIMEOUT_MS + POLL_MS);
    expect(h.count('createCrossexTransfer')).toBe(0);
  });

  it('a Convert into Lighter quotes on LIGHTER, and a lost order is found in the Lighter convert history and never sent twice', async () => {
    const h = harness(fakeClock(), { route: 'convert', steps: [between('CROSSEX', 'LIGHTER', convert(12))] }, {
      getCrossexAccount: seq(account()),
      createCrossexConvertQuote: seq(quote('q1', '11.976'), quote('q2', '11.97')),
      createCrossexConvertOrder: seq(networkError, { body: { orderId: 'c2', text: 'q2' } }),
      getCrossexOrder: async (id: string) =>
        id === 'c1'
          ? order('FILLED', '12', 'c1', { executedAmount: '11.97' })
          : gateError(404, 'ORDER_NOT_FOUND', 'order not found')(),
      listCrossexOpenOrders: seq({ body: [] }),
      listCrossexHistoryOrders: seq({ body: [convertRow('c1', 'q1', 'LIGHTER_CONVERT_USDT_USDC', '11.97')] }),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'LIGHTER' });
    expect(job.steps[0]).toMatchObject({ name: 'Convert', quoteId: 'q1', venueId: 'c1', qty: 11.97 });
    expect(h.sent('createCrossexConvertQuote')[0].crossexConvertQuoteRequest).toEqual({
      exchangeType: 'LIGHTER',
      fromCoin: 'USDT',
      toCoin: 'USDC',
      fromAmount: '12',
    });
    expect(h.count('createCrossexConvertOrder')).toBe(1);
    expect(h.sent('listCrossexOpenOrders').map((arg) => arg.symbol)).toEqual(['LIGHTER_CONVERT_USDT_USDC']);
    expect(h.sent('listCrossexHistoryOrders').map((arg) => arg.symbol)).toEqual(['LIGHTER_CONVERT_USDT_USDC']);
  });

  it('a Convert out of Lighter sells USDC on LIGHTER, no more than the Lighter wallet cash', async () => {
    const h = harness(fakeClock(), { route: 'convert', steps: [between('LIGHTER', 'CROSSEX', convert(50))] }, {
      getCrossexAccount: seq(account({ lighter: 30, hyperliquid: 500 })),
      createCrossexConvertQuote: seq(quote('q1', '29.95')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    });

    await h.run();

    expect(h.jobs.read()!).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
    expect(h.sent('createCrossexConvertQuote')[0].crossexConvertQuoteRequest).toEqual({
      exchangeType: 'LIGHTER',
      fromCoin: 'USDC',
      toCoin: 'USDT',
      fromAmount: '30',
    });
  });

  it('a Convert out of Lighter sizes from the digits of a 21-decimal Gate balance, never a cent above it', async () => {
    const read = account({ hyperliquid: 500 });
    read.body.assets[3].balance = '74.989999999999999999999';
    const h = harness(fakeClock(), { route: 'convert', steps: [between('LIGHTER', 'CROSSEX', convert(80))] }, {
      getCrossexAccount: seq(read),
      createCrossexConvertQuote: seq(quote('q1', '74.83')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    });

    await h.run();

    expect(h.jobs.read()!).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
    expect(h.sent('createCrossexConvertQuote')[0].crossexConvertQuoteRequest.fromAmount).toBe('74.98');
  });

  it('a move from Hyperliquid to Lighter sends From Hyperliquid, then To Lighter what reached Gate spot, with no spot order', async () => {
    const steps: PlannedStep[] = [
      { round: 1, kind: 'round', buy: 0, move: 401.01, arrives: 398.98, borrowLeft: 0, seconds: 625, from: 'HYPERLIQUID', to: 'LIGHTER' },
    ];
    const h = harness(fakeClock(), { route: 'loop', steps }, {
      getCrossexAccount: seq(account({ hyperliquid: 500 })),
      createCrossexTransfer: seq(tx('x1'), tx('x2')),
      listCrossexTransfers: seq(
        rows(row('x1', 'SUCCESS', { amount: '401.01' })),
        rows(row('x2', 'SUCCESS', { amount: '400.01', actualReceive: '398.98' })),
      ),
    });

    expect(h.job.fundsAt).toBe('HYPERLIQUID');

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'LIGHTER' });
    expect(job.steps.map(({ name, planned, arrives, qty }) => ({ name, planned, arrives, qty }))).toEqual([
      { name: 'From Hyperliquid', planned: 401.01, arrives: null, qty: 400.01 },
      { name: 'To Lighter', planned: 400.01, arrives: 398.98, qty: 398.98 },
    ]);
    expect(h.transfers()).toMatchObject([
      { coin: 'USDC', amount: '401.01', from: 'CROSSEX_HYPERLIQUID', to: 'SPOT' },
      { coin: 'USDC', amount: '400.01', from: 'SPOT', to: 'CROSSEX_LIGHTER' },
    ]);
    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.count('listTickers')).toBe(0);
  });

  it('a Hyperliquid to Lighter shrink sets To Lighter at what reaches Gate spot and what arrives after both fees, adds no round and keeps the rest as left', async () => {
    const steps: PlannedStep[] = [
      { round: 1, kind: 'round', buy: 0, move: 401.01, arrives: 398.98, borrowLeft: 0, seconds: 625, from: 'HYPERLIQUID', to: 'LIGHTER' },
    ];
    const h = harness(fakeClock(), { route: 'loop', steps }, {
      getCrossexAccount: seq(account({ marginBalance: 200, hyperliquid: 500 })),
      createCrossexTransfer: seq(tx('x1')),
      listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
    });

    await h.run();

    const job = h.jobs.read()!;
    const figures = job.steps.map(({ name, round: r, planned, arrives }) => ({ name, round: r, planned, arrives }));
    expect(figures).toEqual([
      { name: 'From Hyperliquid', round: 1, planned: 200, arrives: null },
      { name: 'To Lighter', round: 1, planned: 199, arrives: 197.97 },
    ]);
    expect(job.leftUsd).toBe(201.01);
    expect(h.transfers()[0]).toMatchObject({ amount: '200', from: 'CROSSEX_HYPERLIQUID', to: 'SPOT' });
  });

  it('a mix move from Hyperliquid to Lighter under the 12 USDC minimum drops its round, runs both Convert halves as planned and keeps 30 as left', async () => {
    const across = (step: Planned) => between('HYPERLIQUID', 'LIGHTER', step);
    const h = harness(fakeClock(), { route: 'mix', steps: [across(round(1, 30)), across(convert(50))] }, {
      getCrossexAccount: seq(account({ marginBalance: 11.5, hyperliquid: 100 })),
      createCrossexConvertQuote: seq(quote('q1', '49.9'), quote('q2', '49.8')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }, { body: { orderId: 'c2', text: 'q2' } }),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'LIGHTER', leftUsd: 30 });
    expect(job.steps.map(({ name, round: r, planned, qty }) => ({ name, round: r, planned, qty }))).toEqual([
      { name: 'Convert to USDT', round: null, planned: 50, qty: 49.9 },
      { name: 'Convert to USDC', round: null, planned: 49.9, qty: 49.8 },
    ]);
    expect(h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest)).toEqual([
      { exchangeType: 'HYPERLIQUID', fromCoin: 'USDC', toCoin: 'USDT', fromAmount: '50' },
      { exchangeType: 'LIGHTER', fromCoin: 'USDT', toCoin: 'USDC', fromAmount: '49.9' },
    ]);
    expect(h.count('createCrossexTransfer')).toBe(0);
  });

  it('the Convert to USDC half sends no more than the USDT cash', async () => {
    const h = harness(fakeClock(), { route: 'convert', steps: [between('HYPERLIQUID', 'LIGHTER', convert(40))] }, {
      getCrossexAccount: seq(account({ hyperliquid: 100 }), account({ usdt: 25, hyperliquid: 60 })),
      createCrossexConvertQuote: seq(quote('q1', '39.92'), quote('q2', '24.95')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }, { body: { orderId: 'c2', text: 'q2' } }),
    });

    await h.run();

    expect(h.jobs.read()!).toMatchObject({ status: 'done', fundsAt: 'LIGHTER' });
    expect(h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest.fromAmount)).toEqual(['40', '25']);
  });

  it('a Convert from Hyperliquid to Lighter sends nothing while USDT cash is below 0', async () => {
    const h = harness(fakeClock(), { route: 'convert', steps: [between('HYPERLIQUID', 'LIGHTER', convert(40))] }, {
      getCrossexAccount: seq(account({ usdt: -300, hyperliquid: 100 })),
    });

    await h.run();

    expect(h.jobs.read()!).toMatchObject({ status: 'halted', stepIndex: 0, haltReason: HALT_TEXT.usdtBelowZero });
    expect(h.count('createCrossexConvertQuote')).toBe(0);
  });

  it('the Convert to USDC half never quotes 0 when USDT cash fell below 0', async () => {
    const h = harness(fakeClock(), { route: 'convert', steps: [between('HYPERLIQUID', 'LIGHTER', convert(40))] }, {
      getCrossexAccount: seq(account({ usdt: 0, hyperliquid: 100 }), account({ usdt: -5, hyperliquid: 60 })),
      createCrossexConvertQuote: seq(quote('q1', '39.92')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    });

    await h.run();

    expect(h.jobs.read()!).toMatchObject({ status: 'halted', stepIndex: 1, haltReason: HALT_TEXT.usdtBelowZero });
    expect(h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest.fromAmount)).toEqual(['40']);
  });

  it('a Convert under 1.01 between Hyperliquid and Lighter finishes its second half with 0 when USDT cash is above 0, since 0.89 USDT is under the minimum', async () => {
    const h = harness(fakeClock(), { route: 'convert', steps: [between('HYPERLIQUID', 'LIGHTER', convert(0.9))] }, {
      getCrossexAccount: seq(account({ usdt: 100, hyperliquid: 100 }), account({ usdt: 100.89, hyperliquid: 99.1 })),
      createCrossexConvertQuote: seq(quote('q1', '0.8982'), quote('q2', '0.8882')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }, { body: { orderId: 'c2', text: 'q2' } }),
    });

    await h.run();

    expect(h.jobs.read()!).toMatchObject({ status: 'done', fundsAt: 'LIGHTER' });
    expect(h.jobs.read()!.steps.map(({ name, qty }) => [name, qty])).toEqual([
      ['Convert to USDT', 0.8982],
      ['Convert to USDC', 0],
    ]);
    expect(h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest.fromAmount)).toEqual(['0.9']);
  });

  it('the Convert to USDC half sends what USDT cash holds when that cash is under the half but above the USDT minimum', async () => {
    const h = harness(fakeClock(), { route: 'convert', steps: [between('HYPERLIQUID', 'LIGHTER', convert(20))] }, {
      getCrossexAccount: seq(account({ usdt: -0.5, hyperliquid: 100 }), account({ usdt: 12.69, hyperliquid: 80 })),
      createCrossexConvertQuote: seq(quote('q1', '19.96'), quote('q2', '12.66')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }, { body: { orderId: 'c2', text: 'q2' } }),
    });

    await h.run();

    expect(h.jobs.read()!).toMatchObject({ status: 'done', fundsAt: 'LIGHTER' });
    expect(h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest.fromAmount)).toEqual(['20', '12.69']);
  });

  it('the Convert to USDC half of a 0.01 Convert finishes with 0 and never quotes 0', async () => {
    const h = harness(fakeClock(), { route: 'convert', steps: [between('HYPERLIQUID', 'LIGHTER', convert(0.01))] }, {
      getCrossexAccount: seq(account({ usdt: 100, hyperliquid: 50 }), account({ usdt: 100, hyperliquid: 49.99 })),
      createCrossexConvertQuote: seq(quote('q1', '0.00998')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'LIGHTER' });
    expect(job.steps.map(({ name, qty }) => [name, qty])).toEqual([
      ['Convert to USDT', 0.00998],
      ['Convert to USDC', 0],
    ]);
    expect(h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest.fromAmount)).toEqual(['0.01']);
  });

  it('the Convert to USDC half of 10.98 USDT, under the 11.04 USDT minimum, finishes with 0, sends no quote and leaves the USDT in CrossEx', async () => {
    const h = harness(fakeClock(), { route: 'convert', steps: [between('HYPERLIQUID', 'LIGHTER', convert(11))] }, {
      getCrossexAccount: seq(account({ usdt: 100, hyperliquid: 50 }), account({ usdt: 110.98, hyperliquid: 39 })),
      createCrossexConvertQuote: seq(quote('q1', '10.98')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'LIGHTER' });
    expect(job.steps.map(({ name, qty }) => [name, qty])).toEqual([
      ['Convert to USDT', 10.98],
      ['Convert to USDC', 0],
    ]);
    expect(h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest.fromAmount)).toEqual(['11']);
    expect(h.count('createCrossexConvertOrder')).toBe(1);
  });

  it('a mix job whose second move falls under the minimum drops that round, adds no Convert, and ends done with 30 as left', async () => {
    const steps = [between('CROSSEX', 'HYPERLIQUID', convert(50)), intoLighter(1, 30)];
    const h = harness(fakeClock(), { route: 'mix', steps }, {
      getCrossexAccount: seq(account(), account({ marginBalance: 8 }), account()),
      createCrossexConvertQuote: seq(quote('q1', '49.9'), quote('q2', '29.94')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }, { body: { orderId: 'c2', text: 'q2' } }),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', stepIndex: 0, haltReason: null, leftUsd: 30 });
    expect(job.steps.map(({ name, to, status }) => [name, to, status])).toEqual([['Convert', 'HYPERLIQUID', 'done']]);
    expect(h.sent('createCrossexConvertQuote').map(({ crossexConvertQuoteRequest: q }) => [q.exchangeType, q.fromAmount])).toEqual([
      ['HYPERLIQUID', '50'],
    ]);
    expect(h.onHalt).not.toHaveBeenCalled();
  });

  it('a mix job with two moves drops only the rounds of the move that is short, keeps them as left, and the next move runs as round 1', async () => {
    const toHyperliquid = (step: Planned) => between('CROSSEX', 'HYPERLIQUID', step);
    const toLighter = (step: Planned) => between('CROSSEX', 'LIGHTER', step);
    const steps = [toHyperliquid(round(1, 30)), toHyperliquid(convert(50)), intoLighter(2, 30), toLighter(convert(20))];
    const h = harness(fakeClock(), { route: 'mix', steps }, {
      getCrossexAccount: seq(account({ marginBalance: 8 }), account(), account({ gate: 30 }), account({ gate: 30 }), account()),
      createCrossexConvertQuote: seq(quote('q1', '49.9'), quote('q2', '19.96')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }, { body: { orderId: 'c2', text: 'q2' } }),
      createCrossexTransfer: seq(tx('x1'), tx('x2')),
      listCrossexTransfers: seq(
        rows(row('x1', 'SUCCESS', { amount: '30', actualReceive: '30' })),
        rows(row('x2', 'SUCCESS', { amount: '30' })),
      ),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'LIGHTER', leftUsd: 30 });
    expect(job.steps.map(({ name, round: r, to, planned, qty }) => ({ name, round: r, to, planned, qty }))).toEqual([
      { name: 'Convert', round: null, to: 'HYPERLIQUID', planned: 50, qty: 49.9 },
      { name: 'Buy USDC', round: 1, to: 'LIGHTER', planned: 0, qty: 0 },
      { name: 'To spot', round: 1, to: 'LIGHTER', planned: 30, qty: 30 },
      { name: 'To Lighter', round: 1, to: 'LIGHTER', planned: 30, qty: 28.97 },
      { name: 'Convert', round: null, to: 'LIGHTER', planned: 20, qty: 19.96 },
    ]);
    expect(h.sent('createCrossexConvertQuote').map(({ crossexConvertQuoteRequest: q }) => [q.exchangeType, q.fromAmount])).toEqual([
      ['HYPERLIQUID', '50'],
      ['LIGHTER', '20'],
    ]);
    expect(h.transfers().map(({ from, to }) => [from, to])).toEqual([
      ['CROSSEX_GATE', 'SPOT'],
      ['SPOT', 'CROSSEX_LIGHTER'],
    ]);
  });

  it('a loop job with two moves cuts the short round to 19, adds no round, keeps the later move as round 2 and keeps 11 as left', async () => {
    const steps = [between('CROSSEX', 'HYPERLIQUID', round(1, 30)), intoLighter(2, 30)];
    const h = harness(fakeClock(), { route: 'loop', steps }, {
      getCrossexAccount: seq(account({ marginBalance: 19, gate: 200 })),
      createCrossexTransfer: seq(tx('x1')),
      listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
    });

    await h.run();

    const job = h.jobs.read()!;
    const figures = job.steps.map(({ name, round: r, to, planned, arrives }) => ({ name, round: r, to, planned, arrives }));
    expect(figures).toEqual([
      { name: 'Buy USDC', round: 1, to: 'HYPERLIQUID', planned: 0, arrives: null },
      { name: 'To spot', round: 1, to: 'HYPERLIQUID', planned: 19, arrives: null },
      { name: 'To Hyperliquid', round: 1, to: 'HYPERLIQUID', planned: 19, arrives: 18.95 },
      { name: 'Buy USDC', round: 2, to: 'LIGHTER', planned: 0, arrives: null },
      { name: 'To spot', round: 2, to: 'LIGHTER', planned: 30, arrives: null },
      { name: 'To Lighter', round: 2, to: 'LIGHTER', planned: 30, arrives: 28.97 },
    ]);
    expect(job.leftUsd).toBe(11);
    expect(h.transfers()[0]).toMatchObject({ amount: '19', from: 'CROSSEX_GATE', to: 'SPOT' });
  });
});

const WHALE = { marginBalance: 100_000_000, initialMargin: 0 };
const LADDER = [50, 5_000, 100_000, 1_000_000, 6_000_000];
const HAIRS = [999_999.9991, 5_999_999.996];
const tickerAt = (bid: string, ask: string): Handler => seq({ body: [{ highestBid: bid, lowestAsk: ask }] });

function spotBook(
  start: number,
  fills: number[] = [],
  lost: number[] = [],
  late: { reads?: number; arrives?: number } = {},
) {
  let cash = start;
  let sent = 0;
  let shown: number | null = null;
  let staleReads = 0;
  const orders = new Map<string, { orderId: string; fill: number }>();
  const before: number[] = [];
  const handlers: Record<string, Handler> = {
    getCrossexAccount: async () => {
      if (staleReads > 0) staleReads -= 1;
      else shown = null;
      return account({ ...WHALE, gate: shown ?? cash });
    },
    createCrossexOrder: async (arg: RequestOf<'createCrossexOrder'>) => {
      const { qty, text } = arg.crossexOrderRequest;
      sent += 1;
      before.push(cash);
      const fill = floorCents(Number(qty) * (fills[sent - 1] ?? 1));
      const record = { orderId: `o${sent}`, fill };
      orders.set(record.orderId, record);
      orders.set(String(text), record);
      shown = cash;
      staleReads = late.reads ?? 0;
      cash -= fill;
      if (sent === 1) cash += late.arrives ?? 0;
      if (lost.includes(sent)) networkError();
      return created(record.orderId);
    },
    getCrossexOrder: async (id: string) => {
      const record = orders.get(id);
      if (!record) return gateError(404, 'ORDER_NOT_FOUND', 'order not found')();
      const state = record.fill > 0 ? 'FILLED' : 'CANCELLED';
      return order(state, String(record.fill), record.orderId, { executedAmount: String(record.fill) });
    },
    listCrossexOpenOrders: seq({ body: [] }),
    listCrossexHistoryOrders: seq({ body: [] }),
  };
  return { handlers, cash: () => cash, before };
}

const WALLET_OF = { CROSSEX: 'usdt', HYPERLIQUID: 'hyperliquid', LIGHTER: 'lighter' } as const;

function convertBook(
  start: { usdt?: number; hyperliquid?: number; lighter?: number },
  lost: number[] = [],
  rates: { USDC?: number; USDT?: number } = {},
) {
  const cash = { usdt: 0, hyperliquid: 0, lighter: 0, ...start };
  const quotes = new Map<string, { exchangeType: string; fromCoin: string; from: number; to: number }>();
  const filled = new Map<string, { orderId: string; to: number }>();
  let orders = 0;
  const addQuote = (exchangeType: string, fromCoin: string, from: number) => {
    const quoteId = `q${quotes.size + 1}`;
    const to = Number((from * (fromCoin === 'USDC' ? (rates.USDC ?? 0.998) : (rates.USDT ?? 0.998))).toFixed(6));
    quotes.set(quoteId, { exchangeType, fromCoin, from, to });
    return { quoteId, to };
  };
  const fill = (quoteId: string): string => {
    const { exchangeType, fromCoin, from, to } = quotes.get(quoteId)!;
    const venue = exchangeType === 'LIGHTER' ? 'lighter' : 'hyperliquid';
    const gateDecimal = (value: number): number => Number(value.toFixed(8));
    if (fromCoin === 'USDT') {
      cash.usdt = gateDecimal(cash.usdt - from);
      cash[venue] = gateDecimal(cash[venue] + to);
    } else {
      cash[venue] = gateDecimal(cash[venue] - from);
      cash.usdt = gateDecimal(cash.usdt + to);
    }
    orders += 1;
    const record = { orderId: `c${orders}`, to };
    filled.set(record.orderId, record);
    filled.set(quoteId, record);
    return record.orderId;
  };
  const handlers: Record<string, Handler> = {
    getCrossexAccount: async () => account({ ...WHALE, ...cash }),
    createCrossexConvertQuote: async (arg: RequestOf<'createCrossexConvertQuote'>) => {
      const { exchangeType, fromCoin, fromAmount } = arg.crossexConvertQuoteRequest;
      if (Number(fromAmount) > CONVERT_MAX) return INVALID_FROM();
      const { quoteId, to } = addQuote(String(exchangeType), fromCoin, Number(fromAmount));
      return { body: { quoteId, validMs: '5000', fromAmount, toAmount: String(to), price: '0.998' } };
    },
    createCrossexConvertOrder: async (arg: RequestOf<'createCrossexConvertOrder'>) => {
      const { quoteId } = arg.crossexConvertOrderRequest;
      const orderId = fill(quoteId);
      if (lost.includes(orders)) networkError();
      return { body: { orderId, text: quoteId } };
    },
    getCrossexOrder: async (id: string) => {
      const record = filled.get(id);
      if (!record) return gateError(404, 'ORDER_NOT_FOUND', 'order not found')();
      return order('FILLED', '0', record.orderId, { executedAmount: String(record.to) });
    },
    listCrossexOpenOrders: seq({ body: [] }),
    listCrossexHistoryOrders: seq({ body: [] }),
  };
  const sentBefore = (fromCoin: string, from: number): string => {
    const { quoteId } = addQuote('HYPERLIQUID', fromCoin, from);
    fill(quoteId);
    return quoteId;
  };
  return { handlers, cash: () => ({ ...cash }), sentBefore };
}

function atRoundSell(clock: ReturnType<typeof fakeClock>, arrived: number) {
  return (job: Job): void => {
    doneStep(job, 0, { venueId: 'x1', qty: arrived + 1, at: clock.now() });
    doneStep(job, 1, { venueId: 'x2', qty: arrived, at: clock.now() });
    job.stepIndex = 2;
    job.fundsAt = 'GATE';
  };
}

async function resumeRun(h: ReturnType<typeof harness>, clock: ReturnType<typeof fakeClock>): Promise<void> {
  const job = h.jobs.read()!;
  job.status = 'running';
  job.haltReason = null;
  job.steps[job.stepIndex].startedAt = clock.now();
  h.jobs.write(job);
  await h.run();
}

function sellJob(amount: number, book: ReturnType<typeof spotBook>, extra: Record<string, Handler> = {}) {
  const clock = fakeClock();
  const h = harness(
    clock,
    { direction: 'toUsdt', route: 'loop', steps: [round(1, amount + 1)] },
    { listTickers: tickerAt('1.0006', '1.0007'), ...book.handlers, ...extra },
    atRoundSell(clock, amount),
  );
  const resume = () => resumeRun(h, clock);
  const qtys = () => h.sent('createCrossexOrder').map((arg) => Number(arg.crossexOrderRequest.qty));
  return { ...h, resume, qtys };
}

describe('runJob Sell USDC at size', () => {
  it.each([
    [50, 1],
    [5_000, 1],
    [100_000, 1],
    [1_000_000, 1],
    [4_896_572.39, 1],
    [4_896_572.4, 1],
    [4_896_575.39, 2],
    [6_000_000, 2],
  ])('a Sell of %d USDC sends %d orders, the first exactly the amount or the 4,896,572.39 cap at ask 1.0007, and leaves Gate under $1', async (amount, count) => {
    const book = spotBook(amount);
    const h = sellJob(amount, book);

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
    expect(h.qtys()).toHaveLength(count);
    expect(h.qtys()[0]).toBe(Math.min(amount, 4_896_572.39));
    for (const qty of h.qtys()) expect(qty).toBeLessThanOrEqual(4_896_572.39);
    expect(book.cash()).toBeLessThan(1);
    expect(job.steps.slice(2).map((step) => ({ name: step.name, round: step.round }))).toEqual(
      Array.from({ length: count }, () => ({ name: 'Sell USDC', round: 1 })),
    );
    expect(new Set(h.sent('createCrossexOrder').map((arg) => arg.crossexOrderRequest.text)).size).toBe(count);
  });

  it('a Sell of 6,000,000 USDC at ask 1.03 caps each order at 4,757,281.55', async () => {
    const book = spotBook(6_000_000);
    const h = sellJob(6_000_000, book, { listTickers: tickerAt('1.0006', '1.03') });

    await h.run();

    expect(h.jobs.read()!.status).toBe('done');
    expect(h.qtys()).toEqual([4_757_281.55, 1_242_718.45]);
    expect(book.cash()).toBeLessThan(1);
  });

  it('a Sell of 6,000,000 USDC under a CrossEx rule of 3,000,000 sends three orders of at most 2,940,000', async () => {
    const book = spotBook(6_000_000);
    const h = sellJob(6_000_000, book, {
      listCrossexRuleSymbols: seq({ body: [{ symbol: 'GATE_SPOT_USDC_USDT', maxMarketSize: '3000000' }] }),
    });

    await h.run();

    expect(h.jobs.read()!.status).toBe('done');
    expect(h.qtys()).toEqual([2_940_000, 2_940_000, 120_000]);
  });

  it.each(HAIRS)('a Sell of Gate cash %d never asks for more than the cash', async (cash) => {
    const book = spotBook(cash);
    const h = sellJob(cash, book);

    await h.run();

    expect(h.jobs.read()!.status).toBe('done');
    h.qtys().forEach((qty, index) => expect(qty).toBeLessThanOrEqual(book.before[index]));
    expect(book.cash()).toBeGreaterThanOrEqual(0);
    expect(book.cash()).toBeLessThan(1);
  });

  it.each([1_000_000, 6_000_000])(
    'a Sell of %d USDC that fills 60% adds one Sell for the rest, halts when the book fills 0%, and a resume sells only what is left',
    async (amount) => {
      const book = spotBook(amount, [0.6, 0, 1]);
      const h = sellJob(amount, book);

      await h.run();

      let job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.sellStuck, stepIndex: 3 });
      expect(job.haltReason).toBe('Gate did not sell all the USDC in USDC · Gate. Press Resume to sell the rest.');
      expect(job.steps).toHaveLength(4);
      expect(job.steps[3]).toMatchObject({ name: 'Sell USDC', round: 1, venueId: null, text: null });
      expect(h.qtys()).toHaveLength(2);
      const left = amount - floorCents(h.qtys()[0] * 0.6);
      expect(h.qtys()[1]).toBe(floorCents(left));
      expect(h.onHalt).toHaveBeenCalledTimes(1);

      await h.resume();

      job = h.jobs.read()!;
      expect(job.status).toBe('done');
      expect(h.qtys()).toHaveLength(3);
      expect(h.qtys()[2]).toBe(floorCents(left));
      h.qtys().forEach((qty, index) => expect(qty).toBeLessThanOrEqual(book.before[index]));
      const tags = h.sent('createCrossexOrder').map((arg) => arg.crossexOrderRequest.text);
      expect(new Set(tags).size).toBe(3);
      expect(book.cash()).toBeLessThan(1);
    },
  );

  it.each([4_390.62, 1_000_000])(
    'a Sell of %d USDC that Gate books in the balance 3 reads late finishes with one order and no extra Sell',
    async (amount) => {
      const book = spotBook(amount, [], [], { reads: 3 });
      const h = sellJob(amount, book);

      await h.run();

      const job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
      expect(h.qtys()).toEqual([amount]);
      expect(job.steps.slice(2).map((step) => step.name)).toEqual(['Sell USDC']);
      expect(h.onHalt).not.toHaveBeenCalled();
    },
  );

  it.each([1_000_000, 6_000_000])(
    'a Sell of %d USDC that fills 60% and is booked 3 reads late sells only the real rest',
    async (amount) => {
      const book = spotBook(amount, [0.6, 1], [], { reads: 3 });
      const h = sellJob(amount, book);

      await h.run();

      expect(h.jobs.read()!.status).toBe('done');
      expect(h.qtys()).toHaveLength(2);
      expect(h.qtys()[1]).toBe(floorCents(amount - floorCents(h.qtys()[0] * 0.6)));
      expect(book.cash()).toBeLessThan(1);
    },
  );

  it('a Sell whose wallet gets 500 USDC more while it fills waits out the balance lag, then sells the 500', async () => {
    const book = spotBook(4_390.62, [], [], { arrives: 500 });
    const h = sellJob(4_390.62, book);

    await h.run();

    expect(h.jobs.read()!.status).toBe('done');
    expect(h.qtys()).toEqual([4_390.62, 500]);
    expect(book.cash()).toBeLessThan(1);
  });

  it.each([
    [1_000_000, 3],
    [6_000_000, 4],
  ])('a Sell of %d USDC that keeps filling 60% halts after %d orders, and a resume sends one more for the cash left', async (amount, limit) => {
    const book = spotBook(amount, Array.from({ length: limit + 1 }, () => 0.6));
    const h = sellJob(amount, book);

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.sellStuck, stepIndex: 2 + limit });
    expect(job.steps[2 + limit]).toMatchObject({ name: 'Sell USDC', status: 'pending', text: null, venueId: null });
    expect(job.steps.slice(2, 2 + limit).every((step) => step.status === 'done')).toBe(true);
    expect(h.qtys()).toHaveLength(limit);
    const left = book.cash();

    await h.resume();

    expect(h.qtys()).toHaveLength(limit + 1);
    expect(h.qtys()[limit]).toBe(Number(floorToStep(left, '0.01')));
    expect(h.jobs.read()!).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.sellStuck });
  });

  it.each([1_000_000, 6_000_000])(
    'a follow-up Sell of %d USDC whose response was lost is found by its tag and never sent twice',
    async (amount) => {
      const book = spotBook(amount, [0.6, 1], [2]);
      const h = sellJob(amount, book);

      await h.run();

      expect(h.qtys()).toHaveLength(2);
      expect(h.jobs.read()!.status).toBe('done');
      expect(book.cash()).toBeLessThan(1);
      const tag = h.sent('createCrossexOrder')[1].crossexOrderRequest.text;
      expect(h.sent('getCrossexOrder')).toContain(tag);
    },
  );

  it('a follow-up Sell with a tag and no venue id after a restart adopts the order Gate has and sends nothing', async () => {
    const book = spotBook(1_000_000, [0.6, 0.6, 0.6, 1]);
    const h = sellJob(1_000_000, book);
    await h.run();
    const job = h.jobs.read()!;
    job.tagCount += 1;
    const text = tagFor(job.id, job.tagCount);
    Object.assign(job.steps[job.stepIndex], { text, status: 'running' });
    h.jobs.write(job);
    await book.handlers.createCrossexOrder({ crossexOrderRequest: { qty: String(floorCents(book.cash())), text } } as never);

    await h.resume();

    expect(h.qtys()).toHaveLength(3);
    expect(h.sent('getCrossexOrder')).toContain(text);
    expect(h.jobs.read()!.status).toBe('done');
    expect(book.cash()).toBeLessThan(1);
  });

  it.each([1_000_000, 6_000_000])('a Convert of %d USDC sells the Gate cash the plan showed in capped orders first', async (amount) => {
    const book = spotBook(amount);
    const h = harness(fakeClock(), { direction: 'toUsdt', route: 'convert', steps: [convert(50)] }, {
      listTickers: tickerAt('1.0006', '1.0007'),
      ...book.handlers,
      getCrossexAccount: async () => account({ ...WHALE, gate: book.cash(), hyperliquid: 60 }),
      createCrossexConvertQuote: seq(quote('q1', '49.92')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    }, (job) => {
      job.idleSaleUsd = amount;
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    const sells = amount > 4_896_572.39 ? 2 : 1;
    expect(job.steps.map((step) => step.name)).toEqual([...Array.from({ length: sells }, () => 'Sell USDC'), 'Convert']);
    expect(job.steps.every((step) => step.round === null)).toBe(true);
    expect(h.sent('createCrossexOrder').map((arg) => Number(arg.crossexOrderRequest.qty))[0]).toBe(Math.min(amount, 4_896_572.39));
    for (const arg of h.sent('createCrossexOrder')) expect(Number(arg.crossexOrderRequest.qty)).toBeLessThanOrEqual(4_896_572.39);
    expect(book.cash()).toBeLessThan(1);
  });
});

describe('runJob Buy USDC at size', () => {
  const buyJob = (over: Parameters<typeof account>[0], planned: number, extra: Record<string, Handler> = {}) =>
    harness(fakeClock(), { route: 'loop', steps: [round(1, planned, planned)] }, {
      getCrossexAccount: seq(account({ ...WHALE, ...over })),
      listTickers: tickerAt('1.0006', '1.0007'),
      createCrossexOrder: seq(created('o1')),
      getCrossexOrder: seq(order('REJECT', '0')),
      ...extra,
    });
  const quoteQty = (h: ReturnType<typeof harness>) => Number(h.sent('createCrossexOrder')[0].crossexOrderRequest.quoteQty);

  it.each([
    [50, 50],
    [5_000, 5_000],
    [100_000, 100_000],
    [1_000_000, 1_000_000],
    [6_000_000, 4_800_000],
  ])('a Buy with USDT cash %d and a round of %d spends no more than that cash', async (usdt, planned) => {
    const h = buyJob({ usdt, gate: 0 }, planned);

    await h.run();

    expect(quoteQty(h)).toBeLessThanOrEqual(usdt);
    expect(quoteQty(h)).toBeGreaterThanOrEqual(3);
  });

  it.each(HAIRS)('a Buy with USDT cash %d and a round of the same size spends at most the cash', async (usdt) => {
    const h = buyJob({ usdt, gate: 0 }, usdt);

    await h.run();

    expect(quoteQty(h)).toBeLessThanOrEqual(usdt);
  });

  it('a Buy at the 6,000,000 rung with 4,500,000 USDT and 1,500,000 in USDC · Gate spends at most 4,500,000', async () => {
    const h = buyJob({ usdt: 4_500_000, gate: 1_500_000 }, 6_000_000);

    await h.run();

    expect(quoteQty(h)).toBeLessThanOrEqual(4_500_000);
    expect(quoteQty(h)).toBeGreaterThan(4_499_990);
  });

  it('a Buy at the 1,000,000 rung with 1,000,000 USDT spends at most 1,000,000, not 1,000,700', async () => {
    const h = buyJob({ usdt: 1_000_000, gate: 0 }, 1_000_000);

    await h.run();

    expect(quoteQty(h)).toBeLessThanOrEqual(1_000_000);
    expect(quoteQty(h)).toBeGreaterThan(999_990);
  });

  it.each([
    ['1.0007', 4_896_572.39],
    ['1.03', 4_757_281.55],
  ])('a Buy of 6,000,000 at ask %s under the CrossEx rule of 5,000,000 buys exactly the %d USDC cap in one order', async (ask, cap) => {
    const h = buyJob({ usdt: 7_000_000, gate: 0 }, 6_000_000, {
      listTickers: tickerAt('1.0006', ask),
      listCrossexRuleSymbols: seq({ body: [{ symbol: 'GATE_SPOT_USDC_USDT', maxMarketSize: '5000000' }] }),
    });

    await h.run();

    expect(spotOrderMax(Number(ask), 5_000_000)).toBe(cap);
    expect(h.count('listCrossexRuleSymbols')).toBe(1);
    expect(h.count('createCrossexOrder')).toBe(1);
    expect(quoteQty(h)).toBe(ceilCents(cap * Number(ask)));
    expect(quoteQty(h)).toBe(4_900_000);
    expect(h.jobs.read()!.steps[1]).toMatchObject({ name: 'To spot', round: 1, planned: cap });
  });

  it('a loop Buy with under 3 USDT sends no order and halts with the cash text', async () => {
    const h = buyJob({ usdt: 2.5, gate: 9 }, 11);

    await h.run();

    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.jobs.read()!).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.cashTooLow });
  });

  it('a mix Buy with under 3 USDT sends no order, drops the round, and halts at a Convert under the 11.04 minimum with nothing moved', async () => {
    const h = harness(fakeClock(), { route: 'mix', steps: [round(1, 11, 11), convert(50)] }, {
      getCrossexAccount: seq(account({ ...WHALE, usdt: 2.5, gate: 0.5 })),
    });

    await h.run();

    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.count('createCrossexConvertQuote')).toBe(0);
    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.cashTooLow, leftUsd: 11 });
    expect(job.steps.map(({ name, planned }) => ({ name, planned }))).toEqual([{ name: 'Convert', planned: 50 }]);
  });

  it.each([50, 400_000])('a mix Convert of %d with 20 USDT converts 20, keeps the rest as left, and a resume does not count it twice', async (planned) => {
    const h = harness(fakeClock(), { route: 'mix', steps: [round(1, 11), convert(planned)] }, {
      getCrossexAccount: seq(account({ ...WHALE, usdt: 20 })),
      createCrossexOrder: seq(created('o1')),
      createCrossexConvertQuote: seq(quote('q1', '19.96')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    }, (job) => {
      for (const index of [0, 1, 2]) doneStep(job, index, { venueId: `v${index}`, qty: 11, at: 0 });
      job.stepIndex = 3;
      job.fundsAt = 'HYPERLIQUID';
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest.fromAmount)).toEqual(['20']);
    expect(job.leftUsd).toBe(nearestCents(planned - 20));
    expect(job.steps[3].planned).toBe(20);
    expect(job.steps.map((step) => step.name)).not.toContain('Sell USDC');
  });

  it.each([50, 6_000_000])('a mix Convert after a round that left %d USDC in USDC · Gate adds no Sell USDC row and converts only its plan', async (gate) => {
    const h = harness(fakeClock(), { route: 'mix', steps: [round(1, 11), convert(50)] }, {
      getCrossexAccount: seq(account({ ...WHALE, usdt: 1_000, gate })),
      createCrossexConvertQuote: seq(quote('q1', '49.9')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    }, (job) => {
      for (const index of [0, 1, 2]) doneStep(job, index, { venueId: `v${index}`, qty: 11, at: 0 });
      job.stepIndex = 3;
      job.fundsAt = 'HYPERLIQUID';
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.steps.map((step) => step.name)).toEqual([...TO_USDC_STEPS, 'Convert']);
    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest.fromAmount)).toEqual(['50']);
  });

  it.each([400, 6_000_000])('a mix Convert sells only the 20 USDC the plan showed when %d USDC sits in USDC · Gate', async (gate) => {
    const h = harness(fakeClock(), { route: 'mix', steps: [round(1, 11), convert(50)] }, {
      getCrossexAccount: seq(account({ ...WHALE, usdt: 1_000, gate }), account({ ...WHALE, usdt: 1_000, gate }), account({ ...WHALE, usdt: 1_020, gate: gate - 20 })),
      createCrossexOrder: seq(created('o5')),
      getCrossexOrder: seq(order('FILLED', '20', 'o5', { executedAmount: '19.99' })),
      createCrossexConvertQuote: seq(quote('q1', '49.9')),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    }, (job) => {
      for (const index of [0, 1, 2]) doneStep(job, index, { venueId: `v${index}`, qty: 11, at: 0 });
      job.stepIndex = 3;
      job.fundsAt = 'HYPERLIQUID';
      job.idleSaleUsd = 20;
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.steps.map((step) => step.name)).toEqual([...TO_USDC_STEPS, 'Sell USDC', 'Convert']);
    expect(h.sent('createCrossexOrder').map((arg) => Number(arg.crossexOrderRequest.qty))).toEqual([20]);
    expect(job.idleSaleUsd).toBeUndefined();
  });

  it.each([100, 6_000_000])('a To spot that finds 5 USDC after a Buy of a %d round that read stale halts at the minimum and keeps the round as planned', async (planned) => {
    const clock = fakeClock();
    const h = harness(clock, { route: 'loop', steps: [round(1, planned)] }, {
      getCrossexAccount: seq(account({ ...WHALE, gate: 5 })),
    }, (job) => {
      doneStep(job, 0, { venueId: 'o1', qty: 0, at: clock.now() });
      job.stepIndex = 1;
      job.fundsAt = 'GATE';
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', stepIndex: 1, haltReason: HALT_TEXT.cashTooLow });
    expect(job.steps[1].planned).toBe(planned);
    expect(job.leftUsd).toBeUndefined();
    expect(h.count('createCrossexTransfer')).toBe(0);
  });

  it.each([30, 1_000_000, 6_000_000])('a round of %d with 15 USDC to send halts under a Gate minimum of 20 and sends nothing', async (planned) => {
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, planned)] }, {
      getCrossexAccount: seq(account({ ...WHALE, usdt: 0, gate: 15 })),
      listCrossexTransferCoins: seq({ body: [{ coin: 'USDT', minTransAmount: '1' }, { coin: 'USDC', minTransAmount: '20' }] }),
      createCrossexOrder: seq(created('o1')),
      createCrossexTransfer: seq(tx('x1')),
    });

    await h.run();

    expect(h.jobs.read()!).toMatchObject({ status: 'halted', stepIndex: 0, haltReason: HALT_TEXT.cashTooLow });
    expect(h.count('createCrossexOrder') + h.count('createCrossexTransfer')).toBe(0);
    expect(h.count('listCrossexTransferCoins')).toBe(1);
  });

  it('a round with 15 USDC to send moves it under the minimum of 11 when Gate cannot list its coin rules', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, 30)] }, {
      getCrossexAccount: seq(account({ ...WHALE, usdt: 0, gate: 15 })),
      listCrossexTransferCoins: seq(gateError(500, 'SERVER_ERROR', 'server error')),
      createCrossexTransfer: seq(tx('x1')),
      listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
    });

    await h.run();

    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.transfers().map((request) => request.amount)).toEqual(['15']);
  });

  it.each([1_000_000, 6_000_000])('a Buy of %d USDC that fills 60% moves what landed in its round, adds no round and keeps the rest as left', async (planned) => {
    const first = Math.min(planned, spotOrderMax(1.0007));
    const bought = floorCents(first * 0.6);
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, planned, planned)] }, {
      getCrossexAccount: seq(account({ ...WHALE, usdt: 8_000_000, gate: 0 }), account({ ...WHALE, usdt: 2_000_000, gate: bought })),
      listTickers: tickerAt('1.0006', '1.0007'),
      createCrossexOrder: seq(created('o1')),
      getCrossexOrder: seq(order('FILLED', String(bought))),
      createCrossexTransfer: seq(tx('x1'), tx('x2')),
      listCrossexTransfers: seq(
        rows(row('x1', 'SUCCESS', { actualReceive: String(bought) })),
        rows(row('x2', 'SUCCESS', { actualReceive: String(bought - 0.05) })),
      ),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(h.transfers().map((request) => Number(request.amount))).toEqual([bought, bought]);
    expect(toSpot(job)).toEqual([bought]);
    expect(job.steps).toHaveLength(3);
    expect(job.leftUsd).toBe(nearestCents(planned - bought));
    expect(Math.abs(sum(toSpot(job)) + job.leftUsd! - planned)).toBeLessThanOrEqual(0.01);
    expect(job.status).toBe('done');
    expect(h.count('createCrossexOrder')).toBe(1);
  });

  it('a $15 loop with 15 USDT at a 1.00099 ask keeps only the unspent USDT as not moved, as on staging', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, 15, 15)] }, {
      getCrossexAccount: seq(account({ usdt: 15, gate: 0 }), account({ usdt: 0.01, gate: 14.98 })),
      listTickers: tickerAt('1.00098', '1.00099'),
      createCrossexOrder: seq(created('o1')),
      getCrossexOrder: seq(order('FILLED', '14.98', 'o1', { executedAmount: '14.9948302', feeCoin: 'USDC', fee: '0' })),
      createCrossexTransfer: seq(tx('x1'), tx('x2')),
      listCrossexTransfers: seq(
        rows(row('x1', 'SUCCESS', { amount: '14.98', actualReceive: '14.98' })),
        rows(row('x2', 'SUCCESS', { amount: '14.98', actualReceive: '14.93' })),
      ),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.totalCostUsd).toBeCloseTo(0.0648302, 6);
    expect(job.leftUsd).toBe(0.01);
  });

  it.each([1_000_000, 6_000_000])('a Buy of %d USDC that fills 60% at a 1.0007 ask counts the spread as cost, not as not moved', async (planned) => {
    const first = Math.min(planned, spotOrderMax(1.0007));
    const bought = floorCents(first * 0.6);
    const paid = bought * 1.0007;
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, planned, planned)] }, {
      getCrossexAccount: seq(account({ ...WHALE, usdt: 8_000_000, gate: 0 }), account({ ...WHALE, usdt: 2_000_000, gate: bought })),
      listTickers: tickerAt('1.0006', '1.0007'),
      createCrossexOrder: seq(created('o1')),
      getCrossexOrder: seq(order('FILLED', String(bought), 'o1', { executedAmount: String(paid) })),
      createCrossexTransfer: seq(tx('x1'), tx('x2')),
      listCrossexTransfers: seq(
        rows(row('x1', 'SUCCESS', { amount: String(bought), actualReceive: String(bought) })),
        rows(row('x2', 'SUCCESS', { amount: String(bought), actualReceive: String(bought - 1) })),
      ),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.leftUsd).toBeCloseTo(planned - paid, 1);
    expect(job.totalCostUsd).toBeCloseTo(paid - bought + 1, 1);
    expect(bought - 1 + job.leftUsd! + job.totalCostUsd!).toBeCloseTo(planned, 1);
  });

  it('a 6000000 USDC Buy cut to the order max that fills whole keeps only the unspent USDT as not moved', async () => {
    const planned = 6_000_000;
    const first = Math.min(planned, spotOrderMax(1.0007));
    const paid = first * 1.0007;
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, planned, planned)] }, {
      getCrossexAccount: seq(account({ ...WHALE, usdt: 8_000_000, gate: 0 }), account({ ...WHALE, usdt: 8_000_000 - paid, gate: first })),
      listTickers: tickerAt('1.0006', '1.0007'),
      createCrossexOrder: seq(created('o1')),
      getCrossexOrder: seq(order('FILLED', String(first), 'o1', { executedAmount: String(paid) })),
      createCrossexTransfer: seq(tx('x1'), tx('x2')),
      listCrossexTransfers: seq(
        rows(row('x1', 'SUCCESS', { amount: String(first), actualReceive: String(first) })),
        rows(row('x2', 'SUCCESS', { amount: String(first), actualReceive: String(first - 1) })),
      ),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(first).toBeLessThan(planned);
    expect(job.status).toBe('done');
    expect(job.leftUsd).toBeCloseTo(planned - paid, 1);
    expect(first - 1 + job.leftUsd! + job.totalCostUsd!).toBeCloseTo(planned, 1);
  });

  it('a 6000000 USDC Buy cut to the order max, refused once and resumed, still keeps only the unspent USDT as not moved', async () => {
    const planned = 6_000_000;
    const first = Math.min(planned, spotOrderMax(1.0007));
    const paid = first * 1.0007;
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, planned, planned)] }, {
      getCrossexAccount: seq(account({ ...WHALE, usdt: 8_000_000, gate: 0 }), account({ ...WHALE, usdt: 8_000_000, gate: 0 }), account({ ...WHALE, usdt: 8_000_000 - paid, gate: first })),
      listTickers: tickerAt('1.0006', '1.0007'),
      createCrossexOrder: seq(gateError(400, 'BALANCE_NOT_ENOUGH', 'balance not enough'), created('o1')),
      getCrossexOrder: seq(order('FILLED', String(first), 'o1', { executedAmount: String(paid) })),
      createCrossexTransfer: seq(tx('x1'), tx('x2')),
      listCrossexTransfers: seq(
        rows(row('x1', 'SUCCESS', { amount: String(first), actualReceive: String(first) })),
        rows(row('x2', 'SUCCESS', { amount: String(first), actualReceive: String(first - 1) })),
      ),
    });

    await h.run();
    const halted = h.jobs.read()!;
    expect(halted.status).toBe('halted');
    expect(halted.steps[0].venueId).toBeNull();
    halted.status = 'running';
    halted.haltReason = null;
    h.jobs.write(halted);
    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.leftUsd).toBeCloseTo(planned - paid, 1);
    expect(first - 1 + job.leftUsd! + job.totalCostUsd!).toBeCloseTo(planned, 1);
  });

  it('a Buy in a job that tracks no cost keeps the old not moved figure', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, 15, 15)] }, {
      getCrossexAccount: seq(account({ usdt: 15, gate: 0 }), account({ usdt: 0.01, gate: 14.98 })),
      listTickers: tickerAt('1.00098', '1.00099'),
      createCrossexOrder: seq(created('o1')),
      getCrossexOrder: seq(order('FILLED', '14.98', 'o1', { executedAmount: '14.9948302' })),
      createCrossexTransfer: seq(tx('x1'), tx('x2')),
      listCrossexTransfers: seq(
        rows(row('x1', 'SUCCESS', { amount: '14.98', actualReceive: '14.98' })),
        rows(row('x2', 'SUCCESS', { amount: '14.98', actualReceive: '14.93' })),
      ),
    }, (job) => {
      job.totalCostUsd = null;
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.totalCostUsd).toBeNull();
    expect(job.leftUsd).toBe(0.02);
  });

  it('a $1,000 loop that cash cuts and then fills 60% keeps the unspent USDT as not moved', async () => {
    const budgetFit = floorCents(1_000 / 1.00099);
    const bought = floorCents(budgetFit * 0.6);
    const paid = bought * 1.00099;
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, 1_000, 1_000)] }, {
      getCrossexAccount: seq(account({ usdt: 1_000, gate: 0 }), account({ usdt: 1_000 - paid, gate: bought })),
      listTickers: tickerAt('1.00098', '1.00099'),
      createCrossexOrder: seq(created('o1')),
      getCrossexOrder: seq(order('FILLED', String(bought), 'o1', { executedAmount: String(paid) })),
      createCrossexTransfer: seq(tx('x1'), tx('x2')),
      listCrossexTransfers: seq(
        rows(row('x1', 'SUCCESS', { amount: String(bought), actualReceive: String(bought) })),
        rows(row('x2', 'SUCCESS', { amount: String(bought), actualReceive: String(bought - 1) })),
      ),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.leftUsd).toBeCloseTo(1_000 - paid, 1);
    expect(bought - 1 + job.leftUsd! + job.totalCostUsd!).toBeCloseTo(1_000, 1);
  });

  it('a $15 loop at a 0.999 ask that moves it all shows nothing as not moved', async () => {
    const h = harness(fakeClock(), { route: 'loop', steps: [round(1, 15, 15)] }, {
      getCrossexAccount: seq(account({ usdt: 100, gate: 0 }), account({ usdt: 85.015, gate: 15 })),
      listTickers: tickerAt('0.9989', '0.999'),
      createCrossexOrder: seq(created('o1')),
      getCrossexOrder: seq(order('FILLED', '15', 'o1', { executedAmount: '14.985' })),
      createCrossexTransfer: seq(tx('x1'), tx('x2')),
      listCrossexTransfers: seq(
        rows(row('x1', 'SUCCESS', { amount: '15', actualReceive: '15' })),
        rows(row('x2', 'SUCCESS', { amount: '15', actualReceive: '14.95' })),
      ),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.leftUsd ?? 0).toBe(0);
    expect(Math.abs(job.totalCostUsd! - (14.985 - 15 + 0.05))).toBeLessThanOrEqual(0.01);
  });
});

describe('runJob sends no more than the balance at size', () => {
  it.each(HAIRS)('To spot with %d in USDC · Gate moves at most that', async (cash) => {
    const clock = fakeClock();
    const h = harness(
      clock,
      { route: 'loop', steps: [round(1, cash, cash)] },
      {
        getCrossexAccount: seq(account({ ...WHALE, gate: cash })),
        createCrossexTransfer: seq(tx('x1')),
        listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
      },
      (job) => {
        doneStep(job, 0, { venueId: 'o1', qty: cash, at: clock.now() });
        job.stepIndex = 1;
        job.fundsAt = 'GATE';
      },
    );

    await h.run();

    const amount = Number(h.transfers()[0].amount);
    expect(amount).toBeLessThanOrEqual(cash);
    expect(amount).toBeGreaterThan(cash - 0.01);
  });

  it.each(HAIRS)('From Hyperliquid with %d in USDC · Hyperliquid moves at most that', async (cash) => {
    const h = harness(fakeClock(), { direction: 'toUsdt', route: 'loop', steps: [round(1, cash)] }, {
      getCrossexAccount: seq(account({ ...WHALE, hyperliquid: cash })),
      createCrossexTransfer: seq(tx('x1')),
      listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
    });

    await h.run();

    const amount = Number(h.transfers()[0].amount);
    expect(amount).toBeLessThanOrEqual(cash);
    expect(amount).toBeGreaterThan(cash - 0.01);
  });

  it.each(HAIRS)(
    'a Convert out of Hyperliquid planned at %d plus 1 sells at most the wallet in chunks of at most 500,000',
    async (cash) => {
      const book = convertBook({ hyperliquid: cash });
      const h = harness(fakeClock(), { direction: 'toUsdt', route: 'convert', steps: [convert(cash + 1)] }, book.handlers);

      await h.run();

      const job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
      const sold = h.sent('createCrossexConvertQuote').map((arg) => Number(arg.crossexConvertQuoteRequest.fromAmount));
      for (const amount of sold) expect(amount).toBeGreaterThan(0);
      for (const amount of sold) expect(amount).toBeLessThanOrEqual(CONVERT_MAX);
      expect(nearestCents(sum(sold))).toBe(floorCents(cash));
      expect(book.cash().hyperliquid).toBeGreaterThanOrEqual(0);
    },
  );

  it.each(HAIRS)('both Convert halves from Hyperliquid to Lighter planned at %d plus 1 sell at most what each wallet holds', async (cash) => {
    const book = convertBook({ hyperliquid: cash });
    const h = harness(
      fakeClock(),
      { route: 'convert', steps: [between('HYPERLIQUID', 'LIGHTER', convert(cash + 1))] },
      book.handlers,
    );

    await h.run();

    expect(h.jobs.read()!).toMatchObject({ status: 'done', fundsAt: 'LIGHTER' });
    const requests = h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest);
    const sold = requests.filter((q) => q.fromCoin === 'USDC').map((q) => Number(q.fromAmount));
    expect(requests).toHaveLength(2 * sold.length);
    for (const amount of sold) expect(amount).toBeLessThanOrEqual(PAIR_CONVERT_MAX);
    for (const q of requests) expect(Number(q.fromAmount)).toBeLessThanOrEqual(CONVERT_MAX);
    expect(nearestCents(sum(sold))).toBe(floorCents(cash));
    expect(book.cash().hyperliquid).toBeGreaterThanOrEqual(0);
    expect(book.cash().usdt).toBeGreaterThanOrEqual(0);
  });

  it.each([1_000_000, 6_000_000])('a From Hyperliquid move of %d that Gate refuses for its amount names free margin or wallet cash', async (amount) => {
    const h = harness(fakeClock(), { direction: 'toUsdt', route: 'loop', steps: [round(1, amount)] }, {
      getCrossexAccount: seq(account({ ...WHALE, hyperliquid: amount })),
      createCrossexTransfer: seq(
        gateError(422, 'TRANSFER_AMOUNT_INSUFFICIENT', `Insufficient transferAvailable, transferAvailable: ${amount - 0.5}`),
      ),
    });

    await h.run();

    expect(h.jobs.read()!).toMatchObject({
      status: 'halted',
      stepIndex: 0,
      haltReason: 'Gate refused the move: free margin or wallet cash is too low.',
    });
    expect(h.count('createCrossexTransfer')).toBe(1);
  });
});

describe('runJob Convert quote floor at size', () => {
  const convertJob = (amount: number, toAmount: (from: number) => number) =>
    harness(fakeClock(), { direction: 'toUsdt', route: 'convert', steps: [convert(amount)] }, {
      listTickers: tickerAt('1', '1'),
      getCrossexAccount: seq(account({ ...WHALE, hyperliquid: amount })),
      createCrossexConvertQuote: quotesAt(toAmount),
      createCrossexConvertOrder: ordersInTurn(),
    });

  it.each(LADDER.flatMap((amount) => [[amount, 0.997], [amount, 0.9975]]))(
    'a Convert of %d with every quote at %s of a spot price of 1 sends every chunk',
    async (amount, rate) => {
      const h = convertJob(amount, (from) => from * rate);

      await h.run();

      expect(h.jobs.read()!.status).toBe('done');
      expect(h.count('createCrossexConvertOrder')).toBe(chunkCount(amount));
    },
  );

  it.each(LADDER)('a Convert of %d with a quote one cent under 0.3%% below a spot price of 1 halts with the 0.3%% text and sends no order', async (amount) => {
    const h = convertJob(amount, (from) => nearestCents(from * 0.997) - 0.01);

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', stepIndex: 0, haltReason: 'Convert quote was more than 0.3% under the Gate spot price.' });
    expect(job.steps[0].quoteId).toBeNull();
    expect(h.count('createCrossexConvertQuote')).toBe(1);
    expect(h.count('createCrossexConvertOrder')).toBe(0);
  });

  it.each([1_000_000, 6_000_000])(
    'a Convert of %d from Hyperliquid to Lighter at a spot price of 1 halts on a poor second quote, keeps the USDT in USDT · CrossEx, and a resume sends nothing twice',
    async (amount) => {
      const clock = fakeClock();
      let quoted = 0;
      const h = harness(clock, { route: 'convert', steps: [between('HYPERLIQUID', 'LIGHTER', convert(amount))] }, {
        listTickers: tickerAt('1', '1'),
        getCrossexAccount: seq(account({ ...WHALE, hyperliquid: amount, usdt: amount })),
        createCrossexConvertQuote: quotesAt((from) => {
          quoted += 1;
          return quoted === 2 ? from * 0.99699 : floorCents(from * 0.998);
        }),
        createCrossexConvertOrder: ordersInTurn(),
      });

      await h.run();

      let job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', stepIndex: 1, fundsAt: 'CROSSEX', haltReason: HALT_TEXT.poorQuote });
      expect(job.steps[0]).toMatchObject({ status: 'done', venueId: 'c1' });
      expect(h.count('createCrossexConvertOrder')).toBe(1);

      await resumeRun(h, clock);

      job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'done', fundsAt: 'LIGHTER' });
      const sent = h.sent('createCrossexConvertOrder').map((arg) => arg.crossexConvertOrderRequest.quoteId);
      expect(sent).toHaveLength(2 * chunkCount(amount, PAIR_CONVERT_MAX));
      expect(sent.slice(0, 2)).toEqual(['q1', 'q3']);
      expect(new Set(sent).size).toBe(sent.length);
      const coins = h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest.fromCoin);
      expect(coins.slice(0, 4)).toEqual(['USDC', 'USDT', 'USDT', 'USDC']);
    },
  );
});

describe('runJob Convert quote floor at the Gate spot price', () => {
  const LIVE = { ask: 1.0009, bid: 1.0008 };
  const liveTicker = () => tickerAt('1.0008', '1.0009');
  const convertAt = (direction: Direction, amount: number, toAmount: string | ((from: number) => number), listTickers: Handler) =>
    harness(fakeClock(), { direction, route: 'convert', steps: [convert(amount)] }, {
      listTickers,
      getCrossexAccount: seq(account({ ...WHALE, usdt: amount, hyperliquid: amount })),
      createCrossexConvertQuote: quotesAt(typeof toAmount === 'string' ? () => Number(toAmount) : toAmount),
      createCrossexConvertOrder: ordersInTurn(),
    });
  const halves = (toAmounts: string[]) =>
    harness(fakeClock(), { route: 'convert', steps: [between('HYPERLIQUID', 'LIGHTER', convert(12))] }, {
      listTickers: liveTicker(),
      getCrossexAccount: seq(account({ ...WHALE, hyperliquid: 12, usdt: 0 }), account({ ...WHALE, usdt: 11.98 })),
      createCrossexConvertQuote: seq(...toAmounts.map((toAmount, index) => quote(`q${index + 1}`, toAmount))),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }, { body: { orderId: 'c2', text: 'q2' } }),
    });
  const expectSent = (h: ReturnType<typeof harness>, amount = 12) => {
    expect(h.jobs.read()!.status).toBe('done');
    expect(h.count('createCrossexConvertOrder')).toBe(chunkCount(amount));
  };
  const expectHalted = (h: ReturnType<typeof harness>) => {
    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', haltReason: 'Convert quote was more than 0.3% under the Gate spot price.' });
    expect(job.steps[0]).toMatchObject({ quoteId: null, venueId: null });
    expect(h.count('createCrossexConvertOrder')).toBe(0);
  };

  it('the floor for 12 USDT toward USDC at ask 1.0009 is 12 / 1.0009 x 0.997 = 11.9532', () => {
    expect(quoteFloor(12, 'USDC', LIVE)).toBeCloseTo(11.9532, 4);
  });

  it('the floor for 12 USDC toward USDT at bid 1.0008 is 12 x 1.0008 x 0.997 = 11.9736, and at bid 0.999 it is 11.9520', () => {
    expect(quoteFloor(12, 'USDT', LIVE)).toBeCloseTo(11.9736, 4);
    expect(quoteFloor(12, 'USDT', { ask: 1.0001, bid: 0.999 })).toBeCloseTo(11.952, 4);
  });

  it.each([null, { ask: NaN, bid: NaN }, { ask: 0, bid: -1 }, { ask: Infinity, bid: Infinity }])(
    'with no usable ticker (%o) the floor is 12 x 0.997 both ways',
    (ticker) => {
      expect(QUOTE_FLOOR).toBe(0.997);
      expect(quoteFloor(12, 'USDC', ticker)).toBe(12 * QUOTE_FLOOR);
      expect(quoteFloor(12, 'USDT', ticker)).toBe(12 * QUOTE_FLOOR);
    },
  );

  it('toward USDC at ask 1.0009, a quote of 11.9664 for 12 USDT sends', async () => {
    const h = convertAt('toUsdc', 12, '11.9664', liveTicker());
    await h.run();
    expectSent(h);
    expect(h.sequence.slice(-3)).toEqual(['listTickers', 'createCrossexConvertQuote', 'createCrossexConvertOrder']);
  });

  it('toward USDC at ask 1.0009, a quote of 11.95 for 12 USDT halts with the spot price text and sends no order', async () => {
    const h = convertAt('toUsdc', 12, '11.95', liveTicker());
    await h.run();
    expectHalted(h);
  });

  it('toward USDT at bid 1.0008, a quote of 11.9856 for 12 USDC sends', async () => {
    const h = convertAt('toUsdt', 12, '11.9856', liveTicker());
    await h.run();
    expectSent(h);
  });

  it('toward USDT at bid 1.0008, a quote of 11.97 for 12 USDC halts and sends no order', async () => {
    const h = convertAt('toUsdt', 12, '11.97', liveTicker());
    await h.run();
    expectHalted(h);
  });

  it('toward USDT at bid 0.999, a quote of 11.96 for 12 USDC sends', async () => {
    const h = convertAt('toUsdt', 12, '11.96', tickerAt('0.999', '1.0001'));
    await h.run();
    expectSent(h);
  });

  it('toward USDC at ask 1.0009, a quote of 11.9592 for 12 USDT, 0.25% under spot, now sends', async () => {
    const h = convertAt('toUsdc', 12, '11.9592', liveTicker());
    await h.run();
    expectSent(h);
  });

  it('toward USDT at bid 1.0008, a quote of 11.9796 for 12 USDC, 0.25% under spot, now sends', async () => {
    const h = convertAt('toUsdt', 12, '11.9796', liveTicker());
    await h.run();
    expectSent(h);
  });

  it('toward USDT at bid 1.0008, a quote of 11.9735 for 12 USDC, just under the 0.3% floor of 11.9736, halts', async () => {
    const h = convertAt('toUsdt', 12, '11.9735', liveTicker());
    await h.run();
    expectHalted(h);
  });

  it('a first half from Hyperliquid is checked against the bid: 11.97 for 12 USDC halts under the bid floor of 11.9736, though it clears the ask floor of 11.9532', async () => {
    const h = halves(['11.97']);
    await h.run();
    expectHalted(h);
  });

  it('a second half into Lighter is checked against the ask: 11.95 for 11.98 USDT sends, though it is under the bid floor of 11.9536', async () => {
    const h = halves(['11.9856', '11.95']);
    await h.run();
    expect(h.jobs.read()!.status).toBe('done');
    expect(h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest.fromAmount)).toEqual(['12', '11.98']);
    expect(h.count('createCrossexConvertOrder')).toBe(2);
  });

  it('a second half into Lighter at 11.93 for 11.98 USDT halts under the ask floor of 11.9333 and keeps the USDT', async () => {
    const h = halves(['11.9856', '11.93']);
    await h.run();
    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', stepIndex: 1, fundsAt: 'CROSSEX', haltReason: HALT_TEXT.poorQuote });
    expect(job.steps[1]).toMatchObject({ quoteId: null, venueId: null });
    expect(h.count('createCrossexConvertOrder')).toBe(1);
  });

  const liveRow = { body: [{ highestBid: '1.0008', lowestAsk: '1.0009' }] };
  const overFloor =
    (direction: Direction, cents = 0.01) =>
    (from: number): number =>
      floorCents(quoteFloor(from, direction === 'toUsdc' ? 'USDC' : 'USDT', LIVE)) + cents;
  const expectNoPrice = (h: ReturnType<typeof harness>) => {
    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', stepIndex: 0, haltReason: HALT_TEXT.noPrice });
    expect(job.haltReason).toBe('Could not read the Gate spot price to check the Convert quote. Press Resume to try again.');
    expect(job.steps[0]).toMatchObject({ quoteId: null, venueId: null, qty: null });
    expect(h.count('createCrossexConvertQuote')).toBe(0);
    expect(h.count('createCrossexConvertOrder')).toBe(0);
    expect(h.onHalt).toHaveBeenCalledTimes(1);
  };

  it.each(LADDER.flatMap((amount): [Direction, number][] => [['toUsdc', amount], ['toUsdt', amount]]))(
    'a Convert %s of %d whose first ticker read throws waits one poll, reads again, and converts each chunk once, 2 s apart',
    async (direction, amount) => {
      const h = convertAt(direction, amount, overFloor(direction), seq(networkError, liveRow));
      const sleep = vi.spyOn(h.deps, 'sleep');

      await h.run();

      expectSent(h, amount);
      expect(h.count('createCrossexConvertQuote')).toBe(chunkCount(amount));
      expect(sleep.mock.calls).toEqual([[POLL_MS], ...Array(chunkCount(amount) - 1).fill([CONVERT_GAP_MS])]);
      expect(h.sequence.filter((name) => name !== 'getCrossexAccount').slice(0, 4)).toEqual([
        'listTickers',
        'listTickers',
        'createCrossexConvertQuote',
        'createCrossexConvertOrder',
      ]);
    },
  );

  it.each(
    LADDER.flatMap((amount): [string, Direction, number, Handler][] => [
      ['throws', 'toUsdc', amount, seq(networkError)],
      ['throws', 'toUsdt', amount, seq(networkError)],
      ['has no row', 'toUsdc', amount, seq({ body: [] })],
      ['has no row', 'toUsdt', amount, seq({ body: [] })],
    ]),
  )('a ticker read that %s twice halts a Convert %s of %d with the price text and asks for no quote', async (_name, direction, amount, listTickers) => {
    const h = convertAt(direction, amount, overFloor(direction), listTickers);

    await h.run();

    expectNoPrice(h);
    expect(h.count('listTickers')).toBe(2);
  });

  it.each(
    LADDER.flatMap((amount): [Direction, number, string, string][] => [
      ['toUsdt', amount, 'NaN', '1.0009'],
      ['toUsdt', amount, '0', '1.0009'],
      ['toUsdc', amount, '1.0008', 'NaN'],
      ['toUsdc', amount, '1.0008', '-1'],
    ]),
  )('a Convert %s of %d halts with the price text when the price it needs is bad: bid %s, ask %s', async (direction, amount, bid, ask) => {
    const h = convertAt(direction, amount, overFloor(direction), tickerAt(bid, ask));

    await h.run();

    expectNoPrice(h);
  });

  it.each([
    ['toUsdc', 'NaN', '1.0009'],
    ['toUsdt', '1.0008', 'NaN'],
  ] as [Direction, string, string][])('a Convert %s of 6000000 does not need the other price: bid %s, ask %s converts each chunk once', async (direction, bid, ask) => {
    const h = convertAt(direction, 6_000_000, overFloor(direction), tickerAt(bid, ask));

    await h.run();

    expectSent(h, 6_000_000);
  });

  it.each(LADDER.flatMap((amount): [Direction, number][] => [['toUsdc', amount], ['toUsdt', amount]]))(
    'a Resume after the price halt on a Convert %s of %d reads the price again and converts each chunk once',
    async (direction, amount) => {
      const h = convertAt(direction, amount, overFloor(direction), seq(networkError, networkError, liveRow));
      await h.run();
      expectNoPrice(h);

      await resumeRun(h, { now: h.deps.now, sleep: h.deps.sleep });

      expectSent(h, amount);
      expect(h.count('createCrossexConvertQuote')).toBe(chunkCount(amount));
      expect(h.count('listTickers')).toBe(2 + chunkCount(amount));
      expect(h.sent('createCrossexConvertQuote')[0].crossexConvertQuoteRequest.fromAmount).toBe(String(firstChunk(amount)));
    },
  );

  it.each([...LADDER, ...HAIRS].flatMap((amount): [Direction, number][] => [['toUsdc', amount], ['toUsdt', amount]]))(
    'a Convert %s of %d sends every chunk quoted a cent over the spot floor and halts the first chunk quoted a cent under it',
    async (direction, amount) => {
      const sent = floorCents(amount);
      const floor = quoteFloor(sent, direction === 'toUsdc' ? 'USDC' : 'USDT', LIVE);
      const formula = direction === 'toUsdc' ? (sent / 1.0009) * 0.997 : sent * 1.0008 * 0.997;
      expect(Math.abs(floor - formula)).toBeLessThan(0.01);
      const over = convertAt(direction, amount, overFloor(direction), liveTicker());
      await over.run();
      expectSent(over, amount);
      expect(Number(over.sent('createCrossexConvertQuote')[0].crossexConvertQuoteRequest.fromAmount)).toBe(firstChunk(amount));
      const under = convertAt(direction, amount, overFloor(direction, -0.01), liveTicker());
      await under.run();
      expectHalted(under);
    },
  );
});

describe('JobFile', () => {
  const dir = () => fs.mkdtempSync(path.join(tmpdir(), 'rebalance-'));
  const loopJob = () =>
    newJob(
      { route: 'loop', steps: [{ ...round(1, 12, 12), ...MOVE.toUsdc }], amount: 12, costUsd: 0, target: [], userId: null },
      1_000_000,
    );

  it('reads null when no file exists', () => {
    expect(new JobFile(dir()).read()).toBeNull();
  });

  it('reads null and says so once when the file is not a job', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const d = dir();
      const { steps: _steps, ...noSteps } = loopJob();
      fs.writeFileSync(path.join(d, 'rebalance.json'), JSON.stringify(noSteps));
      const jobs = new JobFile(d);
      expect(jobs.read()).toBeNull();
      expect(jobs.read()).toBeNull();
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0][0])).toContain('treating as no job');

      fs.writeFileSync(path.join(d, 'rebalance.json'), '{not json');
      expect(new JobFile(d).read()).toBeNull();

      const bogus = loopJob();
      bogus.steps[1].name = 'Bogus';
      fs.writeFileSync(path.join(d, 'rebalance.json'), JSON.stringify(bogus));
      expect(new JobFile(d).read()).toBeNull();

      const wrongIndex = { ...loopJob(), stepIndex: 3 };
      fs.writeFileSync(path.join(d, 'rebalance.json'), JSON.stringify(wrongIndex));
      expect(new JobFile(d).read()).toBeNull();
      expect(error).toHaveBeenCalledTimes(4);
    } finally {
      error.mockRestore();
    }
  });
});

const BOOK_BODY = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../fixtures/gate/spot-order-book-usdc-usdt.json'), 'utf8'),
) as unknown;
const BOOK_ASK = 1.0008;
const BOOK_DEPTH = { ask: BOOK_ASK, ...bookLevels(BOOK_BODY) };

const toSpot = (job: Job) => job.steps.filter((step) => step.name === 'To spot').map((step) => step.planned ?? 0);
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

describe('runJob Buy USDC priced from the order book', () => {
  const bookJob = (
    steps: Planned[],
    over: Parameters<typeof account>[0],
    extra: Record<string, Handler> = {},
    clock = fakeClock(),
  ) =>
    harness(clock, { route: 'loop', steps }, {
      getCrossexAccount: seq(account({ ...WHALE, ...over })),
      listTickers: tickerAt('1.0007', '1.0008'),
      listOrderBook: seq({ body: BOOK_BODY }),
      createCrossexOrder: seq(created('o1')),
      getCrossexOrder: seq(order('REJECT', '0')),
      ...extra,
    });
  const quoteQty = (h: ReturnType<typeof harness>) => Number(h.sent('createCrossexOrder')[0].crossexOrderRequest.quoteQty);
  const sent = spotOrderMax(BOOK_ASK);

  it.each([
    [1_000_000, 1_000_000],
    [6_000_000, sent],
  ])('a Buy of %d USDC sends the walked cost of %d USDC and no more than the USDT cash', async (planned, bought) => {
    const h = bookJob([round(1, planned, planned)], { usdt: 7_000_000, gate: 0 });

    await h.run();

    expect(h.calls.listOrderBook).toEqual(['USDC_USDT']);
    expect(bought).toBeLessThanOrEqual(spotOrderMax(BOOK_ASK));
    expect(quoteQty(h)).toBe(ceilCents(buyCostUsdt(bought, BOOK_DEPTH)));
    expect(quoteQty(h)).toBeGreaterThanOrEqual(ceilCents(bought * BOOK_ASK));
    expect(quoteQty(h)).toBeLessThanOrEqual(7_000_000);
  });

  it('a Buy of 1,000,000 USDC pays the top ask, 1,000,800', async () => {
    const h = bookJob([round(1, 1_000_000, 1_000_000)], { usdt: 7_000_000, gate: 0 });

    await h.run();

    expect(quoteQty(h)).toBe(1_000_800);
  });

  it.each([1_000_000, 4_900_000])('a Buy of 6,000,000 with %d USDT spends at most the cash at the walked price', async (usdt) => {
    const h = bookJob([round(1, 6_000_000, 6_000_000)], { usdt, gate: 0 });

    await h.run();

    expect(quoteQty(h)).toBeLessThanOrEqual(usdt);
    expect(quoteQty(h)).toBeGreaterThan(usdt - 10);
    expect(buyableUsdc(quoteQty(h), BOOK_DEPTH)).toBeLessThanOrEqual(sent);
  });

  it.each([1_000_000, 6_000_000])('a Buy of %d USDC with the book read failing sends the USDC times the ask', async (planned) => {
    const h = bookJob([round(1, planned, planned)], { usdt: 7_000_000, gate: 0 }, {
      listOrderBook: seq(gateError(500, 'SERVER_ERROR', 'server error')),
    });

    await h.run();

    expect(h.count('listOrderBook')).toBe(1);
    expect(quoteQty(h)).toBe(ceilCents(Math.min(planned, sent) * BOOK_ASK));
  });

  it('a $6,000,000 plan made at ask 1.0007 and sent at ask 1.0008 keeps the cut as left before the send and adds no round', async () => {
    const first = spotOrderMax(1.0007);
    const second = floorCents(6_000_000 - first);
    const cut = nearestCents(first - sent);
    let atSend: Job | null = null;
    const h = bookJob([round(1, first, first), round(2, second, second)], { usdt: 7_000_000, gate: 0 }, {
      createCrossexOrder: async () => {
        atSend = h.jobs.read();
        return created('o1');
      },
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(cut).toBeGreaterThanOrEqual(11);
    expect(toSpot(atSend!)).toEqual([sent, second]);
    expect(atSend!.leftUsd).toBe(cut);
    expect(toSpot(job)).toEqual([sent, second]);
    expect(job.leftUsd).toBe(cut);
    expect(job.steps.map((step) => step.round)).toEqual([1, 1, 1, 2, 2, 2]);
    expect(Math.abs(sum(toSpot(job)) + cut - 6_000_000)).toBeLessThanOrEqual(0.01);
    expect(quoteQty(h)).toBe(ceilCents(buyCostUsdt(sent, BOOK_DEPTH)));
  });

  it('a cut of 5 USDC adds no Convert and no round and keeps 5 as left', async () => {
    const planned = nearestCents(sent + 5);
    const h = bookJob([round(1, planned, planned)], { usdt: 7_000_000, gate: 0 });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.steps.map(({ name, round: n, planned: p }) => ({ name, round: n, planned: p }))).toEqual([
      { name: 'Buy USDC', round: 1, planned },
      { name: 'To spot', round: 1, planned: sent },
      { name: 'To Hyperliquid', round: 1, planned: sent },
    ]);
    expect(job.leftUsd).toBe(5);
  });

  it('a resume after a cut Buy sends no second Buy for the first round and keeps the cut as left', async () => {
    const clock = fakeClock();
    const first = spotOrderMax(1.0007);
    const second = floorCents(6_000_000 - first);
    const h = bookJob([round(1, first, first), round(2, second, second)], { usdt: 7_000_000, gate: 0 }, {
      getCrossexOrder: seq(gateError(400, 'INVALID_PARAM_VALUE', 'refused by the test'), order('FILLED', String(sent))),
    }, clock);

    await h.run();
    expect(h.jobs.read()!).toMatchObject({ status: 'halted', stepIndex: 0 });
    await resumeRun(h, clock);

    const job = h.jobs.read()!;
    expect(h.count('createCrossexOrder')).toBe(1);
    expect(job).toMatchObject({ status: 'halted', stepIndex: 1, haltReason: HALT_TEXT.timeout });
    expect(toSpot(job)).toEqual([sent, second]);
    expect(job.leftUsd).toBe(nearestCents(first - sent));
  });
});

describe('runJob Buy USDC that fills short', () => {
  const ASK = 1.0007;
  const plannedFor = (amount: number): Planned[] => {
    const first = Math.min(amount, spotOrderMax(ASK));
    const second = floorCents(amount - first);
    return second > 0 ? [round(1, first, first), round(2, second, second)] : [round(1, amount, amount)];
  };
  const usdcFor = (spend: number): number =>
    Math.floor((Math.round(spend * 100) * 10_000) / Math.round(ASK * 10_000)) / 100;
  const shortBy = (share: number) => (usdc: number, n: number): number => (n === 0 ? floorCents(usdc * share) : usdc);
  const missBy = (miss: number) => (usdc: number, n: number): number => (n === 0 ? nearestCents(usdc - miss) : usdc);
  const whole = (usdc: number): number => usdc;
  const named = (job: Job, name: string) => job.steps.filter((step) => step.name === name);
  const moved = (job: Job) => named(job, 'To spot').map((step) => step.qty ?? 0);
  type Lag = { lag?: number; hide?: number; failed?: number; held?: number; stale?: number };
  const roundsOf = (count: number) => Array.from({ length: count }, (_, index) => [index + 1, index + 1, index + 1]).flat();

  function gateFake(usdt: number, fill: (usdc: number, n: number) => number, over: Lag) {
    let cash = usdt;
    let gate = over.held ?? 0;
    let hidden = 0;
    let unseen = 0;
    let reads = 0;
    const orders = new Map<string, number>();
    const moves: { id: string; amount: number; ok: boolean }[] = [];
    const handlers: Record<string, Handler> = {
      listTickers: tickerAt('1.0006', String(ASK)),
      getCrossexAccount: async () => {
        unseen = Math.min(unseen, over.lag ?? 0);
        const seen = unseen > 0 ? nearestCents(gate - floorCents(hidden * (over.hide ?? 1))) : gate;
        const ghost = reads === 0 ? (over.stale ?? 0) : 0;
        reads += 1;
        unseen -= 1;
        return account({ ...WHALE, usdt: cash, gate: nearestCents(seen + ghost) });
      },
      createCrossexOrder: async (arg: RequestOf<'createCrossexOrder'>) => {
        const spend = Number(arg.crossexOrderRequest.quoteQty);
        const orderId = `o${orders.size + 1}`;
        hidden = fill(usdcFor(spend), orders.size);
        orders.set(orderId, hidden);
        cash = nearestCents(cash - spend);
        gate = nearestCents(gate + hidden);
        unseen = over.lag ?? 0;
        return created(orderId);
      },
      getCrossexOrder: async (id: string) => order('FILLED', String(orders.get(id)), id),
      createCrossexTransfer: async (arg: RequestOf<'createCrossexTransfer'>) => {
        const { amount, from } = arg.crossexTransferRequest;
        const ok = moves.length >= (over.failed ?? 0);
        moves.push({ id: `x${moves.length + 1}`, amount: Number(amount), ok });
        if (ok && from === 'CROSSEX_GATE') gate = nearestCents(gate - Number(amount));
        return tx(`x${moves.length}`);
      },
      listCrossexTransfers: async () =>
        rows(...moves.map((move) => row(move.id, move.ok ? 'SUCCESS' : 'FAILED', { actualReceive: String(move.amount) }))),
      createCrossexConvertQuote: async (arg: RequestOf<'createCrossexConvertQuote'>) =>
        quote('q1', String(Number(arg.crossexConvertQuoteRequest.fromAmount) * 0.998)),
      createCrossexConvertOrder: seq({ body: { orderId: 'c1', text: 'q1' } }),
    };
    return handlers;
  }

  const shortJob = (
    amount: number,
    fill: (usdc: number, n: number) => number,
    over: Lag = {},
    route: RouteName = 'loop',
    extra: Planned[] = [],
  ) => {
    const clock = fakeClock();
    const sleep = vi.fn(clock.sleep);
    const handlers = gateFake(2 * amount + 100, fill, over);
    const place = handlers.createCrossexOrder;
    const before: (number | undefined)[] = [];
    const h = harness({ now: clock.now, sleep }, { route, steps: [...plannedFor(amount), ...extra] }, {
      ...handlers,
      createCrossexOrder: async (arg: never) => {
        const onDisk = JSON.parse(fs.readFileSync(path.join(h.dir, 'rebalance.json'), 'utf8')) as Job;
        before.push(onDisk.steps[onDisk.stepIndex].cashBefore);
        return place(arg);
      },
    });
    const restart = async (edit: (job: Job) => void = () => undefined) => {
      const file = path.join(h.dir, 'rebalance.json');
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Job;
      edit(raw);
      fs.writeFileSync(file, JSON.stringify(raw));
      const jobs = new JobFile(h.dir, clock.now);
      jobs.haltIfRunning();
      const loaded = structuredClone(jobs.read()!);
      const job = jobs.read()!;
      job.status = 'running';
      job.haltReason = null;
      job.steps[job.stepIndex].startedAt = clock.now();
      jobs.write(job);
      await runJob({ ...h.deps, jobs });
      return { loaded, jobs };
    };
    return { ...h, clock, sleep, over, before, restart, resume: () => resumeRun(h, clock) };
  };
  const heldFor = (amount: number, share: number): number => floorCents(plannedFor(amount)[0].move * share);

  it.each(LADDER)('a Buy of %d USDC that fills 60% moves what landed, adds no round and keeps the missing 40% as left', async (amount) => {
    const h = shortJob(amount, shortBy(0.6));
    const planned = h.job.steps.length;

    await h.run();

    const job = h.jobs.read()!;
    const rounds = plannedFor(amount);
    const landed = floorCents(rounds[0].move * 0.6);
    const left = nearestCents(rounds[0].move - landed);
    expect(job.status).toBe('done');
    expect(job.steps).toHaveLength(planned);
    expect(toSpot(job)).toEqual([landed, ...rounds.slice(1).map((step) => step.move)]);
    expect(job.steps.map((step) => step.round)).toEqual(roundsOf(rounds.length));
    expect(job.leftUsd).toBe(left);
    expect(Math.abs(sum(toSpot(job)) + left - amount)).toBeLessThanOrEqual(0.01);
    expect(Math.abs(sum(moved(job)) + left - amount)).toBeLessThanOrEqual(0.01);
    expect(h.count('createCrossexOrder')).toBe(rounds.length);
    expect(h.count('createCrossexTransfer')).toBe(2 * rounds.length);
    expect(new Set(job.steps.map((step) => step.venueId)).size).toBe(job.steps.length);
  });

  it.each(LADDER.flatMap((amount) => [[amount, 11], [amount, 10.99], [amount, 5], [amount, 1]]))(
    'a Buy of %d USDC that lands %d USDC short sends what landed, adds no round and no Convert, and keeps the miss as left',
    async (amount, miss) => {
      const h = shortJob(amount, missBy(miss));

      await h.run();

      const job = h.jobs.read()!;
      const rounds = plannedFor(amount);
      expect(job.status).toBe('done');
      expect(job.steps).toHaveLength(3 * rounds.length);
      expect(toSpot(job)).toEqual([nearestCents(rounds[0].move - miss), ...rounds.slice(1).map((step) => step.move)]);
      expect(named(job, 'Convert')).toHaveLength(0);
      expect(h.count('createCrossexConvertQuote')).toBe(0);
      expect(job.leftUsd).toBe(miss);
      expect(Math.abs(sum(moved(job)) + miss - amount)).toBeLessThanOrEqual(0.01);
      expect(h.count('createCrossexOrder')).toBe(rounds.length);
    },
  );

  it.each(LADDER.flatMap((amount) => [[amount, 0.99], [amount, 0.01]]))(
    'a Buy of %d USDC that lands %d USDC short, under 1 USDC, sends what landed and adds nothing',
    async (amount, miss) => {
      const h = shortJob(amount, missBy(miss));

      await h.run();

      const job = h.jobs.read()!;
      const rounds = plannedFor(amount);
      expect(job.status).toBe('done');
      expect(job.steps).toHaveLength(3 * rounds.length);
      expect(toSpot(job)).toEqual([nearestCents(rounds[0].move - miss), ...rounds.slice(1).map((step) => step.move)]);
      expect(h.count('createCrossexOrder')).toBe(rounds.length);
    },
  );

  it.each(LADDER.flatMap((amount) => [[amount, 1], [amount, 0.4]]))(
    'a Buy of %d USDC that Gate shows one read late, with a share of %d missing, adds no round, waits once, and moves it all',
    async (amount, hide) => {
      const h = shortJob(amount, whole, { lag: 1, hide });

      await h.run();

      const job = h.jobs.read()!;
      const rounds = plannedFor(amount).map((step) => step.move);
      expect(job.status).toBe('done');
      expect(job.steps).toHaveLength(3 * rounds.length);
      expect(toSpot(job)).toEqual(rounds);
      expect(moved(job)).toEqual(rounds);
      expect(h.sleep).toHaveBeenCalledTimes(rounds.length);
      expect(h.sleep).toHaveBeenCalledWith(POLL_MS);
    },
  );

  it.each(LADDER)('a Buy of %d USDC that Gate never shows halts To spot with the timeout text and sends nothing', async (amount) => {
    const h = shortJob(amount, whole, { lag: Infinity });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', stepIndex: 1, haltReason: HALT_TEXT.timeout });
    expect(job.steps).toHaveLength(3 * plannedFor(amount).length);
    expect(toSpot(job)).toEqual(plannedFor(amount).map((step) => step.move));
    expect(named(job, 'Convert')).toHaveLength(0);
    expect(h.count('createCrossexOrder')).toBe(1);
    expect(h.count('createCrossexTransfer')).toBe(0);
  });

  it.each(LADDER.flatMap((amount) => [[amount, 0.5, 3], [amount, 0.9, 90], [amount, 0.6, 200]]))(
    'a Buy of %d USDC with a share of %d of the round already in USDC · Gate, shown %d s late, adds no round and moves the old cash and the fill',
    async (amount, share, lag) => {
      const held = heldFor(amount, share);
      const h = shortJob(amount, whole, { lag, held });

      await h.run();

      const job = h.jobs.read()!;
      const rounds = plannedFor(amount).map((step) => step.move);
      expect(job.status).toBe('done');
      expect(job.steps).toHaveLength(3 * rounds.length);
      expect(named(job, 'Convert')).toHaveLength(0);
      expect(toSpot(job)).toEqual(rounds);
      expect(moved(job)).toEqual(rounds);
      expect(h.transfers().map((request) => Number(request.amount))).toEqual(rounds.flatMap((move) => [move, move]));
      expect(named(job, 'Buy USDC')[0].qty).toBe(nearestCents(rounds[0] - held));
      expect(h.count('createCrossexOrder')).toBe(rounds.length);
      expect(h.before).toEqual([held, ...rounds.slice(1).map(() => 0)]);
      expect(h.sleep).toHaveBeenCalledTimes(lag * rounds.length);
      expect(h.onHalt).not.toHaveBeenCalled();
    },
  );

  it.each(LADDER.flatMap((amount) => [[amount, 0.3], [amount, 11], [amount, 5]]))(
    'a Buy of %d USDC read with a stale %d extra in USDC · Gate waits 120 s, sends what is there, adds no round or Convert, and keeps the gap as left',
    async (amount, extra) => {
      const rounds = plannedFor(amount).map((step) => step.move);
      const stale = extra < 1 ? floorCents(rounds[0] * extra) : extra;
      const held = heldFor(amount, 0.2);
      const h = shortJob(amount, whole, { held, stale });

      await h.run();

      const job = h.jobs.read()!;
      expect(job.status).toBe('done');
      expect(h.onHalt).not.toHaveBeenCalled();
      expect(h.before[0]).toBe(nearestCents(held + stale));
      expect(named(job, 'Buy USDC')[0].qty).toBe(nearestCents(rounds[0] - held - stale));
      expect(h.sleep).toHaveBeenCalledTimes(BALANCE_LAG_MS / POLL_MS);
      expect(toSpot(job)).toEqual([nearestCents(rounds[0] - stale), ...rounds.slice(1)]);
      expect(Number(h.transfers()[0].amount)).toBe(nearestCents(rounds[0] - stale));
      expect(job.steps.map((step) => step.round)).toEqual(roundsOf(rounds.length));
      expect(named(job, 'Convert')).toHaveLength(0);
      expect(job.leftUsd).toBe(stale);
      expect(h.count('createCrossexOrder')).toBe(rounds.length);
      expect(Math.abs(sum(moved(job)) + stale - amount)).toBeLessThanOrEqual(0.01);
    },
  );

  it.each(LADDER.flatMap((amount) => [[amount, 121, 0.6], [amount, 200, 0.4]]))(
    'a Buy of %d USDC with 60% already in USDC · Gate and a share of the fill hidden for %d s, share %d, stops waiting at 120 s, adds no round, and keeps the hidden part as left',
    async (amount, lag, hide) => {
      const rounds = plannedFor(amount).map((step) => step.move);
      const held = heldFor(amount, 0.6);
      const cut = floorCents(nearestCents(rounds[0] - held) * hide);
      const fundsRound2 = amount === 6_000_000 && lag === 121;
      const h = shortJob(amount, whole, { lag, hide, held });

      await h.run();

      const job = h.jobs.read()!;
      const bought = sum(named(job, 'Buy USDC').map((step) => step.qty ?? 0));
      expect(job.status).toBe('done');
      expect(h.onHalt).not.toHaveBeenCalled();
      expect(toSpot(job)).toEqual([nearestCents(rounds[0] - cut), ...rounds.slice(1)]);
      expect(job.steps).toHaveLength(3 * rounds.length);
      expect(named(job, 'Convert')).toHaveLength(0);
      expect(job.leftUsd).toBe(cut);
      if (fundsRound2) expect(cut).toBeGreaterThanOrEqual(rounds[1]);
      expect(h.count('createCrossexOrder')).toBe(rounds.length - (fundsRound2 ? 1 : 0));
      expect(Math.abs(sum(moved(job)) + cut - amount)).toBeLessThanOrEqual(0.01);
      expect(nearestCents(held + bought - sum(moved(job)))).toBe(nearestCents(cut - (fundsRound2 ? rounds[1] : 0)));
      expect(h.sleep.mock.calls.length).toBeGreaterThanOrEqual(BALANCE_LAG_MS / POLL_MS);
    },
  );

  it.each(LADDER.flatMap((amount) => [[amount, 11], [amount, 5]]))(
    'a Buy of %d USDC with 60% of the round already in USDC · Gate that lands %d USDC short, shown 3 reads late, adds no round or Convert and keeps the miss as left once',
    async (amount, miss) => {
      const held = heldFor(amount, 0.6);
      const h = shortJob(amount, missBy(miss), { lag: 3, held });

      await h.run();

      const job = h.jobs.read()!;
      const rounds = plannedFor(amount).map((step) => step.move);
      expect(job.status).toBe('done');
      expect(toSpot(job)).toEqual([nearestCents(rounds[0] - miss), ...rounds.slice(1)]);
      expect(job.steps.map((step) => step.round)).toEqual(roundsOf(rounds.length));
      expect(named(job, 'Convert')).toHaveLength(0);
      expect(h.count('createCrossexConvertQuote')).toBe(0);
      expect(job.leftUsd).toBe(miss);
      expect(h.count('createCrossexOrder')).toBe(rounds.length);
      expect(Math.abs(sum(moved(job)) + miss - amount)).toBeLessThanOrEqual(0.01);
      expect(h.before[0]).toBe(held);
      expect(h.sleep).toHaveBeenCalledTimes(3 * rounds.length);
    },
  );

  it.each(LADDER)(
    'a Buy of %d USDC with 60% already in USDC · Gate and a fill hidden past the step timeout halts with the timeout text, and a Resume waits again and moves the old cash and the fill with no second Buy',
    async (amount) => {
      const rounds = plannedFor(amount).map((step) => step.move);
      const held = heldFor(amount, 0.6);
      const h = shortJob(amount, whole, { lag: Infinity, held });
      await h.run();
      const halted = h.jobs.read()!;
      expect(halted).toMatchObject({ status: 'halted', stepIndex: 1, haltReason: HALT_TEXT.timeout });
      expect(halted.steps).toHaveLength(3 * rounds.length);
      expect(h.count('createCrossexTransfer')).toBe(0);
      const slept = h.sleep.mock.calls.length;
      h.over.lag = 50;

      await h.resume();

      const job = h.jobs.read()!;
      expect(job.status).toBe('done');
      expect(job.steps).toHaveLength(3 * rounds.length);
      expect(toSpot(job)).toEqual(rounds);
      expect(moved(job)).toEqual(rounds);
      expect(Number(h.transfers()[0].amount)).toBe(rounds[0]);
      expect(h.count('createCrossexOrder')).toBe(rounds.length);
      expect(h.sleep.mock.calls.length - slept).toBe(50 * rounds.length);
      expect(h.onHalt).toHaveBeenCalledTimes(1);
    },
  );

  it.each(LADDER)(
    'a Buy of %d USDC read with a stale extra equal to the fill waits to the step timeout and halts, and each Resume waits to the timeout and halts again with nothing sent',
    async (amount) => {
      const rounds = plannedFor(amount).map((step) => step.move);
      const stale = floorCents((rounds[0] - heldFor(amount, 0.2)) / 2);
      const held = nearestCents(rounds[0] - 2 * stale);
      const h = shortJob(amount, whole, { held, stale });

      await h.run();

      let job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', stepIndex: 1, haltReason: HALT_TEXT.timeout });
      expect(job.steps[0]).toMatchObject({ qty: stale, cashBefore: nearestCents(held + stale) });
      expect(job.steps).toHaveLength(3 * rounds.length);

      await h.resume();

      job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', stepIndex: 1, haltReason: HALT_TEXT.timeout });
      expect(job.steps).toHaveLength(3 * rounds.length);
      expect(h.count('createCrossexOrder')).toBe(1);
      expect(h.count('createCrossexTransfer')).toBe(0);
      expect(h.onHalt).toHaveBeenCalledTimes(2);
    },
  );

  it.each(LADDER.flatMap((amount) => [[amount, 0.7, 0], [amount, 0.9, 0.2]]))(
    'a round of %d USDC whose Buy is skipped on a stale read, with %d of it really in USDC · Gate, moves that, adds no round or Convert and keeps the rest as left',
    async (amount, share, over) => {
      const rounds = plannedFor(amount).map((step) => step.move);
      const held = heldFor(amount, share);
      const stale = over > 0 ? floorCents(rounds[0] * over) : nearestCents(rounds[0] - held);
      const cut = nearestCents(rounds[0] - held);
      const h = shortJob(amount, whole, { held, stale });

      await h.run();

      const job = h.jobs.read()!;
      expect(held + stale).toBeGreaterThanOrEqual(rounds[0]);
      expect(job.status).toBe('done');
      expect(h.onHalt).not.toHaveBeenCalled();
      expect(job.steps[0]).toMatchObject({ name: 'Buy USDC', qty: 0, venueId: null, cashBefore: nearestCents(held + stale) });
      expect(job.steps).toHaveLength(3 * rounds.length);
      expect(toSpot(job)).toEqual([held, ...rounds.slice(1)]);
      expect(named(job, 'Convert')).toHaveLength(0);
      expect(job.leftUsd).toBe(cut);
      expect(h.count('createCrossexOrder')).toBe(rounds.length - 1);
      expect(Math.abs(sum(moved(job)) + cut - amount)).toBeLessThanOrEqual(0.01);
      expect(h.sleep).not.toHaveBeenCalled();
    },
  );

  it.each(LADDER.flatMap((amount) => [[amount, 0.7, 0], [amount, 0.9, 0.2]]))(
    'a mix round of %d USDC whose Buy is skipped on a stale read, with %d of it really in USDC · Gate, moves that, keeps the planned Convert of 50 and keeps the rest as left',
    async (amount, share, over) => {
      const rounds = plannedFor(amount).map((step) => step.move);
      const held = heldFor(amount, share);
      const stale = over > 0 ? floorCents(rounds[0] * over) : nearestCents(rounds[0] - held);
      const cut = nearestCents(rounds[0] - held);
      const h = shortJob(amount, whole, { held, stale }, 'mix', [convert(50)]);

      await h.run();

      const job = h.jobs.read()!;
      expect(held + stale).toBeGreaterThanOrEqual(rounds[0]);
      expect(job.status).toBe('done');
      expect(h.onHalt).not.toHaveBeenCalled();
      expect(job.steps[0]).toMatchObject({ name: 'Buy USDC', qty: 0, venueId: null, cashBefore: nearestCents(held + stale) });
      expect(named(job, 'Buy USDC')).toHaveLength(rounds.length);
      expect(h.count('createCrossexOrder')).toBe(rounds.length - 1);
      expect(toSpot(job)).toEqual([held, ...rounds.slice(1)]);
      expect(moved(job)).toEqual([held, ...rounds.slice(1)]);
      expect(named(job, 'Convert').map((step) => step.planned)).toEqual([50]);
      expect(h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest.fromAmount)).toEqual(['50']);
      expect(h.count('createCrossexConvertOrder')).toBe(1);
      expect(job.leftUsd).toBe(cut);
      expect(Math.abs(sum(moved(job)) + cut - amount)).toBeLessThanOrEqual(0.01);
    },
  );

  it.each(LADDER)('a round of %d USDC whose Buy is skipped because USDC · Gate holds 120% of it moves the round and adds nothing', async (amount) => {
    const rounds = plannedFor(amount).map((step) => step.move);
    const h = shortJob(amount, whole, { held: heldFor(amount, 1.2) });

    await h.run();

    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.steps).toHaveLength(3 * rounds.length);
    expect(job.steps[0]).toMatchObject({ name: 'Buy USDC', qty: 0, venueId: null });
    expect(toSpot(job)).toEqual(rounds);
    expect(moved(job)).toEqual(rounds);
    expect(named(job, 'Convert')).toHaveLength(0);
    expect(h.count('createCrossexOrder')).toBe(rounds.length - 1);
    expect(h.onHalt).not.toHaveBeenCalled();
  });

  it.each(LADDER)(
    'a job file of %d USDC written before the Buy kept its USDC · Gate cash resumes a late To spot as before: waits, then moves the fill',
    async (amount) => {
      const h = shortJob(amount, whole, { lag: Infinity });
      await h.run();
      expect(h.jobs.read()!).toMatchObject({ status: 'halted', stepIndex: 1, haltReason: HALT_TEXT.timeout });
      const slept = h.sleep.mock.calls.length;
      h.over.lag = 3;

      const { loaded, jobs } = await h.restart((raw) => {
        delete raw.steps[0].cashBefore;
      });

      const job = jobs.read()!;
      const rounds = plannedFor(amount).map((step) => step.move);
      expect(loaded.steps[0]).toMatchObject({ name: 'Buy USDC', status: 'done' });
      expect(loaded.steps[0]).not.toHaveProperty('cashBefore');
      expect(job.status).toBe('done');
      expect(job.steps).toHaveLength(3 * rounds.length);
      expect(toSpot(job)).toEqual(rounds);
      expect(moved(job)).toEqual(rounds);
      expect(h.count('createCrossexOrder')).toBe(rounds.length);
      expect(h.sleep.mock.calls.length - slept).toBe(3 * rounds.length);
    },
  );

  it.each(LADDER)(
    'a restart of %d USDC 60 s into the wait for old USDC · Gate cash keeps that cash, counts 120 s from the resume, adds no round, and sends no second Buy',
    async (amount) => {
      const rounds = plannedFor(amount).map((step) => step.move);
      const held = heldFor(amount, 0.6);
      const h = shortJob(amount, whole, { lag: Infinity, held });
      let died = (): void => undefined;
      const dead = new Promise<void>((resolve) => {
        died = resolve;
      });
      h.sleep.mockImplementation(async (ms: number) => {
        if (h.sleep.mock.calls.length <= 60) return h.clock.sleep(ms);
        died();
        return new Promise<void>(() => undefined);
      });
      void h.run();
      await dead;
      const firstStart = h.jobs.read()!.steps[1].startedAt!;
      h.sleep.mockImplementation(h.clock.sleep);
      h.over.lag = 100;

      const { loaded, jobs } = await h.restart();

      const job = jobs.read()!;
      expect(loaded).toMatchObject({ status: 'halted', stepIndex: 1, haltReason: HALT_TEXT.restart });
      expect(loaded.steps[0]).toMatchObject({ name: 'Buy USDC', status: 'done', cashBefore: held });
      expect(loaded.steps[1]).toMatchObject({ name: 'To spot', status: 'running', startedAt: firstStart, venueId: null });
      expect(job.steps[1].startedAt! - firstStart).toBe(60 * POLL_MS);
      expect(job.status).toBe('done');
      expect(h.onHalt).not.toHaveBeenCalled();
      expect(job.steps).toHaveLength(3 * rounds.length);
      expect(job.steps[0].cashBefore).toBe(held);
      expect(toSpot(job)).toEqual(rounds);
      expect(moved(job)).toEqual(rounds);
      expect(Number(h.transfers()[0].amount)).toBe(rounds[0]);
      expect(h.count('createCrossexOrder')).toBe(rounds.length);
      expect(h.sleep.mock.calls.length - 61).toBe(100 * rounds.length);
    },
  );

  it.each(LADDER)('a resume of %d USDC after a 60% fill and a failed To spot sends no second Buy, adds no round and keeps the 40% as left once', async (amount) => {
    const h = shortJob(amount, shortBy(0.6), { failed: 1 });

    await h.run();
    const halted = h.jobs.read()!;
    expect(halted).toMatchObject({ status: 'halted', stepIndex: 1 });
    await h.resume();

    const job = h.jobs.read()!;
    const rounds = plannedFor(amount);
    const landed = floorCents(rounds[0].move * 0.6);
    expect(job.status).toBe('done');
    const left = nearestCents(rounds[0].move - landed);
    expect(toSpot(halted)).toEqual([landed, ...rounds.slice(1).map((step) => step.move)]);
    expect(halted.leftUsd).toBe(left);
    expect(toSpot(job)).toEqual(toSpot(halted));
    expect(job.leftUsd).toBe(left);
    expect(job.steps).toHaveLength(3 * rounds.length);
    expect(h.transfers().slice(0, 2).map((request) => Number(request.amount))).toEqual([landed, landed]);
    expect(h.count('createCrossexOrder')).toBe(rounds.length);
    expect(Math.abs(sum(moved(job)) + left - amount)).toBeLessThanOrEqual(0.01);
  });

  it.each(LADDER)('a mix Buy of %d USDC that fills 60% keeps the planned Convert of 50 and keeps the missing 40% as left', async (amount) => {
    const h = shortJob(amount, shortBy(0.6), {}, 'mix', [convert(50)]);

    await h.run();

    const job = h.jobs.read()!;
    const rounds = plannedFor(amount);
    const landed = floorCents(rounds[0].move * 0.6);
    const left = nearestCents(rounds[0].move - landed);
    expect(job.status).toBe('done');
    expect(named(job, 'Buy USDC')).toHaveLength(rounds.length);
    expect(named(job, 'Convert').map((step) => step.planned)).toEqual([50]);
    expect(h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest.fromAmount)).toEqual(['50']);
    expect(job.leftUsd).toBe(left);
    expect(Math.abs(sum(moved(job)) + left - amount)).toBeLessThanOrEqual(0.01);
  });
});

describe('runJob adds no round and no Convert to a Move cash job mid-run', () => {
  const afterRound1 = (amount: number, steps: Planned[], marginBalance: number) => {
    const clock = fakeClock();
    return harness(
      clock,
      { route: 'loop', steps },
      {
        getCrossexAccount: seq(account({ marginBalance, gate: 0 })),
        createCrossexOrder: seq(created('o9')),
        createCrossexTransfer: seq(tx('x9')),
        createCrossexConvertQuote: seq(quote('q9', '30')),
      },
      (job) => {
        for (const index of [0, 1, 2]) doneStep(job, index, { venueId: `v${index}`, qty: amount, at: clock.now() });
        job.stepIndex = 3;
        job.fundsAt = 'HYPERLIQUID';
      },
    );
  };
  const cutLoop = (amount: number, edit?: (job: Job) => void) =>
    harness(
      fakeClock(),
      { route: 'loop', steps: [round(1, amount), round(2, amount)] },
      {
        getCrossexAccount: seq(account({ marginBalance: nearestCents(amount * 0.6), gate: 2 * amount })),
        createCrossexTransfer: seq(tx('x1')),
        listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
      },
      edit,
    );
  const feesShown = (job: Job): number =>
    nearestCents(sum(job.steps.filter((step) => step.name === 'To Hyperliquid').map((step) => (step.planned ?? 0) - (step.arrives ?? 0))));

  it.each(LADDER)('a loop of %d per round under 11 at the start of round 2 sends nothing more and ends done with round 2 kept as left', async (amount) => {
    const h = afterRound1(amount, [round(1, amount), round(2, amount)], 8);

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', stepIndex: 2, haltReason: null, leftUsd: amount });
    expect(job.steps.map((step) => step.round)).toEqual([1, 1, 1]);
    expect(h.onHalt).not.toHaveBeenCalled();
    expect(h.count('getCrossexAccount')).toBe(1);
    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.count('createCrossexTransfer')).toBe(0);
    expect(h.count('createCrossexConvertQuote')).toBe(0);
  });

  it.each(LADDER)('a loop of %d per round cut under 11 at the start of round 2 of 3 ends done, sends nothing more and keeps rounds 2 and 3 as left', async (amount) => {
    const third = nearestCents(amount / 3);
    const h = afterRound1(amount, [round(1, amount), round(2, amount), round(3, third)], 10.99);

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', stepIndex: 2, haltReason: null });
    expect(job.leftUsd).toBe(nearestCents(amount + third));
    expect(job.steps).toHaveLength(3);
    expect(job.steps.every((step) => step.status === 'done')).toBe(true);
    expect(h.onHalt).not.toHaveBeenCalled();
    expect(h.count('createCrossexOrder') + h.count('createCrossexTransfer') + h.count('createCrossexConvertQuote')).toBe(0);
  });

  it.each(LADDER)('a loop round of %d cut to 60% by margin keeps the step count as planned and keeps the 40% as left', async (amount) => {
    const h = cutLoop(amount);
    const planned = h.job.steps.map(({ name, round: r }) => [name, r]);
    const fits = nearestCents(amount * 0.6);

    await h.run();

    const job = h.jobs.read()!;
    expect(job.steps.map(({ name, round: r }) => [name, r])).toEqual(planned);
    expect(job.steps).toHaveLength(6);
    expect(h.transfers().map((request) => Number(request.amount))).toEqual([fits]);
    expect(job.steps[1].planned).toBe(fits);
    expect(job.steps[4].planned).toBe(amount);
    expect(job.leftUsd).toBe(nearestCents(amount - fits));
  });

  it.each(LADDER)('a loop round of %d cut to 60% carries no more fee than the rounds shown at the hold', async (amount) => {
    let planCost = 0;
    let feeSteps = 0;
    const h = cutLoop(amount, (job) => {
      planCost = feesShown(job);
      feeSteps = job.steps.filter((step) => step.name === 'To Hyperliquid').length;
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(planCost).toBeGreaterThan(0);
    expect(job.steps.filter((step) => step.name === 'To Hyperliquid')).toHaveLength(feeSteps);
    expect(feesShown(job)).toBeLessThanOrEqual(planCost);
    expect(job.leftUsd).toBe(nearestCents(amount - nearestCents(amount * 0.6)));
  });

  it.each(LADDER)('a Buy USDC fee on a round of %d is a cost, not money left', async (amount) => {
    const clock = fakeClock();
    const fee = Math.max(2, nearestCents(amount * 0.0002));
    const h = harness(
      clock,
      { route: 'mix', steps: [round(1, amount, amount), convert(50)] },
      {
        getCrossexAccount: seq(account({ ...WHALE, gate: nearestCents(amount - fee) })),
        createCrossexTransfer: seq(tx('x1')),
        listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
      },
      (job) => {
        doneStep(job, 0, { venueId: 'o1', qty: nearestCents(amount - fee), at: clock.now() });
        job.steps[0].feeQty = fee;
        job.steps[0].cashBefore = 0;
        job.stepIndex = 1;
        job.fundsAt = 'GATE';
      },
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(h.transfers().map((request) => Number(request.amount))).toEqual([nearestCents(amount - fee)]);
    expect(job.leftUsd).toBeUndefined();
  });

  it.each(LADDER.flatMap((amount) => [[amount, 8], [amount, nearestCents(amount * 0.6)]]))(
    'a mix round of %d cut to %d after its Buy is done halts under 11 with the margin text, or else moves what fits, and keeps no more than the cut as left',
    async (amount, marginBalance) => {
      const clock = fakeClock();
      const h = harness(
        clock,
        { route: 'mix', steps: [round(1, amount, amount), convert(50)] },
        {
          getCrossexAccount: seq(account({ ...WHALE, marginBalance, gate: amount })),
          createCrossexTransfer: seq(tx('x1')),
          listCrossexTransfers: seq(rows(row('x1', 'FAILED'))),
          createCrossexConvertQuote: seq(quote('q9', '49.9')),
        },
        (job) => {
          doneStep(job, 0, { venueId: 'o1', qty: amount, at: clock.now() });
          job.stepIndex = 1;
          job.fundsAt = 'GATE';
        },
      );

      await h.run();

      const job = h.jobs.read()!;
      expect(job.steps.map((step) => step.name)).toEqual([...TO_USDC_STEPS, 'Convert']);
      expect(job.steps[3].planned).toBe(50);
      expect(h.count('createCrossexConvertQuote')).toBe(0);
      if (marginBalance < 11) {
        expect(job).toMatchObject({ status: 'halted', stepIndex: 1, haltReason: HALT_TEXT.marginTooLow });
        expect(job.leftUsd).toBeUndefined();
        expect(h.count('createCrossexTransfer')).toBe(0);
      } else {
        expect(h.transfers().map((request) => Number(request.amount))).toEqual([marginBalance]);
        expect(job.leftUsd).toBe(nearestCents(amount - marginBalance));
      }
    },
  );
});

const RUNGS = [50, 4_896_572.39];
const lookupWindow = LOOKUP_WINDOW_MS / LOOKUP_RETRY_MS + 1;
type DiskStep = Job['steps'][number];

const diskStep = (dir: string, index: number): DiskStep =>
  JSON.parse(fs.readFileSync(path.join(dir, 'rebalance.json'), 'utf8')).steps[index];

function lagJob(
  amount: number,
  held: number | undefined,
  at: 'To Gate' | 'Sell USDC',
  shows: (read: number, waited: number) => number,
  firstRead?: () => unknown,
) {
  const clock = fakeClock();
  const t0 = clock.now();
  const disk: DiskStep[] = [];
  let accountCalls = 0;
  let reads = 0;
  let sent = at === 'Sell USDC';
  let sold = 0;
  let last = 0;
  let orders = 0;
  const probe = (): void => {
    disk.push(diskStep(h.dir, h.jobs.read()!.stepIndex));
  };
  const h = harness(
    clock,
    { direction: 'toUsdt', route: 'loop', steps: [round(1, amount)] },
    {
      listTickers: tickerAt('1.0006', '1.0007'),
      getCrossexAccount: async () => {
        accountCalls += 1;
        if (accountCalls === 1 && firstRead) return firstRead();
        reads += 1;
        const arrived = sent ? shows(reads, clock.now() - t0) : 0;
        return account({ ...WHALE, gate: nearestCents((held ?? 0) + arrived - sold) });
      },
      createCrossexTransfer: async () => {
        probe();
        sent = true;
        reads = 0;
        return tx('x2');
      },
      listCrossexTransfers: seq(rows(row('x2', 'SUCCESS', { amount: String(amount), actualReceive: String(amount) }))),
      createCrossexOrder: async (arg: RequestOf<'createCrossexOrder'>) => {
        probe();
        orders += 1;
        last = Number(arg.crossexOrderRequest.qty);
        sold = nearestCents(sold + last);
        return created(`o${orders}`);
      },
      getCrossexOrder: async (id: string) => order('FILLED', String(last), id, { executedAmount: String(last) }),
      listCrossexOpenOrders: seq({ body: [] }),
      listCrossexHistoryOrders: seq({ body: [] }),
    },
    (job) => {
      doneStep(job, 0, { venueId: 'x1', qty: amount, at: clock.now() });
      job.stepIndex = 1;
      job.fundsAt = 'SPOT';
      if (at === 'To Gate') return;
      doneStep(job, 1, { venueId: 'x2', qty: amount, at: clock.now() });
      if (held !== undefined) job.steps[1].cashBefore = held;
      job.stepIndex = 2;
      job.fundsAt = 'GATE';
    },
  );
  const qtys = () => h.sent('createCrossexOrder').map((arg) => Number(arg.crossexOrderRequest.qty));
  const unsold = () => nearestCents((held ?? 0) + amount - sold);
  return { ...h, clock, t0, disk, qtys, unsold, resume: () => resumeRun(h, clock) };
}

describe('runJob Sell USDC waits for the To Gate amount', () => {
  it.each(RUNGS)('a Sell of %d USDC waits while USDC · Gate does not show the To Gate amount, then sells it in one order and ends done', async (amount) => {
    const h = lagJob(amount, undefined, 'Sell USDC', (read) => (read > 3 ? amount : 0));

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
    expect(h.qtys()).toEqual([amount]);
    expect(h.unsold()).toBe(0);
    expect(h.count('getCrossexAccount')).toBe(5);
    expect(job.steps[2].doneAt! - job.steps[2].startedAt!).toBe(3 * POLL_MS);
    expect(h.disk.map((step) => typeof step.sentAt)).toEqual(['number']);
    expect(h.onHalt).not.toHaveBeenCalled();
  });

  it.each(RUNGS)(
    'a Sell of %d USDC that USDC · Gate never shows halts at the step timeout with nothing sold, and after a resume it shows and one Sell follows',
    async (amount) => {
      let visible = false;
      const h = lagJob(amount, undefined, 'Sell USDC', () => (visible ? amount : 0));

      await h.run();

      let job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.timeout, stepIndex: 2, fundsAt: 'GATE' });
      expect(job.steps[2]).toMatchObject({ status: 'running', text: null, venueId: null, qty: null });
      expect(h.count('createCrossexOrder')).toBe(0);
      expect(h.clock.now() - job.steps[2].startedAt!).toBeGreaterThan(STEP_TIMEOUT_MS);
      expect(h.onHalt).toHaveBeenCalledTimes(1);

      visible = true;
      await h.resume();

      job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
      expect(h.qtys()).toEqual([amount]);
      expect(h.unsold()).toBe(0);
    },
  );

  it.each(RUNGS.map((amount) => [amount, floorCents(amount * 0.6)]))(
    'a round of %d USDC with %d already in USDC · Gate records that cash before To Gate is sent, and sells held plus arrived once',
    async (amount, held) => {
      const h = lagJob(amount, held, 'To Gate', (read) => (read > 3 ? amount : 0));

      await h.run();

      const job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
      expect(h.disk[0]).toMatchObject({ name: 'To Gate', cashBefore: held });
      expect(h.disk.every((step) => typeof step.sentAt === 'number')).toBe(true);
      const total = nearestCents(held + amount);
      expect(nearestCents(h.qtys().reduce((sum, qty) => sum + qty, 0))).toBe(total);
      expect(h.qtys()[0]).toBe(Math.min(total, 4_896_572.39));
      expect(h.qtys()).toHaveLength(total > 4_896_572.39 ? 2 : 1);
      expect(h.unsold()).toBe(0);
    },
  );

  it.each([
    [50, 0],
    [4_896_572.39, 0],
    [4_896_572.39, 1_000_000],
  ])(
    'the triage run B Sell of %d USDC with USDC · Gate showing %d, then 0, halts at the step timeout, sends no Sell and never ends done',
    async (amount, shown) => {
      const clock = fakeClock();
      const h = harness(
        clock,
        { direction: 'toUsdt', route: 'loop', steps: [round(1, amount)] },
        {
          getCrossexAccount: seq(account({ ...WHALE, usdt: 0, gate: shown }), account({ ...WHALE, usdt: shown, gate: 0 })),
          createCrossexOrder: seq(created('o1')),
          getCrossexOrder: seq(order('FILLED', String(shown), 'o1', { executedAmount: String(shown) })),
        },
        (job) => {
          doneStep(job, 0, { venueId: 'x0', qty: amount, at: 1 });
          doneStep(job, 1, { venueId: 'x1', qty: amount, at: 1 });
          job.stepIndex = 2;
          job.fundsAt = 'GATE';
        },
      );

      await h.run();

      const job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.timeout, fundsAt: 'GATE', stepIndex: 2 });
      expect(job.steps[2]).toMatchObject({ name: 'Sell USDC', status: 'running', qty: null });
      expect(h.count('createCrossexOrder')).toBe(0);
      expect(h.onHalt).toHaveBeenCalledTimes(1);
    },
  );

  it.each(RUNGS.map((amount) => [amount, floorCents(amount * 0.6), nearestCents(amount - floorCents(amount * 0.6))]))(
    'known limit: a Sell of %d USDC with %d held before To Gate leaves the %d that Gate shows only after 200 s in USDC · Gate, and the job ends done',
    async (amount, held, rest) => {
      const part = nearestCents(amount - rest);
      const h = lagJob(amount, held, 'Sell USDC', (_, waited) => (waited >= 200_000 ? amount : part));

      await h.run();

      const job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
      expect(nearestCents(h.qtys().reduce((sum, qty) => sum + qty, 0))).toBe(nearestCents(held + part));
      expect(job.steps[2].doneAt! - job.steps[2].startedAt!).toBeGreaterThanOrEqual(BALANCE_LAG_MS);
      expect(h.clock.now() - h.t0).toBeLessThan(200_000);
      expect(h.unsold()).toBe(rest);
      expect(h.unsold()).toBeGreaterThan(0);
    },
  );
});

function outOfHyperliquid(amount: number, first: () => unknown, taken: boolean) {
  const clock = fakeClock();
  const disk: DiskStep[] = [];
  const landed: { record: ReturnType<typeof row>; lost: boolean }[] = [];
  let calls = 0;
  let shown = false;
  let gate = 0;
  let last = 0;
  const h = harness(
    clock,
    { direction: 'toUsdt', route: 'loop', steps: [round(1, amount)] },
    {
      listTickers: tickerAt('1.0006', '1.0007'),
      getCrossexAccount: async () => account({ ...WHALE, hyperliquid: amount, gate }),
      createCrossexTransfer: async (arg: RequestOf<'createCrossexTransfer'>) => {
        disk.push(diskStep(h.dir, h.jobs.read()!.stepIndex));
        calls += 1;
        const lost = calls === 1;
        const { text, from, amount: sent } = arg.crossexTransferRequest;
        if (!lost || taken) landed.push({ record: row(`x${calls}`, 'SUCCESS', { text: String(text), amount: sent, actualReceive: sent }), lost });
        if (from === 'SPOT') gate = nearestCents(gate + Number(sent));
        return lost ? first() : tx(`x${calls}`);
      },
      listCrossexTransfers: async () => rows(...landed.filter((item) => shown || !item.lost).map((item) => item.record)),
      createCrossexOrder: async (arg: RequestOf<'createCrossexOrder'>) => {
        last = Number(arg.crossexOrderRequest.qty);
        gate = nearestCents(gate - last);
        return created('o1');
      },
      getCrossexOrder: async (id: string) => order('FILLED', String(last), id, { executedAmount: String(last) }),
    },
  );
  const fromVenue = () => h.transfers().filter((transfer) => transfer.from === 'CROSSEX_HYPERLIQUID');
  const qtys = () => h.sent('createCrossexOrder').map((arg) => Number(arg.crossexOrderRequest.qty));
  const show = (): void => {
    shown = true;
  };
  return { ...h, clock, disk, fromVenue, qtys, show, resume: () => resumeRun(h, clock) };
}

function convertOf(amount: number, orderCall: (index: number) => unknown, edit?: (job: Job, now: number) => void) {
  const clock = fakeClock();
  const first = firstChunk(amount);
  const firstTo = floorCents(first * 0.998);
  const disk: DiskStep[] = [];
  const h = harness(
    clock,
    { route: 'convert', steps: [convert(amount)] },
    {
      getCrossexAccount: seq(account({ ...WHALE, usdt: 2 * amount })),
      createCrossexConvertQuote: quotesAt((from) => floorCents(from * 0.998)),
      createCrossexConvertOrder: async () => {
        disk.push(diskStep(h.dir, h.jobs.read()!.stepIndex));
        return orderCall(disk.length);
      },
      getCrossexOrder: seq(gateError(404, 'ORDER_NOT_FOUND', 'order not found')),
      listCrossexOpenOrders: seq({ body: [] }),
      listCrossexHistoryOrders: seq({ body: [] }),
    },
    edit && ((job) => edit(job, clock.now())),
  );
  const fromAmounts = () => h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest.fromAmount);
  return { ...h, clock, disk, first, firstTo, fromAmounts, resume: () => resumeRun(h, clock) };
}

describe('runJob sends no step a second time on its own after an unknown result', () => {
  it.each(RUNGS)(
    'a From Hyperliquid move of %d USDC with a network error at send and no record for 2 min halts with the not-listed text, and after a resume adopts the record and sends nothing twice',
    async (amount) => {
      const h = outOfHyperliquid(amount, networkError, true);

      await h.run();

      let job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.notListed, stepIndex: 0 });
      expect(job.haltReason).toBe(
        'Gate does not show the last step after 2 min. Press Resume to check again. If Gate still does not show it, Resume sends it again.',
      );
      expect(job.steps[0]).toMatchObject({ text: tagFor(job.id, 1), venueId: null });
      expect(job.steps[0]).not.toHaveProperty('sentAt');
      expect(h.disk[0].sentAt).toBeTypeOf('number');
      expect(h.fromVenue()).toHaveLength(1);
      expect(h.count('listCrossexTransfers')).toBe(lookupWindow);
      expect(h.onHalt).toHaveBeenCalledTimes(1);

      h.show();
      await h.resume();

      job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
      expect(job.steps[0]).toMatchObject({ venueId: 'x1', qty: amount, status: 'done' });
      expect(h.fromVenue()).toHaveLength(1);
      expect(h.fromVenue()[0].amount).toBe(String(amount));
      expect(h.qtys()).toEqual([amount]);
      expect(h.onHalt).toHaveBeenCalledTimes(1);
    },
  );

  it.each(RUNGS)(
    'a Convert of %d USDT from a wallet holding twice that, with a lost order response and no record, halts, and a resume that misses again sends exactly one more Convert for that chunk',
    async (amount) => {
      const h = convertOf(amount, (index) => (index === 1 ? networkError() : { body: { orderId: `c${index}`, text: `q${index}` } }));

      await h.run();

      let job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.notListed });
      expect(job.steps[0]).toMatchObject({ quoteId: 'q1', venueId: null });
      expect(job.steps[0]).not.toHaveProperty('sentAt');
      expect(h.disk[0]).toMatchObject({ quoteId: 'q1', qty: h.firstTo });
      expect(h.disk[0].sentAt).toBeTypeOf('number');
      expect(h.count('createCrossexConvertOrder')).toBe(1);
      expect(h.calls.getCrossexOrder).toEqual(Array(lookupWindow).fill('q1'));

      await h.resume();

      job = h.jobs.read()!;
      const chunks = chunkCount(amount);
      expect(job).toMatchObject({ status: 'done', fundsAt: 'HYPERLIQUID' });
      expect(job.steps).toHaveLength(chunks);
      expect(job.steps[0]).toMatchObject({ quoteId: 'q2', venueId: 'c2', qty: h.firstTo, status: 'done' });
      expect(h.count('createCrossexConvertOrder')).toBe(chunks + 1);
      expect(h.disk.map((step) => step.quoteId)).toEqual(Array.from({ length: chunks + 1 }, (_, index) => `q${index + 1}`));
      expect(h.fromAmounts()).toEqual([String(h.first), ...job.steps.map((step) => String(step.planned))]);
      expect(h.calls.getCrossexOrder).toEqual(Array(2 * lookupWindow).fill('q1'));
    },
  );

  it.each(RUNGS)(
    'a From Hyperliquid move of %d USDC that Gate refuses at send halts with the refusal text, not the not-listed text, and a resume that misses sends it again',
    async (amount) => {
      const h = outOfHyperliquid(amount, gateError(400, 'TRANSFER_AMOUNT_INSUFFICIENT', 'insufficient'), false);

      await h.run();

      let job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.marginRefused, stepIndex: 0 });
      expect(job.steps[0]).toMatchObject({ text: tagFor(job.id, 1), venueId: null });
      expect(job.steps[0]).not.toHaveProperty('sentAt');
      expect(h.count('listCrossexTransfers')).toBe(0);

      await h.resume();

      job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
      expect(h.onHalt).toHaveBeenCalledTimes(1);
      expect(h.fromVenue().map((transfer) => transfer.text)).toEqual([tagFor(job.id, 1), tagFor(job.id, 1)]);
      expect(h.qtys()).toEqual([amount]);
    },
  );

  it.each(RUNGS)(
    'a From Hyperliquid move of %d USDC rate-limited at send halts with the rate-limit text, and a resume that finds no record sends it once more',
    async (amount) => {
      const h = outOfHyperliquid(amount, gateError(429, 'TOO_MANY_REQUESTS', 'slow down'), false);

      await h.run();

      let job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.rateLimited, stepIndex: 0 });
      expect(job.steps[0]).toMatchObject({ text: tagFor(job.id, 1), venueId: null });
      expect(job.steps[0]).not.toHaveProperty('sentAt');
      expect(h.disk[0].sentAt).toBeTypeOf('number');
      expect(h.fromVenue()).toHaveLength(1);
      expect(h.count('listCrossexTransfers')).toBe(0);
      expect(h.onHalt).toHaveBeenCalledTimes(1);

      await h.resume();

      job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
      expect(h.onHalt).toHaveBeenCalledTimes(1);
      expect(h.fromVenue().map((transfer) => transfer.text)).toEqual([tagFor(job.id, 1), tagFor(job.id, 1)]);
      expect(h.count('listCrossexTransfers')).toBeGreaterThanOrEqual(lookupWindow);
      expect(h.qtys()).toEqual([amount]);
    },
  );

  it.each(RUNGS)(
    'a Convert of %d USDT whose order Gate rate-limits halts with the rate-limit text, and a resume looks the quote id up, then sends exactly one more Convert for that chunk',
    async (amount) => {
      const h = convertOf(amount, (index) =>
        index === 1 ? gateError(429, 'TOO_MANY_REQUESTS', 'Too Many Requests')() : { body: { orderId: `c${index}`, text: `q${index}` } },
      );

      await h.run();

      let job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.rateLimited, stepIndex: 0 });
      expect(job.haltReason).toBe('Gate is limiting requests from this account. Nothing was sent. Press Resume in a minute.');
      expect(job.steps[0]).toMatchObject({ quoteId: 'q1', venueId: null, qty: null });
      expect(job.steps[0]).not.toHaveProperty('sentAt');
      expect(h.disk[0]).toMatchObject({ quoteId: 'q1', qty: h.firstTo });
      expect(h.disk[0].sentAt).toBeTypeOf('number');
      expect(h.count('createCrossexConvertQuote')).toBe(1);
      expect(h.count('createCrossexConvertOrder')).toBe(1);
      expect(h.count('getCrossexOrder')).toBe(0);
      expect(h.onHalt).toHaveBeenCalledTimes(1);

      await h.resume();

      job = h.jobs.read()!;
      const chunks = chunkCount(amount);
      expect(job).toMatchObject({ status: 'done', fundsAt: 'HYPERLIQUID' });
      expect(job.steps).toHaveLength(chunks);
      expect(job.steps[0]).toMatchObject({ quoteId: 'q2', venueId: 'c2', qty: h.firstTo, status: 'done' });
      expect(h.count('createCrossexConvertOrder')).toBe(chunks + 1);
      expect(h.calls.getCrossexOrder).toEqual(Array(lookupWindow).fill('q1'));
      expect(h.fromAmounts()).toEqual([String(h.first), ...job.steps.map((step) => String(step.planned))]);
      expect(h.onHalt).toHaveBeenCalledTimes(1);
    },
  );

  it.each(RUNGS.flatMap((amount): [number, string, string][] => [[amount, 'set', HALT_TEXT.notListed], [amount, 'not set', HALT_TEXT.restart]]))(
    'a boot pass on a %d USDC Buy step with a tag, sentAt %s and no record halts with "%s" and sends nothing',
    async (amount, sentAt, text) => {
      const clock = fakeClock();
      const h = harness(
        clock,
        { route: 'loop', steps: [round(1, amount, amount)] },
        {
          getCrossexOrder: seq(gateError(404, 'ORDER_NOT_FOUND', 'order not found')),
          listCrossexOpenOrders: seq({ body: [] }),
          listCrossexHistoryOrders: seq({ body: [] }),
        },
        (job) => {
          Object.assign(job.steps[0], { text: tagFor(job.id, 1), status: 'running', startedAt: clock.now() });
          if (sentAt === 'set') job.steps[0].sentAt = clock.now();
          job.tagCount = 1;
        },
      );

      await runJob({ ...h.deps, pollOnly: true });

      const job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', stepIndex: 0, haltReason: text });
      expect(job.steps[0]).toMatchObject({ text: tagFor(job.id, 1), venueId: null });
      expect(job.steps[0]).not.toHaveProperty('sentAt');
      expect(h.count('getCrossexOrder')).toBe(lookupWindow);
      expect(h.count('getCrossexAccount')).toBe(0);
      expect(h.count('createCrossexOrder')).toBe(0);
      expect(h.onHalt).toHaveBeenCalledTimes(1);
    },
  );

  it.each([50, CONVERT_MAX])(
    'a 1.6.1 job file with a %d USDT Convert step, a quote id, no sentAt and no record re-quotes and sends once, as before',
    async (amount) => {
      const h = convertOf(amount, () => ({ body: { orderId: 'c2', text: 'q2' } }), (job, now) => {
        Object.assign(job.steps[0], { text: tagFor(job.id, 1), quoteId: 'q0', qty: amount, status: 'running', startedAt: now });
        job.tagCount = 1;
      });
      expect(diskStep(h.dir, 0)).not.toHaveProperty('sentAt');
      const jobs = new JobFile(h.dir, h.clock.now);

      await runJob({ ...h.deps, jobs });

      const job = jobs.read()!;
      expect(job).toMatchObject({ status: 'done', fundsAt: 'HYPERLIQUID' });
      expect(job.steps[0]).toMatchObject({ quoteId: 'q1', venueId: 'c2', status: 'done' });
      expect(h.calls.getCrossexOrder).toEqual(Array(lookupWindow).fill('q0'));
      expect(h.count('createCrossexConvertQuote')).toBe(1);
      expect(h.count('createCrossexConvertOrder')).toBe(1);
      expect(h.fromAmounts()).toEqual([String(amount)]);
      expect(h.onHalt).not.toHaveBeenCalled();
    },
  );

  it.each([500_000.01, RUNGS[1]])(
    'a 1.6.1 job file with one %d USDT Convert step, a quote id, no sentAt and no record looks the quote id up, then halts with the too-big text and sends nothing',
    async (amount) => {
      const h = convertOf(amount, () => ({ body: { orderId: 'c2', text: 'q2' } }), (job, now) => {
        job.steps = [job.steps[0]];
        Object.assign(job.steps[0], { planned: amount, text: tagFor(job.id, 1), quoteId: 'q0', qty: amount, status: 'running', startedAt: now });
        job.tagCount = 1;
      });

      await h.run();

      const job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', stepIndex: 0, haltReason: HALT_TEXT.convertTooBig });
      expect(h.calls.getCrossexOrder).toEqual(Array(lookupWindow).fill('q0'));
      expect(h.count('createCrossexConvertQuote')).toBe(0);
      expect(h.count('createCrossexConvertOrder')).toBe(0);
    },
  );
});

function toGateSends(amount: number, held: number, spotStart: number, lostSends: number, hiddenReads?: number) {
  const clock = fakeClock();
  const disk: DiskStep[] = [];
  let gate = held;
  let pending = 0;
  let readsSinceListed = 0;
  let spot = spotStart;
  let listed = lostSends === 0;
  let taken = false;
  let lost = lostSends;
  let last = 0;
  let orders = 0;
  const h = harness(
    clock,
    { direction: 'toUsdt', route: 'loop', steps: [round(1, amount)] },
    {
      listTickers: tickerAt('1.0006', '1.0007'),
      getCrossexAccount: async () => {
        if (listed && pending > 0) {
          readsSinceListed += 1;
          if (readsSinceListed > (hiddenReads ?? 0)) {
            gate = nearestCents(gate + pending);
            pending = 0;
          }
        }
        return account({ ...WHALE, gate });
      },
      createCrossexTransfer: async (arg: RequestOf<'createCrossexTransfer'>) => {
        disk.push(diskStep(h.dir, 1));
        const sent = Number(arg.crossexTransferRequest.amount);
        if (sent > spot) return gateError(400, 'TRANSFER_AMOUNT_INSUFFICIENT', `transferAvailable: ${spot}`)();
        spot = nearestCents(spot - sent);
        if (hiddenReads === undefined) gate = nearestCents(gate + sent);
        else pending = nearestCents(pending + sent);
        taken = true;
        if (lost === 0) return tx('x2');
        lost -= 1;
        return networkError();
      },
      listCrossexTransfers: async () =>
        rows(
          ...(listed && taken
            ? [row('x2', 'SUCCESS', { text: tagFor(h.job.id, 1), amount: String(amount), actualReceive: String(amount) })]
            : []),
        ),
      createCrossexOrder: async (arg: RequestOf<'createCrossexOrder'>) => {
        orders += 1;
        last = Number(arg.crossexOrderRequest.qty);
        gate = nearestCents(gate - last);
        return created(`o${orders}`);
      },
      getCrossexOrder: async (id: string) => order('FILLED', String(last), id, { executedAmount: String(last) }),
    },
    (job) => {
      doneStep(job, 0, { venueId: 'x1', qty: amount, at: clock.now() });
      job.stepIndex = 1;
      job.fundsAt = 'SPOT';
    },
  );
  const qtys = () => h.sent('createCrossexOrder').map((arg) => Number(arg.crossexOrderRequest.qty));
  const soldTotal = () => nearestCents(qtys().reduce((sum, qty) => sum + qty, 0));
  const list = (): void => {
    listed = true;
  };
  const change = (cash: number): void => {
    gate = cash;
    spot = amount;
  };
  const gateTotal = () => nearestCents(gate + pending);
  return { ...h, clock, disk, qtys, soldTotal, list, change, gate: gateTotal, resume: () => resumeRun(h, clock) };
}

describe('runJob To Gate keeps the cash it read before a send Gate may have taken', () => {
  it.each(RUNGS.map((amount) => [amount, floorCents(amount * 0.6)]))(
    'a To Gate of %d USDC with %d held that Gate took but did not list keeps its first cashBefore through a refused second send, and once the first transfer is found the Sell sells held plus the amount once',
    async (amount, held) => {
      const h = toGateSends(amount, held, amount, 1);

      await h.run();

      expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.notListed, stepIndex: 1 });
      expect(h.transfers()).toHaveLength(1);

      await h.resume();

      let job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', haltReason: 'Gate spot has no USDC.', stepIndex: 1 });
      expect(h.transfers()).toHaveLength(2);
      expect(h.disk.map((step) => step.cashBefore)).toEqual([held, held]);
      expect(job.steps[1].cashBefore).toBe(held);
      expect(job.steps[1]).not.toHaveProperty('sentAt');

      h.list();
      await h.resume();

      job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
      expect(job.steps[1]).toMatchObject({ venueId: 'x2', qty: amount, status: 'done' });
      expect(h.transfers()).toHaveLength(2);
      const total = nearestCents(held + amount);
      expect(h.soldTotal()).toBe(total);
      expect(h.qtys()).toHaveLength(total > 4_896_572.39 ? 2 : 1);
      expect(h.gate()).toBe(0);
      expect(h.onHalt).toHaveBeenCalledTimes(2);
    },
  );

  it.each(RUNGS.flatMap((amount): [number, number, number, string][] => [
    [amount, floorCents(amount * 0.6), -5, 'waits 120 s'],
    [amount, floorCents(amount * 0.6), 5, 'does not wait'],
  ]))(
    'a To Gate of %d USDC with %d held, refused for spot cash, keeps that read after USDC · Gate changes by %d before the Resume, and the Sell %s and sells all the cash once',
    async (amount, held, change) => {
      const h = toGateSends(amount, held, 0, 0);

      await h.run();

      let job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', haltReason: 'Gate spot has no USDC.', stepIndex: 1 });
      expect(job.steps[1].cashBefore).toBe(held);
      expect(job.steps[1]).not.toHaveProperty('sentAt');

      h.change(nearestCents(held + change));
      await h.resume();

      job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
      expect(h.disk.map((step) => step.cashBefore)).toEqual([held, held]);
      expect(h.transfers()).toHaveLength(2);
      expect(h.soldTotal()).toBe(nearestCents(held + change + amount));
      expect(h.gate()).toBe(0);
      expect(job.steps[2].doneAt! - job.steps[2].startedAt!).toBe(change < 0 ? BALANCE_LAG_MS : 0);
    },
  );

  it.each(RUNGS)(
    'a To Gate of %d USDC whose account read fails with an error that is not retried halts before any send, with no transfer call',
    async (amount) => {
      const h = lagJob(amount, undefined, 'To Gate', () => amount, () => ({ body: { marginBalance: 'x', initialMargin: '0', assets: [] } }));

      await h.run();

      const job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', haltReason: 'Gate did not send the margin balance. Press Resume to try again.', stepIndex: 1, fundsAt: 'SPOT' });
      expect(job.steps[1]).toMatchObject({ name: 'To Gate', text: null, venueId: null });
      expect(job.steps[1]).not.toHaveProperty('cashBefore');
      expect(job.steps[1]).not.toHaveProperty('sentAt');
      expect(h.count('getCrossexAccount')).toBe(1);
      expect(h.count('createCrossexTransfer')).toBe(0);
      expect(h.onHalt).toHaveBeenCalledTimes(1);
    },
  );

  it.each(RUNGS)(
    'a To Gate of %d USDC whose account read hits a network error reads again, sends once, and the job ends done',
    async (amount) => {
      const h = lagJob(amount, undefined, 'To Gate', () => amount, networkError);

      await h.run();

      expect(h.jobs.read()).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
      expect(h.sequence.slice(0, 3)).toEqual(['getCrossexAccount', 'getCrossexAccount', 'createCrossexTransfer']);
      expect(h.transfers()).toHaveLength(1);
      expect(h.disk[0]).toMatchObject({ name: 'To Gate', cashBefore: 0 });
      expect(h.qtys()).toEqual([amount]);
      expect(h.onHalt).not.toHaveBeenCalled();
    },
  );

  it.each(RUNGS)(
    'known stall (Q8): a first Sell of %d USDC that Gate took and never lists halts with the not-listed text, then every Resume waits for USDC already sold and halts with the timeout text, with 1 order in total',
    async (amount) => {
      const clock = fakeClock();
      let gate = amount;
      const h = harness(
        clock,
        { direction: 'toUsdt', route: 'loop', steps: [round(1, amount)] },
        {
          listTickers: tickerAt('1.0006', '1.0007'),
          getCrossexAccount: async () => account({ ...WHALE, gate }),
          createCrossexOrder: async (arg: RequestOf<'createCrossexOrder'>) => {
            gate = nearestCents(gate - Number(arg.crossexOrderRequest.qty));
            return networkError();
          },
          getCrossexOrder: seq(gateError(404, 'ORDER_NOT_FOUND', 'order not found')),
          listCrossexOpenOrders: seq({ body: [] }),
          listCrossexHistoryOrders: seq({ body: [] }),
        },
        (job) => {
          doneStep(job, 0, { venueId: 'x1', qty: amount, at: clock.now() });
          doneStep(job, 1, { venueId: 'x2', qty: amount, at: clock.now() });
          job.steps[1].cashBefore = 0;
          job.stepIndex = 2;
          job.fundsAt = 'GATE';
        },
      );

      await h.run();

      expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.notListed, stepIndex: 2 });
      expect(h.count('createCrossexOrder')).toBe(1);
      expect(gate).toBe(0);

      for (const pass of [1, 2]) {
        const resumedAt = clock.now();
        await resumeRun(h, clock);
        const job = h.jobs.read()!;
        expect(job, `Resume ${pass}`).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.timeout, stepIndex: 2 });
        expect(job.steps[2]).toMatchObject({ status: 'running', venueId: null, text: tagFor(job.id, 2) });
        expect(clock.now() - resumedAt).toBeGreaterThan(STEP_TIMEOUT_MS);
        expect(h.count('createCrossexOrder')).toBe(1);
      }
      expect(h.onHalt).toHaveBeenCalledTimes(3);
    },
  );
});

describe('runJob To Gate keeps its first cash read through a refused resend', () => {
  it.each(RUNGS.map((amount) => [amount, floorCents(amount * 1.2)]))(
    'a To Gate of %d USDC with %d held that Gate took, did not list and credits late keeps its first cashBefore through a refused second send, so the Sell waits for the credit and sells held plus the amount once',
    async (amount, held) => {
      const h = toGateSends(amount, held, amount, 1, 3);

      await h.run();

      expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.notListed, stepIndex: 1 });

      await h.resume();

      let job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', haltReason: 'Gate spot has no USDC.', stepIndex: 1 });
      expect(job.steps[1].cashBefore).toBe(held);
      expect(h.disk.map((step) => step.cashBefore)).toEqual([held, held]);

      h.list();
      await h.resume();

      job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'done', fundsAt: 'CROSSEX' });
      expect(job.steps[1]).toMatchObject({ venueId: 'x2', qty: amount, status: 'done' });
      const total = nearestCents(held + amount);
      expect(h.soldTotal()).toBe(total);
      expect(h.gate()).toBe(0);
      expect(h.qtys()).toHaveLength(Math.ceil(total / 4_896_572.39));
      for (const qty of h.qtys()) expect(qty).toBeLessThanOrEqual(4_896_572.39);
      expect(job.steps[2].doneAt! - job.steps[2].startedAt!).toBe(3 * POLL_MS);
      expect(h.transfers()).toHaveLength(2);
      expect(h.onHalt).toHaveBeenCalledTimes(2);
    },
  );
});

type ConvertCase = [PlannedStep['from'], PlannedStep['to'], number];
const CAP_EDGES = [499_999.99, 500_000, 500_000.01, 1_000_000.01];
const PAIR_CAP_EDGES = [494_999.99, 495_000, 495_000.01, 990_000.01, ...CAP_EDGES];
const CONVERT_CASES: ConvertCase[] = (
  [
    ['CROSSEX', 'HYPERLIQUID', CAP_EDGES],
    ['LIGHTER', 'CROSSEX', CAP_EDGES],
    ['HYPERLIQUID', 'LIGHTER', PAIR_CAP_EDGES],
  ] as const
).flatMap(([from, to, edges]) => [...LADDER, ...edges].map((amount): ConvertCase => [from, to, amount]));
const capOf = (from: PlannedStep['from'], to: PlannedStep['to']): number =>
  from === 'CROSSEX' || to === 'CROSSEX' ? CONVERT_MAX : PAIR_CONVERT_MAX;

describe('convertSteps under the 500,000 Convert cap', () => {
  it.each(CONVERT_CASES)(
    'from %s to %s, %d splits into first halves of at most 500,000 that sum to the amount, in order, with each pair together',
    (from, to, amount) => {
      const steps = convertSteps(from, to, amount);
      const paired = from !== 'CROSSEX' && to !== 'CROSSEX';
      const cap = capOf(from, to);
      const firsts = paired ? steps.filter((_, index) => index % 2 === 0) : steps;
      expect(firsts).toHaveLength(chunkCount(amount, cap));
      expect(steps.map((step) => step.name)).toEqual(
        firsts.flatMap(() => (paired ? ['Convert to USDT', 'Convert to USDC'] : ['Convert'])),
      );
      const chunks = firsts.map((step) => step.planned ?? 0);
      for (const chunk of chunks) expect(chunk).toBeLessThanOrEqual(cap);
      if (chunks.length >= 2) for (const chunk of chunks) expect(chunk).toBeGreaterThanOrEqual(cap / 2);
      for (const chunk of chunks.slice(1)) expect(nearestCents(chunks[0] - chunk)).toBeLessThanOrEqual(0.01);
      expect([...chunks].sort((a, b) => b - a)).toEqual(chunks);
      expect(nearestCents(sum(chunks))).toBe(amount);
      if (paired) {
        for (let index = 1; index < steps.length; index += 2) {
          expect(steps[index].planned).toBe(floorCents((steps[index - 1].planned ?? 0) * 0.998));
        }
      }
      for (const step of steps) expect(step).toMatchObject({ from, to, round: null, status: 'pending', text: null, quoteId: null });
    },
  );

  it.each([
    [50, [50]],
    [499_999.99, [499_999.99]],
    [500_000, [500_000]],
    [500_000.01, [250_000.01, 250_000]],
    [1_000_000, [500_000, 500_000]],
    [1_000_000.01, [333_333.34, 333_333.34, 333_333.33]],
    [1_200_000, [400_000, 400_000, 400_000]],
    [1_469_021.72, [489_673.91, 489_673.91, 489_673.9]],
    [1_499_999.99, [500_000, 500_000, 499_999.99]],
    [2_300_000, Array(5).fill(460_000)],
    [4_896_572.39, [...Array(9).fill(489_657.24), 489_657.23]],
    [6_000_000, Array(12).fill(500_000)],
  ])('a Convert of %d splits into %o', (amount, chunks) => {
    expect(convertSteps('CROSSEX', 'HYPERLIQUID', amount).map((step) => step.planned)).toEqual(chunks);
  });

  it.each([
    ['CROSSEX', 'HYPERLIQUID'],
    ['CROSSEX', 'LIGHTER'],
    ['HYPERLIQUID', 'CROSSEX'],
    ['LIGHTER', 'CROSSEX'],
  ] as [PlannedStep['from'], PlannedStep['to']][])('a Convert from %s to %s of 500,000 is still one Convert', (from, to) => {
    expect(convertSteps(from, to, 500_000).map(({ name, planned }) => [name, planned])).toEqual([['Convert', 500_000]]);
  });

  it.each([
    [494_999.99, [494_999.99]],
    [495_000, [495_000]],
    [495_000.01, [247_500.01, 247_500]],
    [500_000, [250_000, 250_000]],
    [500_000.01, [250_000.01, 250_000]],
    [990_000, [495_000, 495_000]],
    [1_000_000, [333_333.34, 333_333.33, 333_333.33]],
    [1_200_000, [400_000, 400_000, 400_000]],
    [6_000_000, [461_538.47, 461_538.47, ...Array(11).fill(461_538.46)]],
  ])('a Convert between Hyperliquid and Lighter of %d splits into pairs whose Convert to USDT halves are %o', (amount, chunks) => {
    for (const [from, to] of [
      ['HYPERLIQUID', 'LIGHTER'],
      ['LIGHTER', 'HYPERLIQUID'],
    ] as const) {
      const steps = convertSteps(from, to, amount);
      expect(steps.filter((step) => step.name === 'Convert to USDT').map((step) => step.planned)).toEqual(chunks);
      expect(steps.map((step) => step.name)).toEqual(chunks.flatMap(() => ['Convert to USDT', 'Convert to USDC']));
    }
  });
});

describe('runJob Convert over the 500,000 cap', () => {
  const quoteSizes = (h: ReturnType<typeof harness>) =>
    h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest.fromAmount);

  it('a Convert of 1,200,000 USDT into Hyperliquid quotes 400,000 three times, sends three orders, and ends done', async () => {
    const book = convertBook({ usdt: 1_200_000 });
    const h = harness(fakeClock(), { route: 'convert', steps: [convert(1_200_000)] }, book.handlers);

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'HYPERLIQUID' });
    expect(quoteSizes(h)).toEqual(['400000', '400000', '400000']);
    expect(h.sent('createCrossexConvertOrder').map((arg) => arg.crossexConvertOrderRequest.quoteId)).toEqual(['q1', 'q2', 'q3']);
    expect(job.steps.map(({ name, planned, qty, venueId, status }) => ({ name, planned, qty, venueId, status }))).toEqual([
      { name: 'Convert', planned: 400_000, qty: 399_200, venueId: 'c1', status: 'done' },
      { name: 'Convert', planned: 400_000, qty: 399_200, venueId: 'c2', status: 'done' },
      { name: 'Convert', planned: 400_000, qty: 399_200, venueId: 'c3', status: 'done' },
    ]);
    expect(book.cash()).toMatchObject({ usdt: 0, hyperliquid: 1_197_600 });
    expect(h.onHalt).not.toHaveBeenCalled();
  });

  it('a Convert of 1,200,000 USDC from Hyperliquid to Lighter runs three pairs, and each Convert to USDC sends what its own Convert to USDT returned', async () => {
    const book = convertBook({ hyperliquid: 1_200_000 });
    const h = harness(
      fakeClock(),
      { route: 'convert', steps: [between('HYPERLIQUID', 'LIGHTER', convert(1_200_000))] },
      book.handlers,
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'LIGHTER' });
    expect(job.steps.map(({ name, planned, qty }) => ({ name, planned, qty }))).toEqual(
      Array.from({ length: 3 }, () => [
        { name: 'Convert to USDT', planned: 400_000, qty: 399_200 },
        { name: 'Convert to USDC', planned: 399_200, qty: 398_401.6 },
      ]).flat(),
    );
    const requests = h.sent('createCrossexConvertQuote').map(({ crossexConvertQuoteRequest: q }) => [q.exchangeType, q.fromCoin, q.fromAmount]);
    expect(requests).toEqual(
      Array.from({ length: 3 }, () => [
        ['HYPERLIQUID', 'USDC', '400000'],
        ['LIGHTER', 'USDT', '399200'],
      ]).flat(),
    );
    expect(h.count('createCrossexConvertOrder')).toBe(6);
    expect(book.cash()).toMatchObject({ usdt: 0, hyperliquid: 0 });
    expect(book.cash().lighter).toBeCloseTo(1_195_204.8, 6);
  });

  it.each(CONVERT_CASES)(
    'a Convert route from %s to %s of %d quotes at most 500,000 at a time and converts the whole amount',
    async (from, to, amount) => {
      const book = convertBook({ usdt: 0, hyperliquid: 0, lighter: 0, [WALLET_OF[from]]: amount });
      const h = harness(fakeClock(), { route: 'convert', steps: [between(from, to, convert(amount))] }, book.handlers);

      await h.run();

      const job = h.jobs.read()!;
      const paired = from !== 'CROSSEX' && to !== 'CROSSEX';
      const requests = h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest);
      const firstCoin = from === 'CROSSEX' ? 'USDT' : 'USDC';
      const firsts = requests.filter((_, index) => !paired || index % 2 === 0);
      expect(job.status).toBe('done');
      const cap = capOf(from, to);
      expect(job.steps).toHaveLength(chunkCount(amount, cap) * (paired ? 2 : 1));
      expect(firsts).toHaveLength(chunkCount(amount, cap));
      for (const q of firsts) expect(q.fromCoin).toBe(firstCoin);
      for (const q of firsts) expect(Number(q.fromAmount)).toBeLessThanOrEqual(cap);
      for (const q of requests) expect(Number(q.fromAmount)).toBeLessThanOrEqual(CONVERT_MAX);
      if (firsts.length >= 2) for (const q of firsts) expect(Number(q.fromAmount)).toBeGreaterThanOrEqual(cap / 2);
      expect(nearestCents(sum(firsts.map((q) => Number(q.fromAmount))))).toBe(amount);
      if (paired) {
        for (let index = 1; index < requests.length; index += 2) {
          expect(Number(requests[index].fromAmount)).toBe(floorCents(job.steps[index - 1].qty ?? 0));
        }
      }
      expect(Math.abs(book.cash()[WALLET_OF[from]])).toBeLessThan(0.005);
    },
  );

  it('a restart after the second 400,000 chunk of a 1,200,000 Convert was sent and its order response lost: Resume finds it by quote id, sends it no second time, then sends the third chunk', async () => {
    const clock = fakeClock();
    const book = convertBook({ usdt: 1_200_000 });
    const q1 = book.sentBefore('USDT', 400_000);
    const q2 = book.sentBefore('USDT', 400_000);
    const h = harness(clock, { route: 'convert', steps: [convert(1_200_000)] }, book.handlers, (job) => {
      doneStep(job, 0, { venueId: 'c1', qty: 399_200, at: clock.now() });
      job.steps[0].quoteId = q1;
      Object.assign(job.steps[1], {
        text: tagFor(job.id, 2),
        quoteId: q2,
        qty: 399_200,
        status: 'running',
        startedAt: clock.now(),
        sentAt: clock.now(),
      });
      job.tagCount = 2;
      job.stepIndex = 1;
      job.fundsAt = 'HYPERLIQUID';
    });
    expect(h.jobs.haltIfRunning()).toBe(true);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.restart });

    await resumeRun(h, clock);

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'HYPERLIQUID' });
    expect(job.steps.map(({ quoteId, venueId, qty, status }) => ({ quoteId, venueId, qty, status }))).toEqual([
      { quoteId: 'q1', venueId: 'c1', qty: 399_200, status: 'done' },
      { quoteId: 'q2', venueId: 'c2', qty: 399_200, status: 'done' },
      { quoteId: 'q3', venueId: 'c3', qty: 399_200, status: 'done' },
    ]);
    expect(h.calls.getCrossexOrder).toEqual(['q2', 'c2']);
    expect(quoteSizes(h)).toEqual(['400000']);
    expect(h.sent('createCrossexConvertOrder').map((arg) => arg.crossexConvertOrderRequest.quoteId)).toEqual(['q3']);
    expect(book.cash()).toMatchObject({ usdt: 0, hyperliquid: 1_197_600 });
  });

  it('a mix job that drops rounds worth 2,000,000 runs only the pending Convert of 300,000 and keeps 2,000,000 as left', async () => {
    const h = harness(fakeClock(), { route: 'mix', steps: [round(1, 1_000_000), round(2, 1_000_000), convert(300_000)] }, {
      getCrossexAccount: seq(account({ marginBalance: 8, usdt: 2_300_000 })),
      createCrossexConvertQuote: quotesAt((from) => floorCents(from * 0.998)),
      createCrossexConvertOrder: ordersInTurn(),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', leftUsd: 2_000_000 });
    expect(job.steps.map(({ name, round: r, planned }) => ({ name, round: r, planned }))).toEqual([{ name: 'Convert', round: null, planned: 300_000 }]);
    expect(quoteSizes(h)).toEqual(['300000']);
    expect(h.count('createCrossexOrder')).toBe(0);
    expect(h.count('createCrossexTransfer')).toBe(0);
  });

  it('a mix job that drops a 700,000 round between Hyperliquid and Lighter runs only the planned 500,000 Convert halves and keeps 700,000 as left', async () => {
    const across = (step: Planned) => between('HYPERLIQUID', 'LIGHTER', step);
    const h = harness(fakeClock(), { route: 'mix', steps: [across(round(1, 700_000)), across(convert(500_000))] }, {
      getCrossexAccount: seq(account({ marginBalance: 8, hyperliquid: 1_200_000, usdt: 1_200_000 })),
      createCrossexConvertQuote: quotesAt((from) => floorCents(from * 0.998)),
      createCrossexConvertOrder: ordersInTurn(),
    });

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'LIGHTER', leftUsd: 700_000 });
    expect(job.steps.map(({ name }) => name)).toEqual(convertSteps('HYPERLIQUID', 'LIGHTER', 500_000).map(({ name }) => name));
    expect(sum(job.steps.filter((step) => step.name === 'Convert to USDT').map((step) => step.planned ?? 0))).toBe(500_000);
    for (const size of quoteSizes(h)) expect(Number(size)).toBeLessThanOrEqual(CONVERT_MAX);
  });

  it('a round dropped after both 500,000 chunks of its move were sent ends the job done, adds no Convert, keeps 30 as left and leaves the sent chunks alone', async () => {
    const clock = fakeClock();
    const h = harness(
      clock,
      { route: 'mix', steps: [convert(1_000_000), round(1, 30)] },
      {
        getCrossexAccount: seq(account({ marginBalance: 8 })),
        createCrossexConvertQuote: quotesAt((from) => floorCents(from * 0.998)),
        createCrossexConvertOrder: ordersInTurn(),
      },
      (job) => {
        doneStep(job, 0, { venueId: 'c-a', qty: 499_000, at: clock.now() });
        doneStep(job, 1, { venueId: 'c-b', qty: 499_000, at: clock.now() });
        job.stepIndex = 2;
        job.fundsAt = 'HYPERLIQUID';
      },
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', stepIndex: 1, haltReason: null, leftUsd: 30 });
    expect(job.steps.map(({ name, planned, venueId, qty }) => [name, planned, venueId, qty])).toEqual([
      ['Convert', 500_000, 'c-a', 499_000],
      ['Convert', 500_000, 'c-b', 499_000],
    ]);
    expect(quoteSizes(h)).toEqual([]);
  });

  it.each([
    ['HYPERLIQUID', 'CROSSEX', 1_000_000, 500_000],
    ['HYPERLIQUID', 'LIGHTER', 990_000, 495_000],
  ] as [PlannedStep['from'], PlannedStep['to'], number, number][])(
    'a Convert from %s to %s of %d with a wallet holding %d plus 0.004 sells that, and its empty second chunk ends at 0 with no quote',
    async (from, to, amount, held) => {
      const book = convertBook({ hyperliquid: held + 0.004 });
      const h = harness(fakeClock(), { route: 'convert', steps: [between(from, to, convert(amount))] }, book.handlers);

      await h.run();

      const job = h.jobs.read()!;
      const pair = to !== 'CROSSEX';
      const requests = h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest);
      expect(job).toMatchObject({ status: 'done', fundsAt: to });
      expect(h.onHalt).not.toHaveBeenCalled();
      expect(requests.filter((q) => q.fromCoin === 'USDC').map((q) => q.fromAmount)).toEqual([String(held)]);
      for (const q of requests) expect(Number(q.fromAmount)).toBeGreaterThan(0);
      expect(job.steps).toHaveLength(pair ? 4 : 2);
      for (const step of job.steps.slice(pair ? 2 : 1)) expect(step).toMatchObject({ qty: 0, status: 'done', quoteId: null });
    },
  );

  it('a Convert of 990,000 from Hyperliquid to Lighter at a USDC bid of 1.0121 runs two pairs of 495,000, and no Convert to USDC sends over 500,000', async () => {
    const book = convertBook({ hyperliquid: 990_000 }, [], { USDC: 1.0121 * 0.998, USDT: 0.998 / 1.0121 });
    const h = harness(
      fakeClock(),
      { route: 'convert', steps: [between('HYPERLIQUID', 'LIGHTER', convert(990_000))] },
      { ...book.handlers, listTickers: tickerAt('1.0121', '1.0122') },
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', fundsAt: 'LIGHTER' });
    const requests = h.sent('createCrossexConvertQuote').map((arg) => arg.crossexConvertQuoteRequest);
    expect(requests.filter((q) => q.fromCoin === 'USDC').map((q) => q.fromAmount)).toEqual(['495000', '495000']);
    const seconds = requests.filter((q) => q.fromCoin === 'USDT').map((q) => Number(q.fromAmount));
    expect(seconds).toEqual([499_987.52, 499_987.52]);
    for (const amount of seconds) expect(amount).toBeLessThanOrEqual(CONVERT_MAX);
    expect(h.count('createCrossexConvertOrder')).toBe(4);
    expect(h.onHalt).not.toHaveBeenCalled();
  });

  it('a Convert of 990,000 from Hyperliquid to Lighter at a USDC bid of 1.0122 halts its first Convert to USDC with the too-big text and asks for no second quote', async () => {
    const book = convertBook({ hyperliquid: 990_000 }, [], { USDC: 1.0122 * 0.998, USDT: 0.998 / 1.0122 });
    const h = harness(
      fakeClock(),
      { route: 'convert', steps: [between('HYPERLIQUID', 'LIGHTER', convert(990_000))] },
      { ...book.handlers, listTickers: tickerAt('1.0122', '1.0123') },
    );

    await h.run();

    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', stepIndex: 1, fundsAt: 'CROSSEX', haltReason: HALT_TEXT.convertTooBig });
    expect(job.steps[0]).toMatchObject({ status: 'done', planned: 495_000 });
    expect(job.steps[0].qty).toBeGreaterThan(CONVERT_MAX);
    expect(job.steps[1]).toMatchObject({ quoteId: null, venueId: null, qty: null });
    expect(h.count('createCrossexConvertQuote')).toBe(1);
    expect(h.count('createCrossexConvertOrder')).toBe(1);
    expect(book.cash().usdt).toBeGreaterThan(CONVERT_MAX);
    expect(h.onHalt).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['CROSSEX', 'HYPERLIQUID', 500_000.01],
    ['CROSSEX', 'HYPERLIQUID', 6_000_000],
    ['HYPERLIQUID', 'CROSSEX', 1_000_000],
    ['HYPERLIQUID', 'LIGHTER', 500_000.01],
    ['HYPERLIQUID', 'LIGHTER', 6_000_000],
  ] as [PlannedStep['from'], PlannedStep['to'], number][])(
    'a job saved by an older version with one Convert from %s to %s of %d halts with the too-big text, asks for no quote, and a Resume halts the same way',
    async (from, to, amount) => {
      const clock = fakeClock();
      const book = convertBook({ usdt: 2 * amount, hyperliquid: 2 * amount });
      const legacy = (job: Job): void => {
        const pair = from !== 'CROSSEX' && to !== 'CROSSEX';
        job.steps = job.steps.slice(0, pair ? 2 : 1);
        job.steps[0].planned = amount;
        if (pair) job.steps[1].planned = floorCents(amount * 0.998);
      };
      const h = harness(clock, { route: 'convert', steps: [between(from, to, convert(amount))] }, book.handlers, legacy);

      await h.run();

      let job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', stepIndex: 0, haltReason: HALT_TEXT.convertTooBig });
      expect(job.haltReason).toBe('Gate takes at most 500,000 in one Convert. Abandon this rebalance and start a new one.');
      expect(job.steps[0]).toMatchObject({ quoteId: null, venueId: null, qty: null });
      expect(h.onHalt).toHaveBeenCalledTimes(1);

      await resumeRun(h, clock);

      job = h.jobs.read()!;
      expect(job).toMatchObject({ status: 'halted', stepIndex: 0, haltReason: HALT_TEXT.convertTooBig });
      expect(h.count('createCrossexConvertQuote')).toBe(0);
      expect(h.count('createCrossexConvertOrder')).toBe(0);
      expect(h.count('listTickers')).toBe(0);
      expect(book.cash()).toMatchObject({ usdt: 2 * amount, hyperliquid: 2 * amount });
    },
  );
});

const HL_ETH = 'HYPERLIQUID_FUTURE_ETH_USDC';
const GATE_ETH = 'GATE_FUTURE_ETH_USDT';

const realizeLeg = (over: Partial<RealizeLeg> = {}): RealizeLeg => ({
  pool: 'HYPERLIQUID',
  symbol: HL_ETH,
  exchange: 'HYPERLIQUID',
  base: 'ETH',
  side: 'SHORT',
  positionQty: 66,
  qty: 53.8,
  realizedUsd: 34_386,
  convert: { amount: 10_298, count: 1, feeUsd: 20.6 },
  closeFeeUsd: 51.2,
  reopenFeeUsd: 51.19,
  closeImpactUsd: 9.44,
  reopenImpactUsd: 9.44,
  impactBp: 1,
  closeMakerFeeUsd: 20.48,
  ...over,
});
const realizeOf = (...legs: RealizeLeg[]): RealizePlan => ({
  legs,
  refused: null,
  estimates: { maker: realizeEstimateOf({ legs }, 'maker'), market: realizeEstimateOf({ legs }, 'market') },
});
const heldShort = seq({ body: [{ symbol: HL_ETH, positionQty: '-12.2', initialMargin: '2440' }] });

type OrderReq = RequestOf<'createCrossexOrder'>['crossexOrderRequest'];
type Fill = { state: string; executed: string; reason?: string };
type Outcome = Fill & { later?: Fill[] };
type Placed = { id: string; req: OrderReq; fill: Fill; later: Fill[] };

const bookAt = (bid: number, ask: number): NormalizedBook => ({ bids: [[bid, 1_000]], asks: [[ask, 1_000]], ts: 0 });
const BOOK = bookAt(2999.9, 3000.1);
const filled = (req: OrderReq): Outcome => ({ state: 'FILLED', executed: req.qty ?? '0' });

const marginRefused = { now: false };

const withUsdtDebt = (body: ReturnType<typeof account>): ReturnType<typeof account> => {
  const [usdt, ...rest] = body.body.assets;
  if ('liability' in usdt) return body;
  const debt = { ...usdt, liability: '1000000000', borrowingInitialMargin: '200000000' } as typeof usdt;
  return { body: { ...body.body, assets: [debt, ...rest] } };
};

function sliceVenue(decide: (req: OrderReq, index: number) => Outcome | (() => never) = filled, given = account({ hyperliquid: 1_000, availableMargin: 1e9 })) {
  const accountBody = withUsdtDebt(given);
  marginRefused.now = false;
  const convertOrders = ordersInTurn();
  const roomy = { body: { ...accountBody.body, availableMargin: String(Math.max(1e9, Number(accountBody.body.availableMargin))) } };
  const placed: Placed[] = [];
  const cancels: string[] = [];
  const find = (key: string) => placed.find((p) => p.id === key || p.req.text === key);
  const handlers: Record<string, Handler> = {
    createCrossexOrder: async (arg: RequestOf<'createCrossexOrder'>) => {
      const req = arg.crossexOrderRequest;
      const out = decide(req, placed.length);
      if (typeof out === 'function') return out();
      const id = `o${placed.length + 1}`;
      placed.push({ id, req, fill: { state: out.state, executed: out.executed, reason: out.reason }, later: [...(out.later ?? [])] });
      return created(id);
    },
    getCrossexOrder: async (key: string) => {
      const p = find(key);
      if (!p) return gateError(404, 'ORDER_NOT_FOUND', 'Order not found')();
      const next = p.later.shift();
      if (next) p.fill = next;
      return { body: { orderId: p.id, text: p.req.text, state: p.fill.state, executedQty: p.fill.executed, reason: p.fill.reason ?? '', fee: '0' } };
    },
    cancelCrossexOrder: async (id: string) => {
      cancels.push(id);
      const p = find(id);
      if (p && !/FILLED|CANCEL/.test(p.fill.state)) {
        p.fill = { ...p.fill, state: 'CANCELLED' };
        p.later = [];
      }
      return { body: {} };
    },
    listCrossexRuleSymbols: seq({
      body: [HL_ETH, GATE_ETH].map((symbol) => ({ symbol, state: 'live', lotSize: '0.0001', minSize: '0.0001', tickSize: '0.1', businessType: 'FUTURE' })),
    }),
    getCrossexAccount: async () => (marginRefused.now ? accountBody : roomy),
    listCrossexPositions: heldShort,
    listCrossexOpenOrders: seq({ body: [] }),
    listCrossexHistoryOrders: seq({ body: [] }),
    createCrossexConvertQuote: quotesAt((from) => from * 0.998),
    createCrossexConvertOrder: async (...args: unknown[]) => {
      marginRefused.now = false;
      return (convertOrders as (...rest: unknown[]) => Promise<unknown>)(...args);
    },
  };
  const reqs = () => placed.map((p) => p.req);
  return { placed, cancels, handlers, reqs };
}

const sliceLeg = (over: Partial<RealizeLeg> = {}): RealizeLeg => realizeLeg({ qty: 10, positionQty: 66, convert: null, ...over });

function sliceRun(
  venue: ReturnType<typeof sliceVenue>,
  opts: { exec?: 'maker' | 'market'; sliceUsd?: number; leg?: Partial<RealizeLeg>; book?: () => NormalizedBook; delever?: DeleverJobInput; edit?: (job: Job) => void } = {},
) {
  const clock = fakeClock();
  const realize = realizeOf(sliceLeg(opts.leg));
  const h = harness(clock, { route: 'loop', steps: [] }, venue.handlers, (job) => {
    const sliced = newJob(
      {
        route: 'loop',
        steps: [],
        amount: 0,
        costUsd: 0,
        target: [],
        userId: null,
        kind: opts.delever ? 'delever' : 'realize',
        exec: opts.exec ?? 'maker',
        sliceUsd: opts.sliceUsd ?? 15_000,
        realize: opts.delever ? null : realize,
        delever: opts.delever ?? null,
      },
      clock.now(),
    );
    Object.assign(job, sliced);
    opts.edit?.(job);
  });
  Object.assign(h.deps, { book: async () => (opts.book ? opts.book() : BOOK) });
  borosSpy.gateCalls = () => h.sequence.length;
  const run = { ...h, clock, resume: () => resumeRun(h, clock) };
  childEngine(run);
  return run;
}

const hedgeRefused = (req: DealRequest): ChildOutcome => ({ a: req.qty, b: '0', mode: 'HALTED', haltKind: 'hedge-margin' });

describe('slices: the follow', () => {
  const marginRefusals = (accountBody = account({ hyperliquid: 1_000, availableMargin: 1e9 })) => {
    const h = sliceRun(sliceVenue(filled, accountBody), { exec: 'market', sliceUsd: 3_000 });
    return { h, engine: childEngine(h, hedgeRefused) };
  };

  it('retry convert capped at 3 per job', async () => {
    const { h } = marginRefusals();
    await h.run();
    expect(h.count('createCrossexConvertOrder')).toBe(RETRY_CONVERT_CAP);
    expect(h.jobs.read()?.retryConverts).toBe(3);
  });

  it('counts each retry Convert in the cost so far', async () => {
    const { h } = marginRefusals();
    await h.run();
    const lost = h.sent('createCrossexConvertQuote').reduce((total, arg) => total + Number(arg.crossexConvertQuoteRequest.fromAmount) * 0.002, 0);
    expect(lost).toBeGreaterThan(0);
    expect(h.jobs.read()?.totalCostUsd).toBeCloseTo(lost, 1);
    expect(h.jobs.read()?.feeSoFarUsd).toBeCloseTo(lost, 1);
  });

  it('a profitable margin Convert lowers total cost without reducing trading fees', async () => {
    const venue = sliceVenue(filled, account({ hyperliquid: 1_000, availableMargin: 1e9 }));
    venue.handlers.createCrossexConvertQuote = quotesAt((from) => from * 1.001);
    const h = sliceRun(venue, { exec: 'market', sliceUsd: 3_000 });
    childEngine(h, hedgeRefused);
    await h.run();
    const gain = h.sent('createCrossexConvertQuote').reduce((sum, arg) => sum + Number(arg.crossexConvertQuoteRequest.fromAmount) * 0.001, 0);
    expect(gain).toBeGreaterThan(0);
    expect(h.jobs.read()?.totalCostUsd).toBeCloseTo(-gain, 2);
    expect(h.jobs.read()?.feeSoFarUsd).toBeCloseTo(0, 2);
  });

  it('fourth margin refusal halts', async () => {
    const { h, engine } = marginRefusals();
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: `${REOPEN_HALT.convertCap} The Hyperliquid short is 1 ETH smaller than before.`, haltKind: 'margin' });
    expect(engine.requests).toHaveLength(4);
  });

  it('no convert at zero borrow', async () => {
    const body = account({ hyperliquid: 1_000, availableMargin: 1e9 });
    body.body.assets[0] = { ...body.body.assets[0], liability: '0' } as (typeof body.body.assets)[number];
    const { h, engine } = marginRefusals(body);
    await h.run();
    expect(h.count('createCrossexConvertQuote')).toBe(0);
    expect(engine.requests).toHaveLength(1);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: `${REOPEN_HALT.noBorrow('HYPERLIQUID')} The Hyperliquid short is 1 ETH smaller than before.` });
  });
});

describe('slices: retry Convert at size', () => {
  const RUNGS = [50, 5_000, 100_000, 1_000_000, 6_000_000];
  const OPEN_QTY = 10;
  const IMPACT = impactOf(BOOK, 'SELL', 3000, OPEN_QTY)?.usd ?? 0;
  const NAKED = OPEN_QTY * 3000 * driftShareOf(GAP_CONVERT_SEC);
  const DEBT_DRIFT = 0.2 * OPEN_QTY * 3000 * driftShareOf(DRIFT_DEFAULT_SEC);
  const marginFor = (usd: number): number => Math.max(1, Math.round(((usd * LIFT - OPEN_QTY * 3000 * 0.002 - IMPACT - NAKED - DEBT_DRIFT) / (1.05 + driftShareOf(DRIFT_DEFAULT_SEC))) * 100) / 100);
  const retryNeed = (marginUsd: number, exposureUsd = marginUsd + 0.2 * OPEN_QTY * 3000): number =>
    ceilCents(
      ceilCents(
        (marginUsd +
          sliceReserveUsd({ qty: OPEN_QTY, price: 3000, marginPerCoin: marginUsd / OPEN_QTY, impactUsd: IMPACT, seconds: DRIFT_DEFAULT_SEC, exposureUsd, nakedUsd: OPEN_QTY * 3000, nakedSec: GAP_CONVERT_SEC })) /
          LIFT,
      ) * 1.05,
    );
  const sized = (marginUsd: number, cash: number, refusals = 1, liability?: string, availableMargin = 0) => {
    const body = account({ hyperliquid: cash, availableMargin });
    if (liability !== undefined) body.body.assets[0] = { ...body.body.assets[0], liability } as (typeof body.body.assets)[number];
    const venue = sliceVenue(filled, body);
    venue.handlers.listCrossexPositions = seq({ body: [{ symbol: HL_ETH, positionQty: String(-OPEN_QTY), initialMargin: String(marginUsd) }] });
    const h = sliceRun(venue, { exec: 'market', sliceUsd: 30_000, leg: { qty: refusals > 1 ? 4 * OPEN_QTY : OPEN_QTY } });
    childEngine(h, (req, index) => (index < refusals ? hedgeRefused(req) : {}));
    return h;
  };
  const quoted = (h: ReturnType<typeof sliceRun>) => h.sent('createCrossexConvertQuote').map((arg) => Number(arg.crossexConvertQuoteRequest.fromAmount));
  const cents = (amounts: number[]) => amounts.reduce((total, amount) => total + Math.round(amount * 100), 0);
  const retryAmount = (h: ReturnType<typeof sliceRun>) => h.jobs.read()?.steps.find((step) => step.retry)?.retry?.convertAmount;

  it.each(RUNGS)('converts the reopen margin plus its reserve over the live lift, plus 5%%, to the cent (%d USD)', async (usd) => {
    const marginUsd = marginFor(usd);
    const expected = Math.min(usd * 2, Math.max(11, retryNeed(marginUsd)));
    const h = sized(marginUsd, usd * 2);
    await h.run();
    expect(retryAmount(h)).toBe(expected);
    if (usd >= 5_000) expect(Math.abs(expected - usd * 1.05)).toBeLessThan(usd * 0.001 + 0.02);
    const amounts = quoted(h);
    expect(amounts).toHaveLength(chunkCount(expected));
    for (const amount of amounts) expect(amount).toBeLessThanOrEqual(CONVERT_MAX);
    expect(cents(amounts)).toBe(Math.round(expected * 100));
    if (usd === 6_000_000) expect(amounts.length).toBeGreaterThan(1);
    expect(h.jobs.read()).toMatchObject({ status: 'done', retryConverts: 1 });
  });

  it.each(RUNGS)('never converts past the cash in the wallet (%d USD)', async (usd) => {
    const cash = usd / 2 + 0.017;
    const h = sized(marginFor(usd), cash);
    await h.run();
    const kept = Math.round((usd / 2) * 100 + 1) / 100;
    expect(retryAmount(h)).toBe(kept);
    const amounts = quoted(h);
    for (const amount of amounts) expect(amount).toBeLessThanOrEqual(CONVERT_MAX);
    expect(cents(amounts)).toBe(Math.round(kept * 100));
    expect(cents(amounts)).toBeLessThanOrEqual(Math.round(cash * 100));
  });

  it.each([50, 6_000_000])('at most 3 retry Converts per job, and none before a slice while free margin covers it (%d USD)', async (usd) => {
    const h = sized(marginFor(usd), usd * 2, Number.POSITIVE_INFINITY, undefined, 1e12);
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: `${REOPEN_HALT.convertCap} The Hyperliquid short is 10 ETH smaller than before.`, haltKind: 'margin', retryConverts: RETRY_CONVERT_CAP, fallbackConverts: 0 });
    expect(h.count('createCrossexConvertOrder')).toBe(RETRY_CONVERT_CAP * chunkCount(retryNeed(marginFor(usd))));
  });

  it.each([50, 6_000_000])('no retry Convert once the To wallet borrow is 0 (%d USD)', async (usd) => {
    const h = sized(marginFor(usd), usd * 2, 1, '0');
    await h.run();
    expect(h.count('createCrossexConvertQuote')).toBe(0);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: `${REOPEN_HALT.noBorrow('HYPERLIQUID')} The Hyperliquid short is 10 ETH smaller than before.`, haltKind: 'margin', retryConverts: 0 });
  });

  it.each([50, 6_000_000])('a hedged last slice that closes the whole position Converts the reopen need it read before the close, not an 11 USDC retry (%d USD)', async (usd) => {
    const marginUsd = marginFor(usd);
    const body = account({ hyperliquid: usd * 2, availableMargin: 0 });
    const venue = sliceVenue(filled, body);
    let flat = false;
    venue.handlers.listCrossexPositions = (async () => ({ body: flat ? [] : [{ symbol: HL_ETH, positionQty: String(-OPEN_QTY), initialMargin: String(marginUsd), entryPrice: '3400', markPrice: '3000' }] })) as typeof venue.handlers.listCrossexPositions;
    const h = sliceRun(venue, { exec: 'market', sliceUsd: 30_000, leg: { qty: OPEN_QTY } });
    childEngine(h, (req, index) => {
      if (index > 0) return {};
      flat = true;
      return hedgeRefused(req);
    });
    await h.run();
    expect(retryAmount(h)).toBe(Math.min(usd * 2, Math.max(11, retryNeed(marginUsd, 0))));
    expect(h.jobs.read()).toMatchObject({ status: 'done', retryConverts: 1 });
  });
});

function requested(engine: ReturnType<typeof childEngine>, symbol: string): number {
  return engine.requests.reduce((total, req) => total + (req.a.symbol === symbol || req.b?.symbol === symbol ? Number(req.qty) : 0), 0);
}

function filledOn(engine: ReturnType<typeof childEngine>, symbol: string): number {
  return engine.store.listPairs().reduce((total, pair) => {
    const proj = project(pair, engine.store.listOrders(pair.id));
    return total + (pair.a.contract === symbol ? Number(proj.aFilled) : 0) + (pair.b?.contract === symbol ? Number(proj.bFilled) : 0);
  }, 0);
}

const deleverAt = (q: number, yu = 50): DeleverJobInput => ({
  makerLeg: 0,
  legs: [
    { symbol: HL_ETH, exchange: 'HYPERLIQUID', base: 'ETH', side: 'SHORT', before: 2 * q, after: q, closeQty: q },
    { symbol: GATE_ETH, exchange: 'GATE', base: 'ETH', side: 'LONG', before: 2 * q, after: q, closeQty: q },
  ],
  boros: [{ marketId: 7, before: 2 * yu, after: yu, closeSize: yu }],
});

describe('slices: Boros part-fills after the last perp slice', () => {
  it.each([
    [5, 7_500, 50, 30],
    [2_000, 1_500_000, 1_000_000, 999_999.5],
  ])('%d ETH a leg: the Boros close fills part and the job halts on Boros', async (q, sliceUsd, yu, part) => {
    borosSpy.calls.length = 0;
    vi.mocked(closeBorosLegs).mockImplementationOnce(async (_deps, input) => {
      borosSpy.calls.push({ input, gateCalls: 0 });
      return { filled: input.legs.map((leg) => ({ marketId: leg.marketId, size: part })), rest: input.legs.map((leg) => ({ marketId: leg.marketId, size: leg.size - part })), held: [] };
    });
    const h = sliceRun(sliceVenue(), { delever: deleverAt(q, yu), sliceUsd });
    const engine = childEngine(h);
    Object.assign(h.deps, { boros: { deps: {} as BorosCloseDeps, address: '0x00000000000000000000000000000000000000a1' } });
    await h.run();
    expect(requested(engine, HL_ETH)).toBeCloseTo(q, 6);
    expect((borosSpy.calls[0].input as BorosCloseInput).legs).toEqual([{ marketId: 7, size: yu, keep: yu }]);
    expect(h.jobs.read()).toMatchObject({
      status: 'halted',
      haltKind: 'boros',
      haltReason: borosPartText(yu - part),
      borosLeftYu: yu - part,
      delever: { boros: [{ closed: part }] },
    });
    expect(h.onHalt).toHaveBeenCalled();
  });
});

describe('slices: a follow lot coarser than the lead lot', () => {
  const coarseRun = async (q: number, sliceUsd: number, followMinNotional = '0') => {
    const venue = sliceVenue();
    venue.handlers.listCrossexRuleSymbols = seq({
      body: [
        { symbol: HL_ETH, state: 'live', lotSize: '0.00001', minSize: '0.00001', tickSize: '0.1', businessType: 'FUTURE' },
        { symbol: GATE_ETH, state: 'live', lotSize: '0.001', minSize: '0.001', minNotional: followMinNotional, tickSize: '0.1', businessType: 'FUTURE' },
      ],
    });
    const h = sliceRun(venue, { delever: deleverAt(q), sliceUsd, exec: 'market' });
    const engine = childEngine(h);
    Object.assign(h.deps, { boros: { deps: {} as BorosCloseDeps, address: '0x00000000000000000000000000000000000000a1' } });
    await h.run();
    const wholeCoarseLots = engine.requests.every((req) => Number.isInteger(Math.round(Number(req.qty) * 1e6) / 1e3));
    return { h, engine, job: h.jobs.read(), wholeCoarseLots };
  };

  it.each([
    [50, 25_000, 0.0004],
    [6_000_000, 100_000, 0.0004],
    [50, 25_000, 0.0005],
    [6_000_000, 100_000, 0.0005],
  ])('a lead remainder under one follow lot never over-closes the follow and leaves both legs hedged (%d USD, %d slice, %d ETH)', async (usd, sliceUsd, rest) => {
    const followed = Number(floorToStep(usd / 3000, '0.001'));
    const { job, engine, h, wholeCoarseLots } = await coarseRun(followed + rest, sliceUsd);
    expect(requested(engine, HL_ETH)).toBeCloseTo(followed, 6);
    expect(requested(engine, GATE_ETH)).toBeCloseTo(followed, 6);
    expect(wholeCoarseLots).toBe(true);
    expect(job).toMatchObject({ status: 'done', haltReason: null });
    expect(job?.steps.map((step) => step.status)).toEqual(['done', 'done']);
    expect(h.onHalt).not.toHaveBeenCalled();
    expect(job?.openGaps ?? []).toEqual([]);
  });

  it.each([
    [50, 25_000, 0],
    [100_000, 25_000, 2],
    [6_000_000, 100_000, 60],
  ])('a last lead slice between the lead and follow minimums still sends the follow (%d USD)', async (_usd, sliceUsd, slices) => {
    const q = Number((slices * Number(floorToStep(sliceUsd / 3000, '0.00001')) + 0.01).toFixed(5));
    const { job, engine, wholeCoarseLots } = await coarseRun(q, sliceUsd, '50');
    const followed = Number(floorToStep(q, '0.001'));
    expect(requested(engine, HL_ETH)).toBeCloseTo(followed, 6);
    expect(requested(engine, GATE_ETH)).toBeCloseTo(followed, 6);
    expect(wholeCoarseLots).toBe(true);
    expect(job?.status).toBe('done');
    expect(job?.steps.map((step) => step.status)).toEqual(['done', 'done']);
  });
});

describe('slices: lots that do not divide each other', () => {
  it.each([
    [0.03, 30],
    [0.6, 300],
    [600, 300_000],
  ])('lots of 0.003 and 0.002 send both legs in steps of 0.006 (%d ETH a leg, $%d slices)', async (q, sliceUsd) => {
    const venue = sliceVenue();
    venue.handlers.listCrossexRuleSymbols = seq({
      body: [
        { symbol: HL_ETH, state: 'live', lotSize: '0.003', minSize: '0.003', tickSize: '0.1', businessType: 'FUTURE' },
        { symbol: GATE_ETH, state: 'live', lotSize: '0.002', minSize: '0.002', tickSize: '0.1', businessType: 'FUTURE' },
      ],
    });
    const h = sliceRun(venue, { delever: deleverAt(q), sliceUsd, exec: 'market' });
    const engine = childEngine(h);
    Object.assign(h.deps, { boros: { deps: {} as BorosCloseDeps, address: '0x00000000000000000000000000000000000000a1' } });
    await h.run();
    const steps = engine.requests.map((req) => Math.round(Number(req.qty) * 1e6) / 6_000);
    expect(engine.requests.length).toBeGreaterThan(0);
    expect(steps.every((n) => Number.isInteger(Math.round(n * 1e6) / 1e6))).toBe(true);
    expect(requested(engine, HL_ETH)).toBeCloseTo(q, 6);
    expect(requested(engine, GATE_ETH)).toBeCloseTo(q, 6);
    expect(h.jobs.read()).toMatchObject({ status: 'done', haltReason: null });
  });
});

describe('slices: a close leg that is not reduce-only is never sent', () => {
  it('a Delever step whose follow lost reduce-only halts before the send', async () => {
    const h = sliceRun(sliceVenue(), {
      delever: deleverAt(5),
      sliceUsd: 7_500,
      exec: 'market',
      edit: (job) => {
        const step = job.steps.find((row) => row.follow)!;
        step.follow = { ...step.follow!, reduceOnly: false };
      },
    });
    const engine = childEngine(h);
    await h.run();
    expect(engine.requests).toHaveLength(0);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: CLOSE_NOT_REDUCE_ONLY(GATE_ETH), slice: { index: 1 } });
    expect(h.jobs.read()?.steps.find((row) => row.follow)?.lead ?? null).toBeNull();
  });
});

describe('slices: pause, boot and fix', () => {
  it('pause halts after the current slice, with no alert', async () => {
    const h = sliceRun(sliceVenue(), { exec: 'market' });
    const live = liveJobOf(h);
    const engine = childEngine(h, (_req, index) => {
      if (index === 0) live().pauseRequested = true;
      return {};
    });
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', paused: true, pauseRequested: false, haltReason: null, haltKind: null, slice: { index: 1 } });
    expect(engine.requests).toHaveLength(1);
    expect(h.onHalt).not.toHaveBeenCalled();
    await h.resume();
    expect(engine.requests.map((req) => req.qty)).toEqual(['5', '5']);
    expect(h.jobs.read()).toMatchObject({ status: 'done', paused: false, slice: { index: 2 } });
  });

  const childAtBoot = async (pause: boolean, out: ChildOutcome) => {
    const h = sliceRun(sliceVenue(), { exec: 'market' });
    const engine = childEngine(h, (_req, index) => (index === 0 ? out : {}));
    const job = h.jobs.read()!;
    const id = `${job.id}-s1-1`;
    await (h.deps as unknown as { twap: TwapRunDeps }).twap.createChild({ id, a: { symbol: HL_ETH, side: 'BUY', reduceOnly: true }, b: { symbol: HL_ETH, side: 'SELL' }, qty: '5', execution: 'taker' } as DealRequest);
    job.steps[0].lead = { text: id, venueId: null, sentAt: h.clock.now(), credited: 0, poc: false, price: null };
    job.steps[0].cut = { qty: 5, from: 0, at: h.clock.now(), ioc: true };
    job.slice = { index: 1, count: 2, sizeUsd: 15_000 };
    job.pauseRequested = pause;
    if (out.mode === 'HALTED') {
      job.status = 'halted';
      job.haltKind = 'hedge-margin';
      job.haltReason = 'Hyperliquid refused the hedge in slice 1';
    }
    h.jobs.write(job);
    return { h, engine, id };
  };
  const resting: ChildOutcome = { a: '2', b: '0', mode: 'OPENING' };

  it('cancelRestingLead stops the live child, halts, and resume hedges what filled', async () => {
    const { h, engine, id } = await childAtBoot(false, resting);
    await cancelRestingLead(h.deps, h.jobs.read()!);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.restartGap, haltKind: 'restart', notHedgedQty: 2 });
    expect(engine.store.getPair(id)?.mode).toBe('STOPPING');
    await h.resume();
    expect(engine.requests.map((req) => req.qty)).toEqual(['5', '5', '3']);
    expect(h.jobs.read()?.realize?.legs[0].filledQty).toBeCloseTo(10, 9);
    expect(h.jobs.read()?.status).toBe('done');
  });

  it('boot keeps a pause request', async () => {
    const { h, engine } = await childAtBoot(true, resting);
    await cancelRestingLead(h.deps, h.jobs.read()!);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', pauseRequested: true, paused: false });
    await h.resume();
    expect(engine.requests).toHaveLength(1);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', paused: true, slice: { index: 1 } });
    expect(h.jobs.read()?.realize?.legs[0].filledQty).toBeCloseTo(2, 9);
  });

  it('applyFix market resumes the halted child, which hedges what filled, and goes on', async () => {
    const { h, engine, id } = await childAtBoot(false, { a: '2', b: '0', mode: 'HALTED', haltKind: 'hedge-margin' });
    const job = await applyFix(h.deps, h.jobs.read()!, 'market');
    expect(engine.modes).toEqual([`${id}:STOPPING`]);
    expect(engine.store.getPair(id)?.mode).toBe('DONE');
    expect(job).toMatchObject({ status: 'running', haltReason: null, haltKind: null });
    expect(job.steps[0].qty).toBeCloseTo(2, 9);
  });

  it('a boot pass finishes the reopen after a retry Convert, then halts as a restart and starts no new slice', async () => {
    const { h, engine, id } = await childAtBoot(false, { a: '5', b: '0', mode: 'HALTED', haltKind: 'hedge-margin' });
    const job = h.jobs.read()!;
    Object.assign(job, { status: 'running', haltKind: null, haltReason: null });
    job.steps[0].retry = { reason: 'margin', convertAmount: 100 };
    h.jobs.write(job);
    await runJob({ ...h.deps, pollOnly: true });
    expect(engine.store.getPair(id)?.mode).toBe('DONE');
    expect(engine.requests).toHaveLength(1);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.restart, haltKind: 'restart' });
    expect(h.jobs.read()?.realize?.legs[0].filledQty).toBeCloseTo(5, 9);
  });

  it('Abandon ends a halted reopen child, so it never retries the hedge after the trader closes the gap', async () => {
    const { h, engine, id } = await childAtBoot(false, { a: '2', b: '0', mode: 'HALTED', haltKind: 'hedge-margin' });
    await endHaltedChildren(h.deps, h.jobs.read()!);
    const pair = engine.store.getPair(id);
    expect(pair?.mode).toBe('DONE');
    expect(pair?.hedgeNotBefore).toBe(Number.MAX_SAFE_INTEGER);
    expect(engine.store.listPairs({ activeOnly: true }).some((row) => row.id === id)).toBe(false);
  });

  it('Abandon charges the fee and realized profit of the child the halt left behind, once', async () => {
    const { h, engine, id } = await childAtBoot(false, { a: '2', b: '0', mode: 'HALTED', haltKind: 'hedge-margin' });
    Object.assign((h.deps as unknown as { twap: TwapRunDeps }).twap, { readFees: async (ids: string[]) => Object.fromEntries(ids.map((each) => [each, each === id ? -1.5 : 0])) });
    const job = h.jobs.read()!;
    const lead = job.steps[0].lead!;
    lead.entry = 3_100;
    await endHaltedChildren(h.deps, job);
    const before = { fee: job.feeSoFarUsd, gained: job.realize!.legs[0].realizedUsd };
    await costLeftChild(h.deps, job);
    const avg = Number(engine.store.avgFillPrice(id, 'A'));
    expect(job.feeSoFarUsd - before.fee).toBeCloseTo(1.5, 9);
    expect(Math.abs(job.realize!.legs[0].realizedUsd - before.gained)).toBeCloseTo(2 * Math.abs(3_100 - avg), 6);
  });

  it('a slice still waiting on its fee read when Abandon is pressed is charged once', async () => {
    const { h, id } = await childAtBoot(false, { a: '2', b: '0', mode: 'HALTED', haltKind: 'hedge-margin' });
    let answer = (_fees: Record<string, number>): void => undefined;
    const slowRead = new Promise<Record<string, number>>((resolve) => (answer = resolve));
    Object.assign((h.deps as unknown as { twap: TwapRunDeps }).twap, { readFees: () => slowRead });
    const job = h.jobs.read()!;
    await endHaltedChildren(h.deps, job);
    const fee = job.feeSoFarUsd;
    const charges = [costLeftChild(h.deps, job), costLeftChild(h.deps, job)];
    answer({ [id]: -1.5 });
    await Promise.all(charges);
    expect(job.feeSoFarUsd - fee).toBeCloseTo(1.5, 9);
  });

  it('Abandon charges nothing when the last slice was charged already', async () => {
    const { h, id } = await childAtBoot(false, { a: '2', b: '0', mode: 'HALTED', haltKind: 'hedge-margin' });
    Object.assign((h.deps as unknown as { twap: TwapRunDeps }).twap, { readFees: async () => ({ [id]: -1.5 }) });
    const job = h.jobs.read()!;
    job.steps[0].lead = null;
    const fee = job.feeSoFarUsd;
    await costLeftChild(h.deps, job);
    expect(job.feeSoFarUsd).toBe(fee);
  });
});

describe('slices: delever', () => {
  const makerLeg = pickMakerLeg({ makerRate: 0.0002, takerRate: 0.0005, slippagePct: 0 }, { makerRate: 0, takerRate: 0.00016, slippagePct: 0 }).leg === 'a' ? 0 : 1;
  const delever: DeleverJobInput = {
    makerLeg,
    legs: [
      { symbol: HL_ETH, exchange: 'HYPERLIQUID', base: 'ETH', side: 'SHORT', before: 10, after: 5, closeQty: 5 },
      { symbol: GATE_ETH, exchange: 'GATE', base: 'ETH', side: 'LONG', before: 10, after: 5, closeQty: 5 },
    ],
    boros: [{ marketId: 7, before: 100, after: 50, closeSize: 50 }],
  };
  const closeSide = (side: 'LONG' | 'SHORT') => (side === 'LONG' ? 'SELL' : 'BUY');
  const deleverRun = (slippage?: number, script?: (req: DealRequest, index: number) => ChildOutcome) => {
    borosSpy.calls.length = 0;
    const venue = sliceVenue();
    const h = sliceRun(venue, { delever, sliceUsd: 7_500 });
    const engine = childEngine(h, script);
    const boros = { deps: {} as BorosCloseDeps, address: '0x00000000000000000000000000000000000000a1', ...(slippage === undefined ? {} : { slippagePct: async () => slippage }) };
    Object.assign(h.deps, { boros });
    return { venue, h, engine };
  };

  const stoppingDelever = async () => {
    const { h, engine } = deleverRun(undefined, (_req, index) => (index === 0 ? { a: '2', b: '0.8', mode: 'OPENING' } : {}));
    const live = liveJobOf(h);
    const tick = h.deps.sleep;
    Object.assign(h.deps, {
      sleep: async (ms: number) => {
        await tick(ms);
        if (engine.requests.length > 0) live().status = 'halted';
      },
    });
    await h.run();
    Object.assign(h.deps, { sleep: tick });
    const job = live();
    await cancelRestingLead(h.deps, job);
    return { h, engine, job, id: engine.requests[0].id };
  };

  it('a restart with a stopping child that owes 1.2 ETH of hedge shows 1.2 ETH not hedged before the trader picks', async () => {
    const { h, engine, job, id } = await stoppingDelever();
    expect(engine.store.getPair(id)?.mode).toBe('STOPPING');
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.restartGap, notHedgedQty: 1.2 });
    await expect(applyFix(h.deps, job, 'market')).rejects.toThrow(FIX_UNCONFIRMED);
    await h.deps.sleep(0);
    expect(engine.store.getPair(id)?.mode).toBe('DONE');
    const sent = engine.requests.length;
    const fixed = await applyFix(h.deps, h.jobs.read()!, 'market');
    expect(engine.requests).toHaveLength(sent);
    expect(fixed).toMatchObject({ notHedgedQty: 0, follow: null });
  });

  it('Abandon on that stopping delever child places the 1.2 ETH hedge and leaves nothing open', async () => {
    const { h, engine, job, id } = await stoppingDelever();
    expect(job.notHedgedQty).toBe(1.2);
    await endHaltedChildren(h.deps, job);
    expect(engine.store.getPair(id)?.mode).toBe('DONE');
    expect(project(engine.store.getPair(id)!, engine.store.listOrders(id)).bFilled).toBe('2');
    expect(job).toMatchObject({ notHedgedQty: 0, follow: null });
  });

  it('delever lead leg', async () => {
    const { h, engine } = deleverRun();
    await h.run();
    const lead = delever.legs[makerLeg];
    expect(engine.requests[0]).toMatchObject({ a: { symbol: lead.symbol, side: closeSide(lead.side), reduceOnly: true }, qty: '2.5', execution: 'maker' });
  });

  it('delever follow leg', async () => {
    const { h, engine } = deleverRun();
    await h.run();
    const other = delever.legs[makerLeg === 0 ? 1 : 0];
    expect(engine.requests[0]).toMatchObject({ b: { symbol: other.symbol, side: closeSide(other.side), reduceOnly: true }, qty: '2.5' });
    expect(h.jobs.read()).toMatchObject({ status: 'done', kind: 'delever', delever: { pct: 0.5 } });
  });

  it('boros after the perps', async () => {
    const seen: number[] = [];
    const { h, engine } = deleverRun(undefined, () => {
      seen.push(borosSpy.calls.length);
      return {};
    });
    await h.run();
    expect(engine.requests).toHaveLength(2);
    expect(seen).toEqual([0, 0]);
    expect(borosSpy.calls).toHaveLength(1);
  });

  it('boros close size and slippage', async () => {
    const { h } = deleverRun();
    await h.run();
    const input = borosSpy.calls[0].input as BorosCloseInput;
    expect(input).toMatchObject({ legs: [{ marketId: 7, size: 50 }], slippagePct: 1 });
    expect(input.clientOrderId).toMatch(/^t-[A-Za-z0-9]+$/);
    expect(h.jobs.read()?.delever?.boros[0].closed).toBe(50);
    const read = deleverRun(0.4);
    await read.h.run();
    expect((borosSpy.calls[0].input as BorosCloseInput).slippagePct).toBe(0.4);
  });

  it('a delever job keeps its start IM used after the end is written', () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'rebalance-'));
    const jobs = new JobFile(dir);
    const start = [{ account: 'CROSSEX' as const, pct: 0.42 }];
    const job = newJob({ route: 'loop', steps: [], amount: 0, costUsd: 0, target: [], userId: null, kind: 'delever', delever, imUsedStart: start }, 1_000_000);
    jobs.write(job);
    job.imUsedEnd = [{ account: 'CROSSEX', pct: 0.3 }];
    jobs.write(job);
    expect(new JobFile(dir).read()).toMatchObject({ imUsedStart: start, imUsedEnd: [{ account: 'CROSSEX', pct: 0.3 }] });
  });

  it('a hedge the follow venue refuses halts as hedge-margin and names the venue', async () => {
    const { h } = deleverRun(undefined, (req) => hedgeRefused(req));
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'hedge-margin' });
    expect(h.jobs.read()?.haltReason).toMatch(/refused the hedge in slice 1$/);
  });
});

describe('Delever: a gap fix the app died in', () => {
  // Slice 1 closes 2.5 ETH of the lead, the hedge venue refuses the hedge,
  // and the fix closes the 2.5 ETH gap in three even parts of 0.8334 ETH under
  // a $3,000 cap at $3,000.
  const fixRun = (crashAt: 'after-save' | 'before-save') => {
    const h = sliceRun(sliceVenue(), { delever: deleverAt(5), sliceUsd: 7_500 });
    const engine = childEngine(h, (req, index) => (index === 0 ? hedgeRefused(req) : index === 2 ? { refuse: new Error('the app died') } : {}));
    const write = h.jobs.write.bind(h.jobs);
    let dead = false;
    Object.assign(h.jobs, {
      write: (job: Job) => {
        if (dead) return;
        if (crashAt === 'before-save' && engine.store.getPair(`${job.id}-g${job.tagCount - 1}`)) dead = true;
        else write(job);
      },
    });
    const capAt = (job: Job, symbol: string): Job => {
      job.slice = { ...job.slice!, capsUsd: { [symbol]: 3_000 } };
      write(job);
      return job;
    };
    const booted = () => new JobFile(h.dir, h.clock.now).read()!;
    return { h, engine, capAt, booted };
  };

  it('each part is saved as it ends: an unwind that dies after part 1 keeps 1.6666 ETH closed on the lead and 1.6666 ETH open', async () => {
    const { h, capAt, booted } = fixRun('after-save');
    await h.run();
    const halted = h.jobs.read()!;
    expect(halted).toMatchObject({ status: 'halted', haltKind: 'hedge-margin', notHedgedQty: 2.5 });
    const lead = halted.steps[0].perp!.symbol;
    await expect(applyFix(h.deps, capAt(halted, lead), 'unwind')).rejects.toThrow('the app died');
    const job = booted();
    expect(job.realize!.legs[0].filledQty).toBeCloseTo(1.6666, 9);
    expect(job).toMatchObject({ status: 'halted', notHedgedQty: 1.6666, unwindTarget: { qty: 1.6666 } });
  });

  it('a boot books a part the app sent but never saved: the hedge part counts on the follow leg and the Boros share follows', async () => {
    const { h, engine, capAt, booted } = fixRun('before-save');
    await h.run();
    const halted = h.jobs.read()!;
    const follow = halted.steps[0].follow!.symbol;
    await expect(applyFix(h.deps, capAt(halted, follow), 'limit')).rejects.toThrow('the app died');
    const stale = booted();
    expect(stale.steps[0].qty ?? 0).toBe(0);
    const part = engine.store.getPair(`${stale.id}-g${stale.tagCount}`);
    expect(part?.a.contract).toBe(follow);

    const jobs = new JobFile(h.dir, h.clock.now);
    const job = jobs.read()!;
    await creditGapChild({ ...h.deps, jobs }, job);
    const after = new JobFile(h.dir, h.clock.now).read()!;
    expect(after.steps[0].qty).toBeCloseTo(0.8334, 9);
    expect(after.realize!.legs[0].filledQty).toBeCloseTo(2.5, 9);
    expect(after).toMatchObject({ status: 'halted', notHedgedQty: 1.6666, follow: { qty: 1.6666 }, tagCount: stale.tagCount + 1 });
    // Boros closes the share of the smaller leg: 0.8334 of 5 ETH of 50 YU.
    expect(after.borosGapYu).toBeCloseTo(8.334, 9);
  });
});

describe('slices: a halt or a pause that lands while a slice reads sends nothing', () => {
  const landsOnRead = (land: (job: Job) => void) => {
    let h: ReturnType<typeof sliceRun> | null = null;
    let reads = 0;
    h = sliceRun(sliceVenue(), {
      delever: deleverAt(5),
      sliceUsd: 7_500,
      book: () => {
        reads += 1;
        if (reads === 1) land(h!.jobs.read()!);
        return BOOK;
      },
    });
    return { h, engine: childEngine(h) };
  };

  it('a sleep halt during the mid read: no slice goes out and the slice is not counted', async () => {
    const { h, engine } = landsOnRead((job) => {
      job.status = 'halted';
      job.haltKind = 'sleep';
      job.haltReason = SLEEP_TEXT;
    });
    await h.run();
    expect(engine.requests).toHaveLength(0);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'sleep', haltReason: SLEEP_TEXT });
    expect(h.jobs.read()!.steps[0].cut ?? null).toBeNull();
  });

  it('a gap close in parts sends no part after the run stops running', async () => {
    const h = sliceRun(sliceVenue(), { exec: 'market' });
    const engine = childEngine(h);
    const job = h.jobs.read()!;
    let k = 0;
    const { done } = await closeInParts(h.deps as unknown as FixDeps, { symbol: HL_ETH, side: 'BUY', reduceOnly: false }, 3, {
      lot: '0.0001',
      capLots: 10_000,
      idOf: () => `${job.id}-g${k}`,
      sent: () => {
        k += 1;
        job.status = 'halted';
      },
      mayStart: () => job.status === 'running',
    });
    expect(engine.requests.map((req) => req.qty)).toEqual(['1']);
    expect(done).toBe(1);
  });

  it('a pause asked during the mid read: no slice goes out and the run pauses', async () => {
    const { h, engine } = landsOnRead((job) => {
      job.pauseRequested = true;
    });
    await h.run();
    expect(engine.requests).toHaveLength(0);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', paused: true, pauseRequested: false, haltReason: null });
  });
});

describe('Realize: a reopen part the app sent but never booked', () => {
  it('is booked, and its fill matches the close, before the next slice starts', async () => {
    const h = sliceRun(sliceVenue(), { exec: 'market' });
    const engine = childEngine(h, (_req, index) => (index === 0 ? { a: '1', priceA: '3000' } : {}));
    const job = h.jobs.read()!;
    const step = job.steps[0];
    const follow = step.follow!;
    // Slice 1 closed (bought back) 1 ETH of the short at $2,990 and its
    // reopen part went out; the app died before it booked the part.
    job.realize!.legs[0].filledQty = 1;
    step.qty = 0;
    step.cut = { qty: 1, from: 0, at: h.clock.now(), ioc: true, n: 1 };
    job.slice = { index: 1, count: 10, sizeUsd: 15_000 };
    job.openFills = { [step.perp!.symbol]: { side: step.perp!.side, qty: 1, usd: 2_990 } };
    job.totalCostUsd = 0;
    h.jobs.write(job);
    await (h.deps as unknown as { twap: TwapRunDeps }).twap.createChild({ id: `${job.id}-g${job.tagCount}`, a: { symbol: follow.symbol, side: follow.side }, b: null, qty: '1', execution: 'taker' } as DealRequest);
    expect(follow.symbol).toBe(step.perp!.symbol);
    await h.run();
    const done = h.jobs.read()!;
    expect(engine.requests[0].id).toBe(`${job.id}-g0`);
    expect(done.steps[0].qty).toBeGreaterThanOrEqual(1);
    // Bought back at $2,990 and sold again at $3,000: $10 the other way.
    expect(step.perp!.side).toBe('BUY');
    expect(done.priceCostUsd).toBeCloseTo(-10, 6);
  });
});

describe('slices: fixes, cost and IM used', () => {
  const BOROS_A1 = '0x00000000000000000000000000000000000000a1';
  const withBoros = (h: ReturnType<typeof sliceRun>) => Object.assign(h.deps, { boros: { deps: {} as BorosCloseDeps, address: BOROS_A1 } });
  const borosLegs = () => borosSpy.calls.map((call) => (call.input as BorosCloseInput).legs);
  const atBorosPart = (q: number, script?: (req: DealRequest, index: number) => ChildOutcome) => {
    const h = sliceRun(sliceVenue(), {
      delever: deleverAt(q),
      edit: (job) => {
        job.steps[0].status = 'done';
        job.steps[0].qty = q;
        job.stepIndex = 1;
        job.status = 'halted';
        job.realize!.legs[0].filledQty = q;
        job.delever!.boros[0].closed = 20;
        job.borosLeftYu = 30;
        job.haltReason = borosPartText(30);
        job.haltKind = 'boros';
      },
    });
    return { h, engine: childEngine(h, script) };
  };
  const refuseOn = (symbol: string, times = Number.POSITIVE_INFINITY) => {
    let refused = 0;
    return (req: DealRequest): ChildOutcome => {
      if (req.a.symbol !== symbol || refused >= times) return {};
      refused += 1;
      return { refuse: new CoreError('busy', 'validation') };
    };
  };

  it.each([
    [0.0166, '0.0099'],
    [2_000, '1200'],
  ])('add back opens both perps by the Boros left share, %d ETH closed', async (q, qty) => {
    const { h, engine } = atBorosPart(q);
    const job = await applyFix(h.deps, h.jobs.read()!, 'add-back');
    expect(engine.requests.map(({ id, a, b, qty: sent }) => ({ id, symbol: a.symbol, side: a.side, reduceOnly: Boolean(a.reduceOnly), b, sent }))).toEqual([
      { id: expect.stringMatching(new RegExp(`^${job.id}-f\\d+$`)), symbol: HL_ETH, side: 'SELL', reduceOnly: false, b: null, sent: qty },
      { id: expect.stringMatching(new RegExp(`^${job.id}-f\\d+$`)), symbol: GATE_ETH, side: 'BUY', reduceOnly: false, b: null, sent: qty },
    ]);
    expect(job).toMatchObject({ status: 'done', borosLeftYu: 0, borosGapYu: 0, haltReason: null, haltKind: null });
    expect(job.steps[1].status).toBe('done');
    expect(job.imUsedEnd).toEqual([{ account: 'CROSSEX', pct: expect.any(Number) }]);
  });

  it('add back after a refused second perp sends only that perp', async () => {
    const { h, engine } = atBorosPart(5, refuseOn(GATE_ETH, 1));
    await expect(applyFix(h.deps, h.jobs.read()!, 'add-back')).rejects.toBeTruthy();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', borosLeftYu: 30 });
    const job = await applyFix(h.deps, h.jobs.read()!, 'add-back');
    expect(engine.requests.map((req) => req.a.symbol)).toEqual([HL_ETH, GATE_ETH, GATE_ETH]);
    expect(engine.store.listPairs()).toHaveLength(2);
    expect(job.status).toBe('done');
  });

  it('a Boros close with no answer halts on Boros with the gap set', async () => {
    vi.mocked(closeBorosLegs).mockImplementationOnce(async () => {
      throw new Error('Boros gave no answer');
    });
    const h = sliceRun(sliceVenue(), { delever: deleverAt(5), sliceUsd: 7_500 });
    withBoros(h);
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'boros', borosLeftYu: 50, borosGapYu: 50, delever: { boros: [{ closed: 0 }] } });
  });

  it.each([0.0166, 2_000])('boros retry credits a close the chain already shows and never closes past the share, %d ETH', async (q) => {
    borosSpy.calls.length = 0;
    vi.mocked(closeBorosLegs).mockImplementationOnce(async (_deps, input) => {
      borosSpy.calls.push({ input, gateCalls: 0 });
      const held = 70;
      const size = Math.min(input.legs[0].size, held - (input.legs[0].keep ?? 0));
      return { filled: [{ marketId: 7, size }], rest: [{ marketId: 7, size: 0 }], held: [{ marketId: 7, size: held }] };
    });
    const { h } = atBorosPart(q);
    withBoros(h);
    const job = await applyFix(h.deps, h.jobs.read()!, 'boros-retry');
    expect(borosLegs()).toEqual([[{ marketId: 7, size: 30, keep: 50 }]]);
    expect(job).toMatchObject({ status: 'done', borosLeftYu: 0, delever: { boros: [{ closed: 50 }] } });
  });

  it('boros retry closes nothing on a Boros wallet other than the one the job saved', async () => {
    const { h } = atBorosPart(5);
    withBoros(h);
    const saved = h.jobs.read()!;
    saved.delever!.borosRoot = `0x${'b2'.repeat(20)}`;
    h.jobs.write(saved);
    const before = vi.mocked(closeBorosLegs).mock.calls.length;
    await expect(applyFix(h.deps, h.jobs.read()!, 'boros-retry')).rejects.toThrow(BOROS_OTHER_WALLET_TEXT);
    expect(vi.mocked(closeBorosLegs).mock.calls.length).toBe(before);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', borosLeftYu: 30, delever: { boros: [{ closed: 20 }] } });
  });

  it('boros retry runs on the wallet the job saved', async () => {
    borosSpy.calls.length = 0;
    vi.mocked(closeBorosLegs).mockImplementationOnce(async (_deps, input) => {
      borosSpy.calls.push({ input, gateCalls: 0 });
      return { filled: [{ marketId: 7, size: 30 }], rest: [{ marketId: 7, size: 0 }], held: [{ marketId: 7, size: 50 }] };
    });
    const { h } = atBorosPart(5);
    withBoros(h);
    const saved = h.jobs.read()!;
    saved.delever!.borosRoot = BOROS_A1;
    h.jobs.write(saved);
    const job = await applyFix(h.deps, h.jobs.read()!, 'boros-retry');
    expect(borosLegs()).toEqual([[{ marketId: 7, size: 30, keep: 50 }]]);
    expect(job).toMatchObject({ status: 'done', borosLeftYu: 0 });
  });

  it.each([0.0166, 2_000])('a Boros close that times out and lands later is never sent twice, %d ETH', async (q) => {
    borosSpy.calls.length = 0;
    vi.mocked(closeBorosLegs).mockImplementationOnce(async (_deps, input) => {
      borosSpy.calls.push({ input, gateCalls: 0 });
      input.onSend?.([]);
      throw new CoreError(`Boros timed out${MAY_HAVE_FILLED}`, 'network');
    });
    const { h } = atBorosPart(q);
    withBoros(h);
    const sentAt = h.clock.now();
    await expect(applyFix(h.deps, h.jobs.read()!, 'boros-retry')).rejects.toThrow(MAY_HAVE_FILLED);
    expect(h.jobs.read()?.delever?.boros[0].sent).toMatchObject({ size: 30, sentAt });

    await h.clock.sleep(BOROS_LATE_SEND_MS - 60_000);
    await expect(applyFix(h.deps, h.jobs.read()!, 'boros-retry')).rejects.toThrow(borosWaitText(60_000));
    expect(borosSpy.calls).toHaveLength(1);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', borosLeftYu: 30, delever: { boros: [{ closed: 20 }] } });

    await h.clock.sleep(60_000);
    vi.mocked(closeBorosLegs).mockImplementationOnce(async (_deps, input) => {
      borosSpy.calls.push({ input, gateCalls: 0 });
      const held = 50;
      const size = Math.min(input.legs[0].size, held - (input.legs[0].keep ?? 0));
      if (size > 0) input.onSend?.([]);
      return { filled: [{ marketId: 7, size }], rest: [{ marketId: 7, size: 0 }], held: [{ marketId: 7, size: held }] };
    });
    const job = await applyFix(h.deps, h.jobs.read()!, 'boros-retry');
    expect(borosLegs()).toEqual([[{ marketId: 7, size: 30, keep: 50 }], [{ marketId: 7, size: 30, keep: 50 }]]);
    expect(job).toMatchObject({ status: 'done', borosLeftYu: 0, delever: { boros: [{ closed: 50, sent: null }] } });
  });

  it('a Boros close that lands late is priced at the mid of its own send, and the new close at its own', async () => {
    borosSpy.calls.length = 0;
    vi.mocked(closeBorosLegs).mockImplementationOnce(async (_deps, input) => {
      borosSpy.calls.push({ input, gateCalls: 0 });
      input.onSend?.([{ marketId: 7, midApr: 0.08, walkApr: 0.079 }]);
      throw new CoreError(`Boros timed out${MAY_HAVE_FILLED}`, 'network');
    });
    const { h } = atBorosPart(5);
    const seen: BorosCloseCostInput[] = [];
    const during: [number, number][] = [];
    Object.assign(withBoros(h).boros, {
      closeCostUsd: async (input: BorosCloseCostInput) => {
        seen.push(input);
        const row = h.jobs.read()!.delever!.boros[0]!;
        during.push([row.closed, row.pending?.length ?? 0]);
        return { feeUsd: 0, impactUsd: input.late.size + (input.fresh?.size ?? 0), ids: [`c${seen.length}`], txHashes: [], gasUsd: 0, gasTxs: [], gasDue: [], complete: true };
      },
    });
    const start = h.jobs.read()!;
    start.totalCostUsd = 0;
    h.jobs.write(start);
    const firstSentAt = h.clock.now();
    await expect(applyFix(h.deps, h.jobs.read()!, 'boros-retry')).rejects.toThrow(MAY_HAVE_FILLED);
    expect(h.jobs.read()?.delever?.boros[0].sent).toMatchObject({ sentAt: firstSentAt, midApr: 0.08, walkApr: 0.079 });

    await h.clock.sleep(BOROS_LATE_SEND_MS);
    const secondSentAt = h.clock.now();
    vi.mocked(closeBorosLegs).mockImplementationOnce(async (_deps, input) => {
      borosSpy.calls.push({ input, gateCalls: 0 });
      const held = 60;
      const size = Math.min(input.legs[0].size, held - (input.legs[0].keep ?? 0));
      input.onSend?.([{ marketId: 7, midApr: 0.085, walkApr: 0.084 }]);
      return { filled: [{ marketId: 7, size }], rest: [{ marketId: 7, size: 0 }], held: [{ marketId: 7, size: held }] };
    });
    const job = await applyFix(h.deps, h.jobs.read()!, 'boros-retry');
    expect(job).toMatchObject({ status: 'done', delever: { boros: [{ closed: 50, fillIds: ['c1'], pending: [] }] } });
    expect(seen.map((s) => [s.late, s.fresh])).toEqual([
      [
        { size: 20, sends: [{ sentAt: firstSentAt, midApr: 0.08, walkApr: 0.079 }] },
        { size: 10, send: { sentAt: secondSentAt, midApr: 0.085, walkApr: 0.084 } },
      ],
    ]);
    expect(job.totalCostUsd).toBeCloseTo(30, 6);
    expect(during).toEqual([[20, 2]]);
  });

  it('a Boros size the job never sent is not charged to the job', async () => {
    borosSpy.calls.length = 0;
    vi.mocked(closeBorosLegs).mockImplementationOnce(async (_deps, input) => {
      borosSpy.calls.push({ input, gateCalls: 0 });
      const held = 60;
      const size = Math.min(input.legs[0].size, held - (input.legs[0].keep ?? 0));
      input.onSend?.([{ marketId: 7, midApr: 0.08, walkApr: 0.079 }]);
      return { filled: [{ marketId: 7, size }], rest: [{ marketId: 7, size: 0 }], held: [{ marketId: 7, size: held }] };
    });
    const { h } = atBorosPart(5);
    const seen: BorosCloseCostInput[] = [];
    Object.assign(withBoros(h).boros, {
      closeCostUsd: async (input: BorosCloseCostInput) => {
        seen.push(input);
        return { feeUsd: 0, impactUsd: input.late.size + (input.fresh?.size ?? 0), ids: [], txHashes: [], gasUsd: 0, gasTxs: [], gasDue: [], complete: true };
      },
    });
    const start = h.jobs.read()!;
    start.totalCostUsd = 0;
    h.jobs.write(start);
    await applyFix(h.deps, h.jobs.read()!, 'boros-retry');
    expect(seen.map((s) => [s.late.size, s.fresh?.size])).toEqual([[0, 10]]);
  });

  it('a restart inside the relayer window halts the Boros step with the wait line and sends nothing', async () => {
    borosSpy.calls.length = 0;
    const { h } = atBorosPart(5);
    withBoros(h);
    const job = h.jobs.read()!;
    job.delever!.boros[0].sent = { tag: tagFor(job.id, 9), size: 30, sentAt: h.clock.now() - 120_000 };
    job.status = 'running';
    job.haltReason = null;
    job.haltKind = null;
    h.jobs.write(job);
    await h.run();
    expect(borosSpy.calls).toHaveLength(0);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'boros', haltReason: borosWaitText(BOROS_LATE_SEND_MS - 120_000) });
  });

  it('boros retry is refused once one perp is added back, and the halt line names what was added', async () => {
    borosSpy.calls.length = 0;
    const { h } = atBorosPart(5, refuseOn(GATE_ETH));
    withBoros(h);
    await expect(applyFix(h.deps, h.jobs.read()!, 'add-back')).rejects.toBeTruthy();
    const halted = h.jobs.read()!;
    expect(halted).toMatchObject({ status: 'halted', borosLeftYu: 30 });
    expect(halted.haltReason).toBe(
      addBackPartText([
        { exchange: 'HYPERLIQUID', base: 'ETH', filled: 3, qty: 3 },
        { exchange: 'GATE', base: 'ETH', filled: 0, qty: 3 },
      ]),
    );
    await expect(applyFix(h.deps, halted, 'boros-retry')).rejects.toThrow(ADD_BACK_FIRST);
    expect(borosSpy.calls).toHaveLength(0);
    expect(h.jobs.read()?.status).toBe('halted');
  });

  it.each([0.0166, 2_000])('an add back Gate refuses outright clears the add back, so boros retry closes the Boros rest, %d ETH', async (q) => {
    borosSpy.calls.length = 0;
    const { h, engine } = atBorosPart(q, refuseOn(HL_ETH));
    withBoros(h);
    await expect(applyFix(h.deps, h.jobs.read()!, 'add-back')).rejects.toBeTruthy();
    const halted = h.jobs.read()!;
    expect(halted).toMatchObject({ status: 'halted', borosLeftYu: 30, haltReason: borosPartText(30) });
    expect(halted.steps[1].addBack).toBeNull();
    expect(engine.requests.filter((req) => req.a.symbol === GATE_ETH)).toHaveLength(0);
    const job = await applyFix(h.deps, halted, 'boros-retry');
    expect(borosLegs()).toEqual([[{ marketId: 7, size: 30, keep: 50 }]]);
    expect(job).toMatchObject({ status: 'done', borosLeftYu: 0, delever: { boros: [{ closed: 50 }] } });
  });

  it('an add back with an order still open keeps the add back and refuses boros retry', async () => {
    borosSpy.calls.length = 0;
    const { h } = atBorosPart(5, (req) => (req.a.symbol === HL_ETH ? { a: '0', mode: 'OPENING' } : {}));
    withBoros(h);
    await expect(applyFix(h.deps, h.jobs.read()!, 'add-back')).rejects.toThrow(FIX_UNCONFIRMED);
    const halted = h.jobs.read()!;
    expect(halted.steps[1].addBack?.legs.map((leg) => leg.filled)).toEqual([0, 0]);
    expect(halted.steps[1].addBack?.legs[0].order).not.toBeNull();
    await expect(applyFix(h.deps, halted, 'boros-retry')).rejects.toThrow(ADD_BACK_FIRST);
    expect(borosSpy.calls).toHaveLength(0);
  });

  it.each([0.0166, 2_000])('an abandoned delever with one perp added back still closes the Boros rest on boros retry, %d ETH', async (q) => {
    borosSpy.calls.length = 0;
    const { h } = atBorosPart(q, refuseOn(GATE_ETH));
    withBoros(h);
    await expect(applyFix(h.deps, h.jobs.read()!, 'add-back')).rejects.toBeTruthy();
    expect(h.jobs.read()!.steps[1].addBack?.legs[0].filled).toBeGreaterThan(0);
    await expect(applyFix(h.deps, h.jobs.read()!, 'boros-retry')).rejects.toThrow(ADD_BACK_FIRST);
    const abandoned = h.jobs.read()!;
    abandoned.status = 'abandoned';
    h.jobs.write(abandoned);
    const job = await applyFix(h.deps, h.jobs.read()!, 'boros-retry');
    expect(borosLegs()).toEqual([[{ marketId: 7, size: 30, keep: 50 }]]);
    expect(job).toMatchObject({ status: 'abandoned', borosLeftYu: 0, delever: { boros: [{ closed: 50 }] } });
  });

  it('a delever with no Boros left to close finishes with no halt and no Boros wallet', async () => {
    borosSpy.calls.length = 0;
    const h = sliceRun(sliceVenue(), { delever: deleverAt(5), sliceUsd: 7_500, edit: (job) => void (job.delever!.boros[0].closed = 50) });
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'done', haltReason: null, haltKind: null });
    expect(h.onHalt).not.toHaveBeenCalled();
    expect(borosSpy.calls).toHaveLength(0);
  });

  const pausedAfterFirst = (venue = sliceVenue()) => {
    const h = sliceRun(venue, { delever: deleverAt(5), sliceUsd: 7_500 });
    const live = liveJobOf(h);
    const engine = childEngine(h, (_req, index) => {
      if (index === 0) live().pauseRequested = true;
      return {};
    });
    withBoros(h);
    return { h, engine };
  };

  it('a rounding remainder of the Boros close is no gap', async () => {
    const { h } = pausedAfterFirst();
    await h.run();
    const job = h.jobs.read()!;
    job.delever!.boros[0].closed = 25 - 1.8e-15 * 4;
    setBorosGap(job);
    expect(job.borosGapYu).toBe(0);
    job.delever!.boros[0].closed = 24.99;
    setBorosGap(job);
    expect(job.borosGapYu).toBeCloseTo(0.01, 9);
  });

  it('boros retry on a paused delever closes only the gap and stays paused', async () => {
    borosSpy.calls.length = 0;
    const { h, engine } = pausedAfterFirst();
    await h.run();
    const fixed = await applyFix(h.deps, h.jobs.read()!, 'boros-retry');
    expect(borosLegs()).toEqual([[{ marketId: 7, size: 25, keep: 75 }]]);
    expect(fixed).toMatchObject({ status: 'halted', paused: true, stepIndex: 0, borosGapYu: 0, delever: { boros: [{ closed: 25 }] } });
    expect(fixed.steps[0].status).not.toBe('done');
    await h.resume();
    expect(engine.requests).toHaveLength(2);
    expect(borosLegs()).toEqual([[{ marketId: 7, size: 25, keep: 75 }], [{ marketId: 7, size: 25, keep: 50 }]]);
    expect(h.jobs.read()).toMatchObject({ status: 'done', delever: { boros: [{ closed: 50 }] } });
  });

  it('delever IM used after each slice and at the end', async () => {
    const at = (pct: number) => ({ body: { ...account({ hyperliquid: 1_000 }).body, marginBalance: '1000', initialMargin: String(pct * 1_000) } });
    const venue = sliceVenue();
    venue.handlers.getCrossexAccount = seq(at(0.6), at(0.5), at(0.45), at(0.3));
    const { h } = pausedAfterFirst(venue);
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', paused: true, imUsedNow: [{ account: 'CROSSEX', pct: 0.6 }], imUsedEnd: null });
    await h.resume();
    expect(h.jobs.read()).toMatchObject({ status: 'done', imUsedNow: [{ account: 'CROSSEX', pct: 0.5 }], imUsedEnd: [{ account: 'CROSSEX', pct: 0.45 }] });
  });

  it.each([
    [0.0166, 15_000],
    [2_000, 1_500_000],
  ])('realized and total cost come from the fills, %d ETH', async (qty, sliceUsd) => {
    const venue = sliceVenue();
    venue.handlers.listCrossexPositions = seq({ body: [{ symbol: HL_ETH, positionQty: String(-2 * qty), entryPrice: '3100' }] });
    const h = sliceRun(venue, { exec: 'market', sliceUsd, leg: { qty, positionQty: 2 * qty } });
    const engine = childEngine(h);
    Object.assign((h.deps as unknown as { twap: TwapRunDeps }).twap, { readFees: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, -0.5])) });
    await h.run();
    const job = h.jobs.read()!;
    const fees = engine.requests.length * 0.5;
    expect(job.status).toBe('done');
    expect(job.realize?.legs[0].realizedUsd).toBeCloseTo(qty * 100, 2);
    expect(job.feeSoFarUsd).toBeCloseTo(fees, 2);
    expect(job.totalCostUsd).toBeCloseTo(fees, 2);
  });

  it.each([
    ['ETH', '26.5051', '1635.1', '1634.8', 22, 22 + 7.95],
    ['BTC', '0.162', '58298', '58303', 9.67, 9.67 - 0.81],
  ])('a %s close and reopen costs the fees plus the signed price gap, not the move from the start mid', async (_coin, qty, close, reopen, fee, cost) => {
    const venue = sliceVenue();
    venue.handlers.listCrossexPositions = seq({ body: [{ symbol: HL_ETH, positionQty: `-${Number(qty) * 2}`, entryPrice: '3100' }] });
    const h = sliceRun(venue, { exec: 'market', sliceUsd: 1e9, leg: { qty: Number(qty), positionQty: Number(qty) * 2 } });
    const engine = childEngine(h, () => ({ priceA: close, priceB: reopen }));
    Object.assign((h.deps as unknown as { twap: TwapRunDeps }).twap, { readFees: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, -fee])) });
    await h.run();
    const job = h.jobs.read()!;
    expect(engine.requests).toHaveLength(1);
    expect(job.status).toBe('done');
    expect(job.feeSoFarUsd).toBeCloseTo(fee, 2);
    expect(job.totalCostUsd).toBeCloseTo(cost, 2);
  });

  it('a fee the trade history does not list yet is estimated at the account rates, not counted as zero', async () => {
    const venue = sliceVenue();
    venue.handlers.listCrossexPositions = seq({ body: [{ symbol: HL_ETH, positionQty: '-66', entryPrice: '3100' }] });
    const h = sliceRun(venue, { exec: 'market', sliceUsd: 1e9, leg: { qty: 25.6768, positionQty: 66 } });
    childEngine(h, () => ({ priceA: '1391.1', priceB: '1391' }));
    Object.assign((h.deps as unknown as { twap: TwapRunDeps }).twap, {
      readFees: async () => ({}),
      feeRows: async () => [{ exchangeType: 'HYPERLIQUID', futureMakerFee: '0.00018', futureTakerFee: '0.00042' }],
    });
    await h.run();
    const job = h.jobs.read()!;
    const fee = 25.6768 * (1391.1 + 1391) * 0.00042;
    expect(job.status).toBe('done');
    expect(job.feeSoFarUsd).toBeCloseTo(fee, 2);
    expect(job.totalCostUsd).toBeCloseTo(fee + 2.57, 2);
  });

  it('a slice whose fee is listed and one whose fee is not add up, and a failed rate read still counts a fee', async () => {
    const rates = [{ exchangeType: 'HYPERLIQUID', futureMakerFee: '0.00018', futureTakerFee: '0.00042' }];
    const run = async (readFees: (ids: string[]) => Promise<Record<string, number>>, feeRows: () => Promise<typeof rates>) => {
      const venue = sliceVenue();
      venue.handlers.listCrossexPositions = seq({ body: [{ symbol: HL_ETH, positionQty: '-20', entryPrice: '3100' }] });
      const h = sliceRun(venue, { exec: 'market', sliceUsd: 15_000, leg: { qty: 10, positionQty: 20 } });
      const engine = childEngine(h);
      Object.assign((h.deps as unknown as { twap: TwapRunDeps }).twap, { readFees, feeRows });
      await h.run();
      expect(h.jobs.read()?.status).toBe('done');
      return { fee: h.jobs.read()!.feeSoFarUsd, sent: engine.requests };
    };
    const whole = await run(async () => ({}), async () => rates);
    expect(whole.sent.length).toBeGreaterThan(1);
    expect(whole.fee).toBeCloseTo(10 * 2 * 3_000 * 0.00042, 2);
    const first = whole.sent[0].id;
    const mixed = await run(async (ids) => (ids[0].endsWith(first.slice(first.lastIndexOf('-'))) ? { [ids[0]]: -0.5 } : {}), async () => rates);
    expect(mixed.fee).toBeLessThan(whole.fee);
    expect(mixed.fee).toBeGreaterThan(0.5);
    const blind = await run(
      async () => { throw new Error('down'); },
      async () => { throw new Error('down'); },
    );
    expect(blind.fee).toBeGreaterThan(0);
    expect(Number.isFinite(blind.fee)).toBe(true);
  });

  it('an estimate skips an order whose fill price has not arrived', () => {
    const order = (avgFillPrice: string | null) => ({ leg: 'A', kind: 'taker', cumQty: '1', avgFillPrice }) as unknown as OrderRow;
    const pair = { a: { contract: HL_ETH }, b: null } as unknown as PairRow;
    const rates = [{ exchangeType: 'HYPERLIQUID', futureMakerFee: '0', futureTakerFee: '0.001' }];
    expect(estimateFeeUsd(pair, [order('3000'), order('x')], rates as never)).toBeCloseTo(3, 9);
  });
});

describe('job file defaults', () => {
  it('a job file without the new fields loads with defaults and keeps its realize legs', () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'rebalance-'));
    const job = newJob({ route: 'loop', steps: [], amount: 0, costUsd: 0, target: [], userId: null, realize: realizeOf(realizeLeg()) }, 1_000_000);
    const old: Record<string, unknown> = { ...job, status: 'halted' };
    for (const key of ['kind', 'exec', 'slice', 'notHedgedQty', 'followMisses', 'follow', 'borosGapYu', 'borosLeftYu', 'feeSoFarUsd', 'estimate', 'pauseRequested', 'paused', 'delever', 'imUsedNow', 'imUsedEnd', 'imUsedStart', 'totalCostUsd', 'retryConverts']) delete old[key];
    fs.writeFileSync(path.join(dir, 'rebalance.json'), JSON.stringify(old));
    expect(new JobFile(dir).read()).toMatchObject({
      status: 'halted',
      kind: 'realize',
      exec: 'market',
      slice: null,
      follow: null,
      pauseRequested: false,
      paused: false,
      delever: null,
      retryConverts: 0,
      imUsedStart: null,
    });
  });

  it('a saved transfer hand-on keeps its state and drops numbers that are not finite', () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'rebalance-'));
    const job = newJob({ route: 'loop', steps: [], amount: 0, costUsd: 0, target: [], userId: null, kind: 'realize', realize: realizeOf(realizeLeg()) }, 1_000_000);
    const then = { goal: 'repay', route: 'convert', shownCostUsd: 1.5, state: 'planning', since: 'soon', tries: null, costUsd: '2', amount: 1e400, shownMoveUsd: 'x' };
    fs.writeFileSync(path.join(dir, 'rebalance.json'), JSON.stringify({ ...job, status: 'halted', then }));
    const read = new JobFile(dir).read()!;
    expect(read.then).toEqual({ goal: 'repay', route: 'convert', shownCostUsd: 1.5, state: 'planning' });
    const good = { ...then, since: 5, tries: 2, costUsd: 3.25, amount: 100, shownMoveUsd: 100 };
    fs.writeFileSync(path.join(dir, 'rebalance.json'), JSON.stringify({ ...job, status: 'halted', then: good }));
    expect(new JobFile(dir).read()!.then).toEqual(good);
  });

  it('a finished Realize saved with a refused transfer loads as a finished Realize', () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'rebalance-'));
    const job = newJob({ route: 'loop', steps: [], amount: 0, costUsd: 0, target: [], userId: null, kind: 'realize', realize: realizeOf(realizeLeg()) }, 1_000_000);
    const then = { goal: 'repay', route: 'convert', shownCostUsd: 1.5, state: 'refused', reason: 'The route changed.' };
    fs.writeFileSync(path.join(dir, 'rebalance.json'), JSON.stringify({ ...job, status: 'done', then }));
    expect(new JobFile(dir).read()).toMatchObject({ status: 'done', kind: 'realize', then: null });
  });

  it('a job file with the old missed-follow count loads, and the count is gone', () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'rebalance-'));
    const job = newJob({ route: 'loop', steps: [], amount: 0, costUsd: 0, target: [], userId: null, realize: realizeOf(realizeLeg()) }, 1_000_000);
    fs.writeFileSync(path.join(dir, 'rebalance.json'), JSON.stringify({ ...job, status: 'running', followMisses: 3 }));
    const read = new JobFile(dir).read();
    expect(read).toMatchObject({ status: 'running', kind: 'realize' });
    expect(read).not.toHaveProperty('followMisses');
  });
});

describe('slices: a 100% Delever leaves no dust', () => {
  const BTC_RULES = {
    body: [
      { symbol: HL_ETH, state: 'live', lotSize: '0.00001', minSize: '0.00001', minNotional: '10', tickSize: '0.1', businessType: 'FUTURE' },
      { symbol: GATE_ETH, state: 'live', lotSize: '0.0001', minSize: '0.0001', minNotional: '0', tickSize: '0.1', businessType: 'FUTURE' },
    ],
  };
  const BTC_BOOK = bookAt(94_999.9, 95_000.1);
  const wholeAt = (hl: number, gate: number, makerLeg: 0 | 1 = 0): DeleverJobInput => {
    const closeQty = Number(floorToStep(Math.min(hl, gate), '0.0001'));
    return {
      makerLeg,
      legs: [
        { symbol: HL_ETH, exchange: 'HYPERLIQUID', base: 'BTC', side: 'LONG', before: hl, after: 0, closeQty, closeAll: true },
        { symbol: GATE_ETH, exchange: 'GATE', base: 'BTC', side: 'SHORT', before: gate, after: 0, closeQty, closeAll: true },
      ],
      boros: [{ marketId: 7, before: hl, after: 0, closeSize: hl }],
    };
  };
  const wholeRun = async (o: { hl: number; gate: number; sliceUsd: number; exec: 'maker' | 'market'; added?: number; makerLeg?: 0 | 1; script?: (req: DealRequest) => ChildOutcome }) => {
    const venue = sliceVenue();
    let engine: ReturnType<typeof childEngine> | null = null;
    const done = (symbol: string): number => (engine ? filledOn(engine, symbol) : 0);
    const live = { hl: () => o.hl + (o.added ?? 0) - done(HL_ETH), gate: () => o.gate - done(GATE_ETH) };
    venue.handlers.listCrossexRuleSymbols = seq(BTC_RULES);
    venue.handlers.listCrossexPositions = async () => ({
      body: [
        { symbol: HL_ETH, positionQty: String(live.hl()), initialMargin: '1' },
        { symbol: GATE_ETH, positionQty: String(-live.gate()), initialMargin: '1' },
      ],
    });
    const h = sliceRun(venue, { delever: wholeAt(o.hl, o.gate, o.makerLeg), sliceUsd: o.sliceUsd, exec: o.exec, book: () => BTC_BOOK });
    engine = childEngine(h, o.script);
    Object.assign(h.deps, { boros: { deps: {} as BorosCloseDeps, address: '0x00000000000000000000000000000000000000a1' } });
    borosSpy.calls.length = 0;
    await h.run();
    const pairQtys = engine.requests.filter((req) => req.b !== null).map((req) => Number(req.qty));
    return { h, job: h.jobs.read(), engine, live, pairQtys };
  };
  const CASES = [
    ['maker', 0.01659, 0.0166, 25_000],
    ['market', 0.01659, 0.0166, 25_000],
    ['maker', 63.15789, 63.1579, 100_000],
    ['market', 63.15789, 63.1579, 100_000],
  ] as const;

  it.each(CASES)('%s: %d BTC on Hyperliquid and %d BTC on Gate both end flat, with no gap and Boros closed in full', async (exec, hl, gate, sliceUsd) => {
    const { h, job, engine, live, pairQtys } = await wholeRun({ hl, gate, sliceUsd, exec });
    expect(job).toMatchObject({ status: 'done', haltReason: null, borosLeftYu: 0 });
    expect(h.onHalt).not.toHaveBeenCalled();
    expect(job?.openGaps ?? []).toHaveLength(0);
    expect(live.hl()).toBeCloseTo(0, 9);
    expect(live.gate()).toBeCloseTo(0, 9);
    expect(requested(engine, HL_ETH)).toBeCloseTo(hl, 9);
    expect(requested(engine, GATE_ETH)).toBeCloseTo(gate, 9);
    expect(pairQtys.every((qty) => qty <= sliceUsd / 95_000 + 0.0001)).toBe(true);
    expect(engine.requests.filter((req) => req.b === null).every((req) => req.a.reduceOnly === true && req.execution === 'taker')).toBe(true);
    expect(job?.delever?.boros[0].closed).toBeCloseTo(hl, 9);
  });

  it.each([
    [0.01659, 0.0166, 25_000, 0.005],
    [63.15789, 63.1579, 100_000, 0.5],
  ])('%d BTC: Hyperliquid reports less in the last slice, so the last order is the smaller live size', async (hl, gate, sliceUsd, less) => {
    const { job, engine, live } = await wholeRun({ hl, gate, sliceUsd, exec: 'market', added: -less });
    expect(requested(engine, HL_ETH)).toBeCloseTo(hl - less, 9);
    expect(live.hl()).toBeCloseTo(0, 9);
    expect(live.gate()).toBeCloseTo(0, 9);
    expect(job).toMatchObject({ status: 'done', borosLeftYu: 0 });
    expect(job?.openGaps ?? []).toHaveLength(0);
  });

  it.each([
    [0.01659, 0.0166, 25_000, 0.01],
    [63.15789, 63.1579, 100_000, 1],
  ])('%d BTC: Hyperliquid reports more in the last slice, so the last order stays at the planned whole size', async (hl, gate, sliceUsd, added) => {
    const { job, engine, live } = await wholeRun({ hl, gate, sliceUsd, exec: 'market', added });
    expect(requested(engine, HL_ETH)).toBeCloseTo(hl, 9);
    expect(live.hl()).toBeCloseTo(added, 9);
    expect(live.gate()).toBeCloseTo(0, 9);
    expect(job).toMatchObject({ status: 'done', borosLeftYu: 0 });
  });

  const LEAD_BIGGER = [
    ['Gate leads', 0.01659, 0.0166, 25_000, 1],
    ['Gate leads', 63.15789, 63.1579, 100_000, 1],
    ['Hyperliquid leads and is bigger', 0.01669, 0.0166, 25_000, 0],
    ['Hyperliquid leads and is bigger', 63.15799, 63.1579, 100_000, 0],
  ] as const;

  it.each(LEAD_BIGGER)('%s on %d BTC Hyperliquid and %d BTC Gate: both end flat with nothing left not hedged', async (_name, hl, gate, sliceUsd, makerLeg) => {
    for (const exec of ['maker', 'market'] as const) {
      const { h, job, engine, live } = await wholeRun({ hl, gate, sliceUsd, exec, makerLeg });
      expect(job).toMatchObject({ status: 'done', haltReason: null, borosLeftYu: 0 });
      expect(h.onHalt).not.toHaveBeenCalled();
      expect(job?.openGaps ?? []).toHaveLength(0);
      expect(live.hl()).toBeCloseTo(0, 9);
      expect(live.gate()).toBeCloseTo(0, 9);
      expect(requested(engine, HL_ETH)).toBeCloseTo(hl, 9);
      expect(requested(engine, GATE_ETH)).toBeCloseTo(gate, 9);
    }
  });

  const SWEEP_REFUSALS = [
    ['the engine', 0.01659, 0.0166, 25_000, { refuse: new CoreError(`Size 0.00009 is below ${HL_ETH}'s minimum order value (10 at ~95000). Increase the size.`) }],
    ['the engine', 63.15789, 63.1579, 100_000, { refuse: new CoreError(`Size 0.00009 is below ${HL_ETH}'s minimum order value (10 at ~95000). Increase the size.`) }],
    ['Gate', 0.01659, 0.0166, 25_000, { a: '0', reason: 'rejected:TRADE_ORDER_QUANTITY_MIN_ERROR' }],
    ['Gate', 63.15789, 63.1579, 100_000, { a: '0', reason: 'rejected:TRADE_ORDER_QUANTITY_MIN_ERROR' }],
  ] as const;

  it.each(SWEEP_REFUSALS)('%s refuses the follow sweep as too small on %d BTC Hyperliquid: the rest is a gap and the job ends done', async (_by, hl, gate, sliceUsd, refusal) => {
    const script = (req: DealRequest): ChildOutcome => (req.b === null && req.a.symbol === HL_ETH ? refusal : {});
    const { h, job, engine, live } = await wholeRun({ hl, gate, sliceUsd, exec: 'market', makerLeg: 1, script });
    expect(job).toMatchObject({ status: 'done', haltReason: null, borosLeftYu: 0 });
    expect(h.onHalt).not.toHaveBeenCalled();
    expect(job?.steps.every((step) => step.status === 'done')).toBe(true);
    expect(engine.requests.filter((req) => req.b === null && req.a.symbol === HL_ETH)).toHaveLength(1);
    expect(job?.openGaps).toHaveLength(1);
    expect(job?.openGaps?.[0]).toMatchObject({ leg: { symbol: GATE_ETH, side: 'SHORT' }, hedges: [{ symbol: HL_ETH, side: 'LONG', qty: hl }] });
    expect(job?.openGaps?.[0].qty).toBeCloseTo(live.hl(), 9);
    expect(live.gate()).toBeCloseTo(0, 9);
    expect(live.hl()).toBeCloseTo(0.00009, 9);
  });

  it('a sweep refusal that is not about size still halts', async () => {
    const script = (req: DealRequest): ChildOutcome => (req.b === null && req.a.symbol === HL_ETH ? { refuse: new CoreError('Gate refused the order', 'venue-rejected') } : {});
    const { h, job } = await wholeRun({ hl: 0.01659, gate: 0.0166, sliceUsd: 25_000, exec: 'market', makerLeg: 1, script });
    expect(job).toMatchObject({ status: 'halted', haltReason: 'Gate refused the order' });
    expect(h.onHalt).toHaveBeenCalled();
    expect(job?.openGaps ?? []).toHaveLength(0);
  });

  it.each(LEAD_BIGGER)('%s on %d BTC Hyperliquid and %d BTC Gate: a Boros halt after the perps offers no perp hold', async (_name, hl, gate, sliceUsd, makerLeg) => {
    vi.mocked(closeBorosLegs).mockImplementationOnce(async () => {
      throw new Error('Boros gave no answer');
    });
    const { job, live } = await wholeRun({ hl, gate, sliceUsd, exec: 'market', makerLeg });
    expect(job).toMatchObject({ status: 'halted', haltKind: 'boros' });
    expect(job?.openGaps ?? []).toHaveLength(0);
    expect(live.hl()).toBeCloseTo(0, 9);
    expect(live.gate()).toBeCloseTo(0, 9);
  });
});

type ChildOutcome = { a?: string; b?: string; mode?: PairMode; haltKind?: 'hedge-margin' | null; refuse?: unknown; reason?: string; kind?: 'maker' | 'taker'; after?: string; priceA?: string; priceB?: string };

function childEngine(h: ReturnType<typeof sliceRun>, script: (req: DealRequest, index: number) => ChildOutcome = () => ({})) {
  const store = new Store(':memory:');
  const requests: DealRequest[] = [];
  const modes: string[] = [];
  const settle = (id: string, out: ChildOutcome): void => {
    const pair = store.getPair(id) as PairRow;
    const a = out.a ?? pair.targetQty;
    const orderA = store.insertPendingOrder({ pairId: id, leg: 'A', kind: out.kind ?? 'taker', side: pair.a.side, qty: pair.targetQty, price: null, tif: 'ioc', now: h.clock.now() });
    store.updateOrder(id, 'A', orderA.seq, { state: out.reason ? 'DEAD' : 'CLOSED', cumQty: a, avgFillPrice: a === '0' ? '0' : (out.priceA ?? '3000'), resolvedAt: h.clock.now(), ...(out.reason ? { closeReason: out.reason } : {}) });
    if (out.after) {
      const rest = store.insertPendingOrder({ pairId: id, leg: 'A', kind: 'taker', side: pair.a.side, qty: out.after, price: null, tif: 'ioc', now: h.clock.now() });
      store.updateOrder(id, 'A', rest.seq, { state: 'CLOSED', cumQty: out.after, avgFillPrice: '3000', resolvedAt: h.clock.now() });
    }
    if (pair.b) {
      const b = out.b ?? a;
      const orderB = store.insertPendingOrder({ pairId: id, leg: 'B', kind: 'taker', side: pair.b.side, qty: b, price: null, tif: 'ioc', now: h.clock.now() });
      store.updateOrder(id, 'B', orderB.seq, { state: 'CLOSED', cumQty: b, avgFillPrice: b === '0' ? '0' : (out.priceB ?? '3000'), resolvedAt: h.clock.now() });
    }
    store.updatePair(id, { mode: out.mode ?? 'DONE', haltKind: out.haltKind ?? null });
  };
  const hedgeAll = (pair: PairRow): void => {
    const proj = project(pair, store.listOrders(pair.id));
    const gap = Number(proj.aFilled) - Number(proj.bFilled);
    if (pair.b && gap > 0) {
      const order = store.insertPendingOrder({ pairId: pair.id, leg: 'B', kind: 'taker', side: pair.b.side, qty: String(gap), price: null, tif: 'ioc', now: h.clock.now() });
      store.updateOrder(pair.id, 'B', order.seq, { state: 'CLOSED', cumQty: String(gap), avgFillPrice: '3000', resolvedAt: h.clock.now() });
    }
    store.updatePair(pair.id, { mode: 'DONE' });
  };
  const sleep = h.deps.sleep;
  Object.assign(h.deps, {
    sleep: async (ms: number) => {
      await sleep(ms);
      for (const pair of store.listPairs()) {
        if (pair.mode !== 'STOPPING') continue;
        modes.push(`${pair.id}:STOPPING`);
        hedgeAll(pair);
      }
    },
  });
  const twap: TwapRunDeps = {
    store,
    engineWake: () => undefined,
    now: h.clock.now,
    jobs: h.jobs,
    readFees: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, 0])),
    createChild: async (req) => {
      if (store.getPair(req.id)) return;
      const out = script(req, requests.length);
      requests.push(req);
      marginRefused.now = Boolean(out.refuse) || out.mode === 'HALTED';
      if (out.refuse) throw out.refuse;
      const spec = (leg: { symbol: string; side: 'BUY' | 'SELL'; reduceOnly?: boolean }) => ({
        contract: leg.symbol,
        side: leg.side,
        lot: '0.0001',
        minSize: '0.0001',
        minNotional: '0',
        tick: '0.1',
        ...(leg.reduceOnly ? { reduceOnly: true } : {}),
      });
      store.createPair({
        id: req.id,
        mode: 'OPENING',
        a: spec(req.a),
        b: req.b ? spec(req.b) : null,
        targetQty: req.qty,
        limitPrice: '3000',
        pricePolicy: 'touch',
        deadlineAt: null,
        makerNotBefore: 0,
        hedgeNotBefore: 0,
        pocRejects: 0,
        hedgeRejectStreak: 0,
        maxClip: null,
        clipBandBp: null,
        repegBehindBp: null,
        repegAutoBp: null,
        repegNotBefore: 0,
        haltKind: null,
        haltReason: null,
        reportJson: null,
        createdAt: h.clock.now(),
      });
      settle(req.id, out);
    },
  };
  Object.assign(h.deps, { twap });
  return { store, requests, modes };
}

function liveJobOf(h: ReturnType<typeof sliceRun>): () => Job {
  const read = h.jobs.read.bind(h.jobs);
  let live: Job | null = null;
  h.jobs.read = () => (live ??= read());
  return () => live as Job;
}

describe('slices on engine children', () => {
  beforeEach(() => {
    vi.mocked(closeBorosLegs).mockReset();
  });
  const borosAt = (h: ReturnType<typeof sliceRun>, collateralUsd = 3000, closeCostUsd?: BorosRunnerDeps['closeCostUsd']) =>
    Object.assign(h.deps, { boros: { deps: {} as BorosCloseDeps, address: '0x00000000000000000000000000000000000000a1', collateralUsd: async () => collateralUsd, ...(closeCostUsd === undefined ? {} : { closeCostUsd }) } });
  const costPerYu = (fee: number, impact: number, seen: BorosCloseCostInput[] = []): BorosRunnerDeps['closeCostUsd'] => async (input) => {
    seen.push(input);
    const size = input.late.size + (input.fresh?.size ?? 0);
    return { feeUsd: size * fee, impactUsd: size * impact, ids: [`f${seen.length}`], txHashes: [], gasUsd: 0, gasTxs: [], gasDue: [], complete: true };
  };
  const borosSizes = (): number[] => borosSpy.calls.map((call) => (call.input as BorosCloseInput).legs[0].size);
  const whole = (lead: { symbol: string; side: 'LONG' | 'SHORT'; qty: number }, follow: { symbol: string; side: 'LONG' | 'SHORT'; qty: number }, yu: number): DeleverJobInput => ({
    makerLeg: 0,
    legs: [lead, follow].map((leg) => ({ symbol: leg.symbol, exchange: leg.symbol.split('_')[0], base: 'ETH', side: leg.side, before: leg.qty, after: 0, closeQty: leg.qty, closeAll: true })),
    boros: [{ marketId: 7, before: yu, after: 0, closeSize: yu }],
  });
  const held = (venue: ReturnType<typeof sliceVenue>, rows: [string, number][]) => {
    venue.handlers.listCrossexPositions = seq({ body: rows.map(([symbol, qty]) => ({ symbol, positionQty: String(qty), initialMargin: '100', entryPrice: '2900' })) });
  };
  const deleverRun = (input: DeleverJobInput, rows: [string, number][], slices: number | null, script?: (req: DealRequest, index: number) => ChildOutcome, collateralUsd = 3000, closeCostUsd?: BorosRunnerDeps['closeCostUsd']) => {
    borosSpy.calls.length = 0;
    const venue = sliceVenue();
    held(venue, rows);
    const h = sliceRun(venue, {
      delever: input,
      sliceUsd: 7_500,
      edit: (job) => {
        job.deleverTwap = slices === null ? null : { durationSec: slices * 60, intervalSec: 60, slices };
      },
    });
    borosAt(h, collateralUsd, closeCostUsd);
    return { h, engine: childEngine(h, script) };
  };

  it('a coin-collateral boros share counts each YU at the coin price', async () => {
    const seen: number[] = [];
    const run = deleverRun(whole({ symbol: HL_ETH, side: 'SHORT', qty: 7.5 }, { symbol: GATE_ETH, side: 'LONG', qty: 7.5 }, 7.5), [[HL_ETH, -7.5], [GATE_ETH, 7.5]], 2, (_req, index) => {
      seen.push(borosSpy.calls.length);
      return index === 0 ? { a: '0.0002', b: '0.0002' } : {};
    }, 90_000);
    await run.h.run();
    expect(seen).toEqual([0, 1]);
    expect(borosSizes()[0]).toBeCloseTo(0.0002, 9);
  });

  it('a USD-collateral boros share counts each YU as one dollar', async () => {
    const seen: number[] = [];
    const run = deleverRun(whole({ symbol: HL_ETH, side: 'SHORT', qty: 7.5 }, { symbol: GATE_ETH, side: 'LONG', qty: 7.5 }, 7.5), [[HL_ETH, -7.5], [GATE_ETH, 7.5]], 2, () => {
      seen.push(borosSpy.calls.length);
      return {};
    }, 1);
    await run.h.run();
    expect(seen).toEqual([0, 0]);
    expect(borosSizes()).toEqual([7.5]);
  });

  it('the Boros close adds its real fee to Fees and its rate gap to Total cost', async () => {
    const input = whole({ symbol: HL_ETH, side: 'SHORT', qty: 7.5 }, { symbol: GATE_ETH, side: 'LONG', qty: 7.5 }, 7.5);
    const rows: [string, number][] = [[HL_ETH, -7.5], [GATE_ETH, 7.5]];
    const plain = deleverRun(input, rows, 2);
    await plain.h.run();
    const before = plain.h.jobs.read() as Job;
    vi.mocked(closeBorosLegs).mockReset();
    const seen: BorosCloseCostInput[] = [];
    const charged = deleverRun(input, rows, 2, undefined, 3000, costPerYu(0.4, 0.2, seen));
    await charged.h.run();
    const after = charged.h.jobs.read() as Job;
    expect(borosSizes()).toEqual([3.75, 3.75]);
    expect(before.totalCostUsd).not.toBeNull();
    expect((after.totalCostUsd ?? 0) - (before.totalCostUsd ?? 0)).toBeCloseTo(4.5, 6);
    expect(after.feeSoFarUsd - before.feeSoFarUsd).toBeCloseTo(3, 6);
    expect((after.priceCostUsd ?? 0) - (before.priceCostUsd ?? 0)).toBeCloseTo(1.5, 6);
    expect(seen.map((s) => [s.marketId, s.fresh?.size, s.direction])).toEqual([[7, 3.75, 'short'], [7, 3.75, 'short']]);
    expect(seen[1]!.skip).toEqual(['f1']);
    expect(after.delever!.boros[0]!.fillIds).toEqual(['f1', 'f2']);
  });

  it('reads the Boros fills again while the history lags, and charges once', async () => {
    const input = whole({ symbol: HL_ETH, side: 'SHORT', qty: 7.5 }, { symbol: GATE_ETH, side: 'LONG', qty: 7.5 }, 7.5);
    const rows: [string, number][] = [[HL_ETH, -7.5], [GATE_ETH, 7.5]];
    const plain = deleverRun(input, rows, 2);
    await plain.h.run();
    const before = plain.h.jobs.read() as Job;
    vi.mocked(closeBorosLegs).mockReset();
    let reads = 0;
    const lagging: BorosRunnerDeps['closeCostUsd'] = async (req) => {
      reads += 1;
      return reads % 2 === 1 ? { feeUsd: 99, impactUsd: 99, ids: [], txHashes: [], gasUsd: 99, gasTxs: [], gasDue: [], complete: false } : { feeUsd: (req.fresh?.size ?? 0) * 0.4, impactUsd: 0, ids: [`r${reads}`], txHashes: [], gasUsd: 0, gasTxs: [], gasDue: [], complete: true };
    };
    const run = deleverRun(input, rows, 2, undefined, 3000, lagging);
    await run.h.run();
    const after = run.h.jobs.read() as Job;
    expect(reads).toBe(4);
    expect((after.totalCostUsd ?? 0) - (before.totalCostUsd ?? 0)).toBeCloseTo(3, 6);
  });

  it('Boros gas joins Fees and Total cost once for each transaction', async () => {
    const input = whole({ symbol: HL_ETH, side: 'SHORT', qty: 7.5 }, { symbol: GATE_ETH, side: 'LONG', qty: 7.5 }, 7.5);
    const rows: [string, number][] = [[HL_ETH, -7.5], [GATE_ETH, 7.5]];
    const plain = deleverRun(input, rows, 2);
    await plain.h.run();
    const before = plain.h.jobs.read() as Job;
    vi.mocked(closeBorosLegs).mockReset();
    const seen: BorosCloseCostInput[] = [];
    const gas: BorosRunnerDeps['closeCostUsd'] = async (req) => {
      seen.push(req);
      const tx = seen.length === 1 ? '0xa' : ['0xa', '0xb'].find((hash) => !(req.skipTx ?? []).includes(hash))!;
      return { feeUsd: 0, impactUsd: 0, ids: [`g${seen.length}`], txHashes: [tx], gasUsd: 0.01, gasTxs: [tx], gasDue: [], complete: true };
    };
    const run = deleverRun(input, rows, 2, undefined, 3000, gas);
    await run.h.run();
    const after = run.h.jobs.read() as Job;
    expect(seen[1]!.skipTx).toEqual(['0xa']);
    expect(after.delever!.boros[0]!.gasTxs).toEqual(['0xa', '0xb']);
    expect((after.totalCostUsd ?? 0) - (before.totalCostUsd ?? 0)).toBeCloseTo(0.02, 6);
    expect(after.feeSoFarUsd - before.feeSoFarUsd).toBeCloseTo(0.02, 6);
  });

  it('Boros closes under half a cent each still add up in Fees and Total cost', async () => {
    const input = whole({ symbol: HL_ETH, side: 'SHORT', qty: 7.5 }, { symbol: GATE_ETH, side: 'LONG', qty: 7.5 }, 7.5);
    const rows: [string, number][] = [[HL_ETH, -7.5], [GATE_ETH, 7.5]];
    const plain = deleverRun(input, rows, 2);
    await plain.h.run();
    const before = plain.h.jobs.read() as Job;
    vi.mocked(closeBorosLegs).mockReset();
    let calls = 0;
    const small: BorosRunnerDeps['closeCostUsd'] = async () => {
      calls += 1;
      return { feeUsd: 0.004, impactUsd: 0, ids: [`s${calls}`], txHashes: [], gasUsd: 0, gasTxs: [], gasDue: [], complete: true };
    };
    const run = deleverRun(input, rows, 2, undefined, 3000, small);
    await run.h.run();
    const after = run.h.jobs.read() as Job;
    expect(calls).toBeGreaterThan(1);
    expect(after.feeSoFarUsd - before.feeSoFarUsd).toBeCloseTo(0.004 * calls, 6);
    expect((after.totalCostUsd ?? 0) - (before.totalCostUsd ?? 0)).toBeCloseTo(0.004 * calls, 6);
    expect(after.borosFeeUsd).toBeCloseTo(0.004 * calls, 6);
  });

  it('a gas row that is late in Boros history is charged with the next close, once', async () => {
    const input = whole({ symbol: HL_ETH, side: 'SHORT', qty: 7.5 }, { symbol: GATE_ETH, side: 'LONG', qty: 7.5 }, 7.5);
    const rows: [string, number][] = [[HL_ETH, -7.5], [GATE_ETH, 7.5]];
    const plain = deleverRun(input, rows, 2);
    await plain.h.run();
    const before = plain.h.jobs.read() as Job;
    vi.mocked(closeBorosLegs).mockReset();
    const seen: BorosCloseCostInput[] = [];
    const lagging: BorosRunnerDeps['closeCostUsd'] = async (req) => {
      seen.push(req);
      if ((req.dueTx ?? []).length === 0 && !(req.skipTx ?? []).length && seen.length <= 6)
        return { feeUsd: 0, impactUsd: 0, ids: ['g1'], txHashes: ['0xa'], gasUsd: 0, gasTxs: [], gasDue: ['0xa'], complete: true };
      return { feeUsd: 0, impactUsd: 0, ids: ['g2'], txHashes: ['0xb'], gasUsd: 0.02, gasTxs: ['0xa', '0xb'], gasDue: [], complete: true };
    };
    const run = deleverRun(input, rows, 2, undefined, 3000, lagging);
    await run.h.run();
    const after = run.h.jobs.read() as Job;
    expect(seen).toHaveLength(7);
    expect(seen[6]!.dueTx).toEqual(['0xa']);
    expect(after.delever!.boros[0]!.gasDue).toEqual([]);
    expect(after.delever!.boros[0]!.gasTxs).toEqual(['0xa', '0xb']);
    expect((after.totalCostUsd ?? 0) - (before.totalCostUsd ?? 0)).toBeCloseTo(0.02, 6);
  });

  it('twap closes boros after each slice', async () => {
    const seen: number[] = [];
    const run = deleverRun(whole({ symbol: HL_ETH, side: 'SHORT', qty: 7.5 }, { symbol: GATE_ETH, side: 'LONG', qty: 7.5 }, 7.5), [[HL_ETH, -7.5], [GATE_ETH, 7.5]], 2, () => {
      seen.push(borosSpy.calls.length);
      return {};
    });
    await run.h.run();
    expect(run.engine.requests.map((req) => req.qty)).toEqual(['3.75', '3.75']);
    expect(seen).toEqual([0, 1]);
    expect(borosSizes()).toEqual([3.75, 3.75]);
    expect(run.h.jobs.read()).toMatchObject({ status: 'done' });
  });

  it.each([7.5, 2_000])('a Delever of %d ETH whose price rose 0.5% while it rested costs only its fees', async (q) => {
    const run = deleverRun(whole({ symbol: HL_ETH, side: 'SHORT', qty: q }, { symbol: GATE_ETH, side: 'LONG', qty: q }, q), [[HL_ETH, -q], [GATE_ETH, q]], 2, () => ({ priceA: '3015', priceB: '3015' }));
    Object.assign((run.h.deps as unknown as { twap: TwapRunDeps }).twap, { readFees: async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, -0.5])) });
    await run.h.run();
    const job = run.h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.priceCostUsd).toBeCloseTo(0, 6);
    expect(job.totalCostUsd).toBeCloseTo(run.engine.requests.length * 0.5, 2);
  });

  it('a Delever pays the signed gap of each leg from its own mid', async () => {
    const q = 7.5;
    const run = deleverRun(whole({ symbol: HL_ETH, side: 'SHORT', qty: q }, { symbol: GATE_ETH, side: 'LONG', qty: q }, q), [[HL_ETH, -q], [GATE_ETH, q]], null, () => ({ priceA: '3003', priceB: '2998' }));
    await run.h.run();
    const job = run.h.jobs.read()!;
    const signed = (side: string, price: number, qty: number): number => qty * (side === 'BUY' ? price - 3000 : 3000 - price);
    const want = run.engine.requests.reduce((sum, req) => sum + signed(req.a.side, 3003, Number(req.qty)) + signed(req.b!.side, 2998, Number(req.qty)), 0);
    expect(run.engine.requests.length).toBeGreaterThan(1);
    expect(Math.abs(want)).toBeGreaterThan(0);
    expect(job.priceCostUsd).toBeCloseTo(want, 6);
  });

  it('a Delever with no read of the hedge mid counts no price part for its children', async () => {
    const q = 7.5;
    const run = deleverRun(whole({ symbol: HL_ETH, side: 'SHORT', qty: q }, { symbol: GATE_ETH, side: 'LONG', qty: q }, q), [[HL_ETH, -q], [GATE_ETH, q]], null, () => ({ priceA: '3003', priceB: '2998' }));
    Object.assign(run.h.deps, { book: async (symbol: string) => (symbol === GATE_ETH ? null : BOOK) });
    await run.h.run();
    const job = run.h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.priceCostUsd ?? 0).toBeCloseTo(0, 6);
  });

  it.each([
    [0.02, { takerAfterSec: 40, repegBehindBp: 2 as const }, { timeoutSec: 40, repegBehindBp: 2 }],
    [2_000, { takerAfterSec: null, repegBehindBp: null }, { timeoutSec: null, repegBehindBp: null }],
    [2_000, {}, { timeoutSec: 48 }],
  ])('a TWAP slice of %d ETH sends the taker-after and re-peg the run was started with', async (q, picked, sent) => {
    const run = deleverRun(whole({ symbol: HL_ETH, side: 'SHORT', qty: q }, { symbol: GATE_ETH, side: 'LONG', qty: q }, q), [[HL_ETH, -q], [GATE_ETH, q]], 2);
    const job = run.h.jobs.read()!;
    job.deleverTwap = { ...job.deleverTwap!, ...picked };
    run.h.jobs.write(job);
    await run.h.run();
    expect(run.engine.requests).toHaveLength(2);
    for (const req of run.engine.requests) {
      expect(req).toMatchObject({ execution: 'maker', deadlineCapSec: 48, ...sent });
      if (!('repegBehindBp' in sent)) expect(req.repegBehindBp).toBeUndefined();
    }
  });

  it("boros share follows the smaller leg's fill", async () => {
    const run = deleverRun(whole({ symbol: GATE_ETH, side: 'LONG', qty: 4.4 }, { symbol: HL_ETH, side: 'SHORT', qty: 4.03 }, 4.03), [[GATE_ETH, 4.4], [HL_ETH, -4.03]], 11, (_req, index) => (index === 0 ? { a: '0.37', b: '0.37' } : {}));
    await run.h.run();
    expect(borosSizes()[0]).toBeCloseTo(0.37, 9);
    const last = run.engine.requests.at(-1) as DealRequest;
    expect(last).toMatchObject({ a: { symbol: GATE_ETH, side: 'SELL', reduceOnly: true }, b: null, qty: '0.37', execution: 'taker' });
    expect(run.h.jobs.read()?.delever?.boros[0].closed).toBeCloseTo(4.03, 9);
  });

  it('small boros share waits', async () => {
    const seen: number[] = [];
    const run = deleverRun(whole({ symbol: HL_ETH, side: 'SHORT', qty: 7.5 }, { symbol: GATE_ETH, side: 'LONG', qty: 7.5 }, 7.5), [[HL_ETH, -7.5], [GATE_ETH, 7.5]], 2, (_req, index) => {
      seen.push(borosSpy.calls.length);
      return index === 0 ? { a: '0.002', b: '0.002' } : {};
    });
    await run.h.run();
    expect(seen).toEqual([0, 0]);
    expect(borosSizes()).toEqual([7.5]);
  });

  it('last slice closes the whole boros share', async () => {
    const run = deleverRun(whole({ symbol: HL_ETH, side: 'SHORT', qty: 7.5 }, { symbol: GATE_ETH, side: 'LONG', qty: 7.5 }, 7.5), [[HL_ETH, -7.5], [GATE_ETH, 7.5]], 2, (_req, index) => (index === 0 ? { a: '3.748', b: '3.748' } : {}));
    await run.h.run();
    const sizes = borosSizes();
    expect(sizes).toHaveLength(2);
    expect(sizes[0]).toBeCloseTo(3.748, 9);
    expect(sizes[1]).toBeCloseTo(3.752, 9);
    const twoSlices = deleverRun(whole({ symbol: HL_ETH, side: 'SHORT', qty: 7.5 }, { symbol: GATE_ETH, side: 'LONG', qty: 7.5 }, 7.5), [[HL_ETH, -7.5], [GATE_ETH, 7.5]], 2, (req, index) => (index === 1 ? { a: '0.002', b: '0.002', mode: 'DONE' } : { a: String(Number(req.qty) * 2 - 0.002), b: String(Number(req.qty) * 2 - 0.002) }));
    await twoSlices.h.run();
    const tail = borosSizes();
    expect(tail).toHaveLength(2);
    expect(tail[1]).toBeCloseTo(0.002, 9);
    expect(twoSlices.h.jobs.read()).toMatchObject({ status: 'done', borosLeftYu: 0 });
  });

  it('boros refusal mid-run halts', async () => {
    vi.mocked(closeBorosLegs).mockRejectedValueOnce(new Error('Boros refused the close'));
    const run = deleverRun(whole({ symbol: HL_ETH, side: 'SHORT', qty: 7.5 }, { symbol: GATE_ETH, side: 'LONG', qty: 7.5 }, 7.5), [[HL_ETH, -7.5], [GATE_ETH, 7.5]], 2);
    await run.h.run();
    expect(run.engine.requests).toHaveLength(1);
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'boros', borosLeftYu: 3.75 });
  });

  const borosChain = (yu: number, first: 'lost' | 'part') => {
    const chain = { held: yu, sends: [] as number[] };
    vi.mocked(closeBorosLegs).mockImplementation(async (_deps, input) => {
      borosSpy.calls.push({ input, gateCalls: 0 });
      const leg = input.legs[0];
      const before = chain.held;
      const size = Math.min(leg.size, Math.max(0, before - (leg.keep ?? 0)));
      const isFirst = chain.sends.length === 0;
      const filled = isFirst && first === 'part' ? size * 0.6 : size;
      if (size > 0) {
        input.onSend?.([]);
        chain.sends.push(filled);
        chain.held = before - filled;
        if (isFirst && first === 'lost') throw new CoreError(`Boros timed out${MAY_HAVE_FILLED}`, 'network');
      }
      return { filled: [{ marketId: leg.marketId, size: filled }], rest: [{ marketId: leg.marketId, size: size - filled }], held: [{ marketId: leg.marketId, size: before }] };
    });
    return chain;
  };
  const twoSliceRun = (q: number) => deleverRun(whole({ symbol: HL_ETH, side: 'SHORT', qty: q }, { symbol: GATE_ETH, side: 'LONG', qty: q }, q), [[HL_ETH, -q], [GATE_ETH, q]], 2);
  const expectAllClosedOnce = (run: ReturnType<typeof twoSliceRun>, chain: ReturnType<typeof borosChain>, q: number) => {
    expect(chain.sends).toHaveLength(2);
    expect(Math.abs(chain.sends.reduce((sum, size) => sum + size, 0) - q)).toBeLessThanOrEqual(q * 1e-12);
    expect(chain.held).toBeLessThanOrEqual(q * 1e-12);
    expect(run.engine.requests).toHaveLength(2);
    expect(run.h.jobs.read()).toMatchObject({ status: 'done', borosLeftYu: 0, delever: { boros: [{ sent: null }] } });
    expect(Math.abs((run.h.jobs.read()?.delever?.boros[0].closed ?? 0) - q)).toBeLessThanOrEqual(q * 1e-12);
  };

  it.each([0.0166, 2_000])('a Boros close is not sent twice after a resume mid-run, %d ETH', async (q) => {
    const chain = borosChain(q, 'lost');
    const run = twoSliceRun(q);
    await run.h.run();
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'boros' });
    expect(run.h.jobs.read()?.delever?.boros[0].sent?.size).toBeCloseTo(q / 2, 9);

    await run.h.clock.sleep(BOROS_LATE_SEND_MS - 60_000);
    await run.h.resume();
    expect(chain.sends).toHaveLength(1);
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'boros', haltReason: borosWaitText(60_000) });

    await run.h.clock.sleep(60_000);
    await run.h.resume();
    expectAllClosedOnce(run, chain, q);
  });

  it.each([0.0166, 2_000])('a Boros close finds its order after a restart mid-run, no second close, %d ETH', async (q) => {
    const chain = borosChain(q, 'lost');
    const run = twoSliceRun(q);
    await run.h.run();
    const crashed = run.h.jobs.read()!;
    Object.assign(crashed, { status: 'running', haltReason: null, haltKind: null });
    run.h.jobs.write(crashed);
    await cancelRestingLead(run.h.deps, run.h.jobs.read()!);
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'restart' });

    await run.h.resume();
    expect(chain.sends).toHaveLength(1);
    const sentAt = run.h.jobs.read()?.delever?.boros[0].sent?.sentAt ?? 0;
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'boros', haltReason: borosWaitText(sentAt + BOROS_LATE_SEND_MS - run.h.clock.now()) });

    await run.h.clock.sleep(BOROS_LATE_SEND_MS);
    await run.h.resume();
    expectAllClosedOnce(run, chain, q);
  });

  it.each([0.0166, 2_000])('a Boros close that part-fills mid-run carries the rest and the last slice closes all, %d ETH', async (q) => {
    const chain = borosChain(q, 'part');
    const run = twoSliceRun(q);
    await run.h.run();
    expect(Math.abs(chain.sends[0] - (q / 2) * 0.6)).toBeLessThanOrEqual(q * 1e-12);
    expect(run.engine.requests).toHaveLength(1);
    for (let i = 0; i < 3 && run.h.jobs.read()?.status === 'halted'; i += 1) {
      expect(run.h.jobs.read()).toMatchObject({ haltKind: 'boros' });
      await run.h.resume();
    }
    expect(Math.abs(chain.sends.reduce((sum, size) => sum + size, 0) - q)).toBeLessThanOrEqual(q * 1e-12);
    expect(chain.held).toBeLessThanOrEqual(q * 1e-12);
    expect(run.engine.requests).toHaveLength(2);
    expect(run.h.jobs.read()).toMatchObject({ status: 'done', borosLeftYu: 0 });
    expect(Math.abs((run.h.jobs.read()?.delever?.boros[0].closed ?? 0) - q)).toBeLessThanOrEqual(q * 1e-12);
  });

  it('twap off closes boros once', async () => {
    const seen: number[] = [];
    const input: DeleverJobInput = {
      makerLeg: 0,
      legs: [
        { symbol: HL_ETH, exchange: 'HYPERLIQUID', base: 'ETH', side: 'SHORT', before: 10, after: 5, closeQty: 5 },
        { symbol: GATE_ETH, exchange: 'GATE', base: 'ETH', side: 'LONG', before: 10, after: 5, closeQty: 5 },
      ],
      boros: [{ marketId: 7, before: 100, after: 50, closeSize: 50 }],
    };
    const run = deleverRun(input, [[HL_ETH, -10], [GATE_ETH, 10]], null, () => {
      seen.push(borosSpy.calls.length);
      return {};
    });
    await run.h.run();
    expect(run.engine.requests.map((req) => req.qty)).toEqual(['2.5', '2.5']);
    expect(seen).toEqual([0, 0]);
    expect(borosSizes()).toEqual([50]);
  });

  it('delever twap pauses at once', async () => {
    let live: () => Job = () => ({}) as Job;
    const run = deleverRun(whole({ symbol: HL_ETH, side: 'SHORT', qty: 7.5 }, { symbol: GATE_ETH, side: 'LONG', qty: 7.5 }, 7.5), [[HL_ETH, -7.5], [GATE_ETH, 7.5]], 2, () => {
      live().pauseRequested = true;
      return { a: '1', b: '0.5', mode: 'OPENING' };
    });
    live = liveJobOf(run.h);
    await run.h.run();
    expect(run.engine.modes).toEqual([`${run.engine.requests[0].id}:STOPPING`]);
    expect(run.engine.requests).toHaveLength(1);
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', paused: true, pauseRequested: false });
    expect(borosSizes()).toEqual([1]);
  });

  it('follow is a market order', async () => {
    const run = deleverRun(whole({ symbol: HL_ETH, side: 'SHORT', qty: 7.5 }, { symbol: GATE_ETH, side: 'LONG', qty: 7.5 }, 7.5), [[HL_ETH, -7.5], [GATE_ETH, 7.5]], 2);
    await run.h.run();
    const first = run.engine.requests[0];
    expect(first).toMatchObject({ id: `${run.h.job.id}-s1-1`, a: { symbol: HL_ETH, side: 'BUY', reduceOnly: true }, b: { symbol: GATE_ETH, side: 'SELL', reduceOnly: true }, qty: '3.75' });
    expect(first.price).toBeUndefined();
    expect(first.clipBandPct).toBeUndefined();
  });

  it('realize reopen retries after convert', async () => {
    const venue = sliceVenue(filled, account({ hyperliquid: 1_000 }));
    venue.handlers.listCrossexPositions = seq({ body: [{ symbol: HL_ETH, positionQty: '-10', initialMargin: '2000', entryPrice: '3100' }] });
    const h = sliceRun(venue, { exec: 'market', sliceUsd: 30_000 });
    const engine = childEngine(h, (_req, index) => (index === 0 ? { a: '10', b: '0', mode: 'HALTED', haltKind: 'hedge-margin' } : {}));
    await h.run();
    const job = h.jobs.read() as Job;
    expect(job.retryConverts).toBe(1);
    expect(h.sent('createCrossexConvertOrder').length).toBeGreaterThan(0);
    expect(engine.modes).toEqual([`${engine.requests[0].id}:STOPPING`]);
    expect(engine.store.getPair(engine.requests[0].id)?.mode).toBe('DONE');
    expect(RETRY_CONVERT_CAP).toBe(3);
  });
  it('a sleep halt in the middle of a pass starts no new child', async () => {
    const run = deleverRun(whole({ symbol: HL_ETH, side: 'SHORT', qty: 7.5 }, { symbol: GATE_ETH, side: 'LONG', qty: 7.5 }, 7.5), [[HL_ETH, -7.5], [GATE_ETH, 7.5]], 2);
    const live = liveJobOf(run.h);
    Object.assign((run.h.deps as unknown as { twap: TwapRunDeps }).twap, {
      readFees: async () => {
        Object.assign(live(), { status: 'halted', haltKind: 'sleep' });
        return {};
      },
    });
    await run.h.run();
    expect(run.engine.requests).toHaveLength(1);
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'sleep' });
  });
  it('a realize slice child closes reduce-only and reopens the same contract on the other side', async () => {
    const h = sliceRun(sliceVenue(), { exec: 'market' });
    const engine = childEngine(h);
    await h.run();
    const first = engine.requests[0];
    expect(first).toMatchObject({ a: { symbol: HL_ETH, side: 'BUY', reduceOnly: true }, b: { symbol: HL_ETH, side: 'SELL' }, execution: 'taker' });
    expect(first.b?.reduceOnly).toBeFalsy();
    expect(h.jobs.read()?.status).toBe('done');
  });
});

describe('realize slices: a child found again after a restart', () => {
  const RUNGS = [50, 5_000, 100_000, 1_000_000, 6_000_000];
  const MID = 3000;
  const lotted = (value: number): number => Math.floor(value / 0.0001 + 1e-9) * 0.0001;
  const first0 = (usd: number): number => Number(lotted(lotted(usd / MID) / 2).toFixed(4));

  const restarted = async (usd: number, firstOut: ChildOutcome) => {
    const total = Number(lotted(usd / MID).toFixed(4));
    const first = Number(lotted(total / 2).toFixed(4));
    const h = sliceRun(sliceVenue(), { exec: 'market', sliceUsd: usd / 2, leg: { qty: total, positionQty: total * 2 } });
    const posted: string[] = [];
    const engine = childEngine(h, (_req, index) => (index === 0 ? firstOut : {}));
    const twap = (h.deps as unknown as { twap: TwapRunDeps }).twap;
    const create = twap.createChild;
    twap.createChild = async (req) => {
      posted.push(req.id);
      return create(req);
    };
    const job = h.jobs.read()!;
    const id = `${job.id}-s1-1`;
    await twap.createChild({ id, a: { symbol: HL_ETH, side: 'BUY', reduceOnly: true }, b: { symbol: HL_ETH, side: 'SELL' }, qty: String(first), execution: 'taker' } as DealRequest);
    job.steps[0].lead = { text: id, venueId: null, sentAt: h.clock.now(), credited: 0, poc: false, price: null };
    job.steps[0].cut = { qty: first, from: 0, at: h.clock.now(), ioc: true };
    job.slice = { index: 1, count: 2, sizeUsd: usd / 2 };
    h.jobs.write(job);
    posted.length = 0;
    return { h, engine, id, total, first, posted };
  };

  it.each(RUNGS)('a Realize slice posted twice makes one reopen, at $%d', async (usd) => {
    const { h, engine, id, total, first, posted } = await restarted(usd, {});
    await h.resume();
    expect(posted).not.toContain(id);
    expect(posted.filter((sent) => sent === id.replace('-s1-1', '-s2-1'))).toHaveLength(1);
    expect(engine.store.listPairs().map((pair) => pair.id).sort()).toEqual([id, id.replace('-s1-1', '-s2-1')]);
    expect(Number(engine.requests.at(-1)?.qty)).toBeCloseTo(total - first, 4);
    expect(h.jobs.read()?.realize?.legs[0].filledQty).toBeCloseTo(total, 4);
    expect(h.jobs.read()?.status).toBe('done');
  });

  it.each(RUNGS)('a Realize reopen finds its resting close by tag after a restart, at $%d', async (usd) => {
    const { h, engine, id, posted } = await restarted(usd, { a: String(Number((first0(usd) * 0.6).toFixed(8))), b: '0', mode: 'OPENING' });
    const closesBefore = engine.store.listOrders(id).filter((order) => order.leg === 'A').length;
    await cancelRestingLead(h.deps, h.jobs.read()!);
    expect(engine.store.getPair(id)?.mode).toBe('STOPPING');
    await h.resume();
    expect(posted).not.toContain(id);
    expect(engine.store.listOrders(id).filter((order) => order.leg === 'A')).toHaveLength(closesBefore);
    expect(engine.modes).toContain(`${id}:STOPPING`);
    expect(engine.store.getPair(id)?.mode).toBe('DONE');
  });

  it.each(RUNGS)('a part-filled resting close cancels then reopens only the filled size, at $%d', async (usd) => {
    const part = Number((first0(usd) * 0.6).toFixed(8));
    const { h, engine, id, total } = await restarted(usd, { a: String(part), b: '0', mode: 'OPENING' });
    await cancelRestingLead(h.deps, h.jobs.read()!);
    await h.resume();
    const hedged = engine.store.listOrders(id).filter((order) => order.leg === 'B').reduce((sum, order) => sum + Number(order.cumQty), 0);
    expect(hedged).toBeCloseTo(part, 8);
    const later = engine.requests.slice(1).reduce((sum, req) => sum + Number(req.qty), 0);
    expect(later).toBeCloseTo(total - part, 4);
    expect(h.jobs.read()?.realize?.legs[0].filledQty).toBeCloseTo(total, 4);
    expect(h.jobs.read()?.status).toBe('done');
  });
});

describe('realize slices: guards before a close', () => {
  const RUNGS = [50, 5_000, 100_000, 1_000_000, 6_000_000];
  const MID = 3000;
  const DELISTED = { delistTime: '1764000000' };
  const lotted = (value: number): number => Number((Math.floor(value / 0.0001 + 1e-9) * 0.0001).toFixed(4));
  const ruleRows = (hl: Record<string, string>) => ({
    body: [HL_ETH, GATE_ETH].map((symbol) => ({ symbol, state: 'live', lotSize: '0.0001', minSize: '0.0001', tickSize: '0.1', businessType: 'FUTURE', ...(symbol === HL_ETH ? hl : {}) })),
  });
  const realizeAt = (usd: number, venue: ReturnType<typeof sliceVenue>, leg: Partial<RealizeLeg> = {}) => {
    const total = lotted(usd / MID);
    const h = sliceRun(venue, { exec: 'market', sliceUsd: usd / 2, leg: { qty: total, positionQty: total * 2, ...leg } });
    return { h, total };
  };
  const CONVERTS: [number, number][] = [
    [50, 11.37],
    [5_000, 1_000.01],
    [100_000, 20_000.03],
    [1_000_000, 200_000.07],
    [6_000_000, 1_200_000.07],
  ];
  const withConvert = (amount: number): Partial<RealizeLeg> => ({ convert: { amount, count: chunkCount(amount), feeUsd: 0 } });
  const firstConvertPlanned = (h: ReturnType<typeof sliceRun>): number =>
    h.jobs.read()!.steps.find((step) => step.name.startsWith('Convert'))?.planned ?? 0;

  it.each(RUNGS.flatMap((usd) => [[usd, 'a delist time', DELISTED], [usd, 'a state not live', { state: 'delisting' }]] as const))(
    'a $%d Realize on a contract with %s halts before any close',
    async (usd, _why, rule) => {
      const venue = sliceVenue();
      venue.handlers.listCrossexRuleSymbols = async () => ruleRows(rule);
      const { h } = realizeAt(usd, venue);
      const engine = childEngine(h);
      await h.run();
      const job = h.jobs.read()!;
      expect(engine.requests).toHaveLength(0);
      expect(venue.placed).toHaveLength(0);
      expect(job.realize?.legs[0].filledQty).toBe(0);
      expect(job).toMatchObject({ status: 'halted', haltKind: 'other' });
      expect(job.haltReason).toContain('Gate CrossEx takes no new orders on this contract.');
    },
  );

  it.each(RUNGS)('a delist between two $%d Realize slices halts before the next close with the leg whole', async (usd) => {
    let delisted = false;
    const venue = sliceVenue();
    venue.handlers.listCrossexRuleSymbols = async () => ruleRows(delisted ? DELISTED : {});
    const { h, total } = realizeAt(usd, venue);
    const engine = childEngine(h, () => {
      delisted = true;
      return {};
    });
    await h.run();
    const job = h.jobs.read()!;
    const first = Number(engine.requests[0]?.qty);
    expect(engine.requests).toHaveLength(1);
    expect(first).toBeLessThan(total);
    expect(job.realize?.legs[0].filledQty).toBeCloseTo(first, 8);
    expect(job.steps[0].qty).toBeCloseTo(first, 8);
    expect(job).toMatchObject({ status: 'halted', haltKind: 'other' });
  });

  it.each(CONVERTS)('a $%d Realize checks one quote of its first Convert of %d before the first close, never sends it, and counts it', async (usd, amount) => {
    const venue = sliceVenue(filled, account({ hyperliquid: amount, availableMargin: 1e9 }));
    const { h } = realizeAt(usd, venue, withConvert(amount));
    const planned = firstConvertPlanned(h);
    const seen: [number, number, number][] = [];
    childEngine(h, (_req, index) => {
      if (index === 0) seen.push([h.count('createCrossexConvertQuote'), h.count('createCrossexConvertOrder'), h.jobs.quotesSince(0)]);
      return {};
    });
    await h.run();
    expect(seen).toEqual([[1, 0, 1]]);
    expect(Number(h.sent('createCrossexConvertQuote')[0].crossexConvertQuoteRequest.fromAmount)).toBeCloseTo(Math.min(planned, amount), 2);
    expect(h.count('createCrossexConvertOrder')).toBeGreaterThan(0);
    expect(h.jobs.quotesSince(0)).toBe(h.count('createCrossexConvertQuote'));
  });

  it.each(CONVERTS)("a $%d Realize whose local count shows the day's quotes used halts before any close and asks Gate for none (Convert %d)", async (usd, amount) => {
    const venue = sliceVenue(filled, account({ hyperliquid: amount, availableMargin: 1e9 }));
    const { h } = realizeAt(usd, venue, withConvert(amount));
    for (let n = 0; n < CONVERT_QUOTES_PER_DAY; n += 1) h.jobs.noteQuote(h.clock.now());
    const engine = childEngine(h);
    await h.run();
    expect(engine.requests).toHaveLength(0);
    expect(venue.placed).toHaveLength(0);
    expect(h.count('createCrossexConvertQuote')).toBe(0);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'other', haltReason: HALT_TEXT.quotesUsed, notHedgedQty: 0 });
  });

  it.each(CONVERTS)('a $%d Realize whose check quote never answers tries it %d-free 3 times, then halts before any close', async (usd, amount) => {
    const venue = sliceVenue(filled, account({ hyperliquid: amount, availableMargin: 1e9 }));
    venue.handlers.createCrossexConvertQuote = networkError;
    const { h } = realizeAt(usd, venue, withConvert(amount));
    const engine = childEngine(h);
    await h.run();
    expect(engine.requests).toHaveLength(0);
    expect(h.count('createCrossexConvertQuote')).toBe(CHECK_QUOTE_TRIES);
    expect(h.jobs.quotesSince(0)).toBe(CHECK_QUOTE_TRIES);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.convertUnreachable, notHedgedQty: 0, quotesChecked: false });
  });

  it.each(CONVERTS)('a $%d Realize resumed after its check quote passed asks for no second check (Convert %d)', async (usd, amount) => {
    const venue = sliceVenue(filled, account({ hyperliquid: amount, availableMargin: 1e9 }));
    const { h } = realizeAt(usd, venue, withConvert(amount));
    childEngine(h, (_req, index) => (index === 0 ? { refuse: new CoreError('Gate refused the order', 'venue-rejected') } : {}));
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', quotesChecked: true });
    const checks = h.count('createCrossexConvertQuote');
    expect(checks).toBe(1);
    const job = h.jobs.read()!;
    job.status = 'running';
    job.haltReason = null;
    h.jobs.write(job);
    const seen: number[] = [];
    childEngine(h, (_req, index) => {
      if (index === 0) seen.push(h.count('createCrossexConvertQuote'));
      return {};
    });
    await h.run();
    expect(seen).toEqual([checks]);
  });

  it.each(CONVERTS)('a $%d Realize whose quotes left cover its Convert %d chunks but not the check quote too halts before the check and any close', async (usd, amount) => {
    const venue = sliceVenue(filled, account({ hyperliquid: amount, availableMargin: 1e9 }));
    const { h } = realizeAt(usd, venue, withConvert(amount));
    const chunks = h.jobs.read()!.steps.filter((step) => step.name.startsWith('Convert')).length;
    for (let n = 0; n < CONVERT_QUOTES_PER_DAY - chunks; n += 1) h.jobs.noteQuote(h.clock.now());
    const engine = childEngine(h);
    await h.run();
    expect(engine.requests).toHaveLength(0);
    expect(h.count('createCrossexConvertQuote')).toBe(0);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', notHedgedQty: 0 });
    expect(h.jobs.read()!.haltReason).toMatch(new RegExp(`^Convert quotes left today: ${chunks}\\. The next \\S+ slice needs \\d+.*It was not closed\\.`));
  });

  it.each(CONVERTS)('a $%d Realize with one quote more than its Convert %d chunks and its retry reserve checks once and closes', async (usd, amount) => {
    const venue = sliceVenue(filled, account({ hyperliquid: amount, availableMargin: 1e9 }));
    const { h } = realizeAt(usd, venue, withConvert(amount));
    const chunks = h.jobs.read()!.steps.filter((step) => step.name.startsWith('Convert')).length;
    const retryChunks = chunkCount(amount);
    for (let n = 0; n < CONVERT_QUOTES_PER_DAY - chunks - 1 - RETRY_CONVERT_CAP * retryChunks; n += 1) h.jobs.noteQuote(h.clock.now());
    const seen: number[] = [];
    childEngine(h, (_req, index) => {
      if (index === 0) seen.push(h.count('createCrossexConvertQuote'));
      return {};
    });
    await h.run();
    expect(seen).toEqual([1]);
  });

  it.each(CONVERTS)('a $%d Realize paused during the check quote wait stops before any close (Convert %d)', async (usd, amount) => {
    const venue = sliceVenue(filled, account({ hyperliquid: amount, availableMargin: 1e9 }));
    const ref: { live?: () => Job } = {};
    const limited = gateError(429, 'TOO_MANY_REQUESTS', 'Too Many Requests');
    venue.handlers.createCrossexConvertQuote = seq(() => {
      ref.live!().pauseRequested = true;
      return limited();
    }, { body: { toAmount: String(amount) } });
    const { h } = realizeAt(usd, venue, withConvert(amount));
    ref.live = liveJobOf(h);
    const engine = childEngine(h);
    await h.run();
    expect(h.count('createCrossexConvertQuote')).toBe(2);
    expect(engine.requests).toHaveLength(0);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', paused: true, quotesChecked: true, notHedgedQty: 0 });
  });

  it.each([
    [50, 11.01, 0],
    [50, 11.04, 1],
    [6_000_000, 11.01, 0],
    [6_000_000, 11.04, 1],
  ])('a $%d Realize whose USDT Convert has %d USDT sends %d check quotes, never one under the USDT minimum', async (usd, cash, quotes) => {
    const venue = sliceVenue(filled, account({ usdt: cash, availableMargin: 1e9 }));
    const { h } = realizeAt(usd, venue, withConvert(cash));
    const job = h.jobs.read()!;
    job.steps = job.steps.map((step) => (step.name.startsWith('Convert') ? { ...step, name: 'Convert', from: 'CROSSEX', to: 'HYPERLIQUID', planned: cash } : step));
    h.jobs.write(job);
    const seen: number[] = [];
    childEngine(h, (_req, index) => {
      if (index === 0) seen.push(h.count('createCrossexConvertQuote'));
      return {};
    });
    await h.run();
    expect(seen).toEqual([quotes]);
  });

  it.each(CONVERTS)('a $%d Realize with the cash for its %d Convert not yet in the wallet closes without a check quote', async (usd, amount) => {
    const venue = sliceVenue(filled, account({ hyperliquid: 10 }));
    const { h } = realizeAt(usd, venue, withConvert(amount));
    const seen: number[] = [];
    const engine = childEngine(h, (_req, index) => {
      if (index === 0) seen.push(h.count('createCrossexConvertQuote'));
      return {};
    });
    await h.run();
    expect(seen).toEqual([0]);
    expect(engine.requests.length).toBeGreaterThan(0);
  });

  it.each(CONVERTS)("a $%d Realize with the day's Convert quotes used halts before any close, after one wait (Convert %d)", async (usd, amount) => {
    const venue = sliceVenue(filled, account({ hyperliquid: amount, availableMargin: 1e9 }));
    venue.handlers.createCrossexConvertQuote = seq(gateError(429, 'TOO_MANY_REQUESTS', 'Too Many Requests'));
    const { h } = realizeAt(usd, venue, withConvert(amount));
    const engine = childEngine(h);
    const start = h.clock.now();
    await h.run();
    expect(engine.requests).toHaveLength(0);
    expect(venue.placed).toHaveLength(0);
    expect(h.count('createCrossexConvertQuote')).toBe(2);
    expect(h.count('createCrossexConvertOrder')).toBe(0);
    expect(h.clock.now() - start).toBeGreaterThanOrEqual(QUOTE_RECHECK_MS);
    expect(h.jobs.quotesBlockedUntil()).toBeGreaterThan(h.clock.now());
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'other', haltReason: HALT_TEXT.quotesUsed, notHedgedQty: 0 });
  });

  it.each([
    [50, 1_000, 1],
    [6_000_000, 1_000, 1],
    [6_000_000, 800_000, 2],
    [6_000_000, 1_200_000, 3],
  ])('a $%d Realize with %d USDC to Convert back closes no slice when the quotes left cannot cover 3 margin retry Converts of %d chunks', async (usd, cash, retryChunks) => {
    const need = RETRY_CONVERT_CAP * retryChunks;
    const given = () => account({ hyperliquid: cash, availableMargin: 1e9 });
    const short = realizeAt(usd, sliceVenue(filled, given()));
    for (let n = 0; n < CONVERT_QUOTES_PER_DAY - need + 1; n += 1) short.h.jobs.noteQuote(short.h.clock.now());
    const none = childEngine(short.h);
    await short.h.run();
    expect(none.requests).toHaveLength(0);
    expect(short.h.count('createCrossexConvertQuote')).toBe(0);
    const leg = short.h.jobs.read()!.realize!.legs[0];
    expect(short.h.jobs.read()).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.quotesShort(leg, need - 1, need, need), notHedgedQty: 0 });
    expect(short.h.jobs.read()!.haltReason).toContain(`Convert quotes left today: ${need - 1}.`);
    const enough = realizeAt(usd, sliceVenue(filled, given()));
    for (let n = 0; n < CONVERT_QUOTES_PER_DAY - need; n += 1) enough.h.jobs.noteQuote(enough.h.clock.now());
    const some = childEngine(enough.h);
    await enough.h.run();
    expect(some.requests.length).toBeGreaterThan(0);
  });

  it.each([
    [50, 1_000, 1],
    [6_000_000, 1_000, 1],
    [6_000_000, 1_200_000, 3],
  ].flatMap(([usd, cash, chunks]) => [1, 2, 3].map((spent) => [usd, cash, chunks, spent])))(
    'a $%d Realize with %d USDC to Convert back in %d chunks, after %d margin retry Converts, reserves quotes only for the retries left',
    async (usd, cash, chunks, spent) => {
      const reserve = (RETRY_CONVERT_CAP - spent) * chunks;
      const given = () => account({ hyperliquid: cash, availableMargin: 1e9 });
      const start = (left: number) => {
        const run = realizeAt(usd, sliceVenue(filled, given()));
        const job = run.h.jobs.read()!;
        job.retryConverts = spent;
        run.h.jobs.write(job);
        for (let n = 0; n < CONVERT_QUOTES_PER_DAY - left; n += 1) run.h.jobs.noteQuote(run.h.clock.now());
        return run;
      };
      const enough = start(reserve);
      const some = childEngine(enough.h);
      await enough.h.run();
      expect(some.requests.length).toBeGreaterThan(0);
      if (reserve === 0) return;
      const short = start(reserve - 1);
      const none = childEngine(short.h);
      await short.h.run();
      expect(none.requests).toHaveLength(0);
      const leg = short.h.jobs.read()!.realize!.legs[0];
      const text = reserve - 1 === 0 ? HALT_TEXT.quotesUsed : REOPEN_HALT.quotesShort(leg, reserve - 1, reserve, reserve);
      expect(short.h.jobs.read()).toMatchObject({ status: 'halted', haltReason: text, notHedgedQty: 0 });
    },
  );

  it.each([50, 6_000_000])('a $%d Realize past the 100 quotes in its 24 hours halts as used, never with a negative count', async (usd) => {
    const run = realizeAt(usd, sliceVenue(filled, account({ hyperliquid: 1_000, availableMargin: 1e9 })));
    for (let n = 0; n < CONVERT_QUOTES_PER_DAY + 1; n += 1) run.h.jobs.noteQuote(run.h.clock.now());
    const none = childEngine(run.h);
    await run.h.run();
    expect(none.requests).toHaveLength(0);
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.quotesUsed });
  });

  it('the quotes-short halt names the quotes left, the need and the retry share', () => {
    const eth = { base: 'ETH' } as Parameters<typeof REOPEN_HALT.quotesShort>[0];
    expect(REOPEN_HALT.quotesShort(eth, 30, 37, 36)).toBe(
      'Convert quotes left today: 30. The next ETH slice needs 37, 36 of them in case Gate wants more margin at the reopen. It was not closed. Press Resume later.',
    );
    expect(REOPEN_HALT.quotesShort(eth, 1, 2, 0)).toBe('Convert quotes left today: 1. The next ETH slice needs 2. It was not closed. Press Resume later.');
  });

  it.each([50, 6_000_000])('a $%d Realize with no USDT debt to Convert against reserves no retry quotes and closes with none left', async (usd) => {
    const given = account({ hyperliquid: 1_000_000, availableMargin: 1e9 });
    given.body.assets[0] = { ...given.body.assets[0], liability: '0', borrowingInitialMargin: '0' } as (typeof given.body.assets)[number];
    const { h } = realizeAt(usd, sliceVenue(filled, given));
    h.jobs.blockQuotesUntil(h.clock.now() + DAY_MS);
    const engine = childEngine(h);
    await h.run();
    expect(engine.requests.length).toBeGreaterThan(0);
    expect(h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it.each(RUNGS)('a $%d Realize with no Convert asks Gate for no quote', async (usd) => {
    const venue = sliceVenue();
    const { h } = realizeAt(usd, venue);
    childEngine(h);
    await h.run();
    expect(h.count('createCrossexConvertQuote')).toBe(0);
    expect(h.jobs.read()?.status).toBe('done');
  });
});

function refuseReopens(h: ReturnType<typeof sliceRun>, engine: ReturnType<typeof childEngine>, refusing: () => boolean) {
  const tick = h.clock.sleep;
  Object.assign(h.deps, {
    sleep: async (ms: number) => {
      await tick(ms);
      for (const pair of engine.store.listPairs()) {
        if (pair.mode !== 'STOPPING' || !pair.b) continue;
        const proj = project(pair, engine.store.listOrders(pair.id));
        const gap = Number(proj.aFilled) - Number(proj.bFilled);
        if (!(gap > 0)) {
          engine.store.updatePair(pair.id, { mode: 'DONE' });
          continue;
        }
        const order = engine.store.insertPendingOrder({ pairId: pair.id, leg: 'B', kind: 'taker', side: pair.b.side, qty: String(gap), price: null, tif: 'ioc', now: h.clock.now() });
        if (refusing()) {
          engine.store.updateOrder(pair.id, 'B', order.seq, { state: 'DEAD', cumQty: '0', avgFillPrice: '0', resolvedAt: h.clock.now(), closeReason: 'rejected:INSUFFICIENT_MARGIN' });
          engine.store.updatePair(pair.id, { hedgeRejectStreak: pair.hedgeRejectStreak + 1 });
        } else {
          engine.store.updateOrder(pair.id, 'B', order.seq, { state: 'CLOSED', cumQty: String(gap), avgFillPrice: '3000', resolvedAt: h.clock.now() });
          engine.store.updatePair(pair.id, { mode: 'DONE' });
        }
      }
    },
  });
}

const marginRefusal = () => new CoreError('Not enough free margin', 'insufficient-margin');

describe('slices: a reopen Gate keeps refusing after a retry Convert', () => {
  const refusedRun = (stillRefusing: (h: ReturnType<typeof sliceRun>) => boolean) => {
    const h = sliceRun(sliceVenue(filled, account({ hyperliquid: 1_000 })), { exec: 'market', sliceUsd: 3_000, leg: { qty: 1 } });
    const engine = childEngine(h, (req, index) => (index === 0 ? hedgeRefused(req) : {}));
    refuseReopens(h, engine, () => stillRefusing(h));
    return { h, engine };
  };

  it('gets the next retry Convert each time, then halts not hedged at the cap', async () => {
    const { h, engine } = refusedRun(() => true);
    await h.run();
    const job = h.jobs.read()!;
    expect(h.count('createCrossexConvertOrder')).toBe(RETRY_CONVERT_CAP);
    expect(job).toMatchObject({ status: 'halted', haltReason: `${REOPEN_HALT.convertCap} The Hyperliquid short is 1 ETH smaller than before.`, haltKind: 'margin', retryConverts: RETRY_CONVERT_CAP, notHedgedQty: 1 });
    expect(job.follow).toEqual({ symbol: HL_ETH, exchange: 'HYPERLIQUID', side: 'SELL', qty: 1, reduceOnly: false });
    expect(engine.requests).toHaveLength(1);
    expect(engine.store.getPair(engine.requests[0].id)?.mode).toBe('HALTED');
  });

  it('the unwind hold on a perp with no other perp sends nothing and pauses', async () => {
    const { h, engine } = refusedRun(() => true);
    await h.run();
    expect(engine.store.getPair(engine.requests[0].id)?.hedgeNotBefore).toBe(Number.MAX_SAFE_INTEGER);
    await expect(applyFix(h.deps, h.jobs.read()!, 'unwind')).resolves.toMatchObject({ status: 'halted', paused: true, notHedgedQty: 0 });
    expect(engine.requests).toHaveLength(1);
    expect(engine.store.getPair(engine.requests[0].id)?.mode).toBe('DONE');
  });

  it('the retry-reopen hold re-halts on a refusal instead of hanging', async () => {
    const { h, engine } = refusedRun(() => true);
    await h.run();
    await expect(applyFix(h.deps, h.jobs.read()!, 'market')).rejects.toThrow(REOPEN_HALT.noCash('HYPERLIQUID'));
    expect(engine.store.getPair(engine.requests[0].id)?.mode).toBe('HALTED');
    expect(h.jobs.read()).toMatchObject({ status: 'halted', notHedgedQty: 1 });
  });

  it('ends done once a later retry Convert frees enough margin', async () => {
    const { h } = refusedRun((run) => run.count('createCrossexConvertOrder') < 2);
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'done', retryConverts: 2, notHedgedQty: 0 });
  });
});

describe('slices: margin top-up before a slice', () => {
  const OPEN_IM_PER_COIN = 120;
  const toppedUp = (usd: number, refusals: number, availableMargin = 0, cash = 2 * usd + 100) => {
    const qty = Number((usd / 3000).toFixed(4));
    const venue = sliceVenue(filled, account({ hyperliquid: cash, availableMargin }));
    venue.handlers.listCrossexPositions = seq({ body: [{ symbol: HL_ETH, positionQty: String(-2 * qty), initialMargin: String(2 * qty * OPEN_IM_PER_COIN) }] });
    const h = sliceRun(venue, { exec: 'market', sliceUsd: Math.min(usd, 100_000), leg: { qty, positionQty: 2 * qty } });
    const engine = childEngine(h, (_req, index) => (index < refusals ? { refuse: marginRefusal() } : {}));
    return { h, engine, qty };
  };
  const reserveOf = (tried: number, rest: number): number =>
    sliceReserveUsd({ qty: tried, price: 3000, marginPerCoin: OPEN_IM_PER_COIN, impactUsd: impactOf(BOOK, 'SELL', 3000, tried)?.usd ?? 0, seconds: DRIFT_DEFAULT_SEC, exposureUsd: 2 * rest * (OPEN_IM_PER_COIN + 0.2 * 3000) });
  const drainOf = (rest: number): number => (rest * 3000 * 10) / 10_000;
  const expectedTopUp = (tried: number, rest: number): number => Math.max(11, ceilCents(Math.max(11, ceilCents((reserveOf(tried, rest) + drainOf(rest)) / LIFT)) * 1.05));
  const nettedTopUp = (tried: number, rest: number, available: number): number => Math.max(11, ceilCents(((Math.max(0, reserveOf(tried, rest) - available) + drainOf(rest)) / LIFT) * 1.05));

  it.each([
    [50, 0],
    [6_000_000, 350],
    [50, 1e9],
    [6_000_000, 1e9],
  ])('at $%d sizes one top-up from the whole slice need plus 5 percent with %d free margin shown, and leaves the retry cap alone', async (usd, available) => {
    const { h, engine, qty } = toppedUp(usd, 1, available);
    await h.run();
    const top = h.jobs.read()!.steps.find((step) => step.retry)?.retry?.convertAmount;
    const tried = Number(engine.requests[0].qty);
    expect(top).toBe(expectedTopUp(tried, qty));
    if (available > 0) expect(top).toBeGreaterThan(nettedTopUp(tried, qty, available));
    expect(h.jobs.read()).toMatchObject({ status: 'done', retryConverts: 0 });
    expect(engine.requests[1].qty).toBe(engine.requests[0].qty);
  });

  it.each([
    [50, 11.3],
    [6_000_000, 20_000],
  ])('at $%d a margin-refused slice whose whole need is more than the %d cash left Converts only the cash', async (usd, cash) => {
    const { h, engine, qty } = toppedUp(usd, 1, 1e9, cash);
    await h.run();
    const top = h.jobs.read()!.steps.find((step) => step.retry)?.retry?.convertAmount ?? 0;
    expect(expectedTopUp(Number(engine.requests[0].qty), qty)).toBeGreaterThan(cash);
    expect(top).toBeLessThanOrEqual(cash);
    expect(top).toBeGreaterThan(cash - 0.02);
    expect(h.jobs.read()?.topUps).toBe(1);
  });

  it.each([50, 6_000_000])('a second refusal after the top-up halts with nothing open (%d USD)', async (usd) => {
    const { h, engine } = toppedUp(usd, Number.POSITIVE_INFINITY);
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.marginLow, haltKind: 'margin', retryConverts: 0, notHedgedQty: 0, topUps: 1 });
    expect(engine.requests).toHaveLength(2);
    expect(h.jobs.read()?.slice?.index).toBe(1);
  });

  it('a margin refusal at the top-up cap halts with the cap text and converts nothing', async () => {
    const { h, engine } = toppedUp(50, 1);
    const job = h.jobs.read()!;
    job.topUps = RETRY_CONVERT_CAP;
    h.jobs.write(job);
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.convertCap, haltKind: 'margin', topUps: RETRY_CONVERT_CAP });
    expect(h.count('createCrossexConvertQuote')).toBe(0);
    expect(engine.requests).toHaveLength(1);
  });

  it('a refused reopen after a top-up gets its own retry Convert', async () => {
    const h = sliceRun(sliceVenue(filled, account({ hyperliquid: 1_000 })), { exec: 'market', sliceUsd: 3_000, leg: { qty: 1 } });
    const engine = childEngine(h, (req, index) => (index === 0 ? { refuse: marginRefusal() } : index === 1 ? hedgeRefused(req) : {}));
    await h.run();
    expect(h.count('createCrossexConvertOrder')).toBe(2);
    expect(h.jobs.read()).toMatchObject({ status: 'done', retryConverts: 1 });
    expect(engine.requests).toHaveLength(2);
  });
});

describe('slices: realize TWAP', () => {
  const twapRun = (legs: RealizeLeg[], twap: NonNullable<Job['deleverTwap']>, venue = sliceVenue()) => {
    const h = sliceRun(venue, {
      exec: 'market',
      edit: (job) => {
        Object.assign(job, newJob({ route: 'loop', steps: [], amount: 0, costUsd: 0, target: [], userId: null, kind: 'realize', exec: 'market', sliceUsd: 3_000, realize: realizeOf(...legs), twap }, job.createdAt));
      },
    });
    const at: number[] = [];
    const engine = childEngine(h, () => {
      at.push(h.clock.now());
      return {};
    });
    return { h, engine, at };
  };
  const gaps = (at: number[]) => at.slice(1).map((t, index) => t - at[index]);

  it('waits the interval between slices', async () => {
    const { h, engine, at } = twapRun([sliceLeg({ qty: 1 })], { durationSec: 180, intervalSec: 60, slices: 3 });
    await h.run();
    expect(engine.requests.map((req) => req.qty)).toEqual(['0.3333', '0.3333', '0.3334']);
    for (const gap of gaps(at)) expect(gap).toBeGreaterThanOrEqual(60_000);
    expect(h.jobs.read()).toMatchObject({ status: 'done', slice: { index: 3, count: 3 } });
  });

  it('slices each leg on its own counter and keeps the interval across legs', async () => {
    const venue = sliceVenue();
    venue.handlers.listCrossexPositions = seq({ body: [{ symbol: HL_ETH, positionQty: '-12.2', initialMargin: '2440' }, { symbol: GATE_ETH, positionQty: '-10', initialMargin: '2000' }] });
    const gate = sliceLeg({ symbol: GATE_ETH, exchange: 'GATE', pool: 'CROSSEX', qty: 3, positionQty: 10 });
    const twap = { durationSec: 300, intervalSec: 60, slices: 5, legs: [{ symbol: HL_ETH, slices: 2 }, { symbol: GATE_ETH, slices: 3 }] };
    const { h, engine, at } = twapRun([sliceLeg({ qty: 1 }), gate], twap, venue);
    await h.run();
    expect(engine.requests.map((req) => [req.a.symbol, req.qty])).toEqual([
      [HL_ETH, '0.5'],
      [HL_ETH, '0.5'],
      [GATE_ETH, '1'],
      [GATE_ETH, '1'],
      [GATE_ETH, '1'],
    ]);
    for (const gap of gaps(at)) expect(gap).toBeGreaterThanOrEqual(60_000);
    expect(h.jobs.read()).toMatchObject({ status: 'done', slice: { index: 5, count: 5 } });
  });

  it('respects the venue cap and minimum at run time', async () => {
    const capped = sliceVenue();
    capped.handlers.listCrossexRuleSymbols = seq({
      body: [{ symbol: HL_ETH, state: 'live', lotSize: '0.0001', minSize: '0.0001', tickSize: '0.1', businessType: 'FUTURE', maxMarketSize: '0.2' }],
    });
    const cap = twapRun([sliceLeg({ qty: 1 })], { durationSec: 120, intervalSec: 60, slices: 2 }, capped);
    await cap.h.run();
    expect(cap.engine.requests.map((req) => req.qty)).toEqual(['0.2', '0.2', '0.2', '0.2', '0.2']);

    const floored = sliceVenue();
    floored.handlers.listCrossexRuleSymbols = seq({
      body: [{ symbol: HL_ETH, state: 'live', lotSize: '0.0001', minSize: '0.3', tickSize: '0.1', businessType: 'FUTURE' }],
    });
    const min = twapRun([sliceLeg({ qty: 0.5 })], { durationSec: 120, intervalSec: 60, slices: 2 }, floored);
    await min.h.run();
    expect(min.engine.requests.map((req) => req.qty)).toEqual(['0.5']);
  });

  it('a one order job is held to the venue cap the start stored, which Gate rules do not carry', async () => {
    const venue = sliceVenue();
    venue.handlers.listCrossexPositions = async () => ({ body: [{ symbol: HL_ETH, positionQty: '-12.2', initialMargin: '2440', entryPrice: '3003.1', markPrice: '3000' }] });
    const h = sliceRun(venue, {
      exec: 'market',
      sliceUsd: 0,
      leg: { qty: 3 },
      edit: (job) => {
        job.slice = { ...job.slice!, capsUsd: { [HL_ETH]: 3_000 } };
      },
    });
    const engine = childEngine(h);
    await h.run();
    expect(engine.requests.map((req) => Number(req.qty))).toEqual([1, 1, 1].map((qty) => expect.closeTo(qty, 2)));
    expect(h.jobs.read()).toMatchObject({ status: 'done' });
  });

  it('a cap under one lot sends nothing and halts, never past the cap', async () => {
    const venue = sliceVenue();
    venue.handlers.listCrossexPositions = async () => ({ body: [{ symbol: HL_ETH, positionQty: '-12.2', initialMargin: '2440', entryPrice: '3003.1', markPrice: '3000' }] });
    const h = sliceRun(venue, {
      exec: 'market',
      sliceUsd: 0,
      leg: { qty: 3 },
      edit: (job) => {
        job.slice = { ...job.slice!, capsUsd: { [HL_ETH]: 0.1 } };
      },
    });
    const engine = childEngine(h);
    await h.run();
    expect(engine.requests).toHaveLength(0);
    expect(h.jobs.read()).toMatchObject({ status: 'halted' });
    expect(h.jobs.read()!.haltReason).toMatch(/^The size cap is under one lot \(\S+ ETH\)\. Nothing was sent\.$/);
  });

  it('a one order job with no stored cap sends the whole size at once', async () => {
    const venue = sliceVenue();
    venue.handlers.listCrossexPositions = async () => ({ body: [{ symbol: HL_ETH, positionQty: '-12.2', initialMargin: '2440', entryPrice: '3003.1', markPrice: '3000' }] });
    const h = sliceRun(venue, { exec: 'market', sliceUsd: 0, leg: { qty: 3 } });
    const engine = childEngine(h);
    await h.run();
    expect(engine.requests.map((req) => req.qty)).toEqual(['3']);
  });
});

describe('slices: profit check before each slice', () => {
  it('ends the leg as done once the next slice frees no cash after fees', async () => {
    let entry = '3100';
    const venue = sliceVenue();
    venue.handlers.listCrossexPositions = async () => ({ body: [{ symbol: HL_ETH, positionQty: '-12.2', initialMargin: '2440', entryPrice: entry, markPrice: '3000' }] });
    const h = sliceRun(venue, { exec: 'market', sliceUsd: 3_000, leg: { qty: 3 } });
    const engine = childEngine(h, () => {
      entry = '3002.9';
      return {};
    });
    await h.run();
    const job = h.jobs.read()!;
    expect(engine.requests).toHaveLength(1);
    expect(job).toMatchObject({ status: 'done', haltReason: null });
    expect(job.profitStops).toEqual([{ symbol: HL_ETH, exchange: 'HYPERLIQUID', base: 'ETH', side: 'SHORT', entry: 3002.9, mark: 3000, closedQty: 1, plannedQty: 3, at: expect.any(Number) }]);
  });

  it.each([300, 3_000_000])('a done reverse fallback Convert does not shrink the leg own Convert of %d USDC when the profit runs out', async (amount) => {
    let entry = '3100';
    const venue = sliceVenue(filled, account({ hyperliquid: 2 * amount, availableMargin: 1e9 }));
    venue.handlers.listCrossexPositions = async () => ({ body: [{ symbol: HL_ETH, positionQty: '-12.2', initialMargin: '2440', entryPrice: entry, markPrice: '3000' }] });
    const h = sliceRun(venue, {
      exec: 'market',
      sliceUsd: 3_000,
      leg: { qty: 3, convert: { amount, count: Math.ceil(amount / CONVERT_MAX), feeUsd: amount * 0.002 } },
      edit: (job) => {
        const own = job.steps.find((step) => step.name === 'Convert')!;
        job.steps.unshift({ ...own, from: 'CROSSEX', to: 'HYPERLIQUID', status: 'done', qty: amount / 2, doneAt: 0, retry: { reason: 'fallback', convertAmount: amount / 2 } });
        job.stepIndex = 1;
      },
    });
    childEngine(h, () => {
      entry = '3002.9';
      return {};
    });
    await h.run();
    const [check, ...quoted] = h.sent('createCrossexConvertQuote').map((arg) => Math.round(Number(arg.crossexConvertQuoteRequest.fromAmount) * 100));
    expect(check).toBe(Math.round(Math.min(amount, CONVERT_MAX) * 100));
    expect(quoted.reduce((total, cents) => total + cents, 0)).toBe(Math.round((amount / 3) * 100));
  });

  it('keeps going while each slice still frees cash', async () => {
    const venue = sliceVenue();
    venue.handlers.listCrossexPositions = async () => ({ body: [{ symbol: HL_ETH, positionQty: '-12.2', initialMargin: '2440', entryPrice: '3003.1', markPrice: '3000' }] });
    const h = sliceRun(venue, { exec: 'market', sliceUsd: 3_000, leg: { qty: 3 } });
    const engine = childEngine(h);
    await h.run();
    expect(engine.requests).toHaveLength(3);
    expect(h.jobs.read()).toMatchObject({ status: 'done', profitStops: [] });
  });
});

describe('slices: Convert quotes used up inside a slice', () => {
  it('halts not hedged and the holds still reach the halted child', async () => {
    const venue = sliceVenue(filled, account({ hyperliquid: 1_000 }));
    venue.handlers.createCrossexConvertQuote = gateError(429, 'TOO_MANY_REQUESTS', 'Too Many Requests');
    const h = sliceRun(venue, { exec: 'market', sliceUsd: 3_000, leg: { qty: 1 } });
    const engine = childEngine(h, (req, index) => (index === 0 ? hedgeRefused(req) : {}));
    await h.run();
    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', haltKind: 'not-hedged', notHedgedQty: 1 });
    expect(job.haltReason).toContain("Gate's 100 Convert quotes for today are used up.");
    expect(job.steps[job.stepIndex].name).not.toBe('Slices');
    await expect(applyFix(h.deps, job, 'unwind')).resolves.toMatchObject({ paused: true, notHedgedQty: 0 });
    expect(job.steps[job.stepIndex].name).toBe('Slices');
    expect(engine.store.getPair(engine.requests[0].id)?.mode).toBe('DONE');
  });

  it('a top-up Convert with nothing open halts with the plain quotes text, not a 0 ETH gap', async () => {
    const venue = sliceVenue(filled, account({ hyperliquid: 1_000 }));
    venue.handlers.createCrossexConvertQuote = gateError(429, 'TOO_MANY_REQUESTS', 'Too Many Requests');
    const h = sliceRun(venue, { exec: 'market', sliceUsd: 3_000, leg: { qty: 1 } });
    const engine = childEngine(h, (_req, index) => (index === 0 ? { refuse: marginRefusal() } : {}));
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.quotesUsed, notHedgedQty: 0 });
    expect(engine.requests).toHaveLength(1);
  });
});

const withHedge = (job: Job): void => {
  job.before = { buckets: [], perps: [{ symbol: GATE_ETH, exchange: 'GATE', side: 'LONG', qty: 12.2 }] };
  if (job.realize) job.realize.legs[0].hedge = 'GATE';
};

describe('TWAP Close filled that fills part', () => {
  const twapAt = (unwindFills: string[]) => {
    const h = sliceRun(sliceVenue(), { exec: 'market' });
    const leg = { venue: 'HYPERLIQUID', coin: 'ETH', lot: '0.0001', minSize: '0.0001', minNotional: '0', maxMarketSize: null, maxLimitSize: null };
    const twaps = new TwapStore(fs.mkdtempSync(path.join(tmpdir(), 'twap-fix-')), h.clock.now);
    const made = newTwapJob(
      {
        userId: null,
        deal: { a: { symbol: HL_ETH, side: 'BUY' }, b: { symbol: GATE_ETH, side: 'SELL' }, execution: 'taker', totalQty: '2', coin: 'ETH', rules: [leg, { ...leg, venue: 'GATE' }] },
        plan: { slices: 2, sliceQty: '1', lastQty: '1', intervalSec: 300, durationSec: 600, takerAfterSec: 240 },
        makerLeg: 'a',
        repegBehindBp: null,
        takerAfterSec: null,
        clientId: 'c1',
      },
      0,
    );
    const job: TwapJob = {
      ...made,
      status: 'halted',
      haltKind: 'hedge-margin',
      haltReason: 'Hyperliquid refused the hedge in slice 1',
      twap: { ...made.twap, sliceIndex: 1, nextAt: null },
    };
    twaps.write(job);
    const engine = childEngine(h, (_req, index) => (index === 0 ? { a: '1', b: '0', mode: 'HALTED', haltKind: 'hedge-margin' } : { a: unwindFills[index - 1] }));
    const fix = (at: TwapJob, action: 'market' | 'unwind') => fixTwap({ ...h.deps, jobs: twaps }, at, action);
    return { h, engine, twaps, fix };
  };
  const haltChild = async (h: ReturnType<typeof sliceRun>, twaps: TwapStore) => {
    const job = twaps.list()[0];
    const id = `${job.id}-s1-1`;
    await (h.deps as unknown as { twap: TwapRunDeps }).twap.createChild({ id, a: { symbol: HL_ETH, side: 'BUY' }, b: { symbol: GATE_ETH, side: 'SELL' }, qty: '1', execution: 'taker' } as DealRequest);
    return job;
  };

  it('stays halted on the rest when the unwind fills part, and a second hold closes the rest', async () => {
    const { h, engine, twaps, fix } = twapAt(['0.6', '0.4']);
    const job = await haltChild(h, twaps);
    const part = await fix(job, 'unwind');
    expect(part).toMatchObject({ status: 'halted', paused: false, haltKind: 'hedge-margin', notHedgedQty: 0.4 });
    expect(part.unwindTarget).toMatchObject({ symbol: HL_ETH, side: 'SELL', qty: 0.4, reduceOnly: true });
    const rest = await fix(part, 'unwind');
    expect(engine.requests.map((req) => [req.id, req.qty])).toEqual([
      [`${job.id}-s1-1`, '1'],
      [`${job.id}-f1`, '1'],
      [`${job.id}-f1-2`, '0.4'],
    ]);
    expect(rest).toMatchObject({ status: 'halted', paused: true, haltKind: null, notHedgedQty: 0, unwindTarget: null });
  });

  it('pauses when the unwind fills the whole gap', async () => {
    const { h, twaps, fix } = twapAt(['1']);
    const job = await haltChild(h, twaps);
    expect(await fix(job, 'unwind')).toMatchObject({ status: 'halted', paused: true, haltKind: null, notHedgedQty: 0 });
  });
});

describe('slices: holds on a not-hedged realize', () => {
  const gapRun = (script: (req: DealRequest, index: number) => ChildOutcome = (req, index) => (index === 0 ? hedgeRefused(req) : {})) => {
    const h = sliceRun(sliceVenue(filled, account({ hyperliquid: 1_000 })), { exec: 'market', sliceUsd: 3_000, leg: { qty: 1 }, edit: withHedge });
    const engine = childEngine(h, script);
    refuseReopens(h, engine, () => true);
    return { h, engine };
  };

  it('unwind closes the not-hedged qty on the other perp, reduce-only, at market', async () => {
    const { h, engine } = gapRun();
    await h.run();
    expect(h.jobs.read()?.unwindTarget).toEqual({ symbol: GATE_ETH, exchange: 'GATE', side: 'SELL', qty: 1, reduceOnly: true });
    const job = await applyFix(h.deps, h.jobs.read()!, 'unwind');
    expect(engine.requests[1]).toMatchObject({ a: { symbol: GATE_ETH, side: 'SELL', reduceOnly: true }, b: null, qty: '1' });
    expect(engine.store.getPair(engine.requests[0].id)?.mode).toBe('DONE');
    expect(job).toMatchObject({ paused: true, notHedgedQty: 0, follow: null, unwindTarget: null, haltKind: null });
  });

  it('a part-filled unwind keeps the rest not hedged with the holds, and the next unwind sends the rest', async () => {
    const { h, engine } = gapRun((req, index) => (index === 0 ? hedgeRefused(req) : index === 1 ? { a: '0.4' } : {}));
    await h.run();
    const part = await applyFix(h.deps, h.jobs.read()!, 'unwind');
    expect(part).toMatchObject({ status: 'halted', notHedgedQty: 0.6, follow: { qty: 0.6 }, unwindTarget: { symbol: GATE_ETH, qty: 0.6 } });
    const rest = await applyFix(h.deps, part, 'unwind');
    expect(engine.requests[2]).toMatchObject({ a: { symbol: GATE_ETH, side: 'SELL', reduceOnly: true }, qty: '0.6' });
    expect(rest).toMatchObject({ paused: true, notHedgedQty: 0 });
  });

  it.each(['market', 'limit'] as const)('%s with no halted child sends a one-leg order on the follow', async (action) => {
    const { h, engine } = gapRun((req, index) => (index === 0 ? hedgeRefused(req) : index === 1 ? { a: '0.4' } : {}));
    await h.run();
    const part = await applyFix(h.deps, h.jobs.read()!, 'unwind');
    const job = await applyFix(h.deps, part, action);
    expect(engine.requests[2]).toMatchObject({ a: { symbol: HL_ETH, side: 'SELL' }, b: null, qty: '0.6' });
    expect(job).toMatchObject({ status: 'running', notHedgedQty: 0, follow: null });
  });

  it('a hold wait that times out halts the stuck STOPPING child again', async () => {
    const { h, engine } = gapRun();
    await h.run();
    Object.assign(h.deps, { sleep: h.clock.sleep });
    await expect(applyFix(h.deps, h.jobs.read()!, 'market')).rejects.toThrow(FIX_UNCONFIRMED);
    expect(engine.store.getPair(engine.requests[0].id)?.mode).toBe('HALTED');
  });

  const haltedButRunning = async () => {
    const { h, engine } = gapRun();
    await h.run();
    const job = h.jobs.read()!;
    Object.assign(job, { status: 'running', haltKind: null, haltReason: null, notHedgedQty: 0, follow: null, unwindTarget: null });
    return { h, engine, job };
  };

  it('a sleep keeps the halted child and its not-hedged state, and unwind works after', async () => {
    const { h, engine, job } = await haltedButRunning();
    job.deleverTwap = { durationSec: 120, intervalSec: 60, slices: 2 };
    h.jobs.write(job);
    const slept = sleepHaltTwap((h.deps as unknown as { twap: TwapRunDeps }).twap, job, { fromMs: h.clock.now(), toMs: h.clock.now() + 60_000 });
    expect(engine.store.getPair(engine.requests[0].id)?.mode).toBe('HALTED');
    expect(slept).toMatchObject({ status: 'halted', haltKind: 'sleep', notHedgedQty: 1, follow: { symbol: HL_ETH, qty: 1 } });
    const fixed = await applyFix(h.deps, slept, 'unwind');
    expect(engine.requests[1]).toMatchObject({ a: { symbol: GATE_ETH, side: 'SELL', reduceOnly: true }, qty: '1' });
    expect(fixed).toMatchObject({ paused: true, notHedgedQty: 0 });
  });

  it('a restart keeps the halted child and its not-hedged state', async () => {
    const { h, engine, job } = await haltedButRunning();
    h.jobs.write(job);
    await cancelRestingLead(h.deps, job);
    expect(engine.store.getPair(engine.requests[0].id)?.mode).toBe('HALTED');
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'restart', notHedgedQty: 1, unwindTarget: { symbol: GATE_ETH, qty: 1 } });
  });
});

describe('slices: Convert quote probe', () => {
  const network = (() => {
    try {
      networkError();
    } catch (err) {
      return err;
    }
  })();
  const probeRun = async (failures: number) => {
    const h = sliceRun(sliceVenue(), { exec: 'market', sliceUsd: 3_000, leg: { qty: 1, convert: { amount: 500, count: 1, feeUsd: 1 } } });
    const engine = childEngine(h, (_req, index) => (index < failures ? { refuse: network } : {}));
    await h.run();
    return { h, engine };
  };

  it('asks for one check quote before the first close, none on the retries of a failed first slice, and one for the Convert it sends', async () => {
    const clean = await probeRun(0);
    const { h, engine } = await probeRun(4);
    expect(engine.requests.length).toBe(5);
    expect(clean.h.count('createCrossexConvertQuote')).toBe(2);
    expect(h.count('createCrossexConvertQuote')).toBe(2);
    expect(h.count('createCrossexConvertOrder')).toBe(1);
    expect(h.jobs.read()).toMatchObject({ status: 'done' });
  });
});

describe('slices: a profit stop trims the leg Convert', () => {
  const stopRun = (entryAtStart: string, amount: number) => {
    let entry = entryAtStart;
    const venue = sliceVenue();
    venue.handlers.listCrossexPositions = async () => ({ body: [{ symbol: HL_ETH, positionQty: '-12.2', initialMargin: '2440', entryPrice: entry, markPrice: '3000' }] });
    const h = sliceRun(venue, { exec: 'market', sliceUsd: 3_000, leg: { qty: 3, convert: { amount, count: 1, feeUsd: amount * 0.002 } } });
    childEngine(h, () => {
      entry = '3002.9';
      return {};
    });
    return h;
  };
  const converts = (job: Job) => job.steps.filter((step) => step.name.startsWith('Convert'));

  it.each([50, 6_000_000])('cuts the Convert to the closed share (%d USD)', async (amount) => {
    const h = stopRun('3100', amount * 3);
    await h.run();
    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', haltReason: null });
    expect(job.profitStops).toHaveLength(1);
    const planned = converts(job).reduce((total, step) => total + Math.round((step.planned ?? 0) * 100), 0) / 100;
    expect(planned).toBe(amount);
    for (const step of converts(job)) expect(step.planned ?? 0).toBeLessThanOrEqual(CONVERT_MAX);
  });

  it('drops the Convert when the closed share is under $11, and ends done', async () => {
    const h = stopRun('3000', 3_000);
    await h.run();
    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'done', haltReason: null, profitStops: [{ closedQty: 0, plannedQty: 3 }] });
    expect(converts(job)).toHaveLength(0);
    expect(h.count('createCrossexConvertOrder')).toBe(0);
  });
});

describe('slices: profit check after a Limit close fell back to market', () => {
  const limitRun = (kind: 'maker' | 'taker') => {
    const venue = sliceVenue();
    venue.handlers.listCrossexPositions = async () => ({ body: [{ symbol: HL_ETH, positionQty: '-12.2', initialMargin: '2440', entryPrice: '3002.5', markPrice: '3000' }] });
    const h = sliceRun(venue, { exec: 'maker', sliceUsd: 3_000, leg: { qty: 3 } });
    const engine = childEngine(h, () => ({ kind }));
    return { h, engine };
  };

  it('keeps going at the maker fee while the close rests as a maker', async () => {
    const { h, engine } = limitRun('maker');
    await h.run();
    expect(engine.requests).toHaveLength(3);
    expect(h.jobs.read()?.profitStops).toEqual([]);
  });

  it('stops at the taker fee once the close fell back to market', async () => {
    const { h, engine } = limitRun('taker');
    await h.run();
    expect(engine.requests).toHaveLength(1);
    expect(h.jobs.read()).toMatchObject({ status: 'done', profitStops: [{ closedQty: 1, plannedQty: 3 }] });
  });
});

describe('Realize: a halt holds the hedge, and Resume reads both legs', () => {
  const HELD = Number.MAX_SAFE_INTEGER;
  const noBorrow = () => {
    const body = account({ hyperliquid: 1_000, availableMargin: 1e9 });
    body.body.assets[0] = { ...body.body.assets[0], liability: '0' } as (typeof body.body.assets)[number];
    return body;
  };
  const pairRun = (accountBody = noBorrow(), opts: { hedged?: boolean; poorQuote?: boolean } = {}) => {
    const rows = { leg: -65, hedge: 66 };
    const venue = sliceVenue(filled, accountBody);
    if (opts.poorQuote) venue.handlers.createCrossexConvertQuote = quotesAt((from) => from * 0.99);
    venue.handlers.listCrossexPositions = async () => ({
      body: [
        { symbol: HL_ETH, positionQty: String(rows.leg), initialMargin: '2440', entryPrice: '3100', markPrice: '3000' },
        { symbol: GATE_ETH, positionQty: String(rows.hedge), initialMargin: '2440', entryPrice: '2900', markPrice: '3000' },
      ],
    });
    const h = sliceRun(venue, {
      exec: 'market',
      sliceUsd: 3_000,
      edit: (job) => {
        if (opts.hedged === false) return;
        job.before = { buckets: [], perps: [{ symbol: GATE_ETH, exchange: 'GATE', side: 'LONG', qty: 66 }] };
        if (job.realize) job.realize.legs[0].hedge = 'GATE';
      },
    });
    const engine = childEngine(h, (req, index) => (index === 0 ? hedgeRefused(req) : {}));
    const child = () => engine.store.getPair(engine.requests[0].id) as PairRow;
    return { h, engine, rows, child };
  };

  it('holds the hedge of the halted slice and names a missing borrow', async () => {
    const { h, child } = pairRun();
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'margin', haltReason: `${REOPEN_HALT.noBorrow('HYPERLIQUID')} The Hyperliquid short is 1 ETH smaller than the Gate long. Or close 1 ETH of the Gate long in Positions.`, notHedgedQty: 1 });
    expect(REOPEN_HALT.noBorrow('HYPERLIQUID')).toBe('Not enough margin. USDT · CrossEx has no debt for a Convert to repay. Add margin, then Resume.');
    expect(child()).toMatchObject({ mode: 'HALTED', hedgeNotBefore: HELD });
  });

  it('a poor retry Convert quote halts with its own text and holds the hedge', async () => {
    const { h, engine, child } = pairRun(account({ hyperliquid: 1_000 }), { poorQuote: true });
    await h.run();
    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.poorQuoteLegOpen(job.realize!.legs[0], 1) });
    expect(job.haltReason).toBe(
      'Convert quote was more than 0.3% under the Gate spot price. The Hyperliquid short is 1 ETH smaller than the Gate long. Resume to try again, or close 1 ETH of the Gate long in Positions.',
    );
    expect(h.count('createCrossexConvertOrder')).toBe(0);
    expect(engine.requests).toHaveLength(1);
    expect(child()).toMatchObject({ mode: 'HALTED', hedgeNotBefore: HELD });
  });

  it('Resume reopens only what the trader did not close by hand on the other perp', async () => {
    const { h, engine, rows } = pairRun();
    await h.run();
    rows.hedge = 65.6;
    await h.resume();
    const reopen = engine.requests[1];
    expect(reopen).toMatchObject({ a: { symbol: HL_ETH, side: 'SELL' }, b: null, qty: '0.6' });
    const job = h.jobs.read()!;
    expect(job.realize?.legs[0].shrunkQty).toBeCloseTo(0.4, 8);
    expect(job.status).toBe('done');
  });

  it('Resume with nothing moved hands the hedge back to the engine', async () => {
    const { h, engine, child } = pairRun();
    await h.run();
    await h.resume();
    expect(engine.modes[0]).toBe(`${child().id}:STOPPING`);
    expect(engine.requests[1]?.b).not.toBeNull();
    expect(child().hedgeNotBefore).toBe(0);
  });

  it('Resume halts and says what moved when the Realize perp changed size', async () => {
    const { h, engine, rows } = pairRun();
    await h.run();
    rows.leg = -64.5;
    await h.resume();
    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.sizeChanged(job.realize!.legs[0], 64.5, 65) });
    expect(engine.requests).toHaveLength(1);
  });

  it('Resume halts and says what moved when the other perp grew', async () => {
    const { h, engine, rows } = pairRun();
    await h.run();
    rows.hedge = 67;
    await h.resume();
    const job = h.jobs.read()!;
    expect(job.haltReason).toBe(REOPEN_HALT.hedgeChanged(job.realize!.legs[0], { exchange: 'GATE', side: 'LONG' }, 67, 66));
    expect(engine.requests).toHaveLength(1);
  });

  it('a perp with no hedge says smaller than before, and unwind finishes with no close', async () => {
    const { h, engine } = pairRun(noBorrow(), { hedged: false });
    await h.run();
    const halted = h.jobs.read()!;
    expect(bannerFor(halted)).toBe('Rebalance stopped. Hyperliquid short is 1 ETH smaller than before.');
    const job = await applyFix(h.deps, halted, 'unwind');
    expect(job).toMatchObject({ status: 'halted', paused: true, notHedgedQty: 0 });
    expect(engine.requests).toHaveLength(1);
  });
});

describe('Realize: one fee rule for the profit stop', () => {
  const run = (leg: Partial<RealizeLeg>) => {
    const venue = sliceVenue();
    venue.handlers.listCrossexPositions = async () => ({ body: [{ symbol: HL_ETH, positionQty: '-12.2', initialMargin: '2440', entryPrice: '3002.5', markPrice: '3000' }] });
    const h = sliceRun(venue, { exec: 'maker', sliceUsd: 3_000, leg: { qty: 3, ...leg } });
    return { h, engine: childEngine(h, () => ({ kind: 'maker' })) };
  };

  it('stops where the plan does: 2 x the saved taker rate', async () => {
    const { h, engine } = run({ takerRate: 0.0005 });
    await h.run();
    expect(engine.requests).toHaveLength(0);
    expect(h.jobs.read()).toMatchObject({ status: 'done', profitStops: [{ closedQty: 0, plannedQty: 3 }] });
  });

  it('a job saved without fee rates keeps the flat maker rule', async () => {
    const { h, engine } = run({});
    await h.run();
    expect(engine.requests).toHaveLength(3);
    expect(h.jobs.read()).toMatchObject({ status: 'done', profitStops: [] });
  });
});

describe('Realize: the limit reopen rests as maker', () => {
  const stopped = (usd: number, maker: Job['maker'] = null) => {
    const body = account({ hyperliquid: 1_000 });
    body.body.assets[0] = { ...body.body.assets[0], liability: '0' } as (typeof body.body.assets)[number];
    const qty = Math.round((2 * usd) / 3000);
    const h = sliceRun(sliceVenue(filled, body), { exec: 'market', sliceUsd: usd, leg: { qty, positionQty: qty + 10 }, edit: (job) => void (job.maker = maker) });
    const engine = childEngine(h, (req, index) => (index === 0 ? hedgeRefused(req) : {}));
    return { h, engine };
  };

  it.each([5_000, 6_000_000])('at %d USD, the limit hold sends the gap post-only at the touch, capped at 0.25% after the taker time', async (usd) => {
    const { h, engine } = stopped(usd);
    await h.run();
    const gap = Number(engine.requests[0].qty);
    const job = await applyFix(h.deps, h.jobs.read()!, 'limit');
    expect(engine.requests[1]).toMatchObject({
      a: { symbol: HL_ETH, side: 'SELL' },
      b: null,
      qty: String(gap),
      execution: 'maker',
      pricePolicy: 'touch',
      clipBandPct: 0.25,
      timeoutSec: 300,
      repegBehindBp: 5,
    });
    expect(engine.requests[1].price).toBeUndefined();
    expect(engine.store.getPair(engine.requests[0].id)?.mode).toBe('DONE');
    expect(job).toMatchObject({ status: 'running', notHedgedQty: 0 });
  });

  it.each([5_000, 6_000_000])('at %d USD, the market hold stays taker', async (usd) => {
    const { h, engine } = stopped(usd);
    await h.run();
    await applyFix(h.deps, h.jobs.read()!, 'market');
    expect(engine.requests.slice(1).some((req) => req.execution === 'maker')).toBe(false);
    expect(engine.modes[0]).toBe(`${engine.requests[0].id}:STOPPING`);
  });

  it('the limit hold uses the re-peg and taker time the job was started with', async () => {
    const { h, engine } = stopped(5_000, { takerAfterSec: 120, repegBehindBp: 10 });
    await h.run();
    await applyFix(h.deps, h.jobs.read()!, 'limit');
    expect(engine.requests[1]).toMatchObject({ execution: 'maker', timeoutSec: 120, repegBehindBp: 10, clipBandPct: 0.25 });
  });

  it.each([
    ['never', { takerAfterSec: null, repegBehindBp: 10 as const }],
    ['2,304 s', { takerAfterSec: 2_304, repegBehindBp: 10 as const }],
  ])('a job that goes taker after %s still has the limit hold go taker by 300 s, inside the press wait', async (_label, maker) => {
    const { h, engine } = stopped(5_000, maker);
    await h.run();
    await applyFix(h.deps, h.jobs.read()!, 'limit');
    expect(engine.requests[1]).toMatchObject({ execution: 'maker', timeoutSec: 300, repegBehindBp: 10 });
  });
});

describe('Realize cost when the fix button finishes the reopen', () => {
  it('a close at 3,000 reopened from the limit hold at 3,100, after the price moved, counts the 100 a coin as a gain, and later slices add nothing', async () => {
    const body = account({ hyperliquid: 1_000 });
    body.body.assets[0] = { ...body.body.assets[0], liability: '0' } as (typeof body.body.assets)[number];
    const h = sliceRun(sliceVenue(filled, body), { exec: 'market', sliceUsd: 5_000, leg: { qty: 4, positionQty: 14 } });
    const engine = childEngine(h, (req, index) => (index === 0 ? { ...hedgeRefused(req), priceA: '3000' } : { priceA: '3100', priceB: '3100' }));
    await h.run();
    const gap = Number(engine.requests[0].qty);
    await applyFix(h.deps, h.jobs.read()!, 'limit');
    expect(engine.requests[1]).toMatchObject({ a: { side: 'SELL' }, b: null, qty: String(gap) });
    await h.resume();
    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(engine.requests.length).toBeGreaterThan(2);
    expect(job.priceCostUsd).toBeCloseTo(-100 * gap, 6);
    expect(job.totalCostUsd).toBeCloseTo(-100 * gap, 2);
  });

  it('a close kept smaller in slice 1 is not matched against the slice 2 reopen', async () => {
    const body = account({ hyperliquid: 100_000, availableMargin: 1e9 });
    body.body.assets[0] = { ...body.body.assets[0], liability: '0' } as (typeof body.body.assets)[number];
    const h = sliceRun(sliceVenue(filled, body), { exec: 'market', sliceUsd: 5_000, leg: { qty: 4, positionQty: 14 } });
    const price = (index: number): ChildOutcome => (index === 2 ? { priceA: '3040' } : { priceA: '3040', priceB: '3040' });
    const engine = childEngine(h, (req, index) => (index === 0 ? { ...hedgeRefused(req), priceA: '2900' } : index === 1 ? { ...hedgeRefused(req), priceA: '3000' } : price(index)));
    await h.run();
    expect(await applyFix(h.deps, h.jobs.read()!, 'unwind')).toMatchObject({ status: 'halted', paused: true, notHedgedQty: 0 });
    h.jobs.write({ ...h.jobs.read()!, paused: false });
    await h.resume();
    const gap = Number(engine.requests[1].qty);
    await applyFix(h.deps, h.jobs.read()!, 'limit');
    expect(engine.requests[2]).toMatchObject({ a: { side: 'SELL' }, b: null, qty: String(gap) });
    await h.resume();
    const job = h.jobs.read()!;
    expect(job.status).toBe('done');
    expect(job.priceCostUsd).toBeCloseTo(-40 * gap, 6);
  });
});

describe('realize margin Convert at slice 1', () => {
  type Body = ReturnType<typeof account>;
  const withDebt = (body: Body, usdt: string, usdc: string): Body => {
    body.body.assets[0] = { ...body.body.assets[0], liability: usdt, borrowingInitialMargin: String(Number(usdt) * 0.2) } as (typeof body.body.assets)[number];
    body.body.assets[2] = { ...body.body.assets[2], liability: usdc, borrowingInitialMargin: String(Number(usdc) * 0.2) } as (typeof body.body.assets)[number];
    return body;
  };
  const MARK = 3_000;
  const PER_COIN = 200;
  const CLOSE_FEE = MARK * 0.0005;
  const lots = (qty: number): number => Number((Math.floor(qty / 0.0001 + 1e-9) * 0.0001).toFixed(4));
  const reserveAt = (qty: number, held: number, naked = true, nakedSec = GAP_CONVERT_SEC): number =>
    sliceReserveUsd({
      qty,
      price: MARK,
      marginPerCoin: PER_COIN,
      impactUsd: impactOf(BOOK, 'SELL', MARK, qty)?.usd ?? 0,
      seconds: DRIFT_DEFAULT_SEC,
      exposureUsd: exposureUsdOf({ legImUsd: held * PER_COIN, hedgeImUsd: 0, notionalUsd: held * MARK, debtRate: 0.2 }),
      nakedUsd: naked ? qty * MARK : 0,
      nakedSec,
    });
  interface GateRun {
    usd: number;
    first: 'gap' | 'before' | null;
    free: (q1: number) => number;
    cash: number;
    ratio?: number;
    slices?: number;
    refuseReopen?: boolean;
    closeFill?: (qty: number, index: number) => number;
    tooSmall?: number;
    drainPairs?: boolean;
    noDebtRow?: boolean;
    whole?: boolean;
    firstQty?: number;
    maxMarket?: number;
    beforeAmount?: number;
    cashPerCoin?: number;
    perCoin?: number;
    book?: { mb: number; im: number; hedgeIm: number; debt: number };
    convertAmount?: number;
    failSend?: number;
    strictCash?: boolean;
    reopenError?: Error;
    hedgeLot?: string;
    rejectReopen?: { label: string; price?: number; drain?: number };
    accountEdit?: (body: Body) => Body;
    exec?: 'maker' | 'market';
    closeOut?: (filled: number, index: number) => ChildOutcome;
    maker?: Job['maker'];
    reopenFill?: (size: number) => number;
    readFailsAfterReopen?: boolean;
    twap?: number;
  }
  const gateRun = (o: GateRun) => {
    const qty = lots(o.usd / MARK);
    const q1 = o.whole ? qty : (o.firstQty ?? lots(qty * 0.3));
    const position = o.whole ? qty : Number((2 * qty).toFixed(4));
    const perCoin = o.perCoin ?? PER_COIN;
    const gate = { free: o.free(q1), cash: o.cash, debt: o.book?.debt ?? 1e9, closed: 0, mb: o.book?.mb ?? 0, im: o.book?.im ?? 0, price: 1, hedge: o.whole ? qty : Number((2 * qty).toFixed(4)), reads: 0 };
    let sendFails = o.failSend ?? 0;
    let readFails = false;
    let rejectReopen = o.rejectReopen;
    const freeNow = (): number => (o.book ? gate.mb - gate.im : gate.free);
    const events: string[] = [];
    let lastQuote = 0;
    let quoteFails = 0;
    let failKind: 'limit' | 'poor' | 'transient' | 'timeout' | 'unreachable' | 'broken' = 'limit';
    const venue = sliceVenue();
    if (o.maxMarket || o.hedgeLot) {
      venue.handlers.listCrossexRuleSymbols = seq({
        body: [HL_ETH, GATE_ETH].map((symbol) => ({ symbol, state: 'live', lotSize: symbol === GATE_ETH && o.hedgeLot ? o.hedgeLot : '0.0001', minSize: '0.0001', tickSize: '0.1', businessType: 'FUTURE', ...(o.maxMarket ? { maxMarketSize: String(o.maxMarket) } : {}) })),
      });
    }
    venue.handlers.getCrossexAccount = (async () => {
      if (readFails) throw Object.assign(new Error('connect ETIMEDOUT 1.2.3.4:443'), { code: 'ETIMEDOUT' });
      const margins = o.book ? { marginBalance: gate.mb, initialMargin: gate.im } : o.ratio ? { marginBalance: o.ratio * 1e6, initialMargin: 1e6 } : {};
      const body = account({ usdt: -gate.debt, hyperliquid: gate.cash, hyperliquidEquity: gate.cash + (position - gate.closed) * 400, availableMargin: freeNow(), ...margins });
      const out = o.noDebtRow ? body : withDebt(body, String(gate.debt), '0');
      return o.accountEdit ? o.accountEdit(out) : out;
    }) as typeof venue.handlers.getCrossexAccount;
    venue.handlers.listCrossexPositions = (async () => {
      const left = Number((position - gate.closed).toFixed(4));
      const lead = left > 0 ? [{ symbol: HL_ETH, positionQty: String(-left), initialMargin: String(left * perCoin * gate.price), entryPrice: String(MARK + 400), markPrice: String(MARK * gate.price) }] : [];
      gate.reads += 1;
      if (gate.reads > 400) gate.hedge = 0;
      const hedge = o.book ? [{ symbol: GATE_ETH, positionQty: String(qty), initialMargin: String(o.book.hedgeIm), entryPrice: String(MARK), markPrice: String(MARK) }] : o.hedgeLot ? [{ symbol: GATE_ETH, positionQty: String(gate.hedge), initialMargin: '0', entryPrice: String(MARK), markPrice: String(MARK) }] : [];
      return { body: [...lead, ...hedge] };
    }) as typeof venue.handlers.listCrossexPositions;
    const quote = venue.handlers.createCrossexConvertQuote as (arg: RequestOf<'createCrossexConvertQuote'>) => Promise<{ body: { toAmount: string } }>;
    venue.handlers.createCrossexConvertQuote = (async (arg: RequestOf<'createCrossexConvertQuote'>) => {
      if (quoteFails > 0) {
        quoteFails -= 1;
        if (failKind === 'poor') {
          events.push('quote poor');
          const quoted = await quote(arg);
          return { ...quoted, body: { ...quoted.body, toAmount: String(Number(quoted.body.toAmount) * 0.99) } };
        }
        events.push('quote refused');
        if (failKind === 'broken') throw new Error('unexpected quote body');
        if (failKind === 'timeout') throw Object.assign(new Error('timeout of 10000ms exceeded'), { code: 'ECONNABORTED' });
        if (failKind === 'unreachable') throw Object.assign(new Error('connect ECONNREFUSED 1.2.3.4:443'), { code: 'ECONNREFUSED' });
        return failKind === 'limit' ? gateError(429, 'TOO_MANY_REQUESTS', 'Too Many Requests')() : gateError(503, 'SERVER_ERROR', 'Service Unavailable')();
      }
      lastQuote = Number(arg.crossexConvertQuoteRequest.fromAmount);
      events.push(`quote ${lastQuote}`);
      return quote(arg);
    }) as typeof venue.handlers.createCrossexConvertQuote;
    const order = venue.handlers.createCrossexConvertOrder as (...args: unknown[]) => Promise<unknown>;
    venue.handlers.createCrossexConvertOrder = (async (...args: unknown[]) => {
      if (o.strictCash && lastQuote > gate.cash + 1e-9) {
        events.push(`convert refused ${lastQuote}`);
        return gateError(400, 'BALANCE_NOT_ENOUGH', 'Balance not enough')();
      }
      if (o.book) {
        gate.im -= lastQuote * 0.998 * 0.2;
        gate.mb -= lastQuote * 0.0023;
      } else gate.free += lastQuote * LIFT;
      gate.cash -= lastQuote;
      gate.debt -= lastQuote * 0.998;
      return order(...args);
    }) as typeof venue.handlers.createCrossexConvertOrder;
    const before = o.beforeAmount ?? 500;
    const margin = o.first === 'gap' ? { at: 'gap' as const, amount: 0, firstQty: q1 } : o.first === 'before' ? { at: 'before' as const, amount: before, firstQty: q1 } : null;
    const h = sliceRun(venue, {
      exec: o.exec ?? 'market',
      sliceUsd: o.usd / (o.slices ?? 10),
      leg: { qty, positionQty: position, convert: o.first === 'before' || o.convertAmount !== undefined ? { amount: o.convertAmount ?? before, count: 1, feeUsd: 1 } : null, ...(margin ? { margin } : {}) },
      book: () => bookAt(2999.9 * gate.price, 3000.1 * gate.price),
      ...(o.hedgeLot ? { edit: (job: Job) => void (job.before = { buckets: [], perps: [{ symbol: GATE_ETH, exchange: 'GATE', side: 'LONG', qty: gate.hedge }] }) } : {}),
      ...(o.maker ? { edit: (job: Job) => void (job.maker = o.maker) } : {}),
      ...(o.twap ? { edit: (job: Job) => void (job.deleverTwap = { durationSec: o.twap! * 60, intervalSec: 60, slices: o.twap! }) } : {}),
    });
    let closes = 0;
    const engine = childEngine(h, (req) => {
      const size = Number(req.qty);
      if (o.maxMarket && size > o.maxMarket) {
        events.push(`too big ${req.qty}`);
        return { refuse: new CoreError(`Size ${req.qty} is above ${HL_ETH}'s largest market order (${o.maxMarket}). Lower the size.`) };
      }
      if (req.b === null && req.a.reduceOnly) {
        if (closes === 1 && sendFails > 0) {
          sendFails -= 1;
          events.push('send failed');
          return { refuse: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) };
        }
        if (closes === o.tooSmall) {
          closes += 1;
          events.push(`too small ${req.qty}`);
          return { a: '0', reason: 'rejected:TRADE_ORDER_QUANTITY_MIN_ERROR' };
        }
        const filledQty = o.closeFill ? o.closeFill(size, closes) : size;
        closes += 1;
        events.push(`close ${req.qty}`);
        const out = o.closeOut?.(filledQty, closes - 1) ?? {};
        if (o.book) {
          gate.im -= filledQty * perCoin;
          gate.mb -= filledQty * CLOSE_FEE;
        } else gate.free += filledQty * (perCoin - CLOSE_FEE);
        gate.cash += filledQty * (o.cashPerCoin ?? 400);
        gate.closed = Number((gate.closed + filledQty).toFixed(4));
        return { a: String(filledQty), ...out };
      }
      if (req.b === null) {
        events.push(`reopen ${req.qty}`);
        if (o.reopenError) return { refuse: o.reopenError };
        if (rejectReopen) {
          const { label, price, drain } = rejectReopen;
          rejectReopen = undefined;
          if (price) gate.price = price;
          if (drain) gate.free -= drain;
          events.push('reopen rejected');
          return { a: '0', reason: `rejected:${label}` };
        }
        if (o.reopenFill) {
          const got = o.reopenFill(size);
          gate.free -= got * perCoin * gate.price;
          gate.closed = Number((gate.closed - got).toFixed(4));
          readFails = o.readFailsAfterReopen === true;
          return { a: String(got) };
        }
        if (o.refuseReopen || size * perCoin * gate.price * 1.05 + size * MARK * 0.001 > freeNow() + 1e-9) return { refuse: marginRefusal() };
        if (o.book) gate.im += size * perCoin * gate.price;
        else gate.free -= size * perCoin * gate.price;
        gate.closed = Number((gate.closed - size).toFixed(4));
        return {};
      }
      events.push(`pair ${req.qty}`);
      if (0.05 * size * perCoin + 0.002 * size * MARK > freeNow() + 1e-9) return { refuse: marginRefusal() };
      if (o.book) gate.mb -= size * MARK * 0.001;
      else gate.free = o.drainPairs ? 0 : gate.free - size * MARK * 0.001;
      return {};
    });
    return {
      h,
      engine,
      events,
      gate,
      qty,
      q1,
      failQuotes: (n: number, kind: 'limit' | 'poor' | 'transient' | 'timeout' | 'unreachable' | 'broken' = 'limit') => {
        quoteFails = n;
        failKind = kind;
      },
    };
  };
  const shortFree = (q1: number): number => -50 * q1;
  const gapConvertHeld = (q1: number, held: number, nakedSec = GAP_CONVERT_SEC): number => Math.max(11, ceilCents((q1 * PER_COIN + reserveAt(q1, held, true, nakedSec) - (shortFree(q1) + q1 * (PER_COIN - CLOSE_FEE))) / LIFT));
  const gapConvert = (q1: number, qty: number): number => gapConvertHeld(q1, Number((2 * qty).toFixed(4)) - q1);
  const qty0 = (usd: number): number => lots(usd / MARK);
  const retryWhole = (q1: number, qty: number): number => {
    const need = q1 * PER_COIN + reserveAt(q1, Number((2 * qty).toFixed(4)) - q1);
    return Math.max(11, ceilCents(Math.max(11, ceilCents(need / LIFT)) * 1.05));
  };
  const retryAmounts =(job: Job): number[] => [...new Set(job.steps.filter((step) => step.retry?.reason === 'margin').map((step) => step.retry))].map((retry) => retry?.convertAmount ?? 0);

  const roomy = (usd: number): number => 9 + 0.05 * usd;
  const quotesBefore = (events: string[], stop: string): number[] =>
    events.slice(0, events.findIndex((event) => event.startsWith(stop))).filter((event) => event.startsWith('quote ')).map((event) => Number(event.slice(6)));

  // Golden runs, recorded before the slices moved out of runJob: the run
  // through the slice 1 gap must send, save and halt exactly as it did.
  describe('golden: the slice 1 gap path', () => {
    const goldenGap = async (o: GateRun) => {
      const run = gateRun(o);
      await run.h.run();
      return { events: run.events, requests: run.engine.requests, halts: run.h.onHalt.mock.calls.length, job: run.h.jobs.read() };
    };

    it.each([50, 100_000, 6_000_000])('a gap close, Convert and reopen at $%d', async (usd) => {
      expect(await goldenGap({ usd, first: 'gap', free: shortFree, cash: roomy(usd) })).toMatchSnapshot();
    });

    it.each([50, 6_000_000])('a refused reopen after the gap Convert at $%d', async (usd) => {
      expect(await goldenGap({ usd, first: 'gap', free: shortFree, cash: roomy(usd), refuseReopen: true })).toMatchSnapshot();
    });

    it('an extra close past 2x the first slice halts, and Resume closes it', async () => {
      const ref: { gate?: { cash: number } } = {};
      const o: GateRun = { usd: 50, first: 'gap', free: shortFree, cash: roomy(50), closeOut: (_filled, index) => {
        if (index === 0) ref.gate!.cash = 6;
        return {};
      } };
      const run = gateRun(o);
      ref.gate = run.gate;
      await run.h.run();
      await run.h.resume();
      expect({ events: run.events, requests: run.engine.requests, job: run.h.jobs.read() }).toMatchSnapshot();
    });

    it.each([50, 6_000_000])('a planned Convert before slice 1 at $%d', async (usd) => {
      expect(await goldenGap({ usd, first: 'before', free: (q1) => q1 * 100, cash: roomy(usd) })).toMatchSnapshot();
    });

    it('a maker TWAP slice 1 gap', async () => {
      expect(await goldenGap({ usd: 100_000, first: 'gap', free: shortFree, cash: roomy(100_000), exec: 'maker', twap: 3 })).toMatchSnapshot();
    });
  });

  it('a slice 1 close that reopens after the Convert, while the mid moves, has no price cost when every fill is at one price', async () => {
    const runAt = async (move: number) => {
      const ref: { gate?: { price: number } } = {};
      const run = gateRun({ usd: 100_000, first: 'gap', free: shortFree, cash: roomy(100_000), closeOut: (_filled, index) => {
        if (index === 0) ref.gate!.price = move;
        return {};
      } });
      ref.gate = run.gate;
      await run.h.run();
      return { events: run.events, job: run.h.jobs.read()! };
    };
    const moved = await runAt(1.002);
    expect(moved.events.slice(0, 2)).toEqual([expect.stringMatching(/^close /), expect.stringMatching(/^quote /)]);
    expect(moved.job.status).toBe('done');
    expect(moved.job.priceCostUsd).toBeCloseTo(0, 6);
  });

  it.each([
    [50, 6, 0.0126],
    [6_000_000, -180_000, 1686.3279],
  ])('at $%d with %d USDC of cash after the slice 1 close, the extra close past 2x the planned slice 1 is not sent; the leg halts with the gap and the size to close, and Resume closes it', async (usd, cashAfter, total) => {
    const ref: { gate?: { cash: number } } = {};
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), closeOut: (_filled, index) => {
      if (index === 0) ref.gate!.cash = cashAfter;
      return {};
    } });
    ref.gate = run.gate;
    await run.h.run();
    const halted = run.h.jobs.read()!;
    const more = REOPEN_HALT.gapMore(halted.realize!.legs[0], 2 * run.q1, total, run.q1);
    expect(run.events).toEqual([`close ${run.q1}`, `reopen ${run.q1}`]);
    expect(halted).toMatchObject({ status: 'halted', haltKind: 'margin', notHedgedQty: run.q1 });
    expect(halted.haltReason).toBe(`${more} The Hyperliquid short is ${run.q1} ETH smaller than before.`);
    await run.h.resume();
    expect(run.events[2]).toBe(`close ${Number((total - run.q1).toFixed(4))}`);
  });

  it.each([
    [50, 8, ['close 0.0049', 'reopen 0.0012']],
    [6_000_000, 0, ['close 600', 'quote 60000', 'reopen 150']],
  ])('at $%d a Pause while the slice 1 gap close fills a quarter sends no extra close, Converts what fits, then halts with the quarter shown when the reopen is refused', async (usd, cashAfter, sent) => {
    const ref: { gate?: { cash: number }; live?: () => Job } = {};
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), closeFill: (size, index) => (index === 0 ? lots(size / 4) : size), closeOut: (_filled, index) => {
      if (index === 0) {
        ref.gate!.cash = cashAfter;
        ref.live!().pauseRequested = true;
      }
      return {};
    } });
    ref.gate = run.gate;
    ref.live = liveJobOf(run.h);
    await run.h.run();
    const part = lots(run.q1 / 4);
    const job = run.h.jobs.read()!;
    expect(run.events).toEqual(sent);
    expect(job).toMatchObject({ status: 'halted', haltKind: 'margin', notHedgedQty: part });
    expect(job.haltReason).toBe(`${REOPEN_HALT.noCash('HYPERLIQUID')} The Hyperliquid short is ${part} ETH smaller than before.`);
  });

  const sleepIn = (run: ReturnType<typeof gateRun>, live: () => Job, when: () => boolean): { slept: boolean } => {
    const seen = { slept: false };
    const tick = run.h.deps.sleep;
    Object.assign(run.h.deps, {
      sleep: async (ms: number) => {
        await tick(ms);
        if (seen.slept || !when()) return;
        seen.slept = true;
        sleepHaltTwap((run.h.deps as unknown as { twap: TwapRunDeps }).twap, live(), { fromMs: 0, toMs: 600_000 });
      },
    });
    return seen;
  };

  it.each([50, 6_000_000])('at $%d a laptop sleep while the TWAP slice 1 close rests stops it and reopens the part that filled, with no halt', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: usd === 50 ? roomy(usd) : 9, cashPerCoin: usd === 50 ? undefined : 1e6, twap: 10, closeFill: (size, index) => (index === 0 ? lots(size / 3) : size), closeOut: (_filled, index) => (index === 0 ? { mode: 'OPENING' } : {}) });
    const live = liveJobOf(run.h);
    const seen = sleepIn(run, live, () => run.engine.store.getPair(run.engine.requests[0]?.id ?? '')?.mode === 'OPENING');
    await run.h.run();
    const part = lots(firstCloseOf(run.events) / 3);
    expect(seen.slept).toBe(true);
    expect(run.events.filter((event) => event.startsWith('reopen '))).toEqual([`reopen ${part}`]);
    expect(live().haltKind).not.toBe('sleep');
    expect(live().notHedgedQty).toBe(0);
  });

  it.each([50, 6_000_000])('at $%d a laptop sleep after the TWAP slice 1 Convert quote reopens all that closed, with no halt', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: usd === 50 ? roomy(usd) : 9, cashPerCoin: usd === 50 ? undefined : 1e6, twap: 10 });
    const live = liveJobOf(run.h);
    const seen = { slept: false };
    const write = run.h.jobs.write.bind(run.h.jobs);
    run.h.jobs.write = (job: Job) => {
      const gapCut = job.steps.find((step) => step.cut?.gap === 'convert');
      if (!seen.slept && gapCut && job.steps[job.stepIndex] === gapCut) {
        seen.slept = true;
        sleepHaltTwap((run.h.deps as unknown as { twap: TwapRunDeps }).twap, live(), { fromMs: 0, toMs: 600_000 });
      }
      return write(job);
    };
    await run.h.run();
    expect(seen.slept).toBe(true);
    expect(run.events.filter((event) => event.startsWith('reopen '))).toEqual([`reopen ${firstCloseOf(run.events)}`]);
    expect(live().haltKind).not.toBe('sleep');
    expect(live().notHedgedQty).toBe(0);
  });

  it.each([100_000, 6_000_000])('at $%d a restart after a part-filled slice 1 close sends no extra close, only the reopen path', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: 0.033 * usd, closeFill: (size, index) => (index === 0 ? lots(size / 3) : size), closeOut: (_filled, index) => (index === 0 ? { mode: 'OPENING' } : {}) });
    const live = liveJobOf(run.h);
    const tick = run.h.deps.sleep;
    Object.assign(run.h.deps, {
      sleep: async (ms: number) => {
        await tick(ms);
        const id = run.engine.requests[0]?.id;
        if (!id || run.engine.store.getPair(id)?.mode !== 'OPENING') return;
        run.engine.store.updatePair(id, { mode: 'DONE' });
        live().status = 'halted';
      },
    });
    await run.h.run();
    Object.assign(run.h.deps, { sleep: tick });
    run.h.jobs.write(live());
    const part = lots(firstCloseOf(run.events) / 3);
    const after = await rebootInGap(run);
    expect(after.filter((event) => event.startsWith('close '))).toEqual([]);
    const job = run.h.jobs.read()!;
    const reopened = after.filter((event) => event.startsWith('reopen ')).length > 0;
    expect(reopened || job.notHedgedQty === part).toBe(true);
  });

  it.each([50, 6_000_000])('at $%d a gap quote that works after a network failure clears the tries, so a failure 130 s later retries instead of halting', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    const tick = run.h.deps.sleep;
    let stage = 0;
    Object.assign(run.h.deps, {
      sleep: async (ms: number) => {
        await tick(ms);
        if (stage === 0 && run.events.includes('quote refused')) {
          stage = 1;
          run.failQuotes(1, 'poor');
        } else if (stage === 1 && run.events.includes('quote poor')) {
          stage = 2;
          await run.h.clock.sleep(130_000);
          run.failQuotes(1, 'transient');
        }
      },
    });
    run.failQuotes(1, 'transient');
    await run.h.run();
    const lastRefused = run.events.lastIndexOf('quote refused');
    expect(stage).toBe(2);
    expect(run.events.filter((event) => event === 'quote refused')).toHaveLength(2);
    expect(run.events.slice(lastRefused + 1).some((event) => /^quote \d/.test(event))).toBe(true);
    expect(run.h.jobs.read()?.haltReason).not.toBe(HALT_TEXT.convertUnreachable);
  });

  const rebootInGap = async (run: ReturnType<typeof gateRun>, edit: (job: Job) => void = () => {}): Promise<string[]> => {
    const job = run.h.jobs.read()!;
    const cut = job.steps.find((step) => step.cut?.gap)?.cut;
    if (cut) {
      delete cut.failed;
      delete cut.netTries;
      delete cut.netSince;
    }
    Object.assign(job, { status: 'running', haltReason: null, haltKind: null });
    edit(job);
    run.h.jobs.write(job);
    const before = run.events.length;
    await runJob({ ...run.h.deps, pollOnly: true });
    return run.events.slice(before);
  };

  it.each([50, 6_000_000])('at $%d a restart after the slice 1 close filled and before the Convert runs the Convert and reopens all that closed', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    const write = run.h.jobs.write.bind(run.h.jobs);
    let crashed: Job | null = null;
    run.h.jobs.write = (job: Job) => {
      if (!crashed && job.steps[job.stepIndex]?.name === 'Convert' && job.steps.some((step) => step.cut?.gap === 'convert')) crashed = structuredClone(job);
      return write(job);
    };
    run.failQuotes(1_000, 'transient');
    await run.h.run();
    run.h.jobs.write = write;
    expect(crashed).not.toBeNull();
    expect(run.events).toEqual(expect.not.arrayContaining([expect.stringMatching(/^reopen /)]));
    run.failQuotes(0);
    const after = await rebootInGap(run, (job) => Object.assign(job, structuredClone(crashed)));
    expect(after.filter((event) => event.startsWith('close '))).toEqual([]);
    expect(after.filter((event) => /^quote \d/.test(event))).toHaveLength(1);
    expect(after.filter((event) => event.startsWith('reopen '))).toEqual([`reopen ${run.q1}`]);
    expect(run.h.jobs.read()?.notHedgedQty).toBe(0);
  });

  it.each([50, 6_000_000])('at $%d a restart after the Convert and before the reopen filled sends one reopen of all that closed and no second Convert', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), rejectReopen: { label: 'ORDER_REJECTED' } });
    await run.h.run();
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', notHedgedQty: run.q1 });
    const after = await rebootInGap(run);
    expect(after).toEqual([`reopen ${run.q1}`]);
    expect(run.h.jobs.read()?.notHedgedQty).toBe(0);
  });

  it.each([50, 6_000_000])('at $%d a restart while the slice 1 maker close rests a third filled stops the close, then reopens what filled', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), exec: 'maker', closeFill: (size, index) => (index === 0 ? lots(size / 3) : size), closeOut: (_filled, index) => (index === 0 ? { mode: 'OPENING' } : {}) });
    const live = liveJobOf(run.h);
    const tick = run.h.deps.sleep;
    let rests = 0;
    Object.assign(run.h.deps, {
      sleep: async (ms: number) => {
        await tick(ms);
        const id = run.engine.requests[0]?.id;
        if (!id || run.engine.store.getPair(id)?.mode !== 'OPENING') return;
        rests += 1;
        if (rests < 3) return;
        run.engine.store.updatePair(id, { mode: 'DONE' });
        live().status = 'halted';
      },
    });
    await run.h.run();
    const part = lots(run.q1 / 3);
    expect(run.h.jobs.read()?.steps.find((step) => step.cut?.gap)?.cut?.gap).toBe('close');
    Object.assign(run.h.deps, { sleep: tick });
    const after = await rebootInGap(run);
    expect(after.filter((event) => event.startsWith('close '))).toEqual([]);
    expect(after.filter((event) => /^quote \d/.test(event))).toHaveLength(1);
    expect(after.filter((event) => event.startsWith('reopen '))).toEqual([`reopen ${part}`]);
    expect(run.h.jobs.read()?.notHedgedQty).toBe(0);
  });

  it.each([50, 6_000_000])('an in-gap slice 1 at $%d closes alone at market, Converts, then reopens alone, and the rest goes as pairs', async (usd) => {
    const { h, events, gate, q1, qty } = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    await h.run();
    expect(events.slice(0, 3)).toEqual([`close ${q1}`, `quote ${gapConvert(q1, qty)}`, `reopen ${q1}`]);
    expect(events.slice(3).every((event) => event.startsWith('pair '))).toBe(true);
    expect(events.length).toBeGreaterThan(3);
    expect(gate.closed).toBe(0);
    expect(h.jobs.read()).toMatchObject({ status: 'done', retryConverts: 0, fallbackConverts: 0, notHedgedQty: 0 });
    expect(h.jobs.quotesSince(0)).toBe(events.filter((event) => event.startsWith('quote')).length);
  });

  it.each([100_000, 6_000_000])('at $%d the live account no longer fits the planned slice 1, so it grows slice 1 before it closes anything', async (usd) => {
    const { h, events, q1 } = gateRun({ usd, first: 'gap', free: shortFree, cash: 0.02 * usd });
    await h.run();
    const first = Number(events[0].slice('close '.length));
    expect(events[0]).toMatch(/^close /);
    expect(first).toBeGreaterThan(q1);
    expect(h.jobs.read()?.realize?.legs[0].margin?.firstQty).toBe(first);
    expect(events).toContain(`reopen ${first}`);
    expect(h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it('at $6000000 with 10M USD of free margin missing no slice 1 up to the whole leg fits live, so it halts hedged with nothing closed', async () => {
    const { h, events } = gateRun({ usd: 6_000_000, first: 'gap', free: () => -1e7, cash: 20 });
    await h.run();
    expect(events).toEqual([]);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.gapNoFit(h.jobs.read()!.realize!.legs[0]), haltKind: 'margin', notHedgedQty: 0 });
  });

  it.each([100_000, 6_000_000])('a part-filled close at $%d leaves too little cash, so it closes only as much more as the Convert needs, then reopens all it closed', async (usd) => {
    const { h, events, gate, q1 } = gateRun({ usd, first: 'gap', free: shortFree, cash: 0.033 * usd, closeFill: (size, index) => (index === 0 ? lots(size / 3) : size) });
    await h.run();
    const part = lots(q1 / 3);
    expect(events[0]).toBe(`close ${q1}`);
    expect(events[1]).toMatch(/^close /);
    const extra = Number(events[1].slice('close '.length));
    expect(extra).toBeGreaterThan(0);
    expect(extra).toBeLessThan(Number((q1 - part).toFixed(4)));
    expect(events[2]).toMatch(/^quote /);
    expect(events[3]).toBe(`reopen ${Number((part + extra).toFixed(4))}`);
    expect(h.jobs.read()?.realize?.legs[0].margin?.firstQty).toBe(Number((part + extra).toFixed(4)));
    expect(gate.closed).toBe(0);
    expect(h.jobs.read()?.notHedgedQty).toBe(0);
  });

  it.each([100_000, 6_000_000])('at $%d an extra close Gate refuses as too small goes on to the Convert and the reopen, not to the end of the step', async (usd) => {
    const { h, events, gate, q1 } = gateRun({ usd, first: 'gap', free: shortFree, cash: 0.033 * usd, closeFill: (size, index) => (index === 0 ? lots(size / 3) : size), tooSmall: 1 });
    await h.run();
    const part = lots(q1 / 3);
    expect(events[0]).toBe(`close ${q1}`);
    expect(events[1]).toMatch(/^too small /);
    expect(events).toContain(`reopen ${part}`);
    expect(gate.closed).toBe(0);
    expect(h.jobs.read()?.openGaps ?? []).toEqual([]);
  });

  it.each([50, 6_000_000])('at $%d each retry Convert is the whole reopen margin need plus 5%%, the same size each time, then halts at the cap naming the open leg', async (usd) => {
    const { h, q1, qty } = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), cashPerCoin: 1e6, refuseReopen: true });
    await h.run();
    const job = h.jobs.read()!;
    const amounts = retryAmounts(job);
    expect(amounts).toHaveLength(1 + RETRY_CONVERT_CAP);
    expect(amounts[0]).toBe(gapConvert(q1, qty));
    expect(amounts.slice(1)).toEqual(Array(RETRY_CONVERT_CAP).fill(retryWhole(q1, qty)));
    expect(job).toMatchObject({ status: 'halted', haltKind: 'margin', retryConverts: RETRY_CONVERT_CAP, notHedgedQty: q1 });
    expect(job.haltReason).toContain(REOPEN_HALT.convertCap);
    expect(job.haltReason).toContain('smaller than before');
    expect(job.follow).toEqual({ symbol: HL_ETH, exchange: 'HYPERLIQUID', side: 'SELL', qty: q1, reduceOnly: false });
  });

  it.each([50, 6_000_000])('a quote failure inside slice 1 at $%d tries the reopen first; when Gate refuses it, it halts naming the open leg, and Resume Converts and reopens', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    run.failQuotes(1);
    await run.h.run();
    expect(run.events.slice(0, 3)).toEqual([`close ${run.q1}`, 'quote refused', `reopen ${run.q1}`]);
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', notHedgedQty: run.q1, follow: { side: 'SELL', qty: run.q1 } });
    expect(run.h.jobs.read()?.haltReason).toContain('100 Convert quotes');
    run.h.jobs.blockQuotesUntil(0);
    await run.h.resume();
    expect(run.events.slice(3, 4)).toEqual([`reopen ${run.q1}`]);
    expect(run.events[4]).toMatch(/^quote \d/);
    expect(run.events.slice(5).find((event) => !event.startsWith('quote '))).toBe(`reopen ${run.q1}`);
    expect(run.h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it('a quote failure inside slice 1 at $6000000 resumed the same day reopens slice 1, then closes no slice 2 while the quotes stay blocked', async () => {
    const run = gateRun({ usd: 6_000_000, first: 'gap', free: shortFree, cash: roomy(6_000_000) });
    run.failQuotes(1);
    await run.h.run();
    await run.h.resume();
    const trades = run.events.filter((event) => !event.startsWith('quote'));
    expect(trades.at(-1)).toBe(`reopen ${run.q1}`);
    expect(trades.filter((event) => event.startsWith('close '))).toEqual([`close ${run.q1}`]);
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', haltReason: HALT_TEXT.quotesUsed, notHedgedQty: 0 });
  });

  it('at $6000000 a planned gap whose hedged slice 1 already fits on free margin runs slice 1 hedged, with no gap and no Convert', async () => {
    const run = gateRun({ usd: 6_000_000, first: 'gap', free: (q1) => reserveAt(q1, 2 * qty0(6_000_000) - q1, false) + 10 * q1, cash: roomy(6_000_000) });
    await run.h.run();
    expect(run.events[0]).toBe(`pair ${run.q1}`);
    expect(run.events.some((event) => event.startsWith('close ') || event.startsWith('reopen '))).toBe(false);
    expect(run.h.jobs.read()?.realize?.legs[0]).toMatchObject({ margin: null, hedgedFirstQty: run.q1 });
    expect(run.h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it.each([50])('a quote failure inside slice 1 at $%d reopens at once when free margin already covers the reopen', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: (q1) => 20 * q1, cash: roomy(usd) });
    run.failQuotes(1);
    await run.h.run();
    expect(run.events.slice(0, 3)).toEqual([`close ${run.q1}`, 'quote refused', `reopen ${run.q1}`]);
    expect(run.h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d an Unwind after a restart during the gap reopen counts the reopen that filled and unwinds nothing', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    run.failQuotes(1);
    await run.h.run();
    const halted = run.h.jobs.read()!;
    expect(halted.notHedgedQty).toBe(run.q1);
    const tag = halted.tagCount;
    run.gate.free = 1e12;
    await (run.h.deps as Parameters<typeof applyFix>[0]).twap!.createChild({ id: `${halted.id}-g${halted.tagCount}`, a: { symbol: HL_ETH, side: 'SELL' }, b: null, qty: String(run.q1), execution: 'taker' });
    const job = await applyFix(run.h.deps, halted, 'unwind');
    const leg = job.realize?.legs[0];
    expect(job.notHedgedQty).toBe(0);
    expect(leg?.shrunkQty ?? 0).toBe(0);
    expect(job.tagCount).toBe(tag + 1);
    expect(run.events.filter((event) => event.startsWith('close'))).toHaveLength(1);
  });

  it('too few Convert quotes left today for the gap halts before slice 1 closes, with nothing open', async () => {
    const { h, events } = gateRun({ usd: 100_000, first: 'gap', free: shortFree, cash: roomy(100_000) });
    for (let n = 0; n < CONVERT_QUOTES_PER_DAY - 2; n += 1) h.jobs.noteQuote(h.clock.now());
    await h.run();
    expect(events).toEqual([]);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.quotesLow(h.jobs.read()!.realize!.legs[0]), notHedgedQty: 0 });
  });

  it.each([50, 30_000, 6_000_000])('a slice 1 that closes the whole $%d leg Converts from the margin it read before the close, then reopens it all', async (usd) => {
    const { h, events, gate, qty } = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), whole: true });
    await h.run();
    const quotes = quotesBefore(events, 'reopen');
    expect(events[0]).toBe(`close ${qty}`);
    expect(quotes.reduce((total, amount) => total + Math.round(amount * 100), 0)).toBe(Math.round(gapConvertHeld(qty, 0) * 100));
    expect(events[1 + quotes.length]).toBe(`reopen ${qty}`);
    expect(gate.closed).toBe(0);
    expect(h.jobs.read()).toMatchObject({ status: 'done', retryConverts: 0, notHedgedQty: 0 });
  });

  it('a 10 ETH short at a 99.3% ratio, closed whole, Converts $1,947.58 of its new cash and reopens all 10 ETH', async () => {
    const { h, events } = gateRun({ usd: 30_000, first: 'gap', free: () => 0, cash: 0, whole: true, perCoin: 300, book: { mb: 6_950, im: 7_000, hedgeIm: 3_000, debt: 5_000 } });
    await h.run();
    const reserve = sliceReserveUsd({
      qty: 10,
      price: MARK,
      marginPerCoin: 300,
      impactUsd: impactOf(BOOK, 'SELL', MARK, 10)?.usd ?? 0,
      seconds: DRIFT_DEFAULT_SEC,
      exposureUsd: exposureUsdOf({ legImUsd: 0, hedgeImUsd: 3_000, notionalUsd: 0, debtRate: 0.2 }),
      nakedUsd: 10 * MARK,
      nakedSec: GAP_CONVERT_SEC,
    });
    const freeAfterClose = 6_950 - 10 * CLOSE_FEE - (7_000 - 10 * 300);
    const amount = ceilCents((10 * 300 + reserve - freeAfterClose) / LIFT);
    expect(events.slice(0, 3)).toEqual(['close 10', `quote ${amount}`, 'reopen 10']);
    expect(amount).toBe(1_947.58);
    expect(h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it('at a 50 ETH venue cap a 48 ETH slice 1 that must close more reopens in parts under the cap, and all of it fills', async () => {
    const { h, events, gate } = gateRun({ usd: 600_000, first: 'gap', free: shortFree, cash: 16_500, firstQty: 48, maxMarket: 50, cashPerCoin: 250 });
    await h.run();
    expect(events.filter((event) => event.startsWith('too big'))).toEqual([]);
    expect(Number(events[0].slice('close '.length))).toBeGreaterThanOrEqual(48);
    expect(Number(events[0].slice('close '.length))).toBeLessThanOrEqual(50);
    expect(events[1]).toMatch(/^close /);
    const closed = events.filter((event) => event.startsWith('close ')).reduce((total, event) => total + Number(event.slice('close '.length)), 0);
    expect(closed).toBeGreaterThan(50);
    const reopens = events.filter((event) => event.startsWith('reopen ')).map((event) => Number(event.slice('reopen '.length)));
    expect(reopens.length).toBeGreaterThan(1);
    for (const part of reopens) expect(part).toBeLessThanOrEqual(50);
    expect(Math.max(...reopens) - Math.min(...reopens)).toBeLessThanOrEqual(0.0001);
    expect(Number(reopens.reduce((total, part) => total + part, 0).toFixed(4))).toBe(Number(closed.toFixed(4)));
    expect(gate.closed).toBe(0);
    expect(h.jobs.read()).toMatchObject({ notHedgedQty: 0 });
    expect(h.jobs.read()?.status).not.toBe('halted');
  });

  it.each([50, 6_000_000])('at $%d a restart during a reopen sent in two parts credits each part by its tag and unwinds nothing', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    run.failQuotes(1);
    await run.h.run();
    const halted = run.h.jobs.read()!;
    const tag = halted.tagCount;
    const half = lots(run.q1 / 2);
    run.gate.free = 1e12;
    const twap = (run.h.deps as Parameters<typeof applyFix>[0]).twap!;
    await twap.createChild({ id: `${halted.id}-g${tag}`, a: { symbol: HL_ETH, side: 'SELL' }, b: null, qty: String(half), execution: 'taker' });
    await twap.createChild({ id: `${halted.id}-g${tag + 1}`, a: { symbol: HL_ETH, side: 'SELL' }, b: null, qty: String(Number((run.q1 - half).toFixed(4))), execution: 'taker' });
    const job = await applyFix(run.h.deps, halted, 'unwind');
    expect(job.notHedgedQty).toBe(0);
    expect(job.realize?.legs[0].shrunkQty ?? 0).toBe(0);
    expect(job.tagCount).toBe(tag + 2);
    expect(run.events.filter((event) => event.startsWith('close'))).toHaveLength(1);
  });

  it.each([100_000, 6_000_000])('at $%d a live slice 1 more than twice the planned size halts hedged, names both sizes, and Resume closes the new size', async (usd) => {
    const { h, events, qty } = gateRun({ usd, first: 'gap', free: shortFree, cash: 0.02 * usd, firstQty: lots(qty0(usd) * 0.05) });
    await h.run();
    const halted = h.jobs.read()!;
    const leg = halted.realize!.legs[0];
    const planned = lots(qty * 0.05);
    expect(events).toEqual([]);
    expect(leg.margin!.firstQty).toBeGreaterThan(2 * planned);
    expect(halted).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.gapGrew(leg, planned, leg.margin!.firstQty), haltKind: 'margin', notHedgedQty: 0 });
    await h.resume();
    expect(events[0]).toBe(`close ${leg.margin!.firstQty}`);
    expect(h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d when free margin already covers the reopen with 10%% spare, slice 1 runs as a hedged pair with no gap', async (usd) => {
    const { h, events } = gateRun({ usd, first: 'gap', free: () => 1e3 * usd, cash: roomy(usd) });
    await h.run();
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.startsWith('pair '))).toBe(true);
    expect(h.jobs.read()?.realize?.legs[0].margin ?? null).toBeNull();
    expect(h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d a planned Convert before slice 1 that the cash no longer covers pauses hedged, names the new unhedged slice 1, and Resume closes it, Converts and reopens', async (usd) => {
    const { h, events, qty } = gateRun({ usd, first: 'before', free: shortFree, cash: roomy(usd), beforeAmount: 2 * roomy(usd) + 100 });
    await h.run();
    const halted = h.jobs.read()!;
    const first = halted.realize!.legs[0].margin!.firstQty;
    expect(events).toEqual([]);
    expect(halted).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.gapSwitched(halted.realize!.legs[0], first), notHedgedQty: 0 });
    await h.resume();
    expect(events[0]).toMatch(/^quote /);
    expect(events.slice(1, 4)).toEqual([`close ${first}`, `quote ${gapConvert(first, qty)}`, `reopen ${first}`]);
    expect(h.jobs.read()?.realize?.legs[0].margin?.at).toBe('gap');
    expect(h.jobs.read()).toMatchObject({ notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d slice 1 waits until the day has quotes for its Convert, 2 quote retries and 3 retry Converts', async (usd) => {
    const { h, events } = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    for (let n = 0; n < CONVERT_QUOTES_PER_DAY - (1 + GAP_QUOTE_RETRIES + RETRY_CONVERT_CAP) + 1; n += 1) h.jobs.noteQuote(h.clock.now());
    await h.run();
    expect(gapQuotesNeeded(1, 1)).toBe(1 + GAP_QUOTE_RETRIES + RETRY_CONVERT_CAP);
    expect(gapQuotesNeeded(2, 6)).toBe(2 + 6 * RETRY_CONVERT_CAP + GAP_QUOTE_RETRIES);
    expect(events).toEqual([]);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.quotesLow(h.jobs.read()!.realize!.legs[0]), notHedgedQty: 0 });
  });

  it.each([
    [50, 1],
    [6_000_000, 2],
  ])('at $%d slice 1 with a planned Convert counts the check quote and the Convert on top of the gap quotes (%d chunks a retry)', async (usd, retryChunks) => {
    const short = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), convertAmount: roomy(usd) });
    expect(chunkCount(Math.min(retryWhole(short.q1, short.qty), roomy(usd) + short.q1 * 400))).toBe(retryChunks);
    const need = 1 + retryChunks * RETRY_CONVERT_CAP + GAP_QUOTE_RETRIES + short.h.jobs.read()!.steps.filter((step) => step.name.startsWith('Convert')).length;
    for (let n = 0; n < CONVERT_QUOTES_PER_DAY - need; n += 1) short.h.jobs.noteQuote(short.h.clock.now());
    await short.h.run();
    expect(short.events).toEqual([]);
    expect(short.h.jobs.read()).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.quotesLow(short.h.jobs.read()!.realize!.legs[0]), notHedgedQty: 0 });
    const enough = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), convertAmount: roomy(usd) });
    for (let n = 0; n < CONVERT_QUOTES_PER_DAY - need - 1; n += 1) enough.h.jobs.noteQuote(enough.h.clock.now());
    await enough.h.run();
    expect(enough.events[0]).toMatch(/^quote /);
    expect(enough.events.some((event) => event.startsWith('close '))).toBe(true);
  });

  it.each([
    [50, 1, shortFree, roomy(50)],
    [6_000_000, 2, (q1: number) => -60 * q1, 300_000],
  ])('at $%d slice 1 budgets the %d chunks of each whole-need retry Convert, not the gap Convert chunks', async (usd, retryChunks, free, cash) => {
    const need = 1 + retryChunks * RETRY_CONVERT_CAP + GAP_QUOTE_RETRIES;
    const short = gateRun({ usd, first: 'gap', free, cash });
    expect(chunkCount(Math.min(retryWhole(short.q1, short.qty), cash + short.q1 * 400))).toBe(retryChunks);
    for (let n = 0; n < CONVERT_QUOTES_PER_DAY - need + 1; n += 1) short.h.jobs.noteQuote(short.h.clock.now());
    await short.h.run();
    expect(short.events).toEqual([]);
    expect(short.h.jobs.read()).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.quotesLow(short.h.jobs.read()!.realize!.legs[0]), notHedgedQty: 0 });
    const enough = gateRun({ usd, first: 'gap', free, cash });
    for (let n = 0; n < CONVERT_QUOTES_PER_DAY - need; n += 1) enough.h.jobs.noteQuote(enough.h.clock.now());
    await enough.h.run();
    expect(enough.events[0]).toBe(`close ${enough.q1}`);
  });

  it.each([50, 6_000_000])('at $%d two poor quotes in slice 1 get two more tries, and the third quote Converts before the reopen', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    run.failQuotes(2, 'poor');
    await run.h.run();
    expect(run.events.slice(0, 5)).toEqual([`close ${run.q1}`, 'quote poor', 'quote poor', `quote ${gapConvert(run.q1, run.qty)}`, `reopen ${run.q1}`]);
    expect(run.h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d a quote that keeps failing in slice 1 gets two more tries, then the reopen runs and the halt names the open leg', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    run.failQuotes(10, 'broken');
    await run.h.run();
    expect(run.events.slice(0, 5)).toEqual([`close ${run.q1}`, 'quote refused', 'quote refused', 'quote refused', `reopen ${run.q1}`]);
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'margin', notHedgedQty: run.q1 });
    expect(run.h.jobs.read()?.haltReason).toContain('smaller than before');
  });

  it.each([50, 6_000_000])('at $%d a USDT · CrossEx wallet with no liability row has no debt, so slice 1 never closes for a Convert into it', async (usd) => {
    const { h, events } = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), noDebtRow: true });
    await h.run();
    expect(events).toEqual([]);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.gapNoFit(h.jobs.read()!.realize!.legs[0]), notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d when the debt is gone after the slice 1 close, the halt says there is no borrow to repay, not no cash', async (usd) => {
    const ref: { gate?: { debt: number } } = {};
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), refuseReopen: true, closeOut: (_filled, index) => {
      if (index === 0) ref.gate!.debt = 0;
      return {};
    } });
    ref.gate = run.gate;
    await run.h.run();
    expect(run.events[0]).toBe(`close ${run.q1}`);
    expect(run.events.some((event) => event.startsWith('quote '))).toBe(false);
    expect(run.h.jobs.read()?.haltReason).toContain('has no debt for a Convert to repay');
    expect(run.h.jobs.read()?.haltReason).not.toContain('no cash left to convert');
  });

  it('a planned slice 1 above the venue cap goes out at the cap', async () => {
    const { h, events } = gateRun({ usd: 600_000, first: 'before', free: () => 1e9, cash: 1e7, firstQty: 60, maxMarket: 50 });
    await h.run();
    expect(events.filter((event) => event.startsWith('too big'))).toEqual([]);
    expect(events.find((event) => event.startsWith('pair '))).toBe('pair 50');
  });

  it.each([100_000, 6_000_000])('at $%d close-more stops after 3 extra closes in one gap, then Converts what fits', async (usd) => {
    const { h, events } = gateRun({ usd, first: 'gap', free: shortFree, cash: 0.033 * usd, closeFill: (size, index) => (index === 0 ? lots(size / 3) : lots(size / 10)) });
    await h.run();
    expect(events.filter((event) => event.startsWith('close '))).toHaveLength(1 + GAP_EXTRA_CLOSES);
    expect(events[1 + GAP_EXTRA_CLOSES]).toMatch(/^quote /);
  });

  it.each([50, 6_000_000])('a $%d leg with no margin plan checks free margin before slice 1 and Converts while hedged first', async (usd) => {
    const { h, events } = gateRun({ usd, first: null, free: () => 0, cash: 1e7 });
    await h.run();
    expect(events[0]).toMatch(/^quote /);
    expect(quotesBefore(events, 'pair').length).toBeGreaterThan(0);
    expect(events.find((event) => !event.startsWith('quote'))).toMatch(/^pair /);
    expect(h.jobs.read()).toMatchObject({ status: 'done', fallbackConverts: 1, retryConverts: 0, notHedgedQty: 0 });
  });

  it.each([
    [50, 2_000, 1_500, 9_500],
    [6_000_000, 2_000, 1_500, 9_500],
    [50, 500, 300, 4_450],
    [6_000_000, 500, 300, 4_450],
  ])('at $%d with $%d of cash, a $%d margin Convert runs before slice 1 hedged and the rest of the $%d leg Convert waits for the slices', async (usd, cash, marginUsd, total) => {
    const { h, events } = gateRun({ usd, first: 'before', free: () => 1e3 * usd, cash, beforeAmount: marginUsd, convertAmount: total, strictCash: true });
    await h.run();
    expect(events[0]).toBe(`quote ${marginUsd}`);
    expect(events[1]).toMatch(/^pair /);
    expect(events.filter((event) => event.startsWith('close') || event.startsWith('reopen') || event.startsWith('convert refused'))).toEqual([]);
    expect(h.jobs.read()?.realize?.legs[0].margin?.at).toBe('before');
    expect(h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it.each([100_000, 6_000_000])('at $%d a USDC wallet at minus 2 percent of the run counts its cash as negative, so slice 1 grows before the close and needs no extra close', async (usd) => {
    const { h, events, q1 } = gateRun({ usd, first: 'gap', free: shortFree, cash: -0.02 * usd });
    await h.run();
    const grown = h.jobs.read()!.realize!.legs[0].margin!.firstQty;
    expect(grown).toBeGreaterThan(2 * q1);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.gapGrew(h.jobs.read()!.realize!.legs[0], q1, grown), notHedgedQty: 0 });
    await h.resume();
    expect(events[0]).toBe(`close ${grown}`);
    expect(events[1]).toMatch(/^quote /);
    expect(events).toContain(`reopen ${grown}`);
    expect(h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it.each([100_000, 6_000_000])('at $%d after a pause that names a slice 1 size, the close and its extra closes never pass it; more pauses again with the new size', async (usd) => {
    const ref: { gate?: { cash: number }; resumed?: boolean } = {};
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: -0.02 * usd, closeFill: (size, index) => (index === 0 ? lots(size / 2) : size), closeOut: (_filled, index) => {
      if (index === 0) ref.gate!.cash -= 0.015 * usd;
      return {};
    } });
    ref.gate = run.gate;
    await run.h.run();
    const halted = run.h.jobs.read()!;
    const grown = halted.realize!.legs[0].margin!.firstQty;
    expect(halted.haltReason).toBe(REOPEN_HALT.gapGrew(halted.realize!.legs[0], run.q1, grown));
    await run.h.resume();
    const again = run.h.jobs.read()!;
    expect(run.events.filter((event) => event.startsWith('close '))).toEqual([`close ${grown}`]);
    expect(again.status).toBe('halted');
    expect(again.haltReason).toContain(`ETH slice 1 must close `);
    expect(again.haltReason).toMatch(/ETH in all to fund its Convert, not [\d,.]+ ETH\. Press Resume to close [\d,.]+ ETH more\. The Hyperliquid short is [\d,.]+ ETH smaller than before\./);
    expect(again.notHedgedQty).toBe(lots(grown / 2));
  });

  it.each([50, 6_000_000])('at $%d when the receiving wallet holds no borrow margin after the slice 1 close, the gap Converts nothing and halts with no borrow to repay', async (usd) => {
    const flag = { zero: false };
    const edit = (body: Body): Body => {
      if (flag.zero) body.body.assets = body.body.assets.map((asset) => ({ ...asset, borrowingInitialMargin: '0' })) as typeof body.body.assets;
      return body;
    };
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), accountEdit: edit, refuseReopen: true, closeOut: () => {
      flag.zero = true;
      return {};
    } });
    await run.h.run();
    expect(run.events[0]).toBe(`close ${run.q1}`);
    expect(run.events.some((event) => /^quote \d/.test(event))).toBe(false);
    expect(run.h.jobs.read()?.haltReason).toContain('has no debt for a Convert to repay');
  });

  it.each([50, 6_000_000])('at $%d a slice 1 gap close Gate refuses as too small finishes the leg instead of halting with nothing filled', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), tooSmall: 0 });
    await run.h.run();
    expect(run.events[0]).toBe(`too small ${run.q1}`);
    expect(run.h.jobs.read()?.haltReason ?? '').not.toBe(HALT_TEXT.nothingFilled);
    expect(run.h.jobs.read()?.steps.find((step) => step.name === 'Slices')?.status).toBe('done');
  });

  it.each([50, 6_000_000])('at $%d a 429 on a Convert quote blocks quotes until the next UTC midnight, so a same-day gap plan refuses to start its one-leg close', async (usd) => {
    const first = gateRun({ usd, first: 'gap', free: (q1) => 20 * q1, cash: usd === 50 ? roomy(usd) : 9, cashPerCoin: 1e6 });
    first.failQuotes(1, 'limit');
    await first.h.run();
    const midnight = Math.floor(first.h.clock.now() / DAY_MS + 1) * DAY_MS;
    expect(first.events).toContain('quote refused');
    expect(first.h.jobs.quotesBlockedUntil()).toBe(midnight);
    const next = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    next.h.jobs.blockQuotesUntil(midnight);
    await next.h.run();
    expect(next.events).toEqual([]);
    expect(next.h.jobs.read()?.haltReason).toBe(REOPEN_HALT.quotesLow(next.h.jobs.read()!.realize!.legs[0]));
  });

  it('a wallet balance of -2,000 USD leaves 2,000 less cash for slice 1, so it closes more than at a balance of 0', async () => {
    const zero = gateRun({ usd: 100_000, first: 'gap', free: shortFree, cash: 0 });
    const negative = gateRun({ usd: 100_000, first: 'gap', free: shortFree, cash: -2_000 });
    await zero.h.run();
    await negative.h.run();
    const firstOf = (run: typeof zero): number => run.h.jobs.read()!.realize!.legs[0].margin!.firstQty;
    expect(firstOf(negative)).toBeGreaterThan(firstOf(zero));
  });

  it.each([100_000, 6_000_000])('at $%d an extra close lost to a network error with no order at Gate is sent again, and only sent closes count toward the 3', async (usd) => {
    const { h, events } = gateRun({ usd, first: 'gap', free: shortFree, cash: 0.033 * usd, closeFill: (size, index) => (index === 0 ? lots(size / 3) : lots(size / 10)), failSend: 1 });
    await h.run();
    if (h.jobs.read()?.status === 'halted') await h.resume();
    expect(events[1]).toBe('send failed');
    expect(events.filter((event) => event.startsWith('close '))).toHaveLength(1 + GAP_EXTRA_CLOSES);
    expect(events[2 + GAP_EXTRA_CLOSES]).toMatch(/^quote /);
  });

  it.each([50, 6_000_000])('at $%d a whole-leg gap resumed after a 10 percent price rise Converts once for the reopen at the new price, and the reopen fills', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), whole: true });
    run.failQuotes(1);
    await run.h.run();
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', notHedgedQty: run.qty });
    run.gate.price = 1.1;
    await run.h.resume();
    expect(run.events.filter((event) => event.startsWith('reopen ')).at(-1)).toBe(`reopen ${run.qty}`);
    expect(run.h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0, retryConverts: 1 });
    expect(run.gate.closed).toBe(0);
  });

  it.each([50, 6_000_000])('at $%d free margin between the need and 1.1 times it runs slice 1 as a hedged pair, since no Convert is needed', async (usd) => {
    const position = Number((2 * qty0(usd)).toFixed(4));
    const need = (q1: number): number => reserveAt(q1, position) + q1 * CLOSE_FEE + q1 * 0.1;
    const { h, events } = gateRun({ usd, first: 'gap', free: (q1) => 1.05 * need(q1), cash: roomy(usd) });
    await h.run();
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.startsWith('pair '))).toBe(true);
    expect(h.jobs.read()?.realize?.legs[0].margin ?? null).toBeNull();
  });

  it.each([50, 6_000_000])('at $%d the rest of a leg Convert under 11 USDC after the slices is raised to 11 while the debt allows', async (usd) => {
    const { h, events } = gateRun({ usd, first: 'before', free: () => 1e3 * usd, cash: 2_000, beforeAmount: 500, convertAmount: 505 });
    await h.run();
    expect(events[0]).toBe('quote 500');
    expect(events.at(-1)).toBe('quote 11');
    expect(h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d a gap reopen Gate rejects for a reason other than margin halts naming the open leg and the way to close it', async (usd) => {
    const { h, events, q1 } = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), reopenError: new CoreError('Gate rejected the order: TRADE_ORDER_PRICE_ERROR') });
    await h.run();
    const job = h.jobs.read()!;
    expect(events[0]).toBe(`close ${q1}`);
    expect(events[1]).toMatch(/^quote \d/);
    expect(events[2]).toBe(`reopen ${q1}`);
    expect(job).toMatchObject({ status: 'halted', haltKind: 'not-hedged', notHedgedQty: q1 });
    expect(job.haltReason).toContain('Gate rejected the order');
    expect(job.haltReason).toContain('smaller than before');
  });

  it.each([
    ['a switch to the gap', 50, 'before' as const, (run: ReturnType<typeof gateRun>): void => void (run.gate.cash = 9)],
    ['a switch to the gap', 6_000_000, 'before' as const, (run: ReturnType<typeof gateRun>): void => void (run.gate.cash *= 0.5)],
    ['a slice 1 that grew', 6_000_000, 'gap' as const, (run: ReturnType<typeof gateRun>): void => void (run.gate.cash *= 0.7)],
  ])('after a pause for %s at $%d, Resume closes no more than the size the pause named, and pauses again when the live size is larger', async (_label, usd, first, squeeze) => {
    const run =
      first === 'before'
        ? gateRun({ usd, first, free: shortFree, cash: roomy(usd), beforeAmount: 2 * roomy(usd) + 100 })
        : gateRun({ usd, first, free: shortFree, cash: 0.02 * usd, firstQty: lots(qty0(usd) * 0.05) });
    await run.h.run();
    const shown = run.h.jobs.read()!.realize!.legs[0].margin!.firstQty;
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', notHedgedQty: 0 });
    squeeze(run);
    await run.h.resume();
    const again = run.h.jobs.read()!;
    const now = again.realize!.legs[0].margin!.firstQty;
    expect(run.events).toEqual([]);
    expect(now).toBeGreaterThan(shown);
    expect(now).toBeLessThanOrEqual(GAP_GROWTH_CAP * shown);
    expect(again).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.gapGrew(again.realize!.legs[0], shown, now), haltKind: 'margin', notHedgedQty: 0 });
    await run.h.resume();
    expect(run.events.indexOf(`close ${now}`)).toBeLessThanOrEqual(1);
    expect(run.events.filter((event) => !event.startsWith('quote '))[0]).toBe(`close ${now}`);
  });

  it.each([50, 6_000_000])('at $%d a gap whose rest after a hedge trimmed by hand is under one lead lot ends, with no reopen loop', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), hedgeLot: '0.00001' });
    run.failQuotes(1);
    await run.h.run();
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', notHedgedQty: run.q1 });
    run.gate.hedge = Number((run.gate.hedge - (run.q1 - 0.00007)).toFixed(5));
    run.gate.reads = 0;
    run.gate.free = 1e12;
    run.h.jobs.blockQuotesUntil(0);
    await run.h.resume();
    expect(run.gate.reads).toBeLessThan(400);
    expect(run.h.jobs.read()).toMatchObject({ notHedgedQty: 0 });
    expect(run.h.jobs.read()?.status).not.toBe('halted');
  });

  it.each([50, 6_000_000])("at $%d slice 1's reopen fee counts in the run's fees, like every other order", async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    const twap = (run.h.deps as Parameters<typeof applyFix>[0]).twap!;
    twap.readFees = async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, -1]));
    await run.h.run();
    const job = run.h.jobs.read()!;
    expect(run.events.slice(0, 3)).toEqual([`close ${run.q1}`, `quote ${gapConvert(run.q1, run.qty)}`, `reopen ${run.q1}`]);
    expect(twap.store.listPairs().some((pair) => pair.id.startsWith(`${job.id}-g`))).toBe(true);
    const convertLoss = gapConvert(run.q1, run.qty) * 0.002;
    expect(job.feeSoFarUsd).toBeCloseTo(twap.store.listPairs().length + convertLoss, 6);
  });

  it.each([
    [50, { price: 1.1, drain: 3 }],
    [6_000_000, { price: 1.1, drain: 100_000 }],
  ])('at $%d a slice 1 reopen Gate rejects with no margin label, while live free margin is short of its bare need, gets a retry Convert and fills', async (usd, move) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), cashPerCoin: 1e6, rejectReopen: { label: 'ORDER_REJECTED', ...move } });
    await run.h.run();
    expect(run.events.slice(0, 4)).toEqual([`close ${run.q1}`, `quote ${gapConvert(run.q1, run.qty)}`, `reopen ${run.q1}`, 'reopen rejected']);
    expect(run.events[4]).toMatch(/^quote \d/);
    expect(run.events.slice(5)).toContain(`reopen ${run.q1}`);
    expect(run.h.jobs.read()).toMatchObject({ status: 'done', retryConverts: 1, notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d a slice 1 reopen Gate rejects with a margin label gets a retry Convert and fills', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), cashPerCoin: 3_000, rejectReopen: { label: 'INSUFFICIENT_MARGIN' } });
    await run.h.run();
    expect(run.events[3]).toBe('reopen rejected');
    expect(run.events[4]).toMatch(/^quote \d/);
    expect(run.h.jobs.read()).toMatchObject({ status: 'done', retryConverts: 1, notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d a reopen Gate refuses for margin while its free margin looks enough Converts the whole need plus 5 percent once, then reopens', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), cashPerCoin: 3_000, rejectReopen: { label: 'INSUFFICIENT_MARGIN' } });
    await run.h.run();
    const job = run.h.jobs.read()!;
    expect(run.events.slice(2, 4)).toEqual([`reopen ${run.q1}`, 'reopen rejected']);
    expect(retryAmounts(job)).toEqual([gapConvert(run.q1, run.qty), retryWhole(run.q1, run.qty)]);
    expect(run.events.slice(4).find((event) => !event.startsWith('quote '))).toBe(`reopen ${run.q1}`);
    expect(job).toMatchObject({ status: 'done', retryConverts: 1, notHedgedQty: 0 });
  });

  it.each([
    [50, 11.3],
    [6_000_000, 400_000],
  ])('at $%d a margin-refused reopen whose whole need is more than the cash left Converts only the %d cash, then reopens', async (usd, left) => {
    const qty = qty0(usd);
    const q1 = lots(qty * 0.3);
    const cashPerCoin = (left + gapConvert(q1, qty) - roomy(usd)) / q1;
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), cashPerCoin, strictCash: true, rejectReopen: { label: 'INSUFFICIENT_MARGIN' } });
    await run.h.run();
    const job = run.h.jobs.read()!;
    const amounts = retryAmounts(job);
    expect(cashPerCoin).toBeGreaterThan(0);
    expect(amounts).toHaveLength(2);
    expect(amounts[1]).toBeGreaterThan(left - 0.02);
    expect(amounts[1]).toBeLessThanOrEqual(left);
    expect(amounts[1]).toBeLessThan(retryWhole(q1, qty));
    expect(run.events.some((event) => event.startsWith('convert refused'))).toBe(false);
    expect(run.gate.cash).toBeLessThan(0.01);
    expect(job).toMatchObject({ status: 'done', retryConverts: 1, notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d a slice 1 reopen Gate rejects with no margin label while free margin covers it halts naming the open leg, with no Convert', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), rejectReopen: { label: 'ORDER_REJECTED' } });
    await run.h.run();
    expect(run.events.slice(2)).toEqual([`reopen ${run.q1}`, 'reopen rejected']);
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'not-hedged', retryConverts: 0, notHedgedQty: run.q1 });
  });

  it.each([50, 6_000_000])('at $%d a Convert before slice 1 blocked by a margin ratio under 103%% pauses with the ratio as the cause, not cash', async (usd) => {
    const qty = qty0(usd);
    const im = 2 * qty * PER_COIN + qty * PER_COIN;
    const run = gateRun({ usd, first: 'before', free: () => 0, cash: roomy(usd), perCoin: PER_COIN, book: { mb: 1.02 * im, im, hedgeIm: qty * PER_COIN, debt: 1e9 } });
    await run.h.run();
    const halted = run.h.jobs.read()!;
    const leg = halted.realize!.legs[0];
    expect(run.events).toEqual([]);
    expect(halted).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.gapSwitched(leg, leg.margin!.firstQty, 'ratio'), notHedgedQty: 0 });
    expect(halted.haltReason).toContain('margin ratio is under 103%');
  });

  it.each([50, 6_000_000])('at $%d the backup Convert runs from the wallet whose cash can pay the other wallet debt, not the one with only uPnL', async (usd) => {
    const edit = (body: Body): Body => {
      body.body.assets[0] = { ...body.body.assets[0], balance: String(10 * usd + 1_000), equity: String(10 * usd + 1_000) } as (typeof body.body.assets)[number];
      body.body.assets[2] = { ...body.body.assets[2], liability: String(10 * usd + 1_000), borrowingInitialMargin: String(2 * usd + 200) } as (typeof body.body.assets)[number];
      return body;
    };
    const { h, events } = gateRun({ usd, first: null, free: () => 0, cash: 0, accountEdit: edit });
    await h.run();
    expect(events[0]).toMatch(/^quote /);
    expect(h.jobs.read()?.steps.find((step) => step.retry?.reason === 'fallback')).toMatchObject({ from: 'CROSSEX', to: 'HYPERLIQUID' });
  });

  it.each([50, 6_000_000])('at $%d a reopen part that filled before a restart counts against the gap shown on the halt', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    run.failQuotes(1);
    await run.h.run();
    const halted = run.h.jobs.read()!;
    const half = lots(run.q1 / 2);
    run.gate.free = 1e12;
    const twap = (run.h.deps as Parameters<typeof applyFix>[0]).twap!;
    await twap.createChild({ id: `${halted.id}-g${halted.tagCount}`, a: { symbol: HL_ETH, side: 'SELL' }, b: null, qty: String(half), execution: 'taker' });
    markOpenGap(twap.store, halted);
    expect(halted.notHedgedQty).toBe(Number((run.q1 - half).toFixed(4)));
  });

  it.each([
    [50, 'maker'],
    [6_000_000, 'maker'],
    [50, 'market'],
    [6_000_000, 'market'],
  ] as const)('at $%d with %s execution the in-gap slice 1 close follows the setting, alone and reduce-only, and the reopen after the Convert is a taker order', async (usd, exec) => {
    const { h, engine, events, gate, qty } = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), exec });
    await h.run();
    const first = events[0].slice('close '.length);
    const held = Number((2 * qty).toFixed(4)) - Number(first);
    const close = engine.requests[0];
    expect(close).toMatchObject({ b: null, a: { side: 'BUY', reduceOnly: true }, qty: first, execution: exec === 'maker' ? 'maker' : 'taker' });
    if (exec === 'maker') expect(close).toMatchObject({ pricePolicy: 'touch', timeoutSec: 300 });
    else expect(close.pricePolicy).toBeUndefined();
    expect(events[1]).toBe(`quote ${gapConvertHeld(Number(first), held)}`);
    expect(engine.requests.find((req) => req.b === null && !req.a.reduceOnly)).toMatchObject({ qty: first, execution: 'taker' });
    expect(gate.closed).toBe(0);
    expect(h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d a slice 1 maker close that part fills, then sends the rest taker after the wait, counts both parts and reopens the whole slice', async (usd) => {
    const { h, engine, events, gate } = gateRun({
      usd,
      first: 'gap',
      free: shortFree,
      cash: roomy(usd),
      exec: 'maker',
      closeOut: (filled, index) => (index === 0 ? { a: String(lots(filled / 3)), kind: 'maker', after: String(Number((filled - lots(filled / 3)).toFixed(4))) } : {}),
    });
    await h.run();
    const first = Number(events[0].slice('close '.length));
    expect(engine.requests[0].execution).toBe('maker');
    expect(events.filter((event) => event.startsWith('close '))).toHaveLength(1);
    expect(events.filter((event) => event.startsWith('reopen '))).toEqual([`reopen ${first}`]);
    expect(h.jobs.read()?.realize?.legs[0].margin?.firstQty).toBe(first);
    expect(gate.closed).toBe(0);
    expect(h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d a restart while the slice 1 maker close rests stops it at boot, counts the part that filled as the gap, and Resume finishes the gap', async (usd) => {
    let crashed = false;
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), exec: 'maker', closeFill: (size, index) => (index === 0 ? lots(size / 3) : size), closeOut: (_filled, index) => (index === 0 ? { mode: 'OPENING' } : {}) });
    const sleep = run.h.deps.sleep;
    Object.assign(run.h.deps, {
      sleep: async (ms: number) => {
        if (run.events.length > 0 && !crashed) {
          crashed = true;
          throw new Error('process died');
        }
        return sleep(ms);
      },
    });
    await run.h.run().catch(() => undefined);
    const part = lots(Number(run.events[0].slice('close '.length)) / 3);
    expect(run.engine.requests[0]).toMatchObject({ b: null, execution: 'maker' });
    await cancelRestingLead(run.h.deps, run.h.jobs.read()!);
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'restart', haltReason: HALT_TEXT.restartGap, notHedgedQty: part });
    await run.h.resume();
    expect(run.events.filter((event) => event.startsWith('reopen '))[0]).toBe(`reopen ${part}`);
    expect(run.gate.closed).toBe(0);
    expect(run.h.jobs.read()?.notHedgedQty).toBe(0);
  });


  it.each([
    ['a switch to the gap', 50, 'before' as const, (run: ReturnType<typeof gateRun>): void => void (run.gate.cash = 9)],
    ['a slice 1 that grew', 6_000_000, 'gap' as const, (run: ReturnType<typeof gateRun>): void => void (run.gate.cash *= 0.7)],
  ])('after a pause for %s at $%d, a Resume that halts on low quotes keeps the limit, so the next Resume with a larger live size pauses again', async (_label, usd, first, squeeze) => {
    const run =
      first === 'before'
        ? gateRun({ usd, first, free: shortFree, cash: roomy(usd), beforeAmount: 2 * roomy(usd) + 100 })
        : gateRun({ usd, first, free: shortFree, cash: 0.02 * usd, firstQty: lots(qty0(usd) * 0.05) });
    await run.h.run();
    const shown = run.h.jobs.read()!.realize!.legs[0].margin!.firstQty;
    if (first === 'gap') expect(shown).toBe(245.9469);
    for (let n = 0; n < CONVERT_QUOTES_PER_DAY; n += 1) run.h.jobs.noteQuote(run.h.clock.now());
    await run.h.resume();
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.quotesLow(run.h.jobs.read()!.realize!.legs[0]), notHedgedQty: 0 });
    expect(run.h.jobs.read()!.realize!.legs[0].gapPaused).toBe(true);
    await run.h.clock.sleep(86_400_001);
    squeeze(run);
    await run.h.resume();
    const again = run.h.jobs.read()!;
    const now = again.realize!.legs[0].margin!.firstQty;
    if (first === 'gap') expect(now).toBe(387.7527);
    expect(run.events).toEqual([]);
    expect(now).toBeGreaterThan(shown);
    expect(now).toBeLessThanOrEqual(GAP_GROWTH_CAP * shown);
    expect(again).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.gapGrew(again.realize!.legs[0], shown, now), notHedgedQty: 0 });
  });

  it('at $6000000 a $600,000 slice 1 reopen rejected for a non-margin reason, with $548 of noise against a $5,800 spare, halts with no retry Convert', async () => {
    const run = gateRun({ usd: 6_000_000, first: 'gap', free: shortFree, cash: 220_000, firstQty: 200, rejectReopen: { label: 'ORDER_REJECTED', drain: 548 } });
    await run.h.run();
    expect(run.events.slice(0, 4)).toEqual(['close 200', `quote ${gapConvertHeld(200, Number((2 * run.qty).toFixed(4)) - 200)}`, 'reopen 200', 'reopen rejected']);
    expect(run.gate.free - 200 * PER_COIN).toBeGreaterThan(5_000);
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'not-hedged', retryConverts: 0, notHedgedQty: 200 });
  });

  it.each([100_000, 6_000_000])('at $%d when the first backup route reaches 11 USDC but cannot cover the short, the other route funds it', async (usd) => {
    const edit = (body: Body): Body => {
      body.body.assets[0] = { ...body.body.assets[0], balance: String(10 * usd + 1_000), equity: String(10 * usd + 1_000) } as (typeof body.body.assets)[number];
      body.body.assets[2] = { ...body.body.assets[2], liability: String(10 * usd + 1_000), borrowingInitialMargin: String(2 * usd + 200) } as (typeof body.body.assets)[number];
      return body;
    };
    const { h, events } = gateRun({ usd, first: null, free: () => 0, cash: 20, accountEdit: edit });
    await h.run();
    expect(events[0]).toMatch(/^quote /);
    expect(h.jobs.read()?.steps.find((step) => step.retry?.reason === 'fallback')).toMatchObject({ from: 'CROSSEX', to: 'HYPERLIQUID' });
  });

  it.each([50, 6_000_000])('at $%d reopen parts credited after a restart add their fees to the run cost', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    run.failQuotes(1);
    await run.h.run();
    const halted = run.h.jobs.read()!;
    const tag = halted.tagCount;
    const half = lots(run.q1 / 2);
    run.gate.free = 1e12;
    const twap = (run.h.deps as Parameters<typeof applyFix>[0]).twap!;
    twap.readFees = async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, -1]));
    const before = halted.feeSoFarUsd;
    await twap.createChild({ id: `${halted.id}-g${tag}`, a: { symbol: HL_ETH, side: 'SELL' }, b: null, qty: String(half), execution: 'taker' });
    await twap.createChild({ id: `${halted.id}-g${tag + 1}`, a: { symbol: HL_ETH, side: 'SELL' }, b: null, qty: String(Number((run.q1 - half).toFixed(4))), execution: 'taker' });
    const job = await applyFix(run.h.deps, halted, 'unwind');
    expect(job.tagCount).toBe(tag + 2);
    expect(job.feeSoFarUsd).toBe(before + 2);
  });

  it('the slice 1 halts name the coin, so on the second leg they do not say nothing was closed', () => {
    const btc = { base: 'BTC' } as Parameters<typeof REOPEN_HALT.gapNoFit>[0];
    for (const text of [REOPEN_HALT.gapNoFit(btc), REOPEN_HALT.quotesLow(btc), REOPEN_HALT.gapGrew(btc, 1, 2), REOPEN_HALT.gapSwitched(btc, 2), REOPEN_HALT.gapSwitched(btc, 2, 'ratio')]) {
      expect(text).toContain('BTC slice 1');
      expect(text).toContain('No BTC was closed.');
      expect(text).not.toContain('Nothing was closed');
    }
    expect(REOPEN_HALT.fallbackCap).toBe(`Free margin ran short again after ${FALLBACK_CONVERT_CAP} Converts in this run. Both legs are hedged. Add margin, then Resume.`);
  });

  it.each([
    [100_000, 10, 6],
    [6_000_000, 400, 240],
  ])('at $%d a %d ETH gap reopen that fills %d ETH, then an account read that times out, halts on disk with the rest open and calls onHalt', async (usd, size, filled) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), firstQty: size, reopenFill: () => filled, readFailsAfterReopen: true });
    const halts: Job[] = [];
    Object.assign(run.h.deps, { onHalt: (job: Job) => void halts.push(job) });
    await run.h.run();
    expect(run.events.slice(0, 3)).toEqual([`close ${size}`, expect.stringMatching(/^quote /), `reopen ${size}`]);
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', haltKind: 'not-hedged', notHedgedQty: size - filled });
    expect(run.h.jobs.read()?.haltReason).toContain('Gate refused the reopen.');
    expect(halts).toHaveLength(1);
  });

  it.each([50, 6_000_000])('at $%d a reopen part that fills after the halt lowers the open gap when Abandon credits it', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    run.failQuotes(3, 'broken');
    await run.h.run();
    const halted = run.h.jobs.read()!;
    expect(halted).toMatchObject({ status: 'halted', notHedgedQty: run.q1 });
    const half = lots(run.q1 / 2);
    const twap = (run.h.deps as Parameters<typeof applyFix>[0]).twap!;
    await twap.createChild({ id: `${halted.id}-g${halted.tagCount}`, a: { symbol: HL_ETH, side: 'SELL' }, b: null, qty: String(half), execution: 'taker' });
    await endHaltedChildren(run.h.deps, halted);
    await creditGapChild(run.h.deps, halted);
    expect(halted.notHedgedQty).toBe(Number((run.q1 - half).toFixed(4)));
  });

  const restingRun = (usd: number, closeOut: (filled: number, index: number) => ChildOutcome, maker?: Job['maker']) =>
    gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), exec: 'maker', closeFill: (size, index) => (index === 0 ? lots(size / 3) : size), closeOut, maker });
  const firstCloseOf = (events: string[]): number => Number(events[0].slice('close '.length));

  it.each([50, 6_000_000])('at $%d under Never the running job shows the filled part of the resting slice 1 close as not hedged, then 0 after the reopen', async (usd) => {
    const fill = (size: number): number => Math.min(lots(size / 3), 50);
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), exec: 'maker', maker: { takerAfterSec: null, repegBehindBp: null }, closeFill: (size, index) => (index === 0 ? fill(size) : size), closeOut: (_filled, index) => (index === 0 ? { mode: 'OPENING' } : {}) });
    const live = liveJobOf(run.h);
    const tick = run.h.deps.sleep;
    const seen: { status: string; open: number }[] = [];
    let rests = 0;
    Object.assign(run.h.deps, {
      sleep: async (ms: number) => {
        await tick(ms);
        const id = run.engine.requests[0]?.id;
        if (!id || run.engine.store.getPair(id)?.mode !== 'OPENING') return;
        rests += 1;
        if (rests < 3) return;
        seen.push({ status: live().status, open: live().notHedgedQty });
        run.engine.store.updatePair(id, { mode: 'DONE' });
      },
    });
    await run.h.run();
    const part = fill(run.q1);
    if (usd === 6_000_000) expect(part).toBe(50);
    expect(seen).toEqual([{ status: 'running', open: part }]);
    expect(run.events.filter((event) => event.startsWith('reopen '))).toEqual([`reopen ${part}`]);
    expect(run.h.jobs.read()?.notHedgedQty).toBe(0);
  });

  it.each([50, 6_000_000])('at $%d a Pause while the slice 1 maker close rests stops it, counts the part that filled, finishes the gap, then pauses', async (usd) => {
    const ref: { live?: () => Job } = {};
    const run = restingRun(usd, (_filled, index) => {
      if (index !== 0) return {};
      ref.live!().pauseRequested = true;
      return { mode: 'OPENING' };
    }, { takerAfterSec: 600, repegBehindBp: 5 });
    ref.live = liveJobOf(run.h);
    await run.h.run();
    const part = lots(firstCloseOf(run.events) / 3);
    expect(run.engine.requests[0]).toMatchObject({ b: null, execution: 'maker', timeoutSec: 600 });
    expect(run.engine.modes.some((mode) => mode.endsWith(':STOPPING'))).toBe(true);
    expect(run.events.filter((event) => event.startsWith('reopen '))).toEqual([`reopen ${part}`]);
    expect(run.gate.closed).toBe(0);
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', paused: true, notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d a slice 1 maker close the engine stops with a part filled counts the part, Converts for it, and reopens it', async (usd) => {
    const run = restingRun(usd, (_filled, index) => (index === 0 ? { mode: 'STOPPING' } : {}));
    await run.h.run();
    const part = lots(firstCloseOf(run.events) / 3);
    expect(run.engine.requests[0]).toMatchObject({ b: null, execution: 'maker' });
    expect(run.events.filter((event) => event.startsWith('reopen ')).slice(0, 1)).toEqual([`reopen ${part}`]);
    expect(run.gate.closed).toBe(0);
    expect(run.h.jobs.read()?.notHedgedQty).toBe(0);
  });

  it.each([50, 6_000_000])('at $%d an Abandon after the run halted with the slice 1 maker close resting stops the close, counts the part, and shows it as an open gap', async (usd) => {
    let crashed = false;
    const run = restingRun(usd, (_filled, index) => (index === 0 ? { mode: 'OPENING' } : {}));
    const sleep = run.h.deps.sleep;
    Object.assign(run.h.deps, {
      sleep: async (ms: number) => {
        if (run.events.length > 0 && !crashed) {
          crashed = true;
          throw new Error('process died');
        }
        return sleep(ms);
      },
    });
    await run.h.run().catch(() => undefined);
    const part = lots(firstCloseOf(run.events) / 3);
    await cancelRestingLead(run.h.deps, run.h.jobs.read()!);
    const job = run.h.jobs.read()!;
    await run.h.deps.sleep(1);
    await endHaltedChildren(run.h.deps, job);
    await creditGapChild(run.h.deps, job);
    expect(run.engine.store.listPairs({ activeOnly: true })).toEqual([]);
    expect(job.realize?.legs[0].filledQty).toBe(part);
    expect(job.notHedgedQty).toBe(part);
    expect(run.events.filter((event) => event.startsWith('reopen '))).toEqual([]);
  });

  it.each([100_000, 6_000_000])('at $%d slice 1 and its 3 extra closes share one 300 s taker-after: each extra rests only what is left, then goes taker', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: 0.033 * usd, exec: 'maker', closeFill: (size, index) => (index < 3 ? lots(size / 20) : size) });
    const twap = (run.h.deps as Parameters<typeof applyFix>[0]).twap!;
    const create = twap.createChild;
    const closes: { execution: string; timeoutSec?: number | null; restSec: number }[] = [];
    twap.createChild = async (req: DealRequest) => {
      if (req.b === null && req.a.reduceOnly) {
        const restSec = req.execution === 'maker' ? Math.min(req.timeoutSec ?? 0, 100) : 0;
        closes.push({ execution: req.execution, timeoutSec: req.timeoutSec, restSec });
        void run.h.clock.sleep(restSec * 1000);
      }
      return create(req);
    };
    await run.h.run();
    expect(closes, run.events.join(" | ")).toHaveLength(4);
    expect(closes.map((close) => close.timeoutSec)).toEqual([300, 200, 100, undefined]);
    expect(closes.map((close) => close.execution)).toEqual(['maker', 'maker', 'maker', 'taker']);
    expect(closes.reduce((total, close) => total + close.restSec, 0)).toBeLessThanOrEqual(300);
    expect(run.gate.closed).toBe(0);
  });

  it.each([100_000, 6_000_000])('at $%d with taker-after Never, slice 1 and its extra closes rest with no deadline and never turn taker; the reserve uses the 300 s default the planner uses', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: 0.033 * usd, exec: 'maker', maker: { takerAfterSec: null, repegBehindBp: null }, closeFill: (size, index) => (index < 3 ? lots(size / 20) : size) });
    const twap = (run.h.deps as Parameters<typeof applyFix>[0]).twap!;
    const create = twap.createChild;
    const closes: { execution: string; timeoutSec?: number | null }[] = [];
    twap.createChild = async (req: DealRequest) => {
      if (req.b === null && req.a.reduceOnly) closes.push({ execution: req.execution, timeoutSec: req.timeoutSec });
      return create(req);
    };
    await run.h.run();
    expect(closes).toEqual([1, 2, 3, 4].map(() => ({ execution: 'maker', timeoutSec: null })));
    expect(DRIFT_DEFAULT_SEC).toBe(MAKER_REST_MS / 1000);
    expect(closeSecondsOf({ exec: 'maker', takerAfterSec: null })).toBe(DRIFT_DEFAULT_SEC);
    expect(run.h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it.each([100_000, 6_000_000])('at $%d after the slice 1 close ends, the gap Convert reserves only the 30 s still ahead, not the close time again', async (usd) => {
    const { h, events, qty } = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), exec: 'maker' });
    await h.run();
    const first = Number(events[0].slice('close '.length));
    const held = Number((2 * qty).toFixed(4)) - first;
    expect(events[1]).toBe(`quote ${gapConvertHeld(first, held)}`);
    expect(gapConvertHeld(first, held)).toBeLessThan(gapConvertHeld(first, held, 300 + GAP_CONVERT_SEC));
  });

  it.each([
    [50, 'timeout', 3],
    [6_000_000, 'timeout', 3],
    [50, 'transient', 3],
    [6_000_000, 'transient', 3],
    [6_000_000, 'unreachable', 0],
  ] as const)('at $%d three %s failures on the slice 1 gap quote wait and try again, then Convert and reopen with no halt, counting %d of the failed quotes', async (usd, kind, counted) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    run.failQuotes(3, kind);
    await run.h.run();
    expect(run.events.filter((event) => event === 'quote refused')).toHaveLength(3);
    expect(run.events.filter((event) => event.startsWith('reopen '))).toEqual([`reopen ${Number(run.events[0].slice('close '.length))}`]);
    expect(run.h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
    const quotesBeforeReopen = run.events.slice(0, run.events.findIndex((event) => event.startsWith('reopen '))).filter((event) => event.startsWith('quote')).length;
    expect(quotesBeforeReopen).toBe(4);
    expect(run.h.jobs.quotesSince(0)).toBe(run.events.filter((event) => event.startsWith('quote ')).length - 3 + counted);
  });

  it.each([
    [50, 'transient', 5],
    [6_000_000, 'transient', 5],
    [50, 'timeout', 5],
    [6_000_000, 'timeout', 5],
    [6_000_000, 'unreachable', 0],
  ] as const)('at $%d a %s outage on the slice 1 gap quote stops after 5 tries within 120 s, starts no retry Convert, and halts with the leg shown, counting %d quotes', async (usd, kind, counted) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    run.failQuotes(1_000, kind);
    const start = run.h.clock.now();
    await run.h.run();
    const job = run.h.jobs.read()!;
    expect(run.events.filter((event) => event === 'quote refused')).toHaveLength(5);
    expect(run.events.some((event) => event.startsWith('reopen '))).toBe(false);
    expect(run.h.clock.now() - start).toBeLessThanOrEqual(GAP_NET_MS + 60_000);
    expect(job).toMatchObject({ status: 'halted', haltKind: 'margin', retryConverts: 0, notHedgedQty: run.q1 });
    expect(job.haltReason).toContain('Gate did not answer the Convert quote.');
    expect(job.haltReason).toContain(`${run.q1} ETH smaller`);
    expect(run.h.jobs.quotesSince(0)).toBe(counted);
  });

  it.each([50, 6_000_000])('at $%d after a gap quote outage halts, Resume gets the full 5 tries again, so 4 more failures still Convert and reopen', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    run.failQuotes(1_000, 'transient');
    await run.h.run();
    expect(run.h.jobs.read()?.haltReason).toContain(HALT_TEXT.convertUnreachable);
    const halted = run.events.length;
    run.failQuotes(4, 'transient');
    await run.h.resume();
    const after = run.events.slice(halted);
    expect(after.filter((event) => event === 'quote refused')).toHaveLength(4);
    expect(after.filter((event) => /^quote \d/.test(event)).reduce((total, event) => total + Number(event.slice(6)), 0)).toBeGreaterThanOrEqual(gapConvert(run.q1, run.qty));
    expect(after).toContain(`reopen ${run.q1}`);
    expect(run.h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d when the gap quote never answers but free margin already covers the reopen, it reopens once with no Convert', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: (q1) => 20 * q1, cash: usd === 50 ? roomy(usd) : 9, cashPerCoin: 1e6 });
    run.failQuotes(5, 'transient');
    await run.h.run();
    const reopenAt = run.events.findIndex((event) => event.startsWith('reopen '));
    expect(run.events.slice(0, reopenAt).filter((event) => event === 'quote refused')).toHaveLength(5);
    expect(run.events.slice(0, reopenAt).some((event) => /^quote \d/.test(event))).toBe(false);
    expect(run.events[0]).toMatch(/^close /);
    expect(run.events.filter((event) => event.startsWith('reopen '))).toEqual([`reopen ${firstCloseOf(run.events)}`]);
    expect(run.h.jobs.read()).toMatchObject({ retryConverts: 0, notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d a Pause during the gap quote wait stops the tries at once', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd) });
    run.failQuotes(1_000, 'transient');
    const live = liveJobOf(run.h);
    const tick = run.h.deps.sleep;
    Object.assign(run.h.deps, {
      sleep: async (ms: number) => {
        await tick(ms);
        if (run.events.includes('quote refused')) live().pauseRequested = true;
      },
    });
    await run.h.run();
    expect(run.events.filter((event) => event === 'quote refused')).toHaveLength(1);
    expect(run.h.jobs.read()).toMatchObject({ status: 'halted', retryConverts: 0, notHedgedQty: run.q1 });
  });

  it.each([50, 6_000_000])('at $%d a planned gap whose cash now covers a hedged Convert before slice 1 with 10 percent headroom runs that Convert, then a hedged slice 1', async (usd) => {
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: 9 + 0.2 * usd + 5_000 });
    await run.h.run();
    const quote = Number(run.events[0].slice('quote '.length));
    expect(run.events[0]).toMatch(/^quote \d/);
    expect(run.events[1]).toBe(`pair ${run.q1}`);
    expect(1.1 * quote).toBeLessThanOrEqual(9 + 0.2 * usd + 5_000);
    expect(run.events.some((event) => event.startsWith('close ') || event.startsWith('reopen '))).toBe(false);
    expect(run.h.jobs.read()?.realize?.legs[0].margin).toMatchObject({ at: 'before', amount: quote, firstQty: run.q1 });
    expect(run.h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d the rest of a leg Convert under 11 USDC is skipped when the debt left is 10.99, under the minimum', async (usd) => {
    const { h, events, gate } = gateRun({ usd, first: 'before', free: () => 1e3 * usd, cash: 2_000, beforeAmount: 500, convertAmount: 505 });
    gate.debt = 500 * 0.998 + 10.99;
    await h.run();
    expect(events.filter((event) => event.startsWith('quote '))).toEqual(['quote 500']);
    expect(h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it.each([50, 6_000_000])('at $%d the rest of a leg Convert under 11 USDC is skipped when the debt left is under 11', async (usd) => {
    const { h, events, gate } = gateRun({ usd, first: 'before', free: () => 1e3 * usd, cash: 2_000, beforeAmount: 500, convertAmount: 505 });
    gate.debt = 505;
    await h.run();
    expect(events.filter((event) => event.startsWith('quote '))).toEqual(['quote 500']);
    expect(h.jobs.read()).toMatchObject({ status: 'done', notHedgedQty: 0 });
  });

  it('a fallback never Converts into a wallet with no borrow row, so it halts hedged', async () => {
    const { h, events } = gateRun({ usd: 100_000, first: null, free: () => 0, cash: 1e7, noDebtRow: true });
    await h.run();
    expect(events).toEqual([]);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.marginLow, notHedgedQty: 0, fallbackConverts: 0 });
  });

  it.each([
    [10, 5],
    [2, 2],
  ])('a fallback with %d slices left covers the next %d slices', async (slices, ahead) => {
    const { h, events, qty } = gateRun({ usd: 6_000_000, first: null, free: () => 0, cash: 1e7, slices });
    await h.run();
    const slice = lots(qty / slices);
    const perSlice = reserveAt(slice, 2 * qty, false) + (slice * MARK * TAKER_FEE_BP) / 10_000;
    const total = quotesBefore(events, 'pair').reduce((sum, amount) => sum + Math.round(amount * 100), 0);
    expect(Math.abs(total - Math.round(ceilCents((ahead * perSlice) / LIFT) * 100))).toBeLessThanOrEqual(1);
  });

  it.each([5_000, 6_000_000])('at $%d the sixth short slice in one run halts hedged at the fallback cap', async (usd) => {
    const { h, events } = gateRun({ usd, first: null, free: () => 0, cash: 1e7, drainPairs: true });
    await h.run();
    expect(events.filter((event) => event.startsWith('quote')).length).toBeGreaterThanOrEqual(FALLBACK_CONVERT_CAP);
    expect(events.filter((event) => event.startsWith('pair'))).toHaveLength(FALLBACK_CONVERT_CAP);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.fallbackCap, haltKind: 'margin', notHedgedQty: 0, fallbackConverts: FALLBACK_CONVERT_CAP });
  });

  it('under a 103% margin ratio the fallback Converts nothing and halts hedged', async () => {
    const { h, events } = gateRun({ usd: 100_000, first: null, free: () => 0, cash: 1e7, ratio: 1.01 });
    await h.run();
    expect(events).toEqual([]);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.ratioLow, notHedgedQty: 0 });
  });

  it('under a 103% margin ratio the planned pre-Convert falls to the gap path, and halts hedged when that does not fit either', async () => {
    const { h, events } = gateRun({ usd: 100_000, first: 'before', free: () => 0, cash: 1e7, ratio: 1.01 });
    expect(h.jobs.read()?.steps[0]).toMatchObject({ name: 'Convert', leg: HL_ETH });
    await h.run();
    expect(events).toEqual([]);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: REOPEN_HALT.gapNoFit(h.jobs.read()!.realize!.legs[0]), notHedgedQty: 0 });
  });

  it('after a debt flip the fallback pays the wallet that now owes, from the one with equity', async () => {
    const venue = sliceVenue();
    let converted = false;
    const send = venue.handlers.createCrossexConvertOrder as (...args: unknown[]) => Promise<unknown>;
    venue.handlers.createCrossexConvertOrder = (async (...args: unknown[]) => {
      converted = true;
      return send(...args);
    }) as typeof venue.handlers.createCrossexConvertOrder;
    venue.handlers.getCrossexAccount = (async () => withDebt(account({ usdt: 1_000, hyperliquid: 0, availableMargin: converted ? 1e9 : 0 }), '0', '500')) as typeof venue.handlers.getCrossexAccount;
    const h = sliceRun(venue, { exec: 'market', sliceUsd: 3_000, leg: { qty: 3 } });
    childEngine(h);
    await h.run();
    expect(h.sent('createCrossexConvertQuote')[0].crossexConvertQuoteRequest).toMatchObject({ fromCoin: 'USDT', toCoin: 'USDC' });
    expect(h.jobs.read()).toMatchObject({ status: 'done', fallbackConverts: 1 });
  });

  it('a reverse fallback after a debt flip leaves the leg own forward Convert untouched', async () => {
    const venue = sliceVenue();
    let converted = false;
    const send = venue.handlers.createCrossexConvertOrder as (...args: unknown[]) => Promise<unknown>;
    venue.handlers.createCrossexConvertOrder = (async (...args: unknown[]) => {
      converted = true;
      return send(...args);
    }) as typeof venue.handlers.createCrossexConvertOrder;
    venue.handlers.getCrossexAccount = (async () => withDebt(account({ usdt: 1_000, hyperliquid: 0, availableMargin: converted ? 1e9 : 0 }), '0', '500')) as typeof venue.handlers.getCrossexAccount;
    const h = sliceRun(venue, { exec: 'market', sliceUsd: 3_000, leg: { qty: 3, convert: { amount: 9_000, count: 1, feeUsd: 18 } } });
    const planned = () => h.jobs.read()!.steps.find((step) => step.name === 'Convert' && step.from === 'HYPERLIQUID' && !step.retry)?.planned;
    expect(planned()).toBe(9_000);
    childEngine(h);
    await h.run();
    expect(h.sent('createCrossexConvertQuote')[0].crossexConvertQuoteRequest).toMatchObject({ fromCoin: 'USDT', toCoin: 'USDC' });
    expect(h.jobs.read()?.fallbackConverts).toBe(1);
    expect(planned()).toBe(9_000);
  });

  it.each([
    [5, '2', '0.8', 1.2],
    [60, '40', '16', 24],
  ])('Abandon on a stopping two-leg %d ETH slice child places its owed hedge, so nothing is left open', async (slice, a, b, owed) => {
    const h = sliceRun(sliceVenue(), { exec: 'maker', sliceUsd: slice * 3_000, leg: { qty: slice } });
    const live = liveJobOf(h);
    const engine = childEngine(h, () => ({ a, b, mode: 'OPENING' }));
    const tick = h.deps.sleep;
    Object.assign(h.deps, {
      sleep: async (ms: number) => {
        await tick(ms);
        if (engine.requests.length > 0) live().status = 'halted';
      },
    });
    await h.run();
    const job = live();
    await cancelRestingLead(h.deps, job);
    const id = engine.requests[0].id;
    expect(engine.store.getPair(id)?.mode).toBe('STOPPING');
    expect(job.notHedgedQty).toBeCloseTo(owed, 9);
    await endHaltedChildren(h.deps, job);
    const pair = engine.store.getPair(id)!;
    expect(pair.mode).toBe('DONE');
    expect(pair.hedgeNotBefore).not.toBe(Number.MAX_SAFE_INTEGER);
    expect(project(pair, engine.store.listOrders(id)).bFilled).toBe(a);
    expect(job).toMatchObject({ notHedgedQty: 0, follow: null });
  });

  it.each([50, 6_000_000])('at $%d Abandon on a stopping one-leg slice 1 gap close holds it and keeps its filled part visible', async (usd) => {
    const fill = (size: number): number => lots(size / 3);
    const run = gateRun({ usd, first: 'gap', free: shortFree, cash: roomy(usd), exec: 'maker', maker: { takerAfterSec: null, repegBehindBp: null }, closeFill: (size, index) => (index === 0 ? fill(size) : size), closeOut: (_filled, index) => (index === 0 ? { mode: 'OPENING' } : {}) });
    const live = liveJobOf(run.h);
    const tick = run.h.deps.sleep;
    Object.assign(run.h.deps, {
      sleep: async (ms: number) => {
        await tick(ms);
        if (run.engine.requests.length > 0) live().status = 'halted';
      },
    });
    await run.h.run();
    const job = live();
    await cancelRestingLead(run.h.deps, job);
    const id = run.engine.requests[0].id;
    const part = fill(firstCloseOf(run.events));
    expect(run.engine.store.getPair(id)).toMatchObject({ mode: 'STOPPING', b: null });
    expect(job.notHedgedQty).toBeCloseTo(part, 9);
    await endHaltedChildren(run.h.deps, job);
    expect(run.engine.store.getPair(id)).toMatchObject({ mode: 'DONE', hedgeNotBefore: Number.MAX_SAFE_INTEGER });
    expect(job.notHedgedQty).toBeCloseTo(part, 9);
    expect(run.events.filter((event) => event.startsWith('reopen '))).toEqual([]);
  });

  it.each([
    [6_000, 0],
    [1_000, 2_000],
  ])('a profit stop leaves the planned total times the closed share, less the %d already converted', async (already, rest) => {
    let entry = '3100';
    const venue = sliceVenue();
    venue.handlers.listCrossexPositions = async () => ({ body: [{ symbol: HL_ETH, positionQty: '-12.2', initialMargin: '2440', entryPrice: entry, markPrice: '3000' }] });
    const h = sliceRun(venue, {
      exec: 'market',
      sliceUsd: 3_000,
      leg: { qty: 3, convert: { amount: 9_000, count: 1, feeUsd: 18 } },
      edit: (job) => {
        const done = { ...asRealize(convertSteps('HYPERLIQUID', 'CROSSEX', already))[0], status: 'done' as const, qty: already * 0.998, doneAt: 0, leg: HL_ETH, retry: { reason: 'margin' as const, convertAmount: already } };
        job.steps.unshift(done);
        job.stepIndex = 1;
      },
    });
    childEngine(h, () => {
      entry = '3002.9';
      return {};
    });
    await h.run();
    const job = h.jobs.read()!;
    expect(job.profitStops).toHaveLength(1);
    const after = job.steps.slice(2).filter((step) => step.name === 'Convert').reduce((total, step) => total + (step.planned ?? 0), 0);
    expect(after).toBeCloseTo(rest, 2);
  });
});

// Golden runs, recorded before the slices moved out of runJob onto the shared
// slice engine: every child request, Gate call count and the saved job must
// stay the same.
describe('golden: Realize and Delever slices', () => {
  beforeEach(() => {
    vi.mocked(closeBorosLegs).mockReset();
    vi.mocked(closeBorosLegs).mockImplementation(async (_deps, input) => {
      input.onSend?.(input.legs.map((leg) => ({ marketId: leg.marketId, midApr: null, walkApr: null })));
      return { filled: input.legs, rest: input.legs.map((leg) => ({ marketId: leg.marketId, size: 0 })), held: [] };
    });
  });
  const goldenOf = (h: ReturnType<typeof sliceRun>, engine: ReturnType<typeof childEngine>) => ({
    requests: engine.requests,
    modes: engine.modes,
    pairs: engine.store.listPairs().map((pair) => ({ id: pair.id, mode: pair.mode, hedgeNotBefore: pair.hedgeNotBefore })),
    calls: Object.fromEntries(Object.entries(h.calls).map(([name, list]) => [name, list.length])),
    halts: h.onHalt.mock.calls.length,
    job: h.jobs.read(),
  });
  const borosOn = (h: ReturnType<typeof sliceRun>) =>
    Object.assign(h.deps, { boros: { deps: {} as BorosCloseDeps, address: '0x00000000000000000000000000000000000000a1', collateralUsd: async () => 3000 } });
  const withProfit = (venue: ReturnType<typeof sliceVenue>, entry = '3100') => {
    venue.handlers.listCrossexPositions = async () => ({ body: [{ symbol: HL_ETH, positionQty: '-12.2', initialMargin: '2440', entryPrice: entry, markPrice: '3000' }] });
    return venue;
  };

  it.each(['market', 'maker'] as const)('a %s Realize in slices', async (exec) => {
    const h = sliceRun(withProfit(sliceVenue()), { exec, sliceUsd: 10_000 });
    const engine = childEngine(h);
    await h.run();
    expect(goldenOf(h, engine)).toMatchSnapshot();
  });

  it('a Realize TWAP on two legs', async () => {
    const venue = sliceVenue();
    venue.handlers.listCrossexPositions = seq({ body: [{ symbol: HL_ETH, positionQty: '-12.2', initialMargin: '2440' }, { symbol: GATE_ETH, positionQty: '-10', initialMargin: '2000' }] });
    const gate = sliceLeg({ symbol: GATE_ETH, exchange: 'GATE', pool: 'CROSSEX', qty: 3, positionQty: 10 });
    const twap = { durationSec: 300, intervalSec: 60, slices: 5, legs: [{ symbol: HL_ETH, slices: 2 }, { symbol: GATE_ETH, slices: 3 }] };
    const h = sliceRun(venue, {
      exec: 'maker',
      edit: (job) => {
        Object.assign(job, newJob({ route: 'loop', steps: [], amount: 0, costUsd: 0, target: [], userId: null, kind: 'realize', exec: 'maker', sliceUsd: 3_000, realize: realizeOf(sliceLeg({ qty: 1 }), gate), twap }, job.createdAt));
      },
    });
    const engine = childEngine(h);
    await h.run();
    expect(goldenOf(h, engine)).toMatchSnapshot();
  });

  it('a Realize whose hedge Gate refuses runs retry Converts until the cap', async () => {
    const h = sliceRun(sliceVenue(), { exec: 'market', sliceUsd: 3_000 });
    const engine = childEngine(h, hedgeRefused);
    await h.run();
    expect(goldenOf(h, engine)).toMatchSnapshot();
  });

  it('a Realize hedge refused once, then filled after one retry Convert', async () => {
    const h = sliceRun(sliceVenue(), { exec: 'market', sliceUsd: 3_000 });
    const engine = childEngine(h, (req, index) => (index === 0 ? hedgeRefused(req) : {}));
    await h.run();
    expect(goldenOf(h, engine)).toMatchSnapshot();
  });

  it('a Realize child that halts on an error', async () => {
    const h = sliceRun(sliceVenue(), { exec: 'market', sliceUsd: 3_000 });
    const engine = childEngine(h, (_req, index) => (index === 1 ? { a: '1', b: '1', mode: 'HALTED', reason: undefined } : {}));
    await h.run();
    expect(goldenOf(h, engine)).toMatchSnapshot();
  });

  it('a Realize paused mid run, then resumed', async () => {
    const h = sliceRun(sliceVenue(), { exec: 'market' });
    const live = liveJobOf(h);
    const engine = childEngine(h, (_req, index) => {
      if (index === 0) live().pauseRequested = true;
      return {};
    });
    await h.run();
    const paused = structuredClone(goldenOf(h, engine));
    await h.resume();
    expect({ paused, resumed: goldenOf(h, engine) }).toMatchSnapshot();
  });

  it('a Realize that stops for profit', async () => {
    let entry = '3100';
    const venue = sliceVenue();
    venue.handlers.listCrossexPositions = async () => ({ body: [{ symbol: HL_ETH, positionQty: '-12.2', initialMargin: '2440', entryPrice: entry, markPrice: '3000' }] });
    const h = sliceRun(venue, { exec: 'market', sliceUsd: 3_000, leg: { qty: 3 } });
    const engine = childEngine(h, () => {
      entry = '3002.9';
      return {};
    });
    await h.run();
    expect(goldenOf(h, engine)).toMatchSnapshot();
  });

  it('a Realize margin top-up after a refused send', async () => {
    const h = sliceRun(sliceVenue(), { exec: 'market', sliceUsd: 3_000 });
    const engine = childEngine(h, (_req, index) => (index === 0 ? { refuse: marginRefusal() } : {}));
    await h.run();
    expect(goldenOf(h, engine)).toMatchSnapshot();
  });

  it.each(['market', 'maker'] as const)('a %s Delever with a Boros share', async (exec) => {
    const h = sliceRun(sliceVenue(), { delever: deleverAt(5), sliceUsd: 7_500, exec });
    const engine = childEngine(h);
    borosOn(h);
    await h.run();
    expect(goldenOf(h, engine)).toMatchSnapshot();
  });

  it('a Delever TWAP closes the Boros share after each slice', async () => {
    const h = sliceRun(sliceVenue(), {
      delever: deleverAt(5),
      exec: 'market',
      edit: (job) => {
        Object.assign(job, newJob({ route: 'loop', steps: [], amount: 0, costUsd: 0, target: [], userId: null, kind: 'delever', exec: 'market', sliceUsd: 7_500, realize: null, delever: deleverAt(5), twap: { durationSec: 180, intervalSec: 60, slices: 3 } }, job.createdAt));
      },
    });
    const engine = childEngine(h);
    borosOn(h);
    await h.run();
    expect(goldenOf(h, engine)).toMatchSnapshot();
  });

  it('a Delever whose hedge Gate refuses halts on the hedge', async () => {
    const h = sliceRun(sliceVenue(), { delever: deleverAt(5), sliceUsd: 7_500, exec: 'market' });
    const engine = childEngine(h, (req, index) => (index === 1 ? hedgeRefused(req) : {}));
    borosOn(h);
    await h.run();
    expect(goldenOf(h, engine)).toMatchSnapshot();
  });

  it('a 100% Delever closes the extra on one leg', async () => {
    const venue = sliceVenue();
    let engine: ReturnType<typeof childEngine> | null = null;
    const done = (symbol: string): number => (engine ? filledOn(engine, symbol) : 0);
    venue.handlers.listCrossexRuleSymbols = seq({
      body: [
        { symbol: HL_ETH, state: 'live', lotSize: '0.00001', minSize: '0.00001', minNotional: '10', tickSize: '0.1', businessType: 'FUTURE' },
        { symbol: GATE_ETH, state: 'live', lotSize: '0.0001', minSize: '0.0001', minNotional: '0', tickSize: '0.1', businessType: 'FUTURE' },
      ],
    });
    venue.handlers.listCrossexPositions = async () => ({
      body: [
        { symbol: HL_ETH, positionQty: String(0.01659 - done(HL_ETH)), initialMargin: '1' },
        { symbol: GATE_ETH, positionQty: String(-(0.0166 - done(GATE_ETH))), initialMargin: '1' },
      ],
    });
    const whole: DeleverJobInput = {
      makerLeg: 0,
      legs: [
        { symbol: HL_ETH, exchange: 'HYPERLIQUID', base: 'ETH', side: 'LONG', before: 0.01659, after: 0, closeQty: 0.0165, closeAll: true },
        { symbol: GATE_ETH, exchange: 'GATE', base: 'ETH', side: 'SHORT', before: 0.0166, after: 0, closeQty: 0.0165, closeAll: true },
      ],
      boros: [{ marketId: 7, before: 0.01659, after: 0, closeSize: 0.01659 }],
    };
    const h = sliceRun(venue, { delever: whole, sliceUsd: 1_000, exec: 'market', book: () => bookAt(94_999.9, 95_000.1) });
    engine = childEngine(h);
    borosOn(h);
    await h.run();
    expect(goldenOf(h, engine)).toMatchSnapshot();
  });
});

describe('Realize, then the transfer it hands on to', () => {
  const THEN: NonNullable<Job['then']> = { goal: 'repay', route: 'convert', shownCostUsd: 0.3, state: 'pending' };
  const routeSteps: PlannedStep[] = [{ ...convert(100), from: 'HYPERLIQUID', to: 'CROSSEX' }];
  const planned: PlanNext = { kind: 'steps', route: 'convert', steps: routeSteps, costUsd: 0.2, amount: 100, debtLeftUsd: 25, target: [], routeImpactUsd: 0, priceGainUsd: 0, idleSaleUsd: 0 };
  const thenRun = (planNext?: RunnerDeps['planNext'], venue = sliceVenue()) => {
    const h = sliceRun(venue, {
      exec: 'market',
      edit: (job) => {
        job.then = { ...THEN };
      },
    });
    const engine = childEngine(h);
    if (planNext) Object.assign(h.deps, { planNext });
    return { h, engine };
  };
  const shape = (job: Job) => job.steps.map((step) => [step.name, step.phase, step.status]);

  it('adds the route steps once the Realize is done and runs them in the same job, booking their cost apart', async () => {
    const planNext = vi.fn(async (): Promise<PlanNext> => planned);
    const { h, engine } = thenRun(planNext);
    await h.run();
    const job = h.jobs.read()!;
    expect(planNext).toHaveBeenCalledTimes(1);
    expect(engine.requests).toHaveLength(2);
    expect(shape(job)).toEqual([
      ['Slices', 'realize', 'done'],
      ['Convert', 'route', 'done'],
    ]);
    expect(job).toMatchObject({ status: 'done', then: { state: 'started', route: 'convert', costUsd: 0.2, amount: 100, debtLeftUsd: 25 } });
    expect(job.routeCostUsd).toBeCloseTo(100 - 100 * 0.998, 6);
    expect(h.count('createCrossexConvertOrder')).toBe(1);
    const plain = thenRun();
    await plain.h.run();
    expect(job.totalCostUsd).toBe(plain.h.jobs.read()!.totalCostUsd);
  });

  it('a route that is closed halts with the reason and one alert, sends nothing, and Resume plans again', async () => {
    const answers: PlanNext[] = [{ kind: 'refused', reason: 'Spot is closed.' }, planned];
    const { h } = thenRun(async () => answers.shift()!);
    await h.run();
    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', paused: false, haltReason: 'Spot is closed.', then: { ...THEN, state: 'planning' } });
    expect(bannerFor(job)).toMatch(/^Realized [\d,.]+ USDC\. The transfer stopped before it started\.$/);
    expect(shape(job)).toEqual([['Slices', 'realize', 'done']]);
    expect(h.onHalt).toHaveBeenCalledTimes(1);
    expect(h.count('createCrossexConvertQuote')).toBe(0);
    await h.resume();
    expect(h.jobs.read()).toMatchObject({ status: 'done', then: { state: 'started' } });
    expect(h.onHalt).toHaveBeenCalledTimes(1);
    expect(h.count('createCrossexConvertOrder')).toBe(1);
  });

  it('a cost halt saves the offer its text names, one alert per halt, and Resume checks the fresh route against it', async () => {
    const offerAt = (shownCostUsd: number): PlanNext => ({ kind: 'refused', reason: `costs ${shownCostUsd}`, offer: { route: 'convert', shownCostUsd, shownMoveUsd: 100 } });
    const seen: unknown[] = [];
    const answers = [offerAt(2), offerAt(4), planned];
    const { h } = thenRun(async (job) => {
      seen.push([job.then?.route, job.then?.shownCostUsd]);
      return answers.shift()!;
    });
    h.jobs.read()!.then!.route = 'mix';
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: 'costs 2', then: { state: 'planning', route: 'convert', shownCostUsd: 2, shownMoveUsd: 100 } });
    await h.resume();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: 'costs 4', then: { state: 'planning', shownCostUsd: 4 } });
    expect(h.onHalt).toHaveBeenCalledTimes(2);
    await h.resume();
    expect(seen).toEqual([['mix', 0.3], ['convert', 2], ['convert', 4]]);
    expect(h.jobs.read()).toMatchObject({ status: 'done', then: { state: 'started', route: 'convert', costUsd: 0.2 } });
  });

  it('a route that stands in for the picked one is the one the job names', async () => {
    const { h } = thenRun(async () => planned);
    h.jobs.read()!.then!.route = 'mix';
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'done', then: { state: 'started', route: 'convert' } });
  });

  it.each([
    ['Convert', routeSteps, 'Convert'],
    ['Spot loop', [{ ...round(1, 100), from: 'HYPERLIQUID', to: 'CROSSEX' }] as PlannedStep[], 'From Hyperliquid'],
  ])('a transfer whose first step (%s) finds no cash halts there, with one alert', async (_name, steps, at) => {
    const venue = sliceVenue();
    const roomy = venue.handlers.getCrossexAccount;
    let empty = false;
    venue.handlers.getCrossexAccount = (async (arg: never) => (empty ? withUsdtDebt(account({ hyperliquid: 0, marginBalance: 1e6, availableMargin: 1e9 })) : roomy(arg))) as Handler;
    const { h } = thenRun(async () => {
      empty = true;
      return { ...planned, steps };
    }, venue);
    await h.run();
    const job = h.jobs.read()!;
    expect(job).toMatchObject({ status: 'halted', stepIndex: 1, haltReason: HALT_TEXT.cashTooLow, then: { state: 'started' } });
    expect(job.steps[1]).toMatchObject({ name: at, phase: 'route' });
    expect(h.onHalt).toHaveBeenCalledTimes(1);
    expect(h.count('createCrossexConvertOrder')).toBe(0);
  });

  it('a debt already cleared ends the job done with nothing to move', async () => {
    const { h } = thenRun(async () => ({ kind: 'nothing' }));
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'done', then: { state: 'nothing' } });
  });

  it('a failed read is tried again with a growing wait, then the plan goes on', async () => {
    let fails = 2;
    const planNext = vi.fn(async (): Promise<PlanNext> => {
      if (fails-- > 0) throw new Error('connect ETIMEDOUT');
      return planned;
    });
    const { h } = thenRun(planNext);
    await h.run();
    expect(planNext).toHaveBeenCalledTimes(3);
    expect(h.jobs.read()).toMatchObject({ status: 'done', then: { state: 'started' } });
  });

  it('reads that keep failing halt the transfer after about a minute, with one alert', async () => {
    const planNext = vi.fn(async (): Promise<PlanNext> => Promise.reject(new Error('connect ETIMEDOUT')));
    const { h } = thenRun(planNext);
    const start = h.clock.now();
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', haltReason: PLAN_NEXT_UNREAD, then: { state: 'planning' } });
    expect(h.onHalt).toHaveBeenCalledTimes(1);
    expect(h.clock.now() - start).toBeGreaterThanOrEqual(PLAN_NEXT_MS);
    expect(planNext.mock.calls.length).toBeGreaterThan(2);
    expect(planNext.mock.calls.length).toBeLessThan(15);
  });

  it('Resume after reads that kept failing waits a full minute again, so one more failed read does not halt it', async () => {
    const planNext = vi.fn(async (): Promise<PlanNext> => Promise.reject(new Error('connect ETIMEDOUT')));
    const { h } = thenRun(planNext);
    await h.run();
    expect(h.jobs.read()!.status).toBe('halted');
    planNext.mockRejectedValueOnce(new Error('connect ETIMEDOUT')).mockResolvedValue(planned);
    await h.resume();
    expect(h.jobs.read()).toMatchObject({ status: 'done', then: { state: 'started' } });
    expect(h.onHalt).toHaveBeenCalledTimes(1);
  });

  it('a halt in the transfer says the Realize is done, and Resume goes on with the transfer', async () => {
    const venue = sliceVenue();
    const quotes = venue.handlers.createCrossexConvertQuote;
    let refuseOnce = true;
    venue.handlers.createCrossexConvertQuote = (async (arg: never) => {
      if (!refuseOnce) return quotes(arg);
      refuseOnce = false;
      return gateError(400, 'CONVERT_TRADE_QUOTE_ERROR', 'quote refused')();
    }) as Handler;
    const { h } = thenRun(async () => planned, venue);
    await h.run();
    const halted = h.jobs.read()!;
    expect(halted).toMatchObject({ status: 'halted', stepIndex: 1, then: { state: 'started' } });
    expect(bannerFor(halted)).toMatch(/^Realized [\d,.]+ USDC\. The transfer stopped at Convert\.$/);
    await h.resume();
    expect(h.jobs.read()).toMatchObject({ status: 'done', then: { state: 'started' } });
    expect(shape(h.jobs.read()!)).toEqual([
      ['Slices', 'realize', 'done'],
      ['Convert', 'route', 'done'],
    ]);
  });

  it('a pause asked for while the plan is refused ends in that one halt, so the first Resume goes on', async () => {
    const answers: PlanNext[] = [{ kind: 'refused', reason: 'Spot is closed.' }, planned];
    const { h } = thenRun(async () => {
      if (answers.length === 2) h.jobs.read()!.pauseRequested = true;
      return answers.shift()!;
    });
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', paused: false, pauseRequested: false, haltReason: 'Spot is closed.' });
    await h.resume();
    expect(h.jobs.read()).toMatchObject({ status: 'done', then: { state: 'started' } });
  });

  it('a pause asked for during the transfer stops before its next step sends, and Resume goes on', async () => {
    const { h } = thenRun(async () => {
      h.jobs.read()!.pauseRequested = true;
      return planned;
    });
    await h.run();
    const paused = h.jobs.read()!;
    expect(paused).toMatchObject({ status: 'halted', paused: true, pauseRequested: false, haltReason: null, stepIndex: 1, then: { state: 'started' } });
    expect(paused.steps[1]).toMatchObject({ name: 'Convert', phase: 'route', venueId: null, quoteId: null });
    expect(h.count('createCrossexConvertQuote')).toBe(0);
    await h.resume();
    expect(h.jobs.read()).toMatchObject({ status: 'done', then: { state: 'started' } });
    expect(h.count('createCrossexConvertOrder')).toBe(1);
  });

  it('a Resume while the transfer is planning tries the reads for a fresh minute', async () => {
    let calls = 0;
    const { h } = thenRun(async () => {
      calls += 1;
      // The app stops here (a restart halts the run) while a read fails.
      if (calls === 1) h.jobs.read()!.status = 'halted';
      if (calls <= 2) throw new Error('connect ETIMEDOUT');
      return planned;
    });
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'halted', then: { state: 'planning', tries: 1 } });
    expect(bannerFor(h.jobs.read()!)).toMatch(/^Realized [\d,.]+ USDC\. The transfer stopped before it started\.$/);
    await h.clock.sleep(PLAN_NEXT_MS * 2);
    await h.resume();
    expect(calls).toBe(3);
    expect(h.jobs.read()).toMatchObject({ status: 'done', then: { state: 'started' } });
  });

  it('a pause asked while the transfer is planning ends the run paused, and Resume plans it', async () => {
    let calls = 0;
    const { h } = thenRun(async () => {
      calls += 1;
      if (calls === 1) {
        h.jobs.read()!.pauseRequested = true;
        throw new Error('connect ETIMEDOUT');
      }
      return planned;
    });
    await h.run();
    expect(calls).toBe(1);
    expect(h.jobs.read()).toMatchObject({ status: 'halted', paused: true, pauseRequested: false, haltReason: null, haltKind: null, then: { state: 'planning' } });
    await h.resume();
    expect(calls).toBe(2);
    expect(h.jobs.read()).toMatchObject({ status: 'done', then: { state: 'started' } });
  });

  it('with no planner the Realize ends done as before and keeps the route for Next', async () => {
    const { h } = thenRun();
    await h.run();
    expect(h.jobs.read()).toMatchObject({ status: 'done', then: { state: 'pending' } });
  });
});
