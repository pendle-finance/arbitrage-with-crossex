import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { useEffect, useRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { PriceImpactPreview, TwapDefault, TwapPlanPreview, TwapPlanView } from '../api/types';
import { HoldToConfirmButton } from '../components/HoldToConfirmButton';
import { baseHandlers, ETH_GATE, symbolHandlers, TWAP_OFF } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { PairTicket } from './PairTicket';
import { StrategyWizard } from './StrategyWizard';
import { useTradeFlow, type StrategyWizardIntent } from './TradeFlow';
import { TwapArea, useTwapDefault, useTwapInput, type TwapInput } from './TwapArea';

const ETH_PLAN: TwapPlanView = {
  slices: 12,
  sliceQty: '57.803',
  lastQty: '57.807',
  intervalSec: 300,
  durationSec: 3_600,
  takerAfterSec: 240,
};

const ETH_SEVEN_PLAN: TwapPlanView = {
  slices: 7,
  sliceQty: '99.1',
  lastQty: '99.2',
  intervalSec: 514,
  durationSec: 3_600,
  takerAfterSec: 411,
};

const ethPreview = (input: TwapInput): TwapPlanPreview => ({
  plan: input.slices === 7 && input.durationSec === 3_600 ? ETH_SEVEN_PLAN : ETH_PLAN,
  refusal: null,
});

const BTC_REFUSED: TwapPlanPreview = {
  plan: null,
  refusal: {
    field: 'sliceSize',
    text: 'Binance takes at least 0.001 BTC ($90) a slice.',
    fix: { label: 'Use 20m interval', patch: { durationSec: 3_600, intervalSec: 1_200 } },
  },
};

const SLICES_LOW: TwapPlanPreview = {
  plan: null,
  refusal: { field: 'interval', text: 'Interval at most 30m.', fix: { label: 'Use 20m interval', patch: { durationSec: 3_600, intervalSec: 1_200 } } },
};

const INTERVAL_LOW: TwapPlanPreview = {
  plan: null,
  refusal: { field: 'interval', text: 'Interval at least 1m.', fix: { label: 'Use 1m interval', patch: { durationSec: 3_600, intervalSec: 60 } } },
};

const BTC_FIXED: TwapPlanPreview = {
  plan: { slices: 3, sliceQty: '0.001', lastQty: '0.001', intervalSec: 1_200, durationSec: 3_600, takerAfterSec: 960 },
  refusal: null,
};

const btcPreview = (input: TwapInput): TwapPlanPreview => (input.slices === 3 ? BTC_FIXED : BTC_REFUSED);

function Ticket({
  previewOf,
  coin,
  impact = null,
  onStart = () => undefined,
}: {
  previewOf: (input: TwapInput) => TwapPlanPreview;
  coin: string;
  impact?: PriceImpactPreview | null;
  onStart?: () => void;
}) {
  const twap = useTwapInput();
  const preview = twap.on ? previewOf(twap.input) : null;
  return (
    <>
      <TwapArea
        on={twap.on}
        onToggle={twap.setOn}
        input={twap.input}
        onInput={twap.setInput}
        preview={preview}
        impact={impact}
        coin={coin}
      />
      <HoldToConfirmButton holdMs={50} disabled={twap.blockedBy(preview)} onConfirm={onStart}>
        Start TWAP
      </HoldToConfirmButton>
    </>
  );
}

const twapSwitch = () => screen.getByRole('switch', { name: 'TWAP' });
const toggleRow = () => twapSwitch().closest('div') as HTMLElement;
const box = (name: string) => screen.getByRole('textbox', { name });

async function turnOn() {
  await userEvent.click(twapSwitch());
}

describe('TwapArea', () => {
  it('switch renders off under limit and hedge', async () => {
    const first = renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" />);
    expect(twapSwitch()).toHaveAttribute('aria-checked', 'false');
    await turnOn();
    expect(twapSwitch()).toHaveAttribute('aria-checked', 'true');
    first.unmount();
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" />);
    expect(twapSwitch()).toHaveAttribute('aria-checked', 'false');
  });

  it('price impact sits on the TWAP row, off and on, once, in dollars', async () => {
    const impact: PriceImpactPreview = { whole: 1_320, sliced: 240, slicedLegs: [240] };
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" impact={impact} />);
    expect(toggleRow()).toHaveTextContent(/TWAP.*Price impact.*\$1,320.*\$240/);
    expect(toggleRow()).not.toHaveTextContent(/if TWAP is on/);
    expect(screen.getByText(/^Price impact/).closest('div')).toHaveClass('opacity-60');
    await turnOn();
    expect(screen.getByText(/^Price impact/).closest('div')).not.toHaveClass('opacity-60');
    expect(toggleRow()).toHaveTextContent(/TWAP.*Price impact.*\$1,320.*\$240/);
    expect(screen.getAllByText(/^Price impact/)).toHaveLength(1);
    expect(screen.getAllByText('$240')).toHaveLength(1);
    expect(screen.getByText('$240')).toHaveClass('text-grass');
    expect(screen.getByText(/^Price impact/).closest('div')).toHaveClass('whitespace-nowrap');
  });

  it('with TWAP off, the TWAP row shows the impact even when slicing saves nothing', async () => {
    const cases: { impact: PriceImpactPreview; numbers: RegExp }[] = [
      { impact: { whole: 2, sliced: 2, slicedLegs: [2] }, numbers: /\$2\.00.*\$2\.00/ },
      { impact: { whole: 2, sliced: 2.6, slicedLegs: [2.6] }, numbers: /\$2\.00.*\$2\.60/ },
      { impact: { whole: 2.004, sliced: 2.001, slicedLegs: [2.001] }, numbers: /\$2\.00.*\$2\.00/ },
      { impact: { whole: 0.5, sliced: 0.2, slicedLegs: [0.2] }, numbers: /\$0\.50.*\$0\.20/ },
      { impact: { whole: 61_200, sliced: 18_400, slicedLegs: [18_400] }, numbers: /\$61,200.*\$18,400/ },
      { impact: { whole: null, sliced: 240, slicedLegs: [240] }, numbers: /Book too thin to price.*\$240/ },
    ];
    for (const { impact, numbers } of cases) {
      const view = renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" impact={impact} />);
      expect(screen.getByText(/^Price impact/).closest('div')).toHaveClass('opacity-60');
      expect(toggleRow()).toHaveTextContent(numbers);
      view.unmount();
    }
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" impact={{ whole: 2, sliced: 2, slicedLegs: [2] }} />);
    await turnOn();
    expect(toggleRow()).toHaveTextContent(/Price impact.*\$2\.00.*\$2\.00/);
  });

  it('with no impact read, no price impact shows off or on', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" />);
    expect(toggleRow()).not.toHaveTextContent(/Price impact/);
    await turnOn();
    expect(screen.queryByText(/Price impact/)).not.toBeInTheDocument();
  });

  it('while the book loads, the TWAP row reads the book instead of an impact', () => {
    renderWithClient(
      <TwapArea
        on={false}
        onToggle={vi.fn()}
        input={{ durationSec: 3_600, slices: 12 }}
        onInput={vi.fn()}
        preview={null}
        impact={{ whole: 1_320, sliced: 240 }}
        coin="ETH"
        waiting
      />,
    );
    expect(toggleRow()).toHaveTextContent('Reading the order book…');
    expect(screen.queryByText(/Price impact/)).not.toBeInTheDocument();
  });

  it('the label is "Price impact" with no percent; the figures are dollars only', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" impact={{ whole: 4.12, sliced: 1.03, slicedLegs: [1.03] }} />);
    await turnOn();
    expect(screen.getByText('Price impact')).toBeInTheDocument();
    expect(toggleRow()).not.toHaveTextContent(/%/);
    expect(toggleRow()).toHaveTextContent(/\$4\.12.*\$1\.03/);
  });

  it('too many slices reads as a count and a max', async () => {
    const tooMany: TwapPlanPreview = { plan: null, refusal: { field: 'interval', text: '500 slices. Max 200 at the one-minute interval.', fix: null } };
    renderWithClient(<Ticket previewOf={() => tooMany} coin="ETH" />);
    await turnOn();
    expect(screen.getByText('500 slices. Max 200.')).toBeInTheDocument();
  });

  it('dollars keep 2 decimals under $100 so a drop never rounds flat', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" impact={{ whole: 4.12, sliced: 1.03, slicedLegs: [1.03] }} />);
    await turnOn();
    expect(screen.getByText('$4.12')).toBeInTheDocument();
    expect(screen.getByText('$1.03')).toBeInTheDocument();
  });

  it('last slice keeps the lot digit and a comma at whale size', async () => {
    const whale = (): TwapPlanPreview => ({
      plan: { slices: 12, sliceQty: '2000', lastQty: '2000.011', intervalSec: 300, durationSec: 3_600, takerAfterSec: 240 },
      refusal: null,
    });
    renderWithClient(<Ticket previewOf={whale} coin="ETH" />);
    await turnOn();
    expect(await screen.findByText('Every 5m · 2,000 ETH a slice · Last slice 2,000.011 ETH')).toBeInTheDocument();
  });

  it('the impact pair shows one order against the slices with no total label', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" impact={{ whole: 1_320, sliced: 240, slicedLegs: [120, 120] }} />);
    await turnOn();
    const row = screen.getByText(/Price impact/).closest('div.flex') as HTMLElement;
    expect(row).toHaveTextContent(/Price impact.*\$1,320.*\$240/);
    expect(row).not.toHaveTextContent(/\btotal\b/);
  });

  it('price impact reads too thin when the book ends before the whole size', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" impact={{ whole: null, sliced: 240, slicedLegs: [240] }} />);
    await turnOn();
    expect(screen.getByText(/Price impact/).closest('div.flex')).toHaveTextContent(/Price impact.*Book too thin to price.*\$240/);
  });

  it('area opens with two equal boxes', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" />);
    expect(screen.queryByRole('textbox', { name: 'Duration' })).not.toBeInTheDocument();
    await turnOn();
    expect(screen.queryByRole('textbox', { name: 'Interval' })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Slice size' })).not.toBeInTheDocument();
    const labels = ['Duration', 'Slices'].map((name) => box(name).closest('label') as HTMLElement);
    expect(new Set(labels.map((label) => label.className)).size).toBe(1);
    expect(labels[0].parentElement).toHaveClass('grid-cols-2');
    expect(labels.every((label) => label.parentElement === labels[0].parentElement)).toBe(true);
  });

  it('default plan 1h 12 slices', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" />);
    await turnOn();
    expect(box('Duration')).toHaveValue('1h');
    expect(box('Slices')).toHaveValue('12');
    expect(screen.getByText('Every 5m · 57.803 ETH a slice · Last slice 57.807 ETH')).toBeInTheDocument();
  });

  it('shows no last slice when it equals the slice size', async () => {
    renderWithClient(<Ticket previewOf={() => ({ plan: { ...ETH_PLAN, lastQty: ETH_PLAN.sliceQty }, refusal: null })} coin="ETH" />);
    await turnOn();
    expect(screen.getByText('Every 5m · 57.803 ETH a slice')).toBeInTheDocument();
    expect(screen.queryByText(/Last slice/)).not.toBeInTheDocument();
  });

  it('the TWAP switch explains itself on hover', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" />);
    await userEvent.hover(twapSwitch());
    expect(await screen.findByText('Splits the order into slices sent one interval apart.')).toBeInTheDocument();
  });

  it('switch off closes the area', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" />);
    await turnOn();
    expect(box('Duration')).toBeInTheDocument();
    await userEvent.click(twapSwitch());
    for (const name of ['Duration', 'Slices']) {
      expect(screen.queryByRole('textbox', { name })).not.toBeInTheDocument();
    }
  });

  it('typing the slice count sets interval and slice size from the plan', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" />);
    await turnOn();
    await userEvent.clear(box('Slices'));
    await userEvent.type(box('Slices'), '7');
    expect(box('Duration')).toHaveValue('1h');
    expect(screen.getByText('Every 8m 34s · 99.1 ETH a slice · Last slice 99.2 ETH')).toBeInTheDocument();
  });

  it('a slice count that is not a whole number turns red and reverts on blur to the last whole number typed', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" />);
    await turnOn();
    await userEvent.clear(box('Slices'));
    await userEvent.type(box('Slices'), '2.5');
    expect(box('Slices')).toHaveAttribute('aria-invalid', 'true');
    await userEvent.tab();
    expect(box('Slices')).toHaveValue('2');
    expect(box('Slices')).not.toHaveAttribute('aria-invalid');
  });

  it('a time box that does not parse turns red and reverts on blur', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" />);
    await turnOn();
    await userEvent.clear(box('Duration'));
    await userEvent.type(box('Duration'), 'abc');
    expect(box('Duration')).toHaveAttribute('aria-invalid', 'true');
    await userEvent.tab();
    expect(box('Duration')).toHaveValue('1h');
    expect(box('Duration')).not.toHaveAttribute('aria-invalid');
  });

  it('slice under minimum turns the slices box red', async () => {
    renderWithClient(<Ticket previewOf={btcPreview} coin="BTC" />);
    await turnOn();
    expect(box('Slices')).toHaveAttribute('aria-invalid', 'true');
    expect(box('Slices')).toHaveClass('!border-rose-500/60');
    expect(box('Duration')).not.toHaveAttribute('aria-invalid');
    expect(screen.getByText(/Binance takes at least 0\.001 BTC \(\$90\) a slice\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use 3 slices' })).toBeInTheDocument();
  });

  it('too few slices says so in slices', async () => {
    renderWithClient(<Ticket previewOf={() => SLICES_LOW} coin="ETH" />);
    await turnOn();
    expect(screen.getByText('At least 2 slices.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use 3 slices' })).toBeInTheDocument();
  });

  it('an interval under 1m caps the slices at the duration over 1m', async () => {
    renderWithClient(<Ticket previewOf={() => INTERVAL_LOW} coin="ETH" />);
    await turnOn();
    expect(screen.getByText('At most 60 slices: interval at least 1m.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use 60 slices' })).toBeInTheDocument();
  });

  it('refused plan blocks the hold', async () => {
    const onStart = vi.fn();
    renderWithClient(<Ticket previewOf={btcPreview} coin="BTC" onStart={onStart} />);
    await turnOn();
    const start = screen.getByRole('button', { name: /Start TWAP/ });
    expect(start).toBeDisabled();
    fireEvent.pointerDown(start);
    await new Promise((resolve) => setTimeout(resolve, 150));
    fireEvent.pointerUp(start);
    expect(onStart).not.toHaveBeenCalled();
  });

  it('one-click fix applies', async () => {
    const onStart = vi.fn();
    renderWithClient(<Ticket previewOf={btcPreview} coin="BTC" onStart={onStart} />);
    await turnOn();
    await userEvent.click(screen.getByRole('button', { name: 'Use 3 slices' }));
    expect(box('Slices')).toHaveValue('3');
    expect(screen.queryByText(/Binance takes at least/)).not.toBeInTheDocument();
    expect(box('Slices')).not.toHaveAttribute('aria-invalid');
    expect(screen.getByRole('button', { name: /Start TWAP/ })).toBeEnabled();
  });

  it('a cleared slices box disarms Start and drops the old value', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" />);
    await turnOn();
    expect(screen.getByRole('button', { name: /Start TWAP/ })).toBeEnabled();
    await userEvent.clear(box('Slices'));
    expect(screen.getByRole('button', { name: /Start TWAP/ })).toBeDisabled();
    expect(screen.getByText('Set duration and slices.')).toBeInTheDocument();
  });

  it('a refusal hides the stale Slices line and shows the fix size', async () => {
    const thin: TwapPlanPreview = {
      plan: ETH_PLAN,
      refusal: {
        field: 'sliceSize',
        text: 'Book too thin for 439.972 BTC a slice.',
        fix: { label: 'Use 439.972 BTC', patch: { sliceQty: '439.972' } },
      },
    };
    renderWithClient(<Ticket previewOf={() => thin} coin="BTC" />);
    await turnOn();
    expect(screen.queryByText(/Every 5m/)).not.toBeInTheDocument();
    expect(screen.getByText(/Book too thin for 439\.972 BTC a slice\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use 439.972 BTC' })).toBeInTheDocument();
  });

  it('turn TWAP off fix closes the area', async () => {
    const tooSmall: TwapPlanPreview = {
      plan: null,
      refusal: {
        field: 'sliceSize',
        text: 'Too small for 2 slices: Binance takes at least 0.001 BTC ($90) a slice.',
        fix: { label: 'Turn TWAP off', patch: {} },
      },
    };
    renderWithClient(<Ticket previewOf={() => tooSmall} coin="BTC" />);
    await turnOn();
    await userEvent.click(screen.getByRole('button', { name: 'Turn TWAP off' }));
    expect(twapSwitch()).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByRole('textbox', { name: 'Duration' })).not.toBeInTheDocument();
  });

  it('no switch with market', async () => {
    server.use(...baseHandlers(), ...symbolHandlers([ETH_GATE]));
    renderWithClient(<PairTicket />);
    await userEvent.click(await screen.findByRole('radio', { name: /market/i }));
    expect(screen.getByRole('radio', { name: /market/i })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('switch', { name: 'TWAP' })).not.toBeInTheDocument();
  });

  it('wizard has no switch', async () => {
    const intent: StrategyWizardIntent = {
      base: 'ETH',
      borosLongVenue: 'BINANCE',
      borosShortVenue: 'HYPERLIQUID',
      maturity: 1_760_000_000,
      crossexLongVenue: 'OKX',
      crossexShortVenue: 'GATE',
      notionalUsd: 10_000,
      perpMode: 'maker',
      initialStep: 2,
    };
    function Launch() {
      const flow = useTradeFlow();
      const fired = useRef(false);
      useEffect(() => {
        if (fired.current) return;
        fired.current = true;
        flow.openWizard(intent);
      }, [flow]);
      return null;
    }
    server.use(
      ...baseHandlers(),
      http.get('/api/books/:symbol', ({ params }) =>
        HttpResponse.json(env({ symbol: String(params.symbol), bestBid: 2499, bestAsk: 2501, mid: 2500 })),
      ),
      http.get('/api/boros/agent', () =>
        HttpResponse.json(
          env({ configured: false, root: null, rootMasked: null, accountId: 0, expiry: null, expired: false, canProvision: true }),
        ),
      ),
      http.get('/api/boros/pair/context', () => HttpResponse.json(env({ markets: [] }))),
      ...symbolHandlers([ETH_GATE]),
    );
    renderWithClient(
      <>
        <Launch />
        <StrategyWizard />
      </>,
    );
    await screen.findByLabelText(/Size per leg/, undefined, { timeout: 4000 });
    await waitFor(() => expect(screen.queryByRole('switch', { name: 'TWAP' })).not.toBeInTheDocument());
  });
});

describe('useTwapDefault', () => {
  const ON = { on: true, maker: { durationSec: 3_000, intervalSec: 300 }, market: { durationSec: 600, intervalSec: 60 } };

  function Probe({ value, exec, landed = false }: { value: TwapDefault | null | undefined; exec: 'maker' | 'market'; landed?: boolean }) {
    const twap = useTwapInput();
    const waiting = useTwapDefault(twap, value, exec, landed);
    return (
      <div>
        {waiting && <span>waiting</span>}
        <button type="button" onClick={() => twap.setOn(!twap.on)}>
          {twap.on ? 'on' : 'off'}
        </button>
        <button type="button" onClick={() => twap.setInput({ durationSec: 900, slices: 3 })}>
          type
        </button>
        <span data-testid="span">{`${twap.input.durationSec}/${twap.input.slices}`}</span>
      </div>
    );
  }

  it('the server suggestion sets the switch and the span for the order type', () => {
    const { rerender } = render(<Probe value={ON} exec="maker" />);
    expect(screen.getByRole('button', { name: 'on' })).toBeInTheDocument();
    expect(screen.getByTestId('span')).toHaveTextContent('3000/10');
    rerender(<Probe value={ON} exec="market" />);
    expect(screen.getByTestId('span')).toHaveTextContent('600/10');
    rerender(<Probe value={TWAP_OFF} exec="market" />);
    expect(screen.getByRole('button', { name: 'off' })).toBeInTheDocument();
  });

  it('a per-order-type suggestion turns TWAP on for Market and off for Limit', () => {
    const split = { ...ON, on: false, onBy: { maker: false, market: true } };
    const { rerender } = render(<Probe value={split} exec="maker" />);
    expect(screen.getByRole('button', { name: 'off' })).toBeInTheDocument();
    rerender(<Probe value={split} exec="market" />);
    expect(screen.getByRole('button', { name: 'on' })).toBeInTheDocument();
  });

  it('a trader pick and a typed span win over the suggestion', async () => {
    const { rerender } = render(<Probe value={ON} exec="maker" />);
    await userEvent.click(screen.getByRole('button', { name: 'on' }));
    await userEvent.click(screen.getByRole('button', { name: 'type' }));
    rerender(<Probe value={{ ...ON, maker: { durationSec: 6_000, intervalSec: 300 } }} exec="maker" />);
    expect(screen.getByRole('button', { name: 'off' })).toBeInTheDocument();
    expect(screen.getByTestId('span')).toHaveTextContent('900/3');
  });

  it('typing a span keeps a suggested TWAP on when the suggestion later turns off', async () => {
    const { rerender } = render(<Probe value={ON} exec="maker" />);
    await userEvent.click(screen.getByRole('button', { name: 'type' }));
    rerender(<Probe value={TWAP_OFF} exec="maker" />);
    expect(screen.getByRole('button', { name: 'on' })).toBeInTheDocument();
    expect(screen.getByTestId('span')).toHaveTextContent('900/3');
  });

  it('a preview with no price impact clears an old suggestion; one still loading keeps it', () => {
    const { rerender } = render(<Probe value={ON} exec="maker" />);
    rerender(<Probe value={undefined as unknown as typeof ON} exec="maker" />);
    expect(screen.getByRole('button', { name: 'on' })).toBeInTheDocument();
    rerender(<Probe value={null as unknown as typeof ON} exec="maker" />);
    expect(screen.getByRole('button', { name: 'off' })).toBeInTheDocument();
  });

  it('a landed preview with no suggestion waits until the trader picks on or off', async () => {
    const { rerender } = render(<Probe value={ON} exec="maker" landed />);
    expect(screen.queryByText('waiting')).toBeNull();
    rerender(<Probe value={undefined} exec="maker" landed={false} />);
    expect(screen.queryByText('waiting')).toBeNull();
    rerender(<Probe value={undefined} exec="maker" landed />);
    expect(screen.getByText('waiting')).toBeInTheDocument();
    rerender(<Probe value={ON} exec="maker" landed />);
    expect(screen.queryByText('waiting')).toBeNull();
    rerender(<Probe value={undefined} exec="maker" landed />);
    await userEvent.click(screen.getByRole('button', { name: 'on' }));
    expect(screen.queryByText('waiting')).toBeNull();
  });

  it('a fresh ticket whose first book read fails waits too, until the trader picks on or off', async () => {
    render(<Probe value={undefined} exec="maker" landed />);
    expect(screen.getByText('waiting')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'off' }));
    expect(screen.queryByText('waiting')).toBeNull();
  });
});
