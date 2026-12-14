import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { submitHeader } from '../api/submitHeader';
import { sharingKey } from '../chat/sharingApi';
import type { BorosPairSimulation } from '../api/types';
import { borosSimLegs, borosSimShown, closingSides, fundingShown, resetBlockedSeen, trackBlocked, trackSubmit } from './track';

describe('trackSubmit', () => {
  it('returns null and arms no header when the event cannot be built, so the press goes ahead', () => {
    const qc = new QueryClient();
    qc.setQueryData(sharingKey, { on: true, saved: true, locked: null, lastSentAt: null, lastError: null });
    const shown = Object.defineProperty({}, 'feesUsd', {
      enumerable: true,
      get() {
        throw new Error('not ready');
      },
    });
    expect(trackSubmit(qc, { action: 'open', button: 'pair-ticket', shown })).toBeNull();
    expect(submitHeader()).toBeUndefined();
  });

  it('builds the event inside its own guard: a builder that throws cannot stop the send', () => {
    const qc = new QueryClient();
    qc.setQueryData(sharingKey, { on: true, saved: true, locked: null, lastSentAt: null, lastError: null });
    // A quote whose leg lacks `sizing.orderSide`.
    const sim = { collateralPriceUsd: 1, legs: [{ direction: 'long', sizing: { currentSize: 0, deltaSize: 5 } }] } as unknown as BorosPairSimulation;
    expect(() => trackSubmit(qc, () => ({ action: 'open', button: 'boros-pair', legs: borosSimLegs(sim, null) }))).not.toThrow();
    expect(() =>
      trackSubmit(qc, () => {
        throw new Error('odd quote');
      }),
    ).not.toThrow();
    expect(submitHeader()).toBeUndefined();
  });

  it('never builds the event while sharing is off', () => {
    const build = vi.fn(() => ({ action: 'open' as const, button: 'boros-pair' }));
    expect(trackSubmit(new QueryClient(), build)).toBeNull();
    expect(build).not.toHaveBeenCalled();
  });
});

describe('trackBlocked', () => {
  const posted: unknown[] = [];
  beforeEach(() => {
    posted.length = 0;
    resetBlockedSeen();
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      posted.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const on = () => {
    const qc = new QueryClient();
    qc.setQueryData(sharingKey, { on: true, saved: true, locked: null, lastSentAt: null, lastError: null });
    return qc;
  };

  it('posts one event per button, stage and code in five minutes', () => {
    const qc = on();
    const b = { button: 'boros-pair', stage: 'press' as const, code: 'cross-short-margin', coin: 'ETH', marginRequired: 40, availableMargin: 27.5 };
    trackBlocked(qc, b, 0);
    trackBlocked(qc, b, 60_000);
    trackBlocked(qc, { ...b, code: 'stale-simulation' }, 60_000);
    trackBlocked(qc, b, 5 * 60_000);
    expect(posted).toEqual([
      expect.objectContaining({ type: 'blocked', code: 'cross-short-margin', marginRequired: 40, availableMargin: 27.5, pressedAt: new Date(0).toISOString() }),
      expect.objectContaining({ code: 'stale-simulation' }),
      expect.objectContaining({ code: 'cross-short-margin', pressedAt: new Date(5 * 60_000).toISOString() }),
    ]);
  });

  it('posts nothing while sharing is off', () => {
    trackBlocked(new QueryClient(), { button: 'boros-pair', stage: 'press', code: 'x' });
    expect(posted).toEqual([]);
  });
});

describe('leg sides', () => {
  it('names a Boros leg by the position it builds and the order it sends', () => {
    const sim = {
      collateralPriceUsd: 3000,
      legs: [
        { marketId: 1, venue: 'Hyperliquid', direction: 'long', execApr: 0.1, sizing: { currentSize: 2, deltaSize: -2, orderSide: 'short' }, takerFeeCost: 0.01 },
        { marketId: 2, venue: 'Binance', direction: 'short', execApr: 0.07, sizing: { deltaSize: 0, orderSide: 'long' } },
      ],
    } as unknown as BorosPairSimulation;
    // Reducing a long sells it; the untraded partner is left out.
    expect(borosSimLegs(sim)).toEqual([expect.objectContaining({ marketId: 1, positionSide: 'long', orderSide: 'sell', estimatedFeesUsd: 30 })]);
  });

  it('names a closing leg by the position held, whatever direction the quote gives it', () => {
    const sim = {
      collateralPriceUsd: 3000,
      legs: [
        // A close of a 0.3 short: the quote's direction is the order's.
        { marketId: 72, venue: 'HL-GATE', direction: 'long', execApr: 0.06, sizing: { currentSize: -0.3, deltaSize: 0.3, resultingSize: 0, orderSide: 'long' } },
        // A roll exit of a long.
        { marketId: 65, venue: 'Gate', direction: 'short', execApr: 0.05, sizing: { currentSize: 0.3, deltaSize: -0.15, resultingSize: 0.15, orderSide: 'short' } },
        // A new short.
        { marketId: 73, venue: 'Gate', direction: 'short', execApr: 0.05, sizing: { currentSize: 0, deltaSize: -0.2, resultingSize: -0.2, orderSide: 'short' } },
      ],
    } as unknown as BorosPairSimulation;
    expect(borosSimLegs(sim).map((l) => [l.marketId, l.venue, l.positionSide, l.orderSide])).toEqual([
      [72, 'HL-GATE', 'short', 'buy'],
      [65, 'Gate', 'long', 'sell'],
      [73, 'Gate', 'short', 'sell'],
    ]);
    expect(borosSimShown(sim)).toMatchObject({ positionBefore2: [0.3, 'coin'], positionAfter2: [0.15, 'coin'], positionAfter3: [0.2, 'coin'] });
  });

  it('records each account\'s available margin before and after', () => {
    expect(fundingShown([{ availableBefore: 3.19, availableAfter: 3.18 }])).toEqual({ availableBefore: [3.19, 'coin'], availableAfter: [3.18, 'coin'] });
    expect(fundingShown([{ availableBefore: 1, availableAfter: null }, { availableBefore: 2, availableAfter: 1.5 }])).toEqual({
      availableBefore1: [1, 'coin'],
      availableAfter1: [null, 'coin'],
      availableBefore2: [2, 'coin'],
      availableAfter2: [1.5, 'coin'],
    });
    expect(fundingShown(null)).toEqual({ availableBefore: [null, 'coin'], availableAfter: [null, 'coin'] });
  });

  it('names a close by the position it closes and the order that closes it', () => {
    expect(closingSides('LONG')).toEqual({ positionSide: 'long', orderSide: 'sell' });
    expect(closingSides('short')).toEqual({ positionSide: 'short', orderSide: 'buy' });
  });
});
