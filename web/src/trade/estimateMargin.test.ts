import { describe, expect, it } from 'vitest';
import type { ActionInput } from '../api/types';
import { previewFor } from '../test/fixtures';
import { estimateMargin } from './previewBits';

const open = (symbol: string, side: 'BUY' | 'SELL'): ActionInput => ({ kind: 'open-market', symbol, side, notional: '1200', leverage: 1 });
const leg = (symbol: string, side: 'BUY' | 'SELL', estNotional: number) =>
  previewFor(open(symbol, side), { estNotional, leverage: { requested: 1, max: 20 } });

describe('estimateMargin', () => {
  it('sums the margin of both priced legs', () => {
    const margin = estimateMargin([leg('GATE_FUTURE_BB_USDT', 'BUY', 1200), leg('LIGHTER_FUTURE_BB_USDC', 'SELL', 1200)], []);
    expect(margin).toMatchObject({ required: 2400, confident: true });
  });

  it('a leg with no price makes the total unknown, never a total of the priced leg alone', () => {
    const margin = estimateMargin([leg('GATE_FUTURE_BB_USDT', 'BUY', 1200), leg('LIGHTER_FUTURE_BB_USDC', 'SELL', 0)], []);
    expect(margin.confident).toBe(false);
  });

  it('a close with no price still needs no margin', () => {
    const close = previewFor({ kind: 'close-position', symbol: 'GATE_FUTURE_BB_USDT' }, { estNotional: 0 });
    expect(estimateMargin([close], [])).toMatchObject({ required: 0, confident: true });
  });
});
