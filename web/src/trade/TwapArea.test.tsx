import { fireEvent, render, screen } from '@testing-library/react';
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
import { setTwapDuration, shownTwapDuration } from '../test/twapDuration';
import { shownText } from '../test/resultGrid';
import { twapImpactFigures, twapSplits } from '../test/twapImpact';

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
/** The whole TWAP header: the switch row with the saving, and the impact line under it. */
const twapHead = () => toggleRow().parentElement as HTMLElement;
const splits = () => twapSplits() as HTMLElement;
/** The line under the switch: "Splits order execution" plus the trade-off. */
const whyLine = () => splits().parentElement as HTMLElement;
const impactFigures = twapImpactFigures;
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
    expect(toggleRow()).toHaveTextContent(/TWAP.*Saves \$1,080/);
    expect(twapHead()).toHaveTextContent(/TWAP.*Saves \$1,080.*Splits order execution.* · slower, price can move/);
    expect(twapHead()).not.toHaveTextContent(/if TWAP is on/);
    expect(twapHead()).not.toHaveTextContent(/Price impact/);
    expect(await impactFigures()).toBe('$1,320$240');
    expect(screen.getByText('Saves $1,080')).toHaveClass('opacity-80');
    await turnOn();
    expect(screen.getByText('Saves $1,080')).not.toHaveClass('opacity-80');
    expect(twapHead()).toHaveTextContent(/TWAP.*Saves \$1,080.*Splits order execution/);
    expect(await impactFigures()).toBe('$1,320$240');
    expect(screen.getAllByRole('button', { name: /^Splits order execution/ })).toHaveLength(1);
    expect(screen.getAllByText(/Saves \$1,080/)).toHaveLength(1);
    expect(screen.getByText('Saves $1,080')).toHaveClass('text-grass');
  });

  it('with TWAP off, the TWAP row shows the impact even when slicing saves nothing', async () => {
    const slow = 'Splits order execution · slower, price can move';
    const cases: { impact: PriceImpactPreview; head: string; line: string; figures: string }[] = [
      { impact: { whole: 2, sliced: 2, slicedLegs: [2] }, head: 'Little gain', line: 'Splits order execution', figures: '$2.00$2.00' },
      { impact: { whole: 2, sliced: 2.6, slicedLegs: [2.6] }, head: 'Little gain', line: 'Splits order execution', figures: '$2.00$2.60' },
      { impact: { whole: 2.004, sliced: 2.001, slicedLegs: [2.001] }, head: 'Little gain', line: 'Splits order execution', figures: '$2.00$2.00' },
      { impact: { whole: 0.5, sliced: 0.2, slicedLegs: [0.2] }, head: 'Little gain', line: 'Splits order execution', figures: '$0.50$0.20' },
      { impact: { whole: 61_200, sliced: 18_400, slicedLegs: [18_400] }, head: 'Saves $42,800', line: slow, figures: '$61,200$18,400' },
      { impact: { whole: null, sliced: 240, slicedLegs: [240] }, head: 'Book too thin to price', line: slow, figures: '—$240' },
    ];
    for (const { impact, head, line, figures } of cases) {
      const view = renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" impact={impact} />);
      expect(screen.getByText(head)).toHaveClass('opacity-80');
      expect(toggleRow()).toHaveTextContent(head);
      expect(shownText(whyLine())).toBe(line);
      expect(await impactFigures()).toBe(figures);
      view.unmount();
    }
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" impact={{ whole: 2, sliced: 2, slicedLegs: [2] }} />);
    await turnOn();
    expect(toggleRow()).toHaveTextContent('Little gain');
    expect(screen.getByText('Little gain')).toHaveClass('text-ink-400');
    expect(whyLine()).not.toHaveTextContent(/slower/);
    expect(await impactFigures()).toBe('$2.00$2.00');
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

  it('the impact sits behind "Splits order execution" with no percent; the figures are dollars only', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" impact={{ whole: 4.12, sliced: 1.03, slicedLegs: [1.03] }} />);
    await turnOn();
    expect(splits()).toBeInTheDocument();
    expect(twapHead()).not.toHaveTextContent(/%/);
    const figures = await impactFigures();
    expect(figures).toMatch(/\$4\.12.*\$1\.03/);
    expect(figures).not.toMatch(/%/);
  });

  it('slices stop at one a minute; a shorter duration shows fewer, and a longer one brings the count back', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" />);
    await turnOn();
    await userEvent.clear(box('Slices'));
    await userEvent.type(box('Slices'), '200');
    expect(box('Slices')).toHaveValue('60');
    await userEvent.clear(box('Slices'));
    await userEvent.type(box('Slices'), '12');
    await userEvent.clear(box('Duration'));
    await userEvent.type(box('Duration'), '0.1');
    expect(box('Slices')).toHaveValue('6');
    await userEvent.clear(box('Duration'));
    await userEvent.type(box('Duration'), '2');
    expect(box('Slices')).toHaveValue('12');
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
    expect(await impactFigures()).toBe('$4.12$1.03');
    expect(screen.getByText('Little gain')).toBeInTheDocument();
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
    expect(await impactFigures()).toBe('$1,320$240');
    expect(twapHead()).not.toHaveTextContent(/\btotal\b/);
  });

  it('price impact reads too thin when the book ends before the whole size', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" impact={{ whole: null, sliced: 240, slicedLegs: [240] }} />);
    await turnOn();
    expect(toggleRow()).toHaveTextContent(/TWAP.*Book too thin to price/);
    expect(await impactFigures()).toBe('—$240');
  });

  it('area opens with two equal boxes', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" />);
    expect(screen.queryByRole('textbox', { name: 'Duration' })).not.toBeInTheDocument();
    await turnOn();
    expect(screen.queryByRole('textbox', { name: 'Interval' })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Slice size' })).not.toBeInTheDocument();
    // Duration (a count and its unit) and Slices share one row that wraps
    // Duration onto its own full row on a narrow ticket.
    const grid = box('Slices').closest('.flex-wrap') as HTMLElement;
    expect(grid).toContainElement(box('Duration'));
    expect(grid).toContainElement(screen.getByRole('button', { name: 'Duration unit' }));
  });

  it('default plan 1h 12 slices', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" />);
    await turnOn();
    expect(shownTwapDuration()).toBe('1h');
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
    expect(shownTwapDuration()).toBe('1h');
    expect(screen.getByText('Every 8m 34s · 99.1 ETH a slice · Last slice 99.2 ETH')).toBeInTheDocument();
  });

  it('the duration is a count and a unit; switching the unit keeps the count', async () => {
    renderWithClient(<Ticket previewOf={ethPreview} coin="ETH" />);
    await turnOn();
    setTwapDuration('45m');
    expect(shownTwapDuration()).toBe('45m');
    await userEvent.click(screen.getByRole('button', { name: 'Duration unit' }));
    await userEvent.click(screen.getByRole('option', { name: 'Hours' }));
    expect(shownTwapDuration()).toBe('45h');
  });

  it('typing a fraction keeps the unit the box showed: 2h then 2.25 is 2.25 hours', async () => {
    const seen: TwapInput[] = [];
    renderWithClient(
      <Ticket
        previewOf={(input) => {
          seen.push(input);
          return ethPreview(input);
        }}
        coin="ETH"
      />,
    );
    await turnOn();
    setTwapDuration('2h');
    expect(shownTwapDuration()).toBe('2h');
    // Type it the way a trader does, keystroke by keystroke: "2." must not
    // flip the box to minutes before the "25" lands.
    await userEvent.clear(box('Duration'));
    await userEvent.type(box('Duration'), '2.25');
    expect(shownTwapDuration()).toBe('2.25h');
    expect(seen.at(-1)?.durationSec).toBe(8_100);
    await userEvent.tab();
    expect(shownTwapDuration()).toBe('2.25h');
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
    expect(shownTwapDuration()).toBe('1h');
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
    await userEvent.click(await screen.findByRole('radio', { name: /^Taker \+ taker/ }));
    expect(screen.getByRole('radio', { name: /^Taker \+ taker/ })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('switch', { name: 'TWAP' })).not.toBeInTheDocument();
  });

  it('the wizard offers TWAP on the perp step', async () => {
    const intent: StrategyWizardIntent = {
      base: 'ETH',
      borosLongVenue: 'BINANCE',
      borosShortVenue: 'HYPERLIQUID',
      maturity: 1_760_000_000,
      crossexLongVenue: 'OKX',
      crossexShortVenue: 'GATE',
      notionalUsd: 10_000,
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
    // The hedge itself is read-only on the perp step; how it fills is not.
    await screen.findByRole('region', { name: 'The perp hedge, set by step 1' }, { timeout: 4000 });
    expect(await screen.findByRole('switch', { name: 'TWAP' })).toBeInTheDocument();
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
