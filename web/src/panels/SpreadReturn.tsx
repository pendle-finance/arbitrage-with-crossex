/** The Simulate returns pop-up's body — the Swiss Knife layout on the card's
 * own pricing (spreadReturnModel.ts): the locked spread and the settings on the
 * left, the return on capital it earns under each way of running the perps on
 * the right. Drag the spread line, or type a spread, to see what a different
 * lock pays. */
import { RotateCcw, TriangleAlert } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { OpportunityPair } from '../api/types';
import { SegmentedToggle } from '../components/SegmentedToggle';
import { fmtUsd, num, prettyVenue } from '../lib/fmt';
import {
  basisOffset,
  chartAxes,
  headlineScenario,
  profitUsd,
  returnOnCapital,
  SCENARIOS,
  spreadForReturn,
  spreadReturnModel,
  type ScenarioId,
  type SpreadBasis,
} from './spreadReturnModel';

type Source = 'mid' | 'spot' | 'manual';

/** One hue per scenario, in a fixed order, plus a marker shape so the three
 * never rest on colour alone (validated for the dark surface: lightness band,
 * CVD and contrast all pass). */
const SCENARIO_STYLE: Record<ScenarioId, { color: string; shape: 'square' | 'diamond' | 'circle' }> = {
  openClose: { color: '#D2744A', shape: 'square' },
  rollOnce: { color: '#6F84EE', shape: 'diamond' },
  keepRolling: { color: '#10A88E', shape: 'circle' },
};
const GOLD = '#F0CE74';

/** The plot and its axis labels, sized to the window so the pop-up fits
 * without scrolling (see `useChartHeight`); then the connector band down to
 * the boxes. */
const H_MIN = 260;
const H_MAX = 420;
/** Everything in the pop-up that is not the chart: its header, the intro,
 * the connector band, the boxes and the paddings. */
const CHROME = 400;
const PAD = { l: 40, r: 12, t: 24, b: 34 };
const CONNECT = 48;
/** The scenario boxes' grid gap (gap-2), so the connectors land on their centres. */
const BOX_GAP = 8;

const pct = (x: number, dp = 2) => `${(x * 100).toFixed(dp)}`;

function Marker({ x, y, id }: { x: number; y: number; id: ScenarioId }) {
  const { color, shape } = SCENARIO_STYLE[id];
  // A 2px surface ring keeps the marker legible where the lines cross.
  const common = { fill: color, stroke: '#0B1220', strokeWidth: 2 };
  if (shape === 'square') return <rect x={x - 5} y={y - 5} width={10} height={10} rx={1.5} {...common} />;
  if (shape === 'diamond') return <rect x={x - 5} y={y - 5} width={10} height={10} rx={1.5} transform={`rotate(45 ${x} ${y})`} {...common} />;
  return <circle cx={x} cy={y} r={5.5} {...common} />;
}

/** What the settings size the pair to: the notional per leg, in coins too,
 * and the capital it posts, split into Boros margin and each perp's margin at
 * its leverage. The capital itself is the box above. */
function PositionBox({ pair }: { pair: OpportunityPair }) {
  const { t } = useTranslation();
  const c = pair.capital;
  const boros = c.borosIms.some((leg) => leg.imUsd === null) ? null : c.borosIms.reduce((sum, leg) => sum + (leg.imUsd ?? 0), 0);
  const usd = (v: number | null) => (v === null ? '—' : fmtUsd(v, 0));
  const coins = pair.perpMidUsd !== null && pair.perpMidUsd > 0 ? pair.notionalUsd / pair.perpMidUsd : null;
  const perp = (venue: string, side: 'long' | 'short', im: number | null, lev: number | null) => ({
    label: t(`opportunities.spreadReturn.position.${side}`, { venue: prettyVenue(venue) }),
    value: usd(im),
    sub: lev === null ? null : `${+lev.toFixed(1)}x`,
  });
  const rows = [
    { label: t('opportunities.spreadReturn.position.boros'), value: usd(boros), sub: null },
    perp(pair.longLeg.crossexVenue, 'long', c.perpLongImUsd, c.longLeverage),
    perp(pair.shortLeg.crossexVenue, 'short', c.perpShortImUsd, c.shortLeverage),
  ];
  return (
    <div className="flex flex-col gap-1 rounded-lg bg-wash/[0.04] px-3 py-2.5 text-[11px]">
      <span className="flex items-baseline justify-between gap-2">
        <span className="text-ink-300">{t('opportunities.spreadReturn.position.notional')}</span>
        <span className="num text-[13px] font-semibold text-ink-50">
          {coins !== null ? `${num(coins, coins >= 1000 ? 0 : coins >= 1 ? 2 : 4)} ${pair.base}` : fmtUsd(pair.notionalUsd, 0)}
          {coins !== null && <span className="font-normal text-ink-400"> ({fmtUsd(pair.notionalUsd, 0)})</span>}
        </span>
      </span>
      {rows.map((row) => (
        <span key={row.label} className="flex items-baseline justify-between gap-2 text-ink-400">
          <span>{row.label}</span>
          <span className="num text-ink-200">
            {row.value}
            {row.sub && <span className="text-ink-500"> ({row.sub})</span>}
          </span>
        </span>
      ))}
    </div>
  );
}

/** The chart's height for the current window: what is left after the pop-up's
 * chrome, between H_MIN and H_MAX. */
function useChartHeight() {
  const at = () => Math.max(H_MIN, Math.min(H_MAX, (typeof window === 'undefined' ? 900 : window.innerHeight) - CHROME));
  const [h, setH] = useState(at);
  useEffect(() => {
    const on = () => setH(at());
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return h;
}

/** Width of the chart's box, tracked so the SVG draws at 1:1 (text never stretches). */
function useWidth(fallback: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(fallback);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth || fallback));
    ro.observe(el);
    return () => ro.disconnect();
  }, [fallback]);
  return [ref, width] as const;
}

export function SpreadReturn({
  pair,
  settings,
  unpriced = false,
  whatIf = false,
  hasPerps = false,
}: {
  /** The card's pair with any credited rebate, but NOT the held reprice. */
  pair: OpportunityPair;
  /** The pop-up's what-if inputs, under the spread controls. */
  settings?: ReactNode;
  /** The what-if settings don't price this pair: keep the inputs, drop the chart. */
  unpriced?: boolean;
  /** Priced at what-if settings, so no box matches the card's APR any more. */
  whatIf?: boolean;
  /** The card's "I already hold the perps": picks the box tagged Card APR. */
  hasPerps?: boolean;
}) {
  const { t } = useTranslation();
  const model = useMemo(() => spreadReturnModel(pair), [pair]);
  // Before fees by default, as the opportunities list reads the spread.
  const [basis, setBasis] = useState<SpreadBasis>('before');
  const [source, setSource] = useState<Source>(pair.execSpreadApr === null ? 'mid' : 'spot');
  // The manual spread, kept BEFORE fees so switching the basis keeps the trade.
  const [manual, setManual] = useState<number | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [hoverY, setHoverY] = useState<number | null>(null);
  const dragging = useRef(false);
  const [boxRef, width] = useWidth(640);
  const H = useChartHeight();
  // The gold connector from the readout to the spread's pill on the chart.
  // The two sit in different columns, so it is measured off the DOM after
  // every render and drawn over the whole layout.
  const layoutRef = useRef<HTMLDivElement>(null);
  const readoutRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<SVGRectElement>(null);
  const [link, setLink] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  useLayoutEffect(() => {
    const layout = layoutRef.current?.getBoundingClientRect();
    const from = readoutRef.current?.getBoundingClientRect();
    const to = pillRef.current?.getBoundingClientRect();
    // Stacked (narrow) layouts put the chart under the readout: no connector.
    const next =
      layout && from && to && to.left > from.right
        ? {
            x1: from.right - layout.left,
            y1: from.top + from.height / 2 - layout.top,
            x2: to.left - layout.left,
            y2: to.top + to.height / 2 - layout.top,
          }
        : null;
    const same =
      next === link ||
      (next && link && ['x1', 'y1', 'x2', 'y2'].every((k) => Math.abs(next[k as keyof typeof next] - link[k as keyof typeof link]) < 0.5));
    if (!same) setLink(next);
  });

  // A refetch can take the exec spread away (thin book): fall back to mid.
  useEffect(() => {
    if (source === 'spot' && pair.execSpreadApr === null) setSource('mid');
  }, [source, pair.execSpreadApr]);

  if (!model || unpriced) {
    return (
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[350px_1fr]">
        <div className="flex flex-col gap-3">{settings}</div>
        {/* A size the books can't fill has no locked rate, so no capital and no model. */}
        <div className="flex min-h-[200px] items-center justify-center rounded-lg bg-wash/[0.04] text-[12px] text-ink-400">
          {!unpriced && pair.execSpreadApr === null ? (
            <span role="alert" className="flex items-start gap-1.5 text-warning">
              <TriangleAlert size={12} aria-hidden className="mt-0.5 flex-none" />
              {t('opportunities.spreadReturn.thinBook')}
            </span>
          ) : (
            t('opportunities.spreadReturn.noChart')
          )}
        </div>
      </div>
    );
  }
  const offset = basisOffset(model, basis);
  const gross =
    source === 'manual' && manual !== null
      ? manual
      : source === 'spot' && model.execSpreadApr !== null
        ? model.execSpreadApr
        : model.midSpreadApr;
  const shown = gross - offset;
  const headline = headlineScenario(pair, hasPerps);

  // The axis follows the LIVE spread, not the dragged one, so it holds still
  // under the pointer; the band is also the range a manual spread is held to.
  const live = (model.execSpreadApr ?? model.midSpreadApr) - offset;
  const axes = chartAxes(model, live, basis);
  const clampShown = (y: number) => Math.min(axes.y.max, Math.max(axes.y.min, y));
  const plotW = Math.max(120, width - PAD.l - PAD.r);
  const plotH = H - PAD.t - PAD.b;
  const sx = (x: number) => PAD.l + ((x - axes.x.min) / (axes.x.max - axes.x.min)) * plotW;
  const sy = (y: number) => PAD.t + ((axes.y.max - y) / (axes.y.max - axes.y.min)) * plotH;
  const yAt = (py: number) => axes.y.max - ((py - PAD.t) / plotH) * (axes.y.max - axes.y.min);
  const ticks = (a: { min: number; max: number; step: number }) => {
    const out: number[] = [];
    for (let v = Math.ceil(a.min / a.step - 1e-9) * a.step; v <= a.max + 1e-9; v += a.step) {
      out.push(Math.round(v / a.step) * a.step);
    }
    return out;
  };

  const setManualFromPointer = (e: PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setManual(clampShown(yAt(e.clientY - rect.top)) + offset);
    setSource('manual');
  };

  const basisWords = t(`opportunities.spreadReturn.basisWords.${basis}`);
  const readout = (
    <div ref={readoutRef} className="flex flex-col gap-1 rounded-lg border border-gold/50 bg-gold/[0.04] px-3 py-2.5">
      <span className="flex items-center justify-between gap-2 text-[11px] text-ink-300">
        <span>
          {t('opportunities.spreadReturn.lockedOnBoros')} · <span className="text-ink-400">{basisWords}</span>
        </span>
        {source === 'manual' && (
          <button
            type="button"
            className="text-ink-400 hover:text-ink-50"
            title={t('opportunities.spreadReturn.reset')}
            aria-label={t('opportunities.spreadReturn.reset')}
            onClick={() => setSource(model.execSpreadApr === null ? 'mid' : 'spot')}
          >
            <RotateCcw size={12} aria-hidden />
          </button>
        )}
      </span>
      <span className="flex items-baseline gap-0.5">
        {/* A hidden copy of the text sizes the box, so the % sits right after
            it; the input lies over it, out of flow, so its own minimum width
            never widens the box. */}
        <span className="relative inline-block">
          <span aria-hidden className="invisible whitespace-pre text-[30px] font-semibold leading-9 num">
            {draft || pct(shown)}
          </span>
          <input
            type="text"
            inputMode="decimal"
            size={1}
            aria-label={t('opportunities.spreadReturn.spreadAria', { basis: basisWords })}
            className="num absolute inset-0 w-full min-w-0 border-0 bg-transparent p-0 text-[30px] font-semibold leading-9 text-gold outline-none focus:ring-0"
            value={draft ?? pct(shown)}
            onFocus={() => setDraft(pct(shown))}
            // A typed spread past the band reads back as the band's edge.
            onBlur={() => setDraft(null)}
            onChange={(e) => {
              setDraft(e.target.value);
              const v = Number(e.target.value);
              if (e.target.value.trim() === '' || !Number.isFinite(v)) return;
              setManual(clampShown(v / 100) + offset);
              setSource('manual');
            }}
          />
        </span>
        <span className="text-[20px] font-semibold text-gold">%</span>
      </span>
      <span className="text-[11px] text-ink-500">
        {t('opportunities.spreadReturn.midVsSpot', {
          mid: `${pct(model.midSpreadApr - offset)}%`,
          spot: model.execSpreadApr === null ? '—' : `${pct(model.execSpreadApr - offset)}%`,
        })}
      </span>
    </div>
  );

  const hoverGross = hoverY === null ? null : hoverY + offset;
  const label = t('opportunities.spreadReturn.aria', {
    spread: pct(shown),
    basis: basisWords,
    returns: SCENARIOS.map(
      (id) => `${t(`opportunities.spreadReturn.scenario.${id}.name`)} ${pct(returnOnCapital(model, gross, id), 1)}%`,
    ).join(', '),
  });

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p className="text-[12px] leading-[17px] text-ink-400">{t('opportunities.spreadReturn.intro')}</p>
      <div ref={layoutRef} className="relative grid grid-cols-1 gap-5 lg:grid-cols-[350px_1fr]">
        {link && (
          <svg aria-hidden className="pointer-events-none absolute inset-0 h-full w-full overflow-visible">
            <polyline
              points={`${link.x1},${link.y1} ${(link.x1 + link.x2) / 2},${link.y1} ${(link.x1 + link.x2) / 2},${link.y2} ${link.x2},${link.y2}`}
              fill="none"
              stroke={GOLD}
              strokeOpacity={0.7}
              strokeWidth={1.25}
            />
          </svg>
        )}
        <div className="flex flex-col gap-3">
          {readout}
          {/* The books can't fill this size: every return here is on a spread
              no order gets. Never silent — the list shows no APR for it. */}
          {model.execSpreadApr === null && (
            <span role="alert" className="flex items-start gap-1.5 text-[11px] leading-[15px] text-warning">
              <TriangleAlert size={12} aria-hidden className="mt-px flex-none" />
              {t('opportunities.spreadReturn.thinBook')}
            </span>
          )}
          <div className="flex flex-col gap-1.5">
            <span className="text-[11px] text-ink-500" title={t('opportunities.spreadReturn.basisTip')}>
              {t('opportunities.spreadReturn.showSpread')}
            </span>
            <SegmentedToggle<SpreadBasis>
              fill
              className="[&_.seg-btn]:px-2"
              value={basis}
              onChange={setBasis}
              ariaLabel={t('opportunities.spreadReturn.showSpread')}
              options={(['all', 'trade', 'before'] as const).map((b) => ({
                value: b,
                label: t(`opportunities.spreadReturn.basis.${b}`),
                title: t(`opportunities.spreadReturn.basisTitle.${b}`),
              }))}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-[11px] text-ink-500">{t('opportunities.spreadReturn.source')}</span>
            <SegmentedToggle<Source>
              fill
              value={source}
              onChange={(s) => {
                if (s === 'manual' && manual === null) setManual(gross);
                setSource(s);
              }}
              ariaLabel={t('opportunities.spreadReturn.source')}
              options={[
                { value: 'mid', label: t('opportunities.spreadReturn.sourceMid'), title: t('opportunities.spreadReturn.sourceMidTitle') },
                {
                  value: 'spot',
                  label: t('opportunities.spreadReturn.sourceSpot'),
                  title: t('opportunities.spreadReturn.sourceSpotTitle'),
                  disabled: model.execSpreadApr === null,
                },
                { value: 'manual', label: t('opportunities.spreadReturn.sourceCustom'), title: t('opportunities.spreadReturn.sourceCustomTitle') },
              ]}
            />
          </div>
          {settings}
          <PositionBox pair={pair} />
          <span className="text-[11px] leading-[15px] text-ink-500">{t('opportunities.spreadReturn.capitalHeld')}</span>
        </div>

        <div className="flex min-w-0 flex-col">
          <div ref={boxRef} className="relative min-w-0">
            <svg
              width={plotW + PAD.l + PAD.r}
              height={H + CONNECT}
              role="img"
              aria-label={label}
              className="block cursor-ns-resize touch-none select-none"
              onPointerDown={(e) => {
                dragging.current = true;
                e.currentTarget.setPointerCapture(e.pointerId);
                setManualFromPointer(e);
              }}
              onPointerMove={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const y = yAt(e.clientY - rect.top);
                setHoverY(y >= axes.y.min && y <= axes.y.max ? y : null);
                if (dragging.current) setManualFromPointer(e);
              }}
              onPointerUp={() => {
                dragging.current = false;
              }}
              onPointerLeave={() => {
                if (!dragging.current) setHoverY(null);
              }}
            >
              <defs>
                <clipPath id={`sr-clip-${pair.borosLegs.map((l) => l.marketId).join('-')}`}>
                  <rect x={PAD.l} y={PAD.t} width={plotW} height={plotH} />
                </clipPath>
                <pattern id="sr-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                  <line x1="0" y1="0" x2="0" y2="6" stroke="rgb(255 255 255 / 0.06)" strokeWidth="2" />
                </pattern>
              </defs>
              {/* A loss on capital: hatched, not coloured. */}
              {axes.x.min < 0 && (
                <rect x={sx(axes.x.min)} y={PAD.t} width={sx(0) - sx(axes.x.min)} height={plotH} fill="url(#sr-hatch)" />
              )}
              {ticks(axes.y).map((v) => (
                <g key={`y${v}`}>
                  <line x1={PAD.l} x2={PAD.l + plotW} y1={sy(v)} y2={sy(v)} stroke="rgb(255 255 255 / 0.05)" />
                  {/* The spread's own pill takes the label slot near its line:
                      half the pill (9) plus half a label (6), and a pixel. */}
                  {Math.abs(sy(v) - sy(shown)) > 16 && (
                    <text x={PAD.l - 6} y={sy(v)} dy="0.32em" textAnchor="end" className="fill-ink-500 text-[10px]">
                      {+(v * 100).toFixed(2)}
                    </text>
                  )}
                </g>
              ))}
              {ticks(axes.x).map((v) => (
                <g key={`x${v}`}>
                  <line x1={sx(v)} x2={sx(v)} y1={PAD.t} y2={PAD.t + plotH} stroke={v === 0 ? 'rgb(255 255 255 / 0.3)' : 'rgb(255 255 255 / 0.05)'} />
                  <text x={sx(v)} y={PAD.t + plotH + 14} textAnchor="middle" className="fill-ink-500 text-[10px]">
                    {+(v * 100).toFixed(1)}
                  </text>
                </g>
              ))}
              <text x={PAD.l} y={10} className="fill-ink-400 text-[10px]">
                {t('opportunities.spreadReturn.yAxis', { basis: basisWords })}
              </text>
              <text x={PAD.l + plotW} y={PAD.t + plotH + 28} textAnchor="end" className="fill-ink-400 text-[10px]">
                {t('opportunities.spreadReturn.xAxis')}
              </text>
              <g clipPath={`url(#sr-clip-${pair.borosLegs.map((l) => l.marketId).join('-')})`}>
                {SCENARIOS.map((id) => (
                  <line
                    key={id}
                    x1={sx(axes.x.min)}
                    y1={sy(spreadForReturn(model, axes.x.min, id) - offset)}
                    x2={sx(axes.x.max)}
                    y2={sy(spreadForReturn(model, axes.x.max, id) - offset)}
                    stroke={SCENARIO_STYLE[id].color}
                    strokeWidth={2}
                  />
                ))}
                {hoverY !== null && hoverGross !== null && (
                  <line x1={PAD.l} x2={PAD.l + plotW} y1={sy(hoverY)} y2={sy(hoverY)} stroke="rgb(255 255 255 / 0.35)" strokeDasharray="3 3" />
                )}
                <line x1={PAD.l} x2={PAD.l + plotW} y1={sy(shown)} y2={sy(shown)} stroke={GOLD} strokeWidth={2} />
              </g>
              {/* Each marker drops to the axis and picks up again under the
                  axis labels, then bends to the top of its box below — the
                  chart and the boxes read as one figure. Stacked boxes (below
                  sm) sit under each other, so only the drop is drawn. */}
              {SCENARIOS.map((id, i) => {
                const x = Math.min(PAD.l + plotW, Math.max(PAD.l, sx(returnOnCapital(model, gross, id))));
                const boxW = (plotW + PAD.l + PAD.r - 2 * BOX_GAP) / 3;
                const boxX = i * (boxW + BOX_GAP) + boxW / 2;
                const axis = PAD.t + plotH;
                const stroke = { fill: 'none', stroke: SCENARIO_STYLE[id].color, strokeOpacity: 0.6, strokeWidth: 1.25 };
                return (
                  <g key={`c-${id}`}>
                    <polyline points={`${x},${sy(shown)} ${x},${axis}`} {...stroke} />
                    <polyline
                      className="max-sm:hidden"
                      points={`${x},${axis + 32} ${x},${axis + 36} ${boxX},${H + CONNECT}`}
                      {...stroke}
                    />
                  </g>
                );
              })}
              {SCENARIOS.map((id) => (
                <Marker key={`m-${id}`} x={sx(returnOnCapital(model, gross, id))} y={sy(shown)} id={id} />
              ))}
              <g transform={`translate(${PAD.l - 2} ${sy(shown)})`}>
                <rect ref={pillRef} x={-34} y={-9} width={36} height={18} rx={9} fill={GOLD} />
                <text x={-16} dy="0.32em" textAnchor="middle" className="fill-ink-950 text-[10px] font-semibold">
                  {pct(shown)}
                </text>
              </g>
            </svg>
            {hoverY !== null && hoverGross !== null && !dragging.current && (
              <div
                className="pointer-events-none absolute right-2 top-2 flex flex-col gap-0.5 rounded-md border border-ink-800 bg-ink-900/95 px-2.5 py-1.5 text-[11px] shadow-[0_8px_24px_rgb(0_0_0/0.4)]"
                role="status"
              >
                <span className="text-ink-300">
                  {t('opportunities.spreadReturn.atSpread', { spread: pct(hoverY), basis: basisWords })}
                </span>
                {SCENARIOS.map((id) => (
                  <span key={id} className="flex items-center justify-between gap-3">
                    <span className="flex items-center gap-1.5 text-ink-300">
                      <span aria-hidden className="inline-block size-2 rounded-sm" style={{ background: SCENARIO_STYLE[id].color }} />
                      {t(`opportunities.spreadReturn.scenario.${id}.name`)}
                    </span>
                    <span className="num text-ink-50">{pct(returnOnCapital(model, hoverGross, id), 1)}%</span>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {SCENARIOS.map((id) => {
              const r = returnOnCapital(model, gross, id);
              const profit = profitUsd(model, gross, id);
              const { color } = SCENARIO_STYLE[id];
              return (
                <div
                  key={id}
                  className="flex flex-col gap-1.5 rounded-lg border px-4 py-3"
                  style={{ borderColor: `${color}99` }}
                  title={t(`opportunities.spreadReturn.scenario.${id}.tip`)}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-[13px] font-semibold text-ink-50">
                      <span aria-hidden className="inline-block size-2 rounded-sm" style={{ background: color }} />
                      {t(`opportunities.spreadReturn.scenario.${id}.name`)}
                    </span>
                    {id === headline && source === 'spot' && model.execSpreadApr !== null && !whatIf && (
                      <span className="rounded bg-wash/[0.08] px-1.5 py-px text-[10px] leading-3 text-ink-300" title={t('opportunities.spreadReturn.cardAprTitle')}>
                        {t('opportunities.spreadReturn.cardApr')}
                      </span>
                    )}
                  </span>
                  <span className="text-[12px] leading-[16px] text-ink-400">
                    {t(`opportunities.spreadReturn.scenario.${id}.desc`)}
                  </span>
                  <span className="flex items-baseline gap-2">
                    <span className={`num text-[24px] leading-7 font-semibold ${r < 0 ? 'text-guava' : 'text-ink-50'}`}>
                      {pct(r, 1)}%
                    </span>
                    <span className="text-[11px] text-ink-400">{t('common.apr')}</span>
                    <span className={`num ml-auto text-[13px] ${profit < 0 ? 'text-guava' : 'text-ink-300'}`}>
                      {fmtUsd(profit, 0)}
                    </span>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
