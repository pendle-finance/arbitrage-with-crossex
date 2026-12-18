import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import type { RealizeLeg, RealizeMargin, RealizePlan, RealizeTwap, RebalanceView, TwapPlanView } from '../api/types';
import { ToastProvider } from '../components/Toast';
import { fmtUsd, num, sigGrouped } from '../lib/fmt';
import { CONVERT_TO, poolKey, sizeText, WALLET_LABEL } from './rebalanceCopy';
import { keyOf } from './RebalanceHovers';
import { accountBodies, accountHandler, realizeCustomPlan, rebalanceViews, transferHandler, transferViews, whaleRebalanceViews } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { RealizeTab } from './RealizeTab';
import { capOf, costOf, legCostsOf, shownCostOf, twapQueryOf } from './realizeTabCost';
import { TrackedAddressProvider } from './trackedAddress';
import { shownTwapDuration } from '../test/twapDuration';
import { twapImpactFigures, twapSplits } from '../test/twapImpact';

type Body = { kind?: string; costUsd?: number; route?: string; thenCostUsd?: number; maker?: unknown; twap?: Record<string, unknown>; realizeShown?: unknown };

const planOf = (slices: number, sliceQty: string, lastQty: string): TwapPlanView => ({
  slices,
  sliceQty,
  lastQty,
  intervalSec: 300,
  durationSec: slices * 300,
  takerAfterSec: 240,
});

function twapOf(legs: RealizeLeg[], counts: number[], totalUsd: number): RealizeTwap {
  const slices = counts.reduce((sum, n) => sum + n, 0);
  return {
    plan: planOf(slices, String(legs[0]!.qty / counts[0]!), String(legs[0]!.qty / counts[0]!)),
    refusal: null,
    price: 3200,
    legs: legs.map((leg, i) => ({ symbol: leg.symbol, slices: counts[i]!, plan: planOf(counts[i]!, String(leg.qty / counts[i]!), String(leg.qty / counts[i]!)) })),
    estimates: { maker: { feeUsd: totalUsd * 0.8, impactUsd: totalUsd * 0.2, totalUsd }, market: { feeUsd: totalUsd, impactUsd: totalUsd * 0.5, totalUsd: totalUsd * 1.5 } },
  };
}

function render(view: RebalanceView, twap: (search: URLSearchParams) => RealizeTwap) {
  const asked: URLSearchParams[] = [];
  const sent: Body[] = [];
  server.use(
    transferHandler(transferViews.spotZero),
    accountHandler(accountBodies.accountA),
    http.get('/api/positions', () => HttpResponse.json(env({ positions: [], exposure: [] }))),
    http.get('/api/rebalance', ({ request }) => {
      const search = new URL(request.url).searchParams;
      asked.push(search);
      const realizeTwap = search.has('twapSlices') ? { clearDebt: twap(search), all: twap(search), custom: null } : null;
      return HttpResponse.json(env({ ...view, realizeTwap }));
    }),
    http.post('/api/rebalance', async ({ request }) => {
      sent.push((await request.json()) as Body);
      return HttpResponse.json(env({ id: 'real0001' }));
    }),
  );
  renderWithClient(<RealizeTab view={view} holdMs={50} lock={null} onTab={vi.fn()} onStarted={vi.fn()} />);
  return { asked, sent };
}

const stepList = (): HTMLElement => {
  const fold = screen.queryByRole('button', { name: 'Show steps' });
  if (fold) fireEvent.click(fold);
  return screen.getByRole('button', { name: 'Hide steps' }).closest('div')!.parentElement!.querySelector('ol')!;
};

/** The TWAP header: the switch, the verdict on the right, the impact line under it. */
const twapHeader = (): HTMLElement => screen.getByRole('switch', { name: 'TWAP' }).closest('div.flex-col') as HTMLElement;

/** The "Splits order execution" line under the TWAP switch; its hover holds the price impact. */
const twapImpactRow = (): Element | null => {
  const splits = twapSplits();
  return splits && twapHeader().contains(splits) ? splits : null;
};

/** The verdict on the right of the TWAP switch: what slicing saves. */
const twapVerdict = (): Element | null =>
  within(twapHeader()).queryByText(/^(Saves \$|Little gain$|Book too thin to price$)/);

const withLegs = (view: RebalanceView, legs: RealizeLeg[]): RebalanceView => ({
  ...view,
  realize: { ...view.realize!, clearDebt: { ...view.realize!.clearDebt!, legs }, all: { ...view.realize!.all!, legs } },
});

describe('RealizeTab TWAP', () => {
  it('the toggle sends duration and slices to the plan, and twap with its cost to the start', async () => {
    const owner = rebalanceViews.ownerAccount;
    const lead = owner.realize!.clearDebt!.legs[0]!;
    const { asked, sent } = render(owner, () => twapOf([lead], [12], 41.5));
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
    await waitFor(() => expect(asked.some((q) => q.get('twapDurationSec') === '3600' && q.get('twapSlices') === '12')).toBe(true));
    const hold = await screen.findByRole('button', { name: 'Hold to realize · TWAP 1h' });
    await waitFor(() => expect(hold).toBeEnabled());
    expect(screen.getByRole('textbox', { name: 'Slices' })).toHaveValue('12');
    fireEvent.pointerDown(hold);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.kind).toBe('realize');
    expect(sent[0]!.maker).toBeUndefined();
    expect(sent[0]!.costUsd).toBeCloseTo(41.5, 6);
    expect(sent[0]!.twap).toMatchObject({ durationSec: 3600, slices: 12 });
    expect(sent[0]!.twap).not.toHaveProperty('takerAfterSec');
    expect(sent[0]!.realizeShown).toEqual(owner.realize!.clearDebt!.legs.map((leg) => ({ symbol: leg.symbol, at: leg.margin?.at ?? null, firstQty: leg.margin?.firstQty ?? null })));
  });

  it('with TWAP off, a Limit realize sends the 5 min taker time the settings show', async () => {
    const owner = rebalanceViews.ownerAccount;
    const { sent } = render(owner, () => twapOf([owner.realize!.clearDebt!.legs[0]!], [12], 41.5));
    expect(await screen.findByText(/Taker 5m/)).toBeInTheDocument();
    const hold = await screen.findByRole('button', { name: /^Hold to realize/ });
    await waitFor(() => expect(hold).toBeEnabled());
    fireEvent.pointerDown(hold);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.twap).toBeUndefined();
    expect(sent[0]!.maker).toEqual({ takerAfterSec: 300, repegBehindBp: 5 });
  });

  it('the plan is asked again with the order setting and no taker-after until the trader picks one, and again when the trader picks Market', async () => {
    const owner = rebalanceViews.ownerAccount;
    const { asked } = render(owner, () => twapOf([owner.realize!.clearDebt!.legs[0]!], [12], 41.5));
    await waitFor(() => expect(asked.some((q) => q.get('realizeExec') === 'maker' && !q.has('realizeTakerAfterSec'))).toBe(true));
    await userEvent.click(within(screen.getByRole('radiogroup', { name: 'How to fill' })).getAllByRole('radio')[1]!);
    await waitFor(() => expect(asked.some((q) => q.get('realizeExec') === 'market' && !q.has('realizeTakerAfterSec'))).toBe(true));
  });

  it('with Limit + hedge, TWAP on and Taker after not picked, the plan is still asked with the order setting, so the close is priced as maker', async () => {
    const owner = rebalanceViews.ownerAccount;
    const { asked } = render(owner, () => twapOf([owner.realize!.clearDebt!.legs[0]!], [12], 41.5));
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
    await waitFor(() => expect(asked.some((q) => q.has('twapSlices') && q.get('realizeExec') === 'maker' && !q.has('realizeTakerAfterSec'))).toBe(true));
  });

  it('Market sends twap at the Market span, with no maker settings and the market estimate', async () => {
    const owner = rebalanceViews.ownerAccount;
    const lead = owner.realize!.clearDebt!.legs[0]!;
    const { sent } = render(owner, () => twapOf([lead], [12], 41.5));
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
    await userEvent.click(within(screen.getByRole('radiogroup', { name: 'How to fill' })).getAllByRole('radio')[1]!);
    await waitFor(() => expect(shownTwapDuration()).toBe('12m'));
    const hold = await screen.findByRole('button', { name: 'Hold to realize · TWAP 1h' });
    await waitFor(() => expect(hold).toBeEnabled());
    fireEvent.pointerDown(hold);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.costUsd).toBeCloseTo(62.25, 6);
    expect(sent[0]!.twap).toEqual({ durationSec: 720, slices: 12 });
  });

  describe('price impact line', () => {
    const impactRow = twapImpactRow;
    const impactView = (pastBook: boolean): RebalanceView => {
      const owner = rebalanceViews.ownerAccount;
      const lead: RealizeLeg = { ...owner.realize!.clearDebt!.legs[0]!, closeImpactUsd: 15, reopenImpactUsd: 25 };
      const estimates = { maker: { feeUsd: 5, impactUsd: 25, totalUsd: 30 }, market: { feeUsd: 5, impactUsd: 40, totalUsd: 45 } };
      const view = withLegs(owner, [lead]);
      const whole = { ...view.realize!.slices.clearDebt!, impactUsd: 15, reopenImpactUsd: 25, pastBook };
      return { ...view, realize: { ...view.realize!, slices: { ...view.realize!.slices, clearDebt: whole, all: whole }, clearDebt: { ...view.realize!.clearDebt!, estimates }, all: { ...view.realize!.all!, estimates } } };
    };

    it('shows the one-order and the sliced figure for Maker + taker and for Taker + taker', async () => {
      const view = impactView(false);
      render(view, () => twapOf(view.realize!.clearDebt!.legs, [12], 40));
      await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
      await waitFor(() => expect(impactRow()).not.toBeNull());
      expect(await twapImpactFigures()).toBe('$25.00$8.00');
      await userEvent.click(within(screen.getByRole('radiogroup', { name: 'How to fill' })).getAllByRole('radio')[1]!);
      await waitFor(async () => expect(await twapImpactFigures()).toBe('$40.00$20.00'));
    });

    it('says the book is too thin when one order runs past it', async () => {
      const view = impactView(true);
      render(view, () => twapOf(view.realize!.clearDebt!.legs, [12], 40));
      await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
      expect(await screen.findByText('Book too thin to price')).toBeInTheDocument();
    });

    const renderOwn = (pastBook: boolean) => {
      const view = impactView(false);
      const tab = view.realize!;
      const impact = twapOf(tab.clearDebt!.legs, [12], 40);
      server.use(
        transferHandler(transferViews.spotZero),
        accountHandler(accountBodies.accountA),
        http.get('/api/positions', () => HttpResponse.json(env({ positions: [], exposure: [] }))),
        http.get('/api/rebalance', ({ request }) => {
          const usd = Number(new URL(request.url).searchParams.get('realizeUsd') ?? 0);
          const custom = usd > 0 ? { ...tab.clearDebt! } : null;
          const slices = { ...tab.slices, all: { ...tab.slices.all!, reopenImpactUsd: 77 }, custom: custom ? { ...tab.slices.clearDebt!, reopenImpactUsd: 66, pastBook } : null };
          return HttpResponse.json(env({ ...view, realize: { ...tab, custom, slices }, realizeTwap: null, realizeImpact: { clearDebt: null, all: impact, custom: custom ? impact : null } }));
        }),
      );
      renderWithClient(<RealizeTab view={view} holdMs={50} lock={null} onTab={vi.fn()} onStarted={vi.fn()} />);
    };

    it('Custom shows the one-order figure from its own orders and the sliced figure', async () => {
      renderOwn(false);
      await typeCustom('100');
      await waitFor(() => expect(impactRow()).not.toBeNull(), { timeout: 3000 });
      await waitFor(async () => expect(await twapImpactFigures()).toBe('$66.00$8.00'), { timeout: 3000 });
    });

    it('All shows the one-order figure from its own orders while Debt has legs', async () => {
      renderOwn(false);
      await userEvent.click(await screen.findByRole('radio', { name: /^All/ }));
      await waitFor(() => expect(impactRow()).not.toBeNull(), { timeout: 3000 });
      await waitFor(async () => expect(await twapImpactFigures()).toBe('$77.00$8.00'), { timeout: 3000 });
    });

    it('Custom says the book is too thin when one order runs past it', async () => {
      renderOwn(true);
      await typeCustom('100');
      expect(await screen.findByText('Book too thin to price', {}, { timeout: 3000 })).toBeInTheDocument();
    });
  });

  it('two legs show one slice count per leg', async () => {
    const owner = rebalanceViews.ownerAccount;
    const eth = owner.realize!.clearDebt!.legs[0]!;
    const btc: RealizeLeg = { ...eth, symbol: 'GATE_FUTURE_BTC_USDT', exchange: 'GATE', base: 'BTC', qty: 0.4, positionQty: 1.2 };
    render(withLegs(owner, [eth, btc]), () => twapOf([eth, btc], [8, 4], 50));
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
    expect(await screen.findByText('BTC · Gate')).toBeInTheDocument();
    expect(screen.getByText(`ETH · ${eth.exchange === 'GATE' ? 'Gate' : 'Hyperliquid'}`)).toBeInTheDocument();
    expect(screen.getByText('Slices 8')).toBeInTheDocument();
    expect(screen.getByText('Slices 4')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Slices' })).toHaveValue('12');
  });

  it('the price impact shows no percent, for both legs and in Taker + taker', async () => {
    const owner = rebalanceViews.ownerAccount;
    const eth = owner.realize!.clearDebt!.legs[0]!;
    const btc: RealizeLeg = { ...eth, symbol: 'GATE_FUTURE_BTC_USDT', exchange: 'GATE', base: 'BTC', qty: 0.4, positionQty: 1.2 };
    render(withLegs(owner, [eth, btc]), () => twapOf([eth, btc], [8, 4], 50));
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
    await waitFor(() => expect(twapImpactRow()).not.toBeNull());
    expect(twapHeader()).not.toHaveTextContent(/%/);
    expect(await twapImpactFigures()).not.toMatch(/%/);
    await userEvent.click(within(screen.getByRole('radiogroup', { name: 'How to fill' })).getAllByRole('radio')[1]!);
    await waitFor(() => expect(twapImpactRow()).not.toBeNull());
    expect(twapHeader()).not.toHaveTextContent(/%/);
    expect(await twapImpactFigures()).not.toMatch(/%/);
  });

  it('with TWAP off, shows the price impact TWAP would give from the plain plan read', async () => {
    const owner = rebalanceViews.ownerAccount;
    const impact = twapOf([owner.realize!.clearDebt!.legs[0]!], [12], 0.05);
    server.use(
      transferHandler(transferViews.spotZero),
      accountHandler(accountBodies.accountA),
      http.get('/api/positions', () => HttpResponse.json(env({ positions: [], exposure: [] }))),
      http.get('/api/rebalance', () => HttpResponse.json(env({ ...owner, realizeTwap: null, realizeImpact: { clearDebt: impact, all: impact, custom: null } }))),
    );
    renderWithClient(<RealizeTab view={owner} holdMs={50} lock={null} onTab={vi.fn()} onStarted={vi.fn()} />);
    await waitFor(() => expect(twapImpactRow()).not.toBeNull(), { timeout: 3000 });
    expect(await twapImpactFigures()).toMatch(/\$/);
    expect(twapVerdict()).toHaveClass('opacity-80');
    expect(screen.getByRole('switch', { name: 'TWAP' })).toHaveAttribute('aria-checked', 'false');
  });

  it('with TWAP off and no impact read, shows no price impact line', async () => {
    const owner = rebalanceViews.ownerAccount;
    render(owner, () => twapOf(owner.realize!.clearDebt!.legs, [12], 41.5));
    await screen.findByRole('button', { name: 'Hold to realize' });
    expect(twapImpactRow()).toBeNull();
    expect(twapVerdict()).toBeNull();
  });

  it('shows the size of the TWAP plan, not the plan without TWAP', async () => {
    const owner = rebalanceViews.ownerAccount;
    const lead = owner.realize!.clearDebt!.legs[0]!;
    const twapLead: RealizeLeg = { ...lead, qty: 7.77, positionQty: Math.max(lead.positionQty, 7.77) };
    const twapped = withLegs(owner, [twapLead]);
    const asked: URLSearchParams[] = [];
    server.use(
      transferHandler(transferViews.spotZero),
      accountHandler(accountBodies.accountA),
      http.get('/api/positions', () => HttpResponse.json(env({ positions: [], exposure: [] }))),
      http.get('/api/rebalance', ({ request }) => {
        const search = new URL(request.url).searchParams;
        asked.push(search);
        if (!search.has('twapSlices')) return HttpResponse.json(env({ ...owner, realizeTwap: null }));
        const realizeTwap = { clearDebt: twapOf([twapLead], [12], 41.5), all: twapOf([twapLead], [12], 41.5), custom: null };
        return HttpResponse.json(env({ ...twapped, realizeTwap }));
      }),
    );
    renderWithClient(<RealizeTab view={owner} holdMs={50} lock={null} onTab={vi.fn()} onStarted={vi.fn()} />);
    stepList();
    expect(screen.queryByText(/7\.77 of/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
    await waitFor(() => expect(asked.some((q) => q.has('twapSlices'))).toBe(true));
    expect(await screen.findByText(/7\.77 of/)).toBeInTheDocument();
  });

  it('a refused TWAP plan blocks the hold', async () => {
    const owner = rebalanceViews.ownerAccount;
    const lead = owner.realize!.clearDebt!.legs[0]!;
    const refused = (): RealizeTwap => ({ ...twapOf([lead], [12], 41.5), plan: null, estimates: null, refusal: { field: 'interval', text: 'Interval at least 1m.', fix: null } });
    render(owner, refused);
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
    expect(await screen.findByText(/^At most \d+ slices: interval at least 1m\.$/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hold to realize' })).toBeDisabled();
  });

  it('a $6M realize sends the whale TWAP estimate', async () => {
    const whale = whaleRebalanceViews.realizeWhale;
    const lead = whale.realize!.clearDebt!.legs[0]!;
    const { sent } = render(whale, () => twapOf([lead], [12], 6_480.25));
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
    const hold = await screen.findByRole('button', { name: 'Hold to realize · TWAP 1h' });
    await waitFor(() => expect(hold).toBeEnabled());
    fireEvent.pointerDown(hold);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.costUsd).toBeCloseTo(6_480.25, 6);
  });
});

function renderCustom(view: RebalanceView, customOf: (usd: number) => RealizePlan, gate: { wait: Promise<void> | null } = { wait: null }) {
  const sent: (Body & { realizeUsd?: number; realizeTarget?: string })[] = [];
  server.use(
    transferHandler(transferViews.spotZero),
    accountHandler(accountBodies.accountA),
    http.get('/api/positions', () => HttpResponse.json(env({ positions: [], exposure: [] }))),
    http.get('/api/rebalance', async ({ request }) => {
      const usd = Number(new URL(request.url).searchParams.get('realizeUsd') ?? 0);
      if (gate.wait) await gate.wait;
      return HttpResponse.json(env({ ...view, realize: { ...view.realize!, custom: usd > 0 ? customOf(usd) : null }, realizeTwap: null }));
    }),
    http.post('/api/rebalance', async ({ request }) => {
      sent.push((await request.json()) as Body & { realizeUsd?: number });
      return HttpResponse.json(env({ id: 'real0002' }));
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false, refetchOnWindowFocus: false } } });
  rtlRender(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <TrackedAddressProvider>
          <RealizeTab view={view} holdMs={50} lock={null} onTab={vi.fn()} onStarted={vi.fn()} />
        </TrackedAddressProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { sent, client };
}

async function typeCustom(text: string) {
  const box = screen.getByRole('textbox', { name: 'Amount to realize' });
  await userEvent.clear(box);
  await userEvent.type(box, text);
}

describe('RealizeTab amounts', () => {
  it('Maker + taker shows Price drift inside Total cost and sends it; Taker + taker shows none', async () => {
    const owner = rebalanceViews.ownerAccount;
    const lead = owner.realize!.clearDebt!.legs[0]!;
    const legs = [{ ...lead, convert: null, closeFeeUsd: 8, closeMakerFeeUsd: 2, reopenFeeUsd: 8, closeImpactUsd: 1, reopenImpactUsd: 1, driftUsd: 5.96 }];
    const plan: RealizePlan = { legs, refused: null, estimates: { maker: { feeUsd: 10, impactUsd: 1, totalUsd: 11 }, market: { feeUsd: 16, impactUsd: 2, totalUsd: 18 } } };
    const { sent } = render({ ...owner, realize: { ...owner.realize!, clearDebt: plan, all: plan, slices: { clearDebt: null, all: null, custom: null } } }, () => twapOf([lead], [12], 41.5));
    const rowOf = (label: string) => screen.getByText(label).closest('div')!;
    await waitFor(() => expect(rowOf('Price drift')).toHaveTextContent('$5.96'));
    expect(rowOf('Price drift').querySelector('.lucide-equal-approximately')).not.toBeNull();
    expect(rowOf('Total cost')).toHaveTextContent('$16.96');
    const [maker, market] = within(screen.getByRole('radiogroup', { name: 'How to fill' })).getAllByRole('radio');
    expect(maker).toHaveTextContent('$17');
    expect(market).toHaveTextContent('$18');
    await userEvent.hover(screen.getByText('Price drift'));
    expect(await screen.findByText(/Not a fee\. Price move between the close and the reopen\.\s+Usually under \$18\./)).toBeInTheDocument();
    await userEvent.unhover(screen.getByText('Price drift'));
    const hold = screen.getByRole('button', { name: /^Hold to realize/ });
    await waitFor(() => expect(hold).toBeEnabled());
    fireEvent.pointerDown(hold);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.costUsd).toBeCloseTo(16.96, 6);
    await userEvent.click(market!);
    await waitFor(() => expect(rowOf('Total cost')).toHaveTextContent('$18.00'));
    expect(screen.queryByText('Price drift')).toBeNull();
  });

  it('Price impact shows the average of the reads, and the start sends the cost of the last read', async () => {
    const owner = rebalanceViews.ownerAccount;
    const lead = owner.realize!.clearDebt!.legs[0]!;
    const viewAt = (impactUsd: number): RebalanceView => {
      const legs = [{ ...lead, convert: null, closeMakerFeeUsd: 2, reopenFeeUsd: 6, closeImpactUsd: 0, reopenImpactUsd: impactUsd }];
      const plan: RealizePlan = { legs, refused: null, estimates: { maker: { feeUsd: 8, impactUsd, totalUsd: 8 + impactUsd }, market: { feeUsd: 12, impactUsd, totalUsd: 12 + impactUsd } } };
      return { ...owner, realize: { ...owner.realize!, clearDebt: plan, all: plan, slices: { clearDebt: null, all: null, custom: null } } };
    };
    let count = 0;
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    try {
      const { sent, asked } = render(viewAt(0.86), () => twapOf([lead], [12], 41.5));
      const rowOf = (label: string) => screen.getByText(label).closest('div')!;
      await waitFor(() => expect(asked).toHaveLength(1));
      await waitFor(() => expect(screen.getByRole('button', { name: /^Hold to realize/ })).toBeEnabled());
      server.use(
        http.get('/api/rebalance', () => {
          count += 1;
          return HttpResponse.json(env(viewAt(5.31)));
        }),
      );
      for (const seen of [1, 2]) {
        await act(() => vi.advanceTimersByTimeAsync(10_100));
        await waitFor(() => expect(count).toBe(seen));
      }
      await waitFor(() => expect(rowOf('Price impact')).toHaveTextContent(fmtUsd((0.86 + 5.31 + 5.31) / 3)));
      expect(rowOf('Total cost')).toHaveTextContent(fmtUsd(8 + (0.86 + 5.31 + 5.31) / 3));
      const hold = screen.getByRole('button', { name: /^Hold to realize/ });
      await waitFor(() => expect(hold).toBeEnabled());
      fireEvent.pointerDown(hold);
      await act(() => vi.advanceTimersByTimeAsync(200));
      await waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]!.costUsd).toBeCloseTo(8 + 5.31, 6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the steps fold sits right after Orders and before Cost, and a funded realize shows no Can it fund?', async () => {
    renderCustom(rebalanceViews.ownerAccount, (usd) => realizeCustomPlan(usd));
    const orders = screen.getByRole('radiogroup', { name: 'How to fill' });
    const steps = await screen.findByRole('button', { name: 'Show steps' });
    expect(orders.compareDocumentPosition(steps) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(steps.compareDocumentPosition(await screen.findByText('Total cost')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Can it fund?' })).toBeNull();
  });

  const refusedFor = (requiredUsd: number, availableUsd: number) => (usd: number): RealizePlan => ({
    ...realizeCustomPlan(usd),
    refused: { reason: 'no-margin', bp: null, margin: { requiredUsd, availableUsd } },
  });

  it.each([
    ['$50', 62.5, 12.25],
    ['$6M', 6_000_000, 5_400_000.5],
  ] as const)('a %s realize short of margin names the margin, what is free and the top-up to USDT · CrossEx', async (_size, required, available) => {
    renderCustom(rebalanceViews.ownerAccount, refusedFor(required, available));
    await typeCustom('5000');
    const card = await screen.findByRole('region', { name: 'Can it fund?' });
    expect(within(card).getByRole('img', { name: 'Not enough margin' })).toHaveClass('text-guava');
    const row = (label: string) => within(card).getByText(label).parentElement!.parentElement!;
    expect(row('Margin required')).toHaveTextContent(fmtUsd(required));
    expect(row('Available margin')).toHaveTextContent(fmtUsd(available));
    expect(row('Top up')).toHaveTextContent(`${fmtUsd(required - available)} · USDT · CrossEx`);
    expect(within(card).queryByText(/→/)).toBeNull();
  });

  it('a realize short of margin shows the top-up while TWAP is on by default and the refused plan has no TWAP', async () => {
    const view = rebalanceViews.ownerAccount;
    const realize = view.realize!;
    const twapOn = { clearDebt: { ...realize.twapDefault.clearDebt, on: true }, all: { ...realize.twapDefault.all, on: true }, custom: { ...realize.twapDefault.custom, on: true } };
    renderCustom({ ...view, realize: { ...realize, twapDefault: twapOn } }, refusedFor(1500, 380));
    await typeCustom('5000');
    const card = await screen.findByRole('region', { name: 'Can it fund?' });
    expect(within(card).getByText('Top up').parentElement!.parentElement!).toHaveTextContent(`${fmtUsd(1120)} · USDT · CrossEx`);
  });

  it('a margin refusal with no shortfall read shows no Can it fund?, and the card hides while the Custom quote fails', async () => {
    const short = refusedFor(62.5, 12.25);
    let known = false;
    const { client } = renderCustom(rebalanceViews.ownerAccount, (usd) => {
      const plan = short(usd);
      return known ? plan : { ...plan, refused: { reason: 'no-margin', bp: null } };
    });
    await typeCustom('5000');
    expect(await screen.findByText('Not enough margin to reopen.')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Can it fund?' })).toBeNull();
    known = true;
    await act(() => client.refetchQueries());
    expect(await screen.findByRole('region', { name: 'Can it fund?' })).toBeInTheDocument();
    server.use(http.get('/api/rebalance', ({ request }) => (new URL(request.url).searchParams.has('realizeUsd') ? HttpResponse.json({ ok: false }, { status: 500 }) : HttpResponse.json(env(rebalanceViews.ownerAccount)))));
    await act(() => client.refetchQueries());
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Can it fund?' })).toBeNull());
  });

  it('a Custom realize sends the amount it was priced at, not the net after cost', async () => {
    const { sent } = renderCustom(rebalanceViews.ownerAccount, (usd) => realizeCustomPlan(usd + 200));
    await typeCustom('5000');
    const hold = await screen.findByRole('button', { name: 'Hold to realize' });
    await waitFor(() => expect(hold).toBeEnabled());
    fireEvent.pointerDown(hold);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ realizeTarget: 'custom', realizeUsd: 5000 });
  });

  it('a background read of the Custom plan keeps the hold on', async () => {
    const gate: { wait: Promise<void> | null } = { wait: null };
    const { client } = renderCustom(rebalanceViews.ownerAccount, (usd) => realizeCustomPlan(usd), gate);
    await typeCustom('5000');
    const hold = await screen.findByRole('button', { name: 'Hold to realize' });
    await waitFor(() => expect(hold).toBeEnabled());
    let release: () => void = () => {};
    gate.wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    void client.refetchQueries();
    await waitFor(() => expect(client.isFetching()).toBeGreaterThan(0));
    expect(screen.getByRole('button', { name: 'Hold to realize' })).toBeEnabled();
    release();
  });

  it('the After card counts the reopen Convert and the borrow it pays for the Debt amount', async () => {
    const owner = rebalanceViews.ownerAccount;
    render(owner, () => twapOf(owner.realize!.clearDebt!.legs, [12], 41.5));
    expect(screen.getByRole('radio', { name: /^Debt/ })).toHaveAttribute('aria-checked', 'true');
    const group = screen.getByRole('rowgroup', { name: 'USDT · CrossEx' });
    expect(within(group).getAllByRole('row').length).toBeGreaterThan(1);
  });
});

describe('RealizeTab Custom cap with TWAP', () => {
  const owner = rebalanceViews.ownerAccount;
  const all = owner.realize!.all!;
  const realized = all.legs.reduce((sum, leg) => sum + leg.realizedUsd, 0);
  const oneOrder = { feeUsd: 600, impactUsd: 0, totalUsd: 600 };
  const view: RebalanceView = { ...owner, realize: { ...owner.realize!, all: { ...all, estimates: { maker: oneOrder, market: oneOrder } } } };
  const twapNet = realized - 41.5;

  function renderTwap() {
    const asked: URLSearchParams[] = [];
    server.use(
      transferHandler(transferViews.spotZero),
      accountHandler(accountBodies.accountA),
      http.get('/api/positions', () => HttpResponse.json(env({ positions: [], exposure: [] }))),
      http.get('/api/rebalance', ({ request }) => {
        const search = new URL(request.url).searchParams;
        asked.push(search);
        const usd = Number(search.get('realizeUsd') ?? 0);
        const custom = usd > 0 ? realizeCustomPlan(usd) : null;
        const realizeTwap = search.has('twapSlices')
          ? { clearDebt: twapOf(all.legs, [12], 41.5), all: twapOf(all.legs, [12], 41.5), custom: custom ? twapOf(custom.legs, [12], 41.5) : null }
          : null;
        return HttpResponse.json(env({ ...view, realize: { ...view.realize!, custom }, realizeTwap }));
      }),
    );
    renderWithClient(<RealizeTab view={view} holdMs={50} lock={null} onTab={vi.fn()} onStarted={vi.fn()} />);
    return asked;
  }

  it('a Custom amount under the TWAP max is not cut to the one-order max', async () => {
    const asked = renderTwap();
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
    expect(await screen.findByRole('radio', { name: `All (${num(twapNet, 0)} USDC)` })).toBeInTheDocument();
    const typed = Math.round(realized - 100);
    await typeCustom(String(typed));
    await waitFor(() => expect(asked.some((q) => Number(q.get('realizeUsd')) === typed && q.has('twapSlices'))).toBe(true), { timeout: 3000 });
    expect(screen.queryByText(/More than you can realize/)).toBeNull();
  });

  it('a Custom amount over the TWAP max asks for and names the TWAP max', async () => {
    const asked = renderTwap();
    await userEvent.click(screen.getByRole('switch', { name: 'TWAP' }));
    expect(await screen.findByRole('radio', { name: `All (${num(twapNet, 0)} USDC)` })).toBeInTheDocument();
    await typeCustom(String(Math.round(realized + 500)));
    await waitFor(() => expect(asked.some((q) => Math.abs(Number(q.get('realizeUsd')) - twapNet) < 1e-6)).toBe(true), { timeout: 3000 });
    expect(await screen.findByText(`More than you can realize. This realizes all ${num(twapNet, 0)} USDC.`)).toBeInTheDocument();
  });
});

describe('RealizeTab steps', () => {
  it('lists the Convert after the close and reopen it follows, as the job runs them', () => {
    const owner = rebalanceViews.ownerAccount;
    const lead = owner.realize!.clearDebt!.legs[0]!;
    expect(lead.convert?.feeUsd).toBeGreaterThan(0);
    render(owner, () => twapOf([lead], [12], 41.5));
    stepList();
    const close = screen.getByText(new RegExp(`^${lead.base} (Long|Short) .* of `));
    const convert = screen.getAllByText(/^Convert [\d,]+ /)[0]!;
    expect(close.compareDocumentPosition(convert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps the steps folded until the trader asks, then folds them again', () => {
    render(owner, () => twapOf([lead], [12], 41.5));
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    expect(within(stepList()).getAllByRole('listitem').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Hide steps' }));
    expect(screen.queryByRole('button', { name: 'Hide steps' })).toBeNull();
  });

  const owner = rebalanceViews.ownerAccount;
  const lead = owner.realize!.clearDebt!.legs[0]!;
  const sideText = lead.side === 'LONG' ? 'Long' : 'Short';
  const withMargin = (margin: RealizeMargin | null, convert = lead.convert): RebalanceView =>
    withLegs(owner, owner.realize!.clearDebt!.legs.map((leg, i) => (i === 0 ? { ...leg, margin, convert } : leg)));
  const leadRows = (): string[] => {
    return within(stepList())
      .getAllByRole('listitem')
      .map((row) => row.textContent ?? '')
      .filter((text) => text.includes(lead.base) || /Convert/.test(text))
      .slice(0, 4);
  };

  it('with no margin Convert, lists the close and reopen, then the Convert', () => {
    render(withMargin(null), () => twapOf([lead], [12], 41.5));
    const rows = leadRows();
    expect(rows[0]).toContain(`${lead.base} ${sideText} ${sizeText(lead.qty)} of ${sizeText(lead.positionQty)}`);
    expect(rows[1]).toMatch(/Convert [\d,]+ /);
    expect(screen.queryByText(/slice 1/)).toBeNull();
  });

  it('with the margin Convert before slice 1, lists the Convert first', () => {
    render(withMargin({ at: 'before', amount: lead.convert!.amount, firstQty: lead.qty / 4 }), () => twapOf([lead], [12], 41.5));
    const rows = leadRows();
    expect(rows[0]).toContain(`Convert ${num(lead.convert!.amount, 0)} `);
    expect(rows[1]).toContain(`${lead.base} ${sideText} ${sizeText(lead.qty)} of ${sizeText(lead.positionQty)}`);
    expect(screen.queryByText(/slice 1/)).toBeNull();
  });

  it('with the margin Convert in slice 1, lists close slice 1, Convert, reopen slice 1 at its own size, then the other slices', () => {
    const first = lead.qty / 3;
    render(withMargin({ at: 'gap', amount: lead.convert!.amount, firstQty: first }), () => twapOf([lead], [12], 41.5));
    const rows = leadRows();
    expect(rows[0]).toContain(`Close slice 1 · ${lead.base} ${sideText} ${sizeText(first)} · unhedged until it reopens`);
    expect(rows[0]).not.toContain('no time limit');
    expect(rows[1]).toContain(`Convert ${num(lead.convert!.amount, 0)} `);
    expect(rows[2]).toContain(`Reopen slice 1 · ${lead.base} ${sideText} ${sizeText(first)}`);
    expect(rows[3]).toContain(`Other slices · ${lead.base} ${sideText} ${sizeText(lead.qty - first)}`);
  });

  it('when slice 1 is the whole leg, lists no other slices', () => {
    render(withMargin({ at: 'gap', amount: lead.convert!.amount, firstQty: lead.qty }), () => twapOf([lead], [12], 41.5));
    const rows = leadRows();
    expect(rows[2]).toContain(`Reopen slice 1 · ${lead.base} ${sideText} ${sizeText(lead.qty)}`);
    expect(screen.queryByText(/^Other slices/)).toBeNull();
  });

  const allLeadRows = (): string[] =>
    within(stepList())
      .getAllByRole('listitem')
      .map((row) => row.textContent ?? '')
      .filter((text) => text.includes(lead.base) || /Convert/.test(text));

  it('in slice 1, lists only the margin Convert between close and reopen, and the rest of the Convert after the other slices', () => {
    const first = lead.qty / 3;
    const total = 9_500;
    render(withMargin({ at: 'gap', amount: 1_500, firstQty: first }, { amount: total, count: 1, feeUsd: total * 0.002 }), () => twapOf([lead], [12], 41.5));
    const rows = allLeadRows();
    expect(rows[0]).toContain(`Close slice 1 · ${lead.base} ${sideText} ${sizeText(first)}`);
    expect(rows[1]).toContain(`Convert ${num(1_500, 0)} `);
    expect(rows[2]).toContain(`Reopen slice 1 · ${lead.base} ${sideText} ${sizeText(first)}`);
    expect(rows[3]).toContain(`Other slices · ${lead.base} ${sideText} ${sizeText(lead.qty - first)}`);
    expect(rows[4]).toContain(`Convert ${num(8_000, 0)} `);
  });

  it('before slice 1, lists only the margin Convert first, and the rest of the Convert after the slices', () => {
    const total = 4_450;
    render(withMargin({ at: 'before', amount: 300, firstQty: lead.qty / 4 }, { amount: total, count: 1, feeUsd: total * 0.002 }), () => twapOf([lead], [12], 41.5));
    const rows = allLeadRows();
    expect(rows[0]).toContain(`Convert ${num(300, 0)} `);
    expect(rows[1]).toContain(`${lead.base} ${sideText} ${sizeText(lead.qty)} of ${sizeText(lead.positionQty)}`);
    expect(rows[2]).toContain(`Convert ${num(4_150, 0)} `);
  });

  const twapOn = async () => {
    const toggle = screen.getByRole('switch', { name: 'TWAP' });
    if (toggle.getAttribute('aria-checked') !== 'true') await userEvent.click(toggle);
    expect(await screen.findByRole('button', { name: 'Hold to realize · TWAP 1h' })).toBeInTheDocument();
  };

  it('warns when slice 1 is larger than a TWAP slice, with both sizes and its price impact', async () => {
    const first = lead.qty / 3;
    render(withMargin({ at: 'gap', amount: lead.convert!.amount, firstQty: first, impactUsd: 1234.5, impactBp: 7.25 }), () => twapOf([lead], [12], 41.5));
    await twapOn();
    expect(await screen.findByText(`${lead.base} slice 1 is larger than a TWAP slice. It is unhedged from its first close fill until it reopens.`)).toBeInTheDocument();
    expect(screen.getByText('Slice 1').parentElement!.parentElement).toHaveTextContent(`${sizeText(first)} ${lead.base}`);
    expect(screen.getByText('TWAP slice').parentElement!.parentElement).toHaveTextContent(`${sizeText(lead.qty / 12)} ${lead.base}`);
    expect(screen.getByText('Slice 1 price impact').parentElement!.parentElement).toHaveTextContent(`${fmtUsd(1234.5)} · 7.3 bp`);
  });

  it('warns that a one-TWAP-slice slice 1 is unhedged from its first close fill until it reopens, without the larger wording', async () => {
    render(withMargin({ at: 'gap', amount: lead.convert!.amount, firstQty: lead.qty / 12, impactUsd: 5, impactBp: 1 }), () => twapOf([lead], [12], 41.5));
    await twapOn();
    expect(await screen.findByText(`${lead.base} slice 1 closes alone. It is unhedged from its first close fill until it reopens.`)).toBeInTheDocument();
    expect(screen.queryByText(/larger than a TWAP slice/)).toBeNull();
    expect(screen.getByText('TWAP slice').parentElement!.parentElement).toHaveTextContent(`${sizeText(lead.qty / 12)} ${lead.base}`);
    expect(screen.getByText('Slice 1 price impact').parentElement!.parentElement).toHaveTextContent(`${fmtUsd(5)} · 1.0 bp`);
  });

  it('with taker-after Never, the warning and the slice 1 close row say it is unhedged until it reopens and the close has no time limit, and the plan is asked with never', async () => {
    const first = lead.qty / 3;
    const { asked } = render(withMargin({ at: 'gap', amount: lead.convert!.amount, firstQty: first, impactUsd: 5, impactBp: 1 }), () => twapOf([lead], [12], 41.5));
    fireEvent.click(screen.getByRole('button', { name: /Order settings/ }));
    fireEvent.click(await screen.findByRole('radio', { name: 'Never' }));
    await waitFor(() => expect(asked.some((q) => q.get('realizeExec') === 'maker' && q.get('realizeTakerAfterSec') === 'never')).toBe(true));
    expect(await screen.findByText(`${lead.base} slice 1 closes alone. It is unhedged from its first close fill until it reopens. With Taker after "Never", the close has no time limit.`)).toBeInTheDocument();
    expect(leadRows()[0]).toContain(`Close slice 1 · ${lead.base} ${sideText} ${sizeText(first)} · unhedged until it reopens · no time limit`);
    await twapOn();
    expect(await screen.findByText(`${lead.base} slice 1 is larger than a TWAP slice. It is unhedged from its first close fill until it reopens. With Taker after "Never", the close has no time limit.`)).toBeInTheDocument();
  });

  it('shows no slice 1 warning when the Convert runs before slice 1', async () => {
    render(withMargin({ at: 'before', amount: lead.convert!.amount, firstQty: lead.qty }), () => twapOf([lead], [12], 41.5));
    await twapOn();
    expect(screen.queryByText(/larger than a TWAP slice/)).toBeNull();
    expect(screen.queryByText(/unhedged from its first close fill/)).toBeNull();
  });

  it('the Cost and After cards count the whole margin Convert when it is more than the old Convert', () => {
    const targetKey = poolKey(CONVERT_TO[lead.pool]);
    const amount = Math.round(lead.convert!.amount * 2);
    const borrow = amount * 3;
    const convert = { amount, count: 1, feeUsd: amount * 0.002 };
    const others = owner.realize!.clearDebt!.legs.slice(1).reduce((sum, leg) => sum + (leg.convert ? leg.convert.amount - leg.convert.feeUsd : 0), 0);
    const otherFees = owner.realize!.clearDebt!.legs.slice(1).reduce((sum, leg) => sum + (leg.convert?.feeUsd ?? 0), 0);
    const view = withMargin({ at: 'gap', amount, firstQty: lead.qty / 3 }, convert);
    const target = view.buckets.find((b) => keyOf(b) === targetKey && b.borrow > 0)!;
    expect(target).toBeDefined();
    render({ ...view, buckets: view.buckets.map((b) => (b === target ? { ...b, borrow } : b)) }, () => twapOf([lead], [12], 41.5));
    expect(leadRows()[1]).toContain(`Convert ${num(amount, 0)} `);
    const feeRow = screen.getByText('Convert fee').parentElement!;
    expect(feeRow).toHaveTextContent(fmtUsd(convert.feeUsd + otherFees));
    const group = screen.getByRole('rowgroup', { name: WALLET_LABEL[keyOf(target)] });
    expect(group).toHaveTextContent(sigGrouped(borrow - (amount - convert.feeUsd) - others));
  });
});

describe('capOf', () => {
  it('a Custom amount can ask for all of it, drift or no drift', () => {
    const plan = { legs: [{ realizedUsd: 400 }], refused: null, estimates: {} } as unknown as RealizePlan;
    const cost = { feeUsd: 180, convertUsd: 0, impactUsd: 10 };
    expect(capOf(plan, { ...cost, driftUsd: 98.82, totalUsd: 288.82 })).toBeCloseTo(210, 6);
    expect(capOf(plan, { ...cost, driftUsd: 0, totalUsd: 190 })).toBe(210);
  });
});

describe('shownCostOf', () => {
  const costAt = (impactUsd: number, feeUsd: number) => ({ feeUsd, convertUsd: 0, impactUsd, driftUsd: 0, totalUsd: feeUsd + impactUsd });

  it('shows the average while a start now costs about the same', () => {
    expect(shownCostOf(costAt(8.9, 37.66), 2.88).totalUsd).toBeCloseTo(40.54, 6);
    expect(shownCostOf(costAt(5.31, 4), 0.86).totalUsd).toBeCloseTo(4.86, 6);
    expect(shownCostOf(costAt(100, 700), 1_300).totalUsd).toBe(2_000);
  });

  it('shows the live cost when the book has thinned and a start now costs far more', () => {
    expect(shownCostOf(costAt(1_300, 700), 300).totalUsd).toBe(2_000);
  });
});

describe('legCostsOf', () => {
  it('a sliced run splits its price impact over the legs by what each whole order walks, and none goes below its fees', () => {
    const lead = rebalanceViews.ownerAccount.realize!.clearDebt!.legs[0]!;
    const leg = (over: Partial<RealizeLeg>): RealizeLeg => ({ ...lead, convert: null, closeMakerFeeUsd: 20, reopenFeeUsd: 60, closeImpactUsd: 0, reopenImpactUsd: 900, ...over });
    const legs = [leg({}), leg({ symbol: 'HYPERLIQUID_FUTURE_BTC_USDC', reopenImpactUsd: 300, driftUsd: 5 })];
    const estimate = { feeUsd: 160, impactUsd: 120, totalUsd: 280 };
    const plan: RealizePlan = { legs, refused: null, estimates: { maker: estimate, market: estimate } };
    expect(legCostsOf(plan, 'maker', costOf(plan, 'maker', null))).toEqual([80 + 90, 80 + 30 + 5]);
  });
});

describe('twapQueryOf', () => {
  it('keeps duration and slices', () => {
    expect(twapQueryOf({ durationSec: 3_600, slices: 7 }, 1)).toEqual({ durationSec: 3_600, slices: 7 });
  });

  it('counts slices from duration and interval', () => {
    expect(twapQueryOf({ durationSec: 3_600, intervalSec: 700 }, 1)).toEqual({ durationSec: 3_600, slices: 5 });
  });

  it('counts slices from a slice size at $50 and at $6M', () => {
    expect(twapQueryOf({ durationSec: 3_600, sliceQty: '0.005' }, 0.0156)).toEqual({ durationSec: 3_600, slices: 4 });
    expect(twapQueryOf({ durationSec: 3_600, sliceQty: '0.1' }, 1.1)).toEqual({ durationSec: 3_600, slices: 11 });
    expect(twapQueryOf({ intervalSec: 300, sliceQty: '100' }, 1_875)).toEqual({ durationSec: 5_700, slices: 19 });
  });

  it('needs a lead size for a slice size', () => {
    expect(twapQueryOf({ durationSec: 3_600, sliceQty: '0.1' }, 0)).toBeNull();
  });
});

describe('RealizeTab, step 1 of realizing first', () => {
  const owner = rebalanceViews.ownerAccount;

  it('is a plain Realize on the picked exchange: no route on the hold, in the cost or in the start', async () => {
    const { sent } = render(owner, () => twapOf(owner.realize!.clearDebt!.legs, [12], 41.5));
    const hold = await screen.findByRole('button', { name: /^Hold to realize/ });
    expect(hold).not.toHaveTextContent(/then/);
    expect(screen.queryByText(/^Transfer after/)).toBeNull();
    expect(screen.queryByText('Total cost, realize + transfer')).toBeNull();
    await waitFor(() => expect(hold).toBeEnabled());
    fireEvent.pointerDown(hold);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ kind: 'realize', realizeExchange: 'HYPERLIQUID' });
    expect(sent[0]).not.toHaveProperty('route');
    expect(sent[0]).not.toHaveProperty('thenCostUsd');
  });

  it('the After card shows the paying wallet uPnL and cash, before and after', async () => {
    render(owner, () => twapOf(owner.realize!.clearDebt!.legs, [12], 41.5));
    const key = poolKey(owner.realize!.pool);
    const bucket = owner.buckets.find((b) => keyOf(b) === key)!;
    const group = await screen.findByRole('rowgroup', { name: WALLET_LABEL[key] });
    const row = (label: string) => within(group).getByText(label).closest('[role=row]')!;
    const realized = owner.realize!.clearDebt!.legs.reduce((sum, leg) => sum + leg.realizedUsd, 0);
    expect(row('uPnL')).toHaveTextContent(sigGrouped(bucket.upnl));
    expect(row('uPnL')).toHaveTextContent(sigGrouped(bucket.upnl - realized));
    expect(row('Cash')).toHaveTextContent(sigGrouped(bucket.cash));
  });

  it('lists one row per exchange with a winning leg, and a pick asks for that exchange', async () => {
    const realize = owner.realize!;
    const accounts = [
      { exchange: 'HYPERLIQUID', pool: 'HYPERLIQUID' as const, upnlUsd: 5_000 },
      { exchange: 'GATE', pool: 'CROSSEX' as const, upnlUsd: 2_000 },
      { exchange: 'BINANCE', pool: 'CROSSEX' as const, upnlUsd: 1_000 },
    ];
    const view: RebalanceView = { ...owner, realize: { ...realize, pools: ['HYPERLIQUID', 'CROSSEX'], accounts } };
    const { asked } = render(view, () => twapOf(realize.clearDebt!.legs, [12], 41.5));
    await userEvent.click(screen.getByRole('button', { name: 'Exchange' }));
    expect(screen.getByRole('option', { name: /USDC · Hyperliquid/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Gate · USDT · CrossEx/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('option', { name: /Binance · USDT · CrossEx/ }));
    await waitFor(() => expect(asked.some((search) => search.get('realizeExchange') === 'BINANCE')).toBe(true));
  });
});
