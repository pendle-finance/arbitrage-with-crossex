import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { submitHeader } from '../api/submitHeader';
import { sharingKey } from '../chat/sharingApi';
import type { BorosPairSimulation } from '../api/types';
import { borosSimLegs, closingSides, resetBlockedSeen, trackBlocked, trackSubmit } from './track';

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
        { marketId: 1, venue: 'Hyperliquid', direction: 'long', execApr: 0.1, sizing: { deltaSize: -2, orderSide: 'short' }, takerFeeCost: 0.01 },
        { marketId: 2, venue: 'Binance', direction: 'short', execApr: 0.07, sizing: { deltaSize: 0, orderSide: 'long' } },
      ],
    } as unknown as BorosPairSimulation;
    // Reducing a long sells it; the untraded partner is left out.
    expect(borosSimLegs(sim)).toEqual([expect.objectContaining({ marketId: 1, positionSide: 'long', orderSide: 'sell', estimatedFeesUsd: 30 })]);
  });

  it('names a close by the position it closes and the order that closes it', () => {
    expect(closingSides('LONG')).toEqual({ positionSide: 'long', orderSide: 'sell' });
    expect(closingSides('short')).toEqual({ positionSide: 'short', orderSide: 'buy' });
  });
});
