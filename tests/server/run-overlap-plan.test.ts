import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterEach, describe, expect, it } from 'vitest';
import { makeClients } from '../../src/core/clients';
import { Store } from '../../src/engine/db';
import { gateVenue } from '../../src/engine/venueGate';
import { JobFile, TransferFile } from '../../src/server/rebalanceJob';
import { withoutBusy } from '../../src/server/routes/rebalance';
import { newTwapJob, TwapStore } from '../../src/server/twap/twapJob';
import { HOST, makeTestApp, TEST_KEY, TEST_SECRET } from './helpers/gate-nock';
import { mockRealizeAccount, ownerAccount } from './rebalanceWorld';

const HL_ETH = 'HYPERLIQUID_FUTURE_ETH_USDC';
const GATE_ETH = 'GATE_FUTURE_ETH_USDT';
const TWAP_GATE_ETH = 'A TWAP is trading ETH_USDT on Gate. Wait for it to end, or stop it.';

const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  nock.cleanAll();
});

/** The owner book: a Hyperliquid ETH short in profit, hedged by a Gate ETH long. */
function boot(twapOn: string[] | null) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'run-overlap-plan-'));
  const twaps = new TwapStore(dataDir);
  if (twapOn) {
    const made = newTwapJob(
      {
        userId: '1',
        deal: { a: { symbol: twapOn[0], side: 'BUY' }, b: twapOn[1] ? { symbol: twapOn[1], side: 'SELL' } : null, execution: 'maker', totalQty: '1', coin: 'ETH', rules: [] },
        plan: { slices: 4, sliceQty: '0.25', lastQty: '0.25', intervalSec: 300, durationSec: 1200, takerAfterSec: 240 },
        makerLeg: 'a',
        repegBehindBp: 5,
        takerAfterSec: 240,
        clientId: 'busy',
      },
      Date.now(),
    );
    twaps.write({ ...made, status: 'halted', paused: true });
  }
  const getClients = () => makeClients({ key: TEST_KEY, secret: TEST_SECRET });
  const app = makeTestApp({
    getClients,
    dataDir,
    rebalance: { jobs: new JobFile(dataDir), sleep: async () => undefined },
    twaps: { jobs: twaps },
    transfer: { jobs: new TransferFile(dataDir) },
    engine: { store: new Store(':memory:'), venue: gateVenue(getClients), clock: { now: () => Date.now() } },
  });
  apps.push(app);
  mockRealizeAccount(ownerAccount());
  return {
    get: (url: string) => app.inject({ method: 'GET', url, headers: HOST }),
    post: (url: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url, headers: HOST, payload }),
  };
}

describe('plans leave out the contracts a live TWAP trades', { timeout: 30_000 }, () => {
  it('with no TWAP the owner book plans a Realize of the Hyperliquid short', async () => {
    const h = boot(null);
    const res = await h.get('/api/rebalance');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data.busySymbols).toEqual([]);
    expect(res.json().data.realize.clearDebt.legs.map((leg: { symbol: string }) => leg.symbol)).toEqual([HL_ETH]);
  });

  it("a Realize whose hedge perp is a TWAP's contract is left out, and a start of it gets 409", async () => {
    const h = boot([GATE_ETH]);
    const res = await h.get('/api/rebalance');
    expect(res.statusCode, res.body).toBe(200);
    const { busySymbols, realize } = res.json().data;
    expect(busySymbols).toEqual([GATE_ETH]);
    expect((realize?.clearDebt?.legs ?? []).map((leg: { symbol: string }) => leg.symbol)).not.toContain(HL_ETH);
    const start = await h.post('/api/rebalance', { kind: 'realize', realizeTarget: 'clear-debt', exec: 'maker', costUsd: 0 });
    expect(start.statusCode, start.body).toBe(409);
  });

  it("the Delever plan on a TWAP's contract refuses with the lock text", async () => {
    const h = boot([GATE_ETH]);
    const res = await h.post('/api/rebalance/delever/plan', { perps: [{ symbol: GATE_ETH, qty: 1 }], boros: [], exec: 'maker' });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error.message).toBe(TWAP_GATE_ETH);
  });
});

describe('withoutBusy', () => {
  const perp = (symbol: string, positionQty: string) => ({ symbol, positionQty });

  it('drops a busy perp and the perp it hedges, and keeps the rest', () => {
    const perps = [perp(HL_ETH, '-66'), perp(GATE_ETH, '66'), perp('GATE_FUTURE_BTC_USDT', '1'), perp('BINANCE_FUTURE_BTC_USDT', '-1')];
    expect(withoutBusy(perps, [GATE_ETH]).map((row) => row.symbol)).toEqual(['GATE_FUTURE_BTC_USDT', 'BINANCE_FUTURE_BTC_USDT']);
    expect(withoutBusy(perps, [])).toBe(perps);
  });

  it('keeps a perp on the same coin and the same side as the busy one', () => {
    const perps = [perp(GATE_ETH, '1'), perp(HL_ETH, '2')];
    expect(withoutBusy(perps, [GATE_ETH]).map((row) => row.symbol)).toEqual([HL_ETH]);
  });
});
