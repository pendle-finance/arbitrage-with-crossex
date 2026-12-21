import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetPrefsPatch } from '../../api/queries';
import type {
  ActionInput,
  AssetBorosMargin,
  AssetGroup,
  AssetPerpOpen,
  CrossexPosition,
  DealRequest,
  PositionsResponse,
  PreviewResponse,
  RebalanceView,
  SymbolRule,
} from '../../api/types';
import { agentStatus, baseHandlers, makeDealView, makeRebalanceView, previewFor, symbolHandlers } from '../../test/fixtures';
import { env, server } from '../../test/server';
import { renderWithClient } from '../../test/utils';
import { STRATEGY_STORAGE_KEY } from '../HomeControls';
import { AssetCard } from './AssetCard';
import { deriveAsset, perpKey, type Exclusions } from './assetModel';
import { CollateralBox } from './CollateralBox';

const ROOT = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const PRICE = 90_000;
const NOW = Math.floor(Date.UTC(2026, 11, 17) / 1000);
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
const RULES = [rule(GATE, 'GATE', '0.0001', '0.0001', null), rule(HL, 'HYPERLIQUID', '0.00001', '0.00001', '10'), rule(BINANCE, 'BINANCE', '0.0001', '0.001', '50')];

const position = (symbol: string, qty: number, over: Partial<CrossexPosition> = {}): CrossexPosition => ({
  symbol,
  positionSide: 'NONE',
  positionQty: String(qty),
  positionValue: String(Math.abs(qty) * PRICE),
  entryPrice: String(PRICE),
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

const hedgeDeal = (id: string) =>
  makeDealView({ pair: { id, mode: 'OPENING', a: { contract: HL, side: 'SELL', lot: '0.00001', minSize: '0.00001', minNotional: '10', tick: '0.5' }, b: null, targetQty: '0.62', limitPrice: null } });

interface Book {
  positions: CrossexPosition[];
  collateral: number | 'fail' | 'slow';
  marks: Exclusions;
  prefs: 'ok' | 'fail' | 'unreadable';
  live: string[];
  job: RebalanceView['job'];
  root: string;
}

let book: Book;
let patches: AssetPrefsPatch[];
let deals: DealRequest[];
let previews: ActionInput[][];
let marginRead: boolean;
let prefsReads: Book['prefs'][];

async function reasonOf(name: string, text: string) {
  const shown = () => screen.queryByRole('tooltip')?.textContent?.includes(text) === true;
  for (let pass = 0; pass < 100 && !shown(); pass += 1) {
    const button = screen.queryByRole('button', { name });
    if (button) fireEvent.mouseEnter(button.parentElement as HTMLElement);
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  }
  expect(screen.getByRole('tooltip')).toHaveTextContent(text);
}

const line = (text: string) => (_: string, el: Element | null) =>
  el !== null && el.textContent === text && ![...el.children].some((child) => child.textContent === text);

function setBook(over: Partial<Book>) {
  book = { positions: [position(HL, -4)], collateral: 0.62, marks: {}, prefs: 'ok', live: [], job: null, root: ROOT, ...over };
}

function handlers() {
  return [
    http.get('/api/boros/agent', () => HttpResponse.json(env(agentStatus({ configured: true, root: book.root, rootMasked: '0x1111…1111' })))),
    http.get('/api/asset-prefs/:book', () => {
      prefsReads.push(book.prefs);
      if (book.prefs === 'fail') {
        return HttpResponse.json({ ok: false, error: { category: 'internal', message: 'disk', retryable: false } }, { status: 500 });
      }
      return HttpResponse.json(env({ sinceByAsset: {}, exclusions: book.marks, legSince: {}, ...(book.prefs === 'unreadable' ? { unreadable: true } : {}) }));
    }),
    http.patch('/api/asset-prefs/:book', async ({ request }) => {
      const patch = (await request.json()) as AssetPrefsPatch;
      patches.push(patch);
      const next: Exclusions = { ...book.marks };
      for (const [key, value] of Object.entries(patch.exclusions ?? {})) {
        if (value === null) delete next[key];
        else next[key] = value;
      }
      book.marks = next;
      return HttpResponse.json(env({ sinceByAsset: {}, exclusions: book.marks, legSince: {} }));
    }),
    http.get('/api/boros/margin/:address', () => {
      marginRead = true;
      if (book.collateral === 'slow') return new Promise<Response>((resolve) => setTimeout(() => resolve(HttpResponse.json(env({ borosMargin: [margin(0.62)] }))), 1_500));
      if (book.collateral === 'fail') {
        return HttpResponse.json({ ok: false, error: { category: 'internal', message: 'boros down', retryable: false } }, { status: 500 });
      }
      return HttpResponse.json(env({ borosMargin: [margin(book.collateral)] }));
    }),
    http.get('/api/positions', () => HttpResponse.json(env<PositionsResponse>({ positions: book.positions, exposure: [] }))),
    http.get('/api/deals', () => HttpResponse.json(env(book.live.map(hedgeDeal)))),
    http.get('/api/rebalance', () => HttpResponse.json(env<RebalanceView>(makeRebalanceView({ job: book.job })))),
    http.post('/api/preview', async ({ request }) => {
      const { actions } = (await request.json()) as { actions: ActionInput[] };
      previews.push(actions);
      return HttpResponse.json(
        env<PreviewResponse>({
          twapDefault: null,
          previews: actions.map((action, index) => {
            const symbol = action.kind === 'close-position' ? action.symbol : HL;
            const held = book.positions.find((p) => p.symbol === symbol);
            const qty = 'qty' in action && action.qty ? action.qty : String(Math.abs(Number(held?.positionQty ?? 0)));
            const mark = Number(held?.markPrice ?? PRICE);
            return previewFor(action, {
              index,
              side: 'BUY',
              type: 'LIMIT',
              tif: 'IOC',
              reduceOnly: true,
              qty,
              price: String(mark),
              estNotional: Number(qty) * mark,
              closing: { positionQty: held?.positionQty ?? '0', upnl: held?.upnl ?? '0', mark },
            });
          }),
        }),
      );
    }),
    http.post('/api/deals', async ({ request }) => {
      const body = (await request.json()) as DealRequest;
      deals.push(body);
      return HttpResponse.json(env({ id: body.id }), { status: 202 });
    }),
    ...symbolHandlers(RULES),
    ...baseHandlers(),
  ];
}

function show() {
  server.use(...handlers());
  return renderWithClient(<CollateralBox coin="BTC" heldShorts={[]} onCloseHedge={() => {}} />);
}

const perp = (symbol: string, venue: string, side: 'LONG' | 'SHORT', qty: number): AssetPerpOpen => ({
  symbol,
  venue,
  side,
  qty,
  notionalUsd: qty * PRICE,
  entryPrice: PRICE,
  markPrice: PRICE,
  leverage: 10,
  upnlUsd: 0,
  fundingUsd: 0,
  feesUsd: 0,
  imUsd: qty * 100,
  openedAt: NOW - 86_400,
});

const btcGroup = (perpOpen: AssetPerpOpen[]): AssetGroup => ({
  base: 'BTC',
  supported: true,
  priceUsd: PRICE,
  earliestSec: NOW - 864_000,
  perpOpen,
  perpClosed: [],
  borosOpen: [],
  borosHistory: [],
});

function showCard(group: AssetGroup) {
  server.use(...handlers());
  const collateral = typeof book.collateral === 'number' ? book.collateral : null;
  return renderWithClient(
    <AssetCard
      group={group}
      derived={deriveAsset(group, book.marks, 0, NOW)}
      sinceSec={0}
      windowPending={false}
      storedSinceSec={undefined}
      defaultSinceSec={null}
      backfilling={false}
      supportedCoins={['BTC']}
      onChangeSince={() => {}}
      exclusions={book.marks}
      onExclude={() => {}}
      borosMargin={collateral === null ? null : [margin(collateral)]}
    />,
  );
}

const hedgedBook = (over: Partial<Book> = {}) =>
  setBook({ positions: [position(HL, -4.62)], marks: { [perpKey(HL)]: { qty: 0.62, at: PRICE } }, ...over });

const arrow = () => screen.findByRole('button', { name: 'Boros collateral', expanded: false });

async function openBox(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await arrow());
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: ROOT, walletUpgraded: true }));
  patches = [];
  deals = [];
  previews = [];
  marginRead = false;
  prefsReads = [];
  setBook({});
});

describe('CollateralBox', () => {
  it('no hedge yet', async () => {
    show();
    expect(await screen.findByText(line('Hedged 0 of 0.62 BTC (0%)'))).toBeInTheDocument();
    expect(screen.getByText('Boros collateral')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hedge' })).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Boros collateral' })).toBeNull();
  });

  it('a hedge starts closed', async () => {
    hedgedBook();
    show();
    expect(await screen.findByText(line('Hedged 0.62 of 0.62 BTC (100%)'))).toBeInTheDocument();
    expect(await arrow()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Avg price')).toBeNull();
  });

  it('opens to the hedge row', async () => {
    const user = userEvent.setup();
    hedgedBook();
    show();
    await openBox(user);
    for (const head of ['Hedge', 'Size', 'Avg price', 'Initial margin', 'Price PnL']) {
      expect(screen.getByRole('columnheader', { name: head })).toBeInTheDocument();
    }
    expect(screen.getAllByRole('row')).toHaveLength(2);
    expect(screen.getByText(line('0.62 of 4.62 BTC'))).toBeInTheDocument();
  });

  it("the PnL uses the hedge's own price", async () => {
    const user = userEvent.setup();
    hedgedBook({ positions: [position(HL, -4.62, { entryPrice: '98658', markPrice: '81000' })] });
    show();
    await openBox(user);
    expect(screen.getByText('$5,580.00')).toBeInTheDocument();
    expect(screen.getByText('$90,000.00')).toBeInTheDocument();
  });

  it.each([
    ['$50', 0.00056, 4, '$5.04'],
    ['$6M', 66.6667, 200, '$600,000.30'],
  ])('the PnL at %s', async (_rung, size, short, pnl) => {
    const user = userEvent.setup();
    setBook({
      positions: [position(HL, -short, { markPrice: '81000' })],
      collateral: size,
      marks: { [perpKey(HL)]: { qty: size, at: PRICE } },
    });
    show();
    await openBox(user);
    expect(screen.getByText(pnl)).toBeInTheDocument();
  });

  it('shows on both tabs', async () => {
    const user = userEvent.setup();
    hedgedBook();
    showCard(btcGroup([perp(GATE, 'GATE', 'LONG', 4), perp(HL, 'HYPERLIQUID', 'SHORT', 4.62)]));
    expect(await screen.findByText('Boros collateral')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: /Funding Bundles/ }));
    expect(screen.getByText('Boros collateral')).toBeVisible();
    await user.click(screen.getByRole('tab', { name: /Fixed Rate Pairs/ }));
    expect(screen.getByText('Boros collateral')).toBeVisible();
  });

  it('Hedge shows below 99%', async () => {
    hedgedBook({ collateral: 0.66 });
    const { unmount } = show();
    expect(await screen.findByText(line('Hedged 0.62 of 0.66 BTC (94%)'))).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hedge' })).toBeInTheDocument());
    unmount();
    hedgedBook({ collateral: 0.6262 });
    show();
    expect(await screen.findByText(line('Hedged 0.62 of 0.626 BTC (99%)'))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Hedge' })).toBeNull();
  });

  it('too small to hedge says so', async () => {
    setBook({ positions: [position(BINANCE, -0.5)], collateral: 0.05, marks: { [perpKey(BINANCE)]: { qty: 0.0492, at: PRICE } } });
    show();
    const button = await screen.findByRole('button', { name: 'Hedge' });
    await reasonOf('Hedge', 'Binance takes at least 0.001 BTC');
    expect(button).toBeDisabled();
  });

  it('above 101% the share is a warning', async () => {
    hedgedBook({ collateral: 0.57 });
    show();
    const shown = await screen.findByText(line('Hedged 0.62 of 0.57 BTC (109%)'));
    expect(shown).not.toHaveClass('text-amber-400');
    expect(within(shown).getByText('109%')).toHaveClass('text-amber-400');
    expect(within(shown).getByText('0.62 of 0.57 BTC')).toHaveClass('text-ink-50');
    expect(screen.queryByRole('button', { name: 'Hedge' })).toBeNull();
  });

  it('the hover gives the loss in dollars', async () => {
    hedgedBook({ collateral: 0.66 });
    show();
    await screen.findByText(line('Hedged 0.62 of 0.66 BTC (94%)'));
    expect(screen.getByText('Boros collateral')).toHaveAttribute('title', '0.04 BTC is not hedged. If BTC falls 10%, it loses $360.');
  });

  it('the hover names the part that is too big', async () => {
    hedgedBook({ collateral: 0.57 });
    show();
    await screen.findByText(line('Hedged 0.62 of 0.57 BTC (109%)'));
    expect(screen.getByText('Boros collateral')).toHaveAttribute(
      'title',
      'The short is 0.05 BTC too big. If BTC rises 10%, that part loses $450.',
    );
  });

  it('no collateral, no box', async () => {
    setBook({ collateral: 0 });
    show();
    await waitFor(() => expect(marginRead).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText('Boros collateral')).toBeNull();
  });

  it('a hedge always has a box', async () => {
    hedgedBook({ collateral: 'fail' });
    show();
    expect(await screen.findByText('Hedged 0.62 BTC')).toBeInTheDocument();
    expect(await screen.findByText('Boros did not load')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Hedge' })).toBeNull();
  });

  it('the sizes are white and the share is dim', async () => {
    hedgedBook({ collateral: 0.66 });
    show();
    const shown = await screen.findByText(line('Hedged 0.62 of 0.66 BTC (94%)'));
    expect(within(shown).getByText('0.62 of 0.66 BTC')).toHaveClass('text-ink-50');
    expect(within(shown).getByText('94%')).not.toHaveClass('text-ink-50');
    expect(within(shown).getByText('94%')).not.toHaveClass('text-amber-400');
  });

  it('Boros did not load is a word apart from the hedge', async () => {
    hedgedBook({ collateral: 'fail' });
    show();
    await screen.findByText('Boros did not load');
    expect(screen.getByText('Hedged 0.62 BTC').textContent).toBe('Hedged 0.62 BTC Boros did not load');
  });

  it('Boros still loading is not called a failure', async () => {
    hedgedBook({ collateral: 'slow' });
    show();
    expect(await screen.findByText('Hedged 0.62 BTC')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.queryByText('Boros did not load')).toBeNull();
  });

  it.each([
    ['less than one lot', 0.000000003],
    ['below 0', -0.001],
  ])('Boros at %s is nothing to hedge', async (_case, collateral) => {
    hedgedBook({ collateral });
    show();
    expect(await screen.findByText('Short 0.62 BTC, nothing on Boros to hedge', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByText(/%\)/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Hedge' })).toBeNull();
  });

  it('dust on Boros with no hedge has no box', async () => {
    setBook({ collateral: 0.000000003 });
    show();
    await waitFor(() => expect(marginRead).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(screen.queryByText('Boros collateral')).toBeNull();
  });

  it('a failed read of the order rules says so', async () => {
    show();
    server.use(
      http.get('/api/symbols/:symbol', () =>
        HttpResponse.json({ ok: false, error: { category: 'internal', message: 'down', retryable: false } }, { status: 500 }),
      ),
    );
    await screen.findByRole('button', { name: 'Hedge' });
    await reasonOf('Hedge', 'Order rules did not load');
  });

  it('the whole head row opens the box, and Hedge does not', async () => {
    const user = userEvent.setup();
    hedgedBook({ collateral: 0.66 });
    show();
    await user.click(await screen.findByText(line('Hedged 0.62 of 0.66 BTC (94%)')));
    expect(screen.getByRole('button', { name: 'Boros collateral' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Avg price')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Boros collateral' }));
    expect(screen.queryByText('Avg price')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hedge' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Hedge' }));
    expect(await screen.findByText('Hedge Boros collateral')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Boros collateral' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('the keyboard opens the box', async () => {
    const user = userEvent.setup();
    hedgedBook();
    show();
    (await arrow()).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Boros collateral' })).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard(' ');
    expect(screen.getByRole('button', { name: 'Boros collateral' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('the part of the short that is not the hedge is dim', async () => {
    const user = userEvent.setup();
    hedgedBook();
    show();
    await openBox(user);
    const cell = screen.getByText(line('0.62 of 4.62 BTC'));
    expect(cell).toHaveClass('text-ink-400');
    expect(within(cell).getByText('0.62')).toHaveClass('text-ink-100');
  });

  it('a hedge being closed reads Closing, never Hedging', async () => {
    const user = userEvent.setup();
    hedgedBook({ collateral: 0.66, live: ['hx-1'] });
    show();
    const button = await screen.findByRole('button', { name: 'Closing' });
    expect(button).toBeDisabled();
    await reasonOf('Closing', 'A hedge is being closed.');
    expect(screen.queryByRole('button', { name: 'Hedging' })).toBeNull();
    await openBox(user);
    expect(screen.getByRole('button', { name: 'Remove from hedge' })).toBeDisabled();
    fireEvent.mouseLeave(screen.getByRole('button', { name: 'Closing' }).parentElement as HTMLElement);
    await reasonOf('Remove from hedge', 'A hedge is being closed.');
  });

  it.each([
    ['a fill', 'hc-1', 'Hedging'],
    ['a close', 'hx-1', 'Closing'],
  ])('after %s the button waits for one good read of the marks', async (_case, id, busy) => {
    setBook({ live: [id] });
    show();
    expect(await screen.findByRole('button', { name: busy })).toBeDisabled();
    book.prefs = 'fail';
    book.live = [];
    await waitFor(() => expect(prefsReads).toContain('fail'), { timeout: 8_000 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(screen.getByRole('button', { name: busy })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Hedge' })).toBeNull();
    book.prefs = 'ok';
    const button = await screen.findByRole('button', { name: 'Hedge' }, { timeout: 8_000 });
    await waitFor(() => expect(button).toBeEnabled());
  }, 20_000);

  it('a failed read of the marks keeps the Hedge window open', async () => {
    const user = userEvent.setup();
    show();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hedge' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Hedge' }));
    expect(await screen.findByText('Hedge Boros collateral')).toBeInTheDocument();
    book.live = ['hc-1'];
    await waitFor(() => expect(screen.getAllByText('Hedging').length).toBeGreaterThan(0), { timeout: 8_000 });
    book.prefs = 'unreadable';
    book.live = [];
    await waitFor(() => expect(prefsReads).toContain('unreadable'), { timeout: 8_000 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(screen.getByText('Hedge Boros collateral')).toBeInTheDocument();
  }, 25_000);

  it('a hedge with no collateral is a warning', async () => {
    hedgedBook({ collateral: 0 });
    show();
    const line = await screen.findByText('Short 0.62 BTC, nothing on Boros to hedge');
    expect(line).toHaveClass('text-amber-400');
    expect(screen.getByText('Boros collateral')).toHaveAttribute('title', 'If BTC rises 10%, it loses $5,580.');
  });

  it('the hedge is not in Excluded', async () => {
    hedgedBook();
    showCard(btcGroup([perp(GATE, 'GATE', 'LONG', 4), perp(HL, 'HYPERLIQUID', 'SHORT', 4.62)]));
    expect(await screen.findByText('Boros collateral')).toBeInTheDocument();
    expect(screen.queryByText('Excluded')).toBeNull();
  });

  it('a lone hedge is not called hedged perps', async () => {
    setBook({ positions: [position(HL, -0.62)], marks: { [perpKey(HL)]: { qty: 0.62, at: PRICE } } });
    showCard(btcGroup([perp(HL, 'HYPERLIQUID', 'SHORT', 0.62)]));
    expect(await screen.findByText('Boros collateral')).toBeInTheDocument();
    expect(screen.queryByText(/Perps hedged/)).toBeNull();
  });

  it('off until the mark is read', async () => {
    hedgedBook({ collateral: 0.66, live: ['hc-1'] });
    show();
    const button = await screen.findByRole('button', { name: 'Hedging' });
    expect(button).toBeDisabled();
  });

  it('a hedge the server has not taken yet keeps the button off, for 30 s at most', async () => {
    setBook({});
    const intent = `hc-${JSON.stringify(['hedge', HL, '0.62'])}`;
    localStorage.setItem('crossex.pendingBasket', JSON.stringify({ [intent]: { id: 'hc-1', ts: Date.now() - 27_000 } }));
    show();
    expect(await screen.findByRole('button', { name: 'Hedging' })).toBeDisabled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Hedge' })).toBeEnabled(), { timeout: 8_000 });
  }, 12_000);

  it('a refused hedge gives the button back', async () => {
    setBook({ live: ['hc-1'] });
    show();
    expect(await screen.findByRole('button', { name: 'Hedging' })).toBeDisabled();
    book.live = [];
    const button = await screen.findByRole('button', { name: 'Hedge' }, { timeout: 8_000 });
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.getByText(line('Hedged 0 of 0.62 BTC (0%)'))).toBeInTheDocument();
  }, 12_000);

  it('a watched wallet cannot hedge', async () => {
    const user = userEvent.setup();
    localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: OTHER, walletUpgraded: true }));
    hedgedBook({ collateral: 0.66 });
    show();
    await screen.findByText(line('Hedged 0.62 of 0.66 BTC (94%)'));
    expect(screen.queryByRole('button', { name: 'Hedge' })).toBeNull();
    await openBox(user);
    expect(screen.queryByRole('button', { name: 'Remove from hedge' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close position' })).toBeNull();
  });

  it('a wallet with no Boros login cannot hedge', async () => {
    const user = userEvent.setup();
    hedgedBook({ collateral: 0.66 });
    server.use(http.get('/api/boros/agent', () => HttpResponse.json(env(agentStatus()))), ...handlers());
    renderWithClient(<CollateralBox coin="BTC" heldShorts={[]} onCloseHedge={() => {}} />);
    await screen.findByText(line('Hedged 0.62 of 0.66 BTC (94%)'));
    expect(screen.queryByRole('button', { name: 'Hedge' })).toBeNull();
    await openBox(user);
    expect(screen.queryByRole('button', { name: 'Remove from hedge' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close position' })).toBeNull();
  });

  it('no hedge while a run is stopped', async () => {
    const job = { status: 'halted', paused: false, kind: 'realize', goal: 'realize', realize: { legs: [{ base: 'BTC' }] } } as unknown as RebalanceView['job'];
    setBook({ job });
    show();
    const button = await screen.findByRole('button', { name: 'Hedge' });
    await reasonOf('Hedge', 'Realize uPnL has not finished. Finish or abandon it first.');
    expect(button).toBeDisabled();
  });

  it('Remove from hedge closes nothing', async () => {
    const user = userEvent.setup();
    hedgedBook();
    show();
    await openBox(user);
    await user.click(screen.getByRole('button', { name: 'Remove from hedge' }));
    await waitFor(() => expect(patches).toEqual([{ exclusions: { [perpKey(HL)]: null } }]));
    expect(await screen.findByText(line('Hedged 0 of 0.62 BTC (0%)'))).toBeInTheDocument();
    expect(deals).toHaveLength(0);
  });

  it('the hedge row has two buttons', async () => {
    const user = userEvent.setup();
    hedgedBook();
    show();
    await openBox(user);
    const row = screen.getAllByRole('row')[1];
    expect(within(row).getAllByRole('button').map((b) => b.textContent)).toEqual(['Remove from hedge', 'Close position']);
  });

  it('a hedge close always sends its size', async () => {
    const user = userEvent.setup();
    setBook({ positions: [position(HL, -0.62)], marks: { [perpKey(HL)]: { qty: 0.62, at: PRICE } } });
    showCard(btcGroup([perp(HL, 'HYPERLIQUID', 'SHORT', 0.62)]));
    await openBox(user);
    await user.click(screen.getByRole('button', { name: 'Close position' }));
    const hold = await screen.findByRole('button', { name: 'Close now' });
    await waitFor(() => expect(hold).toBeEnabled(), { timeout: 3_000 });
    fireEvent.pointerDown(hold);
    await waitFor(() => expect(deals).toHaveLength(1), { timeout: 3_000 });
    expect(deals[0].id).toMatch(/^hx-/);
    expect(deals[0].qty).toBe('0.62');
  });

  it('the close window shows the same profit', async () => {
    const user = userEvent.setup();
    hedgedBook({ positions: [position(HL, -4.62, { entryPrice: '98658', markPrice: '81000', upnl: '81580' })] });
    showCard(btcGroup([perp(HL, 'HYPERLIQUID', 'SHORT', 4.62)]));
    await openBox(user);
    await user.click(screen.getByRole('button', { name: 'Close position' }));
    await screen.findByRole('button', { name: 'Close now' });
    await waitFor(() => expect(screen.getAllByText(/\$5,580/).length).toBeGreaterThan(1));
  });

  it('the per-leg breakdown leaves the hedge out, as the total does', async () => {
    const user = userEvent.setup();
    hedgedBook({ positions: [position(HL, -4.62, { entryPrice: '98658', markPrice: '81000', upnl: '81580' })] });
    showCard(btcGroup([{ ...perp(HL, 'HYPERLIQUID', 'SHORT', 4.62), entryPrice: 98_658, markPrice: 81_000, upnlUsd: 81_580 }]));
    await user.click(await screen.findByRole('button', { name: 'BTC PnL breakdown' }));
    await user.click(await screen.findByRole('button', { name: 'Per-leg breakdown' }));
    const modal = await screen.findByRole('dialog');
    expect(within(modal).getAllByText(/\$76,000/).length).toBeGreaterThan(0);
    expect(within(modal).queryByText(/\$81,580/)).toBeNull();
  });

  it('the per-leg breakdown keeps the pair profit left in a short that is all hedge', async () => {
    const user = userEvent.setup();
    setBook({ positions: [position(HL, -0.62, { entryPrice: '98658', markPrice: '81000', upnl: '10947.96' })], marks: { [perpKey(HL)]: { qty: 0.62, at: PRICE } } });
    showCard(btcGroup([{ ...perp(HL, 'HYPERLIQUID', 'SHORT', 0.62), entryPrice: 98_658, markPrice: 81_000, upnlUsd: 10_947.96 }]));
    await user.click(await screen.findByRole('button', { name: 'BTC PnL breakdown' }));
    await user.click(await screen.findByRole('button', { name: 'Per-leg breakdown' }));
    const modal = await screen.findByRole('dialog');
    expect(within(modal).getAllByText(/\$5,367\.96/).length).toBeGreaterThan(1);
    expect(within(modal).queryByText(/\$10,947\.96/)).toBeNull();
  });

  it('the per-leg breakdown counts all the funding and fees of a hedged short, so the table adds up', async () => {
    const user = userEvent.setup();
    hedgedBook();
    showCard(btcGroup([{ ...perp(HL, 'HYPERLIQUID', 'SHORT', 4.62), fundingUsd: 46.2, feesUsd: 4.62 }]));
    await user.click(await screen.findByRole('button', { name: 'BTC PnL breakdown' }));
    await user.click(await screen.findByRole('button', { name: 'Per-leg breakdown' }));
    const modal = await screen.findByRole('dialog');
    const row = within(modal).getByText(/is collateral hedge/).closest('tr') as HTMLElement;
    expect(row).toHaveTextContent('0.62 BTC is collateral hedge (price PnL $0.00 not counted)');
    expect(within(row).getByText('$46.20')).toBeInTheDocument();
    expect(within(row).getByText('$4.62')).toBeInTheDocument();
    const total = within(modal).getAllByText('Total')[0].closest('tr') as HTMLElement;
    expect(within(total).getByText('$46.20')).toBeInTheDocument();
    expect(within(total).getByText('$4.62')).toBeInTheDocument();
  });

  it('sizes below one show 3 significant figures, sizes above follow the token tiers', async () => {
    hedgedBook({ collateral: 0.02103125, positions: [position(HL, -0.121)], marks: { [perpKey(HL)]: { qty: 0.021, at: PRICE } } });
    const { unmount } = show();
    expect(await screen.findByText(line('Hedged 0.021 of 0.021 BTC (99.9%)'))).toBeInTheDocument();
    unmount();
    hedgedBook({ collateral: 12.34567, positions: [position(HL, -20)], marks: { [perpKey(HL)]: { qty: 12.3, at: PRICE } } });
    show();
    expect(await screen.findByText(line('Hedged 12.3 of 12.35 BTC (99.6%)'))).toBeInTheDocument();
  });

  it('the hedge row shows its funding and fees, as the totals count them', async () => {
    const user = userEvent.setup();
    hedgedBook();
    showCard(btcGroup([{ ...perp(HL, 'HYPERLIQUID', 'SHORT', 4.62), fundingUsd: 46.2, feesUsd: 4.62 }]));
    await openBox(user);
    const table = screen.getByRole('columnheader', { name: 'Avg price' }).closest('table') as HTMLElement;
    const row = within(table).getAllByRole('row')[1];
    expect(within(row).getByText('$6.20')).toBeInTheDocument();
    expect(within(row).getByText('$0.62')).toBeInTheDocument();
    for (const head of ['Funding', 'Fees']) expect(within(table).getByRole('columnheader', { name: head })).toBeInTheDocument();
  });

  it("a hedged short's funding and fees sit in its venue's bundle, so the bundles foot", async () => {
    const user = userEvent.setup();
    hedgedBook();
    showCard(
      btcGroup([
        { ...perp(GATE, 'GATE', 'LONG', 4), fundingUsd: -20, feesUsd: 4 },
        { ...perp(HL, 'HYPERLIQUID', 'SHORT', 4.62), fundingUsd: 46.2, feesUsd: 4.62 },
      ]),
    );
    await user.click(await screen.findByRole('tab', { name: /Funding Bundles/ }));
    const hl = screen.getByText('incl. $6.20 from Boros balance hedge').closest('td') as HTMLElement;
    expect(within(hl).getByText('$46.20')).toBeInTheDocument();
    expect(hl).toHaveAttribute('title', expect.stringContaining('−$4.62'));
  });

  it("the breakdown's net carry per venue counts the hedged short's funding, as its table does", async () => {
    const user = userEvent.setup();
    hedgedBook();
    showCard(
      btcGroup([
        { ...perp(GATE, 'GATE', 'LONG', 4), fundingUsd: -20 },
        { ...perp(HL, 'HYPERLIQUID', 'SHORT', 4.62), fundingUsd: 46.2 },
      ]),
    );
    await user.click(await screen.findByRole('button', { name: 'BTC PnL breakdown' }));
    await user.click(await screen.findByRole('button', { name: 'Per-leg breakdown' }));
    const modal = await screen.findByRole('dialog');
    const line = within(modal).getByText('Net carry by venue').parentElement as HTMLElement;
    expect(line).toHaveTextContent('Hyperliquid $46.20');
    expect(line).toHaveTextContent('Gate -$20.00');
  });

  it('a venue holding only a hedge short still has its bundle', async () => {
    const user = userEvent.setup();
    setBook({ positions: [position(HL, -0.62)], marks: { [perpKey(HL)]: { qty: 0.62, at: PRICE } } });
    showCard(btcGroup([{ ...perp(HL, 'HYPERLIQUID', 'SHORT', 0.62), fundingUsd: 6.2, feesUsd: 0.62 }]));
    await user.click(await screen.findByRole('tab', { name: /Funding Bundles/ }));
    const cell = screen.getByText('incl. $6.20 from Boros balance hedge').closest('td') as HTMLElement;
    expect(within(cell).getByText('$6.20')).toBeInTheDocument();
  });

  it('a hedge-only bundle shows the hedge short as its row, and is no funding bundle', async () => {
    const user = userEvent.setup();
    setBook({ positions: [position(GATE, 4), position(HL, -0.62)], marks: { [perpKey(HL)]: { qty: 0.62, at: PRICE } } });
    showCard(
      btcGroup([
        { ...perp(GATE, 'GATE', 'LONG', 4), upnlUsd: 30 },
        { ...perp(HL, 'HYPERLIQUID', 'SHORT', 0.62), fundingUsd: 6.2, feesUsd: 0.62, upnlUsd: -12 },
      ]),
    );
    const tab = (await screen.findAllByRole('tab', { name: /Funding Bundles/ }))[0];
    expect(tab).toHaveAccessibleName(/^Funding Bundles\s*1$/);
    await user.click(tab);
    // The Gate bundle is the only funding bundle: no cross-venue caption.
    const gateTrade = screen.getByText('$30.00').closest('td') as HTMLElement;
    expect(gateTrade.getAttribute('title')).not.toContain('Offsets across venues');
    const hlHead = screen.getByText('incl. $6.20 from Boros balance hedge').closest('tr') as HTMLElement;
    expect(within(hlHead).getByText('Boros balance hedge')).toBeInTheDocument();
    await user.click(within(hlHead).getByRole('button', { expanded: false }));
    const legRow = screen.getAllByText('Boros balance hedge').map((el) => el.closest('tr')).find((tr) => tr !== hlHead) as HTMLElement;
    expect(legRow).toHaveTextContent('0.62 BTC');
    expect(within(legRow).getByText('$6.20')).toBeInTheDocument();
    expect(legRow).not.toHaveTextContent('-$12.00');
  });

  it('the hedge close is one market order', async () => {
    const user = userEvent.setup();
    hedgedBook({ positions: [position(HL, -4.62, { markPrice: '81000' })] });
    showCard(btcGroup([perp(HL, 'HYPERLIQUID', 'SHORT', 4.62)]));
    await openBox(user);
    await user.click(screen.getByRole('button', { name: 'Close position' }));
    const hold = await screen.findByRole('button', { name: 'Close now' });
    expect(screen.queryByText(/TWAP/)).toBeNull();
    await waitFor(() => expect(hold).toBeEnabled(), { timeout: 3_000 });
    fireEvent.pointerDown(hold);
    await waitFor(() => expect(deals).toHaveLength(1), { timeout: 3_000 });
    expect(deals[0].b).toBeNull();
    expect(deals[0]).not.toHaveProperty('twap');
    expect(deals[0].qty).toBe('0.62');
  });

  it('the close window stays open when the whole short is gone', async () => {
    const user = userEvent.setup();
    setBook({ collateral: 0, positions: [position(HL, -0.62)], marks: { [perpKey(HL)]: { qty: 0.62, at: PRICE } } });
    showCard(btcGroup([perp(HL, 'HYPERLIQUID', 'SHORT', 0.62)]));
    await openBox(user);
    await user.click(screen.getByRole('button', { name: 'Close position' }));
    await screen.findByRole('button', { name: 'Close now' });
    book.positions = [];
    await waitFor(() => expect(screen.queryByText('Boros collateral')).toBeNull(), { timeout: 12_000 });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  }, 20_000);
});
