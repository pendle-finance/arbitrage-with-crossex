/**
 * /api/boros/roll/{simulate,execute} — the all-or-nothing roll (close a pair
 * at one maturity, re-open it at a later one as ONE batch). What matters here
 * is the same as /pair/execute: the roll gate is re-run SERVER-SIDE, the four
 * legs go out in the documented order as ONE FOK batch, and a lost-response
 * retry replays the original outcome instead of trading twice.
 *
 * The core roll arithmetic (gate, margin, four wire orders, verdict) is pinned
 * in tests/unit/boros-rollover.test.ts; this file is the route seam only.
 */
import { CoreError } from '../../src/core/errors';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BorosLegFill, BorosMarketOrderRequest, BorosOrderClient, BorosRollSimulation } from '../../src/core/boros/orders';
import { imInputs, marketAcc, raw } from '../helpers/boros-fixtures';
import { TtlCache } from '../../src/server/cache';
import { borosStub } from '../helpers/boros-stub';
import { HOST, makeTestApp } from './helpers/gate-nock';

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86_400;
/** The pair being LEFT (30d) and the pair being ROLLED INTO (60d). */
const MATURITY = NOW + 30 * DAY;
const MATURITY2 = NOW + 60 * DAY;
const ADDRESS = '0x1111111111111111111111111111111111111111';
/** The account the agent signs for; write routes are bound to it. */
const OTHER = '0x2222222222222222222222222222222222222222';

const HL = 155;
const BN = 158;
/** The later-maturity twins: same tokenId, same base, same venues. */
const HL2 = 156;
const BN2 = 159;

const market = (marketId: number, platformName: string, midApr: number, maturity = MATURITY) => ({
  marketId,
  tokenId: 3,
  imData: {
    name: `${platformName} ETH ${maturity === MATURITY ? '30d' : '60d'}`,
    maturity,
    iTickThresh: imInputs.imTickThresh,
    tickStep: imInputs.imTickStep,
  },
  extConfig: { settleFeeRate: '1000000000000000', paymentPeriod: 3600 },
  platform: { platformId: platformName },
  metadata: { underlyingSymbol: 'ETH' },
  config: { status: 2, takerFee: '500000000000000', kIM: raw(imInputs.kIM), tThresh: imInputs.tThreshSec },
  data: { midApr, markApr: midApr, floatingApr: 0.05, notionalOI: 12_000_000, assetMarkPrice: 1900 },
});

/**
 * A book 0.1% off `midApr` each side (ticks are APR × 10⁴). Both sides sit
 * inside the default 0.25% tolerance, so every order direction — the exit's
 * buy/sell and the entry's — fills clean.
 */
const wireBook = (midApr: number, size = 20_000_000) => ({
  short: { ia: [Math.round((midApr + 0.001) * 10_000)], sz: [raw(size)] },
  long: { ia: [Math.round((midApr - 0.001) * 10_000)], sz: [raw(size)] },
});

type HeldLeg = { marketId: number; size: number; fixedApr: number; im: number; resting?: boolean };

function accountBodies(netBalance: number, legs: HeldLeg[] = []): Record<string, unknown> {
  const acc = marketAcc(ADDRESS, 3);
  return {
    '/apis/v1/accounts/market-acc-infos-by-root': {
      results: [
        {
          marketAcc: acc,
          netBalance: raw(netBalance),
          initialMargin: raw(legs.reduce((s, l) => s + l.im, 0)),
          positions: legs.map((l) => ({
            marketId: l.marketId,
            signedSize: raw(l.size),
            initialMargin: raw(l.im),
            orders: l.resting ? [{ orderId: '1' }] : [],
          })),
        },
      ],
    },
    '/apis/v1/accounts/active-positions': {
      results: legs.map((l) => ({
        marketAcc: acc,
        marketId: l.marketId,
        side: l.size >= 0 ? 0 : 1,
        fixedApr: l.fixedApr,
        signedSize: raw(l.size),
        unrealisedPnl: '0',
        settlementPnl: '0',
      })),
    },
  };
}

/** Default account: FLAT everywhere. Seed positions via the `over` on rollBodies. */
function rollBodies(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    '/apis/v1/markets': {
      results: [
        market(HL, 'Hyperliquid', 0.09),
        market(BN, 'Binance', 0.045),
        market(HL2, 'Hyperliquid', 0.1, MATURITY2),
        market(BN2, 'Binance', 0.05, MATURITY2),
      ],
    },
    [`/apis/v1/markets/order-book?marketId=${HL}`]: wireBook(0.09),
    [`/apis/v1/markets/order-book?marketId=${BN}`]: wireBook(0.045),
    [`/apis/v1/markets/order-book?marketId=${HL2}`]: wireBook(0.1),
    [`/apis/v1/markets/order-book?marketId=${BN2}`]: wireBook(0.05),
    ...accountBodies(500_000),
    ...over,
  };
}

/** The account holds the OLD pair: SHORT Hyperliquid @9%, LONG Binance @4.5%. */
const heldPair = accountBodies(500_000, [
  { marketId: HL, size: -100_000, fixedApr: 0.09, im: 1_000 },
  { marketId: BN, size: 100_000, fixedApr: 0.045, im: 800 },
]);

const okFill = (over: Partial<BorosLegFill> = {}): BorosLegFill => ({
  marketId: HL,
  direction: 'short',
  filledSize: 100_000,
  shortfallSize: 0,
  execApr: 0.09,
  feeSize: 4,
  failure: null,
  ...over,
});
type Orders = BorosMarketOrderRequest[];
type Place = BorosOrderClient['placeMarketOrders'];
/** The venue's answers to a roll — closes then opens — every one whole. */
const rolledFills = (orders: Orders): BorosLegFill[] =>
  orders.map((o) => okFill({ marketId: o.marketId, direction: o.direction, filledSize: o.size, shortfallSize: 0 }));

/** The venue's preview of a roll that goes through. */
const venueOk = (closes: Orders, opens: Orders, over: Partial<BorosRollSimulation> = {}): BorosRollSimulation => ({
  status: 'Succeed',
  reason: null,
  orders: [
    ...closes.map((o) => ({ action: 'close' as const, marketId: o.marketId, filled: true, matchedSize: o.size, matchedApr: 0.09, fee: 4, error: null })),
    ...opens.map((o) => ({ action: 'open' as const, marketId: o.marketId, filled: true, matchedSize: o.size, matchedApr: 0.1, fee: 4, error: null })),
  ],
  availableBefore: 500_000,
  availableAfter: 480_000,
  availableAfterExit: 489_000,
  marginRequired: 9_000,
  ...over,
});

/** A client that records each batch it sends and scripts the fills; the venue's preview says yes unless told otherwise. */
function capturingClient(
  calls: Orders[],
  roll?: (orders: Orders) => BorosLegFill[],
  preview?: (closes: Orders, opens: Orders) => Promise<BorosRollSimulation>,
): BorosOrderClient {
  return {
    placeMarketOrders: async (orders) => {
      calls.push(orders);
      return roll ? roll(orders) : rolledFills(orders);
    },
    simulateRollOver: async (closes, opens) => (preview ? preview(closes, opens) : venueOk(closes, opens)),
    cancelOrders: async () => {},
    closePosition: async () => okFill(),
  };
}
const spyClient = (roll: Place): BorosOrderClient => ({
  placeMarketOrders: roll,
  simulateRollOver: async (closes, opens) => venueOk(closes, opens),
  cancelOrders: async () => {},
  closePosition: async () => okFill(),
});

const rollLeg = (marketId: number, direction: string, slippageApr = 0.0025) => ({ marketId, direction, slippageApr, size: 100_000 });

const rollIds = (a = 'roll-exit-a1', b = 'roll-exit-b1') => ({
  [`exit:${HL}`]: a,
  [`exit:${BN}`]: b,
  [`entry:${HL2}`]: 'roll-entry-a1',
  [`entry:${BN2}`]: 'roll-entry-b1',
});

const rollBody = (over: Record<string, unknown> = {}) => ({
  address: ADDRESS,
  exit: { legs: [rollLeg(HL, 'long'), rollLeg(BN, 'short')] },
  entry: { legs: [rollLeg(HL2, 'short'), rollLeg(BN2, 'long')] },
  clientOrderIds: rollIds(),
  ...over,
});

let app: FastifyInstance | null = null;
beforeEach(() => {
  process.env.BOROS_ROOT_ADDRESS = ADDRESS;
});
afterEach(async () => {
  await app?.close();
  app = null;
  delete process.env.BOROS_ROOT_ADDRESS;
  vi.useRealTimers();
});

function makeRollApp(over: Record<string, unknown> = {}, client?: BorosOrderClient, cache?: TtlCache) {
  app = makeTestApp({
    borosFetch: borosStub(rollBodies(over)),
    getBorosOrders: () => client,
    ...(cache ? { cache } : {}),
  });
  return app;
}

const post = (url: string, payload: unknown) =>
  app!.inject({ method: 'POST', url, headers: HOST, payload: payload as object });

describe('POST /api/boros/roll/simulate', () => {
  it("prices both steps, asks the venue to preview the batch, and returns its verdict and margin", async () => {
    const calls: Orders[] = [];
    const previews: Array<{ closes: Orders; opens: Orders }> = [];
    makeRollApp(heldPair, capturingClient(calls, undefined, async (closes, opens) => {
      previews.push({ closes, opens });
      return venueOk(closes, opens);
    }));
    const res = await post('/api/boros/roll/simulate', rollBody());
    expect(res.statusCode).toBe(200);
    const { data } = res.json();

    // Both steps priced against ONE account read.
    expect(data.exit.simulation.legs[0].execApr).toBeGreaterThan(0);
    expect(data.entry.simulation.legs[0].execApr).toBeGreaterThan(0);
    // The venue previewed the same orders the execute would send.
    expect(previews).toHaveLength(1);
    expect(previews[0].closes.map((o) => [o.marketId, o.direction])).toEqual([[HL, 'long'], [BN, 'short']]);
    expect(previews[0].opens.map((o) => [o.marketId, o.direction])).toEqual([[HL2, 'short'], [BN2, 'long']]);
    // A clean roll — no blockers; the margin is the venue's, not an estimate.
    expect(data.gate.blockers).toEqual([]);
    expect(data.gate.margin).toEqual({ need: 9_000, availableBefore: 500_000, availableAfter: 480_000, availableAfterExit: 489_000, openFees: expect.any(Number), shortfall: 0, suggestedTopUp: 0, marginRefused: false });
    expect(data.venue.status).toBe('Succeed');
    // Simulating never sends anything.
    expect(calls).toHaveLength(0);
  });

  it("blocks on the venue's refusal, naming the step and market the book cannot fill", async () => {
    const refused = (closes: Orders, opens: Orders) =>
      venueOk(closes, opens, {
        status: 'Refused',
        reason: { code: 'MARKET_ORDER_FOK_NOT_FILLED', message: 'Insufficient liquidity' },
        orders: venueOk(closes, opens).orders.map((o) => ({ ...o, filled: false, matchedSize: null, error: o.marketId === HL2 ? 'Insufficient liquidity' : null })),
        availableAfter: null,
      });
    const calls: Orders[] = [];
    makeRollApp(heldPair, capturingClient(calls, undefined, async (closes, opens) => refused(closes, opens)));
    const res = await post('/api/boros/roll/simulate', rollBody());
    expect(res.statusCode).toBe(200);
    const blocker = res.json().data.gate.blockers.find((b: { code: string }) => b.code === 'venue-refused');
    expect(blocker.message).toMatch(/^The venue refuses this roll:\n• Re-entry · Hyperliquid ETH 60d: /);
    // Execute re-asks the venue, gets the same refusal, and sends nothing.
    const exec = await post('/api/boros/roll/execute', rollBody());
    expect(exec.statusCode).toBe(409);
    expect(exec.json().data.blockers.map((b: { code: string }) => b.code)).toContain('venue-refused');
    expect(calls).toHaveLength(0);
  });

  it('blocks when the venue cannot preview the batch — and execute refuses with a 409', async () => {
    const calls: Orders[] = [];
    makeRollApp(heldPair, capturingClient(calls, undefined, async () => {
      throw new Error('boom');
    }));
    const sim = await post('/api/boros/roll/simulate', rollBody());
    expect(sim.json().data.gate.blockers.map((b: { code: string }) => b.code)).toEqual(['roll-unpriced']);
    expect(sim.json().data.venue).toBeNull();
    const exec = await post('/api/boros/roll/execute', rollBody());
    expect(exec.statusCode).toBe(409);
    expect(calls).toHaveLength(0);
  });

  it("says why when the venue turns the preview away, and only 'waiting' when it is the wire", async () => {
    const unpriced = async (err: unknown) => {
      makeRollApp(heldPair, capturingClient([], undefined, async () => {
        throw err;
      }));
      const res = await post('/api/boros/roll/simulate', rollBody());
      return res.json().data.gate.blockers.find((b: { code: string }) => b.code === 'roll-unpriced').message as string;
    };
    // A refusal with a status code is a fact: the venue no longer finds the position.
    expect(await unpriced(new CoreError('Boros API /v1/simulations/roll-over — HTTP 404: Position not found', 'venue-rejected', { status: 404 }))).toMatch(
      /^The venue could not preview this roll — .*Position not found/,
    );
    // A rate limit says so: "waiting for a quote" hid it while the poll hit the cap.
    expect(await unpriced(new CoreError('Boros API — HTTP 429: Too Many Requests', 'rate-limited', { status: 429 }))).toBe(
      'The venue could not preview this roll — Boros rate limit reached. It retries in 10 s.',
    );
    // An outage is the next poll's problem.
    for (const err of [
      new CoreError('Boros API — HTTP 503: upstream unavailable', 'venue-rejected', { status: 503 }),
      new Error('fetch failed'),
    ]) {
      expect(await unpriced(err)).toBe('The venue could not preview this roll — waiting for a quote.');
    }
  });
});

describe('POST /api/boros/roll/execute', () => {
  it('clears the old markets of resting orders in the same batch, and only those holding one', async () => {
    // A resting order left on a market the roll just closed could fill later
    // and re-open that leg; the new markets keep theirs.
    const seen: Array<number[] | undefined> = [];
    const previewed: Array<number[] | undefined> = [];
    makeRollApp(
      accountBodies(500_000, [
        { marketId: HL, size: -100_000, fixedApr: 0.09, im: 1_000 },
        { marketId: BN, size: 100_000, fixedApr: 0.045, im: 800, resting: true },
      ]),
      {
        ...spyClient(async (orders, opts) => {
          seen.push(opts?.cancelOrdersOn);
          return rolledFills(orders);
        }),
        // The preview cancels the same orders first: one in a close's path would refuse it (MarketSelfSwap).
        simulateRollOver: async (closes, opens, opts) => {
          previewed.push(opts?.cancelOrdersOn);
          return venueOk(closes, opens);
        },
      },
    );
    const res = await post('/api/boros/roll/execute', rollBody());
    expect(res.statusCode).toBe(200);
    expect(res.json().data.result.status).toBe('rolled');
    expect(seen).toEqual([[BN]]);
    expect(previewed).toEqual([[BN]]);

    previewed.length = 0;
    const sim = await post('/api/boros/roll/simulate', rollBody());
    expect(previewed).toEqual([[BN]]);
    // The review names the cancel only when there is one.
    expect(sim.json().data.cancelOrdersOn).toEqual([BN]);
  });

  it('sends the two closes then the two opens as one batch, each with its bound, and busts the reads', async () => {
    const calls: Orders[] = [];
    const busted: string[] = [];
    const cache = new TtlCache();
    const realBust = cache.bust.bind(cache);
    cache.bust = ((prefix: string) => {
      busted.push(prefix);
      return realBust(prefix);
    }) as typeof cache.bust;
    makeRollApp(heldPair, capturingClient(calls), cache);

    const res = await post('/api/boros/roll/execute', rollBody());
    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data.result.status).toBe('rolled');
    expect(data.replayed).toBe(false);

    // Exactly one batch of four orders, closes first.
    expect(calls).toHaveLength(1);
    // Closing the HL short buys at mid + tol; re-opening it sells at the new mid − tol.
    expect(calls[0].map((o) => [o.marketId, o.direction, o.clientOrderId])).toEqual([
      [HL, 'long', 'roll-exit-a1'],
      [BN, 'short', 'roll-exit-b1'],
      [HL2, 'short', 'roll-entry-a1'],
      [BN2, 'long', 'roll-entry-b1'],
    ]);
    [0.09 + 0.0025, 0.045 - 0.0025, 0.1 - 0.0025, 0.05 + 0.0025].forEach((apr, i) => expect(calls[0][i].limitApr).toBeCloseTo(apr, 12));
    // The size is the position as a float (an 18-decimal integer does not
    // round-trip exactly); the venue caps the close at the position in wei.
    calls[0].forEach((o) => expect(o.size).toBeCloseTo(100_000, 6));

    expect(busted.some((k) => k.startsWith('boros:collaterals:'))).toBe(true);
  });

  it('re-runs the roll gate server-side and refuses a blocked roll with a 409', async () => {
    // The default account is FLAT, so the exit has nothing to close — the pair
    // gate's own blocker, surfaced through the roll gate with an "Exit:" prefix.
    const place = vi.fn(async (orders: Orders) => rolledFills(orders));
    makeRollApp({}, spyClient(place));
    const res = await post('/api/boros/roll/execute', rollBody());
    expect(res.statusCode).toBe(409);
    const blockers = res.json().data.blockers as Array<{ code: string; message: string }>;
    const noSize = blockers.find((b) => b.code === 'no-size');
    expect(noSize).toBeDefined();
    expect(noSize!.message).toMatch(/^Exit: You hold nothing on/);
    expect(place).not.toHaveBeenCalled();
  });

  it.each([
    ['missing ids', { clientOrderIds: {} }],
    ['a too-short id', { clientOrderIds: rollIds('abc') }],
    ['duplicate ids', { clientOrderIds: rollIds('dup-000001', 'dup-000001') }],
  ])('rejects %s with a 400 before touching the venue', async (_label, over) => {
    const place = vi.fn(async (orders: Orders) => rolledFills(orders));
    makeRollApp(heldPair, spyClient(place));
    const res = await post('/api/boros/roll/execute', rollBody(over));
    expect(res.statusCode).toBe(400);
    expect(place).not.toHaveBeenCalled();
  });

  it('replays a resend of the same four ids after a rolled result, without a second submission', async () => {
    // Boros has no client-order-id, so nothing at the venue dedupes: without the
    // memo a lost response plus a Confirm press rolls the position twice.
    const calls: Orders[] = [];
    makeRollApp(heldPair, capturingClient(calls));
    const body = rollBody();

    const first = await post('/api/boros/roll/execute', body);
    const second = await post('/api/boros/roll/execute', body);

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(calls).toHaveLength(1); // one submission, not two
    expect(first.json().data.replayed).toBe(false);
    expect(second.json().data.replayed).toBe(true);
    expect(second.json().data.result).toEqual(first.json().data.result);
  });

  it('does not memoize a REFUSED roll — the same ids get an honest second attempt', async () => {
    // A roll the venue turned away provably traded nothing, so its ids may be
    // reused; only a rolled/unknown outcome is remembered.
    let n = 0;
    const refuse = spyClient(async (orders) => {
      n += 1;
      return rolledFills(orders).map((f) =>
        okFill({ ...f, filledSize: 0, shortfallSize: 100_000, failure: { code: 'insufficient-margin', message: '[SIMULATE] Not enough margin', cause: 'batch' } }),
      );
    });
    makeRollApp(heldPair, refuse);
    const body = rollBody();

    const first = await post('/api/boros/roll/execute', body);
    const second = await post('/api/boros/roll/execute', body);

    expect(first.json().data.result.status).toBe('refused');
    expect(second.json().data.result.status).toBe('refused');
    expect(second.json().data.replayed).toBe(false);
    expect(n).toBe(2); // executed again, not replayed
  });

  it('answers 503 when the install cannot roll', async () => {
    makeRollApp(heldPair, undefined); // no order client
    const res = await post('/api/boros/roll/execute', rollBody());
    expect(res.statusCode).toBe(503);
    expect(res.json().error.message).toMatch(/not configured/i);
    // …or one that predates the venue's roll preview.
    makeRollApp(heldPair, { placeMarketOrders: async () => [], cancelOrders: async () => {}, closePosition: async () => okFill() });
    expect((await post('/api/boros/roll/execute', rollBody())).statusCode).toBe(503);
  });

  it('refuses to roll an account other than the one it signs for', async () => {
    const place = vi.fn(async (orders: Orders) => rolledFills(orders));
    makeRollApp(heldPair, spyClient(place));
    const res = await post('/api/boros/roll/execute', rollBody({ address: OTHER }));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/does not match the account this install signs for/);
    expect(place).not.toHaveBeenCalled();
  });
});

describe('POST /api/boros/roll/execute — the gas top-up zone', () => {
  const ETH_MARKET = 170;
  const withEthZone = (ethFree: number): Record<string, unknown> => {
    const rows = (heldPair['/apis/v1/accounts/market-acc-infos-by-root'] as { results: unknown[] }).results;
    return {
      ...heldPair,
      '/apis/v1/markets': {
        results: [
          market(HL, 'Hyperliquid', 0.09),
          market(BN, 'Binance', 0.045),
          market(HL2, 'Hyperliquid', 0.1, MATURITY2),
          market(BN2, 'Binance', 0.05, MATURITY2),
          { ...market(ETH_MARKET, 'Hyperliquid', 0.05), tokenId: 2 },
        ],
      },
      '/apis/v1/accounts/market-acc-infos-by-root': {
        results: [...rows, { marketAcc: marketAcc(ADDRESS, 2), netBalance: raw(ethFree), initialMargin: raw(0), positions: [] }],
      },
    };
  };
  const rollWith = async (availableAfter: number | null, ethFree = 1) => {
    const seen: Array<Parameters<Place>[1]> = [];
    makeRollApp(withEthZone(ethFree), {
      ...spyClient(async (orders, opts) => {
        seen.push(opts);
        return rolledFills(orders);
      }),
      simulateRollOver: async (closes, opens) => venueOk(closes, opens, { availableAfter }),
    });
    const res = await post('/api/boros/roll/execute', rollBody());
    expect(res.statusCode).toBe(200);
    expect(res.json().data.result.status).toBe('rolled');
    return seen[0]!.gasTopUpMarket!;
  };

  it('pays from the ETH zone when the USDT zone has under the top-up free after the roll', async () => {
    expect((await rollWith(0.5))(1.02, HL)).toBe(ETH_MARKET);
  });

  it.each([
    ['$50 left after the roll', 50],
    ['$6M left after the roll', 6_000_000],
  ])('keeps the rolled zone when it can pay (%s)', async (_label, after) => {
    expect((await rollWith(after))(1.02, HL)).toBe(HL);
  });

  it('uses the current free margin when the preview gives none after the roll', async () => {
    expect((await rollWith(null))(1.02, HL)).toBe(HL);
  });

  it('keeps the rolled zone, as before, when no zone can pay', async () => {
    expect((await rollWith(0.5, 0))(1.02, HL)).toBe(HL);
  });
});
