import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { costResultRow, GainOrCost } from './CostResult';

const shown = (row: ReturnType<typeof costResultRow>) => {
  const { container } = render(<>{row.value}</>);
  const tones = [...container.querySelectorAll('span')].map((el) => (el.className.includes('emerald') ? 'green' : 'red'));
  return { label: row.label, text: container.textContent, tones };
};

describe('a finished run against its estimate', () => {
  it.each([
    [31.15, 27.12, 'Total cost', '$31.15 (est. $27.12)', ['red', 'red']],
    [-12.98, -10.11, 'Total gain', '$12.98 (est. $10.11)', ['green', 'green']],
    [-12.98, 3, 'Total gain', '+$12.98 (est. −$3.00)', ['green', 'red']],
    [1, -2, 'Total cost', '−$1.00 (est. +$2.00)', ['red', 'green']],
    [-0.004, 2, 'Total cost', '$0.00 (est. $2.00)', ['red']],
    [0, 0, 'Total cost', '$0.00 (est. $0.00)', []],
    [-6_000, 9_123.4, 'Total gain', '+$6,000.00 (est. −$9,123.40)', ['green', 'red']],
  ])('real %d, estimate %d', (realUsd, estUsd, label, text, tones) => {
    expect(shown(costResultRow({ realUsd, estUsd }))).toEqual({ label, text, tones });
  });

  it('names the part done and the transfer', () => {
    expect(shown(costResultRow({ realUsd: 1, estUsd: 2, part: true })).text).toBe('$1.00 (est. $2.00 for the part done)');
    expect(costResultRow({ realUsd: 1, estUsd: 2, label: 'withTransfer' }).label).toBe('Total cost, realize + transfer');
    expect(costResultRow({ realUsd: -1, estUsd: 2, label: 'withTransfer' }).label).toBe('Total gain, realize + transfer');
  });

  it('a list shows the sign of each', () => {
    expect(render(<GainOrCost costUsd={-10.11} signs />).container.textContent).toBe('+$10.11');
    expect(render(<GainOrCost costUsd={10.76} signs />).container.textContent).toBe('−$10.76');
  });
});
