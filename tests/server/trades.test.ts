import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { HOST, makeTestApp, mockGateGet } from './helpers/gate-nock';

interface TradeRow {
  orderId: string;
  matchRole: string;
  orderType?: string;
  orderTif?: string;
}

describe('GET /api/trades', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app?.close();
  });

  it('join=1 attaches orderType/orderTif to the fill whose order_id matches', async () => {
    app = makeTestApp();
    const tradesScope = mockGateGet('/history_trades', { fixture: 'history-trades.json' });
    const ordersScope = mockGateGet('/history_orders', { fixture: 'history-orders.json' });

    const res = await app.inject({ method: 'GET', url: '/api/trades?join=1', headers: HOST });

    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    const trades: TradeRow[] = data.trades;
    expect(trades).toHaveLength(3);

    const joined = trades.find((t) => t.orderId === '900101');
    expect(joined).toBeDefined();
    expect(joined!.orderType).toBe('LIMIT'); // "LMT IOC · taker" per fill group
    expect(joined!.orderTif).toBe('IOC');
    expect(joined!.matchRole).toBe('taker');

    for (const t of trades.filter((t) => t.orderId !== '900101')) {
      expect(t.orderType).toBeUndefined();
      expect(t.orderTif).toBeUndefined();
    }
    expect(tradesScope.isDone()).toBe(true);
    expect(ordersScope.isDone()).toBe(true);
  });

  it('tags each fill with its market kind and attaches the Convert figures', async () => {
    app = makeTestApp();
    mockGateGet('/history_trades', {
      body: [
        { transaction_id: 't1', order_id: 'o1', symbol: 'HYPERLIQUID_CONVERT_USDC_USDT', side: 'SELL', qty: '12100', price: '0.99836', fee: '0', fee_coin: '', text: 'q1' },
        { transaction_id: 't2', order_id: 'o2', symbol: 'LIGHTER_CONVERT_USDT_USDC', side: '', qty: '10', price: '0.998', fee: '0', fee_coin: '' },
        { transaction_id: 't3', order_id: 'o3', symbol: 'GATE_SPOT_USDC_USDT', side: 'SELL', qty: '100', price: '1.0007', fee: '0', fee_coin: 'USDT' },
        { transaction_id: 't4', order_id: 'o4', symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY', qty: '1', price: '3000', fee: '0.6', fee_coin: 'USDT' },
      ],
    });

    const res = await app.inject({ method: 'GET', url: '/api/trades', headers: HOST });

    expect(res.statusCode).toBe(200);
    const trades = res.json().data.trades;
    expect(trades.map((t: { kind: string }) => t.kind)).toEqual(['convert', 'convert', 'spot', 'perp']);
    expect(trades[0].text).toBe('q1');
    expect(trades[0].convert).toMatchObject({ from: 'USDC', to: 'USDT', sent: 12_100, rate: 0.99836 });
    expect(trades[0].convert.costUsd).toBeCloseTo(19.844, 6);
    expect(trades[1].convert).toBeUndefined();
    expect(trades[2].convert).toBeUndefined();
  });

  it('hasMore is false for a short page', async () => {
    app = makeTestApp();
    mockGateGet('/history_trades', { fixture: 'history-trades.json' });

    const res = await app.inject({ method: 'GET', url: '/api/trades?limit=50', headers: HOST });

    expect(res.statusCode).toBe(200);
    const { data } = res.json();
    expect(data.page).toBe(1);
    expect(data.limit).toBe(50);
    expect(data.hasMore).toBe(false); // 3 fills < limit 50
  });
});
