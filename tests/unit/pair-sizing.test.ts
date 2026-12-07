import { describe, expect, it } from 'vitest';
import type { Symbol as RuleSymbol } from 'gate-api';
import { resolveActions, type ActionInput, type ResolvedAction } from '../../src/core/actions';
import type { Clients } from '../../src/core/clients';
import type { NormalizedBook } from '../../src/core/estimate/books';
import { clientsWith } from '../helpers/fake-clients';

const GATE = 'GATE_FUTURE_BTC_USDT';
const OKX = 'OKX_FUTURE_BTC_USDT';

const rule = (symbol: string, lotSize: string, minNotional = '5'): RuleSymbol =>
  ({
    symbol,
    exchangeType: symbol.split('_')[0],
    businessType: 'FUTURE',
    state: 'live',
    lotSize,
    tickSize: '0.1',
    minSize: '0.0001',
    minNotional,
  }) as RuleSymbol;

const fakeClients = (rules: RuleSymbol[]): Clients =>
  clientsWith({ listCrossexRuleSymbols: async () => ({ body: rules }), listCrossexPositions: async () => ({ body: [] }) });

const booksAt = (mids: Record<string, number>) => async (symbol: string): Promise<NormalizedBook | null> => {
  const mid = mids[symbol];
  return mid ? { bids: [[mid - 0.5, 1_000]], asks: [[mid + 0.5, 1_000]], ts: 0 } : null;
};
const AT_65K = { mode: 'preview', book: booksAt({ [GATE]: 65_000, [OKX]: 65_000 }) } as const;
const NO_BOOK = { mode: 'preview', book: booksAt({}) } as const;

const leg = (symbol: string, side: 'BUY' | 'SELL', size: { qty?: string; notional?: string }): ActionInput => ({
  kind: 'open-market',
  symbol,
  side,
  pairGroupId: 'g1',
  ...size,
});

const codes = (r: ResolvedAction[]): string[] => r.flatMap((l) => l.violations.map((v) => v.code));
const messages = (r: ResolvedAction[]): string[] => r.flatMap((l) => l.violations.map((v) => v.message));
const warnings = (r: ResolvedAction[]): string[] => r.flatMap((l) => l.warnings);

describe('shared pair sizing', () => {
  it('coin-sized pair: both legs take the coarser lot, with no warning about the rounding', async () => {
    const clients = fakeClients([rule(GATE, '0.001'), rule(OKX, '0.0001')]);
    const r = await resolveActions(
      clients,
      [leg(GATE, 'BUY', { qty: '2.5296' }), leg(OKX, 'SELL', { qty: '2.5296' })],
      AT_65K,
    );

    expect(r.map((l) => l.qty)).toEqual(['2.529', '2.529']);
    expect(codes(r)).not.toContain('pair-qty-mismatch');
    expect(warnings(r).some((w) => w.startsWith('Size set to'))).toBe(false);
  });

  it('coin-sized pair sizes with no reference price, and skips the min-notional check', async () => {
    const clients = fakeClients([rule(GATE, '0.001', '1000'), rule(OKX, '0.0001', '1000')]);
    const r = await resolveActions(
      clients,
      [leg(GATE, 'BUY', { qty: '2.5296' }), leg(OKX, 'SELL', { qty: '2.5296' })],
      { mode: 'execute' },
    );

    expect(r.map((l) => l.qty)).toEqual(['2.529', '2.529']);
    expect(codes(r)).toEqual([]);
    expect(r.every((l) => Number.isFinite(l.estNotional))).toBe(true);
  });

  it('keeps a leg priced off its own limit price when the shared sizing has no price', async () => {
    const clients = fakeClients([rule(GATE, '0.001'), rule(OKX, '0.0001')]);
    const r = await resolveActions(
      clients,
      [
        { kind: 'open-limit', symbol: GATE, side: 'BUY', qty: '2.5296', price: '65000', pairGroupId: 'g1' },
        leg(OKX, 'SELL', { qty: '2.5296' }),
      ],
      NO_BOOK,
    );

    expect(r.map((l) => l.qty)).toEqual(['2.529', '2.529']);
    expect(r[0].estNotional).toBeCloseTo(2.529 * 65_000);
    expect(Number.isFinite(r[1].estNotional)).toBe(true);
  });

  it('values a maker leg at its own limit price, not the market reference', async () => {
    const clients = fakeClients([rule(GATE, '0.001'), rule(OKX, '0.0001')]);
    const r = await resolveActions(
      clients,
      [
        { kind: 'open-limit', symbol: GATE, side: 'BUY', qty: '2.5296', price: '60000', pairGroupId: 'g1' },
        leg(OKX, 'SELL', { qty: '2.5296' }),
      ],
      AT_65K,
    );

    expect(r.map((l) => l.qty)).toEqual(['2.529', '2.529']);
    expect(r[0].estNotional).toBeCloseTo(2.529 * 60_000);
    expect(r[1].estNotional).toBeCloseTo(2.529 * 65_000);
  });

  it('refuses a pair with one leg in coins and one in dollars', async () => {
    const clients = fakeClients([rule(GATE, '0.001'), rule(OKX, '0.0001')]);
    const r = await resolveActions(
      clients,
      [leg(GATE, 'BUY', { qty: '2.5296' }), leg(OKX, 'SELL', { notional: '164000' })],
      AT_65K,
    );

    const first = r.map((l) => l.violations.find((v) => v.code === 'pair-qty-mismatch')?.message);
    expect(first).toEqual([
      'Pair legs are sized differently: one in coins, one in dollars. Size both the same way.',
      'Pair legs are sized differently: one in coins, one in dollars. Size both the same way.',
    ]);
    expect(messages(r).some((m) => m.startsWith('pair sizing:'))).toBe(false);
  });

  it('refuses two different coin sizes instead of adopting one of them', async () => {
    const clients = fakeClients([rule(GATE, '0.001'), rule(OKX, '0.001')]);
    const r = await resolveActions(
      clients,
      [leg(GATE, 'BUY', { qty: '2.5' }), leg(OKX, 'SELL', { qty: '2.4' })],
      AT_65K,
    );

    expect(codes(r)).toContain('pair-qty-mismatch');
    expect(messages(r)).toContain('pair legs have different qty (2.5 vs 2.4) — use one shared qty');
  });

  it('names both venues when the two lots have no common size', async () => {
    const clients = fakeClients([rule(GATE, '0.003'), rule(OKX, '0.002')]);
    const r = await resolveActions(
      clients,
      [leg(GATE, 'BUY', { qty: '0.009' }), leg(OKX, 'SELL', { qty: '0.009' })],
      AT_65K,
    );

    const lot = r.map((l) => l.violations.find((v) => v.code === 'lot-incompatible')?.message);
    expect(lot).toEqual([
      `${GATE} trades in steps of 0.003 and ${OKX} in steps of 0.002 — no size fits both legs`,
      `${GATE} trades in steps of 0.003 and ${OKX} in steps of 0.002 — no size fits both legs`,
    ]);
    expect(messages(r).some((m) => m.includes('--qty'))).toBe(false);
  });

  it('dollar-sized pair keeps its shared size and its min-notional check', async () => {
    const rules = [rule(GATE, '0.001'), rule(OKX, '0.0001')];
    const both = [leg(GATE, 'BUY', { notional: '500' }), leg(OKX, 'SELL', { notional: '500' })];

    const ok = await resolveActions(fakeClients(rules), both, AT_65K);
    expect(ok.map((l) => l.qty)).toEqual(['0.007', '0.007']);
    expect(codes(ok)).not.toContain('pair-qty-mismatch');

    const rich = [rule(GATE, '0.001', '1000'), rule(OKX, '0.0001', '1000')];
    const low = await resolveActions(fakeClients(rich), both, AT_65K);
    expect(codes(low)).toContain('below-min-notional');
    expect(messages(low)).toContain(
      `this size is worth 455.00, below ${GATE}'s minimum order value of 1000 — increase it`,
    );
    // It used to read "below a leg min notional (1000); increase --notional" — a
    // flag that does not exist, and no way to tell which leg was too small.
    expect(messages(low).some((m) => /--\w/.test(m))).toBe(false);
  });

  it('leaves a dollar-sized pair unsized when there is no reference price', async () => {
    const clients = fakeClients([rule(GATE, '0.001'), rule(OKX, '0.0001')]);
    const r = await resolveActions(
      clients,
      [leg(GATE, 'BUY', { notional: '500' }), leg(OKX, 'SELL', { notional: '500' })],
      NO_BOOK,
    );

    expect(r.map((l) => l.qty)).toEqual(['', '']);
    expect(messages(r)).toEqual(['No BTC price on Gate right now. Try again.', 'No BTC price on OKX right now. Try again.']);
    expect(codes(r)).toEqual(['ref-price-unavailable', 'ref-price-unavailable']);
  });

  it('values each leg at the mid of its own venue, not at one price for the name', async () => {
    const r = await resolveActions(
      fakeClients([rule(GATE, '0.001'), rule(OKX, '0.0001')]),
      [leg(GATE, 'BUY', { qty: '2' }), leg(OKX, 'SELL', { qty: '2' })],
      { mode: 'preview', book: booksAt({ [GATE]: 65_000, [OKX]: 30_000 }) },
    );

    expect(r.map((l) => l.estNotional)).toEqual([130_000, 60_000]);
    expect(r.map((l) => l.refPrice?.value)).toEqual([65_000, 30_000]);
  });
});

describe('POC limit price', () => {
  // A POC price rests, so it snaps AWAY from crossing; a nearest snap can land a
  // BUY on the ask. 65000.06 → BUY 65000 (nearest 65000.1); 65000.04 → SELL
  // 65000.1 (nearest 65000).
  it('snaps a resting price directionally, not to the nearest tick', async () => {
    const clients = fakeClients([rule(GATE, '0.001'), rule(OKX, '0.0001')]);
    const r = await resolveActions(
      clients,
      [
        { kind: 'open-limit', symbol: GATE, side: 'BUY', qty: '0.01', price: '65000.06', tif: 'POC' },
        { kind: 'open-limit', symbol: OKX, side: 'SELL', qty: '0.01', price: '65000.04', tif: 'POC' },
      ],
      { mode: 'execute' },
    );

    expect(r.map((l) => l.price)).toEqual(['65000', '65000.1']);
  });
});
