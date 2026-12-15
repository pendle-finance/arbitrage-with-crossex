/** The opportunity card's Tier-2 visual: TWO waterfalls, on INDEPENDENT axes.
 *
 *  LEFT  — profit by maturity: the gross spread return stepped down through the
 *          Boros book impact and every cost to the estimated profit.
 *  RIGHT — capital (modelled min): the four initial-margin components stacked
 *          up to the capital the trade must post.
 *
 * The two carry unrelated magnitudes (capital is routinely 10-100x the profit),
 * so each gets its own scale — unlike the strategy card's pair, which share one
 * axis because the "now" line is heading for the profit target.
 *
 * Both identities close by construction. Profit, with
 * NT = notional x secondsToMaturity/(365 x 86400) matching the server's
 * `notionalYears`: gross x NT − impact x NT − Σcosts = estProfitUsd. Capital:
 * the four margins sum to capitalUsd. A dev-only warning fires on any drift.
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { OpportunityPair } from '../api/types';
import { t } from '../i18n';
import {
  applyValueLabels,
  computeWaterfallScale,
  costText,
  WaterfallPlot,
  type WaterfallStep,
} from '../components/Waterfall';
import { fmtPct, fmtUsd, prettyVenue } from '../lib/fmt';
import { spreadName } from '../lib/spread';

const SECONDS_IN_YEAR = 365 * 86_400;

/** The Boros app's chart colours (its arbitrage charts): the spread and the
 * profit in grass, costs in one quiet water grey — solid once locked in,
 * dashed while still to come (pattern, not colour alone) — and capital in
 * info blue, its total the strongest. A loss takes guava. */
const PAID = 'bg-[#415981]';
const FUTURE = 'border border-dashed border-[#5B749D]';
const GAIN_PAID = 'bg-grass/45';
const GAIN_FUTURE = 'border border-dashed border-grass/60';

/** The profit chart needs the whole chain from the locked spread to the
 * profit; any missing link leaves the text ledger to explain itself. */
export function canChartProfit(pair: OpportunityPair): boolean {
  return (
    pair.estProfitUsd !== null && pair.execSpreadApr !== null && pair.costs.totalUsd !== null
  );
}

/** `> 0` doubles as the span guard: every capital level sits in [0, capitalUsd]. */
export function canChartCapital(pair: OpportunityPair): boolean {
  return pair.capitalUsd !== null && pair.capitalUsd > 0;
}

/** [key, usd, className, axisLabel, title] — the profit chart's decrements, in
 * the order they are incurred. At-entry costs are solid; costs paid over the
 * life or at maturity are dashed (pattern, not colour alone). */
function costRows(pair: OpportunityPair): Array<[string, number | null, string, string, string]> {
  const c = pair.costs;
  return [
    [
      'opp-boros-taker',
      c.borosTakerFeeUsd,
      PAID,
      t('opportunities.waterfall.borosTaker'),
      t(pair.borosLegs.length > 1 ? 'opportunities.waterfall.borosTakerTitleBoth' : 'opportunities.waterfall.borosTakerTitle', {
        cost: costText(c.borosTakerFeeUsd),
      }),
    ],
    [
      'opp-boros-settle',
      c.borosSettleFeeUsd,
      FUTURE,
      t('opportunities.waterfall.borosSettle'),
      t('opportunities.waterfall.borosSettleTitle', { cost: costText(c.borosSettleFeeUsd, true) }),
    ],
    // A favorable (negative) cost right after the settlement fee it rebates —
    // present only when `applyRebate` credited it (toggle on). A FUTURE marker
    // draws as a dashed gain because the amount is negative.
    ...((c.borosSettleRebateUsd ?? 0) > 0
      ? ([
          [
            'opp-boros-settle-rebate',
            -(c.borosSettleRebateUsd as number),
            FUTURE,
            t('opportunities.waterfall.settleRebate'),
            t('opportunities.waterfall.settleRebateTitle', {
              cost: costText(-(c.borosSettleRebateUsd as number), true),
            }),
          ] as [string, number | null, string, string, string],
        ])
      : []),
    [
      'opp-perp-entry-fees',
      c.perpEntryFeesUsd,
      PAID,
      t('opportunities.waterfall.perpEntryFees'),
      t('opportunities.waterfall.perpEntryFeesTitle', { cost: costText(c.perpEntryFeesUsd ?? 0) }),
    ],
    [
      'opp-entry-slip',
      c.perpEntrySlippageUsd,
      PAID,
      t('opportunities.waterfall.entrySlip'),
      t('opportunities.waterfall.entrySlipTitle', { cost: costText(c.perpEntrySlippageUsd ?? 0) }),
    ],
    [
      'opp-exit-fees',
      c.perpExitFeesUsd,
      FUTURE,
      t('opportunities.waterfall.perpExitFees'),
      (c.perpExitFeesUsd ?? 0) === 0
        ? t('opportunities.waterfall.noExitFee')
        : t('opportunities.waterfall.perpExitFeesTitle', { cost: costText(c.perpExitFeesUsd ?? 0, true) }),
    ],
    [
      'opp-exit-slip',
      c.perpExitSlippageUsd,
      FUTURE,
      t('opportunities.waterfall.exitSlip'),
      // NOT "assumed = entry" — that is the strategy view's estimate. Here the
      // server crosses back out of today's books to price it.
      (c.perpExitSlippageUsd ?? 0) === 0
        ? t('opportunities.waterfall.noExitSlip')
        : t('opportunities.waterfall.exitSlipTitle', { cost: costText(c.perpExitSlippageUsd ?? 0, true) }),
    ],
  ];
}

function buildProfitSteps(pair: OpportunityPair, notionalUsd: number): WaterfallStep[] {
  const nt = (notionalUsd * pair.secondsToMaturity) / SECONDS_IN_YEAR;
  /**
   * The chart OPENS on the spread the pair actually locks — post price
   * impact, the same rates the leg cards above it quote ("at 8.1% after
   * impact"). It used to open on the MID spread and step down a "Boros
   * impact" bar to get here: a cost for a number shown nowhere else on the
   * card, since every rate on it is already after impact (his call
   * 2026-09-20). The mid spread rides on the bar's hover.
   */
  const grossUsd = (pair.execSpreadApr as number) * nt;
  const profitUsd = pair.estProfitUsd as number;

  const steps: WaterfallStep[] = [
    {
      // Keyed `spread` so the plot withholds data-tone from the opening total,
      // exactly as it does on the strategy card.
      key: 'spread',
      kind: 'total',
      // A negative locked spread must not read as an upward green gain.
      dir: grossUsd >= 0 ? 'up' : 'down',
      from: 0,
      to: grossUsd,
      className: grossUsd >= 0 ? 'bg-grass/45' : 'bg-guava/45',
      title: t('opportunities.waterfall.spreadTitle', {
        usd: fmtUsd(grossUsd),
        apr: fmtPct(pair.execSpreadApr as number),
        mid: fmtPct(pair.grossSpreadApr),
      }),
      axisLabel: t('opportunities.waterfall.lockedSpread'),
    },
  ];

  let level = grossUsd;
  for (const [key, usd, cls, axisLabel, title] of costRows(pair)) {
    // Zero is skipped, not drawn: under `roll` the server sends 0 exit costs,
    // which is what removes those columns (never the exitMode prop — data and
    // mode disagree mid-refetch, and the identity must always close).
    if (usd === null || usd === 0) continue;
    const from = level;
    level -= usd; // signed: a favorable (negative) cost raises the level
    const isFuture = cls === FUTURE;
    steps.push({
      key,
      kind: isFuture ? 'cost-future' : 'cost-paid',
      dir: usd > 0 ? 'down' : 'up',
      from,
      to: level,
      className: usd > 0 ? cls : isFuture ? GAIN_FUTURE : GAIN_PAID,
      title,
      axisLabel,
    });
  }

  steps.push({
    key: 'profit',
    kind: 'total',
    dir: profitUsd >= 0 ? 'up' : 'down',
    from: 0,
    to: profitUsd,
    className: profitUsd >= 0 ? 'bg-grass/90' : 'bg-guava/90',
    title: t('opportunities.waterfall.profitTitle', { usd: fmtUsd(profitUsd) }),
    axisLabel: t('opportunities.waterfall.estProfit'),
  });
  if (import.meta.env.DEV && Math.abs(level - profitUsd) > 0.01) {
    // eslint-disable-next-line no-console
    console.warn('waterfall identity drift (opportunity profit)', { level, profitUsd });
  }
  return steps;
}

function buildCapitalSteps(pair: OpportunityPair): WaterfallStep[] {
  const cap = pair.capital;
  const total = pair.capitalUsd as number;
  // The leverage the margin is sized at (max × the leverage share); older
  // responses carry only the max.
  const lev = (used: number | null | undefined) =>
    used === null || used === undefined || !Number.isFinite(used) ? '' : ` @ ${+used.toFixed(1)}x`;

  // Capital is neither income nor cost, so it is drawn in `info` blue rather
  // than the grass/grey the profit chart uses for gains and costs.
  const borosRows = pair.borosLegs.map((leg): [string, number | null, string, string, string] => {
    const imUsd = cap.borosIms.find((im) => im.marketId === leg.marketId)?.imUsd ?? null;
    const side = leg.side === 'SHORT' ? 'short' : 'long';
    const margin = `+${fmtUsd(imUsd ?? 0)}`;
    return leg.spreadVenues
      ? [
          `cap-boros-${leg.marketId}`,
          imUsd,
          'bg-info/35',
          t('opportunities.waterfall.borosSpreadIm'),
          t(side === 'short' ? 'opportunities.waterfall.borosImTitleShort' : 'opportunities.waterfall.borosImTitleLong', {
            name: spreadName(pair.base, leg.spreadVenues),
            margin,
          }),
        ]
      : [
          `cap-boros-${side}`,
          imUsd,
          'bg-info/35',
          t(side === 'short' ? 'opportunities.waterfall.borosShortIm' : 'opportunities.waterfall.borosLongIm'),
          t(side === 'short' ? 'opportunities.waterfall.borosImTitleShort' : 'opportunities.waterfall.borosImTitleLong', {
            name: prettyVenue(leg.venue),
            margin,
          }),
        ];
  });
  const rows: Array<[string, number | null, string, string, string]> = [
    ...borosRows,
    [
      'cap-perp-short',
      cap.perpShortImUsd,
      'bg-info/35',
      t('opportunities.waterfall.perpShortIm', { lev: lev(cap.shortLeverage ?? cap.shortLeverageMax) }),
      t('opportunities.waterfall.perpImTitleShort', {
        venue: prettyVenue(pair.shortLeg.venue),
        lev: lev(cap.shortLeverage ?? cap.shortLeverageMax),
        usd: fmtUsd(cap.perpShortImUsd ?? 0),
      }),
    ],
    [
      'cap-perp-long',
      cap.perpLongImUsd,
      'bg-info/35',
      t('opportunities.waterfall.perpLongIm', { lev: lev(cap.longLeverage ?? cap.longLeverageMax) }),
      t('opportunities.waterfall.perpImTitleLong', {
        venue: prettyVenue(pair.longLeg.venue),
        lev: lev(cap.longLeverage ?? cap.longLeverageMax),
        usd: fmtUsd(cap.perpLongImUsd ?? 0),
      }),
    ],
  ];

  const steps: WaterfallStep[] = [];
  let level = 0;
  for (const [key, usd, className, axisLabel, title] of rows) {
    if (usd === null || usd === 0) continue;
    const from = level;
    level += usd;
    steps.push({ key, kind: 'capital', dir: 'up', from, to: level, className, axisLabel, title });
  }
  steps.push({
    key: 'cap-total',
    kind: 'total',
    dir: 'up',
    from: 0,
    to: total,
    className: 'bg-info/85',
    title: t(pair.borosLegs.length === 1 ? 'opportunities.waterfall.capitalTitleThree' : 'opportunities.waterfall.capitalTitleFour', {
      usd: fmtUsd(total),
    }),
    axisLabel: t('opportunities.waterfall.totalCapital'),
  });
  if (import.meta.env.DEV && Math.abs(level - total) > 0.01) {
    // eslint-disable-next-line no-console
    console.warn('waterfall identity drift (opportunity capital)', { level, total });
  }
  return steps;
}

/** Spells out the profit chart's cost convention: solid = cost already locked
 * in, dashed = cost still to be incurred (pattern, not colour alone). */
function ProfitLegend() {
  const { t } = useTranslation();
  return (
    <span aria-hidden className="flex items-center gap-x-2.5 text-[10px] text-ink-500">
      <span className="flex cursor-help items-center gap-1" title={t('opportunities.waterfall.lockedInTitle')}>
        <span className={`inline-block size-2 ${PAID}`} />
        {t('opportunities.waterfall.lockedIn')}
      </span>
      <span className="flex cursor-help items-center gap-1" title={t('opportunities.waterfall.futureTitle')}>
        <span className={`box-border inline-block size-2 ${FUTURE}`} />
        {t('opportunities.waterfall.future')}
      </span>
    </span>
  );
}

/** One chart's pane: a quiet surface, its title in small caps, a legend on
 * the title's line. The bars' own labels carry the totals. */
function Pane({ title, tip, legend, children }: { title: string; tip?: string; legend?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-4 rounded-lg bg-wash/[0.04] px-4 pb-3 pt-3">
      <div className="flex items-center justify-between gap-3">
        <span
          className={`text-[10px] uppercase leading-3 tracking-[0.12em] text-ink-500 ${tip ? 'tip-label cursor-help' : ''}`}
          title={tip}
        >
          {title}
        </span>
        {legend}
      </div>
      {children}
    </div>
  );
}

export function OpportunityWaterfall({
  pair,
  notionalUsd,
}: {
  pair: OpportunityPair;
  /** The notional the pair was priced at — pair.notionalUsd, not the live
   * control, so the USD conversion matches the costs it is charted against. */
  notionalUsd: number;
}) {
  const { t } = useTranslation();
  // The roll is read off the DATA, not the live exitMode control (which moves
  // before the refetch lands): a zero exit cost IS the rolled-over case, and
  // the two exit segments' own titles say so where the reader meets them.
  const profitSteps = canChartProfit(pair) ? buildProfitSteps(pair, notionalUsd) : null;
  const capitalSteps = canChartCapital(pair) ? buildCapitalSteps(pair) : null;

  const left = computeWaterfallScale(profitSteps ? [profitSteps] : []);
  const right = computeWaterfallScale(capitalSteps ? [capitalSteps] : []);
  const showProfit = profitSteps !== null && left.span > 0;
  const showCapital = capitalSteps !== null && right.span > 0;
  if (!showProfit && !showCapital) return null;
  if (profitSteps) applyValueLabels(profitSteps);
  if (capitalSteps) applyValueLabels(capitalSteps);

  const label = [
    showProfit
      ? t('opportunities.waterfall.ariaProfit', {
          spread: fmtUsd(profitSteps![0].to, 0),
          profit: fmtUsd(pair.estProfitUsd ?? 0, 0),
        })
      : null,
    showCapital
      ? t('opportunities.waterfall.ariaCapital', { capital: fmtUsd(pair.capitalUsd ?? 0, 0) })
      : null,
  ]
    .filter(Boolean)
    .join('; ');

  return (
    <div
      data-waterfall
      role="img"
      aria-label={t('opportunities.waterfall.aria', { label })}
      // Side by side from lg, the profit pane a little wider; stacked below
      // that, where two plots would split into columns narrower than their
      // value labels and smear them into each other.
      className="grid grid-cols-1 gap-3 lg:grid-cols-[1.2fr_1fr]"
    >
      {showProfit && (
        <Pane
          title={t('opportunities.waterfall.profitByMaturity')}
          legend={profitSteps!.some((s) => s.kind === 'cost-future') ? <ProfitLegend /> : undefined}
        >
          <WaterfallPlot
            steps={profitSteps!}
            y={left.y}
            span={left.span}
            domainMin={left.domainMin}
            caption={t('opportunities.waterfall.profitCaption')}
            showCaption={false}
            roomy
          />
        </Pane>
      )}
      {showCapital && (
        <Pane title={t('opportunities.waterfall.capitalModelled')} tip={t('opportunities.waterfall.capitalModelledTitle')}>
          <WaterfallPlot
            steps={capitalSteps!}
            y={right.y}
            span={right.span}
            domainMin={right.domainMin}
            caption={t('opportunities.waterfall.capitalCaption')}
            showCaption={false}
            roomy
          />
        </Pane>
      )}
    </div>
  );
}
