import { describe, expect, it } from 'vitest';
import type { BorosPairContext, BorosPairMarketRow } from '../../api/types';
import { openSpreadsOf, sizeUpOf, type SizeUpInput } from './sizeUp';

const NOW = 1_797_000_000;
const DAY = 86_400;
const JAN = NOW + 43 * DAY;
const MAR = NOW + 100 * DAY;
const BTC_TOKEN = 1;
const USDT_TOKEN = 3;

const row = (over: Partial<BorosPairMarketRow> & Pick<BorosPairMarketRow, 'marketId' | 'venue'>): BorosPairMarketRow => ({
  name: `${over.venue} BTC`,
  base: 'BTC',
  tokenId: BTC_TOKEN,
  collateral: 'BTC',
  maturity: JAN,
  midApr: 0.08,
  markApr: 0.08,
  maxRateDeviationApr: 0.02,
  spreadVenues: null,
  isolatedOnly: false,
  onIsolatedMargin: false,
  isolatedHasPositionOrOrders: false,
  currentSize: 0,
  collateralPriceUsd: 90_000,
  closeOnly: false,
  ...over,
});

const gateJan = row({ marketId: 300, venue: 'GATE', currentSize: 4 });
const hlJan = row({ marketId: 301, venue: 'HYPERLIQUID', currentSize: -4 });
const hlJanUsdt = row({ marketId: 302, venue: 'HYPERLIQUID', tokenId: USDT_TOKEN, collateral: 'USDT' });
const gateMar = row({ marketId: 310, venue: 'GATE', maturity: MAR });
const hlMar = row({ marketId: 311, venue: 'HYPERLIQUID', maturity: MAR });
const spreadJan = row({ marketId: 400, venue: 'HYPERLIQUID', spreadVenues: ['HYPERLIQUID', 'GATE'] });

const context = (markets: BorosPairMarketRow[], spreadMarkets: BorosPairMarketRow[]): BorosPairContext => ({
  markets,
  spreadMarkets,
  crossByToken: [],
  isolatedByMarket: [],
  defaultSlippageApr: 0.0025,
  maxSlippageApr: 0.1,
});

const singlesPair: SizeUpInput['pair'] = {
  kind: 'singles',
  longVenue: 'GATE',
  shortVenue: 'HYPERLIQUID',
  soonestMaturitySec: JAN,
  legs: [
    { kind: 'perp', side: 'LONG' },
    { kind: 'perp', side: 'SHORT' },
    { kind: 'yu', side: 'LONG', marketId: 300, spreadVenues: null },
    { kind: 'yu', side: 'SHORT', marketId: 301, spreadVenues: null },
  ],
};

const spreadPair: SizeUpInput['pair'] = {
  kind: 'spread',
  longVenue: 'GATE',
  shortVenue: 'HYPERLIQUID',
  soonestMaturitySec: JAN,
  legs: [
    { kind: 'perp', side: 'LONG' },
    { kind: 'perp', side: 'SHORT' },
    { kind: 'yu', side: 'SHORT', marketId: 400, spreadVenues: ['HYPERLIQUID', 'GATE'] },
  ],
};

const choose = (over: Partial<SizeUpInput> & { ctx?: BorosPairContext }) =>
  sizeUpOf({
    group: { base: 'BTC', supported: true, borosOpen: [] },
    pair: singlesPair,
    markets: { data: over.ctx, isPending: false, failureCount: 0 },
    nowSec: NOW,
    ...over,
  });

describe('sizeUpOf', () => {
  it('a spread at the date wins over the singles', () => {
    const choice = choose({ ctx: context([gateJan, hlJan], [spreadJan]) });
    expect(choice).toEqual({ kind: 'on', legs: [{ marketId: 400, direction: 'short' }] });
  });

  it('a spread group adds on its own spread', () => {
    const held = { ...spreadJan, currentSize: -4 };
    const choice = choose({ pair: spreadPair, ctx: context([gateJan, hlJan], [held]) });
    expect(choice).toEqual({ kind: 'on', legs: [{ marketId: 400, direction: 'short' }] });
  });

  it('takes the spread side from which venue is first', () => {
    const flipped = { ...spreadJan, marketId: 401, spreadVenues: ['GATE', 'HYPERLIQUID'] as [string, string] };
    const choice = choose({ ctx: context([gateJan, hlJan], [flipped]) });
    expect(choice).toEqual({ kind: 'on', legs: [{ marketId: 401, direction: 'long' }] });
  });

  it('uses the held singles by id', () => {
    const choice = choose({ ctx: context([hlJanUsdt, gateJan, hlJan], []) });
    expect(choice).toEqual({
      kind: 'on',
      legs: [
        { marketId: 300, direction: 'long' },
        { marketId: 301, direction: 'short' },
      ],
    });
  });

  it('never adds into an opposite spread', () => {
    const opposite = { ...spreadJan, currentSize: 2 };
    const choice = choose({ ctx: context([gateJan, hlJan], [opposite]) });
    expect(choice).toEqual({
      kind: 'on',
      legs: [
        { marketId: 300, direction: 'long' },
        { marketId: 301, direction: 'short' },
      ],
    });
  });

  it('a closed spread falls back to the singles', () => {
    const closed = { ...spreadJan, closeOnly: true, currentSize: -4 };
    const choice = choose({ pair: spreadPair, ctx: context([hlJanUsdt, gateJan, hlJan], [closed]) });
    expect(choice).toEqual({
      kind: 'on',
      legs: [
        { marketId: 300, direction: 'long' },
        { marketId: 301, direction: 'short' },
      ],
    });
  });

  it('a paused spread falls back to the singles', () => {
    const paused = { ...spreadJan, paused: true, currentSize: -4 };
    const choice = choose({ pair: spreadPair, ctx: context([gateJan, hlJan], [paused]) });
    expect(choice).toEqual({
      kind: 'on',
      legs: [
        { marketId: 300, direction: 'long' },
        { marketId: 301, direction: 'short' },
      ],
    });
  });

  it('never falls back to singles on another collateral', () => {
    const closed = { ...spreadJan, closeOnly: true, currentSize: -4 };
    const gateUsdt = row({ marketId: 303, venue: 'GATE', tokenId: USDT_TOKEN, collateral: 'USDT' });
    const choice = choose({ pair: spreadPair, ctx: context([gateUsdt, hlJanUsdt], [closed]) });
    expect(choice).toEqual({ kind: 'off', reason: 'no-orders', maturity: JAN });
  });

  it('a spread elsewhere on isolated margin falls back to the singles', () => {
    const isolated = { ...spreadJan, onIsolatedMargin: true, isolatedHasPositionOrOrders: true };
    const choice = choose({ ctx: context([gateJan, hlJan], [isolated]) });
    expect(choice).toEqual({
      kind: 'on',
      legs: [
        { marketId: 300, direction: 'long' },
        { marketId: 301, direction: 'short' },
      ],
    });
  });

  it('never moves to another date', () => {
    const choice = choose({
      ctx: context([{ ...gateJan, closeOnly: true }, hlJan, gateMar, hlMar], [{ ...spreadJan, maturity: MAR }]),
    });
    expect(choice).toEqual({ kind: 'off', reason: 'no-orders', maturity: JAN });
  });

  it('a matured market takes no size up', () => {
    const choice = choose({ ctx: context([gateJan, hlJan], [spreadJan]), nowSec: JAN });
    expect(choice).toEqual({ kind: 'off', reason: 'no-orders', maturity: JAN });
  });

  it('is off when the date takes no orders', () => {
    const closed = { ...spreadJan, closeOnly: true, currentSize: -4 };
    const choice = choose({
      pair: spreadPair,
      ctx: context([{ ...gateJan, closeOnly: true }, { ...hlJan, paused: true }], [closed]),
    });
    expect(choice).toEqual({ kind: 'off', reason: 'no-orders', maturity: JAN });
  });

  it('is off when a size up would close a position', () => {
    const closed = { ...spreadJan, closeOnly: true, currentSize: -4 };
    const choice = choose({ pair: spreadPair, ctx: context([{ ...gateJan, currentSize: -1 }, hlJan], [closed]) });
    expect(choice).toEqual({ kind: 'off', reason: 'opposite', maturity: JAN });
  });

  it('is off for a coin the app cannot open', () => {
    const choice = choose({ group: { base: 'SOL', supported: false, borosOpen: [] }, pair: { ...singlesPair, legs: [] } });
    expect(choice).toEqual({ kind: 'off', reason: 'coin', coin: 'SOL' });
  });

  it('is off with two markets on one side', () => {
    const twoLongs = { ...singlesPair, legs: [...singlesPair.legs, { kind: 'yu' as const, side: 'LONG' as const, marketId: 302, spreadVenues: null }] };
    expect(choose({ pair: twoLongs })).toEqual({ kind: 'off', reason: 'two-on-one-side' });
    const twoSpreads = { ...spreadPair, legs: [...spreadPair.legs, { kind: 'yu' as const, side: 'SHORT' as const, marketId: 401, spreadVenues: null }] };
    expect(choose({ pair: twoSpreads })).toEqual({ kind: 'off', reason: 'two-on-one-side' });
  });

  it('is off when a group position is on isolated margin', () => {
    const group = { base: 'BTC', supported: true, borosOpen: [{ marketId: 301, marginMode: 'isolated' as const }] };
    expect(choose({ group })).toEqual({ kind: 'off', reason: 'isolated' });
    const isolatedRow = { ...hlJan, onIsolatedMargin: true, isolatedHasPositionOrOrders: true };
    expect(choose({ ctx: context([gateJan, isolatedRow], []) })).toEqual({ kind: 'off', reason: 'isolated' });
  });

  it('says when the markets are not read', () => {
    const loading = choose({ markets: { data: undefined, isPending: true, failureCount: 0 } });
    expect(loading).toEqual({ kind: 'off', reason: 'markets-loading' });
    const retrying = choose({ markets: { data: undefined, isPending: true, failureCount: 1 } });
    expect(retrying).toEqual({ kind: 'off', reason: 'markets-failed' });
    const failed = choose({ markets: { data: undefined, isPending: false, failureCount: 3 } });
    expect(failed).toEqual({ kind: 'off', reason: 'markets-failed' });
  });

  it('gives the first reason in order', () => {
    const group = { base: 'BTC', supported: true, borosOpen: [{ marketId: 300, marginMode: 'isolated' as const }] };
    const twoLongs = { ...singlesPair, legs: [...singlesPair.legs, { kind: 'yu' as const, side: 'LONG' as const, marketId: 302, spreadVenues: null }] };
    expect(choose({ group, pair: twoLongs })).toEqual({ kind: 'off', reason: 'two-on-one-side' });
    expect(choose({ group, markets: { data: undefined, isPending: true, failureCount: 0 } })).toEqual({ kind: 'off', reason: 'isolated' });
  });
});

describe('openSpreadsOf', () => {
  it('lists the open spreads on both venues, soonest first', () => {
    const ctx = context(
      [],
      [
        { ...spreadJan, marketId: 410, maturity: MAR },
        spreadJan,
        { ...spreadJan, marketId: 411, closeOnly: true },
        { ...spreadJan, marketId: 412, maturity: NOW },
        { ...spreadJan, marketId: 413, base: 'ETH' },
        { ...spreadJan, marketId: 414, spreadVenues: ['HYPERLIQUID', 'BINANCE'] },
      ],
    );
    const ids = openSpreadsOf(ctx, { base: 'btc', longVenue: 'Gate', shortVenue: 'hyperliquid' }, NOW).map((m) => m.marketId);
    expect(ids).toEqual([400, 410]);
  });

  it('is empty before the markets are read', () => {
    expect(openSpreadsOf(undefined, { base: 'BTC', longVenue: 'GATE', shortVenue: 'HYPERLIQUID' }, NOW)).toEqual([]);
  });
});
