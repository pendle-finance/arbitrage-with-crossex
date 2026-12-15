import { describe, expect, it } from 'vitest';
import { CoreError } from '../../src/core/errors';
import {
  createReconciler,
  perpLegsOf,
  RATE_LIMIT_PAUSE_MS,
  RECONCILE_READS_PER_MINUTE,
  RECONCILE_TRIES_MS,
  usdOfFee,
  type BorosFill,
  type GateFill,
  type ReconcileDeps,
  type RunOrder,
} from '../../src/server/sharing/reconcile';
import { reconcileSources } from '../../src/server/sharing/reconcileSources';
import type { ActionEvent, EventLeg, ReconciledLeg, SharingEvent } from '../../src/server/sharing/types';

const T0 = Date.parse('2026-12-14T08:00:00.000Z');
const SUBMIT = 'sb-0b6f9a4e-2c1d-4f3a-9e8b-7a6c5d4e3f21';

type Action = ActionEvent;
type Reconciled = SharingEvent & { status: 'matched' | 'unmatched'; reason: string | null; outcomeId: string; legs: ReconciledLeg[]; actualFeesUsd: number | null; tries: number };

const borosLeg = (marketId: number, filledSize: number, orderSide: 'buy' | 'sell'): EventLeg => ({
  kind: 'boros',
  venue: 'HYPERLIQUID',
  positionSide: orderSide === 'buy' ? 'long' : 'short',
  orderSide,
  notionalUsd: null,
  marketId,
  maturity: null,
  size: 2,
  filledSize,
});

const outcome = (id: string, legs: EventLeg[], over: Partial<Action> = {}): Action => ({
  id,
  at: new Date(T0).toISOString(),
  type: 'action',
  action: 'open',
  status: 'done',
  runId: null,
  mode: null,
  coin: 'ETH',
  legs,
  from: null,
  to: null,
  sizeUsd: null,
  filledUsd: null,
  reasonCode: null,
  reason: null,
  execution: null,
  submitId: SUBMIT,
  ...over,
});

const fillOf = (id: string, marketId: number, size: number, over: Partial<BorosFill> = {}): BorosFill => ({
  id,
  marketId,
  timeMs: T0 - 2_000,
  size,
  apr: 0.1,
  fee: 0.01,
  pnl: -0.01,
  maker: false,
  ...over,
});

const WALLET_A = { key: 'login-a', root: '0x00000000000000000000000000000000000000aa' };
const WALLET_B = { key: 'login-b', root: '0x00000000000000000000000000000000000000bb' };

/** A reconciler on a fake clock whose timers run when the test says. The
 * sharing switch and the login act as the service does: Off, a stop and a
 * login change abort every watched controller. */
function harness(over: Partial<ReconcileDeps> & { boros?: (marketId: number, read: number) => BorosFill[] } = {}) {
  let now = T0;
  const timers: Array<{ at: number; run: () => void; cancelled: boolean }> = [];
  const recorded: Reconciled[] = [];
  const reads: number[] = [];
  const roots: string[] = [];
  let ctx: { key: string; root: string } | null = WALLET_A;
  const watched = new Set<AbortController>();
  const abortAll = () => {
    for (const c of watched) c.abort();
    watched.clear();
  };
  const reconciler = createReconciler({
    now: () => now,
    context: () => ctx,
    watch: (c) => void watched.add(c),
    record: (e) => recorded.push(e as Reconciled),
    schedule: (run, ms) => {
      const timer = { at: now + ms, run, cancelled: false };
      timers.push(timer);
      return () => (timer.cancelled = true);
    },
    borosFills: async (root, marketId) => {
      reads.push(marketId);
      roots.push(root);
      return over.boros ? over.boros(marketId, reads.length) : [];
    },
    borosPriceUsd: () => 3000,
    ...over,
  });
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  /** Moves the clock to each due timer and lets its read settle. */
  const runTimers = async () => {
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers.shift();
      if (!next) return;
      if (next.cancelled) continue;
      now = Math.max(now, next.at);
      next.run();
      await settle();
    }
  };
  return {
    reconciler,
    recorded,
    reads,
    roots,
    runTimers,
    settle,
    waiting: () => timers.filter((t) => !t.cancelled).length,
    setNow: (ms: number) => (now = ms),
    off: () => {
      ctx = null;
      abortAll();
    },
    on: () => (ctx = WALLET_A),
    login: (next: typeof WALLET_A, noticed = true) => {
      ctx = next;
      if (noticed) abortAll();
    },
  };
}

describe('Boros fill reconcile', () => {
  it('matches each leg to its own fills and reports their fees, APR and maker flag', async () => {
    const h = harness({ boros: (id) => (id === 101 ? [fillOf('f1', 101, -2, { apr: 0.099 })] : [fillOf('f2', 160, 2, { apr: 0.0705, maker: true })]) });
    h.reconciler.outcome(outcome('bo-1', [borosLeg(101, 2, 'sell'), borosLeg(160, 2, 'buy')]));
    expect(h.reads).toEqual([]);
    await h.runTimers();
    expect(h.recorded).toEqual([
      expect.objectContaining({
        type: 'execution-reconciled',
        status: 'matched',
        reason: null,
        outcomeId: 'bo-1',
        submitId: SUBMIT,
        actualFeesUsd: 60,
        tries: 1,
        legs: [
          expect.objectContaining({ marketId: 101, filledSize: 2, avgApr: 0.099, actualFeesUsd: 30, realizedPnlUsd: -30, maker: false, fills: 1 }),
          expect.objectContaining({ marketId: 160, filledSize: 2, avgApr: 0.0705, maker: true }),
        ],
      }),
    ]);
  });

  it('matches a part fill from two fills and calls a mixed one mixed', async () => {
    const h = harness({ boros: () => [fillOf('f1', 101, -1, { apr: 0.1 }), fillOf('f2', 101, -0.5, { apr: 0.13, maker: true, timeMs: T0 - 1_000 })] });
    h.reconciler.outcome(outcome('bo-2', [borosLeg(101, 1.5, 'sell')], { status: 'partial' }));
    await h.runTimers();
    const [event] = h.recorded;
    expect(event).toMatchObject({ status: 'matched', legs: [{ filledSize: 1.5, fills: 2, maker: 'mixed' }] });
    expect(event.legs[0].avgApr).toBeCloseTo(0.11, 9);
  });

  it('names the chain transactions of a Boros leg\'s fills, once each', async () => {
    const tx1 = `0x${'a1'.repeat(32)}`;
    const tx2 = `0x${'b2'.repeat(32)}`;
    const h = harness({
      boros: () => [
        fillOf('f1', 101, -1, { txHash: tx1 }),
        fillOf('f2', 101, -0.5, { txHash: tx1, timeMs: T0 - 1_500 }),
        fillOf('f3', 101, -0.5, { txHash: tx2, timeMs: T0 - 1_000 }),
      ],
    });
    h.reconciler.outcome(outcome('bo-tx', [borosLeg(101, 2, 'sell')]));
    await h.runTimers();
    expect(h.recorded[0]).toMatchObject({ status: 'matched', legs: [{ fills: 3, txHashes: [tx1, tx2] }] });
  });

  it('waits for a late indexer and matches on a later try', async () => {
    const h = harness({ boros: (_id, read) => (read === 1 ? [] : [fillOf('f1', 101, -2)]) });
    h.reconciler.outcome(outcome('bo-3', [borosLeg(101, 2, 'sell')]));
    await h.runTimers();
    expect(h.reads).toHaveLength(2);
    expect(h.recorded).toEqual([expect.objectContaining({ status: 'matched', tries: 2 })]);
  });

  it('gives up as unmatched after the last try, with the reason', async () => {
    // A fill of another size, and one outside the send's window, never match.
    const h = harness({ boros: () => [fillOf('f1', 101, -1), fillOf('f2', 101, -2, { timeMs: T0 + 10 * 60_000 })] });
    h.reconciler.outcome(outcome('bo-4', [borosLeg(101, 2, 'sell')]));
    await h.runTimers();
    expect(h.reads).toHaveLength(RECONCILE_TRIES_MS.length);
    expect(h.recorded).toEqual([expect.objectContaining({ status: 'unmatched', tries: 3, reason: expect.stringContaining('no fills of their size'), legs: [] })]);
  });

  it('gives two sends on one market a minute apart their own fills', async () => {
    const h = harness({ boros: () => [fillOf('f1', 101, -1, { timeMs: T0 - 2_000 }), fillOf('f2', 101, -1, { timeMs: T0 + 58_000, apr: 0.2 })] });
    h.reconciler.outcome(outcome('bo-5', [borosLeg(101, 1, 'sell')]));
    h.reconciler.outcome(outcome('bo-6', [borosLeg(101, 1, 'sell')], { at: new Date(T0 + 60_000).toISOString() }));
    await h.runTimers();
    expect(h.recorded.map((e) => [e.outcomeId, e.status, e.legs[0]?.avgApr])).toEqual([
      ['bo-5', 'matched', 0.1],
      ['bo-6', 'matched', 0.2],
    ]);
  });

  it('sends ambiguous, not the oldest, when two fills in the window each fit the leg', async () => {
    const h = harness({ boros: () => [fillOf('f1', 101, -1, { timeMs: T0 - 3_000 }), fillOf('f2', 101, -1, { timeMs: T0 - 1_000 })] });
    h.reconciler.outcome(outcome('bo-5a', [borosLeg(101, 1, 'sell')]));
    await h.runTimers();
    expect(h.reads).toHaveLength(1);
    expect(h.recorded).toEqual([expect.objectContaining({ status: 'unmatched', reason: 'ambiguous', legs: [], tries: 1 })]);
  });

  it('never lets a later send claim an earlier send\'s fill', async () => {
    // Only the first send's fill is indexed yet; the second send went out 30 s later.
    const h = harness({ boros: () => [fillOf('f1', 101, -1, { timeMs: T0 - 2_000 })] });
    const later = new Date(T0 + 30_000).toISOString();
    h.reconciler.outcome(outcome('bo-later', [borosLeg(101, 1, 'sell')], { at: later, execution: { durationSec: 2 } as Action['execution'] }));
    h.reconciler.outcome(outcome('bo-first', [borosLeg(101, 1, 'sell')]));
    await h.runTimers();
    expect(h.recorded.map((e) => [e.outcomeId, e.status])).toEqual([
      ['bo-first', 'matched'],
      ['bo-later', 'unmatched'],
    ]);
  });

  it('matches a run again when it ends after a halt, and keeps its fills from other sends', async () => {
    const h = harness({ boros: () => [fillOf('f1', 101, -1)], runStart: () => T0 - 10_000 });
    const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
    h.reconciler.outcome(outcome('rb-halted', [borosLeg(101, 1, 'sell')], { action: 'delever', status: 'halted', runId: 'job1' }));
    h.reconciler.outcome(outcome('rb-abandoned', [borosLeg(101, 1, 'sell')], { action: 'delever', status: 'abandoned', runId: 'job1', at: at(5) }));
    h.reconciler.outcome(outcome('bo-other', [borosLeg(101, 1, 'sell')], { at: at(6), execution: { durationSec: 10 } as Action['execution'] }));
    await h.runTimers();
    expect(h.recorded.map((e) => [e.outcomeId, e.status])).toEqual([
      ['rb-halted', 'matched'],
      ['rb-abandoned', 'matched'],
      ['bo-other', 'unmatched'],
    ]);
  });

  it('skips a send that filled nothing, a replayed answer and an outcome not yet ended', async () => {
    const h = harness({ boros: () => [fillOf('f1', 101, -2)] });
    h.reconciler.outcome(outcome('bo-7', [borosLeg(101, 0, 'sell')], { status: 'failed' }));
    h.reconciler.outcome(outcome('bo-8', [borosLeg(101, 2, 'sell')], { replayed: true }));
    h.reconciler.outcome(outcome('bo-9', [borosLeg(101, 2, 'sell')], { status: 'unknown' }));
    await h.runTimers();
    expect(h.reads).toEqual([]);
    expect(h.recorded).toEqual([]);
  });

  it(`reads at most ${RECONCILE_READS_PER_MINUTE} times a minute and sends the rest unmatched`, async () => {
    const h = harness({ boros: (id) => [fillOf(`f${id}`, id, -1)] });
    for (let i = 0; i < RECONCILE_READS_PER_MINUTE + 2; i++) h.reconciler.outcome(outcome(`bo-b${i}`, [borosLeg(200 + i, 1, 'sell')]));
    await h.runTimers();
    expect(h.reads).toHaveLength(RECONCILE_READS_PER_MINUTE);
    expect(h.recorded.filter((e) => e.status === 'matched')).toHaveLength(RECONCILE_READS_PER_MINUTE);
    expect(h.recorded.filter((e) => e.reason === 'read-budget')).toHaveLength(2);
  });

  it('reads nothing and sends nothing while sharing is off, and Off cancels the timers', async () => {
    const h = harness({ boros: () => [fillOf('f1', 101, -2)] });
    h.off();
    h.reconciler.outcome(outcome('bo-10', [borosLeg(101, 2, 'sell')]));
    expect(h.waiting()).toBe(0);
    h.on();
    h.reconciler.outcome(outcome('bo-11', [borosLeg(101, 2, 'sell')]));
    expect(h.waiting()).toBe(1);
    h.off();
    expect(h.waiting()).toBe(0);
    await h.runTimers();
    expect(h.reads).toEqual([]);
    expect(h.recorded).toEqual([]);
  });

  it('drops an outcome seen before an Off, even when sharing is on again by its try', async () => {
    const h = harness({ boros: () => [fillOf('f1', 101, -2)] });
    h.reconciler.outcome(outcome('bo-12', [borosLeg(101, 2, 'sell')]));
    h.off();
    h.on();
    await h.runTimers();
    expect(h.reads).toEqual([]);
    expect(h.recorded).toEqual([]);
    // An outcome seen after the new On reconciles as usual.
    h.reconciler.outcome(outcome('bo-13', [borosLeg(101, 2, 'sell')]));
    await h.runTimers();
    expect(h.recorded).toEqual([expect.objectContaining({ outcomeId: 'bo-13', status: 'matched' })]);
  });

  it('never reads another wallet for a send, whether or not the login change was noticed yet', async () => {
    for (const noticed of [true, false]) {
      const h = harness({ boros: () => [fillOf('f1', 101, -2)] });
      h.reconciler.outcome(outcome('bo-14', [borosLeg(101, 2, 'sell')]));
      h.login(WALLET_B, noticed);
      await h.runTimers();
      expect(h.reads).toEqual([]);
      expect(h.recorded).toEqual([]);
    }
  });

  it('reads the wallet that saw the send', async () => {
    const h = harness({ boros: () => [fillOf('f1', 101, -2)] });
    h.reconciler.outcome(outcome('bo-15', [borosLeg(101, 2, 'sell')]));
    await h.runTimers();
    expect(h.roots).toEqual([WALLET_A.root]);
  });

  it('aborts a read in flight on Off and sends nothing from it', async () => {
    let signal: AbortSignal | null = null;
    let answer: (fills: BorosFill[]) => void = () => undefined;
    const h = harness({
      borosFills: (_root, _id, s) => {
        signal = s;
        return new Promise((resolve) => (answer = resolve));
      },
    });
    h.reconciler.outcome(outcome('bo-16', [borosLeg(101, 2, 'sell')]));
    await h.runTimers();
    expect(signal).not.toBeNull();
    h.off();
    expect((signal as unknown as AbortSignal).aborted).toBe(true);
    h.on();
    answer([fillOf('f1', 101, -2)]);
    await h.settle();
    await h.runTimers();
    expect(h.recorded).toEqual([]);
  });

  it(`pauses Boros reads for ${RATE_LIMIT_PAUSE_MS / 60_000} minutes after a rate-limit answer`, async () => {
    let limited = true;
    const h = harness({
      borosFills: async () => {
        if (limited) throw new CoreError('Boros API returned HTTP 429', 'rate-limited');
        return [fillOf('f1', 101, -2)];
      },
    });
    h.reconciler.outcome(outcome('bo-17', [borosLeg(101, 2, 'sell')]));
    await h.runTimers();
    limited = false;
    h.reconciler.outcome(outcome('bo-18', [borosLeg(101, 2, 'sell')]));
    await h.runTimers();
    expect(h.recorded.map((e) => [e.outcomeId, e.reason])).toEqual([
      ['bo-17', 'rate-limited'],
      ['bo-18', 'rate-limited'],
    ]);
    h.setNow(T0 + 20_000 + RATE_LIMIT_PAUSE_MS);
    h.reconciler.outcome(outcome('bo-19', [borosLeg(101, 2, 'sell')], { at: new Date(T0 + 20_000 + RATE_LIMIT_PAUSE_MS).toISOString() }));
    await h.runTimers();
    expect(h.recorded[2]).toMatchObject({ outcomeId: 'bo-19', reason: expect.stringContaining('no fills') });
  });

  it('skips a refused command and a failed send that filled nothing', async () => {
    let orderReads = 0;
    const h = harness({
      boros: () => [fillOf('f1', 101, -2)],
      runOrders: () => {
        orderReads += 1;
        return [];
      },
      gateFills: async () => [],
    });
    h.reconciler.outcome(outcome('cm-1', [borosLeg(101, 2, 'sell')], { action: 'twap', runId: 'twjob1', status: 'failed', httpStatus: 409 }));
    h.reconciler.outcome(outcome('tw-2', [{ ...borosLeg(101, 0, 'sell'), kind: 'perp' }], { action: 'twap', runId: 'twjob1', status: 'failed' }));
    await h.runTimers();
    expect(orderReads).toBe(0);
    expect(h.reads).toEqual([]);
    expect(h.recorded).toEqual([]);
  });
});

describe('perp fill reconcile', () => {
  it('reads the maker flag in the capitals Gate sends', async () => {
    const rows = ['MAKER', 'TAKER', 'maker', undefined].map((matchRole, i) => ({ orderId: i + 1, qty: '1', price: '3000', fee: '0.1', feeCoin: 'USDT', rpnl: '0', matchRole }));
    const sources = reconcileSources({
      getClients: () => ({ crossEx: { listCrossexHistoryTrades: async () => ({ body: rows }) } }),
    } as unknown as Parameters<typeof reconcileSources>[0]);
    expect((await sources.gateFills!(0, () => undefined)).map((f) => f.maker)).toEqual([true, false, true, null]);
  });

  const order = (leg: 'A' | 'B', venueOrderId: string | null, cumQty: string, side: 'BUY' | 'SELL' = leg === 'A' ? 'BUY' : 'SELL'): RunOrder['order'] => ({
    leg,
    side,
    venueOrderId,
    cumQty,
    createdAt: T0 - 30_000,
  });
  const trade = (orderId: string, qty: number, price: number, over: Partial<GateFill> = {}): GateFill => ({
    orderId,
    qty,
    price,
    fee: qty * price * 0.0005,
    feeCoin: 'USDT',
    rpnl: null,
    maker: false,
    ...over,
  });

  it('converts a fee at par for USD coins, at the fill price for the contract coin, and not at all otherwise', () => {
    expect(usdOfFee(1.5, 'USDT', 'GATE_FUTURE_ETH_USDT', 3000)).toBe(1.5);
    expect(usdOfFee(1.5, 'usdc', 'HYPERLIQUID_PERP_ETH_USDC', 3000)).toBe(1.5);
    expect(usdOfFee(0.001, 'ETH', 'GATE_FUTURE_ETH_USD', 3000)).toBe(3);
    expect(usdOfFee(2, 'GT', 'GATE_FUTURE_ETH_USDT', 3000)).toBeNull();
  });

  it('sums each leg over its orders: true average price, fees and maker flag', () => {
    const orders: RunOrder[] = [
      { order: order('A', 'o1', '1'), symbol: 'GATE_FUTURE_ETH_USDT' },
      { order: order('A', 'o2', '1'), symbol: 'GATE_FUTURE_ETH_USDT' },
      { order: order('B', 'o3', '2'), symbol: 'HYPERLIQUID_PERP_ETH_USDC' },
      // An order that filled nothing needs no trade.
      { order: order('B', 'o4', '0'), symbol: 'HYPERLIQUID_PERP_ETH_USDC' },
    ];
    const found = perpLegsOf(orders, [
      trade('o1', 1, 3000, { maker: true, fee: 0.3 }),
      trade('o2', 0.4, 3010),
      trade('o2', 0.6, 3020),
      trade('o3', 2, 2995, { feeCoin: 'USDC', fee: 3 }),
      trade('zz', 5, 1),
    ]);
    expect(found.missing).toBeNull();
    expect(found.legs[0]).toMatchObject({ kind: 'perp', venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', orderSide: 'buy', filledSize: 2, fills: 3, maker: 'mixed' });
    expect(found.legs[0].avgPrice).toBeCloseTo((3000 + 0.4 * 3010 + 0.6 * 3020) / 2, 9);
    expect(found.legs[0].actualFeesUsd).toBeCloseTo(0.3 + 0.4 * 3010 * 0.0005 + 0.6 * 3020 * 0.0005, 9);
    expect(found.legs[1]).toMatchObject({ filledSize: 2, avgPrice: 2995, actualFeesUsd: 3, maker: false });
  });

  it('keeps a close and its reopen on one contract as two legs', () => {
    const symbol = 'GATE_FUTURE_ETH_USDT';
    const found = perpLegsOf(
      [
        { order: order('A', 'o1', '2', 'SELL'), symbol },
        { order: order('B', 'o2', '2', 'BUY'), symbol },
      ],
      [trade('o1', 2, 3000), trade('o2', 2, 3001)],
    );
    expect(found.legs).toEqual([
      expect.objectContaining({ symbol, orderSide: 'sell', filledSize: 2, avgPrice: 3000 }),
      expect.objectContaining({ symbol, orderSide: 'buy', filledSize: 2, avgPrice: 3001 }),
    ]);
  });

  it('reads the run\'s orders on the timer, not when the outcome comes in', async () => {
    let orderReads = 0;
    const h = harness({
      runOrders: () => {
        orderReads += 1;
        return [{ order: order('A', 'o1', '1'), symbol: 'GATE_FUTURE_ETH_USDT' }];
      },
      gateFills: async () => [trade('o1', 1, 3000)],
    });
    h.reconciler.outcome(outcome('pr-0', [], { runId: 'deal-0' }));
    expect(orderReads).toBe(0);
    await h.runTimers();
    expect(orderReads).toBe(1);
    expect(h.recorded).toEqual([expect.objectContaining({ status: 'matched' })]);
  });

  it('sends nothing for a run with no filled orders', async () => {
    const h = harness({ runOrders: () => [{ order: order('A', 'o1', '0'), symbol: 'GATE_FUTURE_ETH_USDT' }], gateFills: async () => [] });
    h.reconciler.outcome(outcome('rb-0', [], { action: 'rebalance', runId: 'job-0' }));
    await h.runTimers();
    expect(h.recorded).toEqual([]);
  });

  it(`counts each Gate page against the ${RECONCILE_READS_PER_MINUTE} a minute and stops at the first page past it`, async () => {
    let pages = 0;
    const h = harness({
      runOrders: (runId) => [{ order: order('A', `o-${runId}`, '1'), symbol: 'GATE_FUTURE_ETH_USDT' }],
      gateFills: async (_from, beforePage) => {
        for (let i = 0; i < 3; i++) {
          beforePage();
          pages += 1;
        }
        return [];
      },
    });
    for (let i = 0; i < 4; i++) h.reconciler.outcome(outcome(`pr-p${i}`, [], { runId: `deal-p${i}` }));
    await h.runTimers();
    expect(pages).toBeLessThanOrEqual(RECONCILE_READS_PER_MINUTE * 3);
    // The first try of all four: three pages each for three runs, then the budget is spent.
    const budget = h.recorded.filter((e) => e.reason === 'read-budget');
    expect(budget.length).toBeGreaterThan(0);
    expect(budget[0]).toMatchObject({ outcomeId: 'pr-p3', tries: 1 });
  });

  it('stops a Gate read between pages when sharing goes Off', async () => {
    let pages = 0;
    let h: ReturnType<typeof harness> | null = null;
    h = harness({
      runOrders: () => [{ order: order('A', 'o1', '1'), symbol: 'GATE_FUTURE_ETH_USDT' }],
      gateFills: async (_from, beforePage) => {
        for (let i = 0; i < 3; i++) {
          beforePage();
          pages += 1;
          if (i === 0) h?.off();
        }
        return [trade('o1', 1, 3000)];
      },
    });
    h.reconciler.outcome(outcome('pr-off', [], { runId: 'deal-off' }));
    await h.runTimers();
    expect(pages).toBe(1);
    expect(h.recorded).toEqual([]);
  });

  it('retries a run whose orders are not in the history in full, then matches', async () => {
    const orders: RunOrder[] = [
      { order: order('A', 'o1', '1'), symbol: 'GATE_FUTURE_ETH_USDT' },
      { order: order('B', 'o2', '1'), symbol: 'HYPERLIQUID_PERP_ETH_USDC' },
    ];
    let read = 0;
    const h = harness({
      runOrders: (runId, action) => (runId === 'deal-1' && action === 'open' ? orders : []),
      gateFills: async () => {
        read += 1;
        return read === 1 ? [trade('o1', 1, 3000)] : [trade('o1', 1, 3000), trade('o2', 1, 2990)];
      },
    });
    h.reconciler.outcome(outcome('pr-1', [], { runId: 'deal-1' }));
    await h.runTimers();
    expect(read).toBe(2);
    expect(h.recorded).toEqual([expect.objectContaining({ status: 'matched', runId: 'deal-1', tries: 2, actualFeesUsd: 1.5 + 1.495 })]);
  });

  it('gives up on a run whose order never shows, naming how many are missing', async () => {
    const h = harness({
      runOrders: () => [{ order: order('A', 'o1', '1'), symbol: 'GATE_FUTURE_ETH_USDT' }],
      gateFills: async () => [],
    });
    h.reconciler.outcome(outcome('tw-1', [], { action: 'twap', runId: 'twjob1' }));
    await h.runTimers();
    expect(h.recorded).toEqual([expect.objectContaining({ status: 'unmatched', reason: '1 of 1 filled orders are not in the trade history in full', tries: 3 })]);
  });
});
