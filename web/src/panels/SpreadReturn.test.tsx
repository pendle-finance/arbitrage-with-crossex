import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { makeOpportunityPair } from '../test/fixtures';
import { SpreadReturn } from './SpreadReturn';

describe('SpreadReturn', () => {
  it('quotes the fillable spread before fees, as the list does, with mid and spot under it', () => {
    const pair = makeOpportunityPair();
    render(<SpreadReturn pair={pair} />);
    expect(screen.getByRole('radio', { name: 'Spot' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'Before all fees' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('textbox', { name: /^Spread locked on Boros/ })).toHaveValue((pair.execSpreadApr! * 100).toFixed(2));
    expect(screen.getByText(`Mid ${(pair.grossSpreadApr * 100).toFixed(2)}% · Spot ${(pair.execSpreadApr! * 100).toFixed(2)}%`)).toBeInTheDocument();
    expect(screen.getByText('Card APR').closest('div')).toHaveTextContent('Open + close');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('points a size the Boros books cannot fill to the team for OTC', () => {
    render(<SpreadReturn pair={makeOpportunityPair({ execSpreadApr: null, borosImpactApr: null })} />);
    expect(screen.getByRole('radio', { name: 'Mid' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'Spot' })).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent(/Contact the team for an OTC rate/);
    expect(screen.getByText(/^Mid [\d.]+% · Spot —$/)).toBeInTheDocument();
  });

  it('says a size the books cannot fill needs OTC when it has no capital figure to chart', () => {
    render(<SpreadReturn pair={makeOpportunityPair({ execSpreadApr: null, borosImpactApr: null, capitalUsd: null })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Too large for the books. Contact the team for an OTC rate.');
    expect(screen.queryByText('No returns to chart at these settings.')).not.toBeInTheDocument();
  });

  it('tags Card APR only on the spot spread the card quotes, not on mid', async () => {
    render(<SpreadReturn pair={makeOpportunityPair()} />);
    expect(screen.getByText('Card APR')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'Mid' }));
    expect(screen.queryByText('Card APR')).not.toBeInTheDocument();
  });

  it('shows no Card APR tag when the card has no fill spread to quote', () => {
    render(<SpreadReturn pair={makeOpportunityPair({ execSpreadApr: null, borosImpactApr: null })} />);
    expect(screen.queryByText('Card APR')).not.toBeInTheDocument();
  });

  it('holds a typed spread to the live spread ± 4 pp', async () => {
    const pair = makeOpportunityPair();
    render(<SpreadReturn pair={pair} />);
    const box = screen.getByRole('textbox', { name: /^Spread locked on Boros/ });
    await userEvent.clear(box);
    await userEvent.type(box, '50');
    await userEvent.tab();
    // Live before fees is the exec spread; the band tops out 4 pp above.
    const live = pair.execSpreadApr! * 100;
    expect(Number((box as HTMLInputElement).value)).toBeCloseTo(live + 4, 1);
    expect(screen.getByRole('radio', { name: 'Custom' })).toHaveAttribute('aria-checked', 'true');
  });

  it('shows the notional per leg and the capital split the settings size the pair to', () => {
    const capital = {
      borosIms: [{ marketId: 1, imUsd: 10_000 }, { marketId: 2, imUsd: 6_000 }],
      perpLongImUsd: 92_000,
      perpShortImUsd: 92_000,
      longLeverageMax: 25,
      shortLeverageMax: 25,
      longLeverage: 22.5,
      shortLeverage: 22.5,
    };
    const pair = makeOpportunityPair({ notionalUsd: 2_070_000, capital, capitalUsd: 200_000, perpMidUsd: 3_000 });
    render(<SpreadReturn pair={pair} />);
    const row = (label: string) => screen.getByText(label).parentElement!;
    expect(row('Notional per leg')).toHaveTextContent('690.00 ETH ($2,070,000)');
    expect(row('Boros margin')).toHaveTextContent('$16,000');
    expect(row('Binance long margin')).toHaveTextContent('$92,000 (22.5x)');
    expect(row('Hyperliquid short margin')).toHaveTextContent('$92,000 (22.5x)');
    expect(screen.queryByText('Capital', { selector: 'div.rounded-lg span' })).toBeNull();
  });

  it('shows the notional in USD alone when no perp book has a mid', () => {
    render(<SpreadReturn pair={makeOpportunityPair({ notionalUsd: 50_000, perpMidUsd: null })} />);
    expect(screen.getByText('Notional per leg').parentElement).toHaveTextContent(/^Notional per leg\$50,000$/);
  });
});
