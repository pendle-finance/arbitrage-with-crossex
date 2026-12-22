/**
 * The roll-over path through the asset card: a pair whose rate legs mature
 * inside the roll window (EXPIRY_WARN_SEC) is counted once in the banner, flagged on its
 * card in the Pairs tab, and offered a Roll over button that opens
 * the popup. A pair outside the window keeps only the button, un-nudged.
 */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetBorosOpen, AssetGroup, AssetPerpOpen } from '../../api/types';
import { server } from '../../test/server';
import { DATES, groupOf, NOW, PX, hedgedCards } from '../../test/assetCardBooks';
import { renderWithClient } from '../../test/utils';
import { AssetCard } from './AssetCard';
import { RollOverBanner } from '../RollOverBanner';
import { RollSignalProvider } from '../rollSignal';
import { deriveAsset, EXPIRY_WARN_DAYS } from './assetModel';

const DAY = 86_400;

const perp = (o: Partial<AssetPerpOpen> & { venue: string; side: 'LONG' | 'SHORT'; qty: number }): AssetPerpOpen => ({
  symbol: `${o.venue}_FUTURE_ETH_USDT`,
  notionalUsd: o.qty * 2500,
  entryPrice: 2500,
  markPrice: 2500,
  leverage: 10,
  upnlUsd: 0,
  fundingUsd: 0,
  feesUsd: 0,
  imUsd: o.qty * 250,
  openedAt: Math.floor(Date.now() / 1000) - 10 * DAY,
  ...o,
});

const yu = (o: Partial<AssetBorosOpen> & { marketId: number; venue: string; side: 'LONG' | 'SHORT'; sizeToken: number; maturity: number }): AssetBorosOpen => ({
  spreadVenues: null,
  collateral: 'ETH',
  notionalUsd: o.sizeToken * 2500,
  entryApr: 0.08,
  markApr: 0.08,
  floatingApr: 0.09,
  settleUsd: 0,
  mtmUsd: 0,
  imUsd: o.sizeToken * 100,
  ...o,
});

/** One Gate/Hyperliquid pair of 100 ETH, maturing `days` from now. */
const book = (days: number): AssetGroup => {
  const now = Math.floor(Date.now() / 1000);
  return {
    base: 'ETH',
    supported: true,
    priceUsd: 2500,
    earliestSec: now - 10 * DAY,
    perpOpen: [perp({ venue: 'GATE', side: 'LONG', qty: 100 }), perp({ venue: 'HYPERLIQUID', side: 'SHORT', qty: 100 })],
    perpClosed: [],
    borosOpen: [
      yu({ marketId: 1, venue: 'GATE', side: 'LONG', sizeToken: 100, maturity: now + days * DAY, entryApr: 0.04 }),
      yu({ marketId: 2, venue: 'HYPERLIQUID', side: 'SHORT', sizeToken: 100, maturity: now + days * DAY }),
    ],
    borosHistory: [],
  };
};

/**
 * The card and the APP-WIDE banner together: the banner moved to the shell
 * (RollOverBanner reads what cards publish), so a test about "the banner and
 * its card" has to mount both inside the provider that wires them.
 */
const renderCard = (group: AssetGroup) =>
  renderWithClient(
    <RollSignalProvider>
      <RollOverBanner onShowPositions={() => {}} />
      <AssetCard
        group={group}
        derived={deriveAsset(group, {}, 0, Math.floor(Date.now() / 1000))}
        sinceSec={0}
        windowPending={false}
        storedSinceSec={undefined}
        defaultSinceSec={null}
        backfilling={false}
        supportedCoins={['ETH', 'HYPE', 'BTC']}
        onChangeSince={() => {}}
        exclusions={{}}
        onExclude={() => {}}
      />
    </RollSignalProvider>,
  );

beforeEach(() => {
  // The card polls the live positions for its close tickets; nothing here closes.
  server.use(
    http.get('/api/positions', () => HttpResponse.json({ positions: [] })),
    // The popup gates its confirm on the agent key's status.
    http.get('/api/boros/agent', () =>
      HttpResponse.json({ ok: true, data: { configured: true, root: null, rootMasked: null, accountId: 0, expiry: null, expired: false, canProvision: true }, meta: { ts: Date.now() } }),
    ),
    // Roll targets come from the pairable universe, not this book's own
    // legs: an empty list is what "nothing to roll into" looks like.
    http.get('/api/boros/pair/context', () =>
      HttpResponse.json({ ok: true, data: { markets: [], crossByToken: [], isolatedByMarket: [], defaultSlippageApr: 0.005, maxSlippageApr: 0.05 } }),
    ),
  );
});

describe('AssetCard — roll over', () => {
  it('"Show me" re-opens a rollable pair the user had folded, and scrolls it into view', async () => {
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    renderCard(book(8));
    await userEvent.click(await screen.findByRole('button', { name: /pair due to roll/ }));
    const panel = screen.getByRole('tabpanel', { name: /^Fixed Rate Pairs/ });
    // The pair's card is what lands at the top of the viewport.
    expect(scrolled).toHaveLength(1);
    expect(scrolled[0]).toContainElement(within(panel).getByRole('button', { name: /Gate LONG \/ Hyperliquid SHORT/ }));
    // Opened by default (it can roll) — fold it by hand.
    expect(within(panel).getByRole('button', { name: 'Roll over' })).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole('button', { name: /Gate LONG \/ Hyperliquid SHORT/ }));
    expect(within(panel).queryByRole('button', { name: 'Roll over' })).not.toBeInTheDocument();
    // The banner must show it again, not leave the fold as the user left it.
    await userEvent.click(screen.getByRole('button', { name: /pair due to roll/ }));
    expect(within(panel).getByRole('button', { name: 'Roll over' })).toBeInTheDocument();
  });

  it('with two coins on the page, a click scrolls only to the pair it names', async () => {
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    const eth = book(5);
    const btc = { ...book(6), base: 'BTC' };
    const card = (group: AssetGroup) => (
      <AssetCard
        group={group}
        derived={deriveAsset(group, {}, 0, NOW)}
        sinceSec={0}
        windowPending={false}
        storedSinceSec={undefined}
        defaultSinceSec={null}
        backfilling={false}
        supportedCoins={['ETH', 'BTC']}
        onChangeSince={() => {}}
        exclusions={{}}
        onExclude={() => {}}
      />
    );
    renderWithClient(
      <RollSignalProvider>
        <RollOverBanner onShowPositions={() => {}} />
        <section aria-label="eth">{card(eth)}</section>
        <section aria-label="btc">{card(btc)}</section>
      </RollSignalProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: /^ETH.*matures in 5d/ }));
    expect(scrolled).toHaveLength(1);
    expect(screen.getByRole('region', { name: 'eth' })).toContainElement(scrolled[0] as HTMLElement);
    await userEvent.click(screen.getByRole('button', { name: /^BTC.*matures in 6d/ }));
    expect(scrolled).toHaveLength(2);
    expect(screen.getByRole('region', { name: 'btc' })).toContainElement(scrolled[1] as HTMLElement);
  });

  it('a pair maturing in 8 days: one banner, a flag and a button on its card, a placeholder popup', async () => {
    renderCard(book(8));
    // The banner counts pairs and sends the trader to the pairs tab — which
    // is the tab a card opens on (his call 2026-09-20), so leave it first.
    const banner = await screen.findByRole('button', { name: /^1 pair due to roll/ });
    expect(screen.getByRole('tab', { name: /^Fixed Rate Pairs/ })).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(screen.getByRole('tab', { name: /Funding Bundles/ }));
    expect(screen.getByRole('tab', { name: /Funding Bundles/ })).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(banner);
    expect(screen.getByRole('tab', { name: /^Fixed Rate Pairs/ })).toHaveAttribute('aria-selected', 'true');

    // The summary row carries the FLAG; the action lives in the expansion —
    // and a rollable pair opens EXPANDED, so the action is already on
    // screen (his call 2026-09-18). No click on the row: that would fold it.
    const panel = screen.getByRole('tabpanel', { name: /^Fixed Rate Pairs/ });
    expect(within(panel).getByText('Ready to roll')).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole('button', { name: 'Roll over' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Roll over Boros position' })).toBeInTheDocument();
    expect(within(dialog).getByRole('group', { name: 'Pair' })).toHaveTextContent(/Gate.*LONG.*Hyperliquid.*SHORT/);
    expect(within(dialog).queryByRole('button', { name: 'Roll over' })).toBeNull();
    // No maturity lists a market at BOTH venues, so there is nothing to roll
    // into -- the table says so rather than inventing a target.
    expect(await within(dialog).findByText(/No later maturity on both venues yet/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('the banner is quiet between 10 and 7 days out, loud a week from settlement', async () => {
    renderCard(book(8));
    const quiet = (await screen.findByRole('button', { name: /pair due to roll/ })).closest('[data-tone]')!;
    expect(quiet).toHaveAttribute('data-tone', 'quiet');
    expect(within(quiet as HTMLElement).queryByText(/matures in/)).not.toBeInTheDocument();
    cleanup();

    // Loud says what to do and why, nothing else — no count, no "you have".
    renderCard(book(5));
    const loud = (await screen.findByText('Roll over now')).closest('[data-tone]')! as HTMLElement;
    expect(loud).toHaveAttribute('data-tone', 'loud');
    expect(within(loud).getByText(/Gate \/ Hyperliquid matures in 5d/)).toBeInTheDocument();
    expect(within(loud).queryByText(/due to roll/)).not.toBeInTheDocument();
  });

  it('the guide pill explains the roll, the fee saving and when to do it', async () => {
    renderCard(book(5));
    const pill = await screen.findByRole('button', { name: 'Explain rollover to me' });
    const guide = () => screen.queryByRole('note', { name: 'How rolling over works' });
    expect(guide()).not.toBeInTheDocument();

    // Hover alone opens it — the reader is already scanning the banner.
    await userEvent.hover(pill);
    expect(guide()).toBeInTheDocument();
    await userEvent.unhover(pill);
    expect(guide()).not.toBeInTheDocument();

    // A click pins it open, so it survives the pointer leaving.
    await userEvent.click(pill);
    await userEvent.unhover(pill);
    const note = guide()!;
    expect(within(note).getByText('Rolling a hedge over')).toBeInTheDocument();
    // The mechanic, the saving, and the three "when" cases.
    expect(note).toHaveTextContent(/Your perps never move/);
    expect(note).toHaveTextContent(/two perp entry fees plus slippage/);
    // The three "when" cases, including the DCA reason for rolling early.
    expect(note).toHaveTextContent(`In the last ${EXPIRY_WARN_DAYS} days`);
    expect(note).toHaveTextContent(/enter the longer maturity in parts/);
    expect(note).toHaveTextContent(/When the next maturity pays more/);
    expect(note).toHaveTextContent(/Right when it matures/);
    // "matures", never "settles" (his call 2026-09-20).
    expect(note.textContent).not.toMatch(/settl/i);

    await userEvent.keyboard('{Escape}');
    expect(guide()).not.toBeInTheDocument();
  });

  it.each([
    // An older server: no ladder, so the modal opens on the whole position
    // at the seed.
    ['a fifth of the pair rolling at a better rate makes the banner loud and flags the card', undefined, 0.01, 0],
    // A stray 0.01 ETH inside the 1% seed ahead of 1,000 ETH at 1.3%: at the
    // seed the fit was 0.0095 ETH, under a fifth, and the banner stayed quiet
    // (his catch 2026-09-23). Sized at the band the whole 100 rolls, quoted
    // at the tolerance the modal widens to: 1.3% × 1.1 headroom.
    ['a stray level inside the seed does not hide the opportunity: sized at the band', [[0.004, 0.01], [0.013, 1000]], 0.0143, 0],
    // Fees already paid to open the pair are not charged to "now": rolling
    // cannot get them back. "Now" stays the forward 14.29%.
    ['fees already paid do not lower the rate the roll is compared with', undefined, 0.01, 2_000, 0.02, 0.01],
    ['the first quote takes half the tightest cap of the new markets, not the mean', undefined, 0.01, 0, 0.01, 0.005],
  ] as const)('%s', async (_name, depth, wantSlip, paidFeeUsd, lateCap = 0.02, wantFirst = 0.01) => {
    const now = Math.floor(Date.now() / 1000);
    const LATER = now + 45 * DAY;
    const row = (marketId: number, venue: string, maturity: number, cap = 0.02) => ({
      marketId,
      name: `${venue} ETH`,
      venue,
      base: 'ETH',
      tokenId: 3,
      collateral: 'ETH',
      maturity,
      midApr: 0.06,
      markApr: 0.06,
      maxRateDeviationApr: cap,
      isolatedOnly: false,
      onIsolatedMargin: false,
      isolatedHasPositionOrOrders: false,
      currentSize: 0,
      collateralPriceUsd: 2500,
    });
    const sims: Array<{ size: number; intent: string; legA: { slippageApr: number } }> = [];
    server.use(
      http.get('/api/boros/pair/context', () =>
        HttpResponse.json({
          ok: true,
          data: {
            // The markets the pair HOLDS (its own 8-day maturity), plus the
            // one later maturity it can roll into.
            markets: [row(1, 'Gate', now + 8 * DAY), row(2, 'Hyperliquid', now + 8 * DAY), row(11, 'Gate', LATER), row(12, 'Hyperliquid', LATER, lateCap)],
            crossByToken: [],
            isolatedByMarket: [],
            defaultSlippageApr: 0.0025,
            maxSlippageApr: 0.1,
          },
        }),
      ),
      http.post('/api/boros/pair/simulate', async ({ request }) => {
        const req = (await request.json()) as { intent: string; legs: { marketId: number; direction: 'long' | 'short'; slippageApr: number; size: number }[] };
        const body = { intent: req.intent, size: req.legs[0].size, legA: req.legs[0], legs: req.legs };
        sims.push(body);
        // A leg that opens from flat: the roll is charged its whole margin.
        const leg = (marketId: number, direction: 'long' | 'short') => ({
          marketId,
          marketName: `m${marketId}`,
          venue: marketId % 10 === 1 ? 'Gate' : 'Hyperliquid',
          base: 'ETH',
          direction,
          execApr: 0.06,
          worstApr: 0.06,
          estFillSize: body.size,
          shortfallSize: 0,
          bookStatus: 'ok',
          slippageExceeded: false,
          marginRequired: 1,
          slippageApr: 0.01,
          depth,
          maxToleranceApr: depth ? 0.05 : undefined,
          sizing: { currentSize: 0, deltaSize: body.size, resultingSize: body.size, opposing: false, flips: false, clampedToClose: false, orderSide: direction },
        });
        return HttpResponse.json({
          ok: true,
          data: {
            simulation: {
              legs: body.legs.map((l) => leg(l.marketId, l.direction)),
              receiveLeg: 1,
              // 50% on notional: 20 ETH × $2,500 × 0.5 = $25k a year over
              // $10k of perp margin (a fifth of $50k) + 2 ETH of new Boros
              // margin ($5k) — 166.67% on capital, far above the row's rate.
              estSpreadApr: 0.5,
              worstSpreadApr: 0.45,
              costToCrossSize: 0.01,
              feeDragApr: 0.002,
              marginRequiredTotal: 2,
              hedgedSize: body.size,
              unhedgedSize: 0,
              collateral: 'ETH',
              collateralPriceUsd: 2500,
              secondsToMaturity: 45 * DAY,
              reasons: [],
            },
            gate: { blockers: [], warnings: [], requiresAcknowledgement: false, opposingLegs: [] },
            eligibility: { eligible: true, code: null, reason: null },
            simulatedAtMs: Date.now(),
            gasBalanceUsd: 5,
          },
        });
      }),
    );
    localStorage.setItem('crossex.strategy.v1', JSON.stringify({ address: '0x1111111111111111111111111111111111111111' }));
    const held = book(8);
    renderCard(
      paidFeeUsd > 0
        ? {
            ...held,
            borosHistory: held.borosOpen.map((b) => ({
              marketId: b.marketId,
              venue: b.venue,
              spreadVenues: null,
              maturity: b.maturity,
              settleUsd: 0,
              settleFeeUsd: 0,
              rebateUsd: 0,
              tradePnlUsd: -paidFeeUsd / 2,
              tradeFeeUsd: paidFeeUsd / 2,
              peakSizeToken: b.sizeToken,
              peakNotionalUsd: b.notionalUsd,
              firstEventSec: now - 10 * DAY,
              entryApr: b.entryApr,
              side: b.side,
            })),
          }
        : held,
    );

    const panel = screen.getByRole('tabpanel', { name: /^Fixed Rate Pairs/ });
    // A generous wait: the context and the probe are two round trips, and the
    // full suite runs this file under load.
    expect(await within(panel).findByText('Roll opportunity', undefined, { timeout: 10_000 })).toBeInTheDocument();
    expect(within(panel).queryByText('Ready to roll')).not.toBeInTheDocument();
    const banner = await screen.findByRole('button', { name: /\/ Hyperliquid.* now$/ }, { timeout: 10_000 });
    expect(banner.closest('[data-tone]')).toHaveAttribute('data-tone', 'loud');
    // The new rate is the bold figure; the current one sits dimmed beside it.
    const promised = within(banner).getByText(/^\+?\d+\.\d+%$/);
    expect(promised).toHaveClass('font-semibold');
    // Each rate with the days it runs: the roll's 45 against the 8 held.
    expect(within(banner).getByText('vs 14.29% (8 days) now')).toBeInTheDocument();
    expect(banner).toHaveTextContent(/ETH Gate \/ Hyperliquid: .*\(45 days\)/);
    // The probe first priced a FIFTH of the 100 ETH held at the markets' own
    // seeded tolerance (half of 2%, floored to 1 s.f.) …
    const first = sims.find((b) => b.intent === 'open');
    expect(first?.size).toBe(20);
    expect(first?.legA.slippageApr).toBeCloseTo(wantFirst, 9);
    // … then the size the modal opens on (the whole position here), both
    // batches, at the tolerance the modal gives that size, so the promise IS
    // the modal's headline.
    await waitFor(
      () =>
        expect(
          sims.some((b) => b.intent === 'close' && b.size === 100 && Math.abs(b.legA.slippageApr - wantSlip) < 1e-9),
        ).toBe(true),
      { timeout: 10_000 },
    );
    await userEvent.click(within(panel).getByRole('button', { name: 'Roll over' }));
    const dialog = screen.getByRole('dialog');
    const options = await within(dialog).findByRole('radiogroup', { name: 'Roll into' });
    const [headline] = await within(options).findAllByText(
      (_, el) => el?.classList.contains('text-right') === true && /^\+?\d+\.\d+%$/.test(el.textContent ?? ''),
      undefined,
      { timeout: 10_000 },
    );
    expect(headline.textContent).toBe(promised.textContent);
  }, 20_000);

  it('a pair with no locked rate (no capital) sends no roll probe: there is nothing to compare it with', async () => {
    const now = Math.floor(Date.now() / 1000);
    const row = (marketId: number, venue: string, maturity: number) => ({
      marketId,
      name: `${venue} ETH`,
      venue,
      base: 'ETH',
      tokenId: 3,
      collateral: 'ETH',
      maturity,
      midApr: 0.06,
      markApr: 0.06,
      maxRateDeviationApr: 0.02,
      isolatedOnly: false,
      onIsolatedMargin: false,
      isolatedHasPositionOrOrders: false,
      currentSize: 0,
      collateralPriceUsd: 2500,
    });
    let contextServed = false;
    let sims = 0;
    server.use(
      http.get('/api/boros/pair/context', () => {
        contextServed = true;
        return HttpResponse.json({
          ok: true,
          data: {
            markets: [row(1, 'Gate', now + 8 * DAY), row(2, 'Hyperliquid', now + 8 * DAY), row(11, 'Gate', now + 45 * DAY), row(12, 'Hyperliquid', now + 45 * DAY)],
            crossByToken: [],
            isolatedByMarket: [],
            defaultSlippageApr: 0.0025,
            maxSlippageApr: 0.1,
          },
        });
      }),
      http.post('/api/boros/pair/simulate', () => {
        sims += 1;
        return HttpResponse.json({ ok: false, error: { message: 'not expected' } }, { status: 500 });
      }),
    );
    localStorage.setItem('crossex.strategy.v1', JSON.stringify({ address: '0x1111111111111111111111111111111111111111' }));
    const tiny = book(8);
    // APRs show at any capital (2026-12-04), so a small pair still gets a
    // probe; only a pair with no locked rate at all — here no capital — has
    // nothing to compare an option with.
    tiny.perpOpen = [perp({ venue: 'GATE', side: 'LONG', qty: 0.04, imUsd: 0 }), perp({ venue: 'HYPERLIQUID', side: 'SHORT', qty: 0.04, imUsd: 0 })];
    tiny.borosOpen = tiny.borosOpen.map((l) => ({ ...l, sizeToken: 0.04, notionalUsd: 100, imUsd: 0 }));
    renderCard(tiny);

    const panel = screen.getByRole('tabpanel', { name: /^Fixed Rate Pairs/ });
    expect(await within(panel).findByText('Ready to roll')).toBeInTheDocument();
    await waitFor(() => expect(contextServed).toBe(true));
    await new Promise((r) => setTimeout(r, 300));
    expect(sims).toBe(0);
  });

  it('offsetting perps with no rate legs are ONE pair with its Boros side missing, not loose legs', () => {
    // The book after a missed roll: both perps still on, both rate legs gone.
    const g = { ...book(8), borosOpen: [] };
    renderCard(g);
    const panel = screen.getByRole('tabpanel', { name: /^Fixed Rate Pairs/ });
    const row = within(panel).getByRole('button', { name: /Gate LONG \/ Hyperliquid SHORT Boros positions missing/ });
    expect(row).toHaveAttribute('aria-expanded', 'true');
    // Both gaps are named, each with its own action, plus the one for both.
    expect(within(panel).getAllByText('0 / 100 ETH')).toHaveLength(2);
    expect(within(panel).getAllByRole('button', { name: 'Open position' })).toHaveLength(2);
    expect(within(panel).getByRole('button', { name: 'Open both Boros positions' })).toBeInTheDocument();
    // … and the other way out: stop farming it.
    expect(within(panel).getByRole('button', { name: 'Close perps' })).toBeEnabled();
    // Nothing is left over, so there is no "Ungrouped positions" card at all.
    expect(within(panel).queryByText('Ungrouped positions')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^Fixed Rate Pairs/ })).toHaveTextContent('1');
  });

  it('with ONE rate leg still on, only the other side is missing — and only it can be opened', () => {
    const base = book(8);
    const g = { ...base, borosOpen: base.borosOpen.filter((l) => l.venue === 'GATE') };
    renderCard(g);
    const panel = screen.getByRole('tabpanel', { name: /^Fixed Rate Pairs/ });
    expect(within(panel).getByRole('button', { name: /Gate LONG \/ Hyperliquid SHORT Boros position missing/ })).toBeInTheDocument();
    expect(within(panel).getAllByText('0 / 100 ETH')).toHaveLength(1);
    expect(within(panel).getAllByRole('button', { name: 'Open position' })).toHaveLength(1);
    expect(within(panel).queryByRole('button', { name: 'Open both Boros positions' })).not.toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Close perps' })).toBeEnabled();
  });

  it('a LONE perp, or a LONE rate leg, still lands in the ungrouped list', () => {
    const base = book(8);
    // One perp with nothing opposite it: no pair to form, so it stays loose.
    renderCard({ ...base, perpOpen: base.perpOpen.filter((p) => p.venue === 'GATE'), borosOpen: [] });
    let panel = screen.getByRole('tabpanel', { name: /^Fixed Rate Pairs/ });
    expect(within(panel).getByText('Ungrouped positions')).toBeInTheDocument();
    expect(within(panel).getByText('1 perp')).toBeInTheDocument();
    expect(within(panel).queryByText(/Boros positions? missing/)).not.toBeInTheDocument();
    cleanup();

    // One rate leg with no perps at all behind it.
    renderCard({ ...base, perpOpen: [], borosOpen: base.borosOpen.filter((l) => l.venue === 'GATE') });
    panel = screen.getByRole('tabpanel', { name: /^Fixed Rate Pairs/ });
    expect(within(panel).getByText('Ungrouped positions')).toBeInTheDocument();
    expect(within(panel).getByText('1 Boros position')).toBeInTheDocument();
    expect(within(panel).queryByText(/Boros positions? missing/)).not.toBeInTheDocument();
  });

  it('a pair maturing in 40 days: no banner, no flag, a folded card — and a plain Roll over button inside it', async () => {
    renderCard(book(40));
    expect(screen.queryByText(/due to roll|Roll over now/)).not.toBeInTheDocument();
    expect(screen.queryByText('Ready to roll')).not.toBeInTheDocument();
    // Nothing reminds outside the window: the card stays folded.
    const panel = screen.getByRole('tabpanel', { name: /^Fixed Rate Pairs/ });
    expect(within(panel).queryByRole('button', { name: 'Roll over' })).not.toBeInTheDocument();

    // The roll itself is the trader's at any time (his call 2026-09-30):
    // unfold the pair and the action is there, without the nudge.
    await userEvent.click(within(panel).getByRole('button', { name: /Gate LONG \/ Hyperliquid SHORT/ }));
    const roll = within(panel).getByRole('button', { name: 'Roll over' });
    expect(roll).not.toHaveClass('roll-nudge');
    await userEvent.click(roll);
    expect(within(screen.getByRole('dialog')).getByRole('group', { name: 'Pair' })).toHaveTextContent(/Gate.*LONG.*Hyperliquid.*SHORT/);
    // Opening it by hand raises no banner and no flag.
    expect(screen.queryByText(/due to roll|Roll over now/)).not.toBeInTheDocument();
    expect(screen.queryByText('Ready to roll')).not.toBeInTheDocument();
  });

  it("F37 half roll closes the card's 6 ETH, not the leg's 10", async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW * 1000);
    const row = (marketId: number, venue: string, maturity: number) => ({
      marketId,
      name: `${venue} ETH`,
      venue,
      base: 'ETH',
      tokenId: 3,
      collateral: 'ETH',
      maturity,
      midApr: 0.06,
      markApr: 0.06,
      maxRateDeviationApr: 0.02,
      isolatedOnly: false,
      onIsolatedMargin: false,
      isolatedHasPositionOrOrders: false,
      currentSize: 0,
      collateralPriceUsd: PX,
    });
    const exits: Array<{ marketId: number; size: number }[]> = [];
    server.use(
      http.get('/api/boros/pair/context', () =>
        HttpResponse.json({
          ok: true,
          data: {
            markets: [row(101, 'Gate', DATES.O), row(102, 'Gate', DATES.N), row(103, 'Hyperliquid', DATES.O), row(104, 'Hyperliquid', DATES.N)],
            crossByToken: [],
            isolatedByMarket: [],
            defaultSlippageApr: 0.0025,
            maxSlippageApr: 0.1,
          },
        }),
      ),
      http.post('/api/boros/pair/simulate', async ({ request }) => {
        const req = (await request.json()) as { intent: string; legs: { marketId: number; direction: 'long' | 'short'; size: number }[] };
        if (req.intent === 'close') exits.push(req.legs.map((l) => ({ marketId: l.marketId, size: l.size })).sort((a, b) => a.marketId - b.marketId));
        const size = req.legs[0].size;
        return HttpResponse.json({
          ok: true,
          data: {
            simulation: {
              legs: req.legs.map((l) => ({
                marketId: l.marketId,
                marketName: `m${l.marketId}`,
                venue: l.marketId <= 102 ? 'Gate' : 'Hyperliquid',
                base: 'ETH',
                direction: l.direction,
                execApr: 0.06,
                worstApr: 0.06,
                estFillSize: l.size,
                shortfallSize: 0,
                bookStatus: 'ok',
                slippageExceeded: false,
                marginRequired: 1,
                slippageApr: 0.01,
                sizing: { currentSize: 0, deltaSize: l.size, resultingSize: l.size, opposing: false, flips: false, clampedToClose: false, orderSide: l.direction },
              })),
              receiveLeg: 1,
              estSpreadApr: 0.05,
              worstSpreadApr: 0.045,
              costToCrossSize: 0.01,
              feeDragApr: 0.002,
              marginRequiredTotal: 2,
              hedgedSize: size,
              unhedgedSize: 0,
              collateral: 'ETH',
              collateralPriceUsd: PX,
              secondsToMaturity: 35 * DAY,
              reasons: [],
            },
            gate: { blockers: [], warnings: [], requiresAcknowledgement: false, opposingLegs: [] },
            eligibility: { eligible: true, code: null, reason: null },
            simulatedAtMs: Date.now(),
            gasBalanceUsd: 5,
          },
        });
      }),
    );
    localStorage.setItem('crossex.strategy.v1', JSON.stringify({ address: '0x1111111111111111111111111111111111111111' }));
    try {
      renderCard(groupOf(['G L 10', 'H S 10', 'G LONG 6 O', 'G LONG 4 N', 'H SHORT 10 O']));
      const [card] = await waitFor(() => {
        const found = hedgedCards();
        expect(found).toHaveLength(1);
        return found;
      });
      await userEvent.click(within(card).getByRole('button', { name: 'Roll over' }));
      const dialog = screen.getByRole('dialog');
      expect(await within(dialog).findByRole('textbox', { name: 'Size to roll (ETH)' }, { timeout: 10_000 })).toHaveValue('6');
      await waitFor(() => expect(exits.length).toBeGreaterThan(0), { timeout: 10_000 });
      for (const legs of exits) {
        expect(legs).toEqual([
          { marketId: 101, size: 6 },
          { marketId: 103, size: 6 },
        ]);
      }
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);
});
