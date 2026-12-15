/** The opportunities panel drives one query from five persisted controls and
 * renders the server's ranking as collapsible cards. The canonical ETH/USDT
 * cohort lives in test/fixtures; degraded variants are spelled per case. */
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import type { OpportunityLeg, OpportunityPair, Rebate, SymbolRule } from '../api/types';
import {
  agentStatus,
  baseHandlers,
  ETH_GATE,
  makeOpportunitiesResult,
  makeOpportunityBorosLeg,
  makeOpportunityGroup,
  makeOpportunityLeg,
  makeOpportunityMarketRow,
  makeOpportunityPair,
  opportunitiesHandler,
  OPP_MATURITY,
  OPP_NT,
  symbolHandlers,
} from '../test/fixtures';
import { env, server } from '../test/server';
import { STRATEGY_STORAGE_KEY } from './HomeControls';
import { renderWithClient } from '../test/utils';
import { useTradeFlow } from '../trade/TradeFlow';
import { OPPORTUNITIES_STORAGE_KEY, OpportunitiesPanel } from './OpportunitiesPanel';
import { OPPORTUNITY_FILTERS_STORAGE_KEY } from './opportunityFilters';

/** The blob v2 supersedes — seeded by hand in the migration tests. */
const LEGACY_KEY = 'crossex.opportunities.v1';

const paramsOf = (url: string) => Object.fromEntries(new URL(url).searchParams);

/** The card's collapse toggle, one per group. */
const toggles = () => screen.getAllByRole('button', { name: /^(Show|Hide) details for/ });

/** The card's one CTA — opens the guided wizard. Its accessible name is the
 * aria-label, which carries the card's identity — many cards per cohort
 * differ only by their legs. */
const executeButtons = () => screen.getAllByRole('button', { name: /^Open this strategy — / });

/** Every knob lives inside the collapsed assumptions strip — open it first. */
/** Every knob is always on screen now — kept so the call sites read as before. */
const openAssumptions = async () => {};

/** A perp setting is a small menu: open it, pick the option. */
async function pickSetting(setting: string, option: RegExp | string) {
  await userEvent.click(screen.getByRole('button', { name: new RegExp(`^${setting}:`) }));
  await userEvent.click(screen.getByRole('option', { name: option }));
}

/** A perp setting's trigger names its pick: "Perp entry mode: Limit + Market". */
const settingPick = (setting: string) =>
  screen.getByRole('button', { name: new RegExp(`^${setting}:`) }).getAttribute('aria-label')!.split(': ')[1];

/** The canonical pair with a cost overridden, keeping the server's identity
 * exact: netFixedApr = execSpreadApr − totalUsd/NT and estProfit = net × NT. */
function pairWithCosts(over: Partial<OpportunityPair['costs']>): OpportunityPair {
  const base = makeOpportunityPair();
  const costs = { ...base.costs, ...over };
  const totalUsd =
    costs.borosTakerFeeUsd +
    costs.borosSettleFeeUsd +
    (costs.perpEntryFeesUsd ?? 0) +
    (costs.perpEntrySlippageUsd ?? 0) +
    (costs.perpExitFeesUsd ?? 0) +
    (costs.perpExitSlippageUsd ?? 0);
  const netFixedApr = (base.execSpreadApr as number) - totalUsd / OPP_NT;
  return {
    ...base,
    costs: { ...costs, totalUsd, annualizedApr: totalUsd / OPP_NT },
    netFixedApr,
    estProfitUsd: netFixedApr * OPP_NT,
  };
}

/** Rolling: the perp legs are never closed, so both exit costs are ZERO. */
const rollPair = () => pairWithCosts({ perpExitFeesUsd: 0, perpExitSlippageUsd: 0 });
const rollGroup = () => makeOpportunityGroup({ pairs: [rollPair()] });
const ROLL_PROFIT = rollPair().estProfitUsd as number;

/** A BTC group whose every nullable field is null — the null-tolerance case. */
function nullBtcGroup() {
  const legs = {
    shortLeg: makeOpportunityLeg({
      venue: 'BYBIT',
      crossexVenue: 'BYBIT',
      crossexSymbol: 'BYBIT_FUTURE_BTC_USDT',
      base: 'BTC',
    }),
    longLeg: makeOpportunityLeg({
      venue: 'GATE',
      crossexVenue: 'GATE',
      crossexSymbol: 'GATE_FUTURE_BTC_USDT',
      base: 'BTC',
    }),
    borosLegs: [
      makeOpportunityBorosLeg({ marketId: 201, venue: 'BYBIT', midApr: 0.06, execApr: null }),
      makeOpportunityBorosLeg({ marketId: 202, side: 'LONG', venue: 'GATE', midApr: 0.03, execApr: null }),
    ],
  };
  return makeOpportunityGroup({
    tokenId: 4,
    underlying: 'BTC',
    markets: [
      makeOpportunityMarketRow({
        marketId: 201,
        name: 'Bybit BTC',
        venue: 'BYBIT',
        crossexVenue: 'BYBIT',
        crossexSymbol: 'BYBIT_FUTURE_BTC_USDT',
        base: 'BTC',
        midApr: 0.06,
        oiUsd: null,
        execShortApr: null,
        execLongApr: null,
        bookStatus: 'insufficient-depth',
      }),
      makeOpportunityMarketRow({
        marketId: 202,
        name: 'Gate BTC',
        venue: 'GATE',
        crossexVenue: 'GATE',
        crossexSymbol: 'GATE_FUTURE_BTC_USDT',
        base: 'BTC',
        midApr: 0.03,
        oiUsd: null,
        execShortApr: null,
        execLongApr: null,
        bookStatus: 'unavailable',
      }),
    ],
    pairs: [
      makeOpportunityPair({
        base: 'BTC',
        ...legs,
        grossSpreadApr: 0.03,
        execSpreadApr: null,
        borosImpactApr: null,
        costs: {
          borosTakerFeeUsd: 0.82,
          borosSettleFeeUsd: 1.64,
          perpEntryFeesUsd: null,
          perpEntrySlippageUsd: null,
          perpExitFeesUsd: null,
          perpExitSlippageUsd: null,
          perpCloseUsd: null,
          totalUsd: null,
          annualizedApr: null,
        },
        capital: {
          borosIms: [
            { marketId: 201, imUsd: 6 },
            { marketId: 202, imUsd: 3 },
          ],
          perpShortImUsd: null,
          perpLongImUsd: null,
          shortLeverageMax: null,
          longLeverageMax: null,
          shortLeverage: null,
          longLeverage: null,
        },
        capitalUsd: null,
        netFixedApr: null,
        netFixedAprOnCapital: null,
        effectiveLeverage: null,
        estProfitUsd: null,
        reasons: [
          "The Bybit book fills only $4,120 of the $10,000 — the rate beyond it isn't lockable",
          "Bybit's max leverage for BTC couldn't be read — this pair's capital isn't modelled",
        ],
      }),
    ],
    // The route emits prose sentences, not codes — mirror it exactly.
    warnings: [
      'Kucoin BTC trades against Kucoin, which has no CrossEx perp venue — it can\'t carry a hedge leg here.',
    ],
  });
}

describe('OpportunitiesPanel — ranking and null tolerance', () => {
  it('hides undefined-APR groups, keeps the server order for the rest, never prints "NaN"', async () => {
    server.use(
      opportunitiesHandler(
        makeOpportunitiesResult({ groups: [makeOpportunityGroup(), nullBtcGroup()] }),
      ),
    );
    renderWithClient(<OpportunitiesPanel />);

    // The degraded BTC group prices no net APR — it must not render at all,
    // chips and dashed hero included.
    await waitFor(() => expect(toggles()).toHaveLength(1));
    expect(toggles()[0]).toHaveAccessibleName(/ETH/);
    // The hero prints the number and "APR" as separate elements (the label is
    // muted beside the figure), so match the pair, not one text node.
    expect(screen.getByText('7.0%')).toBeInTheDocument();
    expect(screen.queryByText('—%')).not.toBeInTheDocument();
    expect(screen.queryByText('Thin book')).not.toBeInTheDocument();
    expect(screen.queryByText('Costs incomplete')).not.toBeInTheDocument();

    await userEvent.click(toggles()[0]);
    expect(document.body.textContent).not.toContain('NaN');
  });

  it('links each Boros leg to its market page with the side prefilled', async () => {
    server.use(opportunitiesHandler(makeOpportunitiesResult()));
    renderWithClient(<OpportunitiesPanel />);
    await waitFor(() => expect(toggles()).toHaveLength(1));
    await userEvent.click(toggles()[0]);

    // Fixture legs: short marketId 101, long 102. The direction lands the
    // visitor on the exact side this leg needs.
    expect(screen.getByRole('link', { name: /Short ETH funding on Boros/ })).toHaveAttribute(
      'href',
      'https://boros.pendle.finance/markets/101?form=market&direction=short',
    );
    expect(screen.getByRole('link', { name: /Long ETH funding on Boros/ })).toHaveAttribute(
      'href',
      'https://boros.pendle.finance/markets/102?form=market&direction=long',
    );
    // The CrossEx perp legs stay plain text — there is nowhere external to go.
    expect(screen.queryByRole('link', { name: /^Short ETH$/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /^Long ETH$/ })).toBeNull();
  });

  it('disables Execute only when NEITHER leg has a CrossEx symbol', async () => {
    const oneMissing = makeOpportunityGroup({
      pairs: [
        makeOpportunityPair({
          shortLeg: makeOpportunityLeg({ crossexSymbol: '' }),
        }),
      ],
    });
    const bothMissing = makeOpportunityGroup({
      tokenId: 9,
      underlying: 'GOLD',
      pairs: [
        makeOpportunityPair({
          base: 'GOLD',
          shortLeg: makeOpportunityLeg({
            venue: 'BYBIT',
            crossexVenue: 'BYBIT',
            crossexSymbol: '',
          }),
          longLeg: makeOpportunityLeg({
            venue: 'BINANCE',
            crossexVenue: 'BINANCE',
            crossexSymbol: '',
          }),
        }),
      ],
    });
    server.use(
      opportunitiesHandler(makeOpportunitiesResult({ groups: [oneMissing, bothMissing] })),
    );
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(executeButtons()).toHaveLength(2));
    expect(executeButtons()[0]).toBeEnabled();
    expect(screen.getByText('No CrossEx perp · Hyperliquid')).toBeInTheDocument();
    expect(executeButtons()[1]).toBeDisabled();
    expect(executeButtons()[1]).toHaveAttribute(
      'title',
      expect.stringContaining('lists a CrossEx perp'),
    );
  });

  it('configured never sends a feeTier and never shows the simulator', async () => {
    const urls: string[] = [];
    server.use(opportunitiesHandler(makeOpportunitiesResult(), { urls }));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(urls).toHaveLength(1));
    expect(paramsOf(urls.at(-1)!)).not.toHaveProperty('feeTier');
    await openAssumptions();
    expect(screen.queryByLabelText('Gate VIP tier')).not.toBeInTheDocument();
  });
});

describe('OpportunitiesPanel — capital basis', () => {
  // Capital $1,512 (Boros $8 + $4, perp $1,000 @ 10x + $500 @ 20x) carrying the
  // $8.70 profit over 30 days ⇒ 7.0% on capital (vs 1.06% on notional).
  it('leads with the capital APR over the capital / return / notional line', async () => {
    server.use(opportunitiesHandler(makeOpportunitiesResult()));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(1));
    expect(screen.getByTitle(/Locked fixed spread annualized/)).toHaveTextContent('7.0%');
    expect(screen.getByText('(30d)')).toBeInTheDocument();
    expect(screen.getByText('~$1,512')).toBeInTheDocument();
    expect(screen.getByTitle('Estimated profit at maturity on $10,000 per position')).toHaveTextContent(
      '$9',
    );
    expect(screen.getByTitle('$10,000 per position')).toHaveTextContent('$10k');
    // The asset line names the underlying and both venues by side: each venue
    // with its L / S (the side's full word on hover).
    expect(screen.getByText('ETH')).toBeInTheDocument();
    expect(screen.getByText('Hyperliquid').parentElement).toHaveTextContent(/^Hyperliquid\s*S$/);
    expect(screen.getByText('Binance').parentElement).toHaveTextContent(/^Binance\s*L$/);
    expect(screen.getByTitle('Short')).toHaveTextContent('S');
    expect(screen.getByTitle('Long')).toHaveTextContent('L');
  });

  it('hides a loss-making group — costs can swallow the whole spread', async () => {
    // The server ranks a negative net last but still serves it; a loss is not
    // an opportunity, so the panel drops it while the healthy card stays.
    const losing = { ...pairWithCosts({ perpEntryFeesUsd: 60 }), netFixedAprOnCapital: -0.042 };
    server.use(
      opportunitiesHandler(
        makeOpportunitiesResult({
          groups: [
            makeOpportunityGroup(),
            makeOpportunityGroup({ tokenId: 9, underlying: 'GOLD', pairs: [losing] }),
          ],
        }),
      ),
    );
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(1));
    expect(toggles()[0]).toHaveAccessibleName(/ETH/);
    expect(screen.queryByText('-4.2%')).not.toBeInTheDocument();
  });

  it('builds the capital waterfall per leg with the leverage each perp was sized at', async () => {
    server.use(opportunitiesHandler(makeOpportunitiesResult()));
    const { container } = renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(1));
    await userEvent.click(toggles()[0]);

    // 8 → 12 → 1012 → 1512, each step stacking onto the running level.
    const level = (key: string) =>
      container.querySelector(`[data-segment="${key}"]`)!.getAttribute('data-level');
    expect(level('cap-boros-short')).toBe('8.00');
    expect(level('cap-boros-long')).toBe('12.00');
    expect(level('cap-perp-short')).toBe('1012.00');
    expect(level('cap-perp-long')).toBe('1512.00');
    // The stack lands ON the authoritative total by construction.
    expect(level('cap-total')).toBe('1512.00');

    const total = container.querySelector('[data-segment="cap-total"]')!;
    expect(total.className).toContain('info');
    expect(total.getAttribute('data-tone')).toBe('pos');

    // The leverage each perp margin was sized at rides on its axis label.
    expect(screen.getByText('Perp Short margin @ 10x')).toBeInTheDocument();
    expect(screen.getByText('Perp Long margin @ 20x')).toBeInTheDocument();
    // Component value labels are signed deltas; the total prints its level.
    expect(screen.getByText('+$8.00')).toBeInTheDocument();
    expect(screen.getByText('+$1,000')).toBeInTheDocument();
    // Effective leverage is stated once, in the Net effect strip — not also as
    // a footnote under the chart.
    expect(screen.getByText(/6\.6x/)).toBeInTheDocument();
    // The over-collateralization caveat is gone from under the chart (the mock
    // carries no prose there); the capital pane states the modelled total, and
    // Positions is where a POSTED-collateral APR is shown.
    // Twice by design: the final bar's axis label and the pane's summary row.
    expect(screen.getAllByText('Total capital').length).toBeGreaterThan(0);
  });

  it('shows the empty state when every group is unpriced', async () => {
    server.use(opportunitiesHandler(makeOpportunitiesResult({ groups: [nullBtcGroup()] })));
    renderWithClient(<OpportunitiesPanel />);

    // An unmodellable group is dropped, and with nothing left the panel says so
    // instead of parading dashes.
    expect(await screen.findByText('No fixed-return opportunities')).toBeInTheDocument();
    expect(screen.queryByText('—%')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('NaN');
  });
});

describe('OpportunitiesPanel — collateral bracket', () => {
  it('brackets the notional in the collateral token on non-USDT groups', async () => {
    // $10k at $1,900/ETH ⇒ 5.2632 ETH exact in the tooltip, 5.26 in the badge.
    server.use(
      opportunitiesHandler(
        makeOpportunitiesResult({
          groups: [
            makeOpportunityGroup({ tokenId: 2, collateral: 'ETH', collateralPriceUsd: 1900 }),
          ],
        }),
      ),
    );
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(1));
    expect(screen.getByTitle('$10,000 per position ≈ 5.2632 ETH')).toHaveTextContent('$10k (5.26 ETH)');

    // Opened, the notional is NOT repeated: the row above already states it,
    // and every leg carries the same size.
    await userEvent.click(toggles()[0]);
    expect(screen.queryByText(/notional each/)).toBeNull();
    expect(screen.getAllByTitle('$10,000 per position ≈ 5.2632 ETH')).toHaveLength(1);
  });

  it('keeps USDT groups and unpriceable collateral pure-dollar', async () => {
    server.use(
      opportunitiesHandler(
        makeOpportunitiesResult({
          groups: [
            makeOpportunityGroup(),
            makeOpportunityGroup({
              tokenId: 4,
              collateral: 'BNB',
              collateralPriceUsd: null,
              underlying: 'GOLD',
            }),
          ],
        }),
      ),
    );
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(2));
    // Both cards: the plain dollar figure, the unchanged tooltip, no token text.
    expect(screen.getAllByTitle('$10,000 per position')).toHaveLength(2);
    for (const el of screen.getAllByTitle('$10,000 per position')) {
      expect(el).toHaveTextContent(/^\$10k$/);
    }
  });
});

describe('OpportunitiesPanel — collapse', () => {
  it('collapsed shows the hero and the buttons but no breakdown; expanding reveals it', async () => {
    server.use(opportunitiesHandler(makeOpportunitiesResult()));
    const { container } = renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(1));
    expect(screen.getByText('7.0%')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /^Open this strategy — ETH Long [A-Za-z]+ \/ Short Hyperliquid/ }),
    ).toBeInTheDocument();
    // The caret: a real button, its state in aria-expanded, its words on hover.
    expect(toggles()[0]).toHaveAttribute('title', 'More details');
    expect(toggles()[0]).toHaveAttribute('aria-expanded', 'false');
    expect(container.querySelector('[data-waterfall]')).toBeNull();
    expect(screen.queryByText('Boros taker fee')).not.toBeInTheDocument();
    expect(screen.queryByText('Net effect')).not.toBeInTheDocument();

    await userEvent.click(toggles()[0]);
    expect(toggles()[0]).toHaveAttribute('title', 'Hide details');
    expect(toggles()[0]).toHaveAttribute('aria-expanded', 'true');

    // The body is the net-effect sentence, the legs and the charts.
    // Two legs read "Short ETH" — the CrossEx perp and the Boros rate leg. The
    // tag on each is what tells them apart, exactly as designed.
    expect(screen.getAllByText('Short ETH')).toHaveLength(2);
    expect(screen.getByRole('link', { name: /Long ETH funding on Boros/ })).toBeInTheDocument();
    // The legs sit under their venue: each perp with its max leverage, each
    // Boros leg with the fixed rate it locks — the short receives (no sign),
    // the long pays ("−").
    expect(screen.getByText('Funding is rich here').parentElement).toHaveTextContent('Hyperliquid');
    expect(screen.getAllByText(/^up to \d+× leverage$/)).toHaveLength(2);
    const fixed = screen.getAllByText(/ fixed$/).map((el) => el.textContent);
    expect(fixed).toHaveLength(2);
    expect(fixed.filter((x) => x!.startsWith('−'))).toHaveLength(1);
    // The legs come after the net effect, which leads the opened card.
    const netEffect = screen.getByText('Net effect').parentElement as HTMLElement;
    expect(
      netEffect.compareDocumentPosition(screen.getAllByText('Short ETH')[0]) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(netEffect.textContent).toMatch(/Locks a 4\.40% funding spread/);
    expect(netEffect.textContent).toMatch(/7\.0% APR on \$1\.5k capital/);

    // The waterfalls ARE the breakdown; the cost names live on their axes.
    expect(container.querySelector('[data-waterfall]')).not.toBeNull();
    expect(screen.getByText('Boros taker fee')).toBeInTheDocument();
    expect(screen.getByText('Perp exit fees')).toBeInTheDocument();
    // The text ledgers, the per-market matrix and the runner-up list are gone
    // for good — the explainer, the banner and the charts carry the body now.
    expect(screen.queryByText('Cost ledger')).not.toBeInTheDocument();
    expect(screen.queryByText('Capital (modelled minimum)')).not.toBeInTheDocument();
    expect(screen.queryByText('Markets in this group')).not.toBeInTheDocument();
    expect(screen.queryByText('Other pairs in this group')).not.toBeInTheDocument();
  });

  it('drops the exit bars and notes the roll under "Roll over"', async () => {
    // The server's roll shape: exit costs ZERO (not null), totals recomputed.
    // The chart is value-driven, so those columns disappear on their own.
    server.use(opportunitiesHandler(makeOpportunitiesResult({ groups: [rollGroup()] })));
    const { container } = renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(1));
    await openAssumptions();
    await pickSetting('Perps at maturity', /Roll over/);
    await userEvent.click(toggles()[0]);

    // Rolling shows only as the ABSENCE of the two exit segments below — the
    // control carries no note of its own.
    expect(screen.queryByText('Perp exit fees')).not.toBeInTheDocument();
    expect(container.querySelector('[data-segment="opp-exit-fees"]')).toBeNull();
    expect(container.querySelector('[data-segment="opp-exit-slip"]')).toBeNull();
    // Keeping the $12.50 of exit cost lifts the profit from 8.70 to 21.20.
    expect(
      container.querySelector('[data-segment="profit"]')!.getAttribute('data-level'),
    ).toBe(ROLL_PROFIT.toFixed(2));
  });
});

describe('OpportunitiesPanel — breakdown waterfalls', () => {
  /** Expand the single card and hand back the container. */
  async function expandOne(data = makeOpportunitiesResult()) {
    server.use(opportunitiesHandler(data));
    const rendered = renderWithClient(<OpportunitiesPanel />);
    await waitFor(() => expect(toggles()).toHaveLength(1));
    await userEvent.click(toggles()[0]);
    return rendered.container;
  }

  const seg = (c: HTMLElement, key: string) => c.querySelector(`[data-segment="${key}"]`);

  it('steps the LOCKED spread down through every cost and lands ON the profit', async () => {
    const container = await expandOne();

    // Opens on what the pair locks AFTER price impact — 8.95% − 4.55% = 4.4%
    // × NT — not the 4.5% mid spread: every rate on the card is post-impact,
    // so there is no "Boros impact" bar to step down. The opening total
    // carries no tone (like the strategy card's spread bar), the closing does.
    const spread = seg(container, 'spread')!;
    expect(spread.getAttribute('data-level')).toBe(((0.0895 - 0.0455) * OPP_NT).toFixed(2));
    expect(spread.getAttribute('data-tone')).toBeNull();
    expect(seg(container, 'opp-boros-impact')).toBeNull();

    // Every cost column is present and steps DOWN.
    for (const key of [
      'opp-boros-taker',
      'opp-boros-settle',
      'opp-perp-entry-fees',
      'opp-entry-slip',
      'opp-exit-fees',
      'opp-exit-slip',
    ]) {
      expect(seg(container, key)!.getAttribute('data-dir')).toBe('down');
    }

    // The identity: the last cost's running level IS the profit total.
    const costs = [...container.querySelectorAll('[data-kind^="cost"]')];
    const profit = seg(container, 'profit')!;
    expect(costs.at(-1)!.getAttribute('data-level')).toBe(profit.getAttribute('data-level'));
    expect(profit.getAttribute('data-level')).toBe(
      (makeOpportunityPair().estProfitUsd as number).toFixed(2),
    );
    expect(profit.getAttribute('data-tone')).toBe('pos');
    expect(profit.className).toContain('grass');
  });

  it('scales the two plots independently — capital dwarfs profit but both fill', async () => {
    const container = await expandOne();
    // On ONE shared scale the $37 spread bar would be ~2% of a $1,512 domain.
    // Each plot owning its scale means both extremes render full height.
    expect((seg(container, 'spread') as HTMLElement).style.height).toContain('100%');
    expect((seg(container, 'cap-total') as HTMLElement).style.height).toContain('100%');
  });

  // ('charts profit alone when the capital cannot be modelled' is gone: a pair
  // with no APR on capital is filtered out of the panel entirely now.)

  it('charts capital alone when the profit cannot be priced', async () => {
    const pair = makeOpportunityPair();
    const container = await expandOne(
      makeOpportunitiesResult({
        groups: [
          makeOpportunityGroup({
            pairs: [
              {
                ...pair,
                execSpreadApr: null,
                borosImpactApr: null,
                netFixedApr: null,
                estProfitUsd: null,
                costs: { ...pair.costs, totalUsd: null, annualizedApr: null },
              },
            ],
          }),
        ],
      }),
    );

    expect(seg(container, 'cap-total')).not.toBeNull();
    expect(seg(container, 'profit')).toBeNull();
    // The profit chart's axis labels go with it — nothing replaces them.
    expect(screen.queryByText('Boros taker fee')).not.toBeInTheDocument();
    expect(screen.queryByText('Cost ledger')).not.toBeInTheDocument();
    expect(container.textContent).not.toContain('NaN');
  });

  it('turns the profit total rose and draws a zero axis when the costs win', async () => {
    // Fees that swallow the whole spread — the waterfall must cross zero.
    const container = await expandOne(
      makeOpportunitiesResult({
        groups: [makeOpportunityGroup({ pairs: [pairWithCosts({ perpEntryFeesUsd: 60 })] })],
      }),
    );

    const profit = seg(container, 'profit')!;
    expect(Number(profit.getAttribute('data-level'))).toBeLessThan(0);
    expect(profit.getAttribute('data-tone')).toBe('neg');
    expect(profit.className).toContain('guava');
    expect(container.querySelector('[data-axis="zero"]')).not.toBeNull();
  });

  it('shows a NEGATIVE locked spread in rose, not as an upward emerald gain', async () => {
    // The mid spread can be positive while the books lock a negative one.
    const base = makeOpportunityPair();
    const gross = 0.047 - 0.0461; // mid: positive
    const exec = 0.045 - 0.0453; // what the books give: negative
    const netFixedApr = exec - (base.costs.totalUsd as number) / OPP_NT;
    const container = await expandOne(
      makeOpportunitiesResult({
        groups: [
          makeOpportunityGroup({
            pairs: [
              {
                ...base,
                grossSpreadApr: gross,
                execSpreadApr: exec,
                borosImpactApr: gross - exec,
                netFixedApr,
                estProfitUsd: netFixedApr * OPP_NT,
              },
            ],
          }),
        ],
      }),
    );

    const spread = seg(container, 'spread')!;
    expect(Number(spread.getAttribute('data-level'))).toBeLessThan(0);
    expect(spread.className).toContain('guava');
    expect(spread.getAttribute('data-dir')).toBe('down');
    expect(seg(container, 'opp-boros-impact')).toBeNull();
  });

  it('"I have existing perp position" re-prices the row with no perp entry cost, off by default', async () => {
    const container = await expandOne();
    const hero = () => container.querySelector('.text-\\[24px\\]')!.textContent!;
    const box = screen.getByRole('checkbox', { name: 'I already hold the perps' });
    // Nothing held (no tracked address here) → a new position, full cost.
    expect(box).not.toBeChecked();
    const before = parseFloat(hero());
    expect(seg(container, 'opp-perp-entry-fees')).not.toBeNull();

    await userEvent.click(box);
    expect(box).toBeChecked();
    // The entry columns leave the chart, and the rate rises by what they cost.
    expect(seg(container, 'opp-perp-entry-fees')).toBeNull();
    expect(seg(container, 'opp-entry-slip')).toBeNull();
    expect(parseFloat(hero())).toBeGreaterThan(before);
    // The identity still closes on the re-priced profit.
    const costs = [...container.querySelectorAll('[data-kind^="cost"]')];
    expect(costs.at(-1)!.getAttribute('data-level')).toBe(seg(container, 'profit')!.getAttribute('data-level'));

    // Ticking the box is not a click on the card: the details stay open.
    expect(seg(container, 'profit')).not.toBeNull();
    await userEvent.click(box);
    expect(parseFloat(hero())).toBe(before);
  });

  it('describes both plots in one aria-label', async () => {
    await expandOne();
    expect(
      screen.getByRole('img', {
        name: /locked spread return .* modeled minimum capital/i,
      }),
    ).toBeInTheDocument();
  });
});

describe('OpportunitiesPanel — the assumptions strip', () => {
  it('defaults to $200k of capital at market, with no notional mode', async () => {
    const urls: string[] = [];
    server.use(opportunitiesHandler(makeOpportunitiesResult(), { urls }));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(urls).toHaveLength(1));
    const params = paramsOf(urls.at(-1)!);
    expect(params).toMatchObject({
      borosEntry: 'market',
      capitalUsd: '200000',
      entryMode: 'maker-hedge',
      exitMode: 'roll',
    });
    expect(params).not.toHaveProperty('notionalUsd');
    expect(screen.queryByRole('radiogroup', { name: 'Size by' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Notional per leg' })).not.toBeInTheDocument();
    // The box is always the size; there is no separate Custom button.
    expect(screen.getByLabelText('Capital (USD)')).toHaveValue('200,000');
    expect(screen.queryByRole('radio', { name: /^Custom/ })).not.toBeInTheDocument();
    // There is no Boros-entry control any more — every card is priced
    // market-at-size.
    await openAssumptions();
    expect(screen.queryByRole('radiogroup', { name: 'Boros entry' })).not.toBeInTheDocument();
  });

  it('re-prices on the presets', async () => {
    const urls: string[] = [];
    server.use(opportunitiesHandler(makeOpportunitiesResult(), { urls }));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(urls).toHaveLength(1));
    await userEvent.click(screen.getByRole('radio', { name: '$500k' }));
    await waitFor(() => expect(paramsOf(urls.at(-1)!)).toMatchObject({ capitalUsd: '500000' }));
    expect(screen.getByRole('radio', { name: '$500k' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByLabelText('Capital (USD)')).toHaveValue('500,000');
  });

  it('labels the perp entry modes as "2 market orders" and "Limit + Market"', async () => {
    const urls: string[] = [];
    server.use(opportunitiesHandler(makeOpportunitiesResult(), { urls }));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(urls).toHaveLength(1));
    await openAssumptions();

    // Names the two ways the perp legs get opened; "2 market orders" says how
    // many orders go out, which "Both market" left the reader to infer.
    expect(settingPick('Perp entry mode')).toBe('Limit + Market');
    await userEvent.click(screen.getByRole('button', { name: /^Perp entry mode:/ }));
    const entry = screen.getByRole('listbox', { name: 'Perp entry mode' });
    expect(within(entry).getByRole('option', { name: 'Limit + Market' })).toHaveAttribute('aria-selected', 'true');
    expect(within(entry).getByRole('option', { name: '2 market orders' })).toBeInTheDocument();
    // Both old labels named the mechanism; the new ones name the orders sent.
    expect(within(entry).queryByRole('option', { name: /Both market|Maker \+ hedge/ })).toBeNull();
  });

  it('debounces a size typed into the box into the query, and lights no preset for it', async () => {
    const urls: string[] = [];
    server.use(opportunitiesHandler(makeOpportunitiesResult(), { urls }));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(urls).toHaveLength(1));
    const size = screen.getByLabelText('Capital (USD)');
    await userEvent.click(size);
    // Raw digits while typing: amountError refuses commas.
    expect(size).toHaveValue('200000');
    await userEvent.clear(size);
    await userEvent.type(size, '25000');
    await waitFor(
      () => expect(paramsOf(urls.at(-1)!)).toMatchObject({ borosEntry: 'market', capitalUsd: '25000' }),
      { timeout: 4000 },
    );
    for (const name of ['$10k', '$100k', '$500k', '$1M']) {
      expect(screen.getByRole('radio', { name })).toHaveAttribute('aria-checked', 'false');
    }

    // Typing a preset's amount lights that preset.
    await userEvent.clear(size);
    await userEvent.type(size, '500000');
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: '$500k' })).toHaveAttribute('aria-checked', 'true'),
    );
  });

  it('lets a preset clicked before the debounce lands win over the half-typed size', async () => {
    const urls: string[] = [];
    server.use(opportunitiesHandler(makeOpportunitiesResult(), { urls }));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(urls).toHaveLength(1));
    const size = screen.getByLabelText('Capital (USD)');
    await userEvent.clear(size);
    await userEvent.type(size, '50000');
    await userEvent.click(screen.getByRole('radio', { name: '$1M' }));
    await new Promise((r) => setTimeout(r, 600));

    // The box and the query agree on the preset.
    expect(size).toHaveValue('1,000,000');
    expect(screen.getByRole('radio', { name: '$1M' })).toHaveAttribute('aria-checked', 'true');
    await waitFor(() => expect(paramsOf(urls.at(-1)!)).toMatchObject({ capitalUsd: '1000000' }));
  });

  it('sizes by the saved capital when an older save picked notional', async () => {
    localStorage.setItem(
      OPPORTUNITIES_STORAGE_KEY,
      JSON.stringify({ sizeBy: 'notional', notionalUsd: 1_000_000, capitalUsd: 30_000 }),
    );
    const urls: string[] = [];
    server.use(opportunitiesHandler(makeOpportunitiesResult(), { urls }));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(urls).toHaveLength(1));
    expect(paramsOf(urls[0]!)).toMatchObject({ capitalUsd: '30000' });
    expect(paramsOf(urls[0]!)).not.toHaveProperty('notionalUsd');
    expect(screen.getByLabelText('Capital (USD)')).toHaveValue('30,000');
  });

  it('notes the $1M perp slippage assumption only when a card is above $1M per leg', async () => {
    const result = (notionalUsd: number) =>
      makeOpportunitiesResult({ groups: [makeOpportunityGroup({ pairs: [makeOpportunityPair({ notionalUsd })] })] });
    const note = /Perp slippage is estimated at \$1M notional/;

    server.use(opportunitiesHandler(result(1_000_000)));
    const { unmount } = renderWithClient(<OpportunitiesPanel />);
    await waitFor(() => expect(toggles()).toHaveLength(1));
    expect(screen.queryByText(note)).toBeNull();
    unmount();

    server.use(opportunitiesHandler(result(10_000_000)));
    renderWithClient(<OpportunitiesPanel />);
    expect(await screen.findByText(note)).toBeInTheDocument();
  });

  it('shows each card at the notional its pair was sized to', async () => {
    server.use(
      opportunitiesHandler(
        makeOpportunitiesResult({
          meta: { ...makeOpportunitiesResult().meta, notionalUsd: null, capitalUsd: 100_000 },
          groups: [makeOpportunityGroup({ pairs: [makeOpportunityPair({ notionalUsd: 712_000 })] })],
        }),
      ),
    );
    renderWithClient(<OpportunitiesPanel />);
    await waitFor(() => expect(toggles()).toHaveLength(1));
    expect(screen.getByTitle(/^\$712,000 per position/)).toBeInTheDocument();
  });

  it('keeps the last valid size while the input is unusable', async () => {
    const urls: string[] = [];
    server.use(opportunitiesHandler(makeOpportunitiesResult(), { urls }));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(1));
    await openAssumptions();
    await userEvent.clear(screen.getByLabelText('Capital (USD)'));

    // Well past the debounce: no request carries the empty (or a 0) size, and
    // the cards still render off the last good one.
    await new Promise((r) => setTimeout(r, 600));
    expect(urls.every((u) => paramsOf(u).capitalUsd === '200000')).toBe(true);
    expect(toggles()).toHaveLength(1);
  });

  it('keeps leverage and fee tier off the main screen: Simulate returns re-prices with them', async () => {
    const urls: string[] = [];
    server.use(opportunitiesHandler(makeOpportunitiesResult(), { urls }));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(1));
    expect(screen.queryByRole('button', { name: /^Perp leverage:/ })).not.toBeInTheDocument();
    expect(paramsOf(urls.at(-1)!)).not.toHaveProperty('leverageShare');
    expect(paramsOf(urls.at(-1)!)).not.toHaveProperty('feeTier');

    await userEvent.click(screen.getByRole('button', { name: /Simulate returns/ }));
    const dialog = await screen.findByRole('dialog');
    // The three scenarios, the card's own one tagged with the card's APR.
    for (const name of ['Open + close', 'Roll once', 'Keep it rolling']) {
      expect(within(dialog).getAllByText(name).length).toBeGreaterThan(0);
    }
    expect(within(dialog).getByText('Card APR').closest('div')).toHaveTextContent('Open + close');
    expect(within(dialog).getByText('Card APR').closest('div')).toHaveTextContent('7.0%');

    await userEvent.click(within(dialog).getByRole('radio', { name: '80% of max' }));
    await userEvent.selectOptions(within(dialog).getByRole('combobox'), 'vip7');
    await waitFor(() =>
      expect(paramsOf(urls.at(-1)!)).toMatchObject({ leverageShare: '0.8', feeTier: 'vip7', capitalUsd: '200000' }),
    );

    // Capital is the pop-up's own: a preset re-prices the pair at that size,
    // and the list behind keeps its $200k.
    await userEvent.click(within(dialog).getByRole('radio', { name: '$1M' }));
    await waitFor(() => expect(paramsOf(urls.at(-1)!)).toMatchObject({ capitalUsd: '1000000', leverageShare: '0.8' }));
    expect(screen.getByLabelText('Capital (USD)')).toHaveValue('200,000');
  });

  it('persists every control across a remount', async () => {
    server.use(opportunitiesHandler(makeOpportunitiesResult()));
    const first = renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(1));
    await openAssumptions();
    await userEvent.click(screen.getByRole('radio', { name: '$100k' }));
    await pickSetting('Perp entry mode', /2 market orders/);
    await pickSetting('Perps at maturity', /Close positions/);
    first.unmount();

    renderWithClient(<OpportunitiesPanel />);
    await waitFor(() => expect(toggles()).toHaveLength(1));
    expect(screen.getByRole('radio', { name: '$100k' })).toHaveAttribute('aria-checked', 'true');
    expect(settingPick('Perp entry mode')).toBe('2 market orders');
    expect(settingPick('Perps at maturity')).toBe('Close positions');
  });

  it.each([
    [{ capitalChoice: '500k', customCapitalUsd: 25_000 }, '500,000', '500000'],
    [{ capitalChoice: 'custom', customCapitalUsd: 25_000 }, '25,000', '25000'],
  ])('reads a 1.7.7 save %j as the size it showed', async (saved, shown, sent) => {
    localStorage.setItem(OPPORTUNITIES_STORAGE_KEY, JSON.stringify({ sizeBy: 'capital', ...saved }));
    const urls: string[] = [];
    server.use(opportunitiesHandler(makeOpportunitiesResult(), { urls }));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(urls).toHaveLength(1));
    expect(paramsOf(urls[0]!)).toMatchObject({ capitalUsd: sent });
    expect(screen.getByLabelText('Capital (USD)')).toHaveValue(shown);
  });

  it('migrates a v1 "mark" blob to market-at-size at the default capital', async () => {
    // v1's size was a notional, which has no home any more; nor has the mark
    // entry: every card is priced market-at-size.
    localStorage.setItem(
      LEGACY_KEY,
      JSON.stringify({ choice: 'mark', customSize: 25_000, entryMode: 'maker-hedge' }),
    );
    const urls: string[] = [];
    server.use(opportunitiesHandler(makeOpportunitiesResult(), { urls }));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(urls).toHaveLength(1));
    expect(paramsOf(urls.at(-1)!)).toMatchObject({
      capitalUsd: '200000',
      borosEntry: 'market',
      entryMode: 'maker-hedge',
      exitMode: 'roll',
    });
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull();
    expect(JSON.parse(localStorage.getItem(OPPORTUNITIES_STORAGE_KEY)!)).toMatchObject({
      capitalUsd: 200_000,
      borosEntry: 'market',
    });
  });
});

describe('OpportunitiesPanel — empty and error states', () => {
  it('names the current size and modes when nothing prices out', async () => {
    server.use(opportunitiesHandler(makeOpportunitiesResult({ groups: [] })));
    renderWithClient(<OpportunitiesPanel />);

    expect(await screen.findByText('No fixed-return opportunities')).toBeInTheDocument();
    expect(
      screen.getByText(
        /\$200,000 capital at market size, limit \+ market perp entry and roll over/,
      ),
    ).toBeInTheDocument();
  });

  it('offers a working retry after a failed load', async () => {
    server.use(opportunitiesHandler(new Error('boros upstream down')));
    renderWithClient(<OpportunitiesPanel />);

    expect(await screen.findByText("Couldn't load opportunities")).toBeInTheDocument();
    expect(screen.getByText(/boros upstream down/)).toBeInTheDocument();

    server.use(opportunitiesHandler(makeOpportunitiesResult()));
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(toggles()).toHaveLength(1));
  });
});

// ---------------------------------------------------------------------------
// End-to-end: the card's button prefills the pair ticket (and stops there —
// submission stays behind the ticket's hold-to-confirm).
// ---------------------------------------------------------------------------

const ETH_HYPERLIQUID: SymbolRule = {
  ...ETH_GATE,
  symbol: 'HYPERLIQUID_FUTURE_ETH_USDC',
  exchange: 'HYPERLIQUID',
  quote: 'USDC',
};
const ETH_BINANCE: SymbolRule = { ...ETH_GATE, symbol: 'BINANCE_FUTURE_ETH_USDT', exchange: 'BINANCE' };

/** The last wizard intent the panel opened — the panel's whole execution
 * contract now: the wizard (mounted in App, not here) arms the tickets from
 * this, and prefill→ticket is covered by the tickets' own suites. */
const wizardSeen: Array<Record<string, unknown>> = [];
function WizardProbe() {
  const flow = useTradeFlow();
  const w = flow.wizard as unknown as Record<string, unknown> | null;
  if (w && wizardSeen.at(-1) !== w) wizardSeen.push(w);
  return null;
}

describe('OpportunitiesPanel → wizard intent', () => {
  it('opens the wizard with BOTH Boros legs at the card\'s own maturity', async () => {
    // Regression heritage (from the old direct-prefill contract): the maturity
    // must travel, or a venue+base match takes whichever expiry comes first —
    // the two legs then land on DIFFERENT maturities, and since each leg
    // filters the other by maturity, BOTH vanish from their own dropdowns and
    // the ticket renders empty.
    server.use(
      ...baseHandlers(),
      ...symbolHandlers([ETH_HYPERLIQUID, ETH_BINANCE]),
      opportunitiesHandler(makeOpportunitiesResult()),
    );
    wizardSeen.length = 0;
    renderWithClient(
      <>
        <OpportunitiesPanel />
        <WizardProbe />
      </>,
    );

    await waitFor(() => expect(toggles()).toHaveLength(1));
    await userEvent.click(screen.getByRole('button', { name: /^Open this strategy — / }));

    await waitFor(() => expect(wizardSeen).toHaveLength(1));
    const sent = wizardSeen[0];
    // Both Boros venues travel — step 1 opens the PAIR, not one leg.
    expect(sent.borosLongVenue).toBeTruthy();
    expect(sent.borosShortVenue).toBeTruthy();
    expect(sent.base).toBe('ETH');
    // The pin: the cohort's maturity rides along, so the ticket cannot resolve
    // the two legs to different expiries.
    expect(typeof sent.maturity).toBe('number');
    expect(sent.maturity).toBeGreaterThan(0);
  });
});

describe('OpportunitiesPanel → wizard intent, perp half', () => {
  it('carries the priced size, the panel\'s entry mode and the CrossEx venue keys', async () => {
    server.use(
      ...baseHandlers(),
      ...symbolHandlers([ETH_HYPERLIQUID, ETH_BINANCE]),
      opportunitiesHandler(makeOpportunitiesResult()),
    );
    wizardSeen.length = 0;
    renderWithClient(
      <>
        <OpportunitiesPanel />
        <WizardProbe />
      </>,
    );

    await waitFor(() => expect(toggles()).toHaveLength(1));
    // The panel's entry mode is what step 2 gets armed with.
    await openAssumptions();
    await pickSetting('Perp entry mode', /Limit \+ Market/);
    await userEvent.click(
      screen.getByRole('button', { name: /^Open this strategy — ETH Long [A-Za-z]+ \/ Short Hyperliquid/ }),
    );

    await waitFor(() => expect(wizardSeen).toHaveLength(1));
    const sent = wizardSeen[0];
    // CrossEx venue keys, NOT the Boros ones — the two halves are addressed
    // differently even when they sit at the same exchange.
    expect(sent.crossexLongVenue).toBe('BINANCE');
    expect(sent.crossexShortVenue).toBe('HYPERLIQUID');
    expect(sent.notionalUsd).toBe(10_000);
  });
});

// ---------------------------------------------------------------------------
// Every viable pair, and the facet bar that narrows them
// ---------------------------------------------------------------------------

/** Distinct id per (side, venue, base). Deriving ids from the venue NAME's
 * length silently collapsed two venues of equal length onto one id — and the
 * two market ids are the whole discriminator in a row's React key. */
const marketIds = new Map<string, number>();
const marketIdFor = (side: 'short' | 'long', venue: string, base: string): number => {
  const k = `${side}:${venue}:${base}`;
  if (!marketIds.has(k)) marketIds.set(k, 900 + marketIds.size);
  return marketIds.get(k) as number;
};

/** Hyperliquid quotes USDC on CrossEx; the USDT venues quote USDT. */
const quoteOf = (venue: string) => (venue === 'HYPERLIQUID' ? 'USDC' : 'USDT');

/** A leg the server could actually emit: the Boros venue, its CrossEx mapping
 * and the symbol all name the same exchange and the same coin. Renaming only
 * `venue` decouples the field the venue facet keys on from the one Execute
 * keys on, which hides exactly the regressions these fixtures exist to catch. */
function venueLeg(venue: string, base: string): OpportunityLeg {
  return {
    ...makeOpportunityLeg(),
    venue,
    crossexVenue: venue,
    crossexSymbol: `${venue}_FUTURE_${base}_${quoteOf(venue)}`,
    base,
  };
}

/** One pair pinned to an APR and a pair of Boros venues. */
function venuePair(
  apr: number | null,
  shortVenue: string,
  longVenue: string,
  base = 'ETH',
  over: Partial<OpportunityPair> = {},
): OpportunityPair {
  return {
    ...makeOpportunityPair(),
    base,
    shortLeg: venueLeg(shortVenue, base),
    longLeg: venueLeg(longVenue, base),
    borosLegs: [
      makeOpportunityBorosLeg({ marketId: marketIdFor('short', shortVenue, base), venue: shortVenue }),
      makeOpportunityBorosLeg({ marketId: marketIdFor('long', longVenue, base), side: 'LONG', venue: longVenue }),
    ],
    netFixedAprOnCapital: apr,
    ...over,
  };
}

/** ETH offers two venue combinations; BTC, in a later cohort, offers one. */
const multiPairResult = () =>
  makeOpportunitiesResult({
    groups: [
      makeOpportunityGroup({
        tokenId: 3,
        underlying: 'ETH',
        pairs: [
          venuePair(0.12, 'HYPERLIQUID', 'BINANCE'),
          venuePair(0.04, 'HYPERLIQUID', 'GATE'),
        ],
      }),
      makeOpportunityGroup({
        tokenId: 4,
        underlying: 'BTC',
        maturity: OPP_MATURITY + 60 * 86_400,
        secondsToMaturity: 90 * 86_400,
        pairs: [
          venuePair(0.08, 'BYBIT', 'GATE', 'BTC', { secondsToMaturity: 90 * 86_400 }),
        ],
      }),
    ],
  });

const chip = (name: RegExp) => screen.getByRole('button', { name });

/** Venue, Matures and Min APR fold behind the filter icon — only Asset rides
 * the bar's own line. */
const openMoreFilters = () => userEvent.click(screen.getByRole('button', { name: /^Filters/ }));

/** The Execute control of one card, named by its legs (every card's used to be
 * the bare "Execute it", which named none of them). */
const executeFor = (name: RegExp) => screen.getByRole('button', { name });

describe('OpportunitiesPanel — every viable pair', () => {
  it('shows every pair in a group, not only its best, ranked across groups', async () => {
    server.use(opportunitiesHandler(multiPairResult()));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(3));
    // Best APR first, regardless of which cohort it came from.
    expect(screen.getAllByText(/^\d+\.\d%$/).map((el) => el.textContent)).toEqual([
      '12.0%',
      '8.0%',
      '4.0%',
    ]);
    // The two ETH cards are told apart by their legs, in the toggle's name too.
    expect(toggles()[0]).toHaveAccessibleName(/ETH Long Binance \/ Short Hyperliquid/);
    expect(toggles()[2]).toHaveAccessibleName(/ETH Long Gate \/ Short Hyperliquid/);
  });

  it('still drops the pairs that price no APR or a loss', async () => {
    server.use(
      opportunitiesHandler(
        makeOpportunitiesResult({
          groups: [
            makeOpportunityGroup({
              pairs: [
                venuePair(0.12, 'HYPERLIQUID', 'BINANCE'),
                venuePair(null, 'HYPERLIQUID', 'GATE'),
                venuePair(-0.03, 'BYBIT', 'GATE'),
              ],
            }),
          ],
        }),
      ),
    );
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(1));
    expect(screen.getByText('12.0%')).toBeInTheDocument();
  });
});

describe('OpportunitiesPanel → wizard intent, runner-up pairs', () => {
  it('opens the wizard for the card that was CLICKED, not the group best', async () => {
    server.use(
      ...baseHandlers(),
      ...symbolHandlers([ETH_HYPERLIQUID, ETH_BINANCE, ETH_GATE]),
      // One ETH cohort, two venue combinations: Binance at 12%, Gate at 4%.
      opportunitiesHandler(
        makeOpportunitiesResult({
          groups: [
            makeOpportunityGroup({
              pairs: [
                venuePair(0.12, 'HYPERLIQUID', 'BINANCE'),
                venuePair(0.04, 'HYPERLIQUID', 'GATE'),
              ],
            }),
          ],
        }),
      ),
    );
    wizardSeen.length = 0;
    renderWithClient(
      <>
        <OpportunitiesPanel />
        <WizardProbe />
      </>,
    );

    await waitFor(() => expect(toggles()).toHaveLength(2));
    // The RUNNER-UP — the card the old one-per-group list could not even show.
    await userEvent.click(executeFor(/^Open this strategy — ETH Long Gate \/ Short Hyperliquid/));

    await waitFor(() => expect(wizardSeen).toHaveLength(1));
    const sent = wizardSeen[0];
    // Gate's legs, not the 12% Binance pair's — on BOTH halves.
    expect(sent.crossexLongVenue).toBe('GATE');
    expect(sent.crossexShortVenue).toBe('HYPERLIQUID');
    expect(sent.borosLongVenue).toBe('GATE');
    expect(sent.borosShortVenue).toBe('HYPERLIQUID');
  });
});

describe('OpportunitiesPanel — filters', () => {
  it('releases an asset chip by clicking it again — no Clear needed on the bar', async () => {
    server.use(opportunitiesHandler(multiPairResult()));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(3));
    expect(screen.getByText('Showing 3 of 3')).toBeInTheDocument();

    await userEvent.click(chip(/^BTC 1$/));
    await waitFor(() => expect(toggles()).toHaveLength(1));
    expect(screen.getByText('8.0%')).toBeInTheDocument();
    expect(screen.getByText('Showing 1 of 3')).toBeInTheDocument();
    expect(chip(/^BTC 1$/)).toHaveAttribute('aria-pressed', 'true');
    // The bar's own line carries no Clear: every chip on it is its own undo.
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument();

    await userEvent.click(chip(/^BTC 1$/));
    await waitFor(() => expect(toggles()).toHaveLength(3));
  });

  it('offers the blanket Clear inside the popover, where the folded filters are', async () => {
    server.use(opportunitiesHandler(multiPairResult()));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(3));
    // Nothing armed: no Clear to offer, inside or out.
    await openMoreFilters();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument();

    await userEvent.click(chip(/^Gate 2$/));
    await waitFor(() => expect(toggles()).toHaveLength(2));

    const popover = screen.getByRole('dialog');
    await userEvent.click(within(popover).getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(toggles()).toHaveLength(3));
    // Clearing does not close the popover the reader is still working in.
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('matches a venue on either leg, and ORs two chips in one dimension', async () => {
    server.use(opportunitiesHandler(multiPairResult()));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(3));
    await openMoreFilters();
    // Gate is the LONG leg of one ETH pair and of the BTC pair.
    await userEvent.click(chip(/^Gate 2$/));
    await waitFor(() => expect(toggles()).toHaveLength(2));

    await userEvent.click(chip(/^Binance 1$/));
    await waitFor(() => expect(toggles()).toHaveLength(3));
  });

  it('counts each chip against the other filters, and deadens one that adds nothing', async () => {
    server.use(opportunitiesHandler(multiPairResult()));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(3));
    // Asset stays on the bar's line; the venue chips it re-counts do not.
    await userEvent.click(chip(/^ETH 2$/));
    await openMoreFilters();

    // Venue counts fall to what ETH leaves; Bybit trades no ETH, so its chip
    // would add nothing and reads as a dead end. It stays in the tab order and
    // keeps its tooltip — `aria-disabled`, not the native `disabled` that would
    // hide the explanation from the people who need it.
    await waitFor(() => expect(chip(/^Bybit 0$/)).toHaveAttribute('aria-disabled', 'true'));
    expect(chip(/^Bybit 0$/)).toBeEnabled();
    expect(chip(/^Bybit 0$/)).toHaveAttribute('title');
    // Clicking it is inert rather than blocked by the browser.
    await userEvent.click(chip(/^Bybit 0$/));
    expect(toggles()).toHaveLength(2);
    expect(chip(/^Hyperliquid 2$/)).toHaveAttribute('aria-disabled', 'false');
    // The asset chips keep counting over every row — BTC still offers its 1.
    expect(chip(/^BTC 1$/)).toHaveAttribute('aria-disabled', 'false');
  });

  it('floors the tenor in days, cutting the card that prints exactly that number', async () => {
    server.use(opportunitiesHandler(multiPairResult()));
    renderWithClient(<OpportunitiesPanel />);

    // Two 30-day ETH cards and one 90-day BTC card.
    await waitFor(() => expect(toggles()).toHaveLength(3));
    await openMoreFilters();
    await userEvent.type(screen.getByLabelText('Matures in more than'), '30');

    // Only the 90-day cohort survives: "(30d)" is not MORE THAN 30.
    await waitFor(() => expect(toggles()).toHaveLength(1));
    expect(screen.getByText('8.0%')).toBeInTheDocument();
  });

  it('offers no filter row for a dimension that cannot exclude anything', async () => {
    server.use(opportunitiesHandler(makeOpportunitiesResult()));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(1));
    // A single card: its one asset is obviously no choice.
    expect(screen.queryByText('Asset')).not.toBeInTheDocument();
    // Nor, once unfolded, its one maturity — nor its TWO venue chips, since the
    // card carries both legs, so picking either leaves what is already there.
    await openMoreFilters();
    expect(screen.queryByText('Matures')).not.toBeInTheDocument();
    expect(screen.queryByText('Venue')).not.toBeInTheDocument();
  });

  it('opens the refinements in a popover, dismissed by Escape, ✕ or a click outside', async () => {
    server.use(opportunitiesHandler(multiPairResult()));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(3));
    const trigger = screen.getByRole('button', { name: 'Filters' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await openMoreFilters();
    const popover = screen.getByRole('dialog', { name: /venue, maturity and APR/i });
    expect(trigger).toHaveAttribute('aria-controls', popover.id);
    expect(within(popover).getByText('Venue')).toBeInTheDocument();
    expect(within(popover).getByLabelText('Matures in more than')).toBeInTheDocument();
    // The APR floor is gone — the hero APR is what the list is already sorted
    // by, so a second way to say "at least this much" earned nothing.
    expect(within(popover).queryByLabelText('Min APR')).not.toBeInTheDocument();

    // Escape hands the caret back to the icon that opened it.
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();

    await openMoreFilters();
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    // The scrim behind it closes on a click anywhere outside.
    await openMoreFilters();
    await userEvent.click(document.querySelector('[role="presentation"]') as HTMLElement);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('restores last session\u2019s selection, and keeps it visible while it narrows', async () => {
    localStorage.setItem(
      OPPORTUNITY_FILTERS_STORAGE_KEY,
      JSON.stringify({ assets: ['BTC'], venues: ['GATE'], minDaysText: '' }),
    );
    server.use(opportunitiesHandler(multiPairResult()));
    renderWithClient(<OpportunitiesPanel />);

    // Applied on the first render, not after a click.
    await waitFor(() => expect(toggles()).toHaveLength(1));
    expect(screen.getByText('Showing 1 of 3')).toBeInTheDocument();
    // And ANNOUNCED: the asset chip is pressed, and the folded venue filter is
    // a count on the icon. A restored filter the reader cannot see reads as an
    // empty market, which is the whole risk of persisting one.
    expect(chip(/^BTC 1$/)).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Filters, 1 active' })).toBeInTheDocument();
  });

  it('keeps a restored selection releasable when today\u2019s data no longer has it', async () => {
    // SOL priced yesterday; today it does not.
    localStorage.setItem(
      OPPORTUNITY_FILTERS_STORAGE_KEY,
      JSON.stringify({ assets: ['SOL'], venues: [], minDaysText: '' }),
    );
    server.use(opportunitiesHandler(multiPairResult()));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() =>
      expect(screen.getByText('No opportunity matches these filters')).toBeInTheDocument(),
    );
    // The chip survives at count 0 so the reader can see WHAT is hiding the
    // list, and release it without the blanket Clear.
    expect(chip(/^SOL 0$/)).toHaveAttribute('aria-pressed', 'true');
    expect(chip(/^SOL 0$/)).toHaveAttribute('aria-disabled', 'false');

    await userEvent.click(chip(/^SOL 0$/));
    await waitFor(() => expect(toggles()).toHaveLength(3));
  });

  it('persists a change so the next mount opens with it', async () => {
    server.use(opportunitiesHandler(multiPairResult()));
    const { unmount } = renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(3));
    await userEvent.click(chip(/^BTC 1$/));
    await waitFor(() => expect(toggles()).toHaveLength(1));
    unmount();

    renderWithClient(<OpportunitiesPanel />);
    await waitFor(() => expect(toggles()).toHaveLength(1));
    expect(chip(/^BTC 1$/)).toHaveAttribute('aria-pressed', 'true');
  });

  it('badges the icon when a folded refinement is armed, and unbadges on Clear', async () => {
    server.use(opportunitiesHandler(multiPairResult()));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(3));
    // Nothing armed behind the fold: the icon carries no count.
    expect(screen.getByRole('button', { name: 'Filters' })).toBeInTheDocument();

    await openMoreFilters();
    await userEvent.click(chip(/^Gate 2$/));
    await waitFor(() => expect(toggles()).toHaveLength(2));

    // Toggling a chip must not close the popover — a reader refining by venue
    // is usually picking more than one.
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // Folded away, the armed venue filter must still be visible AS a count —
    // otherwise the list is narrowed for no reason the reader can see.
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('Venue')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Filters, 1 active' })).toBeInTheDocument();

    await openMoreFilters();
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear filters' }),
    );
    await waitFor(() => expect(toggles()).toHaveLength(3));
    expect(screen.getByRole('button', { name: 'Filters' })).toBeInTheDocument();
  });

  it('keeps a selected chip listed and releasable after its rows leave the data', async () => {
    server.use(opportunitiesHandler(multiPairResult()));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(3));
    await userEvent.click(chip(/^BTC 1$/));
    await waitFor(() => expect(toggles()).toHaveLength(1));

    // The next response prices no BTC at all. The filter is still armed, so its
    // chip has to survive at count 0 — otherwise the list stays narrowed with
    // nothing on screen to explain it, and nothing to click to undo it.
    server.use(
      opportunitiesHandler(
        makeOpportunitiesResult({
          groups: [
            makeOpportunityGroup({ pairs: [venuePair(0.12, 'HYPERLIQUID', 'BINANCE')] }),
          ],
        }),
      ),
    );
    // A new size is a new read (the list has no refresh button of its own).
    await userEvent.click(screen.getByRole('radio', { name: '$100k' }));

    await waitFor(() => expect(chip(/^BTC 0$/)).toBeInTheDocument());
    expect(chip(/^BTC 0$/)).toHaveAttribute('aria-pressed', 'true');
    // Still releasable at count 0 — never deadened while selected.
    expect(chip(/^BTC 0$/)).toHaveAttribute('aria-disabled', 'false');
    await userEvent.click(chip(/^BTC 0$/));
    await waitFor(() => expect(toggles()).toHaveLength(1));
  });

  it('filtered down to nothing blames the filters, not the assumptions', async () => {
    server.use(opportunitiesHandler(multiPairResult()));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() => expect(toggles()).toHaveLength(3));
    await openMoreFilters();
    await userEvent.type(screen.getByLabelText('Matures in more than'), '999');

    await waitFor(() =>
      expect(screen.getByText('No opportunity matches these filters')).toBeInTheDocument(),
    );
    expect(screen.queryByText('No fixed-return opportunities')).not.toBeInTheDocument();
    // The bar survives, so the way out is still in reach.
    expect(screen.getByText('Showing 0 of 3')).toBeInTheDocument();

    await userEvent.click(
      within(screen.getByText('No opportunity matches these filters').parentElement as HTMLElement)
        .getByRole('button', { name: 'Clear filters' }),
    );
    await waitFor(() => expect(toggles()).toHaveLength(3));
  });

  it('hides the bar entirely when the assumptions price nothing', async () => {
    server.use(opportunitiesHandler(makeOpportunitiesResult({ groups: [] })));
    renderWithClient(<OpportunitiesPanel />);

    await waitFor(() =>
      expect(screen.getByText('No fixed-return opportunities')).toBeInTheDocument(),
    );
    expect(screen.queryByRole('group', { name: 'Filter opportunities' })).not.toBeInTheDocument();
  });
});

describe('OpportunitiesPanel — the rebate is the logged-in owner\'s', () => {
  const ROOT = `0x${'1'.repeat(40)}`;
  const rebate: Rebate = {
    mode: 'relative',
    settlementFeePercentage: 0.5,
    rebateBps: 5_000,
    startTimestamp: null,
    endTimestamp: null,
    marketIds: null,
    active: true,
  };
  const serve = (address: string) => {
    localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address, walletUpgraded: true }));
    server.use(
      http.get('/api/boros/agent', () => HttpResponse.json(env(agentStatus({ configured: true, root: ROOT })))),
      http.get('/api/boros/rebate', () => HttpResponse.json(env(rebate))),
      opportunitiesHandler(makeOpportunitiesResult({ groups: [makeOpportunityGroup()] })),
    );
  };
  afterEach(() => localStorage.clear());

  it('offers the rebate toggle on the logged-in wallet', async () => {
    serve(ROOT);
    renderWithClient(<OpportunitiesPanel />);
    expect(await screen.findByText('Include rebate in APR')).toBeInTheDocument();
  });

  it('hides it for a view-only wallet', async () => {
    serve(`0x${'2'.repeat(40)}`);
    renderWithClient(<OpportunitiesPanel />);
    await waitFor(() => expect(toggles()).toHaveLength(1));
    // Give the agent and rebate reads time to land before asserting absence.
    await new Promise((r) => setTimeout(r, 100));
    expect(screen.queryByText('Include rebate in APR')).toBeNull();
  });
});
