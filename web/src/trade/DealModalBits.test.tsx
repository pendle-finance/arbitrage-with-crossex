import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { DealOrder } from '../api/types';
import { makeDealView } from '../test/fixtures';
import { dealRunProps } from './DealModalBits';

function doneBox(aFilled: string, bFilled: string, unhedged: string): string {
  const view = makeDealView({ pair: { mode: 'DONE', targetQty: '1' }, projection: { aFilled, bFilled, unhedged } });
  const { container } = render(<>{dealRunProps(view, null, 0, []).firstLine}</>);
  return container.firstElementChild?.className ?? '';
}

describe('deal done box tone', () => {
  it('is green only when the whole target filled and hedged', () => {
    expect(doneBox('1', '1', '0')).toContain('alert-green');
  });

  it('is red when nothing filled', () => {
    expect(doneBox('0', '0', '0')).toContain('alert-red');
  });

  it('is amber for a part fill cut short by a stop', () => {
    expect(doneBox('0.4', '0.4', '0')).toContain('alert-amber');
  });

  it('is amber when a filled part is not hedged', () => {
    expect(doneBox('1', '0.6', '0.4')).toContain('alert-amber');
  });
});

describe('single order done box tone', () => {
  const singleBox = (filled: string) => {
    const view = makeDealView({ pair: { mode: 'DONE', targetQty: '1', b: null }, projection: { aFilled: filled, bFilled: '0', unhedged: filled } });
    const { container } = render(<>{dealRunProps(view, null, 0, []).firstLine}</>);
    return container.firstElementChild?.className ?? '';
  };

  it('is green when the whole order filled', () => {
    expect(singleBox('1')).toContain('alert-green');
  });

  it.each(['OPENING', 'DONE'] as const)('has no not-hedged row while %s, though the server counts the whole fill there', (mode) => {
    const view = makeDealView({ pair: { mode, targetQty: '1', b: null }, projection: { aFilled: '1', bFilled: '0', unhedged: '1' } });
    const run = dealRunProps(view, null, 0, []);
    const { container } = render(<>{run.firstLine}</>);
    expect(container.textContent).not.toMatch(/not hedged/i);
    expect(run.rows.map((r) => r.label)).not.toContain('Not hedged now');
  });

  it('is amber when part of it filled', () => {
    expect(singleBox('0.4')).toContain('alert-amber');
  });
});

describe('deal done headline', () => {
  const headline = (close: boolean, aFilled: string, bFilled: string) => {
    const base = makeDealView();
    const view = makeDealView({
      pair: {
        mode: 'DONE',
        targetQty: '12',
        a: { ...base.pair.a, reduceOnly: close },
        b: base.pair.b && { ...base.pair.b, reduceOnly: close },
      },
      projection: { aFilled, bFilled, unhedged: String(Number(aFilled) - Number(bFilled)) },
    });
    const { container, unmount } = render(<>{dealRunProps(view, null, 0, []).firstLine}</>);
    const text = container.querySelector('p')?.textContent ?? '';
    unmount();
    return text;
  };

  it('names each leg when the two legs closed different sizes', () => {
    const text = headline(true, '12', '11.9588');
    expect(text).toMatch(/^Closed · Gate 12\.00 ETH \(\$30,000\) \/ Closed · Binance 11\.95\d* ETH/);
    expect(text).not.toMatch(/each/);
  });

  it('says each when both legs filled the same size', () => {
    expect(headline(false, '12', '12')).toMatch(/^Opened 12\.00 ETH each/);
  });
});

describe('deal done slippage', () => {
  const slip = (close: boolean, buyAvg: string, sellAvg: string) => {
    const base = makeDealView();
    const view = makeDealView({
      pair: { mode: 'DONE', targetQty: '12', a: { ...base.pair.a, reduceOnly: close }, b: base.pair.b && { ...base.pair.b, reduceOnly: close } },
      projection: { aFilled: '12', bFilled: '12', unhedged: '0' },
      avgPrice: { a: buyAvg, b: sellAvg },
    });
    const { container, unmount } = render(<>{dealRunProps(view, null, 0, []).firstLine}</>);
    const shown = [...container.querySelectorAll('span')].find((el) => /\$6\.00/.test(el.textContent ?? '') && /text-(emerald|rose)-400/.test(el.className));
    const out = { tone: shown?.className.includes('emerald') ? 'gain' : 'loss', value: shown?.textContent ?? '' };
    unmount();
    return out;
  };

  it('an open that sells higher than it buys is a gain', () => {
    expect(slip(false, '3000', '3000.5')).toEqual({ tone: 'gain', value: expect.stringContaining('+$6.00') });
  });

  it('a close that buys the short back higher than it sells the long is a loss', () => {
    expect(slip(true, '3000.5', '3000')).toEqual({ tone: 'loss', value: expect.stringContaining('−$6.00') });
  });

  it('a close that sells the long higher than it buys the short back is a gain', () => {
    expect(slip(true, '3000', '3000.5')).toEqual({ tone: 'gain', value: expect.stringContaining('+$6.00') });
  });
});

describe('venue reason line', () => {
  const REASON = 'Post only order would have immediately matched';
  const rejected: DealOrder = {
    pairId: 'p1', leg: 'A', seq: 1, clientId: 'p1-a1', kind: 'maker', side: 'BUY', qty: '1', price: '1489.2', tif: 'poc', state: 'DEAD',
    venueOrderId: null, cumQty: '0', closeReason: null, cancelRequested: 0, quarantinedStatus: null, venueReason: REASON, createdAt: 1, resolvedAt: 2,
  };
  const linesText = (mode: 'OPENING' | 'DONE', aFilled: string, bFilled: string): string => {
    const view = makeDealView({ pair: { mode, targetQty: '1' }, projection: { aFilled, bFilled, unhedged: '0' }, orders: [rejected] });
    const { container, unmount } = render(<>{dealRunProps(view, null, 0, []).lines.map((line, i) => <p key={i}>{line}</p>)}</>);
    const text = container.textContent ?? '';
    unmount();
    return text;
  };

  it('is gone once every leg filled in full', () => {
    expect(linesText('DONE', '1', '1')).not.toContain(REASON);
  });

  it('stays while the order runs and when it ends short', () => {
    expect(linesText('OPENING', '0', '0')).toContain(REASON);
    expect(linesText('DONE', '0.4', '0.4')).toContain(REASON);
    expect(linesText('DONE', '0', '0')).toContain(REASON);
    expect(linesText('DONE', '1', '0.4')).toContain(REASON);
  });

  it('follows the one leg of a single order', () => {
    const single = (aFilled: string): string => {
      const view = makeDealView({ pair: { mode: 'DONE', targetQty: '1', b: null }, projection: { aFilled, bFilled: '0', unhedged: aFilled }, orders: [rejected] });
      const { container, unmount } = render(<>{dealRunProps(view, null, 0, []).lines.map((line, i) => <p key={i}>{line}</p>)}</>);
      const text = container.textContent ?? '';
      unmount();
      return text;
    };
    expect(single('1')).not.toContain(REASON);
    expect(single('0.4')).toContain(REASON);
  });
});
