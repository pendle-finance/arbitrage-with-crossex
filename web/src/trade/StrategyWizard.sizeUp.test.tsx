import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { StrictMode, useEffect, useRef } from 'react';
import { describe, expect, it } from 'vitest';
import type { ActionInput, BorosPairResult, DealRequest, PreviewResponse, SymbolRule } from '../api/types';
import { baseHandlers, ETH_GATE, makeDealView, previewFor, symbolHandlers, TWAP_OFF } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { bookAfter, EMPTY_BOOK, StrategyWizard } from './StrategyWizard';
import { useTradeFlow, type StrategyWizardIntent } from './TradeFlow';

const MAT = 1_800_000_000;
const SPREAD = 300;
const GATE_M = 241;
const HL_M = 254;
const BTC_PX = 90_000;

const BTC_GATE: SymbolRule = { ...ETH_GATE, symbol: 'GATE_FUTURE_BTC_USDT', base: 'BTC', lotSize: '0.0001', minSize: '0.0001', maxMarketSize: '1000' };
const BTC_HL: SymbolRule = { ...BTC_GATE, symbol: 'HYPERLIQUID_FUTURE_BTC_USDT', exchange: 'HYPERLIQUID' };
const HYPE_GATE: SymbolRule = { ...ETH_GATE, symbol: 'GATE_FUTURE_HYPE_USDT', base: 'HYPE' };
const HYPE_HL: SymbolRule = { ...HYPE_GATE, symbol: 'HYPERLIQUID_FUTURE_HYPE_USDT', exchange: 'HYPERLIQUID' };

const SIZE_UP: StrategyWizardIntent = {
  base: 'BTC',
  borosLongVenue: 'GATE',
  borosShortVenue: 'HYPERLIQUID',
  maturity: MAT,
  crossexLongVenue: 'GATE',
  crossexShortVenue: 'HYPERLIQUID',
  sizeUp: { marketIds: [SPREAD], groupSize: 4 },
};

const row = (over: Record<string, unknown>) => ({
  name: 'Gate BTC 29 Jan 2027',
  venue: 'GATE',
  base: 'BTC',
  tokenId: 1,
  collateral: 'BTC',
  maturity: MAT,
  midApr: 0.09,
  markApr: 0.09,
  maxRateDeviationApr: 0.02,
  isolatedOnly: false,
  onIsolatedMargin: false,
  isolatedHasPositionOrOrders: false,
  currentSize: 0,
  collateralPriceUsd: BTC_PX,
  spreadVenues: null,
  closeOnly: false,
  ...over,
});

const BTC_MARKETS = {
  markets: [row({ marketId: GATE_M }), row({ marketId: HL_M, name: 'Hyperliquid BTC 29 Jan 2027', venue: 'HYPERLIQUID' })],
  spreadMarkets: [row({ marketId: SPREAD, name: 'BTC Spread HL-GATE', venue: 'HL-GATE', spreadVenues: ['HYPERLIQUID', 'GATE'], currentSize: -4 })],
};
const HYPE_MARKETS = {
  markets: [
    row({ marketId: 501, name: 'Gate HYPE 29 Jan 2027', base: 'HYPE', tokenId: 5, collateral: 'USDT', collateralPriceUsd: 1 }),
    row({ marketId: 502, name: 'Hyperliquid HYPE 29 Jan 2027', venue: 'HYPERLIQUID', base: 'HYPE', tokenId: 5, collateral: 'USDT', collateralPriceUsd: 1 }),
  ],
  spreadMarkets: [],
};

type Answer = { result?: BorosPairResult; held?: number; replayed?: boolean; lost?: boolean };
type ExecuteBody = { legs: { marketId: number; size: number; clientOrderId: string }[] };

const borosHandlers = (
  book: { markets: unknown[]; spreadMarkets: unknown[] },
  collateral: string,
  answers: Answer[],
  sent: ExecuteBody[] = [],
) => [
  http.get('/api/boros/agent', () =>
    HttpResponse.json(
      env({ configured: true, root: '0x1111111111111111111111111111111111111111', rootMasked: '0x1111…1111', accountId: 0, expiry: null, expired: false, canProvision: true }),
    ),
  ),
  http.get('/api/boros/pair/context', () =>
    HttpResponse.json(
      env({ ...book, crossByToken: [{ tokenId: 1, available: 500 }, { tokenId: 5, available: 9_000_000 }], isolatedByMarket: [], defaultSlippageApr: 0.0025, maxSlippageApr: 0.1 }),
    ),
  ),
  http.post('/api/boros/pair/simulate', async ({ request }) => {
    const body = (await request.json()) as ExecuteBody;
    return HttpResponse.json(
      env({
        simulation: {
          collateral,
          spreadApr: 0.03,
          worstCaseSpreadApr: 0.02,
          legs: body.legs.map((leg) => ({
            marketId: leg.marketId,
            venue: 'GATE',
            direction: 'short',
            execApr: 0.03,
            feeSize: 0.001,
            marginRequired: 0.01,
            sizing: { currentSize: 0, resultingSize: -leg.size, flips: false },
          })),
          takerFeeSize: 0.001,
          costToCrossSize: 0,
          feeDragApr: 0.003,
          marginRequiredTotal: 0.01,
          hedgedSize: 1,
          unhedgedSize: 0,
          collateralPriceUsd: collateral === 'BTC' ? BTC_PX : 1,
          secondsToMaturity: 1_000_000,
          reasons: [],
        },
        gate: { blockers: [], warnings: [], requiresAcknowledgement: false, opposingLegs: [] },
        eligibility: { eligible: true, code: null, reason: null },
        simulatedAtMs: Date.now(),
        gasBalanceUsd: 100,
      }),
    );
  }),
  http.post('/api/boros/pair/execute', async ({ request }) => {
    sent.push((await request.json()) as ExecuteBody);
    const answer = answers[Math.min(sent.length - 1, answers.length - 1)]!;
    if (answer.lost) return HttpResponse.error();
    const result = answer.result!;
    const estimate = {
      legs: result.legs.map((leg) => {
        const held = (leg.direction === 'long' ? 1 : -1) * (answer.held ?? 0);
        const fill = (leg.direction === 'long' ? 1 : -1) * leg.filledSize;
        return { sizing: { currentSize: held, resultingSize: held + fill, deltaSize: fill, opposing: false, flips: false, clampedToClose: false } };
      }),
    };
    return HttpResponse.json(env({ result, estimate, warnings: [], replayed: answer.replayed ?? false }));
  }),
];

const spreadFill = (filled: number, asked = filled): BorosPairResult => ({
  legs: [{ marketId: SPREAD, direction: 'short', filledSize: filled, shortfallSize: asked - filled, execApr: 0.03, feeSize: 0.0001, failure: null }],
  hedgedSize: filled,
  unhedgedSize: 0,
  unhedgedLeg: null,
  realisedSpreadApr: 0.03,
  partial: asked > filled,
  filledNothing: false,
  allLegsSubmitted: true,
});

const pairFill = (filled: number, ids: [number, number]): BorosPairResult => ({
  legs: [
    { marketId: ids[0], direction: 'long', filledSize: filled, shortfallSize: 0, execApr: 0.03, feeSize: 1, failure: null },
    { marketId: ids[1], direction: 'short', filledSize: filled, shortfallSize: 0, execApr: 0.03, feeSize: 1, failure: null },
  ],
  hedgedSize: filled,
  unhedgedSize: 0,
  unhedgedLeg: null,
  realisedSpreadApr: 0.03,
  partial: false,
  filledNothing: false,
  allLegsSubmitted: true,
});

const hedgeHandlers = (fills: Array<[long: number, short: number]>, deals: DealRequest[] = []) => [
  http.post('/api/preview', async ({ request }) => {
    const { actions } = (await request.json()) as { actions: ActionInput[] };
    const fees = { makerRate: 0.0002, takerRate: 0.0005, specialOverride: false, quote: 'USDT' };
    return HttpResponse.json(
      env<PreviewResponse>({
        makerLeg: { auto: 'a', why: 'book' },
        twapDefault: TWAP_OFF,
        previews: actions.map((a, index) => {
          const sized = a as { qty?: string; notional?: string };
          const qty = String(sized.qty ?? Number(sized.notional) / BTC_PX);
          return previewFor(a, {
            index,
            qty,
            estNotional: Number(qty) * BTC_PX,
            leverage: { requested: 50, max: 50 },
            fillEstimate: { qty, avgPrice: BTC_PX, worstPrice: BTC_PX, midPrice: BTC_PX, slippagePct: 0.01, source: 'venue-orderbook', confidence: 'high', venue: 'GATE' },
            fees: { ...fees, est: { taker: 0.5 } },
          });
        }),
      }),
    );
  }),
  http.post('/api/deals', async ({ request }) => {
    deals.push((await request.json()) as DealRequest);
    return HttpResponse.json(env({ id: deals.at(-1)!.id }), { status: 202 });
  }),
  http.get('/api/books/:symbol', ({ params }) => HttpResponse.json(env({ symbol: String(params.symbol), bestBid: BTC_PX - 1, bestAsk: BTC_PX + 1, mid: BTC_PX }))),
  http.get('/api/deals/:id', ({ params }) => {
    const n = deals.findIndex((d) => d.id === params.id);
    const [long, short] = fills[n]!;
    const { a, b } = makeDealView().pair;
    const legA = { ...a, side: deals[n]!.a.side };
    const legB = { ...b!, side: legA.side === 'BUY' ? ('SELL' as const) : ('BUY' as const) };
    const [aFilled, bFilled] = legA.side === 'BUY' ? [long, short] : [short, long];
    return HttpResponse.json(
      env(
        makeDealView({
          pair: { id: String(params.id), mode: 'DONE', targetQty: String(deals[n]!.qty), a: legA, b: legB },
          projection: { aFilled: String(aFilled), bFilled: String(bFilled), unhedged: String(Math.max(0, aFilled - bFilled)) },
        }),
      ),
    );
  }),
];

const prefills: Array<Record<string, unknown>> = [];
function Probe() {
  const b = useTradeFlow().borosOpenPrefill;
  if (b && !prefills.some((p) => p.nonce === b.nonce)) prefills.push({ ...b });
  return null;
}

function Launch({ intent }: { intent: StrategyWizardIntent }) {
  const flow = useTradeFlow();
  const fired = useRef(false);
  useEffect(() => {
    if (fired.current) return;
    fired.current = true;
    flow.openWizard(intent);
  }, []);
  return null;
}

const renderWizard = (intent: StrategyWizardIntent, strict = false) => {
  prefills.length = 0;
  const ui = (
    <>
      <Launch intent={intent} />
      <StrategyWizard />
      <Probe />
    </>
  );
  return renderWithClient(strict ? <StrictMode>{ui}</StrictMode> : ui);
};

const sizeBox = () => screen.findByLabelText('Size to add', undefined, { timeout: 4000 });
const typeSpreadSize = async (value: string) => {
  const box = await sizeBox();
  await screen.findByText('BTC Spread', undefined, { timeout: 4000 });
  fireEvent.change(box, { target: { value } });
};
const confirmBoros = async () => {
  const confirm = await screen.findByRole('button', { name: /Boros market order/ }, { timeout: 4000 });
  await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 4000 });
  fireEvent.pointerDown(confirm);
};
const toStep2 = async () => {
  fireEvent.click(await screen.findByRole('button', { name: /Rate locked/ }, { timeout: 4000 }));
  return within(await screen.findByRole('region', { name: 'The perp hedge, set by step 1' }, { timeout: 4000 }));
};
const positionLines = (card: ReturnType<typeof within>) =>
  card.queryAllByText('Position').map((el: HTMLElement) => (el.closest('div')?.textContent ?? '').replace(/\s+/g, ''));
const holdPerps = async () => {
  const button = await screen.findByRole('button', { name: 'Execute pair' }, { timeout: 4000 });
  await waitFor(() => expect(button).toBeEnabled(), { timeout: 4000 });
  fireEvent.pointerDown(button);
};

describe('StrategyWizard, Size up', () => {
  it('opens as Size up', async () => {
    server.use(...borosHandlers(BTC_MARKETS, 'BTC', []), ...symbolHandlers([BTC_GATE, BTC_HL]), ...baseHandlers());
    renderWizard(SIZE_UP);
    expect(await screen.findByText('Size up')).toBeInTheDocument();
    expect(screen.getByText('BTC · Long Gate / Short Hyperliquid')).toBeInTheDocument();
    expect(screen.queryByText('Open this strategy')).toBeNull();
    await waitFor(() => expect(prefills.length).toBeGreaterThan(0));
    expect(prefills[0]).toMatchObject({ base: 'BTC', longVenue: 'GATE', shortVenue: 'HYPERLIQUID', maturity: MAT, marketIds: [SPREAD] });
    expect(prefills[0].size).toBeUndefined();
    expect(prefills[0].sizeBase).toBeUndefined();
  });

  it('a size up on a coin market shows three steps from the start', async () => {
    server.use(...borosHandlers(BTC_MARKETS, 'BTC', []), ...symbolHandlers([BTC_GATE, BTC_HL]), ...baseHandlers());
    renderWizard(SIZE_UP);
    expect(await screen.findByText('Hedge Boros collateral', undefined, { timeout: 4000 })).toBeInTheDocument();
    expect(await sizeBox()).toHaveValue('');
  });

  it('a size up on a USDT market shows two steps', async () => {
    server.use(...borosHandlers(HYPE_MARKETS, 'USDT', []), ...symbolHandlers([HYPE_GATE, HYPE_HL]), ...baseHandlers());
    renderWizard({ ...SIZE_UP, base: 'HYPE', sizeUp: { marketIds: [501, 502], groupSize: 100 } });
    await waitFor(() => expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '501'), { timeout: 4000 });
    expect(screen.queryByText('Hedge Boros collateral')).toBeNull();
  });

  it('starts with no size', async () => {
    server.use(...borosHandlers(BTC_MARKETS, 'BTC', []), ...symbolHandlers([BTC_GATE, BTC_HL]), ...baseHandlers());
    renderWizard(SIZE_UP);
    const box = await sizeBox();
    expect(await screen.findByText('BTC Spread')).toBeInTheDocument();
    expect(box).toHaveValue('');
    expect(await screen.findByRole('button', { name: /Enter a size to trade/ }, { timeout: 4000 })).toBeInTheDocument();
  });

  it('a HYPE group sizes up in dollars', async () => {
    server.use(
      ...borosHandlers(HYPE_MARKETS, 'USDT', [{ result: pairFill(1_000, [501, 502]), held: 4_000 }]),
      ...symbolHandlers([HYPE_GATE, HYPE_HL]),
      ...baseHandlers(),
    );
    renderWizard({ ...SIZE_UP, base: 'HYPE', sizeUp: { marketIds: [501, 502], groupSize: 100 } });
    const box = await sizeBox();
    await waitFor(() => expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', '501'), { timeout: 4000 });
    expect(box.closest('div')?.textContent).toContain('USDT');
    fireEvent.change(box, { target: { value: '1000' } });
    await confirmBoros();
    const card = await toStep2();
    expect(card.getByText('1,000 USDT')).toBeInTheDocument();
  }, 20_000);

  it('shows no note about the spread', async () => {
    server.use(...borosHandlers(BTC_MARKETS, 'BTC', []), ...symbolHandlers([BTC_GATE, BTC_HL]), ...baseHandlers());
    const { container } = renderWizard(SIZE_UP);
    await sizeBox();
    expect(await screen.findByText('BTC Spread')).toBeInTheDocument();
    expect(screen.queryByText(/spread market|second group|another group|new group|instead/i)).toBeNull();
    expect(container.ownerDocument.querySelectorAll('.wiz-alert')).toHaveLength(0);
  });

  it('hedges only the size it added to a 4 BTC group', async () => {
    server.use(...borosHandlers(BTC_MARKETS, 'BTC', [{ result: spreadFill(1), held: 4 }]), ...symbolHandlers([BTC_GATE, BTC_HL]), ...baseHandlers());
    renderWizard(SIZE_UP);
    await typeSpreadSize('1');
    await confirmBoros();
    const card = await toStep2();
    expect(card.getByText('1 BTC')).toBeInTheDocument();
    await waitFor(() => expect(positionLines(card)).toEqual(['Position4→5BTC', 'Position4→5BTC']));
  }, 20_000);

  it('a lost answer still reaches step 2', async () => {
    const sent: ExecuteBody[] = [];
    server.use(
      ...borosHandlers(BTC_MARKETS, 'BTC', [{ lost: true }, { result: spreadFill(1), held: 4, replayed: true }], sent),
      ...symbolHandlers([BTC_GATE, BTC_HL]),
      ...baseHandlers(),
    );
    renderWizard(SIZE_UP, true);
    await typeSpreadSize('1');
    await confirmBoros();
    await waitFor(() => expect(sent).toHaveLength(1));
    await confirmBoros();
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1].legs.map((l) => l.clientOrderId)).toEqual(sent[0].legs.map((l) => l.clientOrderId));
    const card = await toStep2();
    expect(card.getByText('1 BTC')).toBeInTheDocument();
    expect(card.getByText('Boros filled 1 BTC; the perps hedge 1 BTC.')).toBeInTheDocument();
  }, 20_000);

  it('a replay it has counted is not counted twice', () => {
    const execution = { result: spreadFill(1), collateral: 'BTC', orderIds: ['a-1'] };
    const once = bookAfter(EMPTY_BOOK, execution);
    expect(once.spread.size).toBe(-1);
    expect(bookAfter(once, execution)).toBe(once);
    expect(bookAfter(once, { ...execution, orderIds: ['a-2'] }).spread.size).toBe(-2);
  });

  it('a size up of $6,000,000 arms both steps with the filled size', async () => {
    const sent: ExecuteBody[] = [];
    server.use(
      ...borosHandlers(BTC_MARKETS, 'BTC', [{ result: spreadFill(40, 66.6667), held: 60 }], sent),
      ...symbolHandlers([BTC_GATE, BTC_HL]),
      ...baseHandlers(),
    );
    renderWizard({ ...SIZE_UP, sizeUp: { marketIds: [SPREAD], groupSize: 60 } });
    await typeSpreadSize('66.6667');
    await confirmBoros();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].legs[0].size).toBe(66.6667);
    const continueButton = await screen.findByRole('button', { name: /Rate locked/ }, { timeout: 4000 });
    fireEvent.click(continueButton);
    const card = within(await screen.findByRole('region', { name: 'The perp hedge, set by step 1' }, { timeout: 4000 }));
    expect(card.getByText('40 BTC')).toBeInTheDocument();
    expect(card.getByText('Boros filled 40 BTC of 66.6667 BTC; the perps hedge 40 BTC.')).toBeInTheDocument();
    await waitFor(() => expect(positionLines(card)).toEqual(['Position60→100BTC', 'Position60→100BTC']));
  }, 20_000);

  it('the rest after a part fill starts from what each perp filled', async () => {
    server.use(
      ...hedgeHandlers([[0.6, 0.6], [0.4, 0.4]]),
      ...borosHandlers(BTC_MARKETS, 'BTC', [{ result: spreadFill(1), held: 4 }]),
      ...symbolHandlers([BTC_GATE, BTC_HL]),
      ...baseHandlers(),
    );
    renderWizard(SIZE_UP);
    await typeSpreadSize('1');
    await confirmBoros();
    await toStep2();
    await holdPerps();
    fireEvent.click(await screen.findByRole('button', { name: 'Hedge the rest · 0.4 BTC' }, { timeout: 4000 }));
    const card = within(await screen.findByRole('region', { name: 'The perp hedge, set by step 1' }, { timeout: 4000 }));
    await waitFor(() => expect(positionLines(card)).toEqual(['Position4.6→5BTC', 'Position4.6→5BTC']));
  }, 30_000);

  it('the rest after the perps filled apart shows no position line', async () => {
    server.use(
      ...hedgeHandlers([[0.6, 0.4]]),
      ...borosHandlers(BTC_MARKETS, 'BTC', [{ result: spreadFill(1), held: 4 }]),
      ...symbolHandlers([BTC_GATE, BTC_HL]),
      ...baseHandlers(),
    );
    renderWizard(SIZE_UP);
    await typeSpreadSize('1');
    await confirmBoros();
    await toStep2();
    await holdPerps();
    fireEvent.click(await screen.findByRole('button', { name: 'Hedge the rest · 0.4 BTC' }, { timeout: 4000 }));
    const card = within(await screen.findByRole('region', { name: 'The perp hedge, set by step 1' }, { timeout: 4000 }));
    expect(card.getByText('0.4 BTC')).toBeInTheDocument();
    expect(positionLines(card)).toEqual([]);
  }, 30_000);
});
