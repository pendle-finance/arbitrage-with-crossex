import { describe, expect, it } from 'vitest';
import {
  createReconciler,
  perpLegsOf,
  RECONCILE_READS_PER_MINUTE,
  RECONCILE_TRIES_MS,
  usdOfFee,
  type BorosFill,
  type GateFill,
  type ReconcileDeps,
  type RunOrder,
} from '../../src/server/sharing/reconcile';
import type { EventLeg, SharingEvent } from '../../src/server/sharing/types';

const T0 = Date.parse('2026-12-14T08:00:00.000Z');
const SUBMIT = 'sb-0b6f9a4e-2c1d-4f3a-9e8b-7a6c5d4e3f21';

type Action = Extract<SharingEvent, { type: 'action' }>;
type Reconciled = Extract<SharingEvent, { type: 'execution-reconciled' }>;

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

/** A reconciler on a fake clock whose timers run when the test says. */
function harness(over: Partial<ReconcileDeps> & { boros?: (marketId: number, read: number) => BorosFill[] } = {}) {
  let now = T0;
  const timers: Array<{ at: number; run: () => void }> = [];
  const recorded: Reconciled[] = [];
  const reads: number[] = [];
  let live = true;
  const reconciler = createReconciler({
    now: () => now,
    live: () => live,
    record: (e) => recorded.push(e as Reconciled),
    schedule: (run, ms) => timers.push({ at: now + ms, run }),
    borosFills: async (marketId) => {
      reads.push(marketId);
      return over.boros ? over.boros(marketId, reads.length) : [];
    },
    borosPriceUsd: () => 3000,
    ...over,
  });
  /** Moves the clock to each due timer and lets its read settle. */
  const runTimers = async () => {
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers.shift();
      if (!next) return;
      now = Math.max(now, next.at);
      next.run();
      for (let i = 0; i < 10; i++) await Promise.resolve();
    }
  };
  return { reconciler, recorded, reads, runTimers, setLive: (v: boolean) => (live = v), timers };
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

  it('gives two sends on one market their own fills', async () => {
    const h = harness({ boros: () => [fillOf('f1', 101, -1, { timeMs: T0 - 3_000 }), fillOf('f2', 101, -1, { timeMs: T0 - 1_000, apr: 0.2 })] });
    h.reconciler.outcome(outcome('bo-5', [borosLeg(101, 1, 'sell')]));
    h.reconciler.outcome(outcome('bo-6', [borosLeg(101, 1, 'sell')]));
    await h.runTimers();
    expect(h.recorded.map((e) => [e.outcomeId, e.status, e.legs[0]?.avgApr])).toEqual([
      ['bo-5', 'matched', 0.1],
      ['bo-6', 'matched', 0.2],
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

  it('reads nothing and sends nothing while sharing is off', async () => {
    const h = harness({ boros: () => [fillOf('f1', 101, -2)] });
    h.setLive(false);
    h.reconciler.outcome(outcome('bo-10', [borosLeg(101, 2, 'sell')]));
    h.setLive(true);
    h.reconciler.outcome(outcome('bo-11', [borosLeg(101, 2, 'sell')]));
    h.setLive(false);
    await h.runTimers();
    expect(h.reads).toEqual([]);
    expect(h.recorded).toEqual([]);
  });
});

describe('perp fill reconcile', () => {
  const order = (leg: 'A' | 'B', venueOrderId: string | null, cumQty: string): RunOrder['order'] => ({ leg, venueOrderId, cumQty, createdAt: T0 - 30_000 });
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
    expect(found.legs[0]).toMatchObject({ kind: 'perp', venue: 'GATE', symbol: 'GATE_FUTURE_ETH_USDT', filledSize: 2, fills: 3, maker: 'mixed' });
    expect(found.legs[0].avgPrice).toBeCloseTo((3000 + 0.4 * 3010 + 0.6 * 3020) / 2, 9);
    expect(found.legs[0].actualFeesUsd).toBeCloseTo(0.3 + 0.4 * 3010 * 0.0005 + 0.6 * 3020 * 0.0005, 9);
    expect(found.legs[1]).toMatchObject({ filledSize: 2, avgPrice: 2995, actualFeesUsd: 3, maker: false });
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
