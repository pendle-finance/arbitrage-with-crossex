import { QueryClient } from '@tanstack/react-query';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionInput, CrossexPosition, DealRequest, PreviewResponse, TwapStartBody } from '../api/types';
import { qk } from '../api/queries';
import { sig } from '../lib/fmt';
import { baseHandlers, BTC_BINANCE, ETH_GATE, ethPosition, makeCrossexPosition, previewFor, symbolHandlers, TWAP_OFF } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { ClosePopover } from './ClosePopover';
import { setTwapDuration } from '../test/twapDuration';

function closePreviewHandler() {
  return http.post('/api/preview', async ({ request }) => {
    const { actions } = (await request.json()) as { actions: ActionInput[] };
    const a = actions[0];
    return HttpResponse.json(
      env<PreviewResponse>({
        twapDefault: null,
        previews: [
          previewFor(a, {
            side: 'SELL',
            type: 'LIMIT',
            tif: 'IOC',
            reduceOnly: true,
            qty: a.kind === 'close-position' && a.qty ? a.qty : '0.3',
            price: '2497.45',
            estNotional: 753,
            closing: { positionQty: '0.3', upnl: '3', mark: 2510 },
            fees: {
              makerRate: 0.0002,
              takerRate: 0.0005,
              specialOverride: false,
              quote: 'USDT',
              est: { taker: 0.3765 },
            },
          }),
        ],
      }),
    );
  });
}

describe('ClosePopover', () => {
  const viewportHeight = window.innerHeight;
  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(window, 'innerHeight', { value: viewportHeight, configurable: true });
  });

  it('opens on this position\'s own size when the venue leg is shared', async () => {
    // The venue holds 0.3; this strategy owns 0.1. A close acts on the whole
    // position, so the popover must not default to closing someone else's.
    server.use(...baseHandlers(), closePreviewHandler());
    renderWithClient(
      <ClosePopover
        position={ethPosition}
        attributedQty={0.1}
       
        onDismiss={() => {}}
      />,
    );
    // The box opens on this card's own share, and the stated max is that
    // share — not the 0.3 the venue holds.
    expect(await screen.findByLabelText('Close size')).toHaveValue('0.1');
    expect(screen.getByRole('button', { name: /0\.1 ETH/ })).toBeInTheDocument();
    expect(screen.getByText(/holds 0.1 of the 0.3 on the venue/)).toBeInTheDocument();
  });

  it('shows a whale position with its lot digit and a comma', async () => {
    server.use(...baseHandlers(), closePreviewHandler());
    renderWithClient(
      <ClosePopover
        position={makeCrossexPosition({ positionQty: '3468.208', positionValue: '5999999.84', markPrice: '1730' })}
        onDismiss={() => {}}
      />,
    );
    expect((await screen.findAllByText('3,468.208 ETH')).length).toBeGreaterThan(0);
  });

  it('opens an unshared position on its whole size', async () => {
    server.use(...baseHandlers(), closePreviewHandler());
    renderWithClient(<ClosePopover position={ethPosition} onDismiss={() => {}} />);
    expect(await screen.findByLabelText('Close size')).toHaveValue('0.3');
    expect(screen.queryByText(/belongs to your other position/)).not.toBeInTheDocument();
  });

  it('previews a full close (marketable limit px + uPnL) with the reduce-only note', async () => {
    server.use(...baseHandlers(), closePreviewHandler());
    renderWithClient(<ClosePopover position={ethPosition} onDismiss={() => {}} />);

    expect(await screen.findByText(/limit price/i)).toBeInTheDocument();
    expect(screen.getByText('2,497.45')).toBeInTheDocument();
    expect(screen.getByText('Reduce-only.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close now' })).toBeEnabled();
  });

  it('a cleared slippage box reads Max — in the slippage row', async () => {
    server.use(...baseHandlers(), closePreviewHandler());
    renderWithClient(<ClosePopover position={ethPosition} onDismiss={() => {}} />);
    await screen.findByText(/limit price/i);
    await userEvent.click(screen.getByText(/Max 0\.5%/).closest('div')!.querySelector('button')!);
    await userEvent.clear(screen.getByLabelText('Max slippage %'));
    expect(await screen.findByText(/Max —/)).toBeInTheDocument();
    expect(screen.queryByText(/Max %/)).toBeNull();
  });

  it('a size above the position shows an inline error and disables Close', async () => {
    server.use(...baseHandlers(), closePreviewHandler());
    renderWithClient(<ClosePopover position={ethPosition} onDismiss={() => {}} />);
    await screen.findByText(/limit price/i);

    await userEvent.clear(screen.getByLabelText('Close size'));
    await userEvent.type(screen.getByLabelText('Close size'), '0.5'); // position is 0.3

    // ETH is coin-margined, so the box defaults to the coin and the error
    // names the limit in that unit.
    expect(await screen.findByText(/Above the position \(0\.3 ETH\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close now' })).toBeDisabled();
  });

  it.each([
    ['4100', '4,100 ETH'],
    ['12345678.9', '12,345,678.9 ETH'],
  ])('states a %s ETH maximum with every digit and commas, never compact or exponent', async (qty, text) => {
    server.use(...baseHandlers(), closePreviewHandler());
    renderWithClient(
      <ClosePopover position={makeCrossexPosition({ ...ethPosition, positionQty: qty })} onDismiss={() => {}} />,
    );

    expect(await screen.findByRole('button', { name: `Max ${text}` })).toBeInTheDocument();
    expect((screen.getByLabelText('Close size') as HTMLInputElement).value).not.toContain(',');
    await userEvent.clear(screen.getByLabelText('Close size'));
    await userEvent.type(screen.getByLabelText('Close size'), '99999999');
    expect(await screen.findByText(`Above the position (${text})`)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\d(k|M) ETH|e\+/);
  });

  it('accepts the COIN maximum the dialog itself displays', async () => {
    // sig() keeps 4 dp from 1: a 151.20195 position prints as 151.202, a hair
    // ABOVE the position. Typing the hint's own figure must not be refused by
    // an error that names that same figure.
    server.use(...baseHandlers(), closePreviewHandler());
    renderWithClient(
      <ClosePopover position={makeCrossexPosition({ ...ethPosition, positionQty: '151.20195' })} onDismiss={() => {}} />,
    );
    await screen.findByText(/limit price/i);
    expect(sig(151.20195)).toBe('151.202');

    await userEvent.clear(screen.getByLabelText('Close size'));
    await userEvent.type(screen.getByLabelText('Close size'), '151.202');

    expect(screen.queryByText(/Above the position/)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Close now' })).toBeEnabled());
  });

  it('typing the Max label figure, cut toward zero, closes the whole position', async () => {
    const sent: ActionInput[] = [];
    server.use(
      ...baseHandlers(),
      http.post('/api/preview', async ({ request }) => {
        sent.push(((await request.clone().json()) as { actions: ActionInput[] }).actions[0]);
      }),
      closePreviewHandler(),
    );
    renderWithClient(
      <ClosePopover position={makeCrossexPosition({ ...ethPosition, positionQty: '1.23456789' })} onDismiss={() => {}} />,
    );
    await screen.findByText(/limit price/i);
    expect(screen.getByRole('button', { name: /Max 1\.2345 ETH/ })).toBeInTheDocument();

    await userEvent.clear(screen.getByLabelText('Close size'));
    await userEvent.type(screen.getByLabelText('Close size'), '1.2345');

    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.filter((a) => a.kind === 'close-position' && a.qty)).toEqual([]);
  });

  it('holding "Close now" POSTs a reduce-only banded close deal (no review modal)', async () => {
    const dealCalls: DealRequest[] = [];
    server.use(
      ...baseHandlers(),
      closePreviewHandler(),
      http.post('/api/deals', async ({ request }) => {
        dealCalls.push((await request.json()) as DealRequest);
        return HttpResponse.json(env({ id: dealCalls[0].id }), { status: 202 });
      }),
    );
    renderWithClient(<ClosePopover position={ethPosition} onDismiss={() => {}} />);

    const btn = await screen.findByRole('button', { name: 'Close now' });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(dealCalls).toHaveLength(1), { timeout: 2_000 });
    // The deal maps the RESOLVER's close (side/qty from the live position via
    // the preview) with the protection band carried as clipBandPct.
    expect(dealCalls[0]).toMatchObject({
      a: { symbol: 'GATE_FUTURE_ETH_USDT', side: 'SELL', reduceOnly: true },
      execution: 'taker',
      clipBandPct: 0.5,
    });
    expect(dealCalls[0].b ?? null).toBeNull();
  });

  it('with data sharing on, "Close now" records the uPnL to realise and the trade cost it showed', async () => {
    const events: Array<Record<string, unknown>> = [];
    const sends: Array<string | null> = [];
    server.use(
      ...baseHandlers(),
      closePreviewHandler(),
      http.post('/api/sharing/events', async ({ request }) => {
        events.push((await request.json()) as Record<string, unknown>);
        return new HttpResponse(null, { status: 204 });
      }),
      http.post('/api/deals', async ({ request }) => {
        sends.push(request.headers.get('x-sharing-submit'));
        const deal = (await request.json()) as DealRequest;
        return HttpResponse.json(env({ id: deal.id }), { status: 202 });
      }),
    );
    renderWithClient(<ClosePopover position={ethPosition} onDismiss={() => {}} />, { sharingOn: true });

    const btn = await screen.findByRole('button', { name: 'Close now' });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(sends).toHaveLength(1), { timeout: 2_000 });
    await waitFor(() => expect(events).toHaveLength(1));
    const event = events[0] as { id: string; shown: Array<{ key: string; value: number | null; unit: string }> };
    expect(event).toMatchObject({ type: 'submit', action: 'close', button: 'close-perp' });
    expect(event.shown).toContainEqual(expect.objectContaining({ key: 'upnlToRealizeUsd', value: expect.any(Number), unit: 'usd' }));
    expect(event.shown).toContainEqual(expect.objectContaining({ key: 'tradeCostUsd', unit: 'usd' }));
    expect(sends).toEqual([event.id]);
  });

  /**
   * A venue position NETS, so a card that states an absolute share of a shared
   * leg has to hear about its own close — otherwise the row goes on claiming
   * the same size out of a smaller leg, taking it from whoever shares it. The
   * card looked untouched by its own close: only the denominator moved.
   */
  describe('reporting what it closed', () => {
    const executed = async () => {
      const btn = await screen.findByRole('button', { name: 'Close now' });
      await waitFor(() => expect(btn).toBeEnabled());
      fireEvent.pointerDown(btn);
    };
    const dealsOk = () =>
      http.post('/api/deals', async ({ request }) =>
        HttpResponse.json(env({ id: ((await request.json()) as DealRequest).id }), { status: 202 }),
      );

    it('reports this position\'s own size on a partial close', async () => {
      const closed: number[] = [];
      server.use(...baseHandlers(), closePreviewHandler(), dealsOk());
      // The venue holds 0.3, this card owns 0.1 — so partial is pre-selected
      // at 0.1 and that is what leaves this card.
      renderWithClient(
        <ClosePopover
          position={ethPosition}
          attributedQty={0.1}
          onClosed={(q) => closed.push(q)}
          onDismiss={() => {}}
        />,
      );
      await executed();
      await waitFor(() => expect(closed).toEqual([0.1]));
    });

    it('reports the WHOLE venue size when the close takes all of it', async () => {
      // An unshared leg closed at its max acts on the whole venue position, so
      // the card's claim goes with it whatever number it stated.
      const closed: number[] = [];
      server.use(...baseHandlers(), closePreviewHandler(), dealsOk());
      renderWithClient(
        <ClosePopover
          position={ethPosition}
          onClosed={(q) => closed.push(q)}
          onDismiss={() => {}}
        />,
      );
      await executed();
      await waitFor(() => expect(closed).toEqual([0.3]));
    });

    it('says nothing until the deal is accepted', async () => {
      // A 500 is not a close. Shrinking the claim on the attempt would hand
      // size away that is still very much open.
      const closed: number[] = [];
      server.use(
        ...baseHandlers(),
        closePreviewHandler(),
        http.post('/api/deals', () =>
          HttpResponse.json(
            {
              ok: false,
              error: { category: 'exchange', message: 'venue rejected the close', retryable: true },
            },
            { status: 500 },
          ),
        ),
      );
      renderWithClient(
        <ClosePopover
          position={ethPosition}
          attributedQty={0.1}
          onClosed={(q) => closed.push(q)}
          onDismiss={() => {}}
        />,
      );
      await executed();
      // The rejection surfaces…
      expect(await screen.findByRole('alert', {}, { timeout: 3_000 })).toHaveTextContent(
        /venue rejected the close/,
      );
      // …and the claim is untouched: that size is still very much open.
      expect(closed).toEqual([]);
    });
  });

  it('hovering "Close now" opens no review card — the preview box above already reviews it', async () => {
    server.use(...baseHandlers(), closePreviewHandler());
    renderWithClient(<ClosePopover position={ethPosition} onDismiss={() => {}} />);

    const btn = await screen.findByRole('button', { name: 'Close now' });
    await waitFor(() => expect(btn).toBeEnabled());
    await userEvent.hover(btn);

    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('an execution error still surfaces even with the hover card suppressed', async () => {
    server.use(
      ...baseHandlers(),
      closePreviewHandler(),
      http.post('/api/deals', () =>
        HttpResponse.json(
          { ok: false, error: { category: 'exchange', message: 'venue rejected the close', retryable: true } },
          { status: 500 },
        ),
      ),
    );
    renderWithClient(<ClosePopover position={ethPosition} onDismiss={() => {}} />);

    const btn = await screen.findByRole('button', { name: 'Close now' });
    await waitFor(() => expect(btn).toBeEnabled());
    fireEvent.pointerDown(btn);

    await waitFor(
      () => expect(screen.getAllByRole('alert').some((el) => el.tagName === 'P' && /venue rejected the close/.test(el.textContent ?? ''))).toBe(true),
      { timeout: 3_000 },
    );
  });
});

describe('ClosePopover — sizing a close in dollars', () => {
  /**
   * A HYPE position's Boros leg is USDT-collateral and reads $100, so closing
   * it in coin units meant converting by eye on the very leg where a slip
   * leaves a naked remainder. The unit follows the same rule as the tickets.
   */
  const hypePosition = makeCrossexPosition({
    symbol: 'BYBIT_FUTURE_HYPE_USDT',
    positionQty: '1.89',
    markPrice: '80',
    entryPrice: '78',
  });

  it('defaults a non-coin-margined position to USDT and converts at the mark', async () => {
    server.use(...baseHandlers(), closePreviewHandler());
    renderWithClient(<ClosePopover position={hypePosition} onDismiss={() => {}} />);
    await screen.findByText(/limit price/i);

    // Dollars, not coins — the box says so.
    const box = screen.getByLabelText('Close value');
    await userEvent.clear(box);
    await userEvent.type(box, '50');

    // 50 USDT at mark 80 = 0.625 HYPE, and the converted figure is SHOWN
    // rather than left to be inferred. (The shared preview fixture answers
    // with an ETH-sized position, so the button's own enablement is covered by
    // the ETH cases above; what matters here is the unit and the conversion.)
    expect(await screen.findByText(/0\.625/)).toBeInTheDocument();
    expect(screen.getByText(/at mark/)).toBeInTheDocument();
  });

  it('validates a USD entry against the position VALUE, not its quantity', async () => {
    // 1.89 @ 80 = $151.20. A $200 close must be refused; without converting
    // first, 200 > 1.89 would be refused for the wrong reason and $1 would be
    // wrongly ACCEPTED as if it were 1 coin.
    server.use(...baseHandlers(), closePreviewHandler());
    renderWithClient(<ClosePopover position={hypePosition} onDismiss={() => {}} />);
    await screen.findByText(/limit price/i);

    await userEvent.clear(screen.getByLabelText('Close value'));
    await userEvent.type(screen.getByLabelText('Close value'), '200');
    expect(await screen.findByText(/Above the position/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close now' })).toBeDisabled();
  });

  it('falls back to COIN units when the mark is unusable — never sends dollars as qty', async () => {
    /**
     * The unit default is 'usd' for every non-ETH/BTC coin, and the toggle was
     * the only thing gated on having a mark. A position whose markPrice is
     * empty/zero therefore sat in 'usd' with no way out, and the conversion
     * fell through to the raw entry — a "$50" close would have sent 50 HYPE.
     */
    server.use(...baseHandlers(), closePreviewHandler());
    renderWithClient(
      <ClosePopover position={makeCrossexPosition({ ...hypePosition, markPrice: '0' })} onDismiss={() => {}} />,
    );
    await screen.findByText(/limit price/i);

    // Coin units, and the USD toggle is not offered at all.
    expect(screen.getByLabelText('Close size in coins')).toBeInTheDocument();
    expect(screen.queryByLabelText('Close value')).not.toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: 'Close size unit' })).not.toBeInTheDocument();
    // And the limit is stated in coins, so 2 (> 1.89) is refused.
    await userEvent.clear(screen.getByLabelText('Close size in coins'));
    await userEvent.type(screen.getByLabelText('Close size in coins'), '2');
    expect(await screen.findByText(/Above the position \(1\.89 HYPE\)/)).toBeInTheDocument();
  });

  it('drops the USD unit when the mark is one the server remembered', async () => {
    server.use(...baseHandlers(), closePreviewHandler());
    renderWithClient(
      <ClosePopover
        position={makeCrossexPosition({ ...hypePosition, markHeldSinceMs: Date.parse('2026-09-21T14:32:00Z') })}
        onDismiss={() => {}}
      />,
    );
    await screen.findByText(/limit price/i);

    expect(screen.getByLabelText('Close size in coins')).toBeInTheDocument();
    expect(screen.queryByLabelText('Close value')).not.toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: 'Close size unit' })).not.toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText('Close size in coins'));
    await userEvent.type(screen.getByLabelText('Close size in coins'), '2');
    expect(await screen.findByText(/Above the position \(1\.89 HYPE\)/)).toBeInTheDocument();
  });

  it('keeps the SIZE when the unit is toggled, not the digits', async () => {
    // Relabelling 0.63 as $0.63 would silently resize the close by the mark.
    server.use(...baseHandlers(), closePreviewHandler());
    renderWithClient(<ClosePopover position={hypePosition} onDismiss={() => {}} />);
    await screen.findByText(/limit price/i);

    await userEvent.clear(screen.getByLabelText('Close value'));
    await userEvent.type(screen.getByLabelText('Close value'), '80');
    await userEvent.click(screen.getByRole('radio', { name: 'HYPE' }));
    // $80 at mark 80 is 1 HYPE.
    expect(screen.getByLabelText('Close size in coins')).toHaveValue('1');
  });
});

describe('ClosePopover — closing one side of a hedge', () => {
  it('warns that the far leg is left unhedged, and stays silent when there is none', async () => {
    /**
     * A delta-neutral pair earns because the two floating legs cancel. Closing
     * one end leaves the other running as a directional funding bet the user
     * did not choose to put on — and the row-level Close said nothing about
     * that (only the card-level "Close perp pair" is self-describing).
     */
    server.use(...baseHandlers(), closePreviewHandler());
    const { unmount } = renderWithClient(
      <ClosePopover
        position={ethPosition}
        hedgedSibling={{ venue: 'HYPERLIQUID', side: 'SHORT' }}
        onDismiss={() => {}}
      />,
    );
    expect(await screen.findByText(/Closing it leaves that Short unhedged/)).toBeInTheDocument();
    expect(screen.getByText(/Hyperliquid Short/)).toBeInTheDocument();
    unmount();

    // No sibling (an unpaired leg) ⇒ nothing to un-hedge, so no noise.
    renderWithClient(<ClosePopover position={ethPosition} onDismiss={() => {}} />);
    await screen.findByText(/limit price/i);
    expect(screen.queryByText(/leaves that \w+ unhedged/)).not.toBeInTheDocument();
  });
});

describe('ClosePopover — the conversion mark is latched at open', () => {
  const hype = makeCrossexPosition({
    symbol: 'BYBIT_FUTURE_HYPE_USDT',
    positionQty: '1.89',
    markPrice: '80',
    entryPrice: '78',
  });

  /** Simulates the 4s positions poll delivering a refreshed position whose
   * mark has turned unusable while the dialog is up. */
  function MarkFlipHarness() {
    const [pos, setPos] = useState<CrossexPosition>(hype);
    return (
      <>
        <button type="button" onClick={() => setPos(makeCrossexPosition({ ...hype, markPrice: '0' }))}>
          break-mark
        </button>
        <ClosePopover position={pos} onDismiss={() => {}} />
      </>
    );
  }

  it('a mark that breaks mid-dialog does NOT relabel the typed USD figure', async () => {
    /**
     * `effUnit` used to re-derive from the LIVE markPrice each render while
     * the typed digits persisted — a mark arriving as ''/'0' mid-edit flipped
     * the unit to 'base' and re-read "$50" as 50 HYPE (~40× the close), with
     * only the label quietly changing. The mark is latched at open now.
     */
    server.use(...baseHandlers(), closePreviewHandler());
    renderWithClient(<MarkFlipHarness />);
    await screen.findByText(/limit price/i);

    await userEvent.clear(screen.getByLabelText('Close value'));
    await userEvent.type(screen.getByLabelText('Close value'), '50');
    await userEvent.click(screen.getByRole('button', { name: 'break-mark' }));

    // Still a DOLLAR box, still converting at the mark the dialog opened with.
    expect(screen.getByLabelText('Close value')).toHaveValue('50');
    expect(screen.queryByLabelText('Close size in coins')).not.toBeInTheDocument();
    expect(await screen.findByText(/0\.625/)).toBeInTheDocument();
  });

  it('accepts the USD maximum the dialog itself displays', async () => {
    /**
     * The max is DISPLAYED via sig() (round-to-nearest) but was validated by
     * exact conversion: whenever sig rounded up, typing the placeholder's own
     * figure converted to a hair above posQty and was refused by an error
     * naming the very number it rejected. Within rounding distance the entry
     * is accepted and the wire qty is clamped to the position.
     */
    server.use(...baseHandlers(), closePreviewHandler());
    renderWithClient(
      <ClosePopover position={makeCrossexPosition({ ...hype, markPrice: '80.001' })} onDismiss={() => {}} />,
    );
    await screen.findByText(/limit price/i);

    // The placeholder's own stated max: sig(1.89 × 80.001) rounds UP.
    const max = sig(1.89 * 80.001);
    await userEvent.clear(screen.getByLabelText('Close value'));
    await userEvent.type(screen.getByLabelText('Close value'), max);

    expect(screen.queryByText(/Above the position/)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Close now' })).toBeEnabled());
  });
});

describe('ClosePopover: TWAP', () => {
  const bigLeg = makeCrossexPosition({ positionQty: '150', markPrice: '1730', upnl: '4740.43' });

  function twapPreviewHandler(seen: ActionInput[] = []) {
    return http.post('/api/preview', async ({ request }) => {
      const { actions } = (await request.json()) as { actions: ActionInput[] };
      seen.push(actions[0]);
      return HttpResponse.json(
        env<PreviewResponse>({
          previews: [
            previewFor(actions[0], {
              side: 'SELL',
              type: 'LIMIT',
              tif: 'IOC',
              reduceOnly: true,
              qty: '150',
              price: '1721.35',
              estNotional: 259_500,
              closing: { positionQty: '150', upnl: '4740.43', mark: 1730 },
              fees: { makerRate: 0.0002, takerRate: 0.0005, specialOverride: false, quote: 'USDT', est: { taker: 129.75 } },
            }),
          ],
          priceImpact: { whole: 8, sliced: 1, slicedLegs: [1] }, twapDefault: TWAP_OFF,
          twap: {
            plan: { slices: 5, sliceQty: '30', lastQty: '30', intervalSec: 180, durationSec: 900, takerAfterSec: 144 },
            refusal: null,
          },
        }),
      );
    });
  }

  async function turnOnTwap() {
    fireEvent.click(await screen.findByRole('switch', { name: 'TWAP' }));
    await screen.findByLabelText('Duration');
    setTwapDuration('15m');
    fireEvent.change(await screen.findByLabelText('Slices'), { target: { value: '5' } });
  }

  it('twap off keeps reduce-only ioc', async () => {
    server.use(...baseHandlers(), twapPreviewHandler());
    renderWithClient(<ClosePopover position={bigLeg} onDismiss={() => {}} />);

    expect(await screen.findByText('Reduce-only IOC')).toBeInTheDocument();
    expect(screen.getByText('Order')).toBeInTheDocument();
    expect(screen.getAllByText(/0\.5%/).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Close now' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start TWAP close' })).toBeNull();
  });

  it('twap on slices as reduce-only makers', async () => {
    const starts: TwapStartBody[] = [];
    server.use(
      ...baseHandlers(),
      twapPreviewHandler(),
      http.post('/api/twap', async ({ request }) => {
        starts.push((await request.json()) as TwapStartBody);
        return HttpResponse.json(env({ id: 'job-1' }), { status: 202 });
      }),
    );
    renderWithClient(<ClosePopover position={bigLeg} onDismiss={() => {}} />);
    await turnOnTwap();

    const btn = await screen.findByRole('button', { name: 'Start TWAP close' });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 3_000 });
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(starts).toHaveLength(1), { timeout: 3_000 });
    expect(starts[0]).not.toHaveProperty('kind');
    expect(starts[0]).toMatchObject({
      durationSec: 900,
      slices: 5,
      deal: {
        a: { symbol: 'GATE_FUTURE_ETH_USDT', side: 'SELL', reduceOnly: true },
        execution: 'maker',
        pricePolicy: 'touch',
        timeoutSec: 144,
      },
    });
    expect(screen.queryByText('Reduce-only IOC')).toBeNull();
  });

  it('takes a typed slippage with TWAP on, and shows one slippage box when it is over 10%', async () => {
    const seen: ActionInput[] = [];
    server.use(...baseHandlers(), twapPreviewHandler(seen));
    renderWithClient(<ClosePopover position={bigLeg} onDismiss={() => {}} />);
    await turnOnTwap();
    fireEvent.click(await screen.findByRole('button', { name: /Order settings/ }));
    fireEvent.change(screen.getByLabelText('Max slippage %'), { target: { value: '5' } });
    await waitFor(() => expect(seen.at(-1)).toMatchObject({ slippagePct: 5 }), { timeout: 3_000 });
    fireEvent.change(screen.getByLabelText('Max slippage %'), { target: { value: '11' } });
    expect(await screen.findByText('Must be above 0 and at most 10%')).toBeInTheDocument();
    expect(screen.getAllByLabelText('Max slippage %')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Start TWAP close' })).toBeDisabled();
  });

  it('held leg tile and warning stay', async () => {
    server.use(...baseHandlers(), twapPreviewHandler());
    renderWithClient(
      <ClosePopover position={bigLeg} hedgedSibling={{ venue: 'GATE', side: 'SHORT' }} onDismiss={() => {}} />,
    );
    await turnOnTwap();

    expect(await screen.findByRole('button', { name: 'Start TWAP close' })).toBeInTheDocument();
    expect(screen.getByText(/This leg hedges the Gate Short/)).toBeInTheDocument();
    const held = screen.getByRole('group', { name: 'Position' });
    expect(within(held).getByText('ETH')).toBeInTheDocument();
    expect(within(held).getByText('Gate')).toBeInTheDocument();
    expect(within(held).getByText('LONG')).toBeInTheDocument();
    expect(within(held).getByText('150 ETH · Margin $150')).toBeInTheDocument();
    expect(held.textContent).not.toMatch(/GATE_FUTURE_ETH_USDT|Perp|mark/);
    expect(screen.getByText('Reduce-only.')).toBeInTheDocument();
    expect(screen.getByText('Realized as each slice fills')).toBeInTheDocument();
  });

  it('twap on shows the plan line, the maker trade cost and a Book button that opens the graph', async () => {
    server.use(
      ...baseHandlers(),
      twapPreviewHandler(),
      http.get('/api/books/:symbol', ({ params }) =>
        HttpResponse.json(env({ symbol: String(params.symbol), bestBid: 1729.9, bestAsk: 1730, mid: 1729.95 })),
      ),
    );
    renderWithClient(<ClosePopover position={bigLeg} onDismiss={() => {}} />);
    await turnOnTwap();

    expect(await screen.findByText('≈ 51.90 USDT')).toBeInTheDocument();
    expect(screen.getByText('Total cost')).toBeInTheDocument();
    expect(screen.getByText(/Gate · rests as maker/)).toBeInTheDocument();
    expect(screen.getAllByText('150 ETH').length).toBeGreaterThan(1);
    const book = screen.getByRole('button', { name: 'Book' });
    expect(book).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(book);
    expect(book).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('SELL')).toBeNull();
  });

  it('twap off has no Book button', async () => {
    server.use(...baseHandlers(), twapPreviewHandler());
    renderWithClient(<ClosePopover position={bigLeg} onDismiss={() => {}} />);
    expect(await screen.findByText('Reduce-only IOC')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Book' })).toBeNull();
  });

  it('names the leg by the position it closes, and the order by the side it trades', async () => {
    server.use(...baseHandlers(), twapPreviewHandler());
    renderWithClient(<ClosePopover position={bigLeg} onDismiss={() => {}} />);

    expect(await screen.findByText('Reduce-only IOC')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Close Gate Long perp' })).toBeInTheDocument();
    const order = screen.getByText('SELL');
    expect(order.className).toContain('text-guava');
    expect(order.parentElement?.textContent).toBe('SELL150 ETH');
    expect(screen.queryByText('BUY')).toBeNull();
  });

  it('a short leg orders a green BUY', async () => {
    server.use(
      ...baseHandlers(),
      http.post('/api/preview', async ({ request }) => {
        const { actions } = (await request.json()) as { actions: ActionInput[] };
        return HttpResponse.json(
          env<PreviewResponse>({
            twapDefault: TWAP_OFF,
            previews: [
              previewFor(actions[0], {
                side: 'BUY',
                type: 'LIMIT',
                tif: 'IOC',
                reduceOnly: true,
                qty: '2',
                price: '1738.65',
                closing: { positionQty: '-2', upnl: '-4', mark: 1730 },
              }),
            ],
          }),
        );
      }),
    );
    renderWithClient(
      <ClosePopover position={makeCrossexPosition({ positionQty: '-2', markPrice: '1730' })} onDismiss={() => {}} />,
    );

    const order = await screen.findByText('BUY');
    expect(order.className).toContain('text-grass');
    expect(order.parentElement?.textContent).toBe('BUY2 ETH');
  });

  it('a TWAP suggestion that turns off during the hold cancels the hold', async () => {
    const deals: DealRequest[] = [];
    const starts: TwapStartBody[] = [];
    let thin = false;
    let deferred = false;
    let refetched: () => void = () => {};
    const refetchSeen = new Promise<void>((resolve) => {
      refetched = resolve;
    });
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      ...baseHandlers(),
      http.post('/api/preview', async ({ request }) => {
        const body = (await request.json()) as { actions: ActionInput[]; twap?: unknown };
        if (thin && body.twap !== undefined && !deferred) {
          deferred = true;
          refetched();
          await released;
        }
        return HttpResponse.json(
          env<PreviewResponse>({
            previews: [
              previewFor(body.actions[0], {
                side: 'SELL',
                type: 'LIMIT',
                tif: 'IOC',
                reduceOnly: true,
                qty: '150',
                price: '1721.35',
                closing: { positionQty: '150', upnl: '4740.43', mark: 1730 },
                fees: { makerRate: 0.0002, takerRate: 0.0005, specialOverride: false, quote: 'USDT', est: { taker: 129.75 } },
              }),
            ],
            priceImpact: { whole: 8, sliced: 1, slicedLegs: [1] },
            twapDefault: { ...TWAP_OFF, on: !thin },
            twap: {
              plan: { slices: 12, sliceQty: '12.5', lastQty: '12.5', intervalSec: 300, durationSec: 3_600, takerAfterSec: 240 },
              refusal: null,
            },
          }),
        );
      }),
      http.post('/api/deals', async ({ request }) => {
        deals.push((await request.json()) as DealRequest);
        return HttpResponse.json(env({ id: deals[0].id }), { status: 202 });
      }),
      http.post('/api/twap', async ({ request }) => {
        starts.push((await request.json()) as TwapStartBody);
        return HttpResponse.json(env({ id: 'job-1' }), { status: 202 });
      }),
    );
    renderWithClient(<ClosePopover position={bigLeg} onDismiss={() => {}} />);

    const btn = await screen.findByRole('button', { name: 'Start TWAP close' });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 3_000 });
    thin = true;
    await refetchSeen;
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Start TWAP close' }));
    release();
    expect(await screen.findByRole('button', { name: 'Close now' }, { timeout: 2_000 })).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(deals).toHaveLength(0);
    expect(starts).toHaveLength(0);
  }, 15_000);
  describe('a hedge close', () => {
    const shortPosition = () => makeCrossexPosition({ positionQty: '-0.62', markPrice: '81000' });
    const asked: ActionInput[] = [];
    const shortPreview = () =>
      http.post('/api/preview', async ({ request }) => {
        const { actions } = (await request.json()) as { actions: ActionInput[] };
        const a = actions[0];
        asked.push(a);
        return HttpResponse.json(
          env<PreviewResponse>({
            twapDefault: TWAP_OFF,
            previews: [
              previewFor(a, {
                side: 'BUY',
                type: 'LIMIT',
                tif: 'IOC',
                reduceOnly: true,
                qty: a.kind === 'close-position' && a.qty ? a.qty : '0.62',
                price: '81010',
                closing: { positionQty: '-0.62', upnl: '-1', mark: 81000 },
              }),
            ],
          }),
        );
      });

    it('at the full size of the short sends the qty, reduce-only, side BUY and an hx- id', async () => {
      const deals: DealRequest[] = [];
      server.use(
        ...baseHandlers(),
        shortPreview(),
        http.post('/api/deals', async ({ request }) => {
          deals.push((await request.json()) as DealRequest);
          return HttpResponse.json(env({ id: deals[0].id }), { status: 202 });
        }),
      );
      const invalidate = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
      renderWithClient(<ClosePopover position={shortPosition()} hedge={{ size: 0.62, price: 90_000 }} onDismiss={() => {}} />);

      const btn = await screen.findByRole('button', { name: 'Close now' });
      await waitFor(() => expect(btn).toBeEnabled());
      fireEvent.pointerDown(btn);
      await waitFor(() => expect(deals).toHaveLength(1), { timeout: 2_000 });
      expect(asked.length).toBeGreaterThan(0);
      expect(asked.every((a) => a.kind === 'close-position' && a.qty === '0.62')).toBe(true);
      expect(deals[0].id).toMatch(/^hx-/);
      expect(invalidate).toHaveBeenCalledWith({ queryKey: qk.activeDeals });
      expect(deals[0]).toMatchObject({ qty: '0.62', execution: 'taker', a: { side: 'BUY', reduceOnly: true } });
    });

    it('shows no TWAP switch and refuses a size above the hedge', async () => {
      server.use(...baseHandlers(), shortPreview());
      renderWithClient(<ClosePopover position={shortPosition()} hedge={{ size: 0.62, price: 90_000 }} onDismiss={() => {}} />);
      const box = await screen.findByLabelText('Close size');
      expect(screen.queryByText(/TWAP/)).toBeNull();
      await userEvent.clear(box);
      await userEvent.type(box, '0.63');
      await waitFor(() => expect(screen.getByRole('button', { name: 'Close now' })).toBeDisabled());
    });

    const btcShort = (qty: number) =>
      makeCrossexPosition({ symbol: 'BINANCE_FUTURE_BTC_USDT', positionSide: 'SHORT', positionQty: String(-qty), markPrice: '81000' });
    const capped = { ...BTC_BINANCE, maxMarketSize: '120' };

    it('the largest size it shows closes exactly the hedge, when the short is larger', async () => {
      server.use(...baseHandlers(), shortPreview());
      renderWithClient(<ClosePopover position={btcShort(4_000)} hedge={{ size: 1_234.5678, price: 90_000 }} onDismiss={() => {}} />);
      const box = await screen.findByLabelText('Close size');
      await userEvent.clear(box);
      await userEvent.type(box, '1234.57');
      await waitFor(() => expect(asked.at(-1)).toMatchObject({ kind: 'close-position', qty: '1234.5678' }));
    });

    it('says how much of the short is the hedge, in plain help text, and the tile shows the part', async () => {
      server.use(...baseHandlers(), shortPreview());
      renderWithClient(<ClosePopover position={btcShort(4.62)} hedge={{ size: 0.62, price: 90_000 }} onDismiss={() => {}} />);
      const note = await screen.findByText('0.62 of this 4.62 BTC short is your Boros collateral hedge. The rest stays open.');
      expect(note).toHaveClass('text-ink-400');
      expect(note).not.toHaveClass('text-amber-400/90');
      expect(screen.getByText(/0\.62 of 4\.62 BTC/)).toBeInTheDocument();
    });

    it('says the whole short is the hedge when it is', async () => {
      server.use(...baseHandlers(), shortPreview());
      renderWithClient(<ClosePopover position={btcShort(0.62)} hedge={{ size: 0.62, price: 90_000 }} onDismiss={() => {}} />);
      expect(await screen.findByText('This short is your Boros collateral hedge.')).toHaveClass('text-ink-400');
      expect(screen.queryByText(/ of 0\.62 BTC/)).toBeNull();
    });

    it('blocks a hedge close above the largest market order before the hold, with the open\'s sentence', async () => {
      server.use(...baseHandlers(), ...symbolHandlers([capped]), shortPreview());
      renderWithClient(<ClosePopover position={btcShort(130)} hedge={{ size: 130, price: 90_000 }} onDismiss={() => {}} />);
      expect(await screen.findByRole('button', { name: 'qty 130 exceeds the venue max market order size 120' })).toBeDisabled();
    });

    it.each([
      ['$50', 50 / 81_000],
      ['$5,000', 5_000 / 81_000],
      ['$100,000', 100_000 / 81_000],
      ['$1,000,000', 1_000_000 / 81_000],
      ['$6,000,000', 6_000_000 / 81_000],
      ['the cap itself', 120],
      ['one lot under the cap', 119.999],
    ])('lets a hedge close of %s through the market order cap', async (_, usdQty) => {
      const qty = Number(usdQty.toFixed(3));
      server.use(...baseHandlers(), ...symbolHandlers([capped]), shortPreview());
      renderWithClient(<ClosePopover position={btcShort(qty)} hedge={{ size: qty, price: 90_000 }} onDismiss={() => {}} />);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Close now' })).toBeEnabled(), { timeout: 3_000 });
    });

    it('blocks one lot over the cap', async () => {
      server.use(...baseHandlers(), ...symbolHandlers([capped]), shortPreview());
      renderWithClient(<ClosePopover position={btcShort(120.001)} hedge={{ size: 120.001, price: 90_000 }} onDismiss={() => {}} />);
      expect(await screen.findByRole('button', { name: 'qty 120.001 exceeds the venue max market order size 120' })).toBeDisabled();
    });

    it('blocks any market close above the cap, not only a hedge', async () => {
      server.use(...baseHandlers(), ...symbolHandlers([{ ...ETH_GATE, maxMarketSize: '0.2' }]), closePreviewHandler());
      renderWithClient(<ClosePopover position={ethPosition} onDismiss={() => {}} />);
      expect(await screen.findByRole('button', { name: 'qty 0.3 exceeds the venue max market order size 0.2' })).toBeDisabled();
    });

    it('shows a refused close under the button', async () => {
      const message = "Size 0.62 is above BINANCE_FUTURE_BTC_USDT's largest market order (0.5). Lower the size.";
      server.use(
        ...baseHandlers(),
        shortPreview(),
        http.post('/api/deals', () => HttpResponse.json({ ok: false, error: { category: 'validation', message, retryable: false } }, { status: 400 })),
      );
      renderWithClient(<ClosePopover position={btcShort(0.62)} hedge={{ size: 0.62, price: 90_000 }} onDismiss={() => {}} />);
      const btn = await screen.findByRole('button', { name: 'Close now' });
      await waitFor(() => expect(btn).toBeEnabled());
      fireEvent.pointerDown(btn);
      await waitFor(
        () => expect(screen.getAllByRole('alert').some((el) => el.tagName === 'P' && el.textContent === message)).toBe(true),
        { timeout: 3_000 },
      );
    });
  });
});
