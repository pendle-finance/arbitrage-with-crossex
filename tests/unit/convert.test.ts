import { describe, expect, it } from 'vitest';
import { convertFill, marketKind } from '../../src/core/convert';

describe('convertFill', () => {
  it('SELL sends the base coin and receives qty × price of the quote', () => {
    const c = convertFill('HYPERLIQUID_CONVERT_USDC_USDT', 'SELL', '12100', '0.99836');
    expect(c).toMatchObject({ from: 'USDC', to: 'USDT', sent: 12_100, rate: 0.99836 });
    expect(c!.received).toBeCloseTo(12_080.156, 6);
    expect(c!.costUsd).toBeCloseTo(19.844, 6);
  });

  it('BUY sends qty × price of the quote and receives qty of the base', () => {
    const c = convertFill('LIGHTER_CONVERT_USDT_USDC', 'buy', '50', '1.002');
    expect(c).toMatchObject({ from: 'USDC', to: 'USDT', received: 50 });
    expect(c!.sent).toBeCloseTo(50.1, 9);
    expect(c!.rate).toBeCloseTo(50 / 50.1, 12);
    expect(c!.costUsd).toBeCloseTo(0.1, 9);
  });

  it('keeps cents at $6M both ways', () => {
    const sell = convertFill('HYPERLIQUID_CONVERT_USDC_USDT', 'SELL', '6000000', '0.9977');
    const buy = convertFill('HYPERLIQUID_CONVERT_USDT_USDC', 'BUY', '6000000', '1.0023');
    expect(sell!.costUsd).toBeCloseTo(13_800, 2);
    expect(sell!.received).toBeCloseTo(5_986_200, 2);
    expect(buy!.costUsd).toBeCloseTo(13_800, 2);
    expect(buy!.sent).toBeCloseTo(6_013_800, 2);
  });

  it('a rate above 1.0000 is a negative cost', () => {
    expect(convertFill('LIGHTER_CONVERT_USDT_USDC', 'SELL', '1000', '1.0005')!.costUsd).toBeCloseTo(-0.5, 9);
  });

  it('a bad qty, price, side or symbol is not a Convert cost', () => {
    expect(convertFill('LIGHTER_CONVERT_USDT_USDC', 'SELL', '0', '0.998')).toBeNull();
    expect(convertFill('LIGHTER_CONVERT_USDT_USDC', 'SELL', '10', 'abc')).toBeNull();
    expect(convertFill('LIGHTER_CONVERT_USDT_USDC', 'SELL', 'Infinity', '0.998')).toBeNull();
    expect(convertFill('LIGHTER_CONVERT_USDT_USDC', '', '10', '0.998')).toBeNull();
    expect(convertFill('LIGHTER_CONVERT_USDT_USDC', undefined, '10', '0.998')).toBeNull();
    expect(convertFill('GATE_SPOT_USDC_USDT', 'SELL', '10', '0.998')).toBeNull();
    expect(convertFill('GATE_CONVERT_ETH_USDT', 'SELL', '1', '3000')).toBeNull();
  });
});

describe('marketKind', () => {
  it('reads the business segment of the symbol', () => {
    expect(marketKind('HYPERLIQUID_FUTURE_ETH_USDC')).toBe('perp');
    expect(marketKind('GATE_SPOT_USDC_USDT')).toBe('spot');
    expect(marketKind('LIGHTER_CONVERT_USDT_USDC')).toBe('convert');
    expect(marketKind('GATE_MARGIN_ETH_USDT')).toBe('other');
    expect(marketKind('')).toBe('other');
  });
});
