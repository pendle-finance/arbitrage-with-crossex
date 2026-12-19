import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { HOST, makeTestApp, mockGateGet } from './helpers/gate-nock';

interface SymbolRow {
  symbol: string;
  base: string;
}

const row = (symbol: string, exchange: string) => ({
  symbol,
  exchange_type: exchange,
  business_type: 'FUTURE',
  state: 'live',
  min_size: '0.01',
  min_notional: '5',
  lot_size: '0.01',
  tick_size: '0.01',
  max_num_orders: '100',
  max_market_size: '10000',
  max_limit_size: '100000',
  contract_size: '1',
  liquidation_fee: '0.001',
  delist_time: '0',
});

describe('GET /api/symbols — every CrossEx coin', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app?.close();
  });

  it('lists every live perp coin, not only the Boros coins (the tickets search them all)', async () => {
    app = makeTestApp();
    mockGateGet('/rule/symbols', {
      body: [row('GATE_FUTURE_ETH_USDT', 'GATE'), row('GATE_FUTURE_BTC_USDT', 'GATE'), row('GATE_FUTURE_SOL_USDT', 'GATE')],
    });

    const res = await app.inject({ method: 'GET', url: '/api/symbols', headers: HOST });

    expect(res.statusCode).toBe(200);
    const rows: SymbolRow[] = res.json().data;
    expect(rows.map((r) => r.symbol).sort()).toEqual(['GATE_FUTURE_BTC_USDT', 'GATE_FUTURE_ETH_USDT', 'GATE_FUTURE_SOL_USDT']);
  });

  it('lists the CrossEx ANT alias once for the xyz market and keeps the pair on ANT', async () => {
    app = makeTestApp();
    const ant = 'HYPERLIQUID_FUTURE_ANT_USDC';
    mockGateGet('/rule/symbols', {
      body: [
        row('GATE_FUTURE_ANT_USDT', 'GATE'),
        { ...row(ant, 'HYPERLIQUID'), tag: 'xyz' },
        { ...row('HYPERLIQUID_FUTURE_xyz:ANT_USDC', 'HYPERLIQUID'), tag: 'xyz' },
      ],
    });

    const res = await app.inject({ method: 'GET', url: '/api/symbols?base=ANT&multiOnly=1', headers: HOST });
    expect(res.json().data).toEqual([
      expect.objectContaining({ symbol: 'GATE_FUTURE_ANT_USDT' }),
      expect.objectContaining({ symbol: ant, base: 'ANT', exchange: 'HYPERLIQUID', quote: 'USDC', tag: 'xyz' }),
    ]);
    const all = await app.inject({ method: 'GET', url: '/api/symbols', headers: HOST });
    expect(all.json().data).toHaveLength(2);
  });

  it.each(['', 'other'])('excludes ANT when the Hyperliquid tag is "%s" instead of xyz', async (tag) => {
    app = makeTestApp();
    mockGateGet('/rule/symbols', { body: [{ ...row('HYPERLIQUID_FUTURE_ANT_USDC', 'HYPERLIQUID'), tag }] });
    const res = await app.inject({ method: 'GET', url: '/api/symbols?base=ANT', headers: HOST });
    expect(res.json().data).toEqual([]);
  });

  it('leaves out every perp whose book the app cannot read', async () => {
    app = makeTestApp();
    mockGateGet('/rule/symbols', {
      body: [
        row('GATE_FUTURE_TSLA_USDT', 'GATE'),
        { ...row('HYPERLIQUID_FUTURE_ETH_USDC', 'HYPERLIQUID'), tag: '' },
        { ...row('HYPERLIQUID_FUTURE_TSLA_USDC', 'HYPERLIQUID'), tag: 'xyz' },
        row('HYPERLIQUID_FUTURE_kPEPE_USDC', 'HYPERLIQUID'),
        row('DERIBIT_FUTURE_ETH_USDC', 'DERIBIT'),
      ],
    });
    mockGateGet('/rule/risk_limits', { body: [] });

    const res = await app.inject({ method: 'GET', url: '/api/symbols', headers: HOST });

    expect((res.json().data as SymbolRow[]).map((r) => r.symbol).sort()).toEqual(['GATE_FUTURE_TSLA_USDT', 'HYPERLIQUID_FUTURE_ETH_USDC']);
    const one = await app.inject({ method: 'GET', url: '/api/symbols/HYPERLIQUID_FUTURE_TSLA_USDC', headers: HOST });
    expect(one.statusCode, one.body).toBe(200);
  });
});
