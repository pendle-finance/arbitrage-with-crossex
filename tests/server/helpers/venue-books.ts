import nock from 'nock';

type Venue = 'HYPERLIQUID' | 'OKX' | 'GATE';

export type BookQuote = { mid: number; qty: number; wideQty?: number } | null;

export function mockVenueBooks(over: Partial<Record<Venue, BookQuote>> = {}): Record<Venue, BookQuote> {
  const deep = { mid: 2500, qty: 1_000_000 };
  const books: Record<Venue, BookQuote> = { HYPERLIQUID: deep, OKX: deep, GATE: deep, ...over };
  const reply = (venue: Venue, shape: (bid: [number, number], ask: [number, number]) => unknown) => (uri: string): [number, nock.Body] => {
    const book = books[venue];
    if (!book) return [500, {}];
    const qty = uri.includes('books-full') ? (book.wideQty ?? book.qty) : book.qty;
    return [200, shape([book.mid * 0.9999, qty], [book.mid * 1.0001, qty]) as nock.Body];
  };
  const hl = ([px, sz]: [number, number]) => ({ px: String(px), sz: String(sz), n: 1 });
  nock('https://api.hyperliquid.xyz')
    .persist()
    .post('/info', (body) => body.type === 'l2Book')
    .reply(reply('HYPERLIQUID', (bid, ask) => ({ levels: [[hl(bid)], [hl(ask)]] })));
  const okx = nock('https://www.okx.com').persist();
  okx.get('/api/v5/public/instruments').query(true).reply(200, { data: [{ ctVal: '1' }] });
  okx
    .get(/^\/api\/v5\/market\/books(-full)?$/)
    .query(true)
    .reply(reply('OKX', (bid, ask) => ({ data: [{ bids: [bid.map(String)], asks: [ask.map(String)] }] })));
  const gate = nock('https://api.gateio.ws').persist();
  gate
    .get(/^\/api\/v4\/futures\/usdt\/contracts\//)
    .query(true)
    .reply(200, { quanto_multiplier: '1', order_price_round: '0.01' });
  gate
    .get('/api/v4/futures/usdt/order_book')
    .query(true)
    .reply(reply('GATE', ([bid, s], [ask]) => ({ bids: [{ p: String(bid), s }], asks: [{ p: String(ask), s }] })));
  return books;
}
