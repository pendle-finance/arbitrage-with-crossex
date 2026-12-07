import { describe, expect, it, vi } from 'vitest';
import { sliceQtys, twapSliceQty } from '../../src/core/rebalance/slices';
import { sliceBoundsOf, type TwapLegRule } from '../../src/core/twap';
import type { DealRequest } from '../../src/engine/create';
import { Store } from '../../src/engine/db';
import { type Fx, fx, fxFloorToStep, fxMin, fxStr } from '../../src/engine/fx';
import type { PairMode, PairRow } from '../../src/engine/types';
import { assertCloses, CLOSE_NOT_REDUCE_ONLY, closeKey, type SliceEngine, sendWithIntent } from '../../src/server/slices/child';
import { type Gate, passSlices, type SlicePlugin } from '../../src/server/slices/pass';
import { commonLotOf as lotOf } from '../../src/core/numbers';
import { carryQtyOf, sliceQtyOf } from '../../src/server/slices/size';

const pairOf = (store: Store, id: string, mode: PairMode = 'OPENING', b = true): PairRow => {
  store.createPair({
    id,
    mode,
    a: { contract: 'GATE_FUTURE_ETH_USDT', side: 'BUY', lot: '0.001', minSize: '0.001', minNotional: '0', tick: '0.1' },
    b: b ? { contract: 'HYPERLIQUID_FUTURE_ETH_USDC', side: 'SELL', lot: '0.001', minSize: '0.001', minNotional: '0', tick: '0.1' } : null,
    targetQty: '1',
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
    createdAt: 0,
  });
  return store.getPair(id) as PairRow;
};

describe('slice size: one lot for both legs', () => {
  it('takes the least common multiple of the lots, so lots of 0.003 and 0.002 slice in steps of 0.006', () => {
    expect(lotOf(['0.003', '0.002'])).toBe('0.006');
    expect(lotOf(['0.0004', '0.0006'])).toBe('0.0012');
  });

  it('keeps the coarser lot as Gate wrote it when it is a multiple of the finer one', () => {
    expect(lotOf(['0.00001', '0.001'])).toBe('0.001');
    expect(lotOf(['0.0001', '0.0001'])).toBe('0.0001');
  });

  it('falls back to the coarsest lot when a lot is in scientific notation or finer than the engine reads', () => {
    expect(lotOf(['1e-5', '0.001'])).toBe('0.001');
    expect(lotOf(['0.0000000000001', '0.01'])).toBe('0.01');
    expect(lotOf(['1e-7'])).toBe('1e-7');
  });

  it('agrees with the TWAP planner lot over a grid of lots', () => {
    const lots = ['0.001', '0.002', '0.003', '0.0001', '0.0005', '0.01', '1'];
    const rule = (lot: string): TwapLegRule => ({ venue: 'GATE', coin: 'ETH', lot, minSize: lot, minNotional: '0', maxMarketSize: null, maxLimitSize: null });
    for (const a of lots) for (const b of lots) expect(fx(lotOf([a, b]))).toBe(sliceBoundsOf([rule(a), rule(b)]).lot);
  });
});

// Golden: the sizers the runners used before the shared engine, side by side
// with the shared ones, over a grid of rest, lot, minimum and cap.
describe('slice size: golden against the old sizers', () => {
  const RESTS = [0, 0.0004, 0.003, 0.0167, 1, 3.3333, 10, 53.8, 1_999.99993];
  const LOTS = ['0.0001', '0.001', '0.006', '1'];
  const MINS = [0, 0.001, 0.3];
  const CAPS = [Infinity, 0.2, 5];

  it('an even TWAP share is the old twapSliceQty', () => {
    for (const rest of RESTS)
      for (const lot of LOTS)
        for (const minQty of MINS)
          for (const capQty of CAPS)
            for (const [k, slices] of [
              [1, 3],
              [2, 3],
              [3, 3],
              [4, 3],
            ]) {
              const was = twapSliceQty(rest, k, slices, lot, minQty, capQty);
              expect(sliceQtyOf(rest, lot, { kind: 'even', k, slices, minQty, capQty })).toEqual({ qty: was, count: null });
            }
  });

  it('a dollar size is the old first sliceQtys entry, with its count', () => {
    for (const rest of RESTS)
      for (const lot of LOTS)
        for (const minQty of MINS)
          for (const capQty of CAPS)
            for (const sliceQty of [0, 0.5, 3]) {
              const was = sliceQtys(rest, sliceQty, minQty, lot, capQty);
              expect(sliceQtyOf(rest, lot, { kind: 'usd', sliceQty, minQty, capQty })).toEqual({ qty: was[0] ?? 0, count: was.length });
            }
  });

  it('a TWAP carry slice is the old inline TWAP size', () => {
    const old = (rest: Fx, lot: Fx, sliceQty: string, carryQty: string, last: boolean, maxQty: Fx | null): Fx => {
      const asked = last ? rest : fxMin(fxFloorToStep(fx(sliceQty) + fx(carryQty), lot), rest);
      return maxQty === null ? asked : fxMin(asked, maxQty);
    };
    for (const lot of ['0.001', '0.006'])
      for (const restQty of ['0', '0.004', '1.2', '7.002'])
        for (const sliceQty of ['0.5', '2.4'])
          for (const carryQty of ['0', '0.3', '1.7'])
            for (const last of [false, true])
              for (const maxQty of [null, fx('1.5')]) {
                const rest = fxFloorToStep(fx(restQty), fx(lot));
                const got = carryQtyOf(rest, fx(lot), { sliceQty: fx(sliceQty), carryQty: fx(carryQty), last, maxQty });
                expect(fxStr(got)).toBe(fxStr(old(rest, fx(lot), sliceQty, carryQty, last, maxQty)));
              }
  });
});

describe('slice child: a close leg is always reduce-only', () => {
  const closes = new Set([closeKey({ symbol: 'GATE_FUTURE_ETH_USDT', side: 'SELL' }), closeKey({ symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', side: 'BUY' })]);
  const req = (aReduce: boolean, bReduce: boolean): DealRequest => ({
    id: 'job123-s1-1',
    a: { symbol: 'GATE_FUTURE_ETH_USDT', side: 'SELL', ...(aReduce ? { reduceOnly: true } : {}) },
    b: { symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', side: 'BUY', ...(bReduce ? { reduceOnly: true } : {}) },
    qty: '1',
    execution: 'taker',
  });

  it('refuses a close leg sent without reduce-only, on either leg', () => {
    expect(() => assertCloses(req(false, true), closes)).toThrow(CLOSE_NOT_REDUCE_ONLY('GATE_FUTURE_ETH_USDT'));
    expect(() => assertCloses(req(true, false), closes)).toThrow(CLOSE_NOT_REDUCE_ONLY('HYPERLIQUID_FUTURE_ETH_USDC'));
    expect(() => assertCloses(req(true, true), closes)).not.toThrow();
  });

  it('lets a reopen on the other side through: a Realize follow is not a close', () => {
    const lead = new Set([closeKey({ symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY' })]);
    const reopen: DealRequest = { id: 'job123-s1-1', a: { symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY', reduceOnly: true }, b: { symbol: 'GATE_FUTURE_ETH_USDT', side: 'SELL' }, qty: '1', execution: 'taker' };
    expect(() => assertCloses(reopen, lead)).not.toThrow();
  });
});

describe('slice child: send with intent', () => {
  const engineOf = (store: Store, createChild: (req: DealRequest) => Promise<void>): SliceEngine => ({ store, engineWake: () => undefined, createChild, now: () => 0, readFees: async () => ({}) });
  const intentOf = () => {
    const log: string[] = [];
    return { log, intent: { mark: () => log.push('mark'), rollback: () => log.push('rollback'), write: () => log.push('write') } };
  };
  const req: DealRequest = { id: 'job123-s1-1', a: { symbol: 'GATE_FUTURE_ETH_USDT', side: 'SELL', reduceOnly: true }, b: null, qty: '1', execution: 'taker' };
  const closes = new Set([closeKey(req.a)]);

  it('writes the intent before the send', async () => {
    const { log, intent } = intentOf();
    const store = new Store(':memory:');
    await sendWithIntent(engineOf(store, async () => void log.push('send')), req, intent, closes);
    expect(log).toEqual(['mark', 'write', 'send']);
  });

  it('takes the intent back when the send failed and the engine has no child', async () => {
    const { log, intent } = intentOf();
    const store = new Store(':memory:');
    await expect(sendWithIntent(engineOf(store, async () => Promise.reject(new Error('socket hang up'))), req, intent, closes)).rejects.toThrow('socket hang up');
    expect(log).toEqual(['mark', 'write', 'rollback', 'write']);
  });

  it('keeps the intent when the engine holds the child, so a retry finds it by id and sends nothing twice', async () => {
    const { log, intent } = intentOf();
    const store = new Store(':memory:');
    const failAfterCreate = async (sent: DealRequest) => {
      pairOf(store, sent.id);
      throw new Error('timeout of 10000ms exceeded');
    };
    await expect(sendWithIntent(engineOf(store, failAfterCreate), req, intent, closes)).rejects.toThrow('timeout');
    expect(log).toEqual(['mark', 'write']);
    expect(store.getPair(req.id)).not.toBeNull();
  });

  it('marks and sends nothing when a close leg is not reduce-only', async () => {
    const { log, intent } = intentOf();
    const createChild = vi.fn(async () => undefined);
    const open: DealRequest = { ...req, a: { symbol: req.a.symbol, side: req.a.side } };
    await expect(sendWithIntent(engineOf(new Store(':memory:'), createChild), open, intent, closes)).rejects.toThrow(CLOSE_NOT_REDUCE_ONLY(req.a.symbol));
    expect(log).toEqual([]);
    expect(createChild).not.toHaveBeenCalled();
  });
});

describe('slice pass: one order of checks for every kind', () => {
  const pluginOf = (store: Store, child: PairRow | null, o: { pause?: boolean; after?: Gate; before?: Gate; fail?: unknown; onError?: boolean } = {}) => {
    const log: string[] = [];
    const plugin: SlicePlugin = {
      child: () => {
        if (o.fail) throw o.fail;
        return child ? store.getPair(child.id) : null;
      },
      credit: (row) => void log.push(`credit ${row.mode}`),
      pauseRequested: () => o.pause === true,
      whileLive: async () => void log.push('live'),
      pauseLive: async () => void log.push('pause live'),
      onHalted: async (row) => void log.push(`halted ${row.haltKind ?? 'error'}`),
      afterSlice: async () => {
        log.push('after');
        return o.after ?? 'go';
      },
      beforePause: async () => {
        log.push('before pause');
        return o.before ?? 'go';
      },
      pause: () => void log.push('pause'),
      next: async () => void log.push('next'),
      ...(o.onError ? { onError: async (err: unknown) => void log.push(`error ${(err as Error).message}`) } : {}),
    };
    return { log, plugin };
  };

  it('a halted child is handled before a pause, so an error never shows as a pause', async () => {
    const store = new Store(':memory:');
    const child = pairOf(store, 'job123-s1-1', 'HALTED');
    store.updatePair(child.id, { haltKind: 'hedge-margin' });
    const { log, plugin } = pluginOf(store, child, { pause: true });
    await passSlices({ store }, plugin, 0);
    expect(log).toEqual(['credit HALTED', 'halted hedge-margin']);
  });

  it('a walled hedge halts the child and is handled as halted in the same pass', async () => {
    const store = new Store(':memory:');
    const child = pairOf(store, 'job123-s1-1', 'STOPPING');
    store.updatePair(child.id, { hedgeRejectStreak: 1_000 });
    const { log, plugin } = pluginOf(store, child);
    await passSlices({ store }, plugin, 0);
    expect(store.getPair(child.id)?.mode).toBe('HALTED');
    expect(log).toEqual(['credit STOPPING', 'halted error']);
  });

  it('a plug-in can halt a walled hedge its own way', async () => {
    const store = new Store(':memory:');
    const child = pairOf(store, 'job123-s1-1', 'STOPPING');
    store.updatePair(child.id, { hedgeRejectStreak: 1_000 });
    const { log, plugin } = pluginOf(store, child);
    plugin.onWalled = async (row) => void log.push(`walled ${row.mode}`);
    await passSlices({ store }, plugin, 0);
    expect(log).toEqual(['credit STOPPING', 'walled HALTED']);
  });

  it('a live child waits, or hands a pause to the plug-in', async () => {
    const store = new Store(':memory:');
    const child = pairOf(store, 'job123-s1-1');
    const waiting = pluginOf(store, child);
    await passSlices({ store }, waiting.plugin, 0);
    expect(waiting.log).toEqual(['credit OPENING', 'live']);
    const pausing = pluginOf(store, child, { pause: true });
    await passSlices({ store }, pausing.plugin, 0);
    expect(pausing.log).toEqual(['credit OPENING', 'pause live']);
  });

  it('an ended child settles before a pause takes effect', async () => {
    const store = new Store(':memory:');
    const child = pairOf(store, 'job123-s1-1', 'DONE');
    const { log, plugin } = pluginOf(store, child, { pause: true });
    await passSlices({ store }, plugin, 0);
    expect(log).toEqual(['credit DONE', 'after', 'before pause', 'pause']);
  });

  it('a plug-in that stops after a slice or before a pause sends nothing more', async () => {
    const store = new Store(':memory:');
    const child = pairOf(store, 'job123-s1-1', 'DONE');
    const after = pluginOf(store, child, { after: 'stop' });
    await passSlices({ store }, after.plugin, 0);
    expect(after.log).toEqual(['credit DONE', 'after']);
    const before = pluginOf(store, null, { before: 'stop' });
    await passSlices({ store }, before.plugin, 0);
    expect(before.log).toEqual(['before pause']);
  });

  it('with no child the pass goes to the next slice', async () => {
    const store = new Store(':memory:');
    const { log, plugin } = pluginOf(store, null);
    await passSlices({ store }, plugin, 0);
    expect(log).toEqual(['before pause', 'next']);
  });

  it('an error goes to the plug-in, or up to the run when it has no handler', async () => {
    const store = new Store(':memory:');
    const handled = pluginOf(store, null, { fail: new Error('boom'), onError: true });
    await passSlices({ store }, handled.plugin, 0);
    expect(handled.log).toEqual(['error boom']);
    const raised = pluginOf(store, null, { fail: new Error('boom') });
    await expect(passSlices({ store }, raised.plugin, 0)).rejects.toThrow('boom');
  });
});
