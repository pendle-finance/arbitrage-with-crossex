import { describe, expect, it, vi } from 'vitest';
import type { Clients } from '../../src/core/clients';
import { fetchVenueBook } from '../../src/core/estimate/books';
import { gateVenue } from '../../src/engine/venueGate';

vi.mock('../../src/core/estimate/books', () => ({ fetchVenueBook: vi.fn() }));

const book = (bid: string, ask: string) =>
  ({ bids: [[bid, '1']], asks: [[ask, '1']] }) as unknown as Awaited<ReturnType<typeof fetchVenueBook>>;

describe('gateVenue.touch', () => {
  // The touch price rests post-only, so it snaps AWAY from crossing. One gap
  // behind the touch: BUY 2·100.017 − 100.018 = 100.016 → 100.01 (nearest
  // 100.02); SELL 2·100.011 − 100.010 = 100.012 → 100.02 (nearest 100.01).
  it('snaps the behind-touch price directionally, not to the nearest tick', async () => {
    vi.mocked(fetchVenueBook).mockResolvedValueOnce(book('100.017', '100.018'));
    vi.mocked(fetchVenueBook).mockResolvedValueOnce(book('100.010', '100.011'));
    const venue = gateVenue(() => ({}) as Clients);

    expect(await venue.touch('BINANCE_FUTURE_ETH_USDT', 'BUY', '0.01')).toBe('100.01');
    expect(await venue.touch('BINANCE_FUTURE_ETH_USDT', 'SELL', '0.01')).toBe('100.02');
  });
});

describe('gateVenue.refPrice', () => {
  const ETH = 'HYPERLIQUID_FUTURE_ETH_USDC';
  const row = (symbol: string, positionQty: string, markPrice: string) => ({ symbol, positionQty, markPrice });
  const priceWith = async (rows: unknown[], read?: Awaited<ReturnType<typeof fetchVenueBook>>) => {
    vi.mocked(fetchVenueBook).mockResolvedValueOnce(read ?? null);
    const listCrossexPositions = vi.fn(async () => ({ body: rows }));
    const price = await gateVenue(() => ({ crossEx: { listCrossexPositions } }) as unknown as Clients).refPrice(ETH);
    return { price, listCrossexPositions };
  };

  it('is the mid of the book, with no position read', async () => {
    const { price, listCrossexPositions } = await priceWith([row(ETH, '1', '9')], { bids: [[99, 1]], asks: [[101, 1]], ts: 0 });
    expect(price).toBe('100');
    expect(listCrossexPositions).not.toHaveBeenCalled();
  });

  it('with no book, is the mark of the position held in exactly that contract, read now', async () => {
    const { price, listCrossexPositions } = await priceWith([row('GATE_FUTURE_ETH_USDT', '1', '7'), row(ETH, '-2', '2501.5')]);
    expect(price).toBe('2501.5');
    expect(listCrossexPositions).toHaveBeenCalledWith({ symbol: ETH });
  });

  it('is null with no book and nothing held there', async () => {
    expect((await priceWith([row('GATE_FUTURE_ETH_USDT', '1', '7')])).price).toBeNull();
    expect((await priceWith([row(ETH, '0', '2500')])).price).toBeNull();
    expect((await priceWith([row(ETH, '1', '0')])).price).toBeNull();
  });
});
