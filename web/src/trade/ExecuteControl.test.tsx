import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { ActionInput, DealRequest, RebalanceJob, RunLegView, TwapChildView, TwapRunView, TwapStartBody, TwapView } from '../api/types';
import {
  account,
  agentStatus,
  baseHandlers,
  echoPreviewHandler,
  ethPosition,
  makeRebalanceView,
  previewFor,
  REALIZE_RUNNING_JOB,
  rebalanceHandler,
  twapHandler,
} from '../test/fixtures';
import { STRATEGY_STORAGE_KEY } from '../panels/HomeControls';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { ExecuteControl, runLockOf } from './ExecuteControl';

/** A ticket-like host whose qty-carrying action can be edited via a button. */
function EditableHost({ debounceMs = 20 }: { debounceMs?: number }) {
  const [qty, setQty] = useState('1');
  const action: ActionInput = { kind: 'open-market', symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY', qty };
  return (
    <>
      <button type="button" onClick={() => setQty('2')}>
        bump
      </button>
      <ExecuteControl scope="host" actions={[action]} label="Go" holdMs={50} previewOpts={{ debounceMs }} />
    </>
  );
}

/** POST /api/deals handler that records bodies. `fail` returns an error
 * envelope (the client keys off the envelope's `ok`, not the HTTP status). */
function dealHandler(calls: DealRequest[], fail = false) {
  return http.post('/api/deals', async ({ request }) => {
    calls.push((await request.json()) as DealRequest);
    if (fail) {
      return HttpResponse.json(
        { ok: false, error: { category: 'network', message: 'boom', retryable: true } },
        { status: 500 },
      );
    }
    return HttpResponse.json(env({ id: calls[calls.length - 1].id }), { status: 202 });
  });
}

const notionalAction: ActionInput = {
  kind: 'open-market',
  symbol: 'GATE_FUTURE_ETH_USDT',
  side: 'BUY',
  notional: '1000',
};

/** Hold the confirm button until the 50ms gate fires. */
async function hold(name = 'Execute') {
  const btn = await screen.findByRole('button', { name });
  await waitFor(() => expect(btn).toBeEnabled());
  fireEvent.pointerDown(btn);
  return btn;
}

describe('ExecuteControl', () => {
  it('maps the confirmed intent onto a taker deal with the resolver-stamped qty', async () => {
    const calls: DealRequest[] = [];
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), dealHandler(calls));
    renderWithClient(
      <ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} />,
    );

    await hold();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({
      a: { symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY' },
      qty: '0.4', // the preview's resolved qty, never the raw notional
      execution: 'taker',
    });
    expect(calls[0].b ?? null).toBeNull();
  });

  it('a decorated maker intent (pegToTouch) maps to pricePolicy "touch"', async () => {
    const calls: DealRequest[] = [];
    const makerAction: ActionInput = {
      kind: 'open-limit',
      symbol: 'GATE_FUTURE_ETH_USDT',
      side: 'BUY',
      notional: '1000',
      price: '2500',
      tif: 'POC',
    };
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), dealHandler(calls));
    renderWithClient(
      <ExecuteControl
        scope="t"
        actions={[makerAction]}
        label="Execute"
        holdMs={50}
        decorate={(a) => a.map((x) => ({ ...x, pegToTouch: true }) as ActionInput)}
      />,
    );

    await hold();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ execution: 'maker', price: '2500', qty: '0.4' });
  });

  it('reuses the SAME deal id across an error-retry (idempotent resend)', async () => {
    const calls: DealRequest[] = [];
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), dealHandler(calls, true));
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} />);

    await hold();
    await waitFor(() => expect(calls).toHaveLength(1));
    // The 500 leaves the id armed — a retry must reuse it so the server's
    // dedupe makes a lost-response resend a no-op.
    await hold();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].id).toBe(calls[0].id);
  });

  it('reports a send while it waits for the server, and its end', async () => {
    let answer: () => void = () => {};
    const waiting = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const busy: boolean[] = [];
    server.use(
      ...baseHandlers(),
      echoPreviewHandler({ overrides: { qty: '0.4' } }),
      http.post('/api/deals', async () => {
        await waiting;
        return HttpResponse.json(env({ id: 'd1' }), { status: 202 });
      }),
    );
    const onBusyChange = (b: boolean) => busy.push(b);
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} onBusyChange={onBusyChange} />);
    await hold();
    await waitFor(() => expect(busy.at(-1)).toBe(true));
    answer();
    await waitFor(() => expect(busy.at(-1)).toBe(false));
  });

  it('a fresh (non-error) confirm mints a NEW deal id', async () => {
    const calls: DealRequest[] = [];
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), dealHandler(calls));
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} />);

    await hold();
    await waitFor(() => expect(calls).toHaveLength(1));
    // A 202 clears the id; the next confirm is a new intent.
    await hold();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].id).not.toBe(calls[0].id);
  });

  it('is disabled (never POSTs) while the preview reports a violation', async () => {
    const calls: DealRequest[] = [];
    server.use(
      ...baseHandlers(),
      echoPreviewHandler({ overrides: { qty: '', violations: [{ code: 'below-min-notional', message: 'too small' }] } }),
      dealHandler(calls),
    );
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} />);

    const btn = await screen.findByRole('button', { name: 'Execute' });
    await waitFor(() => expect(btn).toBeDisabled());
    fireEvent.pointerDown(btn);
    await new Promise((r) => setTimeout(r, 120));
    expect(calls).toHaveLength(0);
  });

  it('a null-actions control renders disabled with no preview', () => {
    server.use(...baseHandlers());
    renderWithClient(<ExecuteControl scope="t" actions={null} label="Execute" holdMs={50} />);
    expect(screen.getByRole('button', { name: 'Execute' })).toBeDisabled();
  });

  it('never posts from a STALE preview: an edited input stays disabled until re-priced', async () => {
    const calls: DealRequest[] = [];
    let n = 0;
    server.use(
      ...baseHandlers(),
      http.post('/api/preview', async ({ request }) => {
        const { actions } = (await request.json()) as { actions: ActionInput[] };
        n += 1;
        if (n >= 2) await new Promise(() => {}); // the SECOND fetch hangs → estimating stays true
        return HttpResponse.json(env({ previews: actions.map((a, i) => previewFor(a, { index: i, qty: '0.4' })) }));
      }),
      dealHandler(calls),
    );
    renderWithClient(<EditableHost />);

    await waitFor(() => expect(n).toBeGreaterThanOrEqual(1)); // first preview (qty '1') settles
    await new Promise((r) => setTimeout(r, 120));
    fireEvent.click(screen.getByText('bump')); // edit to qty '2' — its preview hangs → stale
    const go = screen.getByRole('button', { name: 'Go' });
    // Every deal shape maps from the CURRENT preview, so a stale/estimating
    // preview must DISABLE confirm — posting the old preview's qty for the new
    // intent would trade the wrong size.
    await waitFor(() => expect(go).toBeDisabled(), { timeout: 2_000 });
    fireEvent.pointerDown(go);
    await new Promise((r) => setTimeout(r, 150));
    expect(calls).toHaveLength(0);
  });

  describe('a maker price tracking the book', () => {
    /** A maker+hedge pair whose maker price ticks on its own; every preview
     * after the first HANGS, so the button can only be armed by the first. */
    function TrackingPair({ tolerance }: { tolerance?: number }) {
      const [px, setPx] = useState('2675');
      const actions: ActionInput[] = [
        { kind: 'open-limit', symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY', qty: '1', price: px, tif: 'POC', pairRole: 'maker', pairGroupId: 'g' },
        { kind: 'open-market', symbol: 'OKX_FUTURE_ETH_USDT', side: 'SELL', qty: '1', pairRole: 'hedge', pairGroupId: 'g' },
      ];
      return (
        <>
          <button type="button" onClick={() => setPx('2675.5')}>
            small tick
          </button>
          <button type="button" onClick={() => setPx('2690')}>
            big move
          </button>
          <ExecuteControl
            scope="track"
            actions={actions}
            label="Go"
            holdMs={50}
            previewOpts={{ debounceMs: 20 }}
            trackedPriceTolerance={tolerance}
          />
        </>
      );
    }
    const firstOnly = () => {
      let n = 0;
      return http.post('/api/preview', async ({ request }) => {
        const { actions } = (await request.json()) as { actions: ActionInput[] };
        n += 1;
        if (n >= 2) await new Promise(() => {});
        return HttpResponse.json(env({ previews: actions.map((a, i) => previewFor(a, { index: i, qty: '1' })) }));
      });
    };

    it('stays armed through a tick inside the tolerance (2 bps of 5)', async () => {
      server.use(...baseHandlers(), firstOnly());
      renderWithClient(<TrackingPair tolerance={0.0005} />);
      const go = () => screen.getByRole('button', { name: 'Go' });
      await waitFor(() => expect(go()).toBeEnabled());
      fireEvent.click(screen.getByText('small tick'));
      // The re-preview hangs; the shown one still describes the order.
      await new Promise((r) => setTimeout(r, 200));
      expect(go()).toBeEnabled();
    });

    it('waits for a fresh preview once the move passes the tolerance (56 bps)', async () => {
      server.use(...baseHandlers(), firstOnly());
      renderWithClient(<TrackingPair tolerance={0.0005} />);
      const go = () => screen.getByRole('button', { name: 'Go' });
      await waitFor(() => expect(go()).toBeEnabled());
      fireEvent.click(screen.getByText('big move'));
      await waitFor(() => expect(go()).toBeDisabled(), { timeout: 2_000 });
    });

    it('without a tolerance (a typed price) every tick waits for its preview, as before', async () => {
      server.use(...baseHandlers(), firstOnly());
      renderWithClient(<TrackingPair />);
      const go = () => screen.getByRole('button', { name: 'Go' });
      await waitFor(() => expect(go()).toBeEnabled());
      fireEvent.click(screen.getByText('small tick'));
      await waitFor(() => expect(go()).toBeDisabled(), { timeout: 2_000 });
    });
  });

  it('a STABLE intentKey retains the deal id even as actions self-mutate (maker-track double-execute guard)', async () => {
    const calls: DealRequest[] = [];
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), dealHandler(calls, true));
    // The maker price auto-tracking the touch changes `actions` on its own; the
    // ticket passes a stable intentKey so a same-intent retry reuses the id.
    function TrackingHost() {
      const [px, setPx] = useState('100');
      const action: ActionInput = {
        kind: 'open-limit',
        symbol: 'GATE_FUTURE_ETH_USDT',
        side: 'BUY',
        qty: '0.4',
        price: px,
        tif: 'POC',
      };
      return (
        <>
          <button type="button" onClick={() => setPx('101')}>
            tick
          </button>
          <ExecuteControl scope="tr" actions={[action]} label="Go" holdMs={50} intentKey="pair|GATE|OKX|track" />
        </>
      );
    }
    renderWithClient(<TrackingHost />);

    const go = () => screen.getByRole('button', { name: 'Go' });
    await waitFor(() => expect(go()).toBeEnabled());
    fireEvent.pointerDown(go());
    await waitFor(() => expect(calls).toHaveLength(1)); // lost-response error → id retained
    fireEvent.click(screen.getByText('tick')); // price auto-ticks (NOT a user edit)
    await waitFor(() => expect(go()).toBeEnabled(), { timeout: 2_000 });
    fireEvent.pointerDown(go());
    await waitFor(() => expect(calls).toHaveLength(2), { timeout: 2_000 });
    // Same intent → SAME id → the server dedupes the resend (no double-execute).
    expect(calls[1].id).toBe(calls[0].id);
  });

  // The id lived only in a component ref, so ANY unmount between a lost-response
  // POST and the retry minted a fresh uuid the server could not dedupe — and a
  // second full-size deal was created. The Single/Pair toggle unmounts this
  // component outright, and a reload does the same, so this was one click away.
  it('reuses the deal id across a full remount after a lost response', async () => {
    const calls: DealRequest[] = [];
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), dealHandler(calls, true));

    function RemountHost() {
      const [shown, setShown] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setShown((v) => !v)}>
            toggle
          </button>
          {shown && (
            <ExecuteControl scope="rm" actions={[notionalAction]} label="Go" holdMs={50} intentKey="pair|stable" />
          )}
        </>
      );
    }
    renderWithClient(<RemountHost />);

    const go = () => screen.getByRole('button', { name: 'Go' });
    await waitFor(() => expect(go()).toBeEnabled());
    fireEvent.pointerDown(go());
    await waitFor(() => expect(calls).toHaveLength(1)); // response lost → id must survive

    // Unmount and remount the control (exactly what the Single/Pair toggle does).
    fireEvent.click(screen.getByText('toggle'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Go' })).toBeNull());
    fireEvent.click(screen.getByText('toggle'));

    await waitFor(() => expect(go()).toBeEnabled(), { timeout: 2_000 });
    fireEvent.pointerDown(go());
    await waitFor(() => expect(calls).toHaveLength(2), { timeout: 2_000 });
    expect(calls[1].id).toBe(calls[0].id); // deduped, NOT a second deal
  });

  it('mints a fresh id once the deal actually succeeded', async () => {
    const calls: DealRequest[] = [];
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), dealHandler(calls));
    const { unmount } = renderWithClient(
      <ExecuteControl scope="ok1" actions={[notionalAction]} label="Go" holdMs={50} intentKey="pair|stable" />,
    );
    const go = () => screen.getByRole('button', { name: 'Go' });
    await waitFor(() => expect(go()).toBeEnabled());
    fireEvent.pointerDown(go());
    await waitFor(() => expect(calls).toHaveLength(1));
    unmount();

    renderWithClient(
      <ExecuteControl scope="ok2" actions={[notionalAction]} label="Go" holdMs={50} intentKey="pair|stable" />,
    );
    await waitFor(() => expect(go()).toBeEnabled(), { timeout: 2_000 });
    fireEvent.pointerDown(go());
    await waitFor(() => expect(calls).toHaveLength(2), { timeout: 2_000 });
    // The first deal EXISTS on the server; resending its id would reopen it.
    expect(calls[1].id).not.toBe(calls[0].id);
  });

  // The pending-basket store used to be ONE global slot, and every instance's
  // onSuccess cleared it unconditionally — so succeeding ANY other ticket
  // between a lost response and its retry destroyed the pending id, and the
  // retried ticket (after a remount) minted a fresh id the server could not
  // dedupe: a second full deal. The store is now a per-intent map and success
  // clears only its OWN entry; this pins exactly that.
  it("another intent's success does NOT erase a different intent's pending id", async () => {
    const calls: DealRequest[] = [];
    server.use(
      ...baseHandlers(),
      echoPreviewHandler({ overrides: { qty: '0.4' } }),
      // Ticket A (ETH) loses its response; ticket B (BTC) succeeds normally.
      http.post('/api/deals', async ({ request }) => {
        const body = (await request.json()) as DealRequest;
        calls.push(body);
        if (body.a.symbol === 'GATE_FUTURE_ETH_USDT') {
          return HttpResponse.json(
            { ok: false, error: { category: 'network', message: 'boom', retryable: true } },
            { status: 500 },
          );
        }
        return HttpResponse.json(env({ id: body.id }), { status: 202 });
      }),
    );

    const btcAction: ActionInput = {
      kind: 'open-market',
      symbol: 'BINANCE_FUTURE_BTC_USDT',
      side: 'SELL',
      notional: '500',
    };
    function TwoTicketHost() {
      const [shownA, setShownA] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setShownA((v) => !v)}>
            toggleA
          </button>
          {shownA && (
            <ExecuteControl scope="ta" actions={[notionalAction]} label="GoA" holdMs={50} intentKey="intent|A" />
          )}
          <ExecuteControl scope="tb" actions={[btcAction]} label="GoB" holdMs={50} intentKey="intent|B" />
        </>
      );
    }
    renderWithClient(<TwoTicketHost />);

    // A submits and loses the response — its id is now pending under intent|A.
    await hold('GoA');
    await waitFor(() => expect(calls).toHaveLength(1));

    // B succeeds — pre-fix this wiped the ONE global slot, killing A's id.
    await hold('GoB');
    await waitFor(() => expect(calls).toHaveLength(2));

    // Remount A (so only the persisted store can supply the id) and retry.
    fireEvent.click(screen.getByText('toggleA'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'GoA' })).toBeNull());
    fireEvent.click(screen.getByText('toggleA'));
    const goA = () => screen.getByRole('button', { name: 'GoA' });
    await waitFor(() => expect(goA()).toBeEnabled(), { timeout: 2_000 });
    fireEvent.pointerDown(goA());
    await waitFor(() => expect(calls).toHaveLength(3), { timeout: 2_000 });
    // A's retry resends A's ORIGINAL id — the server dedupes, no second deal.
    expect(calls[2].id).toBe(calls[0].id);
    // And B's success cleared only B: its next confirm would be a fresh intent
    // (its entry is gone), while A's stayed. Sanity: B's id differs from A's.
    expect(calls[1].id).not.toBe(calls[0].id);
  });

  it('mints a FRESH deal id when the intent is edited after an error (no wrong-deal dedupe)', async () => {
    const calls: DealRequest[] = [];
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), dealHandler(calls, true));
    renderWithClient(<EditableHost debounceMs={20} />);

    const go = () => screen.getByRole('button', { name: 'Go' });
    await waitFor(() => expect(go()).toBeEnabled());
    fireEvent.pointerDown(go());
    await waitFor(() => expect(calls).toHaveLength(1)); // 500 error → id retained
    fireEvent.click(screen.getByText('bump')); // EDIT the intent (qty 1 → 2)
    await waitFor(() => expect(go()).toBeEnabled(), { timeout: 2_000 }); // new preview settles
    fireEvent.pointerDown(go());
    await waitFor(() => expect(calls).toHaveLength(2), { timeout: 2_000 });
    // A changed intent must NOT reuse the errored id (the server would dedupe it
    // and surface the ORIGINAL deal) — it mints a fresh one.
    expect(calls[1].id).not.toBe(calls[0].id);
  });

  describe('margin blocking (H7)', () => {
    it('disables execute and shows a reason when required margin exceeds available', async () => {
      // account.availableMargin = 4200; 100000 / 10x = 10000 required, confident (leverage known).
      const calls: DealRequest[] = [];
      server.use(
        ...baseHandlers(),
        echoPreviewHandler({ overrides: { estNotional: 100_000, leverage: { requested: 10, max: 50 } } }),
        dealHandler(calls),
      );
      renderWithClient(<ExecuteControl scope="mb" actions={[notionalAction]} label="Execute" holdMs={50} />);

      const btn = await screen.findByRole('button', { name: 'Execute' });
      await waitFor(() => expect(btn).toBeDisabled());
      expect(await screen.findByRole('alert')).toHaveTextContent(/margin/i);
      fireEvent.pointerDown(btn);
      await new Promise((r) => setTimeout(r, 80));
      expect(calls).toHaveLength(0); // never posts
    });

    it('blocks in the band between raw IM and the server preflight threshold', async () => {
      // account.availableMargin = 4200; 40,000 / 10x = 4,000 raw IM (under 4,200) — but the
      // server demands 4,000 × 1.05 + 40,000 × 0.001 = 4,240, so the hold used to complete and
      // the POST 400'd with a number the ticket never showed. The gate mirrors the server now.
      const calls: DealRequest[] = [];
      server.use(
        ...baseHandlers(),
        echoPreviewHandler({ overrides: { estNotional: 40_000, leverage: { requested: 10, max: 50 } } }),
        dealHandler(calls),
      );
      renderWithClient(<ExecuteControl scope="mband" actions={[notionalAction]} label="Execute" holdMs={50} />);

      const btn = await screen.findByRole('button', { name: 'Execute' });
      await waitFor(() => expect(btn).toBeDisabled());
      expect(await screen.findByRole('alert')).toHaveTextContent(/4,240/);
      fireEvent.pointerDown(btn);
      await new Promise((r) => setTimeout(r, 80));
      expect(calls).toHaveLength(0);
    });

    it('never blocks a close (reduce-only) even with a huge notional and tiny balance', async () => {
      const calls: DealRequest[] = [];
      const closeAction: ActionInput = { kind: 'close-position', symbol: 'GATE_FUTURE_ETH_USDT' };
      server.use(
        ...baseHandlers(),
        echoPreviewHandler({ overrides: { estNotional: 100_000 } }), // previewFor marks a close reduceOnly
        dealHandler(calls),
      );
      renderWithClient(<ExecuteControl scope="mc" actions={[closeAction]} label="Close" holdMs={50} />);

      const btn = await screen.findByRole('button', { name: 'Close' });
      await waitFor(() => expect(btn).toBeEnabled());
      fireEvent.pointerDown(btn);
      await waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0]).toMatchObject({
        a: { reduceOnly: true, side: 'SELL' },
        execution: 'taker',
        clipBandPct: 0.5,
      });
    });

    it('never blocks a close when availableMargin is NEGATIVE (borrowing sub-account)', async () => {
      // A close requires 0, and 0 > -3870 is true — that disabled the one control that
      // could fix the account.
      const calls: DealRequest[] = [];
      const closeAction: ActionInput = { kind: 'close-position', symbol: 'GATE_FUTURE_ETH_USDT' };
      server.use(
        // FIRST match wins within one server.use — the override must precede baseHandlers'
        // own /api/account or the fixture's positive balance silently stands.
        http.get('/api/account', () =>
          HttpResponse.json(env({ ...account, availableMargin: '-3870.72', marginBalance: '4040.86', initialMargin: '7857.62' })),
        ),
        ...baseHandlers(),
        echoPreviewHandler({ overrides: { estNotional: 36_080 } }),
        dealHandler(calls),
      );
      renderWithClient(<ExecuteControl scope="mn" actions={[closeAction]} label="Close now" holdMs={50} />);

      const btn = await screen.findByRole('button', { name: 'Close now' });
      await waitFor(() => expect(btn).toBeEnabled());
      expect(screen.queryByText(/is free/)).toBeNull();
      fireEvent.pointerDown(btn);
      await waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0]).toMatchObject({ a: { reduceOnly: true }, execution: 'taker' });
    });

    // Two ORDINARY open-market legs (the pair ticket has no reduce-only mode), each
    // opposing a live position — together they open nothing.
    const UNWIND: ActionInput[] = [
      { kind: 'open-market', symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', side: 'BUY', qty: '1', leverage: 25 },
      { kind: 'open-market', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SELL', qty: '1', leverage: 25 },
    ];
    const BOOK = [
      { ...ethPosition, symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', positionQty: '-25.25', leverage: '25' },
      { ...ethPosition, symbol: 'BINANCE_FUTURE_ETH_USDT', positionQty: '10.579', leverage: '25' },
    ];
    /** Underwater account + a live book; `positions: null` leaves the read failing. */
    const underwater = (positions: unknown[] | null, positionMode = 'ONE_WAY') => [
      http.get('/api/account', () =>
        HttpResponse.json(env({ ...account, availableMargin: '-3824.76', positionMode })),
      ),
      http.get('/api/positions', () =>
        positions ? HttpResponse.json(env({ positions, exposure: [] })) : HttpResponse.error(),
      ),
      ...baseHandlers(),
      echoPreviewHandler({ overrides: { qty: '1', estNotional: 2457.8, leverage: { requested: 25, max: 25 } } }),
    ];

    it('nets an OPEN leg against the live opposite position (pair-ticket unwind)', async () => {
      server.use(...underwater(BOOK));
      renderWithClient(<ExecuteControl scope="mo" actions={UNWIND} label="Execute pair" holdMs={50} />);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Execute pair' })).toBeEnabled());
      expect(screen.queryByText(/is free/)).toBeNull();
    });

    it('does not block while positions are still loading', async () => {
      // The legs carry a requested leverage, so without the guard the estimate is
      // "confident" and full-priced — a false block until the 4s poll lands.
      server.use(...underwater(null));
      renderWithClient(<ExecuteControl scope="ml" actions={UNWIND} label="Execute pair" holdMs={50} />);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Execute pair' })).toBeEnabled());
      expect(screen.queryByText(/is free/)).toBeNull();
    });

    it('does NOT net in dual-side (hedge) mode — the same unwind stays blocked', async () => {
      // There a BUY against a short opens a SEPARATE long at full IM.
      server.use(...underwater(BOOK, 'DUAL_SIDE'));
      renderWithClient(<ExecuteControl scope="mh" actions={UNWIND} label="Execute pair" holdMs={50} />);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Execute pair' })).toBeDisabled());
      expect(await screen.findByRole('alert')).toHaveTextContent(/is free/);
    });

    it('still blocks an ALIGNED open that adds to an existing position', async () => {
      const add: ActionInput[] = [{ kind: 'open-market', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'BUY', qty: '1', leverage: 25 }];
      server.use(...underwater(BOOK));
      renderWithClient(<ExecuteControl scope="mp" actions={add} label="Add" holdMs={50} />);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled());
      expect(await screen.findByRole('alert')).toHaveTextContent(/is free/);
    });

    it('does not block a low-confidence estimate (no known leverage) — display only', async () => {
      const calls: DealRequest[] = [];
      server.use(
        ...baseHandlers(),
        echoPreviewHandler({ overrides: { estNotional: 100_000, leverage: undefined } }),
        dealHandler(calls),
      );
      renderWithClient(<ExecuteControl scope="ml" actions={[notionalAction]} label="Execute" holdMs={50} />);

      const btn = await screen.findByRole('button', { name: 'Execute' });
      await waitFor(() => expect(btn).toBeEnabled());
      fireEvent.pointerDown(btn);
      await waitFor(() => expect(calls).toHaveLength(1));
    });
  });
});

describe('a single resting limit order is a plain order', () => {
  /** One open-limit leg: no hedge, no deadline — it just rests. */
  const limitAction: ActionInput = {
    kind: 'open-limit',
    symbol: 'GATE_FUTURE_ETH_USDT',
    side: 'BUY',
    qty: '1',
    price: '2400',
    tif: 'POC',
  };

  it('confirms inline instead of dragging the user into the deal view', async () => {
    const calls: DealRequest[] = [];
    server.use(
      ...baseHandlers(),
      echoPreviewHandler({ overrides: { price: '2400', type: 'LIMIT', tif: 'POC' } }),
      dealHandler(calls),
    );
    renderWithClient(
      <ExecuteControl scope="limit" actions={[limitAction]} label="Go" holdMs={50} intentKey="limit|1" />,
    );

    const go = () => screen.getByRole('button', { name: 'Go' });
    await waitFor(() => expect(go()).toBeEnabled());
    fireEvent.pointerDown(go());

    // It really was sent as a single resting maker deal...
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].b ?? null).toBeNull();
    expect(calls[0].execution).toBe('maker');

    // ...and the answer is a confirmation, not a deal modal.
    expect(await screen.findByText(/Limit order placed/)).toBeInTheDocument();
    expect(screen.getByText(/Buy 0.05 ETH @ 2400/)).toBeInTheDocument(); // a receipt, not just "ok"
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the receipt SURVIVES the ticket clearing itself', async () => {
    // The real ticket calls onExecuted -> clearTicket on success, which changes
    // the intent in the same cycle the receipt is set. Clearing the receipt on
    // intent change wiped it instantly, so nothing ever confirmed the order.
    const calls: DealRequest[] = [];
    server.use(
      ...baseHandlers(),
      echoPreviewHandler({ overrides: { price: '2400', type: 'LIMIT', tif: 'POC' } }),
      dealHandler(calls),
    );

    function ClearingHost() {
      const [qty, setQty] = useState('1');
      const action: ActionInput = {
        kind: 'open-limit',
        symbol: 'GATE_FUTURE_ETH_USDT',
        side: 'BUY',
        qty,
        price: '2400',
        tif: 'POC',
      };
      return (
        <ExecuteControl
          scope="clearing"
          actions={qty ? [action] : null}
          label="Go"
          holdMs={50}
          onExecuted={() => setQty('')}
        />
      );
    }
    renderWithClient(<ClearingHost />);

    const go = () => screen.getByRole('button', { name: 'Go' });
    await waitFor(() => expect(go()).toBeEnabled());
    fireEvent.pointerDown(go());
    await waitFor(() => expect(calls).toHaveLength(1));

    const receipt = await screen.findByText(/Limit order placed/);
    // Still there after the ticket has reset around it.
    await new Promise((r) => setTimeout(r, 60));
    expect(receipt).toBeInTheDocument();
  });

  it('a resting single reports no run to the form', async () => {
    const calls: DealRequest[] = [];
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { price: '2400', type: 'LIMIT', tif: 'POC' } }), dealHandler(calls));
    const onRun = vi.fn();
    renderWithClient(<ExecuteControl scope="limit-run" actions={[limitAction]} label="Go" holdMs={50} onRun={onRun} />);
    await hold('Go');
    expect(await screen.findByText(/Limit order placed/)).toBeInTheDocument();
    expect(onRun).not.toHaveBeenCalled();
  });

  it('a hedged pair hands its deal run to the form', async () => {
    const calls: DealRequest[] = [];
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '1' } }), dealHandler(calls));
    const pair: ActionInput[] = [
      { kind: 'open-market', symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY', qty: '1' },
      { kind: 'open-market', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SELL', qty: '1' },
    ];
    const onRun = vi.fn();
    renderWithClient(<ExecuteControl scope="pair-run" actions={pair} label="Go" holdMs={50} onRun={onRun} />);
    await hold('Go');
    await waitFor(() => expect(onRun).toHaveBeenCalledTimes(1));
    expect(onRun).toHaveBeenCalledWith({ kind: 'deal', ids: [calls[0].id] });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('without onRun a hedged pair opens its run in a window', async () => {
    const calls: DealRequest[] = [];
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '1' } }), dealHandler(calls));
    const pair: ActionInput[] = [
      { kind: 'open-market', symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY', qty: '1' },
      { kind: 'open-market', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SELL', qty: '1' },
    ];
    renderWithClient(<ExecuteControl scope="pair-win" actions={pair} label="Go" holdMs={50} />);
    await hold('Go');
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('a hedged pair still opens the deal view', async () => {
    const calls: DealRequest[] = [];
    server.use(
      ...baseHandlers(),
      echoPreviewHandler({ overrides: { qty: '1' } }),
      dealHandler(calls),
    );
    const pair: ActionInput[] = [
      { kind: 'open-market', symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY', qty: '1' },
      { kind: 'open-market', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'SELL', qty: '1' },
    ];
    renderWithClient(
      <ExecuteControl scope="pair2" actions={pair} label="Go" holdMs={50} intentKey="pair|1" />,
    );
    const go = () => screen.getByRole('button', { name: 'Go' });
    await waitFor(() => expect(go()).toBeEnabled());
    fireEvent.pointerDown(go());

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].b).not.toBeNull();
    // No "placed" confirmation for a real deal — that one is supervised.
    await waitFor(() => expect(screen.queryByText(/Limit order placed/)).toBeNull());
  });
});

describe('ExecuteControl for a view-only wallet', () => {
  it('keeps the confirm disabled and says why', async () => {
    // Tracking a wallet that is not the logged-in one: it sees positions, trades none.
    localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: `0x${'2'.repeat(40)}`, walletUpgraded: true }));
    const calls: DealRequest[] = [];
    server.use(
      http.get('/api/boros/agent', () => HttpResponse.json(env(agentStatus({ configured: true, root: `0x${'1'.repeat(40)}` })))),
      ...baseHandlers(),
      echoPreviewHandler({ overrides: { qty: '0.4' } }),
      dealHandler(calls),
    );
    try {
      renderWithClient(<ExecuteControl scope="vo" actions={[notionalAction]} label="Execute" holdMs={50} />);
      expect(await screen.findByText('View-only: switch to your logged-in wallet to trade.')).toBeInTheDocument();
      const btn = screen.getByRole('button', { name: 'Execute' });
      expect(btn).toBeDisabled();
      fireEvent.pointerDown(btn);
      await new Promise((r) => setTimeout(r, 120));
      expect(calls).toHaveLength(0);
    } finally {
      localStorage.clear();
    }
  });
});

describe('ExecuteControl with TWAP', () => {
  const plan = { slices: 12, sliceQty: '0.033', lastQty: '0.037', intervalSec: 300, durationSec: 3600, takerAfterSec: 240 };
  const dealOpts = { makerLeg: 'auto' as const, repegBehindBp: 5 as const, timeoutSec: 240 };
  const limit: ActionInput = { kind: 'open-limit', symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY', qty: '0.4', price: '2500', tif: 'POC' };
  const peg = (a: ActionInput[]) => a.map((x) => (x.kind === 'open-limit' ? { ...x, pegToTouch: true } : x));

  function startHandler(calls: TwapStartBody[], failFirst = false) {
    return http.post('/api/twap', async ({ request }) => {
      calls.push((await request.json()) as TwapStartBody);
      if (failFirst && calls.length === 1) {
        return HttpResponse.json({ ok: false, error: { category: 'network', message: 'boom', retryable: true } }, { status: 500 });
      }
      return HttpResponse.json(env({ id: 'job-1' }), { status: 202 });
    });
  }

  const twapView: TwapView = {
    slice: 3,
    of: 12,
    nextAt: null,
    durationSec: 3600,
    intervalSec: 300,
    startedAt: 0,
    carryQty: '0',
    behindQty: '0',
    makerLeg: 'a',
    repegBehindBp: 5,
    takerAfterSec: 240,
  };

  const leg = (symbol: string, side: RunLegView['side']): RunLegView => ({
    name: symbol.startsWith('GATE') ? 'Gate' : 'Hyperliquid', exchange: symbol.split('_')[0], symbol, reduceOnly: false, side,
    filledQty: '0', plannedQty: '1.2', avgPrice: null,
  });

  /** A TWAP on Gate ETH against Hyperliquid ETH, or on the contracts given. */
  function twapJob(over: Partial<TwapRunView>, symbols: [string, string] = ['GATE_FUTURE_ETH_USDT', 'HYPERLIQUID_FUTURE_ETH_USDC']): TwapRunView {
    return {
      id: 'job-1', kind: 'twap', status: 'running', haltReason: null, createdAt: 0, updatedAt: 0, paused: false, child: null, twap: twapView,
      legs: [leg(symbols[0], 'LONG'), leg(symbols[1], 'SHORT')], fees: { readUsd: 0, estUsd: 0, totalUsd: 0, est: false }, orders: [],
      ...over,
    };
  }

  const DELEVER_ON_ETH: RebalanceJob = {
    ...REALIZE_RUNNING_JOB,
    kind: 'delever',
    status: 'running',
    realize: null,
    delever: {
      pct: 0.5,
      legs: [{ symbol: 'GATE_FUTURE_ETH_USDT', exchange: 'GATE', base: 'ETH', side: 'LONG', before: 2, after: 1 }],
      boros: [],
    },
  };

  const liveChild: TwapChildView = {
    id: 'job-1-s3-1',
    mode: 'OPENING',
    slice: 3,
    makerLeg: 'a',
    side: 'BUY',
    restPrice: null,
    bestPrice: null,
    behindPct: null,
    repegRefused: null,
  };

  function renderTwap(blocked = false) {
    return renderWithClient(
      <ExecuteControl scope="t" actions={[limit]} label="Start TWAP" holdMs={50} decorate={peg} dealOpts={dealOpts} twap={{ plan, blocked }} />,
    );
  }

  it('start posts one job with the deal body and no deal', async () => {
    const starts: TwapStartBody[] = [];
    const deals: DealRequest[] = [];
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), startHandler(starts), dealHandler(deals));
    renderTwap();

    await hold('Start TWAP');
    await waitFor(() => expect(starts).toHaveLength(1));
    expect(starts[0]).not.toHaveProperty('kind');
    expect(starts[0]).toMatchObject({
      durationSec: 3600,
      slices: 12,
      deal: { a: { symbol: 'GATE_FUTURE_ETH_USDT', side: 'BUY' }, qty: '0.4', execution: 'maker', pricePolicy: 'touch', timeoutSec: 240, repegBehindBp: 5 },
    });
    expect(starts[0].deal).not.toHaveProperty('id');
    expect(deals).toHaveLength(0);
  });

  it('twap start sends one client id per hold', async () => {
    const starts: TwapStartBody[] = [];
    server.use(...baseHandlers(), echoPreviewHandler(), startHandler(starts, true));
    renderTwap();

    await hold('Start TWAP');
    await waitFor(() => expect(starts).toHaveLength(1));
    await hold('Start TWAP');
    await waitFor(() => expect(starts).toHaveLength(2));
    await hold('Start TWAP');
    await waitFor(() => expect(starts).toHaveLength(3));
    expect(starts[1].clientId).toBe(starts[0].clientId);
    expect(starts[2].clientId).not.toBe(starts[0].clientId);
    expect(starts[0].clientId).toMatch(/^[a-zA-Z0-9-]{6,40}$/);
  });

  it('a started TWAP hands its job run to the form', async () => {
    const starts: TwapStartBody[] = [];
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), startHandler(starts));
    const onRun = vi.fn();
    renderWithClient(
      <ExecuteControl scope="t-run" actions={[limit]} label="Start TWAP" holdMs={50} decorate={peg} dealOpts={dealOpts} twap={{ plan, blocked: false }} onRun={onRun} />,
    );
    await hold('Start TWAP');
    await waitFor(() => expect(onRun).toHaveBeenCalledWith({ kind: 'twap', jobId: 'job-1' }));
    expect(onRun).toHaveBeenCalledTimes(1);
  });

  it('a blocked plan keeps the hold disabled', async () => {
    server.use(...baseHandlers(), echoPreviewHandler());
    renderTwap(true);
    const btn = await screen.findByRole('button', { name: 'Start TWAP' });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(btn).toBeDisabled();
  });

  it('locked while a twap runs: the line and View replace the hold', async () => {
    server.use(...twapHandler([twapJob({ child: liveChild })]), ...baseHandlers(), echoPreviewHandler());
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} />);

    expect(await screen.findByText('A TWAP is running. Plain orders and transfers wait until it ends; another TWAP may run on other markets.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Execute' })).toBeNull();
  });

  it("the lock's View opens the TWAP's own run window", async () => {
    server.use(...twapHandler([twapJob({ child: liveChild })]), ...baseHandlers(), echoPreviewHandler());
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} />);
    fireEvent.click(await screen.findByRole('button', { name: 'View' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/^Slice 3 of 12$/)).toBeInTheDocument();
  });

  it('a paused twap with no live child reads the paused line', async () => {
    server.use(...twapHandler([twapJob({ paused: true })]), ...baseHandlers(), echoPreviewHandler());
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} />);
    expect(await screen.findByText('A TWAP is paused. Orders wait until you resume or stop it.')).toBeInTheDocument();
  });

  it('a twap halted with a live child reads the error line', async () => {
    server.use(...twapHandler([twapJob({ status: 'halted', haltKind: 'error', child: { ...liveChild, mode: 'HALTED' } })]), ...baseHandlers(), echoPreviewHandler());
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} />);
    expect(
      await screen.findByText('A TWAP stopped on an error. Orders and transfers wait until you resume or stop it.'),
    ).toBeInTheDocument();
  });

  it.each(['restart', 'sleep'] as const)('a twap halted by a %s with its slice still live reads paused, not an error', async (haltKind) => {
    server.use(...twapHandler([twapJob({ status: 'halted', haltKind, child: { ...liveChild, mode: 'HALTED' } })]), ...baseHandlers(), echoPreviewHandler());
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} />);
    expect(await screen.findByText('A TWAP is paused. Orders wait until you resume or stop it.')).toBeInTheDocument();
    expect(screen.queryByText(/stopped on an error/)).toBeNull();
  });

  it('a twap over the venue max as one order but under it per slice arms the hold', async () => {
    const bodies: Array<{ twap?: unknown }> = [];
    server.use(
      ...baseHandlers(),
      http.post('/api/preview', async ({ request }) => {
        const body = (await request.json()) as { actions: ActionInput[]; twap?: unknown };
        bodies.push(body);
        const violations = body.twap ? [] : [{ code: 'over-max-size', message: 'over the venue max' } as never];
        return HttpResponse.json(env({ previews: body.actions.map((a, i) => previewFor(a, { index: i, violations })) }));
      }),
    );
    renderTwap();
    const btn = await screen.findByRole('button', { name: 'Start TWAP' });
    await waitFor(() => expect(btn).toBeEnabled());
    expect(bodies.at(-1)?.twap).toEqual({ durationSec: 3600, slices: 12 });
  });

  it('the hold stays off after a start until the job read lands', async () => {
    const starts: TwapStartBody[] = [];
    let reads = 0;
    server.use(
      http.get('/api/twap', async () => {
        reads += 1;
        if (reads > 1) await new Promise(() => {});
        return HttpResponse.json(env({ jobs: [] }));
      }),
      ...baseHandlers(),
      echoPreviewHandler(),
      startHandler(starts),
    );
    renderTwap();
    await hold('Start TWAP');
    await waitFor(() => expect(starts).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(screen.getByRole('button', { name: /Executing/ })).toBeDisabled();
  });

  it('an error halt with no live child reads the error line for orders only', async () => {
    server.use(...twapHandler([twapJob({ status: 'halted', haltKind: 'hedge-margin', child: null })]), ...baseHandlers(), echoPreviewHandler());
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} />);
    expect(await screen.findByText('A TWAP stopped on an error. Orders wait until you resume or stop it.')).toBeInTheDocument();
  });

  it('a TWAP start waits for a live TWAP on one of its contracts, and View opens that TWAP', async () => {
    server.use(...twapHandler([twapJob({ child: liveChild })]), ...baseHandlers(), echoPreviewHandler());
    renderTwap();
    expect(await screen.findByText('A TWAP is trading ETH_USDT on Gate. Wait for it to end, or stop it.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start TWAP' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'View' }));
    expect(await within(await screen.findByRole('dialog')).findByText(/^Slice 3 of 12$/)).toBeInTheDocument();
  });

  it('a TWAP start beside a live TWAP on other contracts is not locked', async () => {
    server.use(...twapHandler([twapJob({ child: liveChild }, ['GATE_FUTURE_BTC_USDT', 'HYPERLIQUID_FUTURE_BTC_USDC'])]), ...baseHandlers(), echoPreviewHandler());
    renderTwap();
    const btn = await screen.findByRole('button', { name: 'Start TWAP' });
    await waitFor(() => expect(btn).toBeEnabled());
    expect(screen.queryByText(/A TWAP is/)).toBeNull();
  });

  it('a TWAP start waits for a running Delever on one of its contracts', async () => {
    server.use(rebalanceHandler(makeRebalanceView({ job: DELEVER_ON_ETH })), ...baseHandlers(), echoPreviewHandler());
    renderTwap();
    expect(await screen.findByText('A Delever is trading ETH_USDT on Gate. Wait for it to end, or abandon it.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start TWAP' })).toBeNull();
  });

  it('a TWAP start waits for a running Realize on any contract, with a View', async () => {
    const realizeOnBtc: RebalanceJob = { ...REALIZE_RUNNING_JOB, kind: 'realize', status: 'running', realize: { ...REALIZE_RUNNING_JOB.realize!, legs: [] } };
    server.use(rebalanceHandler(makeRebalanceView({ job: realizeOnBtc })), ...baseHandlers(), echoPreviewHandler());
    renderTwap();
    expect(await screen.findByText('Clear debt is running. Start the TWAP once it ends, or abandon it.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start TWAP' })).toBeNull();
  });

  it('a TWAP start waits for a halted Move, and a plain order does not', async () => {
    const move: RebalanceJob = { ...REALIZE_RUNNING_JOB, kind: 'move', status: 'halted', realize: null };
    server.use(rebalanceHandler(makeRebalanceView({ job: move })), ...baseHandlers(), echoPreviewHandler());
    renderTwap();
    expect(await screen.findByText('Clear debt is paused or stopped. Start the TWAP once it ends, or abandon it.')).toBeInTheDocument();
    expect(runLockOf([], move, null)).toBeNull();
  });

  it('a plain order is locked by a live TWAP on other contracts too', async () => {
    server.use(...twapHandler([twapJob({}, ['GATE_FUTURE_BTC_USDT', 'HYPERLIQUID_FUTURE_BTC_USDC'])]), ...baseHandlers(), echoPreviewHandler());
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} />);
    expect(await screen.findByText('A TWAP is running. Plain orders and transfers wait until it ends; another TWAP may run on other markets.')).toBeInTheDocument();
  });

  it('a failed job read says the lock is unknown', async () => {
    server.use(
      http.get('/api/twap', () => HttpResponse.json({ ok: false, error: { category: 'network', message: 'boom', retryable: true } }, { status: 500 })),
      ...baseHandlers(),
      echoPreviewHandler(),
    );
    renderTwap();
    expect(await screen.findByText('Could not check for a running TWAP. If one is running, the order is refused.')).toBeInTheDocument();
  });

  it('a Delever TWAP on other contracts does not lock the ticket', async () => {
    const deleverOnBtc: RebalanceJob = {
      ...DELEVER_ON_ETH,
      delever: { pct: 0.5, legs: [{ symbol: 'GATE_FUTURE_BTC_USDT', exchange: 'GATE', base: 'BTC', side: 'LONG', before: 2, after: 1 }], boros: [] },
      twap: twapView,
      child: liveChild,
    };
    server.use(rebalanceHandler(makeRebalanceView({ job: deleverOnBtc })), ...baseHandlers(), echoPreviewHandler());
    renderTwap();
    await screen.findByRole('button', { name: 'Start TWAP' });
    expect(screen.queryByText(/A TWAP is/)).toBeNull();
  });

  it('a done twap does not lock', async () => {
    server.use(...twapHandler([twapJob({ status: 'done' })]), ...baseHandlers(), echoPreviewHandler());
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} />);
    expect(await screen.findByRole('button', { name: 'Execute' })).toBeInTheDocument();
    expect(screen.queryByText(/A TWAP is/)).toBeNull();
  });

  it('with twap off an unequal pair close keeps the client split', async () => {
    const deals: DealRequest[] = [];
    const closes: ActionInput[] = [
      { kind: 'close-position', symbol: 'GATE_FUTURE_ETH_USDT', qty: '1' },
      { kind: 'close-position', symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', qty: '2' },
    ];
    const sizedPreview = http.post('/api/preview', async ({ request }) => {
      const { actions } = (await request.json()) as { actions: ActionInput[] };
      return HttpResponse.json(env({ previews: actions.map((a, i) => previewFor(a, { index: i, qty: 'qty' in a ? a.qty : undefined })) }));
    });
    server.use(...baseHandlers(), sizedPreview, dealHandler(deals));
    renderWithClient(<ExecuteControl scope="t" actions={closes} label="Close" holdMs={50} />);

    await hold('Close');
    await waitFor(() => expect(deals).toHaveLength(2));
    expect(deals.map((d) => [d.a.symbol, d.qty, d.execution])).toEqual([
      ['GATE_FUTURE_ETH_USDT', '1', 'taker'],
      ['HYPERLIQUID_FUTURE_ETH_USDC', '2', 'taker'],
    ]);
  });

  it('a split close hands the run of both legs to the form', async () => {
    const deals: DealRequest[] = [];
    const closes: ActionInput[] = [
      { kind: 'close-position', symbol: 'GATE_FUTURE_ETH_USDT', qty: '1' },
      { kind: 'close-position', symbol: 'HYPERLIQUID_FUTURE_ETH_USDC', qty: '2' },
    ];
    const sizedPreview = http.post('/api/preview', async ({ request }) => {
      const { actions } = (await request.json()) as { actions: ActionInput[] };
      return HttpResponse.json(env({ previews: actions.map((a, i) => previewFor(a, { index: i, qty: 'qty' in a ? a.qty : undefined })) }));
    });
    server.use(...baseHandlers(), sizedPreview, dealHandler(deals));
    const onRun = vi.fn();
    renderWithClient(<ExecuteControl scope="t-split" actions={closes} label="Close" holdMs={50} onRun={onRun} />);
    await hold('Close');
    await waitFor(() => expect(onRun).toHaveBeenCalledTimes(1));
    expect(deals).toHaveLength(2);
    expect(onRun).toHaveBeenCalledWith({ kind: 'deal', ids: deals.map((d) => d.id) });
  });
});

const refuse = (calls: DealRequest[], status = 409) =>
  http.post('/api/deals', async ({ request }) => {
    calls.push((await request.json()) as DealRequest);
    return HttpResponse.json({ ok: false, error: { category: 'validation', message: 'no', retryable: false } }, { status });
  });

describe('ExecuteControl hedge ids and send hooks', () => {
  it('a hedge id carries its prefix and a plain control has none', async () => {
    const hedge: DealRequest[] = [];
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), dealHandler(hedge));
    const first = renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} idPrefix="hc-" />);
    await hold();
    await waitFor(() => expect(hedge).toHaveLength(1));
    expect(hedge[0].id).toMatch(/^hc-[0-9a-f-]{36}$/);
    first.unmount();

    const plain: DealRequest[] = [];
    server.use(dealHandler(plain));
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} />);
    await hold();
    await waitFor(() => expect(plain).toHaveLength(1));
    expect(plain[0].id).not.toMatch(/^hc-/);
    expect(plain[0].id).not.toBe(hedge[0].id);
  });

  it('a plain control keeps the same id after a 409', async () => {
    const calls: DealRequest[] = [];
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), refuse(calls));
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} />);
    await hold();
    await waitFor(() => expect(calls).toHaveLength(1));
    await hold();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].id).toBe(calls[0].id);
  });

  it('a hedge control reports a 409 as refused and mints a new id on the next hold', async () => {
    const calls: DealRequest[] = [];
    const onSendFailed = vi.fn();
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), refuse(calls));
    renderWithClient(
      <ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} idPrefix="hc-" onSendFailed={onSendFailed} />,
    );
    await hold();
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledTimes(1));
    expect(onSendFailed.mock.calls[0][0]).toMatchObject({ kind: 'refused', message: 'no' });
    await hold();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].id).not.toBe(calls[0].id);
    expect(calls[1].id).toMatch(/^hc-/);
  });

  it('a 500 is lost: the id stays and resend posts the same id', async () => {
    const calls: DealRequest[] = [];
    const onSendFailed = vi.fn();
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), dealHandler(calls, true));
    renderWithClient(
      <ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} idPrefix="hc-" onSendFailed={onSendFailed} />,
    );
    await hold();
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledTimes(1));
    const failure = onSendFailed.mock.calls[0][0];
    expect(failure.kind).toBe('lost');
    failure.resend();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].id).toBe(calls[0].id);
  });

  it('a dropped connection is lost, not refused', async () => {
    const onSendFailed = vi.fn();
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), http.post('/api/deals', () => HttpResponse.error()));
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} onSendFailed={onSendFailed} />);
    await hold();
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledTimes(1));
    expect(onSendFailed.mock.calls[0][0].kind).toBe('lost');
  });

  it('beforeSend false sends nothing and the next hold still posts', async () => {
    const calls: DealRequest[] = [];
    const beforeSend = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({});
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), dealHandler(calls));
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} idPrefix="hc-" beforeSend={beforeSend} />);
    await hold();
    await waitFor(() => expect(beforeSend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Execute' })).toBeEnabled());
    expect(calls).toHaveLength(0);
    await hold();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(beforeSend).toHaveBeenCalledTimes(2);
  });

  it('the button is off while beforeSend runs', async () => {
    let release: (more: { collateral: string }) => void = () => {};
    const beforeSend = () => new Promise<{ collateral: string }>((resolve) => (release = resolve));
    const calls: DealRequest[] = [];
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), dealHandler(calls));
    renderWithClient(
      <ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} beforeSend={beforeSend} sendingText="Checking" />,
    );
    await hold();
    const btn = await screen.findByRole('button', { name: /Checking/ });
    expect(btn).toBeDisabled();
    release({ collateral: '0.62' });
    await waitFor(() => expect(calls).toHaveLength(1));
  });

  it('beforeSend runs on every hold, and the send after it takes a new id', async () => {
    const calls: DealRequest[] = [];
    const beforeSend = vi.fn().mockResolvedValue({ collateral: '0.62' });
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), dealHandler(calls, true));
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} idPrefix="hc-" beforeSend={beforeSend} />);
    await hold();
    await waitFor(() => expect(calls).toHaveLength(1));
    await hold();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(beforeSend).toHaveBeenCalledTimes(2);
    expect(calls.map((c) => c.collateral)).toEqual(['0.62', '0.62']);
    expect(calls[1].id).not.toBe(calls[0].id);
  });

  it('a lost send names its id, and with onSendFailed no red card opens', async () => {
    const calls: DealRequest[] = [];
    const onSendFailed = vi.fn();
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), dealHandler(calls, true));
    renderWithClient(
      <ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} idPrefix="hc-" hoverCard={false} onSendFailed={onSendFailed} />,
    );
    await hold();
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledTimes(1));
    expect(onSendFailed.mock.calls[0][0]).toMatchObject({ kind: 'lost', id: calls[0].id });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('without onSendFailed a lost send still opens the red card', async () => {
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }), dealHandler([], true));
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} hoverCard={false} />);
    await hold();
    expect(await screen.findByRole('tooltip')).toBeInTheDocument();
  });

  it('working shows a spinner beside the off text and keeps the button off', async () => {
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }));
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} offText="Shorting 0.4 BTC" working />);
    const btn = await screen.findByRole('button', { name: /Shorting 0\.4 BTC/ });
    expect(btn).toBeDisabled();
    expect(btn.querySelector('.animate-spin')).not.toBeNull();
  });

  it('offText turns the button off and is its label', async () => {
    server.use(...baseHandlers(), echoPreviewHandler({ overrides: { qty: '0.4' } }));
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} offText="Not enough cash" />);
    const btn = await screen.findByRole('button', { name: 'Not enough cash' });
    expect(btn).toBeDisabled();
  });

  it('sendingText replaces Executing while a send waits', async () => {
    let answer: () => void = () => {};
    const waiting = new Promise<void>((resolve) => (answer = resolve));
    server.use(
      ...baseHandlers(),
      echoPreviewHandler({ overrides: { qty: '0.4' } }),
      http.post('/api/deals', async () => {
        await waiting;
        return HttpResponse.json(env({ id: 'd1' }), { status: 202 });
      }),
    );
    renderWithClient(<ExecuteControl scope="t" actions={[notionalAction]} label="Execute" holdMs={50} sendingText="Placing hedge" />);
    await hold();
    expect(await screen.findByText(/Placing hedge/)).toBeInTheDocument();
    answer();
  });
});
