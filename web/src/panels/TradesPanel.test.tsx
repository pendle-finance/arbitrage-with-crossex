import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import type { Trade, TradesResponse } from '../api/types';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { TradesPanel } from './TradesPanel';

const fills: Trade[] = [
  {
    transactionId: 'txn-1',
    orderId: 'ord-1',
    symbol: 'BINANCE_FUTURE_BTC_USDT',
    exchangeType: 'BINANCE',
    side: 'BUY',
    qty: '0.001',
    price: '65000',
    fee: '0.0046',
    feeCoin: 'USDT',
    feeRate: '0.0002',
    matchRole: 'TAKER',
    rpnl: '0',
    createTime: 1_751_500_000, // seconds epoch — must not crash the defensive toDate
    orderType: 'LIMIT',
    orderTif: 'IOC',
    kind: 'perp',
  },
  {
    transactionId: 'txn-2',
    orderId: 'ord-1',
    symbol: 'BINANCE_FUTURE_BTC_USDT',
    exchangeType: 'BINANCE',
    side: 'BUY',
    qty: '0.001',
    price: '65010',
    fee: '0.0047',
    feeCoin: 'USDT',
    feeRate: '0.0002',
    matchRole: 'TAKER',
    rpnl: '0',
    createTime: 1_751_500_001,
    orderType: 'LIMIT',
    orderTif: 'IOC',
    kind: 'perp',
  },
];

function mockTrades(trades: Trade[]) {
  server.use(
    http.get('/api/trades', () =>
      HttpResponse.json(env<TradesResponse>({ trades, page: 1, limit: 100, hasMore: false })),
    ),
  );
}

describe('TradesPanel (grouped by order, default ON)', () => {
  it('shows summed fee, taker chip, and "LMT IOC" on the group row', async () => {
    mockTrades(fills);
    renderWithClient(<TradesPanel />);

    expect(await screen.findByText('$0.0093')).toBeInTheDocument();
    expect(screen.getByText('$130.01')).toBeInTheDocument();
    expect(screen.getByText('Taker')).toBeInTheDocument();
    expect(screen.getByText('LMT IOC')).toBeInTheDocument();
    // 2 fills grouped into one order row.
    expect(screen.queryByText('txn-1')).not.toBeInTheDocument();
  });

  it('expands a group to its fill rows with per-fill bps rates', async () => {
    mockTrades(fills);
    renderWithClient(<TradesPanel />);
    await screen.findByText('$0.0093');

    await userEvent.click(screen.getByLabelText('toggle details'));

    expect(await screen.findByText('txn-1')).toBeInTheDocument();
    expect(screen.getByText('txn-2')).toBeInTheDocument();
    expect(screen.getByText('$0.0046')).toBeInTheDocument();
    expect(screen.getByText('$0.0047')).toBeInTheDocument();
    // Group row rate + two fill rows, all at 2.0 bps.
    expect(screen.getAllByText('2.0 bps')).toHaveLength(3);
    expect(screen.getAllByText('Taker')).toHaveLength(3);
  });
});

const base = { exchangeType: 'GATE', matchRole: 'TAKER' as const, rpnl: '0', feeRate: '0' };

const convertFill = (id: string, createTime: number, convert: Trade['convert'], symbol = 'HYPERLIQUID_CONVERT_USDC_USDT'): Trade => ({
  ...base,
  transactionId: `t-${id}`,
  orderId: `o-${id}`,
  symbol,
  side: 'SELL',
  qty: String(convert?.sent ?? 10),
  price: String(convert?.rate ?? 0.998),
  fee: '0',
  feeCoin: '',
  createTime,
  kind: 'convert',
  text: `quote-${id}`,
  ...(convert ? { convert } : {}),
});

const mixed: Trade[] = [
  fills[0],
  {
    ...base,
    transactionId: 'spot-1',
    orderId: 'spot-o1',
    symbol: 'GATE_SPOT_USDC_USDT',
    side: 'SELL',
    qty: '2664.14',
    price: '1.0007',
    fee: '0',
    feeCoin: 'USDT',
    createTime: 1_751_400_000,
    kind: 'spot',
  },
  convertFill('a', 1_751_300_000, { from: 'USDC', to: 'USDT', sent: 12_100, received: 12_080.156, rate: 0.99836, costUsd: 19.844 }),
  convertFill('b', 1_751_200_000, { from: 'USDT', to: 'USDC', sent: 8_000, received: 7_986.4, rate: 0.9983, costUsd: 13.6 }, 'LIGHTER_CONVERT_USDT_USDC'),
  convertFill('bad', 1_751_100_000, undefined, 'LIGHTER_CONVERT_USDC_USDT'),
];

describe('TradesPanel type filter', () => {
  it('counts each type over the loaded fills and says since when', async () => {
    mockTrades(mixed);
    renderWithClient(<TradesPanel />);

    expect(await screen.findByRole('radio', { name: /^All\s*5$/ })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /^Perps\s*1$/ })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /^Spot\s*1$/ })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /^Converts\s*3$/ })).toBeInTheDocument();
    expect(screen.getByText(/^5 fills loaded · since /)).toBeInTheDocument();
  });

  it('shows a Convert in All with its cost in the Fee cell and Quote as the order', async () => {
    mockTrades(mixed);
    renderWithClient(<TradesPanel />);

    expect(await screen.findByText('16.4 bps in rate')).toHaveClass('text-rose-400');
    expect(screen.getByText('$19.84')).toHaveClass('text-rose-400');
    expect(screen.getByText('$12,100.00')).toBeInTheDocument();
    expect(screen.getAllByText('Quote')).toHaveLength(3);
    expect(screen.getByText('$2,666.00')).toBeInTheDocument();
  });

  it('shows a dash for the Fee and Value of a Convert the server could not read', async () => {
    mockTrades(mixed);
    renderWithClient(<TradesPanel />);

    const bad = (await screen.findAllByText(/^10\.00(?!\d)/))[0].closest('tr');
    expect(bad).not.toBeNull();
    expect(within(bad as HTMLElement).getAllByText('—')).toHaveLength(2);
    expect(screen.queryByText('$9.98')).not.toBeInTheDocument();
  });

  it('shows a Convert gain as a plus in green, never a minus', async () => {
    mockTrades([
      convertFill('g1', 1_751_300_000, { from: 'USDC', to: 'USDT', sent: 6_000_000, received: 6_003_000, rate: 1.0005, costUsd: -3_000 }),
      convertFill('g2', 1_751_200_000, { from: 'USDC', to: 'USDT', sent: 50, received: 50.5, rate: 1.01, costUsd: -0.5 }),
      convertFill('bad1', 1_751_100_000, undefined),
      convertFill('bad2', 1_751_000_000, undefined),
    ]);
    renderWithClient(<TradesPanel />);

    expect(await screen.findByText('+$3,000.00')).toHaveClass('text-emerald-400');
    expect(screen.getByText('+$0.5000')).toHaveClass('text-emerald-400');
    expect(screen.getByText('1.00050')).toBeInTheDocument();
    expect(screen.getByText('1.01000')).toBeInTheDocument();
    expect(screen.getByText('5.0 bps in rate')).toHaveClass('text-emerald-400');
    expect(screen.getByText('100.0 bps in rate')).toHaveClass('text-emerald-400');
    expect(screen.queryByText(/-\$|-\d.* bps/)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('radio', { name: /^Converts/ }));
    expect(screen.getByText('+$3,000.50')).toHaveClass('text-emerald-400');
    expect(screen.getAllByText('5.0 bps')).toHaveLength(2);
    expect(screen.getByText('2 Converts not counted')).toBeInTheDocument();
    expect(screen.queryByText(/-\$|-\d.* bps/)).not.toBeInTheDocument();
  });

  it('Converts view: strip totals, columns and the expanded quote', async () => {
    mockTrades(mixed);
    renderWithClient(<TradesPanel />);
    await userEvent.click(await screen.findByRole('radio', { name: /^Converts/ }));

    expect(screen.queryByRole('radio', { name: 'Group by order' })).not.toBeInTheDocument();
    for (const h of ['Venue', 'Convert', 'Sent', 'Rate', 'Received', 'Cost']) {
      expect(screen.getAllByText(h).length).toBeGreaterThan(0);
    }
    expect(screen.getByText('$20,100.00')).toBeInTheDocument();
    expect(screen.getByText('$20,066.56')).toBeInTheDocument();
    expect(screen.getByText('$33.44')).toHaveClass('text-rose-400');
    expect(screen.getByText('16.6 bps')).toHaveClass('text-rose-400');
    expect(screen.getByText('1 Convert not counted')).toBeInTheDocument();
    expect(screen.getByText('12,080.16')).toBeInTheDocument();
    expect(screen.getByText('0.99836')).toBeInTheDocument();
    expect(screen.getByText('0.99830')).toBeInTheDocument();
    const since = screen.getByText(/^5 fills loaded · since /);
    expect(since.compareDocumentPosition(screen.getByText('Avg cost')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByLabelText('toggle details')).toHaveLength(2);

    await userEvent.click(screen.getAllByLabelText('toggle details')[0]);
    expect(screen.getByText('quote-a')).toBeInTheDocument();
    expect(screen.getByText('o-a')).toBeInTheDocument();
    expect(screen.getByText('$0.00')).toBeInTheDocument();
    expect(screen.getByText(/Gate charges no fee on a Convert/)).toBeInTheDocument();
  });

  it('keeps cents when 1,000 Converts of $6M are summed', async () => {
    const big = Array.from({ length: 1000 }, (_, i) =>
      convertFill(`big-${i}`, 1_751_000_000 + i, {
        from: 'USDC',
        to: 'USDT',
        sent: 6_123_456.78,
        received: 6_113_046.903474,
        rate: 0.9983,
        costUsd: 10_409.876526,
      }),
    );
    mockTrades(big);
    renderWithClient(<TradesPanel />);
    await userEvent.click(await screen.findByRole('radio', { name: /^Converts/ }));

    expect(screen.getByText('$6,123,456,780.00')).toBeInTheDocument();
    expect(screen.getByText('$6,113,046,903.47')).toBeInTheDocument();
    expect(screen.getByText('$10,409,876.53')).toBeInTheDocument();
    expect(screen.getAllByText('17.0 bps')).toHaveLength(51);
    expect(screen.getByText('1–50 of 1000')).toBeInTheDocument();
  });

  it('shows 50 rows a page, and the next arrow on the last page loads the next 100 fills from Gate', async () => {
    const fills = Array.from({ length: 120 }, (_, i) =>
      convertFill(`p-${i}`, 1_751_000_000 + i, { from: 'USDC', to: 'USDT', sent: 10, received: 9.99, rate: 0.999, costUsd: 0.01 }),
    );
    let calls = 0;
    server.use(
      http.get('/api/trades', ({ request }) => {
        calls += 1;
        const page = Number(new URL(request.url).searchParams.get('page'));
        const slice = page === 1 ? fills.slice(0, 100) : fills.slice(100);
        return HttpResponse.json(env<TradesResponse>({ trades: slice, page, limit: 100, hasMore: page === 1 }));
      }),
    );
    renderWithClient(<TradesPanel />);
    await userEvent.click(await screen.findByRole('radio', { name: /^Converts/ }));

    expect(await screen.findByText('1–50 of 100+')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '2' }));
    expect(screen.getByText('51–100 of 100+')).toBeInTheDocument();
    expect(calls).toBe(1);

    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByText('101–120 of 120')).toBeInTheDocument();
    expect(calls).toBe(2);
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();

    await userEvent.type(screen.getByRole('searchbox', { name: 'Search symbol' }), 'usdc');
    expect(screen.getByText('1–50 of 120')).toBeInTheDocument();
  });

  it('the next arrow on a part-full last page fills that page, so no row is skipped', async () => {
    const fills = Array.from({ length: 130 }, (_, i) =>
      convertFill(`q-${i}`, 1_751_000_000 + i, { from: 'USDC', to: 'USDT', sent: 10, received: 9.99, rate: 0.999, costUsd: 0.01 }),
    );
    server.use(
      http.get('/api/trades', ({ request }) => {
        const page = Number(new URL(request.url).searchParams.get('page'));
        const slice = page === 1 ? fills.slice(0, 65) : fills.slice(65);
        return HttpResponse.json(env<TradesResponse>({ trades: slice, page, limit: 100, hasMore: page === 1 }));
      }),
    );
    renderWithClient(<TradesPanel />);
    await userEvent.click(await screen.findByRole('radio', { name: /^Converts/ }));
    await userEvent.click(await screen.findByRole('button', { name: '2' }));
    expect(screen.getByText('51–65 of 65+')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByText('51–100 of 130')).toBeInTheDocument();
  });

  it('a search typed while the next fills load keeps the first page', async () => {
    const fills = Array.from({ length: 150 }, (_, i) =>
      convertFill(`r-${i}`, 1_751_000_000 + i, { from: 'USDC', to: 'USDT', sent: 10, received: 9.99, rate: 0.999, costUsd: 0.01 }),
    );
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get('/api/trades', async ({ request }) => {
        const page = Number(new URL(request.url).searchParams.get('page'));
        if (page !== 1) await held;
        const slice = page === 1 ? fills.slice(0, 100) : fills.slice(100);
        return HttpResponse.json(env<TradesResponse>({ trades: slice, page, limit: 100, hasMore: page === 1 }));
      }),
    );
    renderWithClient(<TradesPanel />);
    await userEvent.click(await screen.findByRole('radio', { name: /^Converts/ }));
    await userEvent.click(await screen.findByRole('button', { name: '2' }));
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search symbol' }), 'usdc');
    release();
    expect(await screen.findByText('1–50 of 150')).toBeInTheDocument();
  });

  it('a page number clicked while the next fills load keeps that page', async () => {
    const fills = Array.from({ length: 150 }, (_, i) =>
      convertFill(`p-${i}`, 1_751_000_000 + i, { from: 'USDC', to: 'USDT', sent: 10, received: 9.99, rate: 0.999, costUsd: 0.01 }),
    );
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get('/api/trades', async ({ request }) => {
        const page = Number(new URL(request.url).searchParams.get('page'));
        if (page !== 1) await held;
        const slice = page === 1 ? fills.slice(0, 100) : fills.slice(100);
        return HttpResponse.json(env<TradesResponse>({ trades: slice, page, limit: 100, hasMore: page === 1 }));
      }),
    );
    renderWithClient(<TradesPanel />);
    await userEvent.click(await screen.findByRole('radio', { name: /^Converts/ }));
    await userEvent.click(await screen.findByRole('button', { name: '2' }));
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await userEvent.click(screen.getByRole('button', { name: '1' }));
    release();
    expect(await screen.findByText('1–50 of 150')).toBeInTheDocument();
  });
});
