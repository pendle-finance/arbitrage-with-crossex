import { render, screen, within } from '@testing-library/react';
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
    />,
  );
  return screen.getByRole('region', { name: 'Can it fund?' });
}

describe('PerpCanFundCard', () => {
  it.each([50, 6_000_000])('funded at $%i scale: the check shows and after is available minus the buffered need', (scale) => {
    const m = { required: scale, gateRequired: scale * 1.05 + scale * 0.001, confident: true };
    const available = m.gateRequired * 2;
    const fund = card(available, m);
    expect(within(fund).getByRole('img', { name: 'Enough margin' })).toBeInTheDocument();
    expect(within(fund).getByText('Buffer and fee reserve')).toBeInTheDocument();
    expect(fund.textContent).toContain('→');
    expect(within(fund).queryByRole('img', { name: 'Not enough margin' })).toBeNull();
  });

  it('available between the margin and the buffered need shows the cross and a negative after', () => {
    const fund = card(1030, margin);
    expect(within(fund).getByRole('img', { name: 'Not enough margin' })).toBeInTheDocument();
    expect(within(fund).queryByRole('img', { name: 'Enough margin' })).toBeNull();
    expect(within(fund).getByText('≈ $1,000.00')).toBeInTheDocument();
    expect(within(fund).getByText('≈ $70.00')).toBeInTheDocument();
    expect(within(fund).getByText(/-\$40\.00/)).toBeInTheDocument();
  });

  it('a margin that is not confident shows no icon and no figures', () => {
    const fund = card(5000, { ...margin, confident: false });
    expect(within(fund).queryByRole('img')).toBeNull();
    expect(within(fund).queryByText('Buffer and fee reserve')).toBeNull();
    expect(fund.textContent).not.toContain('→');
  });
});
