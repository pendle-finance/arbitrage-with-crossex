/**
 * The events one roll press sends, end to end, plus the job answers and page
 * events beside it, pinned as a snapshot. A refactor of the event builders
 * must leave this snapshot as it is, apart from a change it means to make.
 */
import { describe, expect, it } from 'vitest';
import { Store } from '../../src/engine/db';
import { borosEvent, borosPreviewEvent, jobAnswerEvent, jobRunOf, type BorosMarketLookup, type JobRoute } from '../../src/server/sharing/borosEvents';
import { baselineCursor, diffRecords, pageEvent, parsePageEvent } from '../../src/server/sharing/events';
import { createReconciler, type BorosFill } from '../../src/server/sharing/reconcile';
import type { SharingEvent } from '../../src/server/sharing/types';

const T0 = Date.parse('2026-12-14T08:00:00.000Z');
const SUBMIT = 'sb-0b6f9a4e-2c1d-4f3a-9e8b-7a6c5d4e3f21';
const MATURITY = 1_798_156_800;
const TX = `0x${'ab'.repeat(32)}`;

const market: BorosMarketLookup = (id) =>
  id === 101 || id === 301 ? { maturity: id === 301 ? MATURITY + 30 * 86_400 : MATURITY, venue: 'Hyperliquid', base: 'ETH', priceUsd: 3000 } : null;

const leg = (marketId: number, currentSize: number, deltaSize: number) => ({
  marketId,
  venue: 'Hyperliquid',
  base: 'ETH',
  direction: 'short',
  execApr: marketId === 101 ? 0.1 : 0.11,
  takerFeeCost: 0.01,
  estSlippageApr: 0.002,
  liquidationApr: 0.4,
  sizing: { currentSize, deltaSize, resultingSize: currentSize + deltaSize, orderSide: deltaSize > 0 ? 'long' : 'short' },
});
const sim = (l: ReturnType<typeof leg>) => ({ legs: [l], estSpreadApr: 0.03, slippageApr: 0.002, costToCrossSize: 0.02, collateralPriceUsd: 3000, marginReleasedTotal: 0.5 });

const rollBody = {
  exit: { legs: [{ marketId: 101, direction: 'short', size: 2, slippageApr: 0.007 }] },
  entry: { legs: [{ marketId: 301, direction: 'short', size: 2, slippageApr: 0.007 }] },
};
const rollQuote = { exit: { simulation: sim(leg(101, -2, 2)) }, entry: { simulation: sim(leg(301, 0, -2)) } };
const rollFill = (marketId: number, direction: 'long' | 'short') => ({ marketId, direction, filledSize: 2, shortfallSize: 0, execApr: 0.1, feeSize: 0.01, failure: null });

/** Random ids become their prefix, so the snapshot holds only what the builders decide. */
const stable = (events: Array<SharingEvent | null>) =>
  JSON.parse(JSON.stringify(events).replace(/"(?!sb-)([a-z]{2})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/g, '"$1-*"').replace(/"rc-[0-9a-f]{32}"/g, '"rc-*"'));

/** A pressed job route's answer, as the send hook reads it. */
const jobAnswer = (kind: JobRoute, route: string, body: unknown, params: unknown, statusCode: number, answer: unknown) =>
  jobAnswerEvent({ kind, route, body, statusCode, answer, runId: jobRunOf(kind, params, body, answer), submitId: SUBMIT, now: T0 });

async function reconciled(outcome: SharingEvent): Promise<SharingEvent[]> {
  const recorded: SharingEvent[] = [];
  const timers: Array<() => void> = [];
  let now = T0;
  const reconciler = createReconciler({
    now: () => now,
    context: () => ({ key: 'login', root: '0x00000000000000000000000000000000000000aa' }),
    watch: () => undefined,
    record: (e) => recorded.push(e),
    schedule: (run, ms) => {
      timers.push(() => {
        now = T0 + ms;
        run();
      });
      return () => undefined;
    },
    borosFills: async (_root, marketId): Promise<BorosFill[]> => [
      { id: `f${marketId}`, marketId, timeMs: T0 - 1_000, size: marketId === 101 ? 2 : -2, apr: 0.1, fee: 0.01, pnl: -0.01, maker: false, txHash: TX },
    ],
    borosPriceUsd: () => 3000,
  });
  reconciler.outcome(outcome as never);
  while (recorded.length === 0 && timers.length > 0) {
    timers.shift()?.();
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }
  return recorded;
}

describe('the events a roll press sends', () => {
  it('stay as pinned', async () => {
    const submit = pageEvent(
      parsePageEvent({
        type: 'submit',
        id: SUBMIT,
        action: 'roll',
        button: 'boros-roll',
        coin: 'ETH',
        legs: [
          { kind: 'boros', venue: 'HYPERLIQUID', positionSide: 'short', orderSide: 'buy', marketId: 101, maturity: MATURITY, size: 2, notionalUsd: 6000, apr: 0.1, estimatedFeesUsd: 30 },
          { kind: 'boros', venue: 'HYPERLIQUID', positionSide: 'short', orderSide: 'sell', marketId: 301, maturity: MATURITY + 30 * 86_400, size: 2, apr: 0.11, address: '0x1111111111111111111111111111111111111111' },
        ],
        shown: [
          { key: 'exitToleranceApr', value: 0.014, unit: 'apr' },
          { key: 'marginFreed', value: 0.5, unit: 'coin' },
        ],
        options: [{ key: 'acknowledged', value: 'on' }],
        warnings: ['Thin book'],
        pressedAt: new Date(T0).toISOString(),
      }),
      T0,
    );
    const preview = borosPreviewEvent('roll', rollBody, { ok: true, data: rollQuote }, T0, market);
    const outcome = borosEvent(
      'roll',
      rollBody,
      {},
      200,
      { ok: true, data: { ...rollQuote, result: { status: 'rolled', legs: { 'exit:101': rollFill(101, 'long'), 'entry:301': rollFill(301, 'short') } } } },
      T0 + 1_500,
      { submitId: SUBMIT, market, sentAt: T0 },
    );
    const after = outcome ? await reconciled(outcome) : [];
    expect(stable([submit, preview, outcome, ...after])).toMatchSnapshot();
  });

  it('and the job answers, page events and deal records beside it stay as pinned', () => {
    const deal = { id: 'deal-r1', a: { symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY' }, b: { symbol: 'HYPERLIQUID_PERP_ETH_USDC', side: 'SELL' }, qty: '0.017', execution: 'taker' };
    const store = new Store(':memory:');
    const pairLeg = (contract: string, side: 'BUY' | 'SELL') => ({ contract, side, lot: '0.001', minSize: '0.001', minNotional: '0', tick: '0.01' });
    store.createPair({
      id: 'deal-g1',
      mode: 'DONE',
      a: pairLeg('GATE_FUTURE_ETH_USDT', 'BUY'),
      b: pairLeg('HYPERLIQUID_PERP_ETH_USDC', 'SELL'),
      targetQty: '2',
      limitPrice: '3000',
      pricePolicy: 'touch',
      deadlineAt: null,
      makerNotBefore: 0,
      hedgeNotBefore: 0,
      pocRejects: 0,
      hedgeRejectStreak: 0,
      maxClip: null,
      clipBandBp: null,
      repegBehindBp: 5,
      repegAutoBp: 5,
      repegNotBefore: 0,
      haltKind: null,
      haltReason: null,
      reportJson: null,
      createdAt: T0,
    } as never);
    for (const [legName, kind, price] of [['A', 'maker', '3000'], ['B', 'taker', '2990']] as const) {
      const order = store.insertPendingOrder({ pairId: 'deal-g1', leg: legName, kind, side: legName === 'A' ? 'BUY' : 'SELL', qty: '2', price, tif: kind === 'maker' ? 'poc' : 'ioc', now: T0 });
      store.updateOrder('deal-g1', legName, order.seq, { state: 'CLOSED', cumQty: '2', avgFillPrice: price, resolvedAt: T0 + 1_000 });
    }
    const events = [
      jobAnswer('deals', '/api/deals', deal, {}, 403, { ok: false, error: { category: 'validation', message: 'Accept the disclaimer first' } }),
      jobAnswer('transfer', '/api/transfer', { coin: 'USDT', amount: '5' }, {}, 409, { ok: false, error: { category: 'busy', message: 'A transfer is running' } }),
      jobAnswer('deal-command', '/api/deals/:id/pause', {}, { id: 'deal-1' }, 200, {}),
      jobAnswer('twap-command', '/api/twap/:id/resume', {}, { id: 'tw-1' }, 200, {}),
      jobAnswer('order-cancel', '/api/orders/:id', null, { id: '123' }, 200, { ok: true, data: { dealId: 'deal-1' } }),
      pageEvent(parsePageEvent({ type: 'blocked', button: 'boros-pair', stage: 'press', code: 'cross-short-margin', message: 'Need 40 more on account 12345678', coin: 'ETH', marginRequired: 40, availableMargin: 27.5, acknowledged: false, pressedAt: new Date(T0).toISOString() }), T0),
      pageEvent(parsePageEvent({ type: 'opportunity-viewed', coin: 'ETH', longVenue: 'gate', shortVenue: 'HYPERLIQUID', maturity: MATURITY, capitalUsd: 100, fixedApr: 0.57 }), T0),
      pageEvent(parsePageEvent({ type: 'contact-clicked' }), T0),
      ...diffRecords({ store }, baselineCursor({}, T0 - 1), T0 + 10_000).events,
    ];
    expect(stable(events)).toMatchSnapshot();
  });
});
