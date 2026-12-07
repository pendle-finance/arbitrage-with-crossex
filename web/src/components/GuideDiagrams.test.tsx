/** The guide's pictures teach with an example pair: they must draw from the
 * fence's name alone, and an unknown name draws nothing rather than breaking
 * the page. */
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { GuideDiagram } from './GuideDiagrams';

describe('GuideDiagram', () => {
  it('draws the four positions and the locked spread', () => {
    render(<GuideDiagram source={'strategy\n'} />);
    const fig = screen.getByRole('figure', { name: /cancel out, leaving the locked spread/ });
    expect(fig).toHaveTextContent('Locked spread3%');
    expect(fig).toHaveTextContent('Pay 5% fixed');
    expect(fig).toHaveTextContent('Receive 8% fixed');
  });

  it("draws the card's own legs, with no link to a market that doesn't exist", () => {
    render(<GuideDiagram source="legs" />);
    const fig = screen.getByRole('figure', { name: /Opportunities card/ });
    expect(fig).toHaveTextContent('Net effect');
    expect(fig).toHaveTextContent('Long ETH');
    expect(fig).toHaveTextContent('Short ETH');
    expect(fig.querySelector('a')).toBeNull();
  });

  it('draws the rally: one wallet in debt, the other with a gain it cannot send', () => {
    render(<GuideDiagram source="wallets" />);
    const fig = screen.getByRole('figure', { name: /After a rally/ });
    expect(fig).toHaveTextContent('Debt −$50k');
    expect(fig).toHaveTextContent('uPnL +$150k');
  });

  it('draws nothing for a name it does not know', () => {
    const { container } = render(<GuideDiagram source="nope" />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('GuideDiagram profit', () => {
  it('shows a rollover keeps the perp fees a new position pays', () => {
    render(<GuideDiagram source="profit" />);
    const fig = screen.getByRole('figure', { name: /rollover pays no perp fees/ });
    expect(fig).toHaveTextContent('New position');
    expect(fig).toHaveTextContent('Rollover (perps already held)');
    // Same spread, same Boros fees; only the new position pays perp fees.
    expect(fig.textContent?.match(/Perp entry fees/g)).toHaveLength(1);
    expect(fig).toHaveTextContent('$9,484');
    expect(fig).toHaveTextContent('$10,668');
  });
});
