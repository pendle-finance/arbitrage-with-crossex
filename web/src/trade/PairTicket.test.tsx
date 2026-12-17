import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OPPORTUNITIES_STORAGE_KEY } from '../lib/storage';
import type {
  ActionInput,
  DealRequest,
  MakerLegPreview,
  PreviewResponse,
  PreviewResult,
  SymbolRule,
  TwapPlanPreview,
} from '../api/types';
import type { TwapInput } from './TwapArea';
import { baseHandlers, BTC_BINANCE, ETH_GATE, makeDealView, previewFor, symbolHandlers, TWAP_OFF } from '../test/fixtures';
import { env, server } from '../test/server';
import { pickOption } from '../test/picker';
import { renderWithClient } from '../test/utils';
import { STRATEGY_STORAGE_KEY } from '../panels/HomeControls';
import { perpKey } from '../panels/assets/assetModel';
import { PairTicket, type PairTicketFixed } from './PairTicket';
import { useTradeFlow, type PairPrefill } from './TradeFlow';
import { readFillCard } from '../test/fillCards';
import { resultColumns, resultRow } from '../test/resultGrid';

const ETH_OKX: SymbolRule = { ...ETH_GATE, symbol: 'OKX_FUTURE_ETH_USDT', exchange: 'OKX' };

const ethSymbolHandlers = () => symbolHandlers([ETH_GATE, ETH_OKX]);

interface VenueRates {
  maker: number;
  taker: number;
}

const TOUCH = { bestBid: 2499, bestAsk: 2501, mid: 2500 };

/**
 * POST /api/preview handler: pushes every request's actions into `calls`;
 * market legs answer with taker fees + a fill estimate, the maker (open-limit
 * POC) leg with maker-only fees + the venue touch (restEstimate).
 */
function planFor(input: TwapInput): TwapPlanPreview {
  const durationSec = input.durationSec ?? 3_600;
  const slices = input.slices ?? 12;
  const intervalSec = Math.round(durationSec / slices);
  return {
    plan: {
      slices,
      sliceQty: '0.033',
      lastQty: '0.037',
      intervalSec,
      durationSec,
      takerAfterSec: Math.floor(intervalSec * 0.8),
    },
    refusal: null,
  };
}

function previewHandler(opts: {
  calls: ActionInput[][];
  rates?: Record<string, VenueRates>;
  touch?: typeof TOUCH;
  makerLeg?: MakerLegPreview;
  twapCalls?: TwapInput[];
  rules?: Record<string, SymbolRule>;
  twapOn?: boolean;
  over?: (p: PreviewResult) => Partial<PreviewResult>;
}) {
  const rates = opts.rates ?? {
    GATE: { maker: 0.0002, taker: 0.0005 },
    OKX: { maker: 0.0002, taker: 0.0005 },
  };
  const touch = opts.touch ?? TOUCH;
  return http.post('/api/preview', async ({ request }) => {
    const { actions, twap } = (await request.json()) as { actions: ActionInput[]; twap?: TwapInput };
    opts.calls.push(actions);
    if (twap) opts.twapCalls?.push(twap);
    const previews = actions.map((a, i): PreviewResult => {
      const venue = a.symbol.split('_')[0];
      const r = rates[venue];
      const feesBase = { makerRate: r.maker, takerRate: r.taker, specialOverride: false, quote: 'USDT' };
      const rule = opts.rules?.[venue];
      // Echo the action's leverage like the real resolver — the ticket's margin
      // line divides estNotional by it.
      const leverage =
        a.kind !== 'close-position' && a.leverage
          ? { requested: a.leverage, max: a.leverage }
          : undefined;
      if (a.kind === 'open-limit') {
        return previewFor(a, {
          index: i,
          type: 'LIMIT',
          tif: 'POC',
          price: a.price || String(touch.mid),
          qty: '0.4',
          estNotional: 1000,
          leverage,
          ...(rule ? { rule } : {}),
          restEstimate: touch,
          fees: { ...feesBase, est: { maker: 1000 * r.maker } },
        });
      }
      return previewFor(a, {
        index: i,
        qty: '0.4',
        estNotional: 1000,
        leverage,
        ...(rule ? { rule } : {}),
        fillEstimate: {
          qty: '0.4',
          avgPrice: 2500.5,
          worstPrice: 2501,
          midPrice: touch.mid,
          slippagePct: 0.02,
          source: 'venue-orderbook',
          confidence: 'high',
          venue,
        },
        fees: { ...feesBase, est: { taker: 1000 * r.taker } },
      });
    });
    return HttpResponse.json(
      env<PreviewResponse>({
        previews: previews.map((p) => ({ ...p, ...opts.over?.(p) })),
        makerLeg: opts.makerLeg ?? { auto: 'a', why: 'book' },
        priceImpact: { whole: 12, sliced: 3, slicedLegs: [3] }, twapDefault: { ...TWAP_OFF, on: opts.twapOn === true },
        twap: planFor(twap ?? {}),
      }),
    );
  });
}

async function pickVenues(longSymbol: string, shortSymbol: string) {
  const user = userEvent.setup();
  await pickOption(user, 'Long venue', longSymbol);
  await pickOption(user, 'Short venue', shortSymbol);
}

/** Fill an already-mounted ticket: ETH via quick-pick, GATE as the LONG venue,
 * OKX as the SHORT venue, $1000/leg. Split from setupTwoVenuePair so the
 * remount-idempotency test can re-fill a SECOND freshly mounted ticket. */
async function fillTwoVenuePair() {
  await userEvent.click(screen.getByRole('button', { name: 'ETH' }));
  await pickVenues('GATE_FUTURE_ETH_USDT', 'OKX_FUTURE_ETH_USDT');
  // The size box now defaults to the BASE coin, so a USD figure has to say so.
  await userEvent.click(within(screen.getByRole('radiogroup', { name: 'Size unit' })).getByRole('radio', { name: 'USDT' }));
  await userEvent.type(screen.getByLabelText('Size per leg (USDT)'), '1000');
}

/** ETH via quick-pick, GATE as the LONG venue, OKX as the SHORT venue, $1000/leg. */
async function setupTwoVenuePair(opts: { sharingOn?: boolean } = {}) {
  renderWithClient(<PairTicket />, opts);
  await fillTwoVenuePair();
}

/** Wait for the initial preview to land (fees become known). */
async function waitForFirstPreview() {
  await screen.findByText('Margin required', undefined, { timeout: 4000 });
}

const foldRow = () => screen.getByRole('button', { name: /Order settings/ });
const summary = () => screen.getByRole('region', { name: 'Summary' });
/** A row of the result table by its label: its cell per leg and its Total cell. */
const gridRow = (label: string) => resultRow(label, summary());
/** Opens the result's "Leg details" fold (collapsed by default) once. */
const openLegDetails = async () => {
  const fold = within(summary()).getByRole('button', { name: /^Leg details/ });
  if (fold.getAttribute('aria-expanded') !== 'true') await userEvent.click(fold);
};
/** The leg table's body rows, inside the opened "Leg details" fold (the second table in the summary). */
const legRows = () => within(within(summary()).getAllByRole('table')[1]!).getAllByRole('row').slice(1);
const openFold = async () => {
  if (foldRow().getAttribute('aria-expanded') !== 'true') await userEvent.click(foldRow());
};
const twapSwitch = () => screen.getByRole('switch', { name: 'TWAP' });
const limitPrice = () => {
  if (foldRow().getAttribute('aria-expanded') !== 'true') fireEvent.click(foldRow());
  return screen.getByLabelText('Limit price');
};
const takerGroup = () => screen.getByRole('radiogroup', { name: 'Taker after' });
const OVER_4M = 'Must be 80% of the interval or less (4m)';

function dealCapture(dealCalls: DealRequest[]) {
  return http.post('/api/deals', async ({ request }) => {
    dealCalls.push((await request.json()) as DealRequest);
    return HttpResponse.json(env({ id: dealCalls.at(-1)!.id }), { status: 202 });
  });
}

async function holdExecute(name: string, count: number, dealCalls: unknown[]) {
  const btn = screen.getByRole('button', { name });
  await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
  fireEvent.pointerDown(btn);
  await waitFor(() => expect(dealCalls).toHaveLength(count), { timeout: 2_000 });
}

/** The book+impact graph fetches a live touch per leg via GET /api/books/:symbol.
 * A default two-sided quote (bid 2499 / ask 2501, mid 2500) for every test; a
 * case wanting a different or missing book overrides it with its own server.use. */
beforeEach(() => {
  server.use(
    http.get('/api/books/:symbol', ({ params }) =>
      HttpResponse.json(env({ symbol: String(params.symbol), bestBid: 2499, bestAsk: 2501, mid: 2500 })),
    ),
  );
});

describe('PairTicket size unit', () => {
  it('sends qty (not notional) when the box is in the base coin', async () => {
    // The two keys are NOT interchangeable: `notional` is a USD figure the
    // engine divides by a reference price, `qty` is already a base quantity.
    // Sending 0.4 as `notional` would open a $0.40 order instead of 0.4 ETH.
    const calls: ActionInput[][] = [];
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls }));
    renderWithClient(<PairTicket />);
    await userEvent.click(await screen.findByRole('button', { name: 'ETH' }));
    await pickVenues('GATE_FUTURE_ETH_USDT', 'OKX_FUTURE_ETH_USDT');

    // Base is the DEFAULT — the label says so without anything being clicked.
    await userEvent.type(screen.getByLabelText('Size per leg (ETH)'), '0.4');
    await userEvent.click(screen.getByRole('radio', { name: /^Taker \+ taker/ }));

    await waitFor(() => expect(calls.at(-1)?.[0]).toMatchObject({ qty: '0.4' }), {
      timeout: 4000,
    });
    for (const action of calls.at(-1)!) {
      expect(action).toMatchObject({ qty: '0.4' });
      // The pin: the USD key must be absent, not merely also-present.
      expect(action).not.toHaveProperty('notional');
    }
  });

  it('shows Size per leg only when it differs from the box, and the lot note only when it rounded', async () => {
    const calls: ActionInput[][] = [];
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls, rules: { GATE: ETH_GATE, OKX: ETH_OKX } }));
    renderWithClient(<PairTicket />);
    await userEvent.click(await screen.findByRole('button', { name: 'ETH' }));
    await pickVenues('GATE_FUTURE_ETH_USDT', 'OKX_FUTURE_ETH_USDT');
    await userEvent.type(screen.getByLabelText('Size per leg (ETH)'), '0.4');
    await waitFor(() => expect(within(summary()).getByRole('row', { name: /^Margin required/ })).toBeInTheDocument(), { timeout: 4000 });
    await openLegDetails();
    await waitFor(() => expect(legRows()).toHaveLength(2), { timeout: 4000 });
    expect(within(summary()).queryByText('Size per leg')).not.toBeInTheDocument();

    await userEvent.type(screen.getByLabelText('Size per leg (ETH)'), '004');
    await waitFor(() => expect(within(summary()).getByText('Size per leg')).toBeInTheDocument(), { timeout: 4000 });
    expect(summary()).toHaveTextContent(`Rounded to Gate lot ${ETH_GATE.lotSize}`);
    expect(summary()).toHaveTextContent('0.4 ETH');

    await userEvent.click(within(screen.getByRole('radiogroup', { name: 'Size unit' })).getByRole('radio', { name: 'USDT' }));
    await waitFor(() => expect(summary()).not.toHaveTextContent(/Rounded to/), { timeout: 4000 });
    expect(within(summary()).getByText('Size per leg')).toBeInTheDocument();
  });
});

describe('PairTicket execution modes', () => {
  it('defaults to "Maker + taker"', async () => {
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls: [] }));
    await setupTwoVenuePair();

    expect(screen.getByRole('radio', { name: /^Maker \+ taker/ })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: /^Taker \+ taker/ })).toHaveAttribute('aria-checked', 'false');
  });

  it('opens on "Maker + taker" even when Opportunities says 2 market orders; "Taker + taker" previews two plain open-market legs', async () => {
    localStorage.setItem(OPPORTUNITIES_STORAGE_KEY, JSON.stringify({ entryMode: 'both-market' }));
    const calls: ActionInput[][] = [];
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls }));
    await setupTwoVenuePair();

    expect(screen.getByRole('radio', { name: /^Maker \+ taker/ })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(screen.getByRole('radio', { name: /^Taker \+ taker/ }));
    expect(screen.getByRole('radio', { name: /^Taker \+ taker/ })).toHaveAttribute('aria-checked', 'true');

    await waitFor(
      () => expect(calls.at(-1)?.[0]).toMatchObject({ kind: 'open-market', notional: '1000' }),
      { timeout: 4000 },
    );
    const actions = calls.at(-1)!;
    expect(actions).toHaveLength(2);
    expect(actions[0]).toMatchObject({
      kind: 'open-market',
      symbol: 'GATE_FUTURE_ETH_USDT',
      side: 'BUY',
      notional: '1000',
    });
    expect(actions[1]).toMatchObject({
      kind: 'open-market',
      symbol: 'OKX_FUTURE_ETH_USDT',
      side: 'SELL',
      notional: '1000',
    });
    // Legacy market mode: no maker-hedge fields, but the legs share a pair group.
    expect(actions[0]).not.toHaveProperty('pairRole');
    expect(actions[1]).not.toHaveProperty('pairRole');
    expect(actions[0]).not.toHaveProperty('makerTimeoutSec');
    expect(actions[0].pairGroupId).toBeTruthy();
    expect(actions[1].pairGroupId).toBe(actions[0].pairGroupId);
  });

  it('Leg details lists both legs with their fill price and no book graph; the maker chip shows only in maker mode', async () => {
    const calls: ActionInput[][] = [];
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls }));
    await setupTwoVenuePair();
    await waitForFirstPreview();

    await userEvent.click(screen.getByRole('radio', { name: /^Taker \+ taker/ }));
    await openLegDetails();
    await waitFor(() => expect(legRows()[0]).toHaveTextContent('2,500.50'));
    expect(legRows()[1]).toHaveTextContent('2,500.50');
    expect(legRows().some((row) => /Maker/.test(row.textContent ?? ''))).toBe(false);
    expect(document.querySelector('[data-price-graph]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Book' })).toBeNull();

    await userEvent.click(screen.getByRole('radio', { name: /^Maker \+ taker/ }));
    await waitFor(() => expect(legRows()[0]).toHaveTextContent(/LONG\s*Gate\s*Maker/));
    expect(legRows()[1]).not.toHaveTextContent('Maker');
  });

  it('leverage is PER LEG at each venue max (never min of the two, no input)', async () => {
    const calls: ActionInput[][] = [];
    // Asymmetric caps: GATE max 10x, OKX max 50x (like HL 5x vs Bybit 20x live).
    server.use(
      ...baseHandlers(),
      ...symbolHandlers([ETH_GATE, ETH_OKX], { GATE_FUTURE_ETH_USDT: 10, OKX_FUTURE_ETH_USDT: 50 }),
      previewHandler({ calls }),
    );
    await setupTwoVenuePair();

    // Each leg runs at its OWN venue max \u2014 never min of the two.
    await waitFor(() => expect(calls.at(-1)?.[0]).toMatchObject({ leverage: 10 }), { timeout: 4000 });
    expect(calls.at(-1)?.[1]).toMatchObject({ symbol: 'OKX_FUTURE_ETH_USDT', leverage: 50 });
    // Shown, not editable: one Leverage row, a cell under each venue's column.
    expect(resultColumns(summary())).toEqual(['Gate LONG', 'OKX SHORT', 'Total']);
    await waitFor(() => expect(gridRow('Leverage')).toEqual(expect.objectContaining({ legs: ['10x', '50x'], total: '' })), { timeout: 4000 });
    expect(document.body).not.toHaveTextContent(/10x Long \/ 50x Short/);
    expect(screen.queryByPlaceholderText(/venue max/)).not.toBeInTheDocument();
    // Total initial margin the pair posts: 1000/10 + 1000/50 = $120, against
    // the $4,200 free (whole dollars over $100); it can fund, so not red.
    await waitFor(() => expect(gridRow('Margin required').total).toBe('$120'), { timeout: 4000 });
    expect(gridRow('Margin required').legs).toEqual(['$100', '$20.00']);
    expect(gridRow('Available').total).toBe('$4,200→$4,072');
    expect(gridRow('Margin required').row.querySelector('.text-guava')).toBeNull();
    expect(screen.queryByText(/Not enough margin/)).not.toBeInTheDocument();
  });

  describe('a thin book', () => {
    const thin = (violations: PreviewResult['violations'] = []) => (p: PreviewResult): Partial<PreviewResult> =>
      p.fillEstimate ? { fillEstimate: { ...p.fillEstimate, partialDepth: true }, violations } : {};
    const THIN = 'OKX: thin book — the estimate past the book is a guess';

    it('is said with the leg details closed, and not with TWAP on', async () => {
      server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls: [], over: thin() }));
      await setupTwoVenuePair();
      expect(await screen.findByText(THIN, undefined, { timeout: 4000 })).toBeInTheDocument();
      expect(within(summary()).getByRole('button', { name: /^Leg details/ })).toHaveAttribute('aria-expanded', 'false');
      await userEvent.click(twapSwitch());
      await waitFor(() => expect(screen.queryByText(THIN)).toBeNull());
    });

    it('gives way to the refusal on the same leg', async () => {
      const refusal = { code: 'exceeds-book-depth', message: 'OKX has too little depth for this size' } as unknown as PreviewResult['violations'][number];
      server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls: [], over: thin([refusal]) }));
      await setupTwoVenuePair();
      expect((await screen.findAllByText(/OKX has too little depth for this size/, undefined, { timeout: 4000 })).length).toBeGreaterThan(0);
      expect(screen.queryByText(THIN)).toBeNull();
    });
  });

  it('another coin with no venue yet does not show the last coin price', async () => {
    server.use(...baseHandlers(), ...symbolHandlers([ETH_GATE, ETH_OKX, BTC_BINANCE]), previewHandler({ calls: [] }));
    renderWithClient(<PairTicket />);
    await userEvent.click(await screen.findByRole('button', { name: 'ETH' }));
    await pickOption(userEvent.setup(), 'Long venue', 'GATE_FUTURE_ETH_USDT');
    expect(await screen.findByText('ETH $2,500.00')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'BTC' }));
    expect(screen.queryByText(/^(BTC|ETH) \$/)).toBeNull();
  });

  it('while a new quote loads, the margin keeps the last figure and the grid dims, but Execute waits for the new quote', async () => {
    let hold = false;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls: [] }));
    // Prepended, so it runs first: while `hold` is set it parks the request, then falls through.
    server.use(
      http.post('/api/preview', async () => {
        if (hold) await gate;
      }),
    );
    await setupTwoVenuePair();
    await waitFor(() => expect(gridRow('Margin required').total).toMatch(/^\$/), { timeout: 4000 });
    const exec = screen.getByRole('button', { name: 'Execute pair' });
    await waitFor(() => expect(exec).toBeEnabled(), { timeout: 4000 });
    const held = gridRow('Margin required').total;
    const grid = within(summary()).getAllByRole('table')[0]!;
    expect(grid).not.toHaveClass('opacity-60');

    hold = true;
    await userEvent.type(screen.getByLabelText('Size per leg (USDT)'), '0');
    await waitFor(() => expect(within(summary()).getAllByRole('table')[0]).toHaveClass('opacity-60'), { timeout: 4000 });
    expect(gridRow('Margin required').total).toBe(held);
    expect(screen.getByRole('button', { name: 'Execute pair' })).toBeDisabled();

    hold = false;
    release();
    await waitFor(() => expect(within(summary()).getAllByRole('table')[0]).not.toHaveClass('opacity-60'), { timeout: 4000 });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Execute pair' })).toBeEnabled(), { timeout: 4000 });
  });

  it('with data sharing on, the Execute pair hold records what the ticket showed and the deal names the press', async () => {
    const calls: ActionInput[][] = [];
    const events: Array<Record<string, unknown>> = [];
    const sends: Array<string | null> = [];
    const deals: DealRequest[] = [];
    server.use(
      ...baseHandlers(),
      ...ethSymbolHandlers(),
      previewHandler({ calls }),
      http.post('/api/sharing/events', async ({ request }) => {
        events.push((await request.json()) as Record<string, unknown>);
        return new HttpResponse(null, { status: 204 });
      }),
      http.post('/api/deals', async ({ request }) => {
        sends.push(request.headers.get('x-sharing-submit'));
        deals.push((await request.json()) as DealRequest);
        return HttpResponse.json(env({ id: deals.at(-1)!.id }), { status: 202 });
      }),
    );
    await setupTwoVenuePair({ sharingOn: true });
    await waitForFirstPreview();
    await holdExecute('Execute pair', 1, sends);
    await waitFor(() => expect(events).toHaveLength(1));
    const event = events[0] as { id: string; legs: Array<Record<string, unknown>>; shown: Array<{ key: string }>; options: Array<{ key: string; value: unknown }> };
    expect(event).toMatchObject({ type: 'submit', action: 'open', button: 'pair-ticket', coin: 'ETH' });
    expect(event.legs).toHaveLength(2);
    expect(event.legs[0]).toMatchObject({ kind: 'perp', positionSide: 'long', orderSide: 'buy', reduceOnly: false });
    expect((event as unknown as { pressedAt: string }).pressedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(event.shown.map((r) => r.key)).toEqual(
      expect.arrayContaining(['sizeUsd', 'feesUsd', 'slippageBp', 'marginRequired', 'leverageLong', 'costFeeUsd', 'costSlipUsd', 'costTotalUsd', 'makerSavingUsd']),
    );
    expect(event.options).toContainEqual({ key: 'execution', value: deals[0]!.execution });
    expect(sends).toEqual([event.id]);
  });

  it('with data sharing off, the Execute pair hold records nothing and sends no press header', async () => {
    const calls: ActionInput[][] = [];
    const events: unknown[] = [];
    const sends: Array<string | null> = [];
    server.use(
      ...baseHandlers(),
      ...ethSymbolHandlers(),
      previewHandler({ calls }),
      http.post('/api/sharing/events', async ({ request }) => {
        events.push(await request.json());
        return new HttpResponse(null, { status: 204 });
      }),
      http.post('/api/deals', async ({ request }) => {
        sends.push(request.headers.get('x-sharing-submit'));
        return HttpResponse.json(env({ id: ((await request.json()) as DealRequest).id }), { status: 202 });
      }),
    );
    await setupTwoVenuePair();
    await waitForFirstPreview();
    await holdExecute('Execute pair', 1, sends);
    expect(sends).toEqual([null]);
    expect(events).toEqual([]);
  });

  it('holding Execute pair in maker mode POSTs a touch-pegged maker deal (while tracking)', async () => {
    const calls: ActionInput[][] = [];
    const dealCalls: DealRequest[] = [];
    server.use(
      ...baseHandlers(),
      ...ethSymbolHandlers(),
      previewHandler({ calls }),
      http.post('/api/deals', async ({ request }) => {
        dealCalls.push((await request.json()) as DealRequest);
        return HttpResponse.json(env({ id: dealCalls[0].id }), { status: 202 });
      }),
    );
    await setupTwoVenuePair();
    await waitForFirstPreview();
    await userEvent.click(screen.getByRole('radio', { name: /^Maker \+ taker/ }));
    await waitFor(() => expect(limitPrice()).toHaveValue('2,499.00'), { timeout: 4000 });

    await holdExecute('Execute pair', 1, dealCalls);

    expect(dealCalls[0]).toMatchObject({
      execution: 'maker',
      pricePolicy: 'touch',
      price: '2499',
      timeoutSec: 300,
      repegBehindBp: 5,
      makerLeg: 'a',
      a: { side: 'BUY' },
      b: { side: 'SELL' },
    });
  });

  it('maker mode builds [maker POC, hedge market] positionally and auto-fills the price from the touch', async () => {
    const calls: ActionInput[][] = [];
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls }));
    await setupTwoVenuePair();
    await waitForFirstPreview();

    await userEvent.click(screen.getByRole('radio', { name: /^Maker \+ taker/ }));

    await waitFor(() => expect(limitPrice()).toBeInTheDocument(), { timeout: 4000 });
    const priceInput = limitPrice();
    await waitFor(() => expect(priceInput).toHaveValue('2,499.00'), { timeout: 4000 });

    await waitFor(
      () => {
        const pair = calls.find((c) => {
          const a = c[0];
          return a?.kind === 'open-limit' && a.price === '2499';
        });
        expect(pair).toBeDefined();
      },
      { timeout: 4000 },
    );
    const pair = calls.find((c) => {
      const a = c[0];
      return a?.kind === 'open-limit' && a.price === '2499';
    })!;
    // Positional order stays [LONG leg, SHORT leg] even though roles are attached.
    expect(pair[0]).toMatchObject({
      kind: 'open-limit',
      symbol: 'GATE_FUTURE_ETH_USDT',
      side: 'BUY',
      tif: 'POC',
      pairRole: 'maker',
      makerTimeoutSec: 300,
      notional: '1000',
      price: '2499',
    });
    expect(pair[1]).toMatchObject({
      kind: 'open-market',
      symbol: 'OKX_FUTURE_ETH_USDT',
      side: 'SELL',
      pairRole: 'hedge',
      notional: '1000',
    });
    expect(pair[1].pairGroupId).toBe(pair[0].pairGroupId);
  });

  it('rests the maker on the leg the preview picks on Auto', async () => {
    const calls: ActionInput[][] = [];
    server.use(
      ...baseHandlers(),
      ...ethSymbolHandlers(),
      previewHandler({ calls, makerLeg: { auto: 'b', why: 'fees' } }),
    );
    await setupTwoVenuePair();
    await waitForFirstPreview();

    await userEvent.click(screen.getByRole('radio', { name: /^Maker \+ taker/ }));
    await waitFor(() => expect(foldRow()).toHaveTextContent('OKX maker'), { timeout: 4000 });

    await waitFor(
      () => {
        const c = calls.at(-1)!;
        expect(c[0]).toMatchObject({
          kind: 'open-market',
          symbol: 'GATE_FUTURE_ETH_USDT',
          side: 'BUY',
          pairRole: 'hedge',
        });
        expect(c[1]).toMatchObject({
          kind: 'open-limit',
          symbol: 'OKX_FUTURE_ETH_USDT',
          side: 'SELL',
          tif: 'POC',
          pairRole: 'maker',
        });
      },
      { timeout: 4000 },
    );
  });

  it('an Auto price from an off-step mid goes out on the maker venue step, so no rounding warning shows', async () => {
    const calls: ActionInput[][] = [];
    server.use(
      ...baseHandlers(),
      ...ethSymbolHandlers(),
      previewHandler({
        calls,
        makerLeg: { auto: 'b', why: 'book' },
        touch: { bestBid: 2499.99, bestAsk: 2500.02, mid: 2500.005 },
      }),
    );
    await setupTwoVenuePair();
    await waitForFirstPreview();

    await userEvent.click(screen.getByRole('radio', { name: /^Maker \+ taker/ }));
    await waitFor(() => expect(foldRow()).toHaveTextContent('OKX maker'), { timeout: 4000 });
    await waitFor(
      () => {
        const sent = calls.flat().filter((a) => a.kind === 'open-limit' && a.price);
        expect(sent.length).toBeGreaterThan(0);
      },
      { timeout: 4000 },
    );

    const prices = calls.flat().flatMap((a) => (a.kind === 'open-limit' && a.price ? [a.price] : []));
    expect(prices).not.toContain('2500.005');
    for (const price of prices) expect(Number((Number(price) * 100).toFixed(6)) % 1).toBe(0);
  });

  it('picking a timeout sends makerTimeoutSec on the maker leg', async () => {
    const calls: ActionInput[][] = [];
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls }));
    await setupTwoVenuePair();
    await waitForFirstPreview();

    await userEvent.click(screen.getByRole('radio', { name: /^Maker \+ taker/ }));
    await openFold();
    await userEvent.click(within(takerGroup()).getByRole('radio', { name: '10m' }));
    expect(within(takerGroup()).getByRole('radio', { name: '10m' })).toHaveAttribute('aria-checked', 'true');

    await waitFor(
      () => {
        const hit = calls.find((c) =>
          c.some((a) => a.kind === 'open-limit' && a.makerTimeoutSec === 600),
        );
        expect(hit).toBeDefined();
      },
      { timeout: 4000 },
    );
  });

  it('typing a price pins it against new touches; "track book" resumes tracking', async () => {
    const calls: ActionInput[][] = [];
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls }));
    await setupTwoVenuePair();
    await waitForFirstPreview();

    await userEvent.click(screen.getByRole('radio', { name: /^Maker \+ taker/ }));
    await waitFor(() => expect(limitPrice()).toBeInTheDocument(), { timeout: 4000 });
    const priceInput = limitPrice();
    await waitFor(() => expect(priceInput).toHaveValue('2,499.00'), { timeout: 4000 });
    expect(screen.queryByRole('button', { name: 'Use the book price again' })).toBeNull();

    await userEvent.clear(priceInput);
    await userEvent.type(priceInput, '2450');
    expect(screen.getByRole('button', { name: 'Use the book price again' })).toBeInTheDocument();

    // Another preview cycle completes for the typed price (its response still
    // reports the touch at 2499/2501) — the pinned input must NOT be overwritten.
    await waitFor(
      () => {
        expect(
          calls.some((c) => {
            const a = c[0];
            return a?.kind === 'open-limit' && a.price === '2450';
          }),
        ).toBe(true);
      },
      { timeout: 4000 },
    );
    expect(priceInput).toHaveValue('2450');

    // Un-pinning resumes tracking: the input snaps back to the book offset.
    await userEvent.click(screen.getByRole('button', { name: 'Use the book price again' }));
    await waitFor(() => expect(priceInput).toHaveValue('2,499.00'), { timeout: 4000 });
  });

  it('a typed price does not follow the trader to another coin: the new coin tracks its own book', async () => {
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls: [] }));
    await setupTwoVenuePair();
    await waitForFirstPreview();

    await userEvent.click(screen.getByRole('radio', { name: /^Maker \+ taker/ }));
    await waitFor(() => expect(limitPrice()).toHaveValue('2,499.00'), { timeout: 4000 });
    await userEvent.clear(limitPrice());
    await userEvent.type(limitPrice(), '2450');
    expect(screen.getByRole('button', { name: 'Use the book price again' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'BTC' }));
    await fillTwoVenuePair();

    await waitFor(() => expect(limitPrice()).toHaveValue('2,499.00'), { timeout: 4000 });
    expect(screen.queryByRole('button', { name: 'Use the book price again' })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Lost-response idempotency across a REAL remount
// ---------------------------------------------------------------------------

describe('PairTicket idempotency across remount', () => {
  beforeEach(() => {
    // These cases drive the maker-hedge path, so start the ticket on it.
    localStorage.setItem(OPPORTUNITIES_STORAGE_KEY, JSON.stringify({ entryMode: 'maker-hedge' }));
  });
  // Regression for the real-component gap the previous fix missed: its tests
  // exercised ExecuteControl with hand-supplied STABLE intentKeys, but the
  // actual PairTicket put pairGroupId — a fresh uuid every mount — INTO its
  // intentKey. So on the pre-fix code this test FAILS: after the unmount the
  // recomputed key never matches the persisted intent, readPendingBasket
  // returns null, a fresh uuid is minted, and the two POSTs carry DIFFERENT
  // ids — which on the live server means a second full delta-neutral pair
  // (2x notional on both venues). Post-fix the key is mount-stable (the group
  // id stays only in the actions) and the same id is resent for the server to
  // dedupe.
  it('resends the SAME deal id after a lost response, full unmount, and remount with the same inputs', async () => {
    const calls: ActionInput[][] = [];
    const dealCalls: DealRequest[] = [];
    server.use(
      ...baseHandlers(),
      ...ethSymbolHandlers(),
      previewHandler({ calls }),
      // Every POST "loses" its response (the server may or may not have created
      // the deal — only resending the same id makes the retry safe either way).
      http.post('/api/deals', async ({ request }) => {
        dealCalls.push((await request.json()) as DealRequest);
        return HttpResponse.json(
          { ok: false, error: { category: 'network', message: 'socket hang up', retryable: true } },
          { status: 500 },
        );
      }),
    );

    // First mount: fill the ticket and confirm — the response is lost.
    const first = renderWithClient(<PairTicket />);
    await fillTwoVenuePair();
    await waitFor(() => expect(limitPrice()).toHaveValue('2,499.00'), { timeout: 4000 });
    const btn1 = screen.getByRole('button', { name: 'Execute pair' });
    await waitFor(() => expect(btn1).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn1); // hold-to-confirm (default 800ms)
    await waitFor(() => expect(dealCalls).toHaveLength(1), { timeout: 2_000 });

    // Full unmount + fresh mount (what the Single/Pair toggle and a reload do),
    // then rebuild the EXACT same intent by hand.
    first.unmount();
    renderWithClient(<PairTicket />);
    await fillTwoVenuePair();
    await waitFor(() => expect(limitPrice()).toHaveValue('2,499.00'), { timeout: 4000 });
    const btn2 = screen.getByRole('button', { name: 'Execute pair' });
    await waitFor(() => expect(btn2).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn2);
    await waitFor(() => expect(dealCalls).toHaveLength(2), { timeout: 2_000 });

    // Same intent → the persisted id is recovered and resent; the server
    // dedupes it into the ORIGINAL deal instead of opening a second pair.
    expect(dealCalls[1].id).toBe(dealCalls[0].id);
  });

  it('asks for no more previews once the run shows', async () => {
    const dealCalls: DealRequest[] = [];
    const calls: ActionInput[][] = [];
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls }), dealCapture(dealCalls));
    renderWithClient(<PairTicket />);
    await fillTwoVenuePair();
    await waitFor(() => expect(limitPrice()).toHaveValue('2,499.00'), { timeout: 4000 });
    await holdExecute('Execute pair', 1, dealCalls);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Execute pair' })).toBeNull());
    const before = calls.length;
    await new Promise((resolve) => setTimeout(resolve, 5_600));
    expect(calls).toHaveLength(before);
  }, 20_000);

  it('mints a NEW deal id when the size UNIT changes — the same digits are a different order', async () => {
    /**
     * The mirror of the test above, and the more dangerous direction.
     *
     * `sizeUnit` decides whether the box's digits go on the wire as `qty`
     * (coins) or `notional` (USD), and the toggle deliberately keeps the
     * figure. With the unit missing from `intentKey`, a lost-response confirm
     * followed by USDT→ETH produced a byte-identical key: the persisted id was
     * resent, the server deduped it, and the user was shown "2000 ETH" while
     * the original $2000 order stood — displayed size ≠ executed size, by the
     * coin price.
     */
    const dealCalls: DealRequest[] = [];
    server.use(
      ...baseHandlers(),
      ...ethSymbolHandlers(),
      previewHandler({ calls: [] }),
      http.post('/api/deals', async ({ request }) => {
        dealCalls.push((await request.json()) as DealRequest);
        return HttpResponse.json(
          { ok: false, error: { category: 'network', message: 'socket hang up', retryable: true } },
          { status: 500 },
        );
      }),
    );

    renderWithClient(<PairTicket />);
    await fillTwoVenuePair(); // leaves the box in USDT at 1000
    await waitFor(() => expect(limitPrice()).toHaveValue('2,499.00'), { timeout: 4000 });
    const btn = screen.getByRole('button', { name: 'Execute pair' });
    await waitFor(() => expect(btn).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn);
    await waitFor(() => expect(dealCalls).toHaveLength(1), { timeout: 2_000 });

    // Same digits, different unit — the toggle keeps "1000" in the box.
    await userEvent.click(
      within(screen.getByRole('radiogroup', { name: 'Size unit' })).getByRole('radio', { name: 'ETH' }),
    );
    expect(screen.getByLabelText('Size per leg (ETH)')).toHaveValue('1000');

    const btn2 = screen.getByRole('button', { name: 'Execute pair' });
    await waitFor(() => expect(btn2).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(btn2);
    await waitFor(() => expect(dealCalls).toHaveLength(2), { timeout: 2_000 });

    // A different order ⇒ a different id, so the server cannot dedupe it into
    // the dollar-denominated one.
    expect(dealCalls[1].id).not.toBe(dealCalls[0].id);
  });
});

// ---------------------------------------------------------------------------
// Strategy-box prefill ("Open the perp legs" cue)
// ---------------------------------------------------------------------------

function PrefillHarness({ prefills }: { prefills: Array<Omit<PairPrefill, 'nonce'>> }) {
  const flow = useTradeFlow();
  return (
    <>
      {prefills.map((p, i) => (
        <button key={i} type="button" onClick={() => flow.prefillPair(p)}>
          fire-{i}
        </button>
      ))}
      <PairTicket />
    </>
  );
}

describe('PairTicket prefill', () => {
  beforeEach(() => {
    // These cases drive the maker-hedge path, so start the ticket on it.
    localStorage.setItem(OPPORTUNITIES_STORAGE_KEY, JSON.stringify({ entryMode: 'maker-hedge' }));
  });
  it('lands base, venue symbols, and a rounded notional from a pairPrefill', async () => {
    const calls: ActionInput[][] = [];
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls }));
    renderWithClient(
      <PrefillHarness
        prefills={[{ base: 'ETH', longVenue: 'OKX', shortVenue: 'GATE', notionalUsd: 1234.6 }]}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'fire-0' }));

    await waitFor(() => expect(screen.getByLabelText('Size per leg (USDT)')).toHaveValue('1235'));
    // Symbols resolved by venue → the preview fires with the mapped legs, in
    // the ticket's default Limit + hedge shape (equal fees → the long leg
    // rests as the maker, the short leg hedges at market).
    await waitFor(
      () => expect(calls.at(-1)?.[0]).toMatchObject({ notional: '1235', kind: 'open-limit' }),
      { timeout: 4000 },
    );
    const actions = calls.at(-1)!;
    expect(actions[0]).toMatchObject({
      kind: 'open-limit',
      symbol: 'OKX_FUTURE_ETH_USDT',
      side: 'BUY',
      pairRole: 'maker',
    });
    expect(actions[1]).toMatchObject({
      kind: 'open-market',
      symbol: 'GATE_FUTURE_ETH_USDT',
      side: 'SELL',
      pairRole: 'hedge',
    });
  });

  it('leaves a leg unselected when its venue has no CrossEx symbol (no preview fires)', async () => {
    const calls: ActionInput[][] = [];
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls }));
    renderWithClient(
      <PrefillHarness
        prefills={[{ base: 'ETH', longVenue: 'BINANCE', shortVenue: 'GATE', notionalUsd: 500 }]}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'fire-0' }));
    await waitFor(() => expect(screen.getByLabelText('Size per leg (USDT)')).toHaveValue('500'));
    // The LONG leg stays unselected (BINANCE lists no ETH rule here) — with
    // only one symbol no preview can fire.
    await new Promise((r) => setTimeout(r, 250));
    expect(calls).toHaveLength(0);
  });

  it('arms the execution mode when the prefill carries one, price left tracking', async () => {
    const calls: ActionInput[][] = [];
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls }));
    renderWithClient(
      <PrefillHarness
        prefills={[
          { base: 'ETH', longVenue: 'OKX', shortVenue: 'GATE', notionalUsd: 1000, mode: 'maker' },
        ]}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'fire-0' }));

    await waitFor(() =>
      expect(screen.getByRole('radio', { name: /^Maker \+ taker/ })).toHaveAttribute('aria-checked', 'true'),
    );
    expect(screen.getByRole('radio', { name: /^Taker \+ taker/ })).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByRole('button', { name: 'Use the book price again' })).toBeNull();
    await waitFor(() => expect(screen.getByLabelText('Size per leg (USDT)')).toHaveValue('1000'));
  });

  it('leaves the current mode untouched when the prefill carries none', async () => {
    const calls: ActionInput[][] = [];
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls }));
    renderWithClient(
      <PrefillHarness
        prefills={[{ base: 'ETH', longVenue: 'OKX', shortVenue: 'GATE', notionalUsd: 1000 }]}
      />,
    );

    await userEvent.click(screen.getByRole('radio', { name: /^Maker \+ taker/ }));
    await userEvent.click(screen.getByRole('button', { name: 'fire-0' }));

    await waitFor(() => expect(screen.getByLabelText('Size per leg (USDT)')).toHaveValue('1000'));
    expect(screen.getByRole('radio', { name: /^Maker \+ taker/ })).toHaveAttribute('aria-checked', 'true');
  });
});

describe('PairTicket prefill — stale symbol-rules cache', () => {
  it("never resolves venues against the PREVIOUS base's keepPreviousData rows", async () => {
    const calls: ActionInput[][] = [];
    const BTC_OKX: SymbolRule = { ...BTC_BINANCE, symbol: 'OKX_FUTURE_BTC_USDT', exchange: 'OKX' };
    const ALL = [BTC_BINANCE, BTC_OKX, ETH_GATE, ETH_OKX];
    server.use(
      ...baseHandlers(),
      ...symbolHandlers(ALL), // provides /api/symbols/:symbol details
      previewHandler({ calls }),
      // Base-filtered list; ETH loads SLOWLY so the keepPreviousData window
      // (BTC rows served while ETH is in flight) is deterministically open.
      http.get('/api/symbols', async ({ request }) => {
        const base = new URL(request.url).searchParams.get('base');
        if (base === 'ETH') await new Promise((r) => setTimeout(r, 200));
        return HttpResponse.json(env(ALL.filter((r) => r.base === base)));
      }),
    );
    renderWithClient(
      <PrefillHarness
        prefills={[
          // Arm the cache with BTC rules first (one-sided: no preview fires).
          { base: 'BTC', longVenue: 'OKX', shortVenue: null, notionalUsd: 400 },
          { base: 'ETH', longVenue: 'OKX', shortVenue: 'GATE', notionalUsd: 1000 },
        ]}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'fire-0' }));
    await waitFor(() => expect(screen.getByLabelText('Size per leg (USDT)')).toHaveValue('400'));

    await userEvent.click(screen.getByRole('button', { name: 'fire-1' }));
    // The ETH pair must eventually arm with ETH symbols…
    await waitFor(() => expect(calls.at(-1)?.[0]).toMatchObject({ symbol: 'OKX_FUTURE_ETH_USDT' }), {
      timeout: 4000,
    });
    expect(calls.at(-1)?.[1]).toMatchObject({ symbol: 'GATE_FUTURE_ETH_USDT' });
    // …and no BTC symbol may ever have leaked into any preview/execution.
    const allSymbols = calls.flat().map((a) => a.symbol);
    expect(allSymbols.filter((sym) => sym.includes('BTC'))).toHaveLength(0);
  });
});

describe('notional validation', () => {
  // Reported live: someone pasted a spreadsheet-formatted "7,668.31" and the
  // ticket went silently dead — Number() gives NaN, so the actions were nulled
  // and Execute just never armed, with nothing on screen saying why.
  it('says what is wrong when a formatted number is pasted', async () => {
    renderWithClient(<PairTicket />);
    await userEvent.click(await screen.findByRole('button', { name: 'ETH' }));

    // No unit chosen, so the box is in the base coin — the comma check is the
    // same either way.
    const notional = screen.getByLabelText('Size per leg (ETH)');
    await userEvent.type(notional, '7,668.31');

    const err = await screen.findByRole('alert');
    expect(err).toHaveTextContent('Remove the commas — type 7668.31');
    expect(notional).toHaveAttribute('aria-invalid', 'true');
  });

  it('clears once the value is usable', async () => {
    renderWithClient(<PairTicket />);
    await userEvent.click(await screen.findByRole('button', { name: 'ETH' }));

    const notional = screen.getByLabelText('Size per leg (ETH)');
    await userEvent.type(notional, '7,668.31');
    expect(await screen.findByRole('alert')).toBeInTheDocument();

    await userEvent.clear(notional);
    await userEvent.type(notional, '7668.31');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(notional).not.toHaveAttribute('aria-invalid');
  });
});

describe('PairTicket — the size unit follows the coin', () => {
  it('defaults ETH to the coin and HYPE to dollars, and re-follows after a prefill', async () => {
    /**
     * The unit is half of a hedge, not a preference: ETH/BTC are coin-margined
     * on Boros so the perp is sized in the coin, every other coin is
     * USDT-collateral so both legs share the dollar figure.
     *
     * The regression this pins: a prefill PINS the unit (it puts one number in
     * the box and names its unit). The rail's ticket is never remounted, so a
     * pin that outlived its prefill left every LATER manual coin change stuck
     * on the previous coin's unit — a HYPE pair sized in "ETH".
     */
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls: [] }));
    renderWithClient(
      <PrefillHarness
        prefills={[{ base: 'ETH', longVenue: 'OKX', shortVenue: 'GATE', notionalUsd: 1234.6 }]}
      />,
    );

    // The prefill carries no base quantity, so it honestly falls back to USD
    // and pins that — the box must NOT be relabelled ETH under its own figure.
    await userEvent.click(screen.getByRole('button', { name: 'fire-0' }));
    await waitFor(() => expect(screen.getByLabelText('Size per leg (USDT)')).toHaveValue('1235'));

    // Now the user picks a DIFFERENT coin by hand. The pin belonged to the
    // prefill and must not survive it — HYPE is USDT-collateral on Boros, so
    // dollars is right here and stays right.
    await userEvent.click(screen.getByRole('button', { name: 'HYPE' }));
    await waitFor(() => expect(screen.getByLabelText('Size per leg (USDT)')).toBeInTheDocument());

    // And back to a coin-margined one: the box must follow to ETH, which is
    // what the stuck pin prevented.
    await userEvent.click(screen.getByRole('button', { name: 'ETH' }));
    await waitFor(() => expect(screen.getByLabelText('Size per leg (ETH)')).toBeInTheDocument());
  });

  it('clears the size when the coin changes — a USD figure is never relabelled as coins', async () => {
    /**
     * Releasing the unit pin without clearing the number turns "2000" typed as
     * DOLLARS for HYPE into 2000 ETH the moment ETH is picked — and `sizeField`
     * flips the wire key from `notional` to `qty`, mis-sizing the order by a
     * factor of the coin price.
     */
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls: [] }));
    renderWithClient(<PairTicket />);

    await userEvent.click(screen.getByRole('button', { name: 'HYPE' }));
    const usdBox = await screen.findByLabelText('Size per leg (USDT)');
    await userEvent.type(usdBox, '2000');
    expect(usdBox).toHaveValue('2000');

    await userEvent.click(screen.getByRole('button', { name: 'ETH' }));
    // The unit follows the new coin — and the old coin's figure does not.
    const ethBox = await screen.findByLabelText('Size per leg (ETH)');
    expect(ethBox).toHaveValue('');
  });
});

describe('PairTicket layout C', () => {
  beforeEach(() => {
    localStorage.setItem(OPPORTUNITIES_STORAGE_KEY, JSON.stringify({ entryMode: 'maker-hedge' }));
  });

  async function ready(opts: { twapCalls?: TwapInput[]; dealCalls?: DealRequest[] } = {}) {
    server.use(
      ...baseHandlers(),
      ...ethSymbolHandlers(),
      previewHandler({ calls: [], twapCalls: opts.twapCalls }),
      dealCapture(opts.dealCalls ?? []),
    );
    await setupTwoVenuePair();
    await waitForFirstPreview();
  }

  async function twapOn() {
    await userEvent.click(twapSwitch());
    await waitFor(() => expect(foldRow()).toHaveTextContent('taker 4m'), { timeout: 4000 });
  }

  it('no TWAP switch when the caller turns TWAP off', async () => {
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls: [] }));
    renderWithClient(<PairTicket allowTwap={false} />);
    await fillTwoVenuePair();
    expect(screen.getByRole('radio', { name: /^Maker \+ taker/ })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('switch', { name: 'TWAP' })).toBeNull();
  });

  it('Orders group runs TWAP, then Order settings with the limit price inside', async () => {
    await ready();
    const before = (a: HTMLElement, b: HTMLElement) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    await waitFor(() => expect(limitPrice()).toBeInTheDocument(), { timeout: 4000 });
    expect(before(twapSwitch(), foldRow())).toBe(true);
    expect(before(foldRow(), limitPrice())).toBe(true);
  });

  it('estimate card reads total only with twap on', async () => {
    await ready();
    expect(screen.queryByText('Totals for the whole TWAP.')).toBeNull();
    await twapOn();
    expect(await within(summary()).findByText('Totals for the whole TWAP.')).toBeInTheDocument();
  });

  it('never says it cannot send as one deal on a twap ticket', async () => {
    await ready();
    await twapOn();
    expect(screen.queryByText("Can't send as one deal. Send each leg on its own.")).toBeNull();
  });

  it('order type labels', async () => {
    await ready();
    expect(screen.getByRole('radio', { name: /^Maker \+ taker/ })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /^Taker \+ taker/ })).toBeInTheDocument();
    expect(screen.queryByText('2 market orders')).toBeNull();
    expect(screen.queryByText('Limit + hedge')).toBeNull();
    expect(screen.queryByText('Market')).toBeNull();
    expect(screen.queryByText(/Perp entry/)).toBeNull();
  });

  it('each order choice shows its fee and time, and the How to fill hover explains both', async () => {
    const user = userEvent.setup();
    await ready();
    const orders = screen.getByRole('radiogroup', { name: 'How to fill' });
    // $0.30 apart is under the $0.50 that counts: no Cheaper chip.
    expect(within(orders).getAllByRole('radio').map(readFillCard)).toEqual([
      { title: 'Maker + taker', cheaper: false, cost: '$0.90', time: 'about 5 min' },
      { title: 'Taker + taker', cheaper: false, cost: '$1.20', time: 'about 2s' },
    ]);
    expect(within(orders).queryByText('Cheaper')).toBeNull();
    const trigger = screen.getByRole('button', { name: 'How to fill' });
    await user.hover(trigger);
    const card = await screen.findByRole('tooltip');
    expect(card).toHaveTextContent('One leg rests as a post-only limit order at the maker fee.');
    expect(card).toHaveTextContent('Both legs fill at market at once, at the taker fee.');
  });

  it('maker labels renamed', async () => {
    await ready();
    expect(limitPrice()).toBeInTheDocument();
    await openFold();
    expect(takerGroup()).toBeInTheDocument();
    expect(screen.queryByText('Maker price')).toBeNull();
    expect(screen.queryByText('Convert to taker after')).toBeNull();
  });

  it('order settings fold row', async () => {
    await ready();
    await userEvent.click(twapSwitch());
    await waitFor(() => expect(foldRow()).toHaveTextContent('Gate maker · taker 4m · re-peg 0.05%'), { timeout: 4000 });
  });

  it('fold opens three controls', async () => {
    await ready();
    expect(screen.queryByRole('radiogroup', { name: 'Taker after' })).toBeNull();
    await openFold();
    expect(screen.getByRole('radiogroup', { name: 'Maker leg' })).toBeInTheDocument();
    expect(takerGroup()).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'Re-peg if behind' })).toBeInTheDocument();
  });

  it('maker leg auto chip', async () => {
    await ready();
    await openFold();
    const group = screen.getByRole('radiogroup', { name: 'Maker leg' });
    expect(within(group).getByRole('radio', { name: 'Gate Long' })).toHaveAttribute('aria-checked', 'true');
    expect(within(group).getByRole('radio', { name: 'OKX Short' })).toHaveAttribute('aria-checked', 'false');
    expect(group.parentElement).toHaveTextContent(/Maker leg.*Auto/);
    expect(screen.queryByRole('button', { name: 'Reset' })).toBeNull();
  });

  it('manual maker leg shows reset', async () => {
    const dealCalls: DealRequest[] = [];
    await ready({ dealCalls });
    await openFold();
    await userEvent.click(screen.getByRole('radio', { name: 'OKX Short' }));
    expect(screen.getByRole('button', { name: 'Reset' })).toBeInTheDocument();
    await holdExecute('Execute pair', 1, dealCalls);
    expect(dealCalls[0]).toMatchObject({ makerLeg: 'b', b: { symbol: 'OKX_FUTURE_ETH_USDT', side: 'SELL' } });
  });

  it('taker after choices', async () => {
    await ready();
    await openFold();
    const names = within(takerGroup()).getAllByRole('radio').map((r) => r.textContent);
    expect(names).toEqual(['5m', '10m', 'Never', 'Custom']);
    expect(within(takerGroup()).getByRole('radio', { name: '5m' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByLabelText('Taker after, custom time')).toBeNull();
  });

  it('custom shows the time box', async () => {
    await ready();
    await openFold();
    await userEvent.click(within(takerGroup()).getByRole('radio', { name: 'Custom' }));
    expect(screen.getByLabelText('Taker after, custom time')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Execute pair' })).toBeDisabled();
  });

  it('taker after greys choices over 80% of the interval', async () => {
    await ready();
    await twapOn();
    await openFold();
    for (const name of ['5m', '10m']) {
      const radio = within(takerGroup()).getByRole('radio', { name });
      expect(radio).toBeDisabled();
      expect(radio).toHaveAttribute('title', OVER_4M);
    }
  });

  it('taker after defaults to 80% of the interval', async () => {
    await ready();
    await twapOn();
    await openFold();
    await waitFor(() => expect(within(takerGroup()).getByRole('radio', { name: 'Custom' })).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByLabelText('Taker after, custom time')).toHaveValue('4m');
  });

  it('5 slices in an hour (12m interval) enables 5m only', async () => {
    const twapCalls: TwapInput[] = [];
    await ready({ twapCalls });
    await twapOn();
    const slices = screen.getByRole('textbox', { name: 'Slices' });
    await userEvent.clear(slices);
    await userEvent.type(slices, '5');
    await waitFor(() => expect(twapCalls.at(-1)).toMatchObject({ durationSec: 3_600, slices: 5 }), { timeout: 4000 });
    await openFold();
    await waitFor(() => expect(within(takerGroup()).getByRole('radio', { name: '10m' })).toBeDisabled(), { timeout: 4000 });
    expect(within(takerGroup()).getByRole('radio', { name: '5m' })).toBeEnabled();
    expect(screen.getByLabelText('Taker after, custom time')).toHaveValue('9m 36s');
  });

  it('re-peg choices', async () => {
    await ready();
    await openFold();
    const group = screen.getByRole('radiogroup', { name: 'Re-peg if behind' });
    expect(within(group).getAllByRole('radio').map((r) => r.textContent)).toEqual(['0.02%', '0.05%', '0.1%', 'Off']);
    expect(within(group).getByRole('radio', { name: '0.05%' })).toHaveAttribute('aria-checked', 'true');
  });

  it('re-peg maps to repegBehindBp', async () => {
    const dealCalls: DealRequest[] = [];
    await ready({ dealCalls });
    await holdExecute('Execute pair', 1, dealCalls);
    expect(dealCalls[0]).toMatchObject({ repegBehindBp: 5 });
  });

  it('re-peg Off sends a null repegBehindBp', async () => {
    const dealCalls: DealRequest[] = [];
    await ready({ dealCalls });
    await openFold();
    await userEvent.click(within(screen.getByRole('radiogroup', { name: 'Re-peg if behind' })).getByRole('radio', { name: 'Off' }));
    await holdExecute('Execute pair', 1, dealCalls);
    expect(dealCalls[0].repegBehindBp).toBeNull();
  });

  it('a sent pair shows its run in place of the form, then View position brings the form back', async () => {
    const dealCalls: DealRequest[] = [];
    let mode: 'OPENING' | 'DONE' = 'OPENING';
    const onRunning = vi.fn();
    const onRunEnded = vi.fn();
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls: [] }), dealCapture(dealCalls));
    server.use(http.get('/api/deals/:id', ({ params }) => HttpResponse.json(env(makeDealView({ pair: { id: String(params.id), mode } })))));
    renderWithClient(<PairTicket onRunning={onRunning} onRunEnded={onRunEnded} />);
    await fillTwoVenuePair();
    await waitForFirstPreview();
    await holdExecute('Execute pair', 1, dealCalls);
    expect(await screen.findByText('ETH pair open · maker + taker', undefined, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Execute pair' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'View position' })).toBeNull();
    expect(onRunning).toHaveBeenLastCalledWith(true);
    expect(onRunEnded).not.toHaveBeenCalled();
    mode = 'DONE';
    await userEvent.click(await screen.findByRole('button', { name: 'View position' }, { timeout: 4000 }));
    expect(onRunEnded).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('button', { name: 'Execute pair' })).toBeInTheDocument();
    expect(onRunning).toHaveBeenLastCalledWith(false);
  });

  it('typed price turns re-peg off', async () => {
    const dealCalls: DealRequest[] = [];
    await ready({ dealCalls });
    await waitFor(() => expect(limitPrice()).toHaveValue('2,499.00'), { timeout: 4000 });
    await userEvent.clear(limitPrice());
    await userEvent.type(limitPrice(), '2450');
    expect(within(screen.getByRole('radiogroup', { name: 'Re-peg if behind' })).getByRole('radio', { name: 'Off' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(foldRow());
    expect(foldRow()).toHaveTextContent('maker at 2,450');
    await holdExecute('Execute pair', 1, dealCalls);
    expect(dealCalls[0]).toMatchObject({ pricePolicy: 'fixed', price: '2450', repegBehindBp: null });
  });

  it('twap on hides limit price', async () => {
    await ready();
    expect(limitPrice()).toBeInTheDocument();
    await userEvent.click(twapSwitch());
    expect(screen.queryByLabelText('Limit price')).toBeNull();
    expect(screen.getByRole('button', { name: 'Start TWAP' })).toBeInTheDocument();
  });

  it("the Leg details rows mark the maker leg", async () => {
    await ready();
    await openLegDetails();
    await waitFor(() => expect(legRows()[0]).toHaveTextContent(/LONG\s*Gate\s*Maker/), { timeout: 4000 });
    expect(legRows()[1]).toHaveTextContent(/SHORT\s*OKX/);
    expect(legRows()[1]).not.toHaveTextContent('Maker');
  });

  it('auto-chooses the cheaper maker venue and shows the saving', async () => {
    server.use(
      ...baseHandlers(),
      ...ethSymbolHandlers(),
      previewHandler({
        calls: [],
        makerLeg: { auto: 'b', why: 'fees' },
        rates: { GATE: { maker: 0.0002, taker: 0.00048 }, OKX: { maker: 0, taker: 0.0005 } },
      }),
    );
    await setupTwoVenuePair();
    await waitForFirstPreview();
    await openFold();
    await waitFor(() => expect(screen.getByText(/Saves ≈ 0\.5 USDT/)).toBeInTheDocument(), { timeout: 4000 });
    expect(screen.getByText(/vs 2 taker orders/)).toBeInTheDocument();
  });

  it('switching to Taker + taker and back keeps the TWAP the trader turned on', async () => {
    await ready();
    await twapOn();
    await userEvent.click(screen.getByRole('radio', { name: /^Taker \+ taker/ }));
    await userEvent.click(screen.getByRole('radio', { name: /^Maker \+ taker/ }));
    expect(twapSwitch()).toHaveAttribute('aria-checked', 'true');
  });

  it('switching to Taker + taker and back keeps the book-sized TWAP default', async () => {
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls: [], twapOn: true }));
    await setupTwoVenuePair();
    await waitForFirstPreview();
    await waitFor(() => expect(twapSwitch()).toHaveAttribute('aria-checked', 'true'), { timeout: 4000 });
    await userEvent.click(screen.getByRole('radio', { name: /^Taker \+ taker/ }));
    await userEvent.click(screen.getByRole('radio', { name: /^Maker \+ taker/ }));
    await waitFor(() => expect(twapSwitch()).toHaveAttribute('aria-checked', 'true'), { timeout: 4000 });
  });

  it('an empty size box drops the TWAP the book suggested', async () => {
    server.use(...baseHandlers(), ...ethSymbolHandlers(), previewHandler({ calls: [], twapOn: true }));
    await setupTwoVenuePair();
    await waitForFirstPreview();
    await userEvent.click(screen.getByRole('radio', { name: /^Maker \+ taker/ }));
    await waitFor(() => expect(twapSwitch()).toHaveAttribute('aria-checked', 'true'), { timeout: 4000 });
    await userEvent.clear(screen.getByLabelText('Size per leg (USDT)'));
    await waitFor(() => expect(twapSwitch()).toHaveAttribute('aria-checked', 'false'), { timeout: 4000 });
  });

  it('leverage is venue max with no control', async () => {
    await ready();
    await waitFor(() => expect(gridRow('Leverage').legs.every((cell) => /^\d+x$/.test(cell))).toBe(true), { timeout: 4000 });
    expect(screen.queryByRole('spinbutton')).toBeNull();
    expect(screen.queryByRole('textbox', { name: /leverage/i })).toBeNull();
  });
});

describe('PairTicket, a fixed hedge shows each perp before and after', () => {
  const BTC_GATE: SymbolRule = { ...ETH_GATE, symbol: 'GATE_FUTURE_BTC_USDT', base: 'BTC', lotSize: '0.0001', minSize: '0.0001' };
  const BTC_HL: SymbolRule = { ...BTC_GATE, symbol: 'HYPERLIQUID_FUTURE_BTC_USDT', exchange: 'HYPERLIQUID' };
  const leg = (rule: SymbolRule, side: 'LONG' | 'SHORT', qty: number) => ({ symbol: rule.symbol, exchange: rule.exchange, quote: 'USDT', side, qty, value: qty * 90_000 });
  const holding = (legs: ReturnType<typeof leg>[]) =>
    http.get('/api/positions', () =>
      HttpResponse.json(
        env({ positions: [], exposure: [{ base: 'BTC', legs, longValue: 0, shortValue: 0, netValue: 0, grossValue: 0, neutral: true, singleLeg: false }] }),
      ),
    );
  const fixed = (over: Partial<PairTicketFixed> = {}): PairTicketFixed => ({
    base: 'BTC',
    longVenue: 'GATE',
    shortVenue: 'HYPERLIQUID',
    sizeUnit: 'base',
    size: 1,
    ...over,
  });
  const positionLines = () =>
    within(screen.getByRole('region', { name: 'The perp hedge, set by step 1' }))
      .queryAllByText('Position')
      .map((el) => (el.closest('div')?.textContent ?? '').replace(/\s+/g, ''));

  it('shows the group before and after', async () => {
    server.use(holding([leg(BTC_GATE, 'LONG', 4), leg(BTC_HL, 'SHORT', 4.62)]), ...baseHandlers(), ...symbolHandlers([BTC_GATE, BTC_HL]));
    renderWithClient(<PairTicket fixed={fixed({ groupBefore: 4 })} />);
    await waitFor(() => expect(positionLines()).toEqual(['Position4→5BTC', 'Position4→5BTC']));
  });

  it('a size in USDT shows the group before and after in the coin', async () => {
    server.use(
      http.get('/api/books/:symbol', ({ params }) => HttpResponse.json(env({ symbol: String(params.symbol), bestBid: 89_999, bestAsk: 90_001, mid: 90_000 }))),
      holding([leg(BTC_GATE, 'LONG', 4), leg(BTC_HL, 'SHORT', 4)]),
      ...baseHandlers(),
      ...symbolHandlers([BTC_GATE, BTC_HL]),
    );
    renderWithClient(<PairTicket fixed={fixed({ sizeUnit: 'usd', size: 90_000, groupBefore: 4 })} />);
    await waitFor(() => expect(positionLines()).toEqual(['Position4→5BTC', 'Position4→5BTC']), { timeout: 4000 });
  });

  it('a normal open shows the live position on the same side only', async () => {
    server.use(holding([leg(BTC_GATE, 'LONG', 2), leg(BTC_HL, 'LONG', 0.5)]), ...baseHandlers(), ...symbolHandlers([BTC_GATE, BTC_HL]));
    renderWithClient(<PairTicket fixed={fixed()} />);
    await waitFor(() => expect(positionLines()).toEqual(['Position2→3BTC']));
  });

  it('shows before and after in an open on held perps', async () => {
    localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: '0x' + '2'.repeat(40), walletUpgraded: true }));
    server.use(
      http.get('/api/positions', () =>
        HttpResponse.json(
          env({
            positions: [{ symbol: BTC_HL.symbol, positionSide: 'SHORT', positionQty: '-4.62', entryPrice: '98658', markPrice: '81000' }],
            exposure: [{ base: 'BTC', legs: [leg(BTC_GATE, 'LONG', 4), leg(BTC_HL, 'SHORT', 4.62)], longValue: 0, shortValue: 0, netValue: 0, grossValue: 0, neutral: true, singleLeg: false }],
          }),
        ),
      ),
      http.get('/api/asset-prefs/:book', () =>
        HttpResponse.json(env({ sinceByAsset: {}, exclusions: { [perpKey(BTC_HL.symbol)]: { qty: 0.62, at: 90_000 } }, legSince: {} })),
      ),
      ...baseHandlers(),
      ...symbolHandlers([BTC_GATE, BTC_HL]),
    );
    renderWithClient(<PairTicket fixed={fixed()} />);
    await waitFor(() => expect(positionLines()).toEqual(['Position4→5BTC', 'Position4→5BTC']));
  });

  it('a size up in the same books subtracts no hedge', async () => {
    localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: '0x' + '2'.repeat(40), walletUpgraded: true }));
    server.use(
      holding([leg(BTC_GATE, 'LONG', 4.62), leg(BTC_HL, 'SHORT', 4.62)]),
      http.get('/api/asset-prefs/:book', () =>
        HttpResponse.json(env({ sinceByAsset: {}, exclusions: { [perpKey(BTC_HL.symbol)]: { qty: 0.62, at: 90_000 } }, legSince: {} })),
      ),
      ...baseHandlers(),
      ...symbolHandlers([BTC_GATE, BTC_HL]),
    );
    renderWithClient(<PairTicket fixed={fixed({ groupBefore: 4.62 })} />);
    await waitFor(() => expect(positionLines()).toEqual(['Position4.62→5.62BTC', 'Position4.62→5.62BTC']));
  });

  it('keeps each perp line whole at $6M: the figure and its coin never split', async () => {
    server.use(holding([leg(BTC_GATE, 'LONG', 66.6667), leg(BTC_HL, 'SHORT', 66.6667)]), ...baseHandlers(), ...symbolHandlers([BTC_GATE, BTC_HL]));
    renderWithClient(<PairTicket fixed={fixed({ size: 66.6667, groupBefore: 66.6667 })} />);
    await waitFor(() => expect(positionLines()).toEqual(['Position66.6667→133.3334BTC', 'Position66.6667→133.3334BTC']));
    const figures = within(screen.getByRole('region', { name: 'The perp hedge, set by step 1' }))
      .getAllByText('Position')
      .map((label) => label.parentElement?.nextElementSibling as HTMLElement);
    for (const figure of figures) {
      expect(figure).toHaveClass('whitespace-nowrap');
      expect(figure.textContent?.replace(/\s+/g, '')).toBe('66.6667→133.3334BTC');
      expect(figure.parentElement).toHaveClass('flex-wrap');
    }
  });

  it('2,001 ETH over the 2,000 ETH Binance market cap: step 2 blocks with TWAP off and goes on with TWAP on', async () => {
    const ETH_BINANCE: SymbolRule = { ...ETH_GATE, symbol: 'BINANCE_FUTURE_ETH_USDT', exchange: 'BINANCE', maxMarketSize: '2000' };
    const cap = {
      code: 'exceeds-max-market-size',
      message: "pair group p: maker qty 2001 exceeds BINANCE_FUTURE_ETH_USDT's max MARKET order size 2000 — the timeout/convert path submits market orders; reduce the size",
    } as unknown as PreviewResult['violations'][number];
    const twapCalls: TwapInput[] = [];
    server.use(
      ...baseHandlers(),
      ...symbolHandlers([ETH_GATE, ETH_BINANCE]),
      previewHandler({
        calls: [],
        twapCalls,
        rates: { GATE: { maker: 0.0002, taker: 0.0005 }, BINANCE: { maker: 0.0002, taker: 0.0005 } },
        over: (p) => (twapCalls.length === 0 && p.symbol.startsWith('BINANCE') ? { violations: [cap] } : {}),
      }),
    );
    renderWithClient(<PairTicket fixed={{ base: 'ETH', longVenue: 'BINANCE', shortVenue: 'GATE', sizeUnit: 'base', size: 2001 }} />);
    expect((await screen.findAllByText(/max MARKET order size 2000/, undefined, { timeout: 4000 })).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Execute pair' })).toBeDisabled();
    await userEvent.click(twapSwitch());
    await waitFor(() => expect(screen.queryByText(/max MARKET order size 2000/)).toBeNull(), { timeout: 4000 });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start TWAP' })).toBeEnabled(), { timeout: 4000 });
  });

});
