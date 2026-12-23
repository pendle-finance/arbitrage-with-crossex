import { fireEvent, screen, waitFor, within } from '@testing-library/react';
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

const ROOT = '0x1111111111111111111111111111111111111111';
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
  collateral: number | 'fail';
  marks: Exclusions;
  live: string[];
  job: RebalanceView['job'];
  root: string;
}

let book: Book;
let patches: AssetPrefsPatch[];
let deals: DealRequest[];
let previews: ActionInput[][];
let marked: [string, unknown][];

function setBook(over: Partial<Book>) {
  book = { positions: [position(HL, -4)], collateral: 0.62, marks: {}, live: [], job: null, root: ROOT, ...over };
}

function handlers() {
  return [
    http.get('/api/boros/agent', () => HttpResponse.json(env(agentStatus({ configured: true, root: book.root, rootMasked: '0x1111…1111' })))),
    http.get('/api/asset-prefs/:book', () => HttpResponse.json(env({ sinceByAsset: {}, exclusions: book.marks, legSince: {} }))),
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
      onExclude={(key, value) => marked.push([key, value])}
      borosMargin={collateral === null ? null : [margin(collateral)]}
    />,
  );
}


beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: ROOT, walletUpgraded: true }));
  patches = [];
  deals = [];
  previews = [];
  marked = [];
  setBook({});
});

async function menuOf(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByText('Ungrouped positions'));
  await user.click(await screen.findByRole('button', { name: 'More actions' }));
  return screen.findByRole('menuitem', { name: 'Use as hedge' });
}

describe('AssetCard, Use as hedge', () => {
  it('a short can be the hedge', async () => {
    const user = userEvent.setup();
    setBook({ positions: [position(HL, -0.62, { entryPrice: '91000' })] });
    showCard(btcGroup([perp(HL, 'HYPERLIQUID', 'SHORT', 0.62)]));
    const item = await menuOf(user);
    await waitFor(() => expect(item).not.toHaveAttribute('aria-disabled'));
    await user.click(item);
    expect(marked).toEqual([[perpKey(HL), { qty: 0.62, at: 91_000 }]]);
    expect(deals).toHaveLength(0);
  });

  it('off while a hedge is being sent', async () => {
    const user = userEvent.setup();
    setBook({ positions: [position(HL, -0.62)], live: ['hc-1'] });
    showCard(btcGroup([perp(HL, 'HYPERLIQUID', 'SHORT', 0.62)]));
    const item = await menuOf(user);
    await waitFor(() => expect(item).toHaveAttribute('aria-disabled', 'true'));
    fireEvent.focus(item);
    expect(await screen.findByText('A hedge is being sent.', { selector: 'p' })).toBeInTheDocument();
    await user.click(item);
    expect(marked).toHaveLength(0);
  });

  it('says why a short cannot be the hedge', async () => {
    const user = userEvent.setup();
    setBook({ positions: [position(HL, -1.24)], marks: { [perpKey(HL)]: { qty: 0.62, at: PRICE } } });
    showCard(btcGroup([perp(HL, 'HYPERLIQUID', 'SHORT', 1.24)]));
    const item = await menuOf(user);
    await waitFor(() => expect(item).toHaveAttribute('aria-disabled', 'true'));
    fireEvent.focus(item);
    expect(await screen.findByText('All your BTC on Boros is hedged.', { selector: 'p' })).toBeInTheDocument();
  });

  it('a long cannot be the hedge', async () => {
    const user = userEvent.setup();
    setBook({ positions: [position(HL, 0.62)] });
    showCard(btcGroup([perp(HL, 'HYPERLIQUID', 'LONG', 0.62)]));
    await user.click(await screen.findByText('Ungrouped positions'));
    expect(await screen.findByRole('button', { name: /Close/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull();
  });

  it('adds to a mark at the price of the part not yet marked, cut to the lot', async () => {
    const user = userEvent.setup();
    setBook({ positions: [position(HL, -4.5, { entryPrice: '91000' })], collateral: 0.6200049, marks: { [perpKey(HL)]: { qty: 0.2, at: PRICE } } });
    showCard(btcGroup([perp(HL, 'HYPERLIQUID', 'SHORT', 4.5)]));
    const item = await menuOf(user);
    await waitFor(() => expect(item).not.toHaveAttribute('aria-disabled'));
    await user.click(item);
    const rest = (4.5 * 91_000 - 0.2 * PRICE) / 4.3;
    expect(marked).toHaveLength(1);
    const [key, mark] = marked[0] as [string, { qty: number; at: number }];
    expect(key).toBe(perpKey(HL));
    expect(mark.qty).toBe(0.62);
    expect(mark.at).toBeCloseTo((0.2 * PRICE + 0.42 * rest) / 0.62, 6);
  });

  it('a bigger short is marked up to the collateral', async () => {
    const user = userEvent.setup();
    setBook({ positions: [position(HL, -1)] });
    const group = btcGroup([perp(HL, 'HYPERLIQUID', 'SHORT', 1)]);
    const { unmount } = showCard(group);
    const item = await menuOf(user);
    await waitFor(() => expect(item).not.toHaveAttribute('aria-disabled'));
    await user.click(item);
    expect(marked).toEqual([[perpKey(HL), { qty: 0.62, at: PRICE }]]);
    unmount();
    book.marks = { [perpKey(HL)]: { qty: 0.62, at: PRICE } };
    showCard(group);
    await user.click(await screen.findByText('Ungrouped positions'));
    expect(await screen.findByTitle(/^0\.38 BTC/)).toBeInTheDocument();
  });

  it('Funding Bundles leaves the hedge alone', async () => {
    const user = userEvent.setup();
    const entry = 455_800 / 4.62;
    setBook({
      positions: [position(GATE, 4, { markPrice: '81000' }), position(HL, -4.62, { entryPrice: String(entry), markPrice: '81000', upnl: '81580' })],
      marks: { [perpKey(HL)]: { qty: 0.62, at: PRICE } },
    });
    const short = { ...perp(HL, 'HYPERLIQUID', 'SHORT', 4.62), entryPrice: entry, markPrice: 81_000, upnlUsd: 81_580, notionalUsd: 4.62 * 81_000 };
    showCard(btcGroup([{ ...perp(GATE, 'GATE', 'LONG', 4), markPrice: 81_000 }, short]));
    await user.click(await screen.findByRole('tab', { name: /Funding Bundles/ }));
    const bundle = screen.getAllByRole('button', { expanded: false }).find((b) => /Hyperliquid/.test(b.textContent ?? ''))!;
    await user.click(bundle);
    const row = (await screen.findByTitle('Boros collateral hedge')).closest('tr')!;
    expect(row).toHaveTextContent(/4(\.0+)? BTC/);
    expect(row).toHaveTextContent('$76,000.00');
    await user.click(within(row).getByRole('button', { name: /Close/ }));
    const hold = await screen.findByRole('button', { name: 'Close now' });
    await waitFor(() => expect(hold).toBeEnabled(), { timeout: 3_000 });
    fireEvent.pointerDown(hold);
    await waitFor(() => expect(deals).toHaveLength(1), { timeout: 3_000 });
    expect(Number(deals[0].qty)).toBeLessThanOrEqual(4);
  });
});
