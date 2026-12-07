import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { PerpCanFundCard, perpFundVerdict } from './PairTicketBits';

const margin = { required: 1000, gateRequired: 1050 + 20, confident: true };

function card(available: number | null, m: typeof margin | null, settled = true) {
  const ok = available === null ? null : perpFundVerdict(m, available, settled);
  const known = m !== null && m.confident && settled;
  render(
    <PerpCanFundCard
      ok={ok}
      available={available}
      required={known ? m.required : null}
      gateRequired={known ? m.gateRequired : null}
      requiredLabel="Margin"
      account="CrossEx USDT"
    />,
  );
  return screen.queryByRole('region', { name: 'Can it fund?' });
}

const rowText = (fund: HTMLElement, label: string) =>
  [...fund.querySelectorAll('.justify-between')].find((row) => row.textContent?.startsWith(label))?.textContent ?? '';

describe('PerpCanFundCard', () => {
  it.each([50, 6_000_000])('funded at $%i scale: a tick, and available margin before → after', (scale) => {
    const m = { required: scale, gateRequired: scale * 1.05 + scale * 0.001, confident: true };
    const fund = card(m.gateRequired * 2, m)!;
    expect(fund.querySelector('[aria-label="Enough margin"]')).toHaveClass('text-grass');
    expect(rowText(fund, 'Available margin')).toContain('→');
  });

  it.each([50, 6_000_000])('short at $%i scale: red cross, need, margin now and the top-up with its account', (scale) => {
    const m = { required: scale, gateRequired: scale * 1.07, confident: true };
    const available = scale * 1.03;
    const fund = card(available, m)!;
    expect(fund.querySelector('[aria-label="Not enough margin"]')).toHaveClass('text-guava');
    expect(fund.textContent).not.toContain('→');
    expect(rowText(fund, 'Margin required')).toContain('$');
    expect(rowText(fund, 'Available margin')).not.toContain('→');
    const topUp = rowText(fund, 'Top up');
    expect(topUp).toMatch(/· CrossEx USDT$/);
    const shown = Number(topUp.replace(/^Top up\$/, '').replace(/ ·.*$/, '').replace(/,/g, ''));
    expect(shown).toBeGreaterThanOrEqual(m.gateRequired - available - 1e-9);
    expect(shown - (m.gateRequired - available)).toBeLessThan(0.011);
  });

  it('rounds the top-up up to the cent', () => {
    const fund = card(1030, margin)!;
    expect(rowText(fund, 'Margin required')).toBe('Margin required$1,070.00');
    expect(rowText(fund, 'Available margin')).toBe('Available margin$1,030.00');
    expect(rowText(fund, 'Top up')).toBe('Top up$40.00 · CrossEx USDT');
  });

  it('a margin that is not confident keeps the unknown state with no icon', () => {
    const fund = card(5000, { ...margin, confident: false })!;
    expect(fund.querySelector('[role="img"]')).toBeNull();
    expect(screen.queryByText('Buffer and fee reserve')).toBeNull();
    expect(fund.textContent).not.toContain('→');
  });
});
