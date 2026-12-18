/** PairTicket sub-renders: the LONG/SHORT venue selects, the maker-hedge
 * controls, the estimate card (per-leg table, costs, leverage, margin) and
 * the shared row/affix primitives the single ticket reuses. Pure/prop-driven —
 * PairTicket owns all state and the preview query. */
import { useMemo, useState, type ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { Trans, useTranslation } from 'react-i18next';
import type { BorosLegDirection, PreviewResult, SymbolRule } from '../api/types';
import { Chip } from '../components/Chip';
import { HoverCard } from '../components/HoverCard';
import { ListPicker } from '../components/ListPicker';
import { SwapButton } from '../components/SwapButton';
import { SpreadIcon, VenueIcon } from '../components/AssetIcon';
import { SignedNumber } from '../components/SignedNumber';
import { bpsOf, fmtAge, fmtPct, fmtPctTrim, fmtUsd, groupedExact, padTwo, parseSymbol, prettyVenue, qtyGrouped, sigGrouped } from '../lib/fmt';
import { useNow } from '../lib/useNow';
import { type CostLeg, type CostParts, estFeeOf, legNotional, PreviewFallback, SlippageBadge, ViolationList } from './previewBits';
import { Check, ChevronDown, CircleAlert, Info, RotateCw, TriangleAlert, X } from 'lucide-react';

export type ExecMode = 'market' | 'maker';

function dedupeByMessage<T extends { message: string }>(list: T[]): T[] {
  return [...new Map(list.map((v) => [v.message, v])).values()];
}

// ---------------------------------------------------------------------------
// Primitives shared by both perp tickets
// ---------------------------------------------------------------------------

/** An input with a fixed unit (or a control) pinned inside its right edge. */
export function AffixedInput({ affix, children }: { affix: ReactNode; children: ReactNode }) {
  return (
    <div className="relative">
      {children}
      <div className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-[11px] text-ink-400 [&>*]:pointer-events-auto">
        {affix}
      </div>
    </div>
  );
}

/** One "label … value" line of the estimate card. `sub` is a dim
 * qualification beside the label; `title` is hover text on the label. */
export function EstimateRow({
  label,
  sub,
  value,
  title,
  strong,
  wrap,
}: {
  label: ReactNode;
  sub?: ReactNode;
  value: ReactNode;
  title?: string;
  strong?: boolean;
  wrap?: boolean;
}) {
  return (
    <div className={`flex items-baseline justify-between ${wrap ? 'flex-wrap gap-x-3' : 'gap-3'}`}>
      <span className="flex items-baseline gap-1.5 text-[12px] text-ink-200" title={title}>
        <span>{label}</span>
        {sub && <span className="text-[11px] text-ink-400">{sub}</span>}
      </span>
      <span className={`num text-right text-[12.5px] ${wrap ? 'ml-auto whitespace-nowrap ' : ''}${strong ? 'font-semibold text-ink-50' : 'text-ink-50'}`}>{value}</span>
    </div>
  );
}

/** A small numbered disc — the order of things, without a word of prose. */
export function StepBadge({ n }: { n: number }) {
  return (
    <span
      aria-hidden
      className="num inline-flex h-[18px] w-[18px] shrink-0 -translate-y-px items-center justify-center rounded-full border border-info/60 bg-info/15 text-[10.5px] font-semibold leading-none text-pastel-blue"
    >
      {n}
    </span>
  );
}

export function EstimateAge({
  dataUpdatedAt,
  estimating,
  isError,
}: {
  dataUpdatedAt: number;
  estimating: boolean;
  isError: boolean;
}) {
  const { t } = useTranslation();
  const now = useNow(1_000);
  const age = dataUpdatedAt > 0 ? fmtAge(now - dataUpdatedAt) : null;
  return (
    <span className="num text-[11px] text-ink-400">
      {isError ? t('pairTicket.bits.previewFailed') : estimating ? t('common.refreshing') : (
        <>
          <RotateCw size={12} aria-hidden className="inline" /> {age !== null ? t('pairTicket.bits.ago', { age }) : '—'}
        </>
      )}
    </span>
  );
}

export function SummaryCard({
  title,
  sub,
  aside,
  children,
}: {
  title: string;
  sub?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="card flex flex-col gap-2 px-3.5 py-3">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-baseline gap-2">
          <span className="text-[14px] font-semibold text-ink-50">{title}</span>
          {sub && <span className="num text-[11px] text-ink-400">{sub}</span>}
        </span>
        {aside && <span className="flex items-center gap-2">{aside}</span>}
      </div>
      {children}
    </section>
  );
}

/** A summary's headline: its label, with the quote's age beside it, over
 * the figure at 24px. */
export function SummaryHero({ label, aside, children }: { label: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2 text-[12px] leading-[18px] text-ink-300">
        <span>{label}</span>
        {aside}
      </div>
      <span className="num text-[24px] font-semibold leading-7">{children}</span>
    </div>
  );
}

/** A column of the result: one leg. */
export type ResultLeg = { venue: string; side: 'LONG' | 'SHORT' };

/**
 * A line of the result: a figure per leg and their total. `strong` lines are
 * the headline figures; `part` lines break the line above them down.
 */
export type ResultRow = {
  label: string;
  hover?: ReactNode;
  legs: ReactNode[];
  total: ReactNode;
  strong?: boolean;
  part?: boolean;
  bad?: boolean;
};

/**
 * The result as one table: a column per leg and their total, a line per
 * figure, so each line reads across and each leg reads down. Dimmed while
 * the quote behind it is for an earlier input.
 */
export function ResultGrid({ legs, rows, dim = false }: { legs: ResultLeg[]; rows: ResultRow[]; dim?: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="overflow-hidden rounded-lg border border-ink-700">
      <table className={`w-full table-fixed transition-opacity ${dim ? 'opacity-60' : ''}`}>
        <thead>
          <tr className="bg-ink-900 text-[11px] text-ink-400">
            <th className="w-[28%] px-3 py-2 text-left font-normal">
              <span className="sr-only">{t('pairTicket.bits.summary')}</span>
            </th>
            {legs.map((l) => (
              <th key={`${l.venue}-${l.side}`} className="px-3 py-2 text-right font-normal">
                <span className="inline-flex flex-wrap items-center justify-end gap-x-1.5">
                  <span className="inline-flex items-center gap-1.5">
                    <VenueIcon venue={l.venue} size={14} />
                    {prettyVenue(l.venue)}
                  </span>
                  <span className={`font-semibold ${l.side === 'LONG' ? 'text-grass' : 'text-guava'}`}>
                    {t(l.side === 'LONG' ? 'common.longUpper' : 'common.shortUpper')}
                  </span>
                </span>
              </th>
            ))}
            <th className="px-3 py-2 text-right font-normal text-ink-200">{t('pairTicket.result.colTotal')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label} className={r.part ? 'text-[11.5px] text-ink-400' : 'border-t border-ink-700/60 text-[12.5px] text-ink-100'}>
              <th scope="row" className={`px-3 text-left font-normal ${r.part ? 'pb-1.5 pl-6' : 'pb-1.5 pt-2'} ${r.strong ? 'text-ink-50' : ''}`}>
                {r.hover ? (
                  <HoverCard label={r.label} widthPx={300}>
                    {r.hover}
                  </HoverCard>
                ) : (
                  r.label
                )}
              </th>
              {r.legs.map((cell, i) => (
                <td key={i} className={`num px-3 text-right ${r.part ? 'pb-1.5' : 'pb-1.5 pt-2'}`}>
                  {cell}
                </td>
              ))}
              <td
                colSpan={1 + legs.length - r.legs.length}
                className={`num px-3 text-right ${r.part ? 'pb-1.5' : 'pb-1.5 pt-2'} ${r.strong ? 'text-[14px] font-semibold' : ''} ${
                  r.bad ? 'text-guava' : r.strong ? 'text-ink-50' : ''
                }`}
              >
                {r.total}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A result's dollars: cents under $100, whole dollars above. */
export const tileUsd = (n: number): string => fmtUsd(n, Math.abs(n) < 100 ? 2 : 0);

/** A dollar cell, or a dash while it is unknown. */
export const usdCell = (n: number | null | undefined): string => (n === null || n === undefined || !Number.isFinite(n) ? '—' : tileUsd(n));

/** Total cost with its fee and slippage under it, per leg and in total. */
export function costRows(t: TFunction, parts: CostParts | null, symbols: readonly string[]): ResultRow[] {
  const leg = (sym: string) => parts?.legs.find((l) => l.symbol.toUpperCase() === sym.toUpperCase()) ?? null;
  const cells = (of: (l: CostLeg) => number) =>
    symbols.map((sym) => {
      const l = leg(sym);
      return l ? tileUsd(of(l)) : '—';
    });
  return [
    { label: t('pairTicket.result.totalCost'), legs: cells((l) => l.fee + l.slip), total: usdCell(parts ? parts.fee + parts.slip : null), strong: true },
    { label: t('pairTicket.result.fee'), legs: cells((l) => l.fee), total: usdCell(parts?.fee), part: true },
    { label: t('pairTicket.result.slippage'), legs: cells((l) => l.slip), total: usdCell(parts?.slip), part: true },
  ];
}

/** What only a check needs (the legs' prices, fees), folded away. */
export function DetailsFold({ aside, children }: { aside?: ReactNode; children: ReactNode }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="inline-flex items-center gap-1 text-[12px] text-ink-300 hover:text-ink-100">
          {t('pairTicket.result.details')}
          <ChevronDown size={13} aria-hidden className={`transition-transform ${open ? 'rotate-180' : ''}`} />
        </button>
        {aside}
      </div>
      {open && children}
    </div>
  );
}

/** The rule between a summary's parts. */
export function SummaryRule() {
  return <div className="my-4 border-t border-ink-700/60" />;
}

/**
 * Everything to read before sending, in ONE box, worst first, each a line
 * behind its icon. Guava-edged while something blocks the send. No visible
 * heading (his call): the lines say enough; the name stays for screen readers.
 */
export function BeforeConfirm({ blocked, children }: { blocked: boolean; children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <section
      aria-label={t('pairTicket.boros.beforeConfirm')}
      className={`flex flex-col gap-2.5 rounded-lg border p-3 ${blocked ? 'border-guava' : 'border-ink-700'}`}
    >
      {children}
    </section>
  );
}

const NOTICE_ICON = {
  block: <CircleAlert size={14} aria-hidden className="mt-px shrink-0 text-guava" />,
  warn: <TriangleAlert size={14} aria-hidden className="mt-px shrink-0 text-gold" />,
  info: <Info size={14} aria-hidden className="mt-px shrink-0 text-pastel-blue" />,
} as const;

/** One line of the "Before you confirm" box. */
export function NoticeLine({ tone, children }: { tone: keyof typeof NOTICE_ICON; children: ReactNode }) {
  return (
    <p className={`flex items-start gap-2 whitespace-pre-line text-[12px] leading-4 ${tone === 'info' ? 'text-ink-400' : 'text-ink-200'}`}>
      {NOTICE_ICON[tone]}
      <span>{children}</span>
    </p>
  );
}

export function BeforeAfter({ before, after, tone = 'font-semibold' }: { before: ReactNode; after: ReactNode; tone?: string }) {
  return (
    <>
      {before}
      <span className="mx-1 text-ink-600">→</span>
      <span className={tone}>{after}</span>
    </>
  );
}

export function PnlRow({
  label,
  sub,
  value,
  format,
  title,
  empty = '—',
}: {
  label: ReactNode;
  sub?: ReactNode;
  value: number | null;
  format: (n: number) => string;
  title?: string;
  empty?: ReactNode;
}) {
  return (
    <EstimateRow
      label={label}
      sub={sub}
      title={title}
      strong
      value={value === null ? <span className="text-ink-500">{empty}</span> : <SignedNumber value={value} format={format} plus />}
    />
  );
}

export type VenueChildRow = {
  key?: string;
  venue: string;
  name?: ReactNode;
  spreadVenues?: readonly [string, string] | null;
  value: ReactNode;
  tone?: string;
};

export function VenueName({
  venue,
  spreadVenues,
  name,
  className = '',
}: {
  venue: string;
  spreadVenues?: readonly [string, string] | null;
  name?: ReactNode;
  className?: string;
}) {
  return (
    <span className={`flex min-w-0 items-center gap-1.5 ${className}`}>
      {spreadVenues ? <SpreadIcon venues={spreadVenues} size={14} /> : <VenueIcon venue={venue} size={14} />}
      <span className="truncate">{name ?? prettyVenue(venue)}</span>
    </span>
  );
}

export function VenueRows({
  label,
  sub,
  value,
  tone,
  title,
  strong,
  rows,
}: {
  label: ReactNode;
  sub?: ReactNode;
  value?: ReactNode;
  tone?: string;
  title?: string;
  strong?: boolean;
  rows: readonly VenueChildRow[];
}) {
  return (
    <>
      <EstimateRow label={label} sub={sub} title={title} strong={strong} value={tone ? <span className={tone}>{value}</span> : (value ?? '')} />
      {rows.map((row) => (
        <div key={row.key ?? row.venue} className="flex items-baseline justify-between gap-3 pl-3 text-[11.5px] text-ink-400">
          <VenueName venue={row.venue} spreadVenues={row.spreadVenues} name={row.name} />
          <span className={`num shrink-0 text-[12px] ${row.tone ?? ''}`}>{row.value}</span>
        </div>
      ))}
    </>
  );
}

export type FundShort = {
  account: string;
  required: number;
  available: number;
  coin: string | null;
  usdPerCoin: number | null;
};

const ceilAt = (n: number, dp: number): number => Math.ceil(n * 10 ** dp - 1e-9) / 10 ** dp;

/** `exact` shows every decimal, for rows whose rounding would hide a shortfall. */
export function fundAmountText(n: number, short: Pick<FundShort, 'coin' | 'usdPerCoin'>, roundUp = false, exact = false): string {
  if (exact) return fundExactText(n, short);
  if (short.coin === null) return fmtUsd(roundUp ? ceilAt(n, 2) : n);
  const v = roundUp ? ceilAt(n, n >= 1000 ? 2 : n >= 1 ? 4 : 6) : n;
  if (short.usdPerCoin === null) return `${sigGrouped(v)} ${short.coin}`;
  const usd = v * short.usdPerCoin;
  return `${sigGrouped(v)} ${short.coin} ≈ ${fmtUsd(usd, Math.abs(usd) < 100 ? 2 : 0)}`;
}

function fundExactText(n: number, short: Pick<FundShort, 'coin' | 'usdPerCoin'>): string {
  if (short.coin === null) return fmtUsd(n, 6);
  const qty = `${groupedExact(n.toFixed(8).replace(/\.?0+$/, ''))} ${short.coin}`;
  return short.usdPerCoin === null ? qty : `${qty} ≈ ${fmtUsd(n * short.usdPerCoin, 4)}`;
}

function FundShortRows({ short, many }: { short: FundShort; many: boolean }) {
  const { t } = useTranslation();
  const of = (label: string) => (many ? `${label} · ${short.account}` : label);
  const topUp = Math.max(0, short.required - short.available);
  return (
    <>
      <EstimateRow label={of(t('pairTicket.bits.marginRequired'))} value={fundAmountText(short.required, short)} />
      <EstimateRow label={of(t('pairTicket.borosBits.availableMargin'))} value={fundAmountText(short.available, short)} />
      <EstimateRow
        label={t('common.topUp')}
        strong
        value={`${fundAmountText(topUp, short, true)}${short.account ? ` · ${short.account}` : ''}`}
      />
    </>
  );
}

export type MarginChange = {
  account: string;
  before: number | null;
  after: number | null;
  coin: string | null;
  usdPerCoin: number | null;
};

export function AvailableMarginRows({ rows }: { rows: readonly MarginChange[] }) {
  const { t } = useTranslation();
  const label = t('pairTicket.borosBits.availableMargin');
  return (
    <>
      {rows
        .filter((r) => r.before !== null || r.after !== null)
        .map((r) => (
          <EstimateRow
            key={r.account}
            label={rows.length > 1 ? `${label} · ${r.account}` : label}
            value={
              <BeforeAfter
                before={r.before === null ? '—' : r.coin !== null && r.after !== null ? sigGrouped(r.before) : fundAmountText(r.before, r)}
                after={r.after === null ? '—' : fundAmountText(r.after, r)}
                tone={r.after !== null && r.after < 0 ? 'font-semibold text-guava' : 'font-semibold'}
              />
            }
          />
        ))}
    </>
  );
}

export function CanFundCard({
  ok,
  short,
  embedded = false,
  children,
}: {
  ok: boolean | null;
  short?: readonly FundShort[] | null;
  /** A part of a larger summary panel (the wizard's) rather than a card of
   * its own: no frame and no visible title, only the rows (the verdict stays
   * in the region's name for screen readers; a shortfall still shows its
   * own rows). */
  embedded?: boolean;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  // Always on screen: the verdict is the mark beside the title (✓ yes, ✕
  // short, none while the quote is still out), so the card never comes and
  // goes as the quote re-prices.
  const title = t('pairTicket.bits.canFund');
  const shortRows = ok === false && short && short.length > 0 ? short : null;
  return (
    <section aria-label={title} className={embedded ? 'flex flex-col gap-1.5' : 'card flex flex-col gap-2 px-3.5 py-3'}>
      <span className={`flex items-center gap-1.5 ${embedded ? 'sr-only' : ''}`}>
        <span className="text-[14px] font-semibold text-ink-50">{title}</span>
        {ok === false && <X role="img" aria-label={t('pairTicket.bits.canFundNo')} className="size-4 text-guava" />}
        {ok === true && <Check role="img" aria-label={t('pairTicket.bits.canFundYes')} className="size-4 text-grass" />}
      </span>
      {shortRows ? shortRows.map((s) => <FundShortRows key={s.account} short={s} many={shortRows.length > 1} />) : children}
    </section>
  );
}

export function perpFundVerdict(
  margin: { required: number; gateRequired: number; confident: boolean } | null,
  available: number,
  settled: boolean,
): boolean | null {
  if (!settled || !margin || !margin.confident || !Number.isFinite(available)) return null;
  return !(margin.gateRequired > 0 && margin.gateRequired > available);
}

export function PerpCanFundCard({
  ok,
  available,
  required,
  gateRequired,
  requiredLabel,
  requiredTitle,
  account = '',
}: {
  ok: boolean | null;
  available: number | null;
  required: number | null;
  gateRequired: number | null;
  requiredLabel: string;
  requiredTitle?: string;
  account?: string;
}) {
  const { t } = useTranslation();
  const known = required !== null && gateRequired !== null;
  const short =
    known && available !== null ? [{ account, required: gateRequired, available, coin: null, usdPerCoin: null }] : null;
  return (
    <CanFundCard ok={ok} short={short}>
      <EstimateRow
        label={requiredLabel}
        title={requiredTitle}
        value={known ? `≈ ${fmtUsd(required)}` : '—'}
      />
      {known && (
        <EstimateRow
          label={t('pairTicket.bits.marginReserve')}
          title={t('pairTicket.bits.marginReserveHint')}
          value={`≈ ${fmtUsd(gateRequired - required)}`}
        />
      )}
      {/* Before → after once the margin is known: the one place the account's
          available margin is shown. */}
      <EstimateRow
        label={t('pairTicket.borosBits.availableMargin')}
        value={
          available === null ? (
            '—'
          ) : known ? (
            <BeforeAfter
              before={fmtUsd(available)}
              after={fmtUsd(available - gateRequired)}
              tone={available - gateRequired < 0 ? 'font-semibold text-guava' : 'font-semibold'}
            />
          ) : (
            fmtUsd(available)
          )
        }
      />
    </CanFundCard>
  );
}

export function fillSlippageUsd(previews: readonly PreviewResult[] | undefined): string | null {
  if (!previews || previews.length === 0) return null;
  let sum = 0;
  for (const p of previews) {
    const notional = legNotional(p);
    if (!p.fillEstimate || notional === null) return null;
    sum += (Math.max(0, p.fillEstimate.slippagePct) / 100) * notional;
  }
  return fmtUsd(sum, sum < 100 ? 2 : 0);
}

/** The estimate card's frame: an "ESTIMATE" caption, the preview's age, and
 * whatever the caller puts in the top-right (the pair's Book toggle). */
export function EstimateCard({
  dataUpdatedAt,
  estimating,
  isError,
  aside,
  label,
  sub,
  step,
  children,
}: {
  dataUpdatedAt: number;
  estimating: boolean;
  isError: boolean;
  aside?: ReactNode;
  /** A step number before the caption, when the card is one of an ordered
   * sequence (a roll's 1 Exit → 2 Re-entry). */
  step?: number;
  /** The caption — "Estimate" unless the card is one of several (a roll's
   * Exit / Re-entry). */
  label?: string;
  /** A dim qualifier after the caption, e.g. the maturity a batch trades at. */
  sub?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-2.5 card px-3.5 py-3">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-baseline gap-2">
          {step !== undefined && <StepBadge n={step} />}
          {/* A card that is one of SEVERAL (a roll's Exit / Re-entry) leads
              with its name at full weight — it is what tells the two columns
              apart. A lone "Estimate" stays a quiet caption. */}
          <span
            className={
              sub
                ? 'text-[13px] font-semibold text-ink-50'
                : 'text-[12px] font-normal leading-[14.52px] text-ink-300'
            }
          >
            {label ?? t('pairTicket.bits.estimate')}
          </span>
          {sub && <span className="num text-[11px] text-ink-400">{sub}</span>}
        </span>
        <span className="flex items-center gap-2 text-[11px] text-ink-400">
          <EstimateAge dataUpdatedAt={dataUpdatedAt} estimating={estimating} isError={isError} />
          {aside}
        </span>
      </div>
      {children}
    </div>
  );
}

/**
 * One leg as a boxed summary row — the close dialogs' "what you hold" block:
 * a kind chip (Perp / Boros), the venue with its side chip, a dim descriptor
 * line, and the size on the right with its own dim line.
 */
export function LegCard({
  kind,
  venue,
  spreadVenues,
  side,
  sub,
  value,
  valueSub,
}: {
  kind: 'Perp' | 'Boros';
  venue: string;
  spreadVenues?: readonly [string, string] | null;
  side: 'LONG' | 'SHORT';
  sub?: ReactNode;
  value: ReactNode;
  valueSub?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-3 card px-3 py-2">
      <Chip tone={kind === 'Boros' ? 'blue' : 'neutral'} className="shrink-0 font-semibold">
        {kind === 'Perp' ? t('common.perp') : kind}
      </Chip>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-1.5 text-[12.5px] font-semibold text-ink-50">
          {spreadVenues ? <SpreadIcon venues={spreadVenues} size={16} /> : <VenueIcon venue={venue} size={16} />}
          <span className="truncate">{venue}</span>
          <Chip sm tone={side === 'LONG' ? 'green' : 'red'} className="font-semibold">
            {t(side === 'LONG' ? 'common.longUpper' : 'common.shortUpper')}
          </Chip>
        </span>
        {sub && <span className="truncate text-[11px] text-ink-400">{sub}</span>}
      </div>
      <div className="flex shrink-0 flex-col items-end gap-0.5">
        <span className="num text-[12.5px] font-semibold text-ink-50">{value}</span>
        {valueSub && <span className="num text-[11px] text-ink-400">{valueSub}</span>}
      </div>
    </div>
  );
}

export type SlipPct = number | string | null;

const slipPctText = (v: SlipPct, dp: number): string => (v === null ? '—' : typeof v === 'number' ? fmtPctTrim(v, dp) : v);

export function SlippageCostHead({
  name,
  est,
  max,
  cost,
  onToggle,
  title,
  unit,
}: {
  name: string;
  est: SlipPct;
  max: SlipPct;
  /** Omitted on the Boros open and the roll, where slippage is never a cost of its own: it is
   * already inside the estimated spread, rate or PnL. */
  cost?: string | null;
  onToggle: () => void;
  title?: string;
  unit?: 'apr';
}) {
  const { t } = useTranslation();
  const dp = unit === 'apr' ? 2 : 3;
  const values = { name, est: slipPctText(est, dp), max: slipPctText(max, 3) };
  const maxButton = (
    <button
      type="button"
      className="text-link underline decoration-link/40 underline-offset-2 hover:text-ink-50"
      title={title ?? t('pairTicket.bits.changeTolerance')}
      onClick={onToggle}
    />
  );
  if (cost === undefined) {
    // No cost to show, so the figures take the value side: "Est. 0.03% /
    // Max 1.00% APR", the Max still the control that opens the editor.
    // Boros rates read at two decimals ("1.00%"); a perp's price slippage at
    // the precision its head always used, trailing zeros off ("0.5%").
    const pct = (v: SlipPct, dp: number) => (unit === 'apr' ? (v === null ? '—' : typeof v === 'number' ? fmtPct(v) : v) : slipPctText(v, dp));
    return (
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[12px] text-ink-200">{name}</span>
        <span className="num text-[12px] text-ink-400">
          <Trans
            i18nKey={unit === 'apr' ? 'pairTicket.bits.slipTailApr' : 'pairTicket.bits.slipTail'}
            values={{ est: pct(est, 3), max: pct(max, 3) }}
            components={{ v: <span className="font-semibold text-ink-50" />, m: maxButton }}
          />
        </span>
      </div>
    );
  }
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="text-[12px] text-ink-200">
        <Trans i18nKey={unit === 'apr' ? 'pairTicket.bits.slipHeadApr' : 'pairTicket.bits.slipHead'} values={values} components={{ m: maxButton }} />
      </span>
      <span className="num text-[12px] text-ink-50">{cost ?? '—'}</span>
    </div>
  );
}

export function SlippageLine({
  est,
  max,
  open,
  onToggle,
  value,
  onChange,
  invalid,
  inputInvalid = invalid,
  invalidText,
  inputAriaLabel,
  title,
  label,
  hint,
  cost,
  unit,
  quick = ['0.2', '0.4', '1', '2'],
  children,
}: {
  est: SlipPct;
  /** See SlippageCostHead: omitted on Boros. */
  cost?: string | null;
  max: SlipPct;
  unit?: 'apr';
  open: boolean;
  onToggle: () => void;
  /** The editor's raw value (percent). */
  value: string;
  onChange: (v: string) => void;
  invalid: boolean;
  inputInvalid?: boolean;
  invalidText: string;
  inputAriaLabel: string;
  title?: string;
  label?: string;
  /** The editor's explanatory line. */
  hint: string;
  quick?: string[];
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const name = label ?? t('pairTicket.bits.slippage');
  return (
    <div className="flex flex-col gap-1.5">
      <SlippageCostHead name={name} est={est} max={max} cost={cost} onToggle={onToggle} title={title} unit={unit} />
      {open && (
        <div className="flex flex-col gap-1.5 rounded border border-ink-700 bg-ink-900/60 px-2.5 py-2">
          <span className="text-[10.5px] leading-relaxed text-ink-400">
            <span className="text-ink-200">{t('pairTicket.bits.thisTradeOnly')}</span> {hint}
          </span>
          <div className="flex items-center gap-1.5">
            {quick.map((q) => (
              <button
                key={q}
                type="button"
                className={`btn-ghost-xs ${value === q ? '!border-info/60 !text-pastel-blue' : ''}`}
                onClick={() => onChange(q)}
              >
                {q}%
              </button>
            ))}
            <input
              className={`input num !h-6 flex-1 !rounded px-2 py-0 !text-[12px] !font-normal ${inputInvalid ? '!border-rose-500/60' : ''}`}
              inputMode="decimal"
              aria-label={inputAriaLabel}
              value={value}
              onChange={(e) => onChange(e.target.value)}
            />
            <span className="text-[11px] text-ink-400">%</span>
          </div>
          {invalid && <span className="text-[11px] text-rose-300">{invalidText}</span>}
          {children}
        </div>
      )}
    </div>
  );
}

/** A leverage figure, "10x long / 50x short" or "50x", with the "venue max"
 * qualification dimmed beside it. */
export function LeverageValue({ text }: { text: string | null }) {
  const { t } = useTranslation();
  return text ? (
    <>
      {text} <span className="text-[11px] font-normal text-ink-400">· {t('pairTicket.bits.venueMax')}</span>
    </>
  ) : (
    '—'
  );
}

// ---------------------------------------------------------------------------
// Venue selection
// ---------------------------------------------------------------------------

/** LONG or SHORT venue as a dropdown — the other leg's venue is disabled. */
export function LegHeader({
  dir,
  caption,
  onDir,
  hints,
}: {
  dir: BorosLegDirection;
  caption: string;
  onDir?: (d: BorosLegDirection) => void;
  hints?: Record<BorosLegDirection, string>;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="flex items-center gap-2">
        <Chip sm tone={dir === 'long' ? 'green' : 'red'} className="font-semibold">
          {t(dir === 'long' ? 'common.longUpper' : 'common.shortUpper')}
        </Chip>
        <span className="text-[12px] font-normal text-ink-300">{caption}</span>
      </span>
      {onDir && (
        <div className="seg seg-xs inline-flex" role="radiogroup" aria-label={t('common.side')}>
          {(['long', 'short'] as const).map((d) => {
            const active = dir === d;
            return (
              <button
                key={d}
                type="button"
                role="radio"
                aria-checked={active}
                data-active={active}
                className={`seg-btn text-center ${active ? (d === 'long' ? '!bg-emerald-500/15 !text-emerald-300' : '!bg-rose-500/15 !text-rose-300') : ''}`}
                title={hints?.[d]}
                onClick={() => onDir(d)}
              >
                {t(d === 'long' ? 'common.longAction' : 'common.shortAction')}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function VenueSelect({
  tone,
  onTone,
  value,
  otherValue,
  onPick,
  venues,
  loading,
  header = true,
}: {
  tone: BorosLegDirection;
  onTone?: (tone: BorosLegDirection) => void;
  value: string | null;
  otherValue: string | null;
  onPick: (s: string) => void;
  venues: SymbolRule[] | undefined;
  loading: boolean;
  /** False when the caller draws the side header itself (the joined field). */
  header?: boolean;
}) {
  const otherVenue = otherValue ? parseSymbol(otherValue).exchange : null;
  const long = tone === 'long';
  const none = !loading && (venues ?? []).length === 0;
  const { t } = useTranslation();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      {header && (
      <LegHeader
        dir={tone}
        caption={t(long ? 'pairTicket.bits.paysFunding' : 'pairTicket.bits.receivesFunding')}
        onDir={onTone}
      />
      )}
      <ListPicker
        label={t(long ? 'pairTicket.bits.longVenue' : 'pairTicket.bits.shortVenue')}
        value={value ?? ''}
        onChange={onPick}
        disabled={none}
        placeholder={loading ? t('trade.symbol.loadingVenues') : none ? t('trade.symbol.pickCoin') : t('pairTicket.bits.selectVenue')}
        rows={(venues ?? []).map((r) => ({
          key: r.symbol,
          icon: <VenueIcon venue={r.exchange} size={16} />,
          name: `${prettyVenue(r.exchange)}${r.quote !== 'USDT' ? ` · ${r.quote}` : ''}`,
          value: r.exchange === otherVenue ? t(long ? 'pairTicket.bits.shortVenue' : 'pairTicket.bits.longVenue') : undefined,
          disabled: r.exchange === otherVenue,
        }))}
      />
    </div>
  );
}

/** The two venue selects side by side, with a swap between them. */
export function PairVenues({
  longSym,
  shortSym,
  venues,
  loading,
  onLong,
  onShort,
  onSwap,
  joined = false,
}: {
  longSym: string | null;
  shortSym: string | null;
  venues: SymbolRule[] | undefined;
  loading: boolean;
  onLong: (s: string) => void;
  onShort: (s: string) => void;
  onSwap: () => void;
  /** The Boros dialog's joined field: both pickers in one box, a divider
   * between them and the swap sitting on it (the wizard). */
  joined?: boolean;
}) {
  const { t } = useTranslation();
  if (joined) {
    return (
      <div className="flex flex-col gap-1.5">
        <div className="grid grid-cols-2 gap-6">
          <LegHeader dir="long" caption={t('pairTicket.bits.paysFunding')} />
          <LegHeader dir="short" caption={t('pairTicket.bits.receivesFunding')} />
        </div>
        <div className="joined-venues relative grid grid-cols-2 rounded-[5px] border border-ink-700 bg-wash/10">
          <div className="min-w-0 pr-4">
            <VenueSelect header={false} tone="long" value={longSym} otherValue={shortSym} onPick={onLong} venues={venues} loading={loading} />
          </div>
          <div className="min-w-0 border-l border-ink-700 pl-4">
            <VenueSelect header={false} tone="short" value={shortSym} otherValue={longSym} onPick={onShort} venues={venues} loading={loading} />
          </div>
          <SwapButton
            label={t('pairTicket.bits.swapVenues')}
            title={t('pairTicket.bits.swapVenuesHint')}
            disabled={!longSym && !shortSym}
            onClick={onSwap}
            className="absolute left-1/2 top-1/2 z-10 !size-8 -translate-x-1/2 -translate-y-1/2 border-ink-700 bg-ink-950"
          />
        </div>
      </div>
    );
  }
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-end gap-2">
      <VenueSelect tone="long" value={longSym} otherValue={shortSym} onPick={onLong} venues={venues} loading={loading} />
      <SwapButton label={t('pairTicket.bits.swapVenues')} title={t('pairTicket.bits.swapVenuesHint')} disabled={!longSym && !shortSym} onClick={onSwap} />
      <VenueSelect tone="short" value={shortSym} otherValue={longSym} onPick={onShort} venues={venues} loading={loading} />
    </div>
  );
}

function isMakerLeg(p: PreviewResult): boolean {
  return 'pairRole' in p.input && p.input.pairRole === 'maker';
}

type LegRowInput = {
  side: 'LONG' | 'SHORT';
  p: PreviewResult | undefined;
  rests?: boolean;
  venue?: string;
  after?: string;
  leverage?: string | null;
};

export function ThinBookNotice({ legs }: { legs: readonly (PreviewResult | undefined)[] }) {
  const { t } = useTranslation();
  return (
    <>
      {legs.map((p) =>
        p?.fillEstimate?.partialDepth && p.violations.length === 0 ? (
          <NoticeLine key={p.symbol} tone="warn">
            {t('pairTicket.bits.partialDepth', { venue: prettyVenue(parseSymbol(p.symbol).exchange) })}
          </NoticeLine>
        ) : null,
      )}
    </>
  );
}

function LegRow({ side, p, rests, venue: fallbackVenue, after, leverage, withLev, lean }: LegRowInput & { withLev: boolean; lean: boolean }) {
  const { t } = useTranslation();
  const venue = p ? parseSymbol(p.symbol).exchange : fallbackVenue;
  if (venue === undefined) return null;
  const isMaker = rests ?? (p ? isMakerLeg(p) : false);
  return (
    <tr className="border-t border-ink-700/60">
      <td className="py-1.5">
        <span className="inline-flex items-center gap-1.5 text-[12.5px] text-ink-50">
          <Chip sm tone={side === 'LONG' ? 'green' : 'red'} className="font-semibold">
            {t(side === 'LONG' ? 'common.longUpper' : 'common.shortUpper')}
          </Chip>
          <VenueIcon venue={venue} size={16} />
          {prettyVenue(venue)}
          {isMaker && (
            <Chip sm tone="cyan" title={t('pairTicket.bits.makerChipHint')}>
              {t('pairTicket.bits.maker')}
            </Chip>
          )}
        </span>
      </td>
      <td className="num py-1.5 text-right text-[12.5px] text-ink-50">
        {p?.fillEstimate ? padTwo(sigGrouped(p.fillEstimate.avgPrice)) : isMaker && p?.price ? padTwo(sigGrouped(p.price)) : '—'}
      </td>
      {!lean && (
        <td className="num py-1.5 text-right text-[12px] text-ink-300">
          {p?.fillEstimate ? <SlippageBadge est={p.fillEstimate} /> : isMaker && p ? t('pairTicket.bits.rests') : '—'}
        </td>
      )}
      {!lean && (
        <td className="num py-1.5 text-right text-[12px] text-ink-50">
          {p?.fees ? (
            <>
              {sigGrouped(estFeeOf(p))} <span className="text-[10.5px] text-ink-400">{p.fees.quote}</span>
            </>
          ) : (
            '—'
          )}
        </td>
      )}
      {withLev && <td className="num py-1.5 text-right text-[12px] text-ink-50">{leverage ?? '—'}</td>}
      {after !== undefined && <td className="num py-1.5 text-right text-[12px] text-ink-50">{after}</td>}
    </tr>
  );
}

/** Each leg's fill price (with its slippage and fee unless `lean`), a row a leg. */
export function LegTable({ rows, lean = false }: { rows: LegRowInput[]; lean?: boolean }) {
  const { t } = useTranslation();
  const withAfter = rows.some((row) => row.after !== undefined);
  const withLev = rows.some((row) => row.leverage !== undefined);
  return (
    <table className="w-full text-xs">
      <thead>
        <tr className="text-[12px] font-normal text-ink-300">
          <th className="pb-1 text-left font-normal">{t('pairTicket.bits.colLeg')}</th>
          <th className="pb-1 text-right font-normal">{t('pairTicket.bits.colPrice')}</th>
          {!lean && <th className="pb-1 text-right font-normal">{t('pairTicket.bits.colSlip')}</th>}
          {!lean && <th className="pb-1 text-right font-normal">{t('pairTicket.preview.estFee')}</th>}
          {withLev && <th className="pb-1 text-right font-normal">{t('pairTicket.bits.leverage')}</th>}
          {withAfter && <th className="pb-1 text-right font-normal">{t('accounts.moveCash.after')}</th>}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <LegRow key={`${row.side}-${row.venue ?? row.p?.symbol ?? ''}`} {...row} withLev={withLev} lean={lean} />
        ))}
      </tbody>
    </table>
  );
}

export type PerpFund = {
  ok: boolean | null;
  required: number | null;
  gateRequired: number | null;
  available: number | null;
  /** Each leg's initial margin, by symbol. */
  legs?: Record<string, number> | null;
};

/**
 * The pair's result as a table, a column per leg and their total — the
 * margin it needs against what is free, what it costs (fee and slippage),
 * each leg's leverage — with the legs' prices, the spread and lot rounding
 * folded under it.
 */
export function PairEstimate({
  previews,
  isError,
  error,
  estimating,
  dataUpdatedAt,
  legLong,
  legShort,
  legLeverage,
  fund,
  twapOn = false,
  typedQty = null,
  parts,
}: {
  parts: CostParts | null;
  previews: PreviewResult[] | undefined;
  isError: boolean;
  error: unknown;
  estimating: boolean;
  dataUpdatedAt: number;
  legLong: PreviewResult | undefined;
  legShort: PreviewResult | undefined;
  legLeverage?: { long: string | null; short: string | null };
  fund: PerpFund;
  twapOn?: boolean;
  typedQty?: string | null;
}) {
  const { t } = useTranslation();
  const sharedQty = legLong?.qty || legShort?.qty || '';
  const rounded = typedQty !== null && Number(typedQty) !== Number(sharedQty);
  const showQty = sharedQty !== '' && (typedQty === null || rounded);
  const base = legLong ? parseSymbol(legLong.symbol).base : legShort ? parseSymbol(legShort.symbol).base : '';
  const binding = useMemo(() => {
    if (!legLong?.rule || !legShort?.rule) return null;
    const ll = Number(legLong.rule.lotSize);
    const ls = Number(legShort.rule.lotSize);
    if (!Number.isFinite(ll) || !Number.isFinite(ls)) return null;
    const leg = ll >= ls ? legLong : legShort;
    return { exchange: prettyVenue(parseSymbol(leg.symbol).exchange), lot: leg.rule!.lotSize };
  }, [legLong, legShort]);

  const refPx = legLong?.refPrice?.value ?? legShort?.refPrice?.value;
  const spreadBps =
    legLong?.fillEstimate && legShort?.fillEstimate && refPx
      ? bpsOf((legLong.fillEstimate.avgPrice - legShort.fillEstimate.avgPrice) / refPx)
      : null;

  const legs = [
    { side: 'LONG' as const, p: legLong },
    { side: 'SHORT' as const, p: legShort },
  ].filter((l): l is { side: 'LONG' | 'SHORT'; p: PreviewResult } => l.p !== undefined);
  if (!previews) {
    return (
      <div className="text-[11px]">
        <PreviewFallback isError={isError} error={error} />
      </div>
    );
  }
  return (
    <>
      <section aria-label={t('pairTicket.bits.summary')} className="flex flex-col gap-3">
        <ResultGrid
          dim={estimating}
          legs={legs.map((l) => ({ venue: parseSymbol(l.p.symbol).exchange, side: l.side }))}
          rows={[
            {
              label: t('pairTicket.result.marginRequired'),
              hover: t('pairTicket.bits.marginRequiredHint'),
              legs: legs.map((l) => usdCell(fund.required === null ? null : fund.legs?.[l.p.symbol])),
              total: usdCell(fund.required),
              strong: true,
              bad: fund.ok === false,
            },
            {
              label: t('pairTicket.result.available'),
              legs: [],
              total:
                fund.available !== null && fund.gateRequired ? (
                  <BeforeAfter
                    before={tileUsd(fund.available)}
                    after={tileUsd(fund.available - fund.gateRequired)}
                    tone={fund.available < fund.gateRequired ? 'text-guava' : 'text-ink-200'}
                  />
                ) : (
                  usdCell(fund.available)
                ),
              part: true,
            },
            ...costRows(t, parts, legs.map((l) => l.p.symbol)),
            {
              label: t('pairTicket.result.leverage'),
              legs: legs.map((l) => (l.side === 'LONG' ? legLeverage?.long : legLeverage?.short) ?? '—'),
              total: '',
            },
          ]}
        />
        {twapOn && <span className="text-[11px] text-ink-400">{t('pairTicket.result.wholeRun')}</span>}
        {fund.ok === false && fund.gateRequired !== null && (
          <NoticeLine tone="block">{t('pairTicket.result.shortMargin', { usd: tileUsd(fund.gateRequired) })}</NoticeLine>
        )}
        {!twapOn && <ThinBookNotice legs={[legLong, legShort]} />}
        <DetailsFold aside={<EstimateAge dataUpdatedAt={dataUpdatedAt} estimating={estimating} isError={isError} />}>
          <LegTable
            lean
            rows={[
              { side: 'LONG', p: legLong },
              { side: 'SHORT', p: legShort },
            ]}
          />
          {spreadBps !== null && (
            <EstimateRow
              label={
                <HoverCard label={t('pairTicket.bits.netSpread')} widthPx={240}>
                  {t('pairTicket.bits.netSpreadSub')}
                </HoverCard>
              }
              value={<span className={spreadBps <= 0 ? 'text-emerald-400' : 'text-rose-400'}>{spreadBps.toFixed(1)} bps</span>}
            />
          )}
          {showQty && (
            <EstimateRow
              label={t('pairTicket.bits.sharedQty')}
              sub={rounded && binding ? t('pairTicket.bits.lotBound', { venue: binding.exchange, lot: binding.lot }) : undefined}
              value={`${qtyGrouped(sharedQty)}${base ? ` ${base}` : ''}`}
            />
          )}
        </DetailsFold>
      </section>

      <ViolationList
        violations={dedupeByMessage([...(legLong?.violations ?? []), ...(legShort?.violations ?? [])])}
        warnings={[...new Set([...(legLong?.warnings ?? []), ...(legShort?.warnings ?? [])])]}
      />
    </>
  );
}

const SHARE_STOPS = [0, 25, 50, 75, 100];

/**
 * A 0–100% slider with checkpoint dots at each quarter, as the Boros app's
 * size slider has them. Clicking a dot snaps to it. `value` is whole percent.
 */
export function ShareSlider({
  value,
  onChange,
  label,
  title,
}: {
  value: number;
  onChange: (share: number) => void;
  label: string;
  title?: string;
}) {
  // Centre of the 14px thumb at p%: the travel is the width less one thumb.
  const at = (p: number) => `calc(7px + (100% - 14px) * ${p / 100})`;
  return (
    <div className="relative flex h-4 items-center" title={title}>
      <div className="absolute inset-x-[7px] h-1 rounded-full bg-ink-700" aria-hidden />
      <div className="absolute left-[7px] h-1 rounded-full bg-info" style={{ width: `calc((100% - 14px) * ${value / 100})` }} aria-hidden />
      {SHARE_STOPS.map((p) => (
        <button
          key={p}
          type="button"
          tabIndex={-1}
          aria-hidden
          className={`absolute z-[2] h-2 w-2 -translate-x-1/2 rounded-full border ${
            p <= value ? 'border-info bg-info' : 'border-ink-600 bg-ink-850'
          } ${p === value ? 'opacity-0' : ''}`}
          style={{ left: at(p) }}
          onClick={() => onChange(p)}
        />
      ))}
      <input
        type="range"
        className="share-range"
        min={0}
        max={100}
        step={1}
        value={value}
        aria-label={label}
        title={title}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </div>
  );
}
