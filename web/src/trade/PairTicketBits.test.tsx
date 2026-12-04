import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { fmtUsd } from '../lib/fmt';
import { AvailableMarginRows, BeforeAfter, CanFundCard, fundAmountText, LegTable, PnlRow, SlippageCostHead, VenueRows } from './PairTicketBits';

const rowOf = (label: string) => screen.getByText(label).closest('.justify-between')!;

describe('SlippageCostHead', () => {
  const head = () => screen.getByRole('button', { name: /^Max / }).closest('span')!;

  it('Boros rate slippage trims the percent and says APR once, at the end', () => {
    render(<SlippageCostHead name="Roll slippage" est={0.0012} max={0.01} unit="apr" cost="$3" onToggle={vi.fn()} />);
    expect(head().textContent).toBe('Roll slippage (Est 0.12%, Max 1% APR)');
  });

  it('perp price slippage has no APR and keeps three decimals', () => {
    render(<SlippageCostHead name="Slippage" est={0.00012} max={0.005} cost={null} onToggle={vi.fn()} />);
    expect(head().textContent).toBe('Slippage (Est 0.012%, Max 0.5%)');
  });

  it('keeps a preformatted string and shows — while the estimate is unknown', () => {
    render(<SlippageCostHead name="Slippage" est={null} max="0.4%" cost={null} onToggle={vi.fn()} />);
    expect(head().textContent).toBe('Slippage (Est —, Max 0.4%)');
  });

  it('Max opens the editor; the right side is the estimate in dollars and is not a button', () => {
    const onToggle = vi.fn();
    render(<SlippageCostHead name="Roll slippage" est={0.0012} max={0.01} unit="apr" cost="$0.71" onToggle={onToggle} />);
    fireEvent.click(screen.getByRole('button', { name: 'Max 1%' }));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(screen.getByText('$0.71').tagName).toBe('SPAN');
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });
});

describe('VenueRows', () => {
  it('a parent row and an indented row per venue', () => {
    render(
      <VenueRows
        label="Est. PnL"
        sub="Before fee"
        value="$12"
        rows={[
          { venue: 'GATE', value: '$5', tone: 'text-grass' },
          { venue: 'HYPERLIQUID', value: '$7' },
        ]}
      />,
    );
    expect(rowOf('Est. PnL').textContent).toBe('Est. PnLBefore fee$12');
    expect(screen.getByText('Gate').closest('.pl-3')!.textContent).toBe('Gate$5');
    expect(screen.getByText('$5')).toHaveClass('text-grass');
    expect(screen.getByText('Hyperliquid').closest('.pl-3')!.textContent).toBe('Hyperliquid$7');
  });
});

describe('PnlRow and BeforeAfter', () => {
  it.each([
    [1234.5, '+$1,234.50', 'text-emerald-400'],
    [-6_000_000, '-$6,000,000.00', 'text-rose-400'],
  ])('signs %f and colours it', (value, text, tone) => {
    render(<PnlRow label="Exit PnL" value={value} format={(n) => fmtUsd(n)} />);
    const shown = screen.getByText(text);
    expect(shown).toHaveClass(tone);
  });

  it('shows — when the PnL is unknown', () => {
    render(<PnlRow label="Exit PnL" value={null} format={(n) => fmtUsd(n)} />);
    expect(rowOf('Exit PnL').textContent).toBe('Exit PnL—');
  });

  it('writes before → after', () => {
    render(<BeforeAfter before="1" after="2" tone="text-guava" />);
    expect(document.body.textContent).toBe('1→2');
    expect(screen.getByText('2')).toHaveClass('text-guava');
  });
});

describe('CanFundCard', () => {
  it('stays on screen when the action can fund, with a tick', () => {
    render(
      <CanFundCard ok short={[]}>
        <span>margin rows</span>
      </CanFundCard>,
    );
    const card = screen.getByRole('region', { name: 'Can it fund?' });
    expect(card.querySelector('[aria-label="Enough margin"]')).toHaveClass('text-grass');
    expect(card).toHaveTextContent('margin rows');
  });

  it('still asking: no mark, the rows it has', () => {
    render(
      <CanFundCard ok={null}>
        <span>margin rows</span>
      </CanFundCard>,
    );
    const card = screen.getByRole('region', { name: 'Can it fund?' });
    expect(card.querySelector('[role="img"]')).toBeNull();
    expect(card).toHaveTextContent('margin rows');
  });

  it.each([
    [0.5, 0.075725, 3000, '0.424275 ETH ≈ $1,273'],
    [2400, 400.123456, 3000, '1,999.88 ETH ≈ $5,999,640'],
  ])('a coin shortfall names the top-up in coin, dollars and the account (need %f)', (required, available, px, topUp) => {
    render(
      <CanFundCard ok={false} short={[{ account: 'CrossEx ETH', required, available, coin: 'ETH', usdPerCoin: px }]}>
        <span>unknown</span>
      </CanFundCard>,
    );
    expect(screen.getByRole('img', { name: 'Not enough margin' })).toHaveClass('text-guava');
    expect(rowOf('Top up').textContent).toBe(`Top up${topUp} · CrossEx ETH`);
    expect(screen.queryByText('unknown')).toBeNull();
  });

  it('names each account when two are short', () => {
    render(
      <CanFundCard
        ok={false}
        short={[
          { account: 'Cross', required: 2, available: 1, coin: 'ETH', usdPerCoin: null },
          { account: 'Market 7', required: 3, available: 1, coin: 'ETH', usdPerCoin: null },
        ]}
      />,
    );
    expect(screen.getByText('Margin required · Cross')).toBeInTheDocument();
    expect(screen.getByText('Available margin · Market 7')).toBeInTheDocument();
    expect(screen.getAllByText('Top up')).toHaveLength(2);
  });

  it('keeps the unknown state when no shortfall is known', () => {
    render(
      <CanFundCard ok={null}>
        <span>unknown</span>
      </CanFundCard>,
    );
    expect(screen.getByText('unknown')).toBeInTheDocument();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('never rounds a top-up down', () => {
    expect(fundAmountText(0.4242751, { coin: 'ETH', usdPerCoin: null }, true)).toBe('0.424276 ETH');
    expect(fundAmountText(40.001, { coin: null, usdPerCoin: null }, true)).toBe('$40.01');
  });
});

describe('LegTable', () => {
  it('adds a Leverage column when a leg carries one', () => {
    render(
      <LegTable
        rows={[
          { side: 'LONG', p: undefined, venue: 'GATE', leverage: '25x' },
          { side: 'SHORT', p: undefined, venue: 'BINANCE', leverage: null },
        ]}
      />,
    );
    expect(screen.getByRole('columnheader', { name: 'Leverage' })).toBeInTheDocument();
    expect(screen.getByText('25x')).toBeInTheDocument();
  });

  it('has no Leverage column otherwise', () => {
    render(<LegTable rows={[{ side: 'LONG', p: undefined, venue: 'GATE' }]} />);
    expect(screen.queryByRole('columnheader', { name: 'Leverage' })).toBeNull();
  });
});

describe('AvailableMarginRows', () => {
  const eth = { account: 'Cross', coin: 'ETH', usdPerCoin: 3000 };

  it.each([
    ['$50', 0.02, 0.01, /^Available margin0\.02→0\.01 ETH ≈ \$30\.00$/],
    ['$6M', 2000, 1000, /^Available margin2,000→1,000 ETH ≈ \$3,000,000$/],
  ] as const)('at %s scale shows before → after on one row with the dollar value once', (_scale, before, after, text) => {
    render(<AvailableMarginRows rows={[{ ...eth, before, after }]} />);
    const row = rowOf('Available margin');
    expect(row.textContent).toMatch(text);
    expect(row.querySelector('.text-guava')).toBeNull();
  });

  it('an after below zero shows in the loss colour', () => {
    render(<AvailableMarginRows rows={[{ ...eth, before: 4.2, after: -0.5 }]} />);
    const row = rowOf('Available margin');
    expect(row.textContent).toMatch(/4\.2→-0\.5 ETH/);
    expect(row.querySelector('.text-guava')!.textContent).toMatch(/-0\.5 ETH/);
  });

  it('shows the known side and a dash for the unknown one, and no row when neither is known', () => {
    render(
      <AvailableMarginRows
        rows={[
          { ...eth, account: 'Cross', before: 4.2, after: null },
          { ...eth, account: 'Market 7', before: null, after: 3.99 },
          { ...eth, account: 'Market 9', before: null, after: null },
        ]}
      />,
    );
    expect(rowOf('Available margin · Cross').textContent).toBe('Available margin · Cross4.2 ETH ≈ $12,600→—');
    expect(rowOf('Available margin · Market 7').textContent).toBe('Available margin · Market 7—→3.99 ETH ≈ $11,970');
    expect(screen.queryByText('Available margin · Market 9')).toBeNull();
  });

  it('a perp row is in dollars: available less the Gate margin the order needs', () => {
    render(<AvailableMarginRows rows={[{ account: '', before: 1030, after: -40, coin: null, usdPerCoin: null }]} />);
    const row = rowOf('Available margin');
    expect(row.textContent).toBe('Available margin$1,030.00→-$40.00');
    expect(row.querySelector('.text-guava')).not.toBeNull();
  });
});
