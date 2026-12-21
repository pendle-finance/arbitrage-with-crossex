import { useQueryClient } from '@tanstack/react-query';
import { configure, fireEvent, screen, waitFor } from '@testing-library/react';
import { delay, http, HttpResponse } from 'msw';
import { useEffect, useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActionInput, CrossexAccount, CrossexPosition, DealRequest, ExposureGroup, PreviewResponse, SymbolDetail } from '../api/types';
import { fmtLinePrice, lineFor, liquidationLines, liquidationWithShort, type LiquidationView } from '../lib/liquidation';
import { STRATEGY_STORAGE_KEY } from '../panels/HomeControls';
import { account, baseHandlers, ETH_GATE, makeDealView, previewFor, symbolHandlers, TWAP_OFF } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import type { CollateralHedgeView } from '../panels/assets/useCollateralHedge';
import { type FinishedRun, joinFinished } from './runOutcome';
import { StrategyWizard } from './StrategyWizard';
import { useTradeFlow, type StrategyWizardIntent } from './TradeFlow';
import type { HedgeResult } from './useHedgeRun';
import { type Offer, stepThreeOfferOf, WizardResult } from './WizardResult';

const ADDRESS = '0x' + '2'.repeat(40);
const HL_M = 155;
const BN_M = 158;
const MAT = 1_800_000_000;
const PX = 2_500;
const GATE_ETH = 'GATE_FUTURE_ETH_USDT';
const OKX_ETH = { ...ETH_GATE, symbol: 'OKX_FUTURE_ETH_USDT', exchange: 'OKX' };

const INTENT: StrategyWizardIntent = {
  base: 'ETH',
  borosLongVenue: 'BINANCE',
  borosShortVenue: 'HYPERLIQUID',
  maturity: MAT,
  crossexLongVenue: 'OKX',
  crossexShortVenue: 'GATE',
  notionalUsd: 2_500,
  sizeBase: 1,
};

function Launch({ intent }: { intent: StrategyWizardIntent }) {
  const flow = useTradeFlow();
  const fired = useRef(false);
  useEffect(() => {
    if (fired.current) return;
    fired.current = true;
    flow.openWizard(intent);
  }, [flow, intent]);
  return null;
}

const market = (over: Record<string, unknown> = {}) => ({
  marketId: HL_M,
  name: 'Hyperliquid ETH 31 Aug 2026',
  venue: 'HYPERLIQUID',
  base: 'ETH',
  tokenId: 3,
  collateral: 'ETH',
  maturity: MAT,
  midApr: 0.09,
  markApr: 0.09,
  maxRateDeviationApr: 0.02,
  isolatedOnly: false,
  onIsolatedMargin: false,
  isolatedHasPositionOrOrders: false,
  currentSize: 0,
  collateralPriceUsd: 1,
  ...over,
});

configure({ defaultIgnore: 'script, style, [hidden] *' });

type HedgeAnswer = 'accept' | 'lost' | { refuse: string };

interface Flow {
  collateral?: string;
  size?: number;
  marginEach?: number | null;
  equity?: number;
  equityBeforePair?: number;
  hedgedMark?: number;
  gateSide?: 'SHORT' | 'LONG';
  available?: string;
  pairShare?: number;
  hedgeAnswers?: HedgeAnswer[];
  hedgeFill?: { filled: string; avg: string; fee: number };
  hangHedge?: boolean;
  noPrice?: boolean;
  otherHedge?: 'working' | 'done';
  coverOnSend?: boolean;
  pairFees?: number;
  intent?: Partial<StrategyWizardIntent>;
  book?: { account: CrossexAccount; positions: CrossexPosition[]; exposure: ExposureGroup[] };
}

const position = (symbol: string, side: 'LONG' | 'SHORT', qty: number, mark = PX) =>
  ({
    symbol,
    positionSide: side,
    positionQty: String(side === 'SHORT' ? -qty : qty),
    entryPrice: String(PX),
    markPrice: String(mark),
    initialMargin: '50',
    leverage: '50',
    unrealisedPnl: '0',
  }) as unknown as CrossexPosition;

function handlers(flow: Flow, pairs: DealRequest[], hedges: DealRequest[]) {
  const collateral = flow.collateral ?? 'ETH';
  const size = flow.size ?? 1;
  const margin = flow.marginEach === undefined ? 0.015 : flow.marginEach;
  const leg = (direction: 'short' | 'long', marketId: number) => ({ marketId, direction, filledSize: size, shortfallSize: 0, execApr: 0.06, feeSize: 0, failure: null });
  const quote = (sign: number) => ({
    ...(margin === null ? {} : { marginRequired: margin * size }),
    sizing: { currentSize: 0, resultingSize: sign * size, deltaSize: sign * size, opposing: false, flips: false, clampedToClose: false },
  });
  const hedgeAnswers = flow.hedgeAnswers ?? [];
  const accepted = new Set<string>();
  const fill = flow.hedgeFill ?? { filled: '0.6', avg: '2490', fee: 1.35 };
  return [
    http.get('/api/boros/agent', () =>
      HttpResponse.json(env({ configured: true, root: ADDRESS, rootMasked: '0x2222…2222', accountId: 0, expiry: null, expired: false, canProvision: true })),
    ),
    http.get('/api/boros/pair/context', () =>
      HttpResponse.json(
        env({
          markets: [market({ collateral }), market({ marketId: BN_M, name: 'Binance ETH 31 Aug 2026', venue: 'BINANCE', collateral })],
          crossByToken: [{ tokenId: 3, available: 500_000 }],
          isolatedByMarket: [],
          defaultSlippageApr: 0.0025,
          maxSlippageApr: 0.1,
        }),
      ),
    ),
    http.post('/api/boros/pair/simulate', () =>
      HttpResponse.json(
        env({
          simulation: {
            collateral,
            spreadApr: 0.045,
            worstCaseSpreadApr: 0.02,
            legs: [
              { marketId: HL_M, venue: 'HYPERLIQUID', direction: 'short', execApr: 0.09, feeSize: 0, marginRequired: 1, sizing: { currentSize: 0, resultingSize: -size, flips: false } },
              { marketId: BN_M, venue: 'BINANCE', direction: 'long', execApr: 0.042, feeSize: 0, marginRequired: 1, sizing: { currentSize: 0, resultingSize: size, flips: false } },
            ],
            takerFeeSize: 0,
            costToCrossSize: 0,
            feeDragApr: 0.003,
            marginRequiredTotal: 2,
            hedgedSize: size,
            unhedgedSize: 0,
            collateralPriceUsd: 1,
            secondsToMaturity: 1_000_000,
            reasons: [],
          },
          gate: { blockers: [], warnings: [], requiresAcknowledgement: false, opposingLegs: [] },
          eligibility: { eligible: true, code: null, reason: null },
          simulatedAtMs: Date.now(),
          gasBalanceUsd: 100,
        }),
      ),
    ),
    http.post('/api/boros/pair/execute', () =>
      HttpResponse.json(
        env({
          result: { legs: [leg('short', HL_M), leg('long', BN_M)], hedgedSize: size, unhedgedSize: 0, unhedgedLeg: null, realisedSpreadApr: 0.0352, partial: false, allLegsSubmitted: true },
          estimate: { legs: [quote(-1), quote(1)] },
          warnings: [],
        }),
      ),
    ),
    http.post('/api/preview', async ({ request }) => {
      const { actions } = (await request.json()) as { actions: ActionInput[] };
      const fees = { makerRate: 0.0002, takerRate: 0.0005, specialOverride: false, quote: 'USDT' };
      return HttpResponse.json(
        env<PreviewResponse>({
          makerLeg: { auto: 'a', why: 'book' },
          twapDefault: TWAP_OFF,
          previews: actions.map((a, index) => {
            const sized = a as { qty?: string; notional?: string };
            const qty = String(sized.qty ?? Number(sized.notional) / PX);
            return previewFor(a, {
              index,
              qty,
              estNotional: Number(qty) * PX,
              refPrice: { value: PX, source: 'mark' },
              leverage: { requested: 50, max: 50 },
              fillEstimate: { qty, avgPrice: PX, worstPrice: PX + 1, midPrice: PX, slippagePct: 0, source: 'venue-orderbook', confidence: 'high', venue: 'GATE' },
              fees: { ...fees, est: { taker: 0.5 } },
            });
          }),
        }),
      );
    }),
    http.post('/api/deals', async ({ request }) => {
      const body = (await request.json()) as DealRequest;
      if (!body.id.startsWith('hc-')) {
        pairs.push(body);
        return HttpResponse.json(env({ id: body.id }), { status: 202 });
      }
      hedges.push(body);
      if (flow.hangHedge) await new Promise(() => {});
      const answer = hedgeAnswers[hedges.length - 1] ?? 'accept';
      if (answer !== 'lost' && typeof answer !== 'object') accepted.add(body.id);
      if (flow.coverOnSend) flow.hedgedMark = 0.6;
      if (answer === 'lost') return HttpResponse.json({ ok: false, error: { category: 'network', message: 'socket hang up', retryable: true } }, { status: 502 });
      if (typeof answer === 'object') return HttpResponse.json({ ok: false, error: { category: 'validation', message: answer.refuse, retryable: false } }, { status: 409 });
      return HttpResponse.json(env({ id: body.id }), { status: 202 });
    }),
    http.get('/api/deals/:id', ({ params }) => {
      const id = String(params.id);
      const hedge = hedges.find((d) => d.id === id);
      if (hedge && !accepted.has(id)) return HttpResponse.json({ ok: false, error: { category: 'validation', message: 'deal not found', retryable: false } }, { status: 404 });
      if (hedge) {
        return HttpResponse.json(
          env(
            makeDealView({
              pair: { id, mode: 'DONE', a: { contract: GATE_ETH, side: 'SELL', lot: '0.01', minSize: '0.01', minNotional: '5', tick: '0.01' }, b: null, targetQty: hedge.qty, limitPrice: null },
              projection: { aFilled: fill.filled },
              avgPrice: { a: fill.avg, b: null },
              orders: [],
              fees: { readUsd: fill.fee, estUsd: 0, totalUsd: fill.fee, est: false },
            }),
          ),
        );
      }
      const deal = pairs.find((d) => d.id === id)!;
      const { a, b } = makeDealView().pair;
      const qty = Number(deal.qty) * (flow.pairShare ?? 1);
      return HttpResponse.json(
        env(
          makeDealView({
            pair: { id, mode: 'DONE', targetQty: String(deal.qty), a: { ...a, contract: deal.a.symbol, side: deal.a.side }, b: { ...b!, contract: deal.b!.symbol, side: deal.a.side === 'BUY' ? 'SELL' : 'BUY' } },
            projection: { aFilled: String(qty), bFilled: String(qty), unhedged: '0' },
            avgPrice: deal.a.side === 'BUY' ? { a: '2500.5', b: '2499.5' } : { a: '2499.5', b: '2500.5' },
            fees: { readUsd: flow.pairFees ?? 37, estUsd: 0, totalUsd: flow.pairFees ?? 37, est: false },
          }),
        ),
      );
    }),
    http.get('/api/positions', () =>
      HttpResponse.json(
        env({
          positions:
            pairs.length === 0
              ? []
              : flow.book
                ? flow.book.positions
                : [
                    position(GATE_ETH, flow.gateSide ?? 'SHORT', (flow.hedgedMark ?? 0) + size, flow.noPrice ? 0 : PX),
                    position('OKX_FUTURE_ETH_USDT', 'LONG', size, flow.noPrice ? 0 : PX),
                  ],
          exposure: pairs.length > 0 && flow.book ? flow.book.exposure : [],
        }),
      ),
    ),
    http.get('/api/asset-prefs/:book', async () => {
      if (flow.equityBeforePair !== undefined) await delay(300);
      return HttpResponse.json(env({ sinceByAsset: {}, exclusions: flow.hedgedMark ? { [`perp:${GATE_ETH}`]: { qty: flow.hedgedMark, at: PX } } : {}, legSince: {} }));
    }),
    http.get('/api/boros/margin/:address', () =>
      HttpResponse.json(env({ borosMargin: [{ tokenId: 3, collateral: 'ETH', isCross: true, healthFactor: null, availableToken: 0, equityToken: pairs.length === 0 && flow.equityBeforePair !== undefined ? flow.equityBeforePair : (flow.equity ?? 0.6) }] })),
    ),
    http.get('/api/deals', () =>
      HttpResponse.json(
        env(
          flow.otherHedge === 'working'
            ? [makeDealView({ pair: { id: 'hc-other', mode: 'OPENING', a: { contract: GATE_ETH, side: 'SELL', lot: '0.01', minSize: '0.01', minNotional: '5', tick: '0.01' }, b: null } })]
            : [],
        ),
      ),
    ),
    http.get('/api/account', () => HttpResponse.json(env(pairs.length > 0 && flow.book ? flow.book.account : { ...account, availableMargin: pairs.length > 0 && flow.available ? flow.available : '4200' }))),
    ...symbolHandlers([ETH_GATE, OKX_ETH]),
    ...baseHandlers(),
  ];
}

async function holdButton(name: string | RegExp) {
  const button = await screen.findByRole('button', { name }, { timeout: 6000 });
  await waitFor(() => expect(button).toBeEnabled(), { timeout: 6000 });
  fireEvent.pointerDown(button);
  return button;
}

function ReadDeals() {
  const qc = useQueryClient();
  const [refreshed, setRefreshed] = useState(false);
  return (
    <>
      <button type="button" onClick={async () => {
        await qc.refetchQueries({ queryKey: ['borosMargin'] });
        setRefreshed(true);
      }}>{refreshed ? 'Balance refreshed' : 'refresh balance'}</button>
      <button type="button" onClick={() => void qc.invalidateQueries({ queryKey: ['deal'] })}>
        read deals again
      </button>
    </>
  );
}

async function openToStepThree(flow: Flow = {}) {
  const pairs: DealRequest[] = [];
  const hedges: DealRequest[] = [];
  server.use(...handlers(flow, pairs, hedges));
  renderWithClient(
    <>
      <Launch intent={{ ...INTENT, ...flow.intent }} />
      <StrategyWizard />
      <ReadDeals />
    </>,
  );
  if (flow.intent?.initialStep !== 2) {
    await waitFor(() => expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', String(BN_M)), { timeout: 4000 });
    await holdButton(/Confirm · 2 Boros market orders/);
    fireEvent.click(await screen.findByRole('button', { name: /Rate locked/ }, { timeout: 6000 }));
  }
  await holdButton('Execute pair');
  return { pairs, hedges };
}

/** The end screen: the result, the Boros balance, View position and Hedge. */
const hedgeChoice = () => screen.findByRole('button', { name: 'Hedge Boros collateral (optional)' }, { timeout: 8000 });
const stepThree = async () => {
  const hedge = await hedgeChoice();
  await waitFor(() => expect(hedge).toBeEnabled(), { timeout: 6000 });
  fireEvent.click(hedge);
  return screen.findByText('Hedge your Boros collateral', {}, { timeout: 8000 });
};
const cardLine = (value: string) => screen.findByText(value, {}, { timeout: 8000 });
const hedgeRow = () => screen.getByText('Boros collateral hedge').parentElement!.textContent;

beforeEach(() => localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: ADDRESS, walletUpgraded: true })));
afterEach(() => localStorage.clear());

describe('StrategyWizard, the steps', () => {
  it('a coin market has three steps', async () => {
    server.use(...handlers({}, [], []));
    renderWithClient(
      <>
        <Launch intent={INTENT} />
        <StrategyWizard />
      </>,
    );
    expect(await screen.findByText('Hedge Boros collateral')).toBeInTheDocument();
    expect(screen.getByText('(optional)')).toBeInTheDocument();
  });

  it('a USDT market has two steps', async () => {
    await openToStepThree({ collateral: 'USDT', size: 2_500, intent: { sizeBase: undefined } });
    await cardLine('Boros rate locked');
    expect(screen.getByRole('button', { name: 'View position' })).toBeInTheDocument();
    expect(screen.queryByText('Hedge Boros collateral')).toBeNull();
    expect(screen.queryByText('Boros collateral hedge')).toBeNull();
  }, 30_000);

  it('the last card takes the perp fees that are read after it opened', async () => {
    const flow: Flow = { collateral: 'USDT', size: 2_500, intent: { sizeBase: undefined } };
    await openToStepThree(flow);
    await cardLine('Boros rate locked');
    expect(screen.getByText('$37.00')).toBeInTheDocument();
    flow.pairFees = 41.5;
    fireEvent.click(screen.getByText('read deals again'));
    expect(await cardLine('$41.50')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'View position' })).toHaveLength(1);
  }, 30_000);

  it('no step 3 until both perps are full', async () => {
    await openToStepThree({ pairShare: 0.5 });
    expect(await screen.findByRole('button', { name: /Hedge the rest/ }, { timeout: 8000 })).toBeInTheDocument();
    expect(screen.queryByText('Hedge your Boros collateral')).toBeNull();
  }, 30_000);
});

describe('StrategyWizard, step 3', () => {
  it('step 3 explains and asks', async () => {
    await openToStepThree();
    await stepThree();
    expect(screen.getByText('Optional')).toBeInTheDocument();
    expect(screen.getByText('Opens a market short for the unhedged ETH.')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Short 0.6 ETH' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Not now' })).toBeInTheDocument();
  }, 30_000);

  it('step 3 opens when the Boros collateral changed while it was read', async () => {
    await openToStepThree({ equityBeforePair: 0.5 });
    await stepThree();
    const row = screen.getByText('Boros collateral hedged').closest('div')!;
    await waitFor(() => expect(row.textContent).toMatch(/of 0\.6 ETH/));
  }, 30_000);

  it('step 3 shows only step 3', async () => {
    await openToStepThree();
    await stepThree();
    expect(screen.queryByRole('button', { name: 'View position' })).toBeNull();
    expect(screen.queryByText(/^Opened /)).toBeNull();
  }, 30_000);

  it('shows the liquidation price before and after', async () => {
    const sized = { positionValue: '25000', maintenanceMargin: '125' };
    const positions = [
      { ...position(GATE_ETH, 'SHORT', 10), ...sized },
      { ...position('OKX_FUTURE_ETH_USDT', 'LONG', 10), ...sized },
    ];
    const leg = { quote: 'USDT', qty: 10, value: 25_000 };
    const exposure: ExposureGroup[] = [
      {
        base: 'ETH',
        legs: [
          { ...leg, symbol: GATE_ETH, exchange: 'GATE', side: 'SHORT' },
          { ...leg, symbol: 'OKX_FUTURE_ETH_USDT', exchange: 'OKX', side: 'LONG' },
        ],
        longValue: 25_000,
        shortValue: 25_000,
        netValue: 0,
        grossValue: 50_000,
        neutral: true,
        singleLeg: false,
      },
    ];
    const acc: CrossexAccount = {
      ...account,
      marginBalance: '20000',
      availableMargin: '15000',
      initialMargin: '1000',
      maintenanceMargin: '250',
      assets: [{ coin: 'USDT', exchangeType: 'CROSSEX', balance: '20000', equity: '20000', availableBalance: '20000', upnl: '0', liability: '0' }],
    };
    const priceOf = (view: LiquidationView | null) => {
      const line = lineFor(view!, 'ETH');
      if (line === null || line === 'far') throw new Error('no line');
      return fmtLinePrice(line.price);
    };
    const before = priceOf(liquidationLines(acc, { positions, exposure }));
    const after = priceOf(liquidationWithShort(acc, { positions, exposure }, { base: 'ETH', exchange: 'GATE', symbol: GATE_ETH, qty: 0.6, markPrice: PX }));
    expect(after).not.toBe(before);
    await openToStepThree({ book: { account: acc, positions, exposure } });
    await stepThree();
    const row = screen.getByText('Liquidation price').closest('div')!;
    await waitFor(() => expect(row.textContent!.replace(/\s+/g, '')).toBe(`Liquidationprice${before}→${after}`));
  }, 30_000);

  it('shows the hedged share before and after', async () => {
    await openToStepThree();
    await stepThree();
    const row = screen.getByText('Boros collateral hedged').closest('div')!;
    await waitFor(() => expect(row.textContent).toMatch(/0%.*100%.*of 0\.6 ETH/));
  }, 30_000);

  it('a share just under whole keeps one decimal', async () => {
    await openToStepThree({ hedgedMark: 9.98, equity: 10 });
    await stepThree();
    const row = screen.getByText('Boros collateral hedged').closest('div')!;
    await waitFor(() => expect(row.textContent).toMatch(/99\.8%.*100%.*of 10 ETH/));
  }, 30_000);

  it('a missing liquidation price does not block', async () => {
    await openToStepThree();
    await stepThree();
    expect(screen.getByText('Liquidation price').closest('div')!.textContent).toMatch(/No liquidation (estimate|price)/);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Short 0.6 ETH' })).toBeEnabled(), { timeout: 6000 });
  }, 30_000);

  it('step 3 stops at what is not hedged', async () => {
    await openToStepThree({ hedgedMark: 0.59 });
    await stepThree();
    expect(await screen.findByRole('button', { name: 'Short 0.01 ETH' }, { timeout: 6000 })).toBeInTheDocument();
  }, 30_000);

  it('a size up also ends with step 3', async () => {
    await openToStepThree({ hedgedMark: 0.4, equity: 10, intent: { sizeUp: { marketIds: [BN_M, HL_M], groupSize: 4 } } });
    await stepThree();
    const row = screen.getByText('Hedge position').closest('div')!;
    await waitFor(() => expect(row.textContent).toMatch(/0\.4.*10 ETH/));
  }, 30_000);
});

describe('StrategyWizard, the end screen', () => {
  const panel = () => screen.getByRole('region', { name: 'Your Boros ETH balance' });

  it('shows the unhedged Boros balance and offers step 3 or View position', async () => {
    await openToStepThree({ hedgedMark: 0.2 });
    await hedgeChoice();
    expect(screen.getAllByText(/^Opened 1\.00 ETH each/)).toHaveLength(1);
    expect(panel()).toHaveTextContent('Hedged 0.2 of 0.6 ETH');
    expect(panel()).toHaveTextContent('Your Boros balance is in ETH, so its value follows the ETH price.');
    expect(panel()).toHaveTextContent('Hedge if you want no ETH price risk on it. This opens a short for the unhedged 0.4 ETH (≈$1,000).');
    expect(panel()).toHaveTextContent('View position if you are happy to hold ETH.');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hedge Boros collateral (optional)' })).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Hedge Boros collateral (optional)' })).toHaveClass('btn-primary');
    expect(screen.getByRole('button', { name: 'View position' })).not.toHaveClass('btn-primary');
    expect(screen.queryByText('Hedge your Boros collateral')).toBeNull();
  }, 30_000);

  it('the Hedge line names the size the order sends, not the raw balance', async () => {
    // 0.4037 ETH is unhedged; the 0.01 lot sends 0.4.
    await openToStepThree({ hedgedMark: 0.2, equity: 0.6037 });
    await hedgeChoice();
    await waitFor(() => expect(panel()).toHaveTextContent('This opens a short for the unhedged 0.4 ETH (≈$1,000).'));
    await stepThree();
    expect(await screen.findByRole('button', { name: 'Short 0.4 ETH' })).toBeInTheDocument();
  }, 30_000);

  it('a small open still offers the whole unhedged balance', async () => {
    await openToStepThree({ marginEach: 0.002 });
    await stepThree();
    expect(await screen.findByRole('button', { name: 'Short 0.6 ETH' })).toBeInTheDocument();
  }, 30_000);

  it('an open with no margin quote still offers the balance', async () => {
    await openToStepThree({ marginEach: null });
    await stepThree();
    expect(await screen.findByRole('button', { name: 'Short 0.6 ETH' })).toBeInTheDocument();
  }, 30_000);

  it('all hedged: Hedge is off and says so', async () => {
    await openToStepThree({ hedgedMark: 0.6 });
    const hedge = await hedgeChoice();
    await waitFor(() => expect(panel()).toHaveTextContent('Your ETH on Boros is already hedged.'));
    expect(hedge).toBeDisabled();
    expect(screen.getByRole('button', { name: 'View position' })).toHaveClass('btn-primary');
    expect(screen.queryByText('Boros collateral hedge')).toBeNull();
  }, 30_000);

  it('a balance under the smallest order: Hedge is off, too small to hedge', async () => {
    await openToStepThree({ equity: 0.005 });
    const hedge = await hedgeChoice();
    await waitFor(() => expect(panel()).toHaveTextContent("Too small to hedge: Gate's smallest order is 0.01 ETH."));
    expect(panel()).toHaveTextContent('Hedged 0 of 0.005 ETH');
    expect(panel()).not.toHaveTextContent('Hedge if you want');
    expect(hedge).toBeDisabled();
  }, 30_000);

  it('no price after a second read: Hedge is off and points to the card', async () => {
    await openToStepThree({ noPrice: true });
    const hedge = await hedgeChoice();
    await waitFor(() => expect(panel()).toHaveTextContent("Can't hedge from here. Use the ETH card on Positions."));
    expect(hedge).toBeDisabled();
  }, 30_000);

  it('the short exchange holds the coin long: Hedge is off', async () => {
    await openToStepThree({ gateSide: 'LONG' });
    const hedge = await hedgeChoice();
    await waitFor(() => expect(panel()).toHaveTextContent('Gate holds ETH long. Hedge from the ETH card on Positions.'));
    expect(hedge).toBeDisabled();
  }, 30_000);

  it('a balance under one lot with part hedged is too small, not already hedged', async () => {
    await openToStepThree({ equity: 0.009, hedgedMark: 0.004 });
    const hedge = await hedgeChoice();
    await waitFor(() => expect(panel()).toHaveTextContent("Too small to hedge: Gate's smallest order is 0.01 ETH."));
    expect(panel()).toHaveTextContent('Hedged 0.004 of 0.009 ETH');
    expect(panel()).not.toHaveTextContent('already hedged');
    expect(hedge).toBeDisabled();
  }, 30_000);

  it('a hedge sending from another tab: Hedge is off and says so', async () => {
    await openToStepThree({ otherHedge: 'working' });
    const hedge = await hedgeChoice();
    await waitFor(() => expect(panel()).toHaveTextContent('Hedging'), { timeout: 8000 });
    expect(hedge).toBeDisabled();
    expect(hedge).toHaveAccessibleDescription('Hedging');
  }, 30_000);

  it('lights step 3 only on its form', async () => {
    await openToStepThree();
    const current = () => document.querySelector('[aria-current="step"]')?.textContent ?? '';
    const hedge = await hedgeChoice();
    expect(current()).not.toMatch(/Hedge Boros collateral/);
    await waitFor(() => expect(hedge).toBeEnabled(), { timeout: 6000 });
    fireEvent.click(hedge);
    await screen.findByText('Hedge your Boros collateral', {}, { timeout: 8000 });
    expect(current()).toMatch(/Hedge Boros collateral/);
  }, 30_000);

  it('no step 3 when the wizard opened at step 2', async () => {
    await openToStepThree({ intent: { initialStep: 2 } });
    await cardLine('Not offered');
    expect(screen.queryByRole('button', { name: 'Hedge Boros collateral (optional)' })).toBeNull();
  }, 30_000);
});

describe('StrategyWizard, the offer ends while step 3 is open', () => {
  it('stops before sending when Boros returns an old balance at confirmation', async () => {
    const { hedges } = await openToStepThree();
    await stepThree();
    server.use(http.get('/api/boros/margin/:address', () =>
      HttpResponse.json(env({ stale: true, borosMargin: [{ collateral: 'ETH', equityToken: 0.6 }] })),
    ));
    await holdButton('Short 0.6 ETH');
    await waitFor(() => expect(screen.getByRole('region', { name: 'Your Boros ETH balance' })).toHaveTextContent('Your Boros balance did not load. Hedge it from the ETH card on Positions.'), { timeout: 8000 });
    expect(hedges).toHaveLength(0);
  }, 30_000);

  it('another tab hedges the rest: back on the end screen, Hedge is off', async () => {
    const flow: Flow = {};
    await openToStepThree(flow);
    await stepThree();
    flow.otherHedge = 'working';
    expect(await screen.findByRole('button', { name: 'Hedging' }, { timeout: 8000 })).toBeInTheDocument();
    flow.hedgedMark = 0.6;
    flow.otherHedge = 'done';
    await screen.findByText('Your ETH on Boros is already hedged.', {}, { timeout: 12_000 });
    expect(screen.getByRole('button', { name: 'Hedge Boros collateral (optional)' })).toBeDisabled();
    expect(screen.queryByText('Loading…')).toBeNull();
  }, 40_000);

  it('the offer ends during a send: the card shows the send', async () => {
    await openToStepThree({ coverOnSend: true });
    await stepThree();
    await holdButton('Short 0.6 ETH');
    await cardLine('Short 0.6 ETH at 2,490.00');
    expect(screen.queryByText('Already hedged')).toBeNull();
  }, 30_000);
});

describe('StrategyWizard, sending the hedge', () => {
  it('a hold sends one market short', async () => {
    const { hedges } = await openToStepThree();
    await stepThree();
    await holdButton('Short 0.6 ETH');
    await waitFor(() => expect(hedges).toHaveLength(1), { timeout: 6000 });
    expect(hedges[0]!.id).toMatch(/^hc-/);
    expect(hedges[0]!.qty).toBe('0.60');
    expect(hedges[0]!.a).toMatchObject({ symbol: GATE_ETH, side: 'SELL' });
    expect(hedges[0]!.b ?? null).toBeNull();
  }, 30_000);

  it('a click without a hold sends nothing', async () => {
    const { hedges } = await openToStepThree();
    await stepThree();
    const button = await screen.findByRole('button', { name: 'Short 0.6 ETH' });
    await waitFor(() => expect(button).toBeEnabled(), { timeout: 6000 });
    fireEvent.click(button);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(hedges).toHaveLength(0);
  }, 30_000);

  it('Skip is off while it sends', async () => {
    await openToStepThree({ hangHedge: true });
    await stepThree();
    await holdButton('Short 0.6 ETH');
    expect(await screen.findByText('Shorting 0.6 ETH', {}, { timeout: 6000 })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Not now' })).toBeDisabled();
  }, 30_000);

  it('too little margin still lets you skip', async () => {
    await openToStepThree({ available: '1' });
    await stepThree();
    expect(await screen.findByRole('button', { name: 'Not enough available margin' }, { timeout: 12000 })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await cardLine('Skipped');
  }, 30_000);

  it('the X sends nothing', async () => {
    const { hedges } = await openToStepThree();
    await stepThree();
    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    await waitFor(() => expect(screen.queryByText('Hedge your Boros collateral')).toBeNull());
    expect(hedges).toHaveLength(0);
  }, 30_000);

  it('a lost answer keeps its deal id', async () => {
    const { hedges } = await openToStepThree({ hedgeAnswers: ['lost', 'accept'] });
    await stepThree();
    await holdButton('Short 0.6 ETH');
    await cardLine('Checking');
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    await waitFor(() => expect(hedges.length).toBeGreaterThanOrEqual(2), { timeout: 9000 });
    expect(hedges[1]!.id).toBe(hedges[0]!.id);
    expect(hedges[1]!.qty).toBe(hedges[0]!.qty);
  }, 30_000);
});

describe('StrategyWizard, the one card', () => {
  it('a skip ends on one card', async () => {
    await openToStepThree();
    await stepThree();
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await cardLine('Skipped');
    expect(screen.getAllByText(/^Opened 1\.00 ETH each/)).toHaveLength(1);
    expect(screen.getByText('Boros rate locked').parentElement!.textContent).toContain('3.52% on 1 ETH');
    expect(screen.getByText('OKX long').parentElement!.textContent).toContain('1 ETH at 2,500.50');
    expect(screen.getByText('Gate short').parentElement!.textContent).toContain('1 ETH at 2,499.50');
  }, 30_000);

  it('a fill ends on one card', async () => {
    await openToStepThree({ hedgeFill: { filled: '0.6', avg: '2499.5', fee: 1.35 } });
    await stepThree();
    await holdButton('Short 0.6 ETH');
    await cardLine('Short 0.6 ETH at 2,499.50');
    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(screen.getAllByText(/^Opened 1\.00 ETH each/)).toHaveLength(1);
  }, 30_000);

  it('the card adds the hedge fee', async () => {
    await openToStepThree();
    await stepThree();
    await holdButton('Short 0.6 ETH');
    await cardLine('Short 0.6 ETH at 2,490.00');
    expect(screen.getByText('Perp fees').parentElement!.textContent).toContain('$38.35');
  }, 30_000);

  it('slippage counts the hedge', async () => {
    await openToStepThree();
    await stepThree();
    await holdButton('Short 0.6 ETH');
    await cardLine('Short 0.6 ETH at 2,490.00');
    expect(screen.queryByText('Took')).toBeNull();
    expect(screen.getByText('Slippage').closest('div')!.textContent).toContain('−$7.00');
  }, 30_000);

  it('a part fill says what is left', async () => {
    await openToStepThree({ hedgeFill: { filled: '0.4', avg: '2499.5', fee: 0.9 } });
    await stepThree();
    await holdButton('Short 0.6 ETH');
    await cardLine('Short 0.4 of 0.6 ETH');
    expect(screen.getByText('0.2 ETH was not filled. You can hedge more from the ETH card.')).toBeInTheDocument();
    expect(screen.getByText('Partly filled')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  }, 30_000);

  it('a refusal can be tried again', async () => {
    await openToStepThree({ hedgeAnswers: [{ refuse: 'A hedge is already being sent. Wait for it to finish.' }] });
    await stepThree();
    await holdButton('Short 0.6 ETH');
    await cardLine('Short 0.6 ETH refused');
    expect(screen.getAllByText('A hedge is already being sent. Wait for it to finish.').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByText('Done')).toBeNull();
  }, 30_000);

  it('Try again keeps the confirmed size when the uncovered balance grows', async () => {
    const flow: Flow = { equity: 0.01, hedgeAnswers: [{ refuse: 'Order refused.' }, 'accept'] };
    const { hedges } = await openToStepThree(flow);
    await stepThree();
    await holdButton('Short 0.01 ETH');
    await screen.findByRole('button', { name: 'Try again' }, { timeout: 6000 });
    flow.equity = 0.6;
    fireEvent.click(screen.getByRole('button', { name: 'refresh balance' }));
    await screen.findByText('Balance refreshed');
    await holdButton('Try again');
    await waitFor(() => expect(hedges).toHaveLength(2), { timeout: 6000 });
    expect(hedges.map((h) => h.qty)).toEqual(['0.01', '0.01']);
  }, 30_000);

  it('Try again sends one new order', async () => {
    const { hedges } = await openToStepThree({ hedgeAnswers: [{ refuse: 'A hedge is already being sent. Wait for it to finish.' }, 'accept'] });
    await stepThree();
    await holdButton('Short 0.6 ETH');
    await cardLine('Short 0.6 ETH refused');
    await holdButton('Try again');
    await waitFor(() => expect(hedges).toHaveLength(2), { timeout: 6000 });
    expect(hedges[1]!.id).not.toBe(hedges[0]!.id);
    expect(hedges[1]!.qty).toBe('0.60');
  }, 30_000);
});

const FINISHED: FinishedRun = {
  legs: [
    { symbol: 'GATE_FUTURE_BTC_USDT', side: 'LONG', filled: 1, avgPrice: 90_000.5 },
    { symbol: 'HYPERLIQUID_FUTURE_BTC_USDT', side: 'SHORT', filled: 1, avgPrice: 89_999.5 },
  ],
  feesUsd: 37,
  slippageUsd: -1,
};

const sent = (over: Partial<HedgeResult>): HedgeResult => ({
  status: 'filled',
  symbol: 'HYPERLIQUID_FUTURE_BTC_USDT',
  size: 0.03,
  filled: 0.03,
  price: 89_999.5,
  feeUsd: 1.35,
  slippageUsd: -0.015,
  reason: null,
  exchangeRefused: false,
  ...over,
});

const slipValue = () => screen.getByText('Slippage').closest('dt')!.nextElementSibling as HTMLElement;

const card = (result: HedgeResult) => (
  <WizardResult coin="BTC" finished={FINISHED} rate={{ apr: 0.0352, size: 1, unit: 'BTC' }} hedge={{ kind: 'sent', result }} onExit={() => {}} />
);

describe('WizardResult, a hedge with no answer yet', () => {
  it('no answer reads Checking', () => {
    renderWithClient(card(sent({ status: 'checking', filled: 0, price: null, feeUsd: 0, slippageUsd: null })));
    expect(hedgeRow()).toContain('Checking');
    expect(screen.getByText('No answer from Gate CrossEx yet. The app keeps checking the order.')).toBeInTheDocument();
    expect(screen.queryByText('Done')).toBeNull();
    expect(screen.getByText('Perp fees').parentElement!.textContent).toContain('$37.00');
  });

  it('Checking turns into the result', () => {
    const { rerender } = renderWithClient(card(sent({ status: 'checking', filled: 0, price: null, feeUsd: 0, slippageUsd: null })));
    rerender(card(sent({})));
    expect(hedgeRow()).toContain('Short 0.03 BTC at 89,999.50');
    expect(screen.getByText('Opened 1.00 BTC each ($90,001)')).toBeInTheDocument();
    expect(screen.getByText('Perp fees').parentElement!.textContent).toContain('$38.35');
  });

  it('a run with no slippage makes the total unknown', () => {
    renderWithClient(
      <WizardResult coin="BTC" finished={{ ...FINISHED, slippageUsd: null }} rate={null} hedge={{ kind: 'skipped' }} onExit={() => {}} />,
    );
    expect(slipValue().textContent).toBe('—');
    expect(slipValue().innerHTML).not.toMatch(/text-(rose|emerald)/);
    expect(screen.queryByText('Boros rate locked')).toBeNull();
  });

  it('a filled hedge with no slippage makes the total unknown', () => {
    renderWithClient(card(sent({ slippageUsd: null })));
    expect(slipValue().textContent).toBe('—');
  });

  it('a hedge that filled nothing is not a part of the slippage', () => {
    renderWithClient(card(sent({ status: 'refused', filled: 0, price: null, feeUsd: 0, slippageUsd: null, reason: 'no' })));
    expect(slipValue().textContent).toContain('−$1.00');
  });

  it('the retry state puts View position and Try again side by side', () => {
    renderWithClient(
      <WizardResult coin="BTC" finished={FINISHED} rate={null} hedge={{ kind: 'skipped' }} onExit={() => {}} retry={<button type="button">Try again</button>} busy />,
    );
    const view = screen.getByRole('button', { name: 'View position' });
    expect(view).toBeDisabled();
    expect(view).not.toHaveClass('btn-primary');
    expect(view.parentElement).toContainElement(screen.getByRole('button', { name: 'Try again' }));
  });

  it('the card adds runs of 0.7, 0.2 and 0.1 BTC', () => {
    const run = (filled: number, fees: number): FinishedRun => ({
      legs: FINISHED.legs.map((leg) => ({ ...leg, filled })),
      feesUsd: fees,
      slippageUsd: -filled,
    });
    renderWithClient(
      <WizardResult coin="BTC" finished={joinFinished([run(0.7, 30), run(0.2, 8), run(0.1, 4)])} rate={null} hedge={{ kind: 'skipped' }} onExit={() => {}} />,
    );
    expect(screen.getByText(/^Opened 1\.00 BTC each/)).toBeInTheDocument();
    expect(screen.getByText('Perp fees').parentElement!.textContent).toContain('$42.00');
    expect(slipValue().textContent).toContain('−$1.00');
  });
});

describe('the step 3 offer', () => {
  const BTC_RULE = { ...ETH_GATE, symbol: 'GATE_FUTURE_BTC_USDT', base: 'BTC', lotSize: '0.0001', minSize: '0.0001', minNotional: '5' } as SymbolDetail;
  const BTC_PX = 90_000;
  const LOT = 0.0001;
  const offer = (over: { left: number; hedged: number; collateral?: number; onBoros?: number; priceUsd?: number | null; priceGone?: boolean }) =>
    stepThreeOfferOf({
      shortSymbol: 'GATE_FUTURE_BTC_USDT',
      read: 'read',
      onBoros: over.onBoros ?? over.left + over.hedged,
      view: {
        state: { coin: 'BTC', collateral: over.collateral ?? over.left + over.hedged, hedged: over.hedged, share: null, left: over.left, over: 0, level: over.hedged / (over.left + over.hedged) < 0.99 ? 'under' : 'even', marks: [] },
        venue: null,
        rule: null,
        size: null,
        priceUsd: null,
        sending: false,
        off: null,
        readMarks: async () => null,
      } as unknown as CollateralHedgeView,
      rows: [],
      rule: BTC_RULE,
      ruleFailed: false,
      priceUsd: over.priceUsd === undefined ? BTC_PX : over.priceUsd,
      priceGone: over.priceGone ?? false,
    });
  const reason = (o: Offer) => (o.kind === 'none' ? o.reason : o.kind);

  it.each([50, 5_000, 100_000, 1_000_000, 6_000_000])(
    'a $%d collateral: one lot left asks, a hair under is too small, nothing left is already hedged',
    (usd) => {
      const collateral = usd / BTC_PX;
      expect(reason(offer({ left: LOT, hedged: collateral - LOT }))).toBe('ask');
      expect(reason(offer({ left: LOT - 1e-10, hedged: collateral - LOT }))).toBe('belowMin');
      expect(reason(offer({ left: LOT, hedged: collateral - LOT, priceUsd: 40_000 }))).toBe('belowMin');
      expect(reason(offer({ left: 0, hedged: collateral }))).toBe('alreadyHedged');
    },
  );

  it('a balance under one lot with part hedged is too small, and its rest is what is left', () => {
    const o = offer({ left: 0, hedged: 0.00004, collateral: 0, onBoros: 0.00009 });
    expect(reason(o)).toBe('belowMin');
    expect(o.kind === 'none' ? o.balance?.left : null).toBeCloseTo(0.00005, 10);
  });

  it('a collateral a hair under one lot with nothing hedged is below the smallest order', () => {
    expect(reason(offer({ left: LOT - 1e-10, hedged: 0 }))).toBe('belowMin');
    expect(reason(offer({ left: LOT, hedged: 0 }))).toBe('ask');
  });

  it('a short with no price stays on loading, then a later read with a price decides', () => {
    expect(reason(offer({ left: 0.00004, hedged: 0, priceUsd: null }))).toBe('loading');
    expect(reason(offer({ left: 0.0001, hedged: 0, priceUsd: 40_000 }))).toBe('belowMin');
    expect(reason(offer({ left: 0.0001, hedged: 0, priceUsd: null, priceGone: true }))).toBe('notOffered');
  });

  it('a closing hedge is shown on the offer, like a send', () => {
    const o = stepThreeOfferOf({
      shortSymbol: 'GATE_FUTURE_BTC_USDT',
      read: 'read',
      onBoros: 0.01,
      view: {
        state: { coin: 'BTC', collateral: 0.01, hedged: 0, share: 0, left: 0.01, over: 0, level: null, marks: [] },
        venue: null,
        rule: null,
        size: null,
        priceUsd: null,
        sending: false,
        off: { code: 'closing' },
        readMarks: async () => null,
      } as unknown as CollateralHedgeView,
      rows: [],
      rule: BTC_RULE,
      ruleFailed: false,
      priceUsd: BTC_PX,
      priceGone: false,
    });
    expect(o.kind === 'ask' ? o.view.off : null).toEqual({ code: 'closing' });
  });
});
