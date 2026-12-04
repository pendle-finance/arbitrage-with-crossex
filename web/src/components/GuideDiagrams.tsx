/**
 * The user guide's pictures, drawn from a ```diagram fence whose first line
 * names one:
 *
 *   strategy — the four positions and what cancels: June's strategy diagram
 *              (explorations, arbitrage-terminal StrategyModal), the Boros
 *              4-leg diagram's language, with an example pair.
 *   legs     — the Opportunities card's own legs and Net effect, with the same
 *              example pair, so the guide shows what the card shows.
 *   wallets  — a rally: one wallet in debt, the other's gain stuck as uPnL.
 *   profit   — the card's profit waterfall for a new position beside a
 *              rollover, on one axis, so the perp fees a roll saves show.
 *
 * Every number is an example, never the trader's: the guide teaches.
 */
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { OpportunityBorosLeg } from '../api/types';
import { NetEffect, StrategyLegs } from '../panels/OpportunitiesPanel';
import { t as tr } from '../i18n';
import { VenueIcon } from './AssetIcon';
import { applyValueLabels, computeWaterfallScale, WaterfallPlot, type WaterfallStep } from './Waterfall';

const EX = { base: 'ETH', long: 'GATE', short: 'HYPERLIQUID', pay: 0.05, receive: 0.08 } as const;

const exampleLeg = (side: 'LONG' | 'SHORT', venue: string, apr: number): OpportunityBorosLeg => ({
  marketId: 0,
  side,
  venue,
  spreadVenues: null,
  midApr: apr,
  execApr: apr,
  settleFeeApr: 0,
  takerFeeRate: 0,
});

const C = {
  white: '#FFFFFF',
  secondary: '#9DAFCD',
  tertiary: '#667FA7',
  grass: '#1BE3C2',
  guava: '#FF9393',
  line: '#667FA7',
  box: 'rgb(191 203 223 / 0.05)',
  boros: 'rgb(96 121 255 / 0.08)',
  panel: '#121722',
};

const pct = (v: number) => `${(v * 100).toFixed(0)}%`;

/** Draws `children` on a fixed canvas and scales it to the column. */
function Stage({ w, h, children }: { w: number; h: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(w);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setFit(Math.min(w, Math.max(240, el.clientWidth - 48))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [w]);
  const k = fit / w;
  return (
    <div ref={ref} className="mb-4 flex justify-center rounded-xl" style={{ padding: '24px', background: C.panel }}>
      <div style={{ width: fit, height: Math.round(h * k) }}>
        <div className="relative origin-top-left" style={{ width: w, height: h, transform: `scale(${k})` }}>
          {children}
        </div>
      </div>
    </div>
  );
}

function StrategyDiagram() {
  const { t } = useTranslation();
  const BX = [72, 308];
  const BW = 156;
  const TOP = 34;
  const BOT = 186;
  const RW = 140;
  const em = (text: string, c: string) => <span style={{ color: c, fontWeight: 600 }}>{text}</span>;
  const row = (inner: ReactNode, tone: 'guava' | 'grass', struck: boolean, first = true) => (
    <span
      className="relative flex items-center justify-center"
      style={{
        marginTop: first ? 7 : 4,
        width: RW,
        height: 20,
        borderRadius: 4,
        fontSize: 12,
        color: C.white,
        background: tone === 'guava' ? 'rgb(255 147 147 / 0.1)' : 'rgb(27 227 194 / 0.1)',
      }}
    >
      <span className="whitespace-nowrap">{inner}</span>
      {struck && (
        <svg className="pointer-events-none absolute left-0 top-0" width={RW} height={20} aria-hidden>
          <line x1="0" y1="5" x2={RW} y2="15" stroke={C.line} strokeWidth="1" />
        </svg>
      )}
    </span>
  );
  const box = (x: number, y: number, h: number, bg: string, head: ReactNode, sub: string, rows: ReactNode) => (
    <div className="absolute flex flex-col items-center" style={{ left: x, top: y, width: BW, height: h, paddingTop: 10, borderRadius: 4, background: bg }}>
      <span className="flex items-center gap-1.5 whitespace-nowrap" style={{ height: 18, fontSize: 14, fontWeight: 600, color: C.white }}>
        {head}
      </span>
      <span className="whitespace-nowrap" style={{ marginTop: 5, fontSize: 12, color: C.secondary }}>
        {sub}
      </span>
      {rows}
    </div>
  );
  const venue = (v: string, name: string) => (
    <>
      <VenueIcon venue={v} size={14} />
      {name}
    </>
  );
  const floating = (tone: 'pay' | 'receive') =>
    t(tone === 'pay' ? 'app.guide.diagram.payFloating' : 'app.guide.diagram.receiveFloating');
  const cancel = (x: number) => (
    <span
      className="absolute flex flex-col items-center"
      style={{ left: x - 26, top: 134, width: 52, padding: '4px 0', fontSize: 10, lineHeight: '12px', color: C.tertiary, background: C.panel }}
    >
      {t('app.guide.diagram.cancelOut')}
    </span>
  );
  const side = (x: number, label: string, value: number, c: string) => (
    <span className="absolute flex flex-col items-center" style={{ left: x, top: 138, width: 54 }}>
      <span style={{ fontSize: 14, fontWeight: 600, color: C.white }}>{label}</span>
      <span className="num" style={{ marginTop: 4, fontSize: 18, fontWeight: 600, lineHeight: '22px', color: c }}>
        {pct(value)}
      </span>
    </span>
  );
  const L = (x: number, y: number) => `${x} ${y}`;
  const arrowR = (x: number, y: number) => `M${L(x - 4, y - 4)} L${L(x, y)} L${L(x - 4, y + 4)}`;
  const arrowL = (x: number, y: number) => `M${L(x + 4, y - 4)} L${L(x, y)} L${L(x + 4, y + 4)}`;
  const dot = (x: number, y: number) => <circle key={`${x}-${y}`} cx={x} cy={y} r="2" fill={C.line} />;
  return (
    <figure aria-label={t('app.guide.diagram.strategyAria')}>
      <Stage w={536} h={292}>
        <svg className="pointer-events-none absolute left-0 top-0" width={536} height={292} fill="none" aria-hidden>
          {/* the two perps cancel each other's price moves */}
          <path d={`M${L(150, TOP - 2)} V8 H386 V${TOP - 2}`} stroke={C.line} strokeDasharray="2 3" />
          <path d={`M${L(146, TOP - 6)} L${L(150, TOP - 2)} L${L(154, TOP - 6)} M${L(382, TOP - 6)} L${L(386, TOP - 2)} L${L(390, TOP - 6)}`} stroke={C.line} />
          {/* each perp's floating funding cancels its Boros position's */}
          <path d={`M${L(94, 98)} V250 M${L(442, 98)} V250`} stroke={C.line} strokeDasharray="2 3" />
          {[dot(94, 98), dot(94, 250), dot(442, 98), dot(442, 250)]}
          {/* what each side pays and receives, perp box to Boros box */}
          <path d={`M${L(70, 75)} H62 V239 H70 M${L(466, 75)} H474 V239 H466`} stroke={C.line} strokeDasharray="2 3" />
          <path d={`${arrowR(71, 75)} ${arrowR(71, 239)} ${arrowL(465, 75)} ${arrowL(465, 239)}`} stroke={C.line} />
        </svg>
        <span className="absolute flex items-center justify-center" style={{ left: 0, top: 0, width: 536, height: 16, fontSize: 14, fontWeight: 600, color: C.white }}>
          <span style={{ background: C.panel, padding: '0 8px' }}>{t('app.guide.diagram.noPriceExposure')}</span>
        </span>
        {box(BX[0], TOP, 82, C.box, venue(EX.long, 'Gate'), t('app.guide.diagram.longPerp', { base: EX.base }), row(em(floating('pay'), C.guava), 'guava', true))}
        {box(BX[1], TOP, 82, C.box, venue(EX.short, 'Hyperliquid'), t('app.guide.diagram.shortPerp', { base: EX.base }), row(em(floating('receive'), C.grass), 'grass', true))}
        {side(0, t('app.guide.diagram.pay'), EX.pay, C.guava)}
        {side(482, t('app.guide.diagram.receive'), EX.receive, C.grass)}
        {cancel(94)}
        {cancel(442)}
        <span className="absolute flex flex-col items-center gap-2" style={{ left: 168, top: 130, width: 200 }}>
          <span style={{ fontSize: 14, fontWeight: 600, color: C.white }}>{t('app.guide.diagram.lockedSpread')}</span>
          <span className="num rounded" style={{ padding: '4px 12px', fontSize: 20, fontWeight: 600, lineHeight: '24px', color: C.grass, background: 'rgb(27 227 194 / 0.15)' }}>
            {pct(EX.receive - EX.pay)}
          </span>
        </span>
        {box(
          BX[0],
          BOT,
          106,
          C.boros,
          'Boros',
          t('app.guide.diagram.longRate', { venue: 'Gate', base: EX.base }),
          <>
            {row(em(floating('receive'), C.grass), 'grass', true)}
            {row(<>{t('app.guide.diagram.payFixed', { rate: pct(EX.pay) })}</>, 'guava', false, false)}
          </>,
        )}
        {box(
          BX[1],
          BOT,
          106,
          C.boros,
          'Boros',
          t('app.guide.diagram.shortRate', { venue: 'Hyperliquid', base: EX.base }),
          <>
            {row(em(floating('pay'), C.guava), 'guava', true)}
            {row(<>{t('app.guide.diagram.receiveFixed', { rate: pct(EX.receive) })}</>, 'grass', false, false)}
          </>,
        )}
      </Stage>
    </figure>
  );
}

function LegsDiagram() {
  const { t } = useTranslation();
  return (
    <figure className="mb-4 flex flex-col gap-2" aria-label={t('app.guide.diagram.legsAria')}>
      <NetEffect pair={{ execSpreadApr: EX.receive - EX.pay, effectiveLeverage: 8, netFixedAprOnCapital: 0.192, capitalUsd: 200_000 }} />
      <StrategyLegs
        base={EX.base}
        longVenue={EX.long}
        shortVenue={EX.short}
        longLeverageMax={25}
        shortLeverageMax={25}
        borosLegs={[exampleLeg('LONG', EX.long, EX.pay), exampleLeg('SHORT', EX.short, EX.receive)]}
        linked={false}
      />
    </figure>
  );
}

/** A 15% rally on $1M a leg, $100k cash in each wallet: the short's wallet
 * ends $50k in debt while the long's $150k gain sits as uPnL it can't send. */
function WalletsDiagram() {
  const { t } = useTranslation();
  const scale = 0.5; // px per $1k
  const bar = (k: number, cls: string, label: string, style?: CSSProperties) => (
    <div className={`flex w-full items-center justify-center text-[11px] font-semibold ${cls}`} style={{ height: Math.abs(k) * scale, ...style }}>
      {label}
    </div>
  );
  const wallet = (title: string, sub: string, above: ReactNode, below: ReactNode, note: string, noteCls: string) => (
    <div className="flex w-44 flex-col items-center">
      <div className="text-xs font-semibold text-ink-100">{title}</div>
      <div className="mb-2 text-[11px] text-ink-400">{sub}</div>
      <div className="flex w-24 flex-col justify-end" style={{ height: 250 * scale }}>
        {above}
      </div>
      <div className="h-px w-32 bg-ink-500" />
      <div className="flex w-24 flex-col justify-start" style={{ height: 60 * scale }}>
        {below}
      </div>
      <div className={`mt-1 text-center text-[11px] leading-snug ${noteCls}`}>{note}</div>
    </div>
  );
  return (
    <figure aria-label={t('app.guide.diagram.walletsAria')} className="mb-4 rounded-xl p-6" style={{ background: C.panel }}>
      <div className="mb-4 text-center text-xs font-semibold text-ink-100">{t('app.guide.diagram.walletsTitle')}</div>
      <div className="flex items-start justify-center gap-10">
        {wallet(
          t('app.guide.diagram.longWallet'),
          'USDT · CrossEx',
          <>
            {bar(150, 'rounded-t border border-dashed border-grass/60 bg-grass/10 text-grass', t('app.guide.diagram.gain', { amount: '$150k' }))}
            {bar(100, 'bg-wash/20 text-ink-100', t('app.guide.diagram.cash', { amount: '$100k' }))}
          </>,
          null,
          t('app.guide.diagram.gainStuck'),
          'text-ink-300',
        )}
        {wallet(
          t('app.guide.diagram.shortWallet'),
          'USDC · Hyperliquid',
          null,
          bar(50, 'rounded-b bg-guava/30 text-guava', t('app.guide.diagram.debt', { amount: '−$50k' })),
          t('app.guide.diagram.debtNote'),
          'text-guava',
        )}
      </div>
    </figure>
  );
}


/** The guide's example pair: $200k capital at 8x = $1.6M a leg, a 3% locked
 * spread for 90 days, one Boros spread position. Fees are rough sizes; the
 * point is which ones a roll drops. The new position nets ~19.2% APR, the
 * figure the `legs` example's Net effect line shows. */
const PROFIT = { spread: 11_836, borosTaker: 384, borosSettle: 784, perpFees: 864, perpSlip: 320 };

function profitSteps(rolled: boolean): WaterfallStep[] {
  const t = tr;
  const PAID = 'bg-[#415981]';
  const FUTURE = 'border border-dashed border-[#5B749D]';
  const costs: Array<[string, number, boolean, string]> = [
    ['taker', PROFIT.borosTaker, false, t('opportunities.waterfall.borosTaker')],
    ['settle', PROFIT.borosSettle, true, t('opportunities.waterfall.borosSettle')],
    ...(rolled
      ? []
      : ([
          ['fees', PROFIT.perpFees, false, t('opportunities.waterfall.perpEntryFees')],
          ['slip', PROFIT.perpSlip, false, t('opportunities.waterfall.entrySlip')],
        ] as Array<[string, number, boolean, string]>)),
  ];
  const steps: WaterfallStep[] = [
    { key: 'spread', kind: 'total', dir: 'up', from: 0, to: PROFIT.spread, className: 'bg-grass/45', title: '', axisLabel: t('opportunities.waterfall.lockedSpread') },
  ];
  let level = PROFIT.spread;
  for (const [key, usd, future, label] of costs) {
    steps.push({ key, kind: future ? 'cost-future' : 'cost-paid', dir: 'down', from: level, to: level - usd, className: future ? FUTURE : PAID, title: '', axisLabel: label });
    level -= usd;
  }
  steps.push({ key: 'profit', kind: 'total', dir: 'up', from: 0, to: level, className: 'bg-grass/90', title: '', axisLabel: t('opportunities.waterfall.estProfit') });
  applyValueLabels(steps);
  return steps;
}

function ProfitDiagram() {
  const { t } = useTranslation();
  const fresh = profitSteps(false);
  const rolled = profitSteps(true);
  const scale = computeWaterfallScale([fresh, rolled]);
  const pane = (title: string, steps: WaterfallStep[]) => (
    <div className="min-w-0 rounded-lg bg-wash/[0.04] p-4">
      <div className="mb-6 text-[11px] font-semibold uppercase tracking-wider text-ink-300">{title}</div>
      <div className="flex">
        <WaterfallPlot steps={steps} y={scale.y} span={scale.span} domainMin={scale.domainMin} caption={title} showCaption={false} roomy />
      </div>
    </div>
  );
  return (
    <figure className="mb-4" aria-label={t('app.guide.diagram.profitAria')}>
      <div className="mb-2 text-center text-xs font-semibold text-ink-100">{t('app.guide.diagram.profitTitle')}</div>
      <div className="grid grid-cols-2 gap-3">
        {pane(t('app.guide.diagram.newPosition'), fresh)}
        {pane(t('app.guide.diagram.rollover'), rolled)}
      </div>
    </figure>
  );
}

export function GuideDiagram({ source }: { source: string }) {
  const kind = source.trim().split('\n')[0]?.trim();
  if (kind === 'strategy') return <StrategyDiagram />;
  if (kind === 'legs') return <LegsDiagram />;
  if (kind === 'wallets') return <WalletsDiagram />;
  if (kind === 'profit') return <ProfitDiagram />;
  return null;
}
