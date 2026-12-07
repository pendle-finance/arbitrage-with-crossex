import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { VenueFees } from '../api/types';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { MakerSettings } from './MakerSettings';

type Props = ComponentProps<typeof MakerSettings>;

const base: Props = {
  legs: [
    { name: 'Gate', side: 'LONG' },
    { name: 'Binance', side: 'SHORT' },
  ],
  makerLeg: 'a',
  autoPick: null,
  onMakerLeg: () => {},
  takerAfter: { kind: '5m', sec: 300 },
  onTakerAfter: () => {},
  takerCapSec: null,
  repegBehindBp: 5,
  repegLocked: false,
  onRepeg: () => {},
};

const fees: VenueFees[] = [
  { exchangeType: 'GATE', spotMakerFee: '0.001', spotTakerFee: '0.001', futureMakerFee: '0.00015', futureTakerFee: '0.0004', specialFeeList: [] },
  {
    exchangeType: 'BINANCE',
    spotMakerFee: '0.001',
    spotTakerFee: '0.001',
    futureMakerFee: '0.0002',
    futureTakerFee: '0.0005',
    specialFeeList: [{ symbol: 'BINANCE_FUTURE_ETH_USDT', makerFeeRate: '0.0001', takerFeeRate: '0.00045' }],
  },
];

describe('MakerSettings', () => {
  it('groups thousands in the Saves line', () => {
    render(<MakerSettings {...base} saving={1800} />);
    fireEvent.click(screen.getByRole('button', { name: /Order settings/ }));
    expect(screen.getByText('Saves ≈ 1,800 USDT')).toBeInTheDocument();
  });

  it('on the taker + taker way shows only the slippage cap', () => {
    render(<MakerSettings {...base} market marketSlippage={{ value: '0.5', invalid: false, onChange: () => {} }} />);
    const fold = screen.getByRole('button', { name: /Order settings/ });
    expect(fold).toHaveTextContent('Max slippage 0.5%');
    fireEvent.click(fold);
    expect(screen.getByRole('radiogroup', { name: 'Max slippage' })).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: 'Maker leg' })).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: 'Taker after' })).toBeNull();
  });

  it('takes a typed slippage cap beside the four choices', () => {
    const onChange = vi.fn();
    render(<MakerSettings {...base} market marketSlippage={{ value: '3', invalid: false, onChange }} />);
    fireEvent.click(screen.getByRole('button', { name: /Order settings/ }));
    const choices = within(screen.getByRole('radiogroup', { name: 'Max slippage' })).getAllByRole('radio');
    expect(choices.map((c) => c.textContent)).toEqual(['0.2%', '0.5%', '1%', '2%']);
    expect(choices.every((c) => c.getAttribute('aria-checked') === 'false')).toBe(true);
    expect(screen.getByLabelText('Max slippage %')).toHaveValue('3');
    fireEvent.change(screen.getByLabelText('Max slippage %'), { target: { value: '5' } });
    expect(onChange).toHaveBeenLastCalledWith('5');
    fireEvent.click(choices[2]);
    expect(onChange).toHaveBeenLastCalledWith('1');
  });

  it('says why a typed slippage cap is refused', () => {
    render(<MakerSettings {...base} market marketSlippage={{ value: '11', invalid: true, onChange: () => {} }} />);
    const fold = screen.getByRole('button', { name: /Order settings/ });
    expect(fold).toHaveTextContent('Max slippage —');
    fireEvent.click(fold);
    expect(screen.getByLabelText('Max slippage %')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText('Must be above 0 and at most 10%')).toBeInTheDocument();
  });

  it.each([
    ['30', '= 30m'],
    ['90', '= 1h 30m'],
    ['1h30m', '= 1h 30m'],
  ])('shows how it reads a custom taker-after of %s', (typed, reads) => {
    render(<MakerSettings {...base} takerAfter={{ kind: 'custom', sec: null }} />);
    fireEvent.click(screen.getByRole('button', { name: /Order settings/ }));
    fireEvent.change(screen.getByLabelText('Taker after, custom time'), { target: { value: typed } });
    expect(screen.getByText(reads)).toBeInTheDocument();
  });

  it('puts the Maker leg label above its toggle', () => {
    render(<MakerSettings {...base} />);
    fireEvent.click(screen.getByRole('button', { name: /Order settings/ }));
    const label = screen.getByText('Maker leg', { selector: 'span' });
    const toggle = screen.getByRole('radiogroup', { name: 'Maker leg' });
    expect(label.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('adds nothing beside a custom taker-after already written in full', () => {
    render(<MakerSettings {...base} takerAfter={{ kind: 'custom', sec: null }} />);
    fireEvent.click(screen.getByRole('button', { name: /Order settings/ }));
    fireEvent.change(screen.getByLabelText('Taker after, custom time'), { target: { value: '30s' } });
    expect(screen.queryByText(/^= /)).not.toBeInTheDocument();
  });

  it("shows the account's own maker and taker fees in the hovers", async () => {
    server.use(http.get('/api/fees', () => HttpResponse.json(env(fees))));
    const user = userEvent.setup();
    renderWithClient(<MakerSettings {...base} symbols={['GATE_FUTURE_ETH_USDT', 'BINANCE_FUTURE_ETH_USDT']} />);
    await user.click(screen.getByRole('button', { name: /Order settings/ }));
    await user.hover(screen.getByText('Maker leg', { selector: 'span' }));
    const legCard = await screen.findByRole('tooltip');
    expect(await within(legCard).findByText('Rests the limit order · maker fee 1.5 bps (0.015%)')).toBeInTheDocument();
    expect(within(legCard).getByText('Hedges each fill at market · taker fee 4.5 bps (0.045%)')).toBeInTheDocument();
    await user.unhover(screen.getByText('Maker leg', { selector: 'span' }));
    await user.hover(screen.getByText('Taker after', { selector: 'span' }));
    const takerCard = await screen.findByRole('tooltip');
    expect(await within(takerCard).findByText('What is still unfilled then goes as a market order (4 bps, 0.04%, taker fee).')).toBeInTheDocument();
  });

  it('gives a range when the legs pay different taker fees and no leg is picked', async () => {
    server.use(http.get('/api/fees', () => HttpResponse.json(env(fees))));
    const user = userEvent.setup();
    renderWithClient(<MakerSettings {...base} legs={null} symbols={['GATE_FUTURE_ETH_USDT', 'BINANCE_FUTURE_BTC_USDT']} />);
    await user.click(screen.getByRole('button', { name: /Order settings/ }));
    await user.hover(screen.getByText('Taker after', { selector: 'span' }));
    const card = await screen.findByRole('tooltip');
    expect(await within(card).findByText('What is still unfilled then goes as a market order (4–5 bps, 0.04–0.05%, taker fee).')).toBeInTheDocument();
  });

  it.each([
    ['firstLeg', "Worst taker fill of the first leg vs the mid price. The hedge leg is a market order, inside the venue's price limit."],
    ['makerLeg', "Worst taker fill of the maker leg vs the mid price. The hedge leg is a market order, inside the venue's price limit."],
    ['order', 'Worst taker fill vs the mid price.'],
    [undefined, 'Worst taker fill vs the mid price.'],
  ] as const)('says which fills the slippage cap covers: %s', async (covers, text) => {
    server.use(http.get('/api/fees', () => HttpResponse.json(env(fees))));
    const user = userEvent.setup();
    renderWithClient(<MakerSettings {...base} market marketSlippage={{ value: '0.5', invalid: false, onChange: () => {}, covers }} />);
    await user.click(screen.getByRole('button', { name: /Order settings/ }));
    await user.hover(screen.getByText('Max slippage', { selector: 'span' }));
    expect(await within(await screen.findByRole('tooltip')).findByText(text)).toBeInTheDocument();
  });

  it('names the fee without a number when the venue rate is unknown', async () => {
    server.use(http.get('/api/fees', () => HttpResponse.json(env(fees))));
    const user = userEvent.setup();
    renderWithClient(<MakerSettings {...base} legs={null} symbols={['LIGHTER_FUTURE_ETH_USDC']} />);
    await user.click(screen.getByRole('button', { name: /Order settings/ }));
    await user.hover(screen.getByText('Taker after', { selector: 'span' }));
    const card = await screen.findByRole('tooltip');
    expect(await within(card).findByText('What is still unfilled then goes as a market order, at the taker fee.')).toBeInTheDocument();
  });
});
