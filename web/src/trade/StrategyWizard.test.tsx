/** The wizard's contract with the prefill channel: a fresh open arms step 1
 * (the Boros pair) from the intent; a resume (initialStep 2) arms the perp
 * ticket instead and never mounts the Boros one. Prefill→ticket mechanics are
 * the tickets' own suites; panel→intent is the OpportunitiesPanel suite. */
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { useEffect, useRef } from 'react';
import { describe, expect, it } from 'vitest';
import type { ActionInput, DealRequest, PreviewResponse } from '../api/types';
import { baseHandlers, echoPreviewHandler, ETH_GATE, makeDealView, previewFor, symbolHandlers, TWAP_OFF } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { StrategyWizard } from './StrategyWizard';
import { useTradeFlow, type StrategyWizardIntent } from './TradeFlow';

const INTENT: StrategyWizardIntent = {
  base: 'ETH',
  borosLongVenue: 'BINANCE',
  borosShortVenue: 'HYPERLIQUID',
  maturity: 1_760_000_000,
  // Deliberately unmapped venues: the perp legs stay unselected, so no
  // preview fires and the test needs no preview handler.
  crossexLongVenue: 'OKX',
  crossexShortVenue: 'GATE',
  notionalUsd: 10_000,
};

/** No agent, no tracked address: the Boros ticket renders its connect prompt
 * and prices nothing — the wizard's own prefill still fires. */
const agentHandlers = () => [
  http.get('/api/boros/agent', () =>
    HttpResponse.json(
      env({
        configured: false,
        root: null,
        rootMasked: null,
        accountId: 0,
        expiry: null,
        expired: false,
        canProvision: true,
      }),
    ),
  ),
  http.get('/api/boros/pair/context', () => HttpResponse.json(env({ markets: [] }))),
];

const prefillsSeen: Array<{ kind: 'boros' | 'pair'; payload: Record<string, unknown> }> = [];
function Probe() {
  const flow = useTradeFlow();
  const b = flow.borosOpenPrefill;
  const p = flow.pairPrefill;
  if (b && !prefillsSeen.some((x) => x.kind === 'boros' && x.payload.nonce === b.nonce))
    prefillsSeen.push({ kind: 'boros', payload: { ...b } });
  if (p && !prefillsSeen.some((x) => x.kind === 'pair' && x.payload.nonce === p.nonce))
    prefillsSeen.push({ kind: 'pair', payload: { ...p } });
  return null;
}

function Launch({ intent }: { intent: StrategyWizardIntent }) {
  const flow = useTradeFlow();
  const fired = useRef(false);
  useEffect(() => {
    if (fired.current) return;
    fired.current = true;
    flow.openWizard(intent);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}

/** Step 2's hedge: coin, venues and size as step 1 set them, read-only. */
const hedgeCard = () => screen.findByRole('region', { name: 'The perp hedge, set by step 1' }, { timeout: 4000 });
const OKX_ETH = { ...ETH_GATE, symbol: 'OKX_FUTURE_ETH_USDT', exchange: 'OKX' };

/** Step 2 offers no control that could change the coin, venues or size. */
const expectNoHedgeInputs = () => {
  expect(screen.queryByLabelText(/Size per leg/)).not.toBeInTheDocument();
  expect(screen.queryByRole('group', { name: 'Coin' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Long venue' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Short venue' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Swap venues/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('radiogroup', { name: 'Size unit' })).not.toBeInTheDocument();
};

const renderWizard = (intent: StrategyWizardIntent) => {
  prefillsSeen.length = 0;
  return renderWithClient(
    <>
      <Launch intent={intent} />
      <StrategyWizard />
      <Probe />
    </>,
  );
};

describe('StrategyWizard → prefills', () => {
  it('a fresh open arms step 1 with the Boros pair — venues, maturity, size', async () => {
    server.use(...agentHandlers(), ...symbolHandlers([ETH_GATE]));
    renderWizard(INTENT);

    await waitFor(() => expect(prefillsSeen).toHaveLength(1));
    expect(prefillsSeen[0].kind).toBe('boros');
    expect(prefillsSeen[0].payload).toMatchObject({
      base: 'ETH',
      longVenue: 'BINANCE',
      shortVenue: 'HYPERLIQUID',
      maturity: 1_760_000_000,
      size: 10_000,
    });
    // Step 1 is the lit step; the perp ticket is not on screen yet.
    expect(screen.getByText('Lock the rate')).toBeInTheDocument();
    expect(screen.queryByLabelText(/Size per market/)).not.toBeInTheDocument();
  });

  it('a resume (initialStep 2) shows the hedge of the held position, read-only, and never mounts the Boros ticket', async () => {
    server.use(...agentHandlers(), ...symbolHandlers([ETH_GATE]));
    renderWizard({ ...INTENT, initialStep: 2 });

    const card = within(await hedgeCard());
    expect(card.getByText('10,000 USDT')).toBeInTheDocument();
    expect(card.getByText('Sized to the Boros position you hold.')).toBeInTheDocument();
    // OKX lists no ETH perp in this fixture: said, not silently left blank.
    expect(await card.findByText('OKX lists no ETH perp on CrossEx, so this leg cannot be sent.')).toBeInTheDocument();
    expectNoHedgeInputs();
    // No prefill channel: the hedge comes from the wizard itself.
    expect(prefillsSeen.filter((x) => x.kind === 'pair')).toHaveLength(0);
    // The Boros ticket is absent entirely — those rate legs already exist.
    expect(screen.queryByRole('radiogroup', { name: 'Boros ticket mode' })).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// A succeeded step is a receipt, not a form
// ---------------------------------------------------------------------------

const HL_M = 155;
const BN_M = 158;
const MAT = 1_800_000_000;
const market = (over: Record<string, unknown> = {}) => ({
  marketId: HL_M,
  name: 'Hyperliquid ETH 31 Aug 2026',
  venue: 'HYPERLIQUID',
  base: 'ETH',
  tokenId: 3,
  collateral: 'USDT',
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

/** A wizard whose Boros step can actually be filled and executed. */
/** Pass an ARRAY of results to script SEQUENTIAL executions (a partial then
 * its completion, a retry, a close): call N answers with results[N], and the
 * last one repeats. A single result behaves as before. */
const tradableHandlers = (
  result: Record<string, unknown> | Record<string, unknown>[],
  collateral = 'USDT',
  costToCrossSize = 0,
) => {
  const sequence = Array.isArray(result) ? result : [result];
  let call = 0;
  return tradableHandlersSeq(() => sequence[Math.min(call++, sequence.length - 1)], collateral, costToCrossSize);
};

const tradableHandlersSeq = (next: () => Record<string, unknown>, collateral: string, costToCrossSize = 0) => [
  http.get('/api/boros/agent', () =>
    HttpResponse.json(
      env({
        configured: true,
        root: '0x1111111111111111111111111111111111111111',
        rootMasked: '0x1111…1111',
        accountId: 0,
        expiry: null,
        expired: false,
        canProvision: true,
      }),
    ),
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
          legs: [{ marketId: HL_M, venue: 'HYPERLIQUID', direction: 'short', execApr: 0.09, feeSize: 4, marginRequired: 1, sizing: { currentSize: 0, resultingSize: -1000, flips: false } }, { marketId: BN_M, venue: 'BINANCE', direction: 'long', execApr: 0.042, feeSize: 4, marginRequired: 1, sizing: { currentSize: 0, resultingSize: 1000, flips: false } }],
          takerFeeSize: 8,
          costToCrossSize,
          feeDragApr: 0.003,
          marginRequiredTotal: 2,
          hedgedSize: 1000,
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
  http.post('/api/boros/pair/execute', () => {
    // A scripted answer may carry its own pre-trade `estimate` (per-leg
    // `sizing.currentSize`); the rest of the object is the result.
    const { estimate = null, ...result } = next() as { estimate?: unknown } & Record<string, unknown>;
    return HttpResponse.json(env({ result, estimate, warnings: [] }));
  }),
];

const CLEAN_FILL = {
  legs: [{ marketId: HL_M, direction: 'short', filledSize: 1000, shortfallSize: 0, execApr: 0.09, feeSize: 4, failure: null }, { marketId: BN_M, direction: 'long', filledSize: 1000, shortfallSize: 0, execApr: 0.042, feeSize: 4, failure: null }],
  hedgedSize: 1000,
  unhedgedSize: 0,
  unhedgedLeg: null,
  realisedSpreadApr: 0.045,
  partial: false,
  allLegsSubmitted: true,
};

describe('StrategyWizard — a fill that closes an existing position is not new exposure', () => {
  it('does not offer to hedge a leg whose fill only closed a position the account already held', async () => {
    // The account holds +1000 on HL from before. Step 1 shorts 1000 HL and
    // longs 1000 BN: the HL short CLOSES the old long (nothing new there),
    // so only the BN long is new — a one-sided book, not a locked spread.
    // Folding raw fills read it as ±1000 hedged and armed a perp hedge for
    // exposure that does not exist.
    const closingFill = {
      ...CLEAN_FILL,
      estimate: {
        legs: [{ sizing: { currentSize: 1000, resultingSize: 0, deltaSize: -1000, opposing: true, flips: false, clampedToClose: false } }, { sizing: { currentSize: 0, resultingSize: 1000, deltaSize: 1000, opposing: false, flips: false, clampedToClose: false } }],
      },
    };
    server.use(...tradableHandlers(closingFill), ...symbolHandlers([ETH_GATE]));
    renderWizard({ ...INTENT, maturity: MAT, borosLongVenue: 'BINANCE', borosShortVenue: 'HYPERLIQUID' });
    await waitFor(() => expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', String(BN_M)));
    const confirm = await screen.findByRole('button', { name: /Confirm · 2 Boros market orders/ });
    await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(confirm);
    expect(await screen.findByText(/no shared size to hedge/i, {}, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Rate locked/ })).not.toBeInTheDocument();
  });
});

describe('StrategyWizard — the Boros step names its hedge', () => {
  it("sends the card's perp venues with every quote, so the server can check their limit", async () => {
    const seen: Array<Record<string, unknown>> = [];
    // msw takes the first handler that answers: the spy returns nothing, so the next one does.
    server.use(
      http.post('/api/boros/pair/simulate', async ({ request }) => {
        seen.push((await request.clone().json()) as Record<string, unknown>);
      }),
      ...tradableHandlers(CLEAN_FILL),
      ...symbolHandlers([ETH_GATE]),
    );
    renderWizard({ ...INTENT, maturity: MAT });
    await waitFor(() => expect(seen.length).toBeGreaterThan(0), { timeout: 4000 });
    expect(seen[0].hedge).toEqual({ base: 'ETH', longVenue: 'OKX', shortVenue: 'GATE' });
  });
});

describe('StrategyWizard — the hedge is sized off the EXECUTED collateral', () => {
  it('an ETH-collateral fill with no sizeBase hedges the 2 ETH filled, in ETH — never as dollars', async () => {
    /**
     * The old branch asked "did the caller supply a base quantity?" — which is
     * a question about what the OPPORTUNITY card knew, not about the market
     * that traded. An ETH cohort whose collateral price is unavailable arrives
     * with no `sizeBase`, so a 2-ETH fill fell into the "USD-margined" branch
     * and armed the perp pair at $2 against a ~$9,000 rate leg; the fix after
     * that armed the intent's $9,000 instead, which matches no fill at all.
     *
     * A coin collateral's fill IS a coin quantity: the perps send it as `qty`,
     * with no price needed, so the hedge is exactly the 2 ETH that filled.
     */
    const ethFill = {
      ...CLEAN_FILL,
      legs: [{ ...CLEAN_FILL.legs[0], filledSize: 2 }, { ...CLEAN_FILL.legs[1], filledSize: 2 }],
      hedgedSize: 2, // 2 ETH
    };
    server.use(...tradableHandlers(ethFill, 'ETH'), ...symbolHandlers([ETH_GATE]));
    renderWizard({
      ...INTENT,
      maturity: MAT,
      borosLongVenue: 'BINANCE',
      borosShortVenue: 'HYPERLIQUID',
      notionalUsd: 9000,
      sizeBase: undefined, // no collateral price ⇒ the card could not convert
    });

    await waitFor(() => expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', String(BN_M)));
    // With no `sizeBase` the prefill leaves the size empty (it has no coin
    // quantity to put there) — the user types the ETH size themselves. That
    // is precisely the path that produced the mis-sized hedge.
    fireEvent.change(screen.getByLabelText(/^Size per market/), { target: { value: '2' } });

    const confirm = await screen.findByRole('button', { name: /Confirm · 2 Boros market orders/ });
    await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(confirm);

    await screen.findByRole('button', { name: /Rate locked/ }, { timeout: 4000 });
    fireEvent.click(screen.getByRole('button', { name: /Rate locked/ }));

    const card = within(await hedgeCard());
    expect(card.getByText('2 ETH')).toBeInTheDocument();
    expect(card.getByText('Boros filled 2 ETH; the perps hedge 2 ETH.')).toBeInTheDocument();
    expectNoHedgeInputs();
  });
});

describe('StrategyWizard — step 1 becomes a receipt once the rate is locked', () => {
  it('replaces the Boros form with the fill summary — ONE CTA, not two', async () => {
    /**
     * The bug this pins: the ticket stayed mounted and ARMED under the wizard's
     * advance button, so the modal showed both `Confirm · 2 Boros market
     * orders` and `Rate locked ✓ — hedge the perps`. The same pair could then
     * be fired a second time by a user the wizard had just told the rate was
     * locked.
     */
    server.use(...tradableHandlers(CLEAN_FILL, 'USDT', 2.5), ...symbolHandlers([ETH_GATE]));
    renderWizard({ ...INTENT, maturity: MAT, borosLongVenue: 'BINANCE', borosShortVenue: 'HYPERLIQUID' });

    // The wizard's own prefill arms both legs and the size; just wait for it.
    await waitFor(() =>
      expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', String(BN_M)),
    );
    expect(screen.getByLabelText('Market B')).toHaveAttribute('data-value', String(HL_M));

    const confirm = await screen.findByRole('button', { name: /Confirm · 2 Boros market orders/ });
    await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(confirm);

    // The receipt appears…
    await screen.findByText(/1,000 USDT hedged/, undefined, { timeout: 4000 });
    // …and the form is GONE: no confirm, no size box, nothing to re-fire.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Confirm · 2 Boros market orders/ })).not.toBeInTheDocument(),
    );
    expect(screen.queryByLabelText(/^Size per market/)).not.toBeInTheDocument();
    // Exactly one way forward.
    expect(screen.getByRole('button', { name: /Rate locked\s*— hedge the perps/ })).toBeInTheDocument();
    // And no Dismiss — the receipt IS the step; hiding it would blank it.
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
    const receipt = within(screen.getByRole('status'));
    expect(receipt.getByText(/^Binance ETH 31 Aug 2026 · /)).toBeInTheDocument();
    expect(receipt.getByText(/^Hyperliquid ETH 31 Aug 2026 · /)).toBeInTheDocument();
    expect(receipt.queryByText(/^Leg [AB] · /)).not.toBeInTheDocument();
    expect(receipt.getByText('Fee')).toBeInTheDocument();
    expect(receipt.getByText('2.5 USDT')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// The step-1 BOOK: every execution folds; "locked" means the book is clean
// ---------------------------------------------------------------------------

/** The sentinel a not-submitted leg comes back as (orders.ts `notSubmitted`). */
const NOT_SUBMITTED = {
  marketId: 0,
  direction: 'short',
  filledSize: 0,
  shortfallSize: 0,
  execApr: null,
  feeSize: null,
  failure: null,
};

/** Both legs venue-rejected: fills 0 under a 200. The old receipt gate read
 * `unhedgedSize > 0`, which is 0 here — and showed "Rate locked ✓". */
const ZERO_FILL = {
  legs: [{ marketId: HL_M, direction: 'short', filledSize: 0, shortfallSize: 1000, execApr: null, feeSize: null, failure: { code: 'rate-deviation', message: 'rate moved beyond the band' } }, { marketId: BN_M, direction: 'long', filledSize: 0, shortfallSize: 1000, execApr: null, feeSize: null, failure: { code: 'rate-deviation', message: 'rate moved beyond the band' } }],
  hedgedSize: 0,
  unhedgedSize: 0,
  unhedgedLeg: null,
  realisedSpreadApr: null,
  partial: true,
  allLegsSubmitted: true,
};

/** Leg A fills whole, leg B falls 400 short: 600 hedged, 400 directional. */
const PARTIAL_600 = {
  legs: [{ marketId: HL_M, direction: 'short', filledSize: 1000, shortfallSize: 0, execApr: 0.09, feeSize: 4, failure: null }, { marketId: BN_M, direction: 'long', filledSize: 600, shortfallSize: 400, execApr: 0.042, feeSize: 3, failure: null }],
  hedgedSize: 600,
  unhedgedSize: 400,
  unhedgedLeg: 0,
  realisedSpreadApr: null,
  partial: true,
  allLegsSubmitted: true,
};

/** The 400-unit one-leg completion of PARTIAL_600's deficient leg B. */
const COMPLETION_400 = {
  legs: [NOT_SUBMITTED, { marketId: BN_M, direction: 'long', filledSize: 400, shortfallSize: 0, execApr: 0.041, feeSize: 2, failure: null }],
  hedgedSize: 0,
  unhedgedSize: 0,
  unhedgedLeg: null,
  realisedSpreadApr: null,
  partial: false,
  allLegsSubmitted: false,
};

/** The same completion, FAILED at the venue — still a 200. */
const COMPLETION_FAIL = {
  legs: [NOT_SUBMITTED, { marketId: BN_M, direction: 'long', filledSize: 0, shortfallSize: 400, execApr: null, feeSize: null, failure: { code: 'insufficient-depth', message: 'not enough depth inside the band' } }],
  hedgedSize: 0,
  unhedgedSize: 0,
  unhedgedLeg: null,
  realisedSpreadApr: null,
  partial: true,
  allLegsSubmitted: false,
};

/** Both legs short by DIFFERENT amounts: 500 hedged, 200 directional. */
const UNEVEN_PARTIAL = {
  legs: [{ marketId: HL_M, direction: 'short', filledSize: 700, shortfallSize: 300, execApr: 0.09, feeSize: 3, failure: null }, { marketId: BN_M, direction: 'long', filledSize: 500, shortfallSize: 500, execApr: 0.042, feeSize: 2, failure: null }],
  hedgedSize: 500,
  unhedgedSize: 200,
  unhedgedLeg: 0,
  realisedSpreadApr: null,
  partial: true,
  allLegsSubmitted: true,
};

/** The pair-shaped retry Retry arms for UNEVEN_PARTIAL (min shortfall 300),
 * filling clean. The book is then 1000/800 — still 200 directional. */
const RETRY_300 = {
  legs: [{ marketId: HL_M, direction: 'short', filledSize: 300, shortfallSize: 0, execApr: 0.088, feeSize: 1, failure: null }, { marketId: BN_M, direction: 'long', filledSize: 300, shortfallSize: 0, execApr: 0.043, feeSize: 1, failure: null }],
  hedgedSize: 300,
  unhedgedSize: 0,
  unhedgedLeg: null,
  realisedSpreadApr: 0.045,
  partial: false,
  allLegsSubmitted: true,
};

/** A deliberate one-leg lock (the ticket's Single mode). */
const SINGLE_LOCK = {
  legs: [{ marketId: HL_M, direction: 'short', filledSize: 1000, shortfallSize: 0, execApr: 0.09, feeSize: 4, failure: null }, NOT_SUBMITTED],
  hedgedSize: 0,
  unhedgedSize: 0,
  unhedgedLeg: null,
  realisedSpreadApr: null,
  partial: false,
  allLegsSubmitted: false,
};

const WIZ = { ...INTENT, maturity: MAT, borosLongVenue: 'BINANCE', borosShortVenue: 'HYPERLIQUID' };

/** Arm, wait for the tradable state, hold-to-confirm the pair. */
const confirmPair = async () => {
  await waitFor(() => expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', String(BN_M)));
  const confirm = await screen.findByRole('button', { name: /Confirm · 2 Boros market orders/ });
  await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 4000 });
  fireEvent.pointerDown(confirm);
};

describe('StrategyWizard — the book decides, not the last result', () => {
  it('a ZERO fill keeps the live ticket: no receipt, no Continue, Retry works', async () => {
    /**
     * The receipt gate used to read `unhedgedSize > 0`, and a both-legs-zero
     * rejection reports unhedgedSize 0 — so nothing filled, the ticket
     * unmounted, and "Rate locked ✓ — hedge the perps" armed a FULL-SIZE perp
     * pair against a rate position that does not exist, over dead
     * Complete/Retry buttons.
     */
    server.use(...tradableHandlers(ZERO_FILL), ...symbolHandlers([ETH_GATE]));
    renderWizard(WIZ);
    await confirmPair();

    // The ticket's own failure report, with its REAL remediation…
    expect(await screen.findByRole('button', { name: 'Retry' }, { timeout: 4000 })).toBeEnabled();
    // …and nothing claiming a rate was locked.
    expect(screen.queryByRole('button', { name: /Rate locked/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Continue anyway/ })).not.toBeInTheDocument();
  }, 15_000);

  it('a partial and its completion make ONE aggregate receipt, sizing the hedge', async () => {
    /**
     * The old merge kept the PRE-completion hedgedSize (600) and the receipt
     * described whichever result came last — the book is what actually traded:
     * 1000/1000 after the top-up.
     */
    server.use(...tradableHandlers([PARTIAL_600, COMPLETION_400]), ...symbolHandlers([ETH_GATE]));
    renderWizard({ ...WIZ, notionalUsd: 1000 });
    await confirmPair();

    // Partial: the wizard names the unmatched size and the ticket stays live.
    expect(await screen.findByText(/differ by 400 USDT/, undefined, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Rate locked/ })).not.toBeInTheDocument();

    // Complete the deficient leg through the ticket's own report.
    fireEvent.click(screen.getByRole('button', { name: 'Complete now at market' }));
    const complete = await screen.findByRole('button', { name: /^Confirm · complete market/ }, { timeout: 4000 });
    await waitFor(() => expect(complete).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(complete);

    // ONE receipt, reading the AGGREGATE — not the 400 top-up, not the stale 600.
    await screen.findByText(/1,000 USDT hedged/, undefined, { timeout: 4000 });
    fireEvent.click(screen.getByRole('button', { name: /Rate locked/ }));
    // The completion filled the rest: the whole 1,000 asked, so no "of".
    const card = within(await hedgeCard());
    expect(card.getByText('1,000 USDT')).toBeInTheDocument();
    expect(card.getByText('Boros filled 1,000 USDT; the perps hedge 1,000 USDT.')).toBeInTheDocument();
  }, 20_000);

  it('a FAILED completion leaves the residual standing', async () => {
    // The old merge zeroed unhedgedSize on ANY completion result — including
    // one whose leg filled nothing — erasing a residual that still exists.
    server.use(...tradableHandlers([PARTIAL_600, COMPLETION_FAIL]), ...symbolHandlers([ETH_GATE]));
    renderWizard({ ...WIZ, notionalUsd: 1000 });
    await confirmPair();
    await screen.findByText(/differ by 400 USDT/, undefined, { timeout: 4000 });

    fireEvent.click(screen.getByRole('button', { name: 'Complete now at market' }));
    const complete = await screen.findByRole('button', { name: /^Confirm · complete market/ }, { timeout: 4000 });
    await waitFor(() => expect(complete).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(complete);

    // The completion failed at the venue: the round-trip settles back into a
    // live one-leg report with remediation (clicking Complete cleared the
    // pair report, so this button is the failed completion's own)…
    expect(
      await screen.findByRole('button', { name: /Retry the rest/ }, { timeout: 4000 }),
    ).toBeInTheDocument();
    // …and the 400 stays flagged; nothing claims the rate is locked. (The old
    // merge zeroed the residual here and rendered the receipt.)
    expect(screen.getByText(/differ by 400 USDT/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Rate locked/ })).not.toBeInTheDocument();
  }, 20_000);

  it('a pair-shaped Retry ADDS to the book — the hedge is the aggregate', async () => {
    /**
     * Retry after a both-short partial re-arms a PAIR at the min shortfall,
     * and its result REPLACED `locked`: the receipt read "300 hedged" and the
     * perps armed at 300 against a true book of 1000/800.
     */
    server.use(...tradableHandlers([UNEVEN_PARTIAL, RETRY_300]), ...symbolHandlers([ETH_GATE]));
    renderWizard({ ...WIZ, notionalUsd: 1000 });
    await confirmPair();
    await screen.findByText(/differ by 200 USDT/, undefined, { timeout: 4000 });

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const retry = await screen.findByRole('button', { name: /Confirm · 2 Boros market orders/ }, { timeout: 4000 });
    await waitFor(() => expect(retry).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(retry);

    // The retry's own clean report shows inside the ticket (300 hedged)…
    await screen.findByText(/300 USDT hedged/, undefined, { timeout: 4000 });
    // …but the BOOK is 1000/800: still lopsided, still no "Rate locked ✓".
    expect(screen.getByText(/differ by 200 USDT/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Rate locked/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Continue anyway/ }));
    const card = within(await hedgeCard());
    expect(card.getByText('800 USDT')).toBeInTheDocument();
  }, 20_000);

  it('a single-leg lock is one-sided exposure — never "Rate locked ✓"', async () => {
    // A one-leg result reports unhedgedSize 0, so the old gate read it as a
    // clean pair lock and armed BOTH perp legs at the full intent size.
    server.use(...tradableHandlers(SINGLE_LOCK), ...symbolHandlers([ETH_GATE]));
    renderWizard(WIZ);
    await waitFor(() => expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', String(BN_M)));
    // The wizard has no Pair/Single choice — it locks the pair the card
    // quoted. The mocked result is one-sided regardless, which is the state
    // under test: a half-filled lock must never read as a clean pair.
    const confirm = await screen.findByRole('button', { name: /Confirm · 2 Boros market orders/ });
    await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(confirm);

    expect(
      await screen.findByText(/Only one Boros position is open/, undefined, { timeout: 4000 }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Rate locked/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Continue anyway/ })).not.toBeInTheDocument();

    // And leaving THIS is guarded: one leg on is exposure, whatever made it.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(
      await screen.findByText(/perps not open: you carry price risk/),
    ).toBeInTheDocument();
  }, 15_000);

  it('a one-sided lock warns on the way out — the wizard cannot close it', async () => {
    // The wizard OPENS: it has no Close intent (step 1 locks the rate a card
    // quoted). So a half-filled lock is not unwound here — it is announced,
    // and leaving carries the naked-exposure warning. Unwinding happens in
    // Positions or the standalone Boros ticket, both of which can close.
    server.use(...tradableHandlers([SINGLE_LOCK]), ...symbolHandlers([ETH_GATE]));
    renderWizard(WIZ);
    await waitFor(() => expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', String(BN_M)));
    const confirm = await screen.findByRole('button', { name: /Confirm · 2 Boros market orders/ });
    await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(confirm);
    await screen.findByText(/Only one Boros position is open/, undefined, { timeout: 4000 });

    // Leaving with one side on must NOT be silent: the rate is locked and
    // unhedged, which is directional exposure the user has to be told about.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(await screen.findByText(/perps not open: you carry price risk/, undefined, { timeout: 4000 })).toBeInTheDocument();
  }, 20_000);
});

describe('StrategyWizard — step 2 confirms what step 1 did', () => {
  it('Back → Continue keeps step 1 as it was and step 2 on the same hedge', async () => {
    server.use(...tradableHandlers(CLEAN_FILL), ...symbolHandlers([ETH_GATE, OKX_ETH]));
    renderWizard(WIZ);
    await confirmPair();

    fireEvent.click(await screen.findByRole('button', { name: /Rate locked/ }, { timeout: 4000 }));
    expect(within(await hedgeCard()).getByText('1,000 USDT')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Back to Boros/ }));
    // Step 1 is still the receipt of what traded.
    expect(await screen.findByText(/1,000 USDT hedged/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Rate locked/ }));
    expect(within(await hedgeCard()).getByText('1,000 USDT')).toBeInTheDocument();
    expectNoHedgeInputs();
  }, 15_000);

  it('sends exactly the coin, venues and filled size step 1 set — a part fill hedges the part', async () => {
    // Boros fills 3.2 of the 5 ETH asked. The perps must hedge 3.2 ETH, and
    // step 2 must say so and offer nothing that changes it.
    const PART = {
      ...CLEAN_FILL,
      legs: [
        { ...CLEAN_FILL.legs[0], filledSize: 3.2, shortfallSize: 1.8 },
        { ...CLEAN_FILL.legs[1], filledSize: 3.2, shortfallSize: 1.8 },
      ],
      hedgedSize: 3.2,
      partial: true,
    };
    const calls: ActionInput[][] = [];
    server.use(...tradableHandlers(PART, 'ETH'), ...symbolHandlers([ETH_GATE, OKX_ETH]), echoPreviewHandler({ calls }));
    renderWizard({ ...WIZ, notionalUsd: 12_500, sizeBase: 5 });
    await confirmPair();

    // A clean pair fill of a part is a clean book: Continue is offered.
    fireEvent.click(await screen.findByRole('button', { name: /Rate locked/ }, { timeout: 4000 }));
    const card = within(await hedgeCard());
    expect(card.getByText('3.2 ETH')).toBeInTheDocument();
    expect(card.getByText('Boros filled 3.2 ETH of 5 ETH; the perps hedge 3.2 ETH.')).toBeInTheDocument();
    expect(card.getByText(/OKX/)).toBeInTheDocument();
    expect(card.getByText(/Gate/)).toBeInTheDocument();
    expectNoHedgeInputs();

    // What it quotes (and so sends) is that hedge: OKX long, Gate short, 3.2 ETH each.
    await waitFor(() => expect(calls.length).toBeGreaterThan(0), { timeout: 4000 });
    const legs = calls.at(-1)!.map((a) => ({ symbol: a.symbol, side: 'side' in a ? a.side : null, qty: 'qty' in a ? a.qty : null, notional: 'notional' in a ? a.notional : undefined }));
    expect(legs).toEqual(
      expect.arrayContaining([
        { symbol: 'OKX_FUTURE_ETH_USDT', side: 'BUY', qty: '3.2', notional: undefined },
        { symbol: 'GATE_FUTURE_ETH_USDT', side: 'SELL', qty: '3.2', notional: undefined },
      ]),
    );
  }, 20_000);

  it('Continue waits while a Boros order is in flight', async () => {
    server.use(...tradableHandlers([UNEVEN_PARTIAL]), ...symbolHandlers([ETH_GATE]));
    renderWizard({ ...WIZ, notionalUsd: 1000 });
    await confirmPair();
    const cont = await screen.findByRole('button', { name: /Continue anyway/ }, { timeout: 4000 });
    expect(cont).toBeEnabled();
    // A retry in flight would move the book under step 2.
    server.use(http.post('/api/boros/pair/execute', () => new Promise<never>(() => {})));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const retry = await screen.findByRole('button', { name: /Confirm · 2 Boros market orders/ }, { timeout: 4000 });
    await waitFor(() => expect(retry).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(retry);
    await waitFor(() => expect(screen.getByRole('button', { name: /Continue anyway/ })).toBeDisabled(), { timeout: 4000 });
  }, 20_000);
});

describe('StrategyWizard — leaving and closing are deliberate', () => {
  it('the leave warning cannot be walked through by a second Escape', async () => {
    // Modal forwards Escape unfiltered, so a HELD key's auto-repeat (or a
    // backdrop double-click) used to arm the guard and confirm it in one
    // perceived gesture. Only the banner's explicit Leave closes now.
    server.use(...agentHandlers(), ...symbolHandlers([ETH_GATE]));
    renderWizard({ ...INTENT, initialStep: 2 });
    await hedgeCard();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(
      await screen.findByText(/perps not open: you carry price risk/),
    ).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    // Still open, still warning.
    expect(screen.getByText('Finish this strategy')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(screen.queryByText('Finish this strategy')).not.toBeInTheDocument());
  });

  it('the modal cannot be closed while a Boros execution is in flight', async () => {
    // Unmounting the executing ticket skips its onSuccess: the fill report and
    // its remediation die unseen while the order executes at the venue anyway.
    server.use(
      http.post('/api/boros/pair/execute', () => new Promise<never>(() => {})),
      ...tradableHandlers(CLEAN_FILL),
      ...symbolHandlers([ETH_GATE]),
    );
    renderWizard(WIZ);
    await waitFor(() => expect(screen.getByLabelText('Market A')).toHaveAttribute('data-value', String(BN_M)));
    expect(screen.getByRole('button', { name: 'close' })).toBeInTheDocument();

    const confirm = await screen.findByRole('button', { name: /Confirm · 2 Boros market orders/ });
    await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(confirm);

    // In flight: the ✕ goes away and Escape is inert.
    await waitFor(
      () => expect(screen.queryByRole('button', { name: 'close' })).not.toBeInTheDocument(),
      { timeout: 4000 },
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByText('Open this strategy')).toBeInTheDocument();
  }, 15_000);
});

describe('StrategyWizard: how the hedge ended', () => {
  const HELD: StrategyWizardIntent = { ...INTENT, initialStep: 2, sizeBase: 100 };
  const COIN_PX = 2_500;

  const hedgeHandlers = (fills: Array<[long: number, short: number]>, deals: DealRequest[] = [], hang = false) => [
    http.post('/api/preview', async ({ request }) => {
      const { actions } = (await request.json()) as { actions: ActionInput[] };
      const fees = { makerRate: 0.0002, takerRate: 0.0005, specialOverride: false, quote: 'USDT' };
      return HttpResponse.json(
        env<PreviewResponse>({
          makerLeg: { auto: 'a', why: 'book' },
          twapDefault: TWAP_OFF,
          previews: actions.map((a, index) => {
            const sized = a as { qty?: string; notional?: string };
            const qty = String(sized.qty ?? Number(sized.notional) / COIN_PX);
            return previewFor(a, {
              index,
              qty,
              estNotional: 1_000,
              leverage: { requested: 50, max: 50 },
              ...(a.kind === 'open-limit'
                ? { price: '2499', restEstimate: { bestBid: 2499, bestAsk: 2501, mid: 2500 }, fees: { ...fees, est: { maker: 0.2 } } }
                : {
                    fillEstimate: { qty, avgPrice: 2500.5, worstPrice: 2501, midPrice: 2500, slippagePct: 0.02, source: 'venue-orderbook', confidence: 'high', venue: 'GATE' },
                    fees: { ...fees, est: { taker: 0.5 } },
                  }),
            });
          }),
        }),
      );
    }),
    http.post('/api/deals', async ({ request }) => {
      deals.push((await request.json()) as DealRequest);
      if (hang) await new Promise(() => {});
      return HttpResponse.json(env({ id: deals.at(-1)!.id }), { status: 202 });
    }),
    http.get('/api/books/:symbol', ({ params }) => HttpResponse.json(env({ symbol: String(params.symbol), bestBid: 2499, bestAsk: 2501, mid: 2500 }))),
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
    ...agentHandlers(),
    ...symbolHandlers([ETH_GATE, OKX_ETH]),
    ...baseHandlers(),
  ];

  const hold = async () => {
    const button = await screen.findByRole('button', { name: 'Execute pair' }, { timeout: 4000 });
    await waitFor(() => expect(button).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(button);
  };
  const rest = (size: string) => screen.findByRole('button', { name: `Hedge the rest · ${size}` }, { timeout: 4000 });
  const open = () => screen.queryByText('Finish this strategy') !== null;

  it('3 of 10, then 4 of the 7 left, then 3 of 3: each try takes what is left, and only the last one ends it', async () => {
    const deals: DealRequest[] = [];
    server.use(...hedgeHandlers([[3, 3], [4, 4], [3, 3]], deals));
    renderWizard({ ...HELD, sizeBase: 10 });
    await hold();
    const first = await rest('7 ETH');
    expect(screen.getByText('Perps hedge 3 ETH of 10 ETH. The rest carries price risk until you hedge it.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View position' })).toBeNull();
    fireEvent.click(first);
    expect(await screen.findByText('3 ETH of 10 ETH is hedged. This order opens 7 ETH more on each leg.')).toBeInTheDocument();
    await hold();
    fireEvent.click(await rest('3 ETH'));
    await hold();
    expect(await screen.findByRole('button', { name: 'View position' }, { timeout: 4000 })).toBeInTheDocument();
    expect(deals.map((d) => Number(d.qty))).toEqual([10, 7, 3]);
    expect(new Set(deals.map((d) => d.id)).size).toBe(3);
    expect(screen.queryByText(/price risk/)).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(open()).toBe(false));
  }, 20_000);

  it('a dollar size adds up the same way, though the fills are in coins', async () => {
    const deals: DealRequest[] = [];
    server.use(...hedgeHandlers([[1.2, 1.2], [1.6, 1.6]], deals));
    renderWizard({ ...INTENT, initialStep: 2 });
    await hold();
    fireEvent.click(await rest('7,000 USDT'));
    await hold();
    expect(await rest('3,000 USDT')).toBeInTheDocument();
    expect(deals.map((d) => Number(d.qty))).toEqual([4, 2.8]);
  }, 20_000);

  it('nothing filled: the same size can go again as a new order', async () => {
    const deals: DealRequest[] = [];
    server.use(...hedgeHandlers([[0, 0], [100, 100]], deals));
    renderWizard(HELD);
    await hold();
    const again = await rest('100 ETH');
    expect(screen.getByText(/perps not open: you carry price risk/)).toBeInTheDocument();
    fireEvent.click(again);
    await hold();
    expect(await screen.findByRole('button', { name: 'View position' }, { timeout: 4000 })).toBeInTheDocument();
    expect(deals.map((d) => Number(d.qty))).toEqual([100, 100]);
    expect(deals[1]!.id).not.toBe(deals[0]!.id);
  }, 20_000);

  it('60 long and 40 short: the next order takes the 40 both legs still need', async () => {
    server.use(...hedgeHandlers([[60, 40]]));
    renderWizard(HELD);
    await hold();
    expect(await rest('40 ETH')).toBeInTheDocument();
    expect(screen.getByText(/^Still to open: 40 ETH long, 60 ETH short\./)).toBeInTheDocument();
  }, 15_000);

  it('100 long and 40 short: names the missing leg by itself, offers no pair order, and neither Escape nor the X closes', async () => {
    server.use(...hedgeHandlers([[100, 40]]));
    renderWizard(HELD);
    await hold();
    expect(await screen.findByText('Still to open: 60 ETH short. This carries price risk until you hedge it.', undefined, { timeout: 4000 })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Hedge the rest/ })).toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'close' }));
    expect(open()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(open()).toBe(false));
  }, 15_000);

  it('the window is locked while the hedge is on its way to the server', async () => {
    const deals: DealRequest[] = [];
    server.use(...hedgeHandlers([], deals, true));
    renderWizard(HELD);
    await hold();
    await waitFor(() => expect(deals).toHaveLength(1), { timeout: 4000 });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'close' })).toBeNull());
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(open()).toBe(true);
    expect(screen.queryByText(/price risk/)).toBeNull();
  }, 15_000);

  it('a held position has no step 1 to change, so it does not say to go back', async () => {
    server.use(...hedgeHandlers([]));
    renderWizard(HELD);
    await hedgeCard();
    expect(screen.queryByText(/go back to step 1/)).toBeNull();
  });

  it('a clean step 1 cannot change, and Back goes away once the hedge is sent', async () => {
    const deals: DealRequest[] = [];
    server.use(...tradableHandlers(CLEAN_FILL), ...hedgeHandlers([], deals, true));
    renderWizard(WIZ);
    await confirmPair();
    fireEvent.click(await screen.findByRole('button', { name: /Rate locked/ }, { timeout: 4000 }));
    await hedgeCard();
    expect(screen.queryByText(/go back to step 1/)).toBeNull();
    expect(screen.getByRole('button', { name: /Back to Boros/ })).toBeInTheDocument();
    await hold();
    await waitFor(() => expect(deals).toHaveLength(1), { timeout: 4000 });
    await waitFor(() => expect(screen.queryByRole('button', { name: /Back to Boros/ })).toBeNull());
  }, 20_000);

  it('a step 1 with its legs apart can still change, so step 2 says to go back', async () => {
    server.use(...tradableHandlers(PARTIAL_600), ...hedgeHandlers([]));
    renderWizard(WIZ);
    await confirmPair();
    fireEvent.click(await screen.findByRole('button', { name: /Continue anyway/ }, { timeout: 4000 }));
    await hedgeCard();
    expect(screen.getByText(/go back to step 1/)).toBeInTheDocument();
  }, 20_000);
});

describe('StrategyWizard — token-collateral aggregate sizing', () => {
  it('scales the USD notional by hedged/sizeBase and passes the coin size', async () => {
    const ETH_FILL = {
      ...CLEAN_FILL,
      legs: [{ ...CLEAN_FILL.legs[0], filledSize: 2 }, { ...CLEAN_FILL.legs[1], filledSize: 2 }],
      hedgedSize: 2,
    };
    server.use(...tradableHandlers(ETH_FILL, 'ETH'), ...symbolHandlers([ETH_GATE]));
    renderWizard({ ...WIZ, notionalUsd: 9000, sizeBase: 3 });
    await confirmPair();

    // The receipt reads the book in the executed collateral.
    await screen.findByText(/2 ETH hedged/, undefined, { timeout: 4000 });
    fireEvent.click(screen.getByRole('button', { name: /Rate locked/ }));
    // The 2 ETH that filled, in ETH — not the 3 the card intended.
    expect(within(await hedgeCard()).getByText('2 ETH')).toBeInTheDocument();
  }, 15_000);
});

const SPREAD_M = 59;
const spreadHandlers = (fill: Record<string, unknown>) => [
  http.get('/api/boros/pair/context', () =>
    HttpResponse.json(
      env({
        markets: [],
        spreadMarkets: [
          market({ marketId: SPREAD_M, name: 'HL-Binance spread', venue: 'HL-Binance', collateral: 'ETH', spreadVenues: ['HYPERLIQUID', 'BINANCE'] }),
        ],
        crossByToken: [{ tokenId: 3, available: 3_000 }],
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
          collateral: 'ETH',
          spreadApr: 0.0285,
          worstCaseSpreadApr: 0.02,
          legs: [{ marketId: SPREAD_M, direction: 'short', execApr: 0.0285, feeSize: 1, marginRequired: 1, sizing: { currentSize: 0, resultingSize: -2_333, flips: false } }],
          takerFeeSize: 1,
          costToCrossSize: 1.2,
          feeDragApr: 0.003,
          marginRequiredTotal: 1,
          hedgedSize: 2_333,
          unhedgedSize: 0,
          collateralPriceUsd: 2_500,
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
  ...tradableHandlers(fill, 'ETH'),
  ...symbolHandlers([ETH_GATE]),
];

describe('StrategyWizard — a spread open that fills 60%', () => {
  it('sizes the perp hedge to the 60% the spread filled, at $6M', async () => {
    const FILLED = 1_399.8;
    const spreadPartial = {
      legs: [
        {
          marketId: SPREAD_M,
          direction: 'short',
          filledSize: FILLED,
          shortfallSize: 933.2,
          execApr: 0.0285,
          feeSize: 1,
          failure: { code: 'insufficient-depth', message: 'thin' },
        },
      ],
      hedgedSize: FILLED,
      unhedgedSize: 0,
      unhedgedLeg: null,
      realisedSpreadApr: null,
      partial: true,
      filledNothing: false,
      allLegsSubmitted: true,
    };
    server.use(...spreadHandlers(spreadPartial));
    renderWizard({ ...WIZ, notionalUsd: 5_832_500, sizeBase: 2_333 });
    const confirm = await screen.findByRole('button', { name: /1 Boros market order/ }, { timeout: 4000 });
    await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(confirm);

    await screen.findByRole('button', { name: /Rate locked/ }, { timeout: 4000 });
    expect(within(screen.getByRole('status')).queryByText('Fee')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Rate locked/ }));
    const card = within(await hedgeCard());
    expect(card.getByText('1,399.8 ETH')).toBeInTheDocument();
    expect(card.getByText('Boros filled 1,399.8 ETH of 2,333 ETH; the perps hedge 1,399.8 ETH.')).toBeInTheDocument();
  }, 20_000);
});

describe('StrategyWizard — a spread open that fills in full', () => {
  it('shows the ticket trade fee on the step 1 receipt', async () => {
    const spreadFull = {
      legs: [
        {
          marketId: SPREAD_M,
          direction: 'short',
          filledSize: 2_333,
          shortfallSize: 0,
          execApr: 0.0285,
          feeSize: null,
          failure: null,
        },
      ],
      hedgedSize: 2_333,
      unhedgedSize: 0,
      unhedgedLeg: null,
      realisedSpreadApr: 0.0285,
      partial: false,
      filledNothing: false,
      allLegsSubmitted: true,
    };
    server.use(...spreadHandlers(spreadFull));
    renderWizard({ ...WIZ, notionalUsd: 5_832_500, sizeBase: 2_333 });
    const confirm = await screen.findByRole('button', { name: /1 Boros market order/ }, { timeout: 4000 });
    await waitFor(() => expect(confirm).toBeEnabled(), { timeout: 4000 });
    fireEvent.pointerDown(confirm);

    await screen.findByRole('button', { name: /Rate locked/ }, { timeout: 4000 });
    const receipt = within(screen.getByRole('status'));
    expect(receipt.getByText('Fee')).toBeInTheDocument();
    expect(receipt.getByText('1.2 ETH')).toBeInTheDocument();
  }, 20_000);
});
