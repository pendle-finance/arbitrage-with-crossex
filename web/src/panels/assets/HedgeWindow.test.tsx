import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetPrefsPatch } from '../../api/queries';
import type {
  ActionInput,
  AssetBorosMargin,
  CrossexAccount,
  CrossexPosition,
  DealRequest,
  ExposureGroup,
  PositionsResponse,
  PreviewResponse,
  SymbolRule,
} from '../../api/types';
import { t } from '../../i18n';
import { fmtLinePrice, lineFor, liquidationWithShort } from '../../lib/liquidation';
import { account, agentStatus, baseHandlers, makeDealView, previewFor, symbolHandlers } from '../../test/fixtures';
import { env, server } from '../../test/server';
import { renderWithClient } from '../../test/utils';
import { STRATEGY_STORAGE_KEY } from '../HomeControls';
import { perpKey, type Exclusions } from './assetModel';
import { HedgeWindow, type HeldShort } from './HedgeWindow';

const ROOT = '0x1111111111111111111111111111111111111111';
const PRICE = 90_000;
const HL = 'HYPERLIQUID_FUTURE_BTC_USDT';
const GATE = 'GATE_FUTURE_BTC_USDT';
const BINANCE = 'BINANCE_FUTURE_BTC_USDT';

const rule = (symbol: string, exchange: string, lotSize: string, minSize: string, minNotional: string | null): SymbolRule => ({
  symbol,
  exchange,
  base: 'BTC',
  quote: 'USDT',
  tickSize: '0.5',
  lotSize,
  minSize,
  minNotional,
  maxMarketSize: null,
  maxLimitSize: null,
  state: 'live',
});

const RULES = [
  rule(GATE, 'GATE', '0.0001', '0.0001', null),
  rule(HL, 'HYPERLIQUID', '0.00001', '0.00001', '10'),
  rule(BINANCE, 'BINANCE', '0.0001', '0.001', '50'),
];

const position = (symbol: string, qty: number, over: Partial<CrossexPosition> = {}): CrossexPosition => ({
  symbol,
  positionSide: 'NONE',
  positionQty: String(qty),
  positionValue: String(Math.abs(qty) * PRICE),
  entryPrice: '91000',
  markPrice: String(PRICE),
  leverage: '25',
  maxLeverage: '50',
  upnl: '0',
  upnlRate: '0',
  fundingFee: '0',
  fee: '0',
  initialMargin: '0',
  maintenanceMargin: '0',
  ...over,
});

const margin = (equityToken: number): AssetBorosMargin => ({
  tokenId: 1,
  collateral: 'BTC',
  isCross: true,
  healthFactor: null,
  availableToken: 0,
  equityToken,
  availableUsd: null,
  equityUsd: null,
  maintMarginUsd: null,
});

interface Book {
  positions: CrossexPosition[];
  exposure: ExposureGroup[];
  collateral: number;
  marks: Exclusions;
  account: CrossexAccount;
  saveMark: boolean;
  failSave: boolean;
  fill: number | null;
}

let book: Book;
let patches: AssetPrefsPatch[];
let deals: DealRequest[];
const known = new Set<string>();

const richAccount: CrossexAccount = { ...account, availableMargin: '9000000' };

function setBook(over: Partial<Book>) {
  book = {
    positions: [position(HL, -4)],
    exposure: [],
    collateral: 0.62,
    marks: {},
    account: richAccount,
    saveMark: true,
    failSave: false,
    fill: null,
    ...over,
  };
}

function applyFill(filled: number) {
  book.positions = book.positions.map((p) => (p.symbol === HL ? { ...p, positionQty: String(Number(p.positionQty) - filled) } : p));
  if (!book.saveMark) return;
  const before = book.marks[perpKey(HL)];
  const prev = typeof before === 'object' ? before.qty : 0;
  book.marks = { ...book.marks, [perpKey(HL)]: { qty: prev + filled, at: 89_999.5 } };
}

let dealReads = 0;

type Answer = 'accept' | 'lost' | { refuse: string };

function handlers(answer: Answer = 'accept') {
  return [
    http.get('/api/boros/agent', () => HttpResponse.json(env(agentStatus({ configured: true, root: ROOT, rootMasked: '0x1111…1111' })))),
    http.get('/api/asset-prefs/:book', () => HttpResponse.json(env({ sinceByAsset: {}, exclusions: book.marks, legSince: {} }))),
    http.patch('/api/asset-prefs/:book', async ({ request }) => {
      const patch = (await request.json()) as AssetPrefsPatch;
      patches.push(patch);
      if (book.failSave) {
        return HttpResponse.json({ ok: false, error: { category: 'internal', message: 'disk full', retryable: false } }, { status: 500 });
      }
      book.marks = { ...book.marks, ...(patch.exclusions as Exclusions) };
      return HttpResponse.json(env({ sinceByAsset: {}, exclusions: book.marks, legSince: {} }));
    }),
    http.get('/api/boros/margin/:address', () => HttpResponse.json(env({ borosMargin: [margin(book.collateral)] }))),
    http.get('/api/positions', () => HttpResponse.json(env<PositionsResponse>({ positions: book.positions, exposure: book.exposure }))),
    http.get('/api/account', () => HttpResponse.json(env(book.account))),
    http.post('/api/preview', async ({ request }) => {
      const { actions } = (await request.json()) as { actions: ActionInput[] };
      return HttpResponse.json(
        env<PreviewResponse>({
          twapDefault: null,
          previews: actions.map((action, index) => {
            const qty = 'qty' in action && action.qty ? action.qty : '0';
            return previewFor(action, {
              index,
              qty,
              estNotional: Number(qty) * PRICE,
              refPrice: { value: PRICE, source: 'mark' },
              leverage: { requested: 50, max: 50 },
            });
          }),
        }),
      );
    }),
    http.post('/api/deals', async ({ request }) => {
      const body = (await request.json()) as DealRequest;
      deals.push(body);
      if (answer === 'lost') {
        return HttpResponse.json({ ok: false, error: { category: 'network', message: 'socket hang up', retryable: true } }, { status: 502 });
      }
      if (typeof answer === 'object') {
        return HttpResponse.json({ ok: false, error: { category: 'validation', message: answer.refuse, retryable: false } }, { status: 409 });
      }
      known.add(body.id);
      applyFill(book.fill ?? Number(body.qty));
      return HttpResponse.json(env({ id: body.id }), { status: 202 });
    }),
    http.get('/api/deals/:id', ({ params }) => {
      const id = String(params.id);
      dealReads += 1;
      if (!known.has(id)) {
        return HttpResponse.json({ ok: false, error: { category: 'validation', message: 'deal not found', retryable: false } }, { status: 404 });
      }
      const sent = deals.find((d) => d.id === id);
      return HttpResponse.json(
        env(
          makeDealView({
            pair: {
              id,
              mode: 'DONE',
              a: { contract: HL, side: 'SELL', lot: '0.00001', minSize: '0.00001', minNotional: '10', tick: '0.5' },
              b: null,
              targetQty: sent?.qty ?? '0',
              limitPrice: null,
            },
            projection: { aFilled: String(book.fill ?? Number(sent?.qty ?? 0)) },
            avgPrice: { a: '89999.5', b: null },
            orders: [],
            fees: { readUsd: 1.35, estUsd: 0, totalUsd: 1.35, est: false },
          }),
        ),
      );
    }),
    ...symbolHandlers(RULES),
    ...baseHandlers(),
  ];
}

function open(opts: { held?: HeldShort[]; answer?: Answer; onClose?: () => void } = {}) {
  server.use(...handlers(opts.answer));
  return renderWithClient(<HedgeWindow coin="BTC" heldShorts={opts.held ?? []} onClose={opts.onClose ?? (() => {})} />);
}

const sizeInput = () => screen.findByLabelText<HTMLInputElement>('Size');

async function hold(name: string) {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled(), { timeout: 3000 });
  fireEvent.pointerDown(button);
  return button;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: ROOT, walletUpgraded: true }));
  known.clear();
  dealReads = 0;
  patches = [];
  deals = [];
  setBook({});
});

describe('HedgeWindow', () => {
  it('ignores the previous balance when a Boros refresh fails', async () => {
    let qc!: QueryClient;
    function Harness() {
      qc = useQueryClient();
      return <HedgeWindow coin="BTC" heldShorts={[]} onClose={() => {}} />;
    }
    server.use(...handlers());
    renderWithClient(<Harness />);
    await waitFor(async () => expect((await sizeInput()).value).toBe('0.62'));
    server.use(http.get('/api/boros/margin/:address', () => HttpResponse.error()));
    await qc.refetchQueries({ queryKey: ['borosMargin'] });
    expect(await screen.findByRole('button', { name: 'Boros did not load' })).toBeDisabled();
    expect(deals).toHaveLength(0);
  });

  it('blocks a hedge when the collateral was withdrawn after the window opened', async () => {
    open();
    await waitFor(async () => expect((await sizeInput()).value).toBe('0.62'));
    server.use(http.get('/api/boros/margin/:address', ({ request }) => {
      const fresh = new URL(request.url).searchParams.get('fresh') === '1';
      return HttpResponse.json(env({ borosMargin: [margin(fresh ? 0 : 0.62)] }));
    }));
    await hold('Short 0.62 BTC');
    expect(await screen.findByRole('button', { name: 'Nothing on Boros to hedge' }, { timeout: 3000 })).toBeDisabled();
    expect(deals).toHaveLength(0);
  });

  it('blocks a hedge when the final Boros read fails', async () => {
    open();
    const button = await screen.findByRole('button', { name: 'Short 0.62 BTC' });
    await waitFor(() => expect(button).toBeEnabled());
    server.use(http.get('/api/boros/margin/:address', () => HttpResponse.error()));
    fireEvent.pointerDown(button);
    expect(await screen.findByText('Boros did not load', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(deals).toHaveLength(0);
  });

  it('starts at what is not hedged', async () => {
    setBook({ positions: [position(HL, -4.03)], marks: { [perpKey(HL)]: { qty: 0.03, at: PRICE } } });
    open();
    expect(await screen.findByText('Hedge Boros collateral')).toBeInTheDocument();
    await waitFor(async () => expect((await sizeInput()).value).toBe('0.59'));
    expect(screen.getByRole('button', { name: 'Max 0.59 BTC' })).toBeInTheDocument();
  });

  it('caps the size at the collateral', async () => {
    open();
    const input = await sizeInput();
    await waitFor(() => expect(input.value).toBe('0.62'));
    fireEvent.change(input, { target: { value: '0.8' } });
    expect(await screen.findByRole('button', { name: 'At most 0.62 BTC' })).toBeDisabled();
  });

  it('an empty size cannot be sent', async () => {
    open();
    const input = await sizeInput();
    await waitFor(() => expect(input.value).toBe('0.62'));
    fireEvent.change(input, { target: { value: '' } });
    expect(await screen.findByRole('button', { name: 'Enter a size to trade' })).toBeDisabled();
  });

  it('a size that is too small cannot be sent', async () => {
    setBook({ positions: [position(BINANCE, -4)] });
    open();
    const input = await sizeInput();
    await waitFor(() => expect(input.value).toBe('0.62'));
    fireEvent.change(input, { target: { value: '0.0004' } });
    expect(await screen.findByRole('button', { name: 'Binance takes at least 0.001 BTC' })).toBeDisabled();
  });

  it('keeps no more decimals than the step and never rounds up', async () => {
    open();
    const input = await sizeInput();
    await waitFor(() => expect(input.value).toBe('0.62'));
    fireEvent.change(input, { target: { value: '0.123456789' } });
    expect(input.value).toBe('0.12345');
  });

  it('uses the largest short', async () => {
    setBook({ positions: [position(GATE, -1), position(HL, -4)] });
    open();
    expect(await screen.findByText('BTC · Market short on Hyperliquid')).toBeInTheDocument();
  });

  it('never shorts where the coin is long', async () => {
    setBook({ positions: [position(GATE, 1)] });
    open();
    expect(await screen.findByText('BTC · Market short on Hyperliquid')).toBeInTheDocument();
  });

  it('shows all the coin on Boros with its dollar value', async () => {
    open();
    expect(await screen.findByText('All BTC on Boros')).toBeInTheDocument();
    expect(await screen.findByText('($55,800)')).toBeInTheDocument();
  });

  it('the liquidation price follows the size', async () => {
    const leg = { positionValue: '360000', maintenanceMargin: '1800' };
    const positions = [position(GATE, 4, leg), position(HL, -4, leg)];
    const exposure: ExposureGroup[] = [
      {
        base: 'BTC',
        legs: [
          { symbol: GATE, exchange: 'GATE', quote: 'USDT', side: 'LONG', qty: 4, value: 360000 },
          { symbol: HL, exchange: 'HYPERLIQUID', quote: 'USDT', side: 'SHORT', qty: 4, value: 360000 },
        ],
        longValue: 360000,
        shortValue: 360000,
        netValue: 0,
        grossValue: 720000,
        neutral: true,
        singleLeg: false,
      },
    ];
    const acc: CrossexAccount = {
      ...account,
      marginBalance: '20000',
      availableMargin: '15000',
      initialMargin: '5000',
      maintenanceMargin: '3600',
      assets: [{ coin: 'USDT', exchangeType: 'CROSSEX', balance: '20000', equity: '20000', availableBalance: '20000', upnl: '0', liability: '0' }],
    };
    setBook({ positions, exposure, account: acc });
    const afterFor = (qty: number) => {
      const line = lineFor(liquidationWithShort(acc, { positions, exposure }, { base: 'BTC', exchange: 'HYPERLIQUID', symbol: HL, qty, markPrice: PRICE })!, 'BTC');
      if (line === null || line === 'far') throw new Error('no line');
      return fmtLinePrice(line.price);
    };
    const [full, part] = [afterFor(0.62), afterFor(0.3)];
    expect(full).not.toBe(part);
    open();
    const row = () => screen.getByText('Liquidation price').closest('div')?.textContent ?? '';
    await waitFor(() => expect(row()).toContain(full));
    fireEvent.change(await sizeInput(), { target: { value: '0.3' } });
    await waitFor(() => expect(row()).toContain(part));
  });

  it('reads the marks again before it sends', async () => {
    setBook({ positions: [position(HL, -4.62)] });
    open();
    const input = await sizeInput();
    await waitFor(() => expect(input.value).toBe('0.62'));
    const button = await screen.findByRole('button', { name: 'Short 0.62 BTC' });
    await waitFor(() => expect(button).toBeEnabled(), { timeout: 3000 });
    book.marks = { [perpKey(HL)]: { qty: 0.62, at: PRICE } };
    fireEvent.pointerDown(button);
    expect(await screen.findByRole('button', { name: 'Already hedged' }, { timeout: 3000 })).toBeDisabled();
    expect(deals).toHaveLength(0);
  });

  it('sends the size at $50 and at $6M', async () => {
    for (const [collateral, text, held] of [
      [0.00056, '0.00056', 0.01],
      [66.6667, '66.6667', 200],
    ] as const) {
      deals = [];
      setBook({ collateral, positions: [position(HL, -held)] });
      const view = open();
      await waitFor(async () => expect((await sizeInput()).value).toBe(text));
      await hold(`Short ${text} BTC`);
      await waitFor(() => expect(deals).toHaveLength(1), { timeout: 3000 });
      expect(deals[0].qty).toBe(text);
      expect(deals[0].id).toMatch(/^hc-/);
      view.unmount();
    }
  });

  it('a full fill gives the price', async () => {
    open();
    await hold('Short 0.62 BTC');
    expect(await screen.findByText('Shorted 0.62 BTC at 89,999.50', {}, { timeout: 4000 })).toBeInTheDocument();
    expect(await screen.findByText('Boros collateral hedged: 100%', {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
  });

  it('a part fill at 99% or more does not ask for another press', async () => {
    setBook({ fill: 0.615 });
    open();
    await hold('Short 0.62 BTC');
    expect(await screen.findByText('Shorted 0.615 of 0.62 BTC', {}, { timeout: 4000 })).toBeInTheDocument();
    expect(await screen.findByText('Boros collateral hedged: 99.2%', {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.getByText('0.005 BTC was not filled.')).toBeInTheDocument();
    expect(screen.queryByText(/Press Hedge again/)).toBeNull();
  });

  it('a part fill gives the new share', async () => {
    setBook({ fill: 0.4 });
    open();
    await hold('Short 0.62 BTC');
    expect(await screen.findByText('Shorted 0.4 of 0.62 BTC', {}, { timeout: 4000 })).toBeInTheDocument();
    expect(
      await screen.findByText('Boros collateral hedged: 65%. Press Hedge again for the rest.', {}, { timeout: 4000 }),
    ).toBeInTheDocument();
  });

  it('a refusal and no answer read as in step 3', async () => {
    const refusal = 'A hedge is already being sent. Wait for it to finish.';
    const first = open({ answer: { refuse: refusal } });
    await hold('Short 0.62 BTC');
    expect(await screen.findByText('Short 0.62 BTC refused', {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.getAllByText(refusal).length).toBeGreaterThan(0);
    first.unmount();

    open({ answer: 'lost' });
    await hold('Short 0.62 BTC');
    expect(
      await screen.findByText('No answer from Gate CrossEx yet. The app keeps checking the order.', {}, { timeout: 4000 }),
    ).toBeInTheDocument();
    expect(screen.getAllByText('Checking').length).toBeGreaterThan(0);
  });

  it('a window opened again while the hedge runs gives the new share once it fills', async () => {
    const intent = `hc-${JSON.stringify(['hedge', HL, '0.62'])}`;
    localStorage.setItem('crossex.pendingBasket', JSON.stringify({ [intent]: { id: 'hc-1', ts: Date.now() } }));
    open();
    expect((await screen.findAllByText('Checking')).length).toBeGreaterThan(0);
    await waitFor(() => expect(dealReads).toBeGreaterThan(0));
    deals.push({ id: 'hc-1', qty: '0.62' } as DealRequest);
    known.add('hc-1');
    applyFill(0.62);
    expect(await screen.findByText(/Boros collateral hedged: 100%/, {}, { timeout: 4000 })).toBeInTheDocument();
  });

  it('an unsaved hedge is offered as a held short', async () => {
    setBook({ saveMark: false });
    function Host() {
      const [held, setHeld] = useState<HeldShort[]>([]);
      return (
        <>
          <button type="button" onClick={() => setHeld([{ symbol: HL, qty: 0.62 }])}>
            card reads the short
          </button>
          <HedgeWindow coin="BTC" heldShorts={held} onClose={() => {}} />
        </>
      );
    }
    server.use(...handlers());
    renderWithClient(<Host />);
    await hold('Short 0.62 BTC');
    expect(await screen.findByText('Shorted 0.62 BTC at 89,999.50', {}, { timeout: 4000 })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'card reads the short' }));
    expect(await screen.findByText('You have a 0.62 BTC short with no pair.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use as hedge' })).toBeInTheDocument();
    expect(screen.queryByText(/Boros collateral hedged: /)).toBeNull();
  });

  it('offers the short you already hold', async () => {
    setBook({ positions: [position(HL, -4.62)] });
    open({ held: [{ symbol: HL, qty: 0.62 }] });
    expect(await screen.findByText('You have a 0.62 BTC short with no pair.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use as hedge' })).toBeInTheDocument();
  });

  it('Use as hedge sends no order', async () => {
    setBook({ positions: [position(HL, -4.62)] });
    open({ held: [{ symbol: HL, qty: 0.62 }] });
    const use = await screen.findByRole('button', { name: 'Use as hedge' });
    await waitFor(() => expect(use).toBeEnabled());
    fireEvent.click(use);
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0].exclusions?.[perpKey(HL)]).toEqual({ qty: 0.62, at: 91000 });
    expect(deals).toHaveLength(0);
  });

  it('adds to a mark already on the symbol at a size-weighted price', async () => {
    setBook({ positions: [position(HL, -4.5)], marks: { [perpKey(HL)]: { qty: 0.2, at: PRICE } } });
    open({ held: [{ symbol: HL, qty: 0.3 }] });
    const use = await screen.findByRole('button', { name: 'Use as hedge' });
    await waitFor(() => expect(use).toBeEnabled());
    fireEvent.click(use);
    await waitFor(() => expect(patches).toHaveLength(1));
    const saved = patches[0].exclusions?.[perpKey(HL)] as { qty: number; at: number };
    expect(saved.qty).toBeCloseTo(0.5, 12);
    expect(saved.at).toBeCloseTo(90_627.907, 2);
  });

  it("a hand mark is cut to the exchange's lot", async () => {
    setBook({ positions: [position(HL, -4.62)] });
    open({ held: [{ symbol: HL, qty: 0.300004 }] });
    const use = await screen.findByRole('button', { name: 'Use as hedge' });
    await waitFor(() => expect(use).toBeEnabled());
    expect(use).toHaveClass('btn-ghost-xs');
    fireEvent.click(use);
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0].exclusions?.[perpKey(HL)]).toEqual({ qty: 0.3, at: 91000 });
  });

  it('the exchange line sits in the title', async () => {
    open();
    const heading = await screen.findByRole('heading', { name: /Hedge Boros collateral/ });
    await waitFor(() => expect(heading).toHaveTextContent('BTC · Market short on Hyperliquid'));
  });

  it('a size that is not valid shows no change', async () => {
    open();
    await waitFor(async () => expect((await sizeInput()).value).toBe('0.62'));
    fireEvent.change(await sizeInput(), { target: { value: '-1' } });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(screen.queryByText(/-\d[\d.]*%/)).toBeNull();
    expect(screen.queryByText(/161/)).toBeNull();
  });

  it('goes on with what is left', async () => {
    const onClose = vi.fn();
    setBook({ positions: [position(HL, -4.62)] });
    const first = open({ held: [{ symbol: HL, qty: 0.3 }], onClose });
    const use = await screen.findByRole('button', { name: 'Use as hedge' });
    await waitFor(() => expect(use).toBeEnabled());
    fireEvent.click(use);
    await waitFor(async () => expect((await sizeInput()).value).toBe('0.32'));
    expect(onClose).not.toHaveBeenCalled();
    first.unmount();

    setBook({ positions: [position(HL, -5)] });
    patches = [];
    open({ held: [{ symbol: HL, qty: 1 }], onClose });
    const again = await screen.findByRole('button', { name: 'Use as hedge' });
    await waitFor(() => expect(again).toBeEnabled());
    fireEvent.click(again);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(patches[0].exclusions?.[perpKey(HL)]).toEqual({ qty: 0.62, at: 91000 });
  });

  it('a failed save keeps the window open and says so', async () => {
    const onClose = vi.fn();
    setBook({ positions: [position(HL, -4.62)], failSave: true });
    open({ held: [{ symbol: HL, qty: 0.62 }], onClose });
    const use = await screen.findByRole('button', { name: 'Use as hedge' });
    await waitFor(() => expect(use).toBeEnabled());
    fireEvent.click(use);
    expect(await screen.findByText(t('app.api.saveFailed'))).toBeInTheDocument();
    await waitFor(async () => expect((await sizeInput()).value).toBe('0.62'));
    expect(onClose).not.toHaveBeenCalled();
  });
});
