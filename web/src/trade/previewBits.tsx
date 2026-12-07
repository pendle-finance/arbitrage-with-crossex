/** Shared render helpers for preview estimates (ticket, pair, basket, review). */
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type {
  ActionInput,
  CrossexPosition,
  FeeEstimate,
  FillEstimate,
  PreviewResult,
  Violation,
} from '../api/types';
import { Chip } from '../components/Chip';
import { SideChip } from '../components/VenueChip';
import { SignedNumber } from '../components/SignedNumber';
import { bps, fmtUsd, qtyGrouped, sigGrouped } from '../lib/fmt';
import { t } from '../i18n';
import { localizeServerText } from '../i18n/serverMessages';

/** Slippage severity coloring: green < 0.05%, amber < 0.3%, red above. */
export function slippageClass(pct: number): string {
  const a = Math.abs(pct);
  return a < 0.05 ? 'text-emerald-400' : a < 0.3 ? 'text-amber-400' : 'text-rose-400';
}

/** Colored slippage % with the estimate provenance in a tooltip. */
export function SlippageBadge({ est }: { est: FillEstimate }) {
  return (
    <span title={`${est.source} · ${est.confidence}`} className={`num ${slippageClass(est.slippagePct)}`}>
      {est.slippagePct >= 0 ? '+' : ''}
      {est.slippagePct.toFixed(3)}%
    </span>
  );
}

/** "0.049 USDT (taker, 5.0 bps)" · "0.02 USDT (maker-only, 2.0 bps)" · maker–taker range. */
export function feeText(fees: FeeEstimate | undefined): string {
  if (!fees) return '—';
  const { est, quote } = fees;
  if (est.maker !== undefined && est.taker !== undefined) {
    return t('pairTicket.fee.rangeText', { maker: sigGrouped(est.maker), taker: sigGrouped(est.taker), quote });
  }
  if (est.taker !== undefined) return t('pairTicket.fee.takerText', { amount: sigGrouped(est.taker), quote, rate: bps(fees.takerRate) });
  if (est.maker !== undefined) return t('pairTicket.fee.makerText', { amount: sigGrouped(est.maker), quote, rate: bps(fees.makerRate) });
  return '—';
}

/** "taker · 5.0 bps" / "maker-only · 2.0 bps" / "maker–taker" — the fee
 * row's qualification, beside a bare amount (see feeAmount). */
export function feeKind(fees: FeeEstimate | undefined): string {
  if (!fees) return '';
  const { est } = fees;
  if (est.maker !== undefined && est.taker !== undefined) return t('pairTicket.fee.rangeKind');
  if (est.taker !== undefined) return t('pairTicket.fee.takerKind', { rate: bps(fees.takerRate) });
  if (est.maker !== undefined) return t('pairTicket.fee.makerKind', { rate: bps(fees.makerRate) });
  return '';
}

/** The fee amount alone ("0.0488 USDT", or a maker–taker range). */
export function feeAmount(fees: FeeEstimate | undefined): string {
  if (!fees) return '—';
  const { est, quote } = fees;
  if (est.maker !== undefined && est.taker !== undefined) return `${sigGrouped(est.maker)}–${sigGrouped(est.taker)} ${quote}`;
  if (est.taker !== undefined) return `${sigGrouped(est.taker)} ${quote}`;
  if (est.maker !== undefined) return `${sigGrouped(est.maker)} ${quote}`;
  return '—';
}

/** Single number used for fee totals (taker when crossing, maker otherwise). */
export function estFeeOf(p: PreviewResult): number {
  return p.fees?.est.taker ?? p.fees?.est.maker ?? 0;
}

export function legNotional(p: PreviewResult): number | null {
  const mid = p.fillEstimate?.midPrice;
  const q = Number(p.qty);
  return mid && Number.isFinite(q) ? q * mid : (p.estNotional ?? null);
}

/** One leg's share of a way's cost. */
export type CostLeg = { symbol: string; fee: number; slip: number };

export type CostParts = { fee: number; slip: number; legs: CostLeg[] };

/**
 * Each way's cost split into fees and slippage (book impact), in total and
 * per leg: the maker way rests one leg at the maker fee and hedges the other
 * at the taker fee plus its impact (sliced when TWAP is on); the market way
 * takes both.
 */
export function pairModeParts(
  previews: readonly (PreviewResult | undefined)[] | undefined,
  makerIdx: number | null,
  slicedLegs: readonly number[] | null = null,
): { maker: CostParts | null; market: CostParts | null } {
  const legs = (previews ?? []).map((p) => {
    const n = p?.fees ? legNotional(p) : null;
    const impact = p?.fillEstimate ? (Math.max(0, p.fillEstimate.slippagePct) / 100) * (n ?? 0) : 0;
    return p?.fees && n !== null ? { symbol: p.symbol, n, fees: p.fees, impact } : null;
  });
  const [a, b] = legs;
  if (legs.length !== 2 || !a || !b) return { maker: null, market: null };
  const asMaker = (l: typeof a) => l.fees.est.maker ?? l.n * l.fees.makerRate;
  const takerFee = (l: typeof a) => l.fees.est.taker ?? l.n * l.fees.takerRate;
  const sliced = slicedLegs?.length === 2 ? slicedLegs : null;
  const of = (ab: [CostLeg, CostLeg]): CostParts => ({ fee: ab[0].fee + ab[1].fee, slip: ab[0].slip + ab[1].slip, legs: ab });
  const taking = (l: typeof a, slip: number): CostLeg => ({ symbol: l.symbol, fee: takerFee(l), slip });
  const resting = (l: typeof a): CostLeg => ({ symbol: l.symbol, fee: asMaker(l), slip: 0 });
  const restOn = (mi: number): CostParts =>
    of(mi === 0 ? [resting(a), taking(b, sliced ? sliced[1]! : b.impact)] : [taking(a, sliced ? sliced[0]! : a.impact), resting(b)]);
  const total = (c: CostParts) => c.fee + c.slip;
  const maker = makerIdx === 0 || makerIdx === 1 ? restOn(makerIdx) : [restOn(0), restOn(1)].reduce((x, y) => (total(y) < total(x) ? y : x));
  return { maker, market: of([taking(a, a.impact), taking(b, b.impact)]) };
}

/**
 * What TWAP changes on the maker way: only the hedge leg crosses the book,
 * so its impact at once against summed over the slices. (The book's own
 * figure counts both legs, which a resting leg never pays.)
 */
export function makerTwapImpact(
  previews: readonly (PreviewResult | undefined)[] | undefined,
  makerIdx: number | null,
  slicedLegs: readonly number[] | null | undefined,
): { whole: number; sliced: number } | null {
  if (!slicedLegs) return null;
  const whole = pairModeParts(previews, makerIdx).maker;
  const sliced = pairModeParts(previews, makerIdx, slicedLegs).maker;
  return whole && sliced ? { whole: whole.slip, sliced: sliced.slip } : null;
}

export function pairModeFees(
  previews: readonly (PreviewResult | undefined)[] | undefined,
  makerIdx: number | null,
  slicedLegs: readonly number[] | null = null,
): { maker: number | null; market: number | null } {
  const parts = pairModeParts(previews, makerIdx, slicedLegs);
  const sum = (c: CostParts | null) => (c === null ? null : c.fee + c.slip);
  return { maker: sum(parts.maker), market: sum(parts.market) };
}

/** Violations (red, blocking) + warnings (dim) as a compact list. */
export function ViolationList({ violations, warnings }: { violations: Pick<Violation, 'message'>[]; warnings?: string[] }) {
  if (!violations.length && !(warnings ?? []).length) return null;
  return (
    <ul className="flex flex-col gap-0.5 text-[11px]">
      {violations.map((v, i) => (
        <li key={`v-${i}`} className="text-rose-400">
          <X size={12} aria-hidden className="inline" /> {localizeServerText(v.message)}
        </li>
      ))}
      {(warnings ?? []).map((w, i) => (
        <li key={`w-${i}`} className="text-ink-500">
          {localizeServerText(w)}
        </li>
      ))}
    </ul>
  );
}

/** Preview-box tail while no preview is available: error text or "previewing…". */
export function PreviewFallback({ isError, error }: { isError: boolean; error: unknown }) {
  const { t } = useTranslation();
  return isError ? (
    <span className="text-rose-400">{t('pairTicket.preview.failed', { message: (error as Error).message })}</span>
  ) : (
    <span className="text-ink-500">{t('common.refreshing')}</span>
  );
}

/** BUY (green) / SELL (red) / CLOSE (amber) action chip, with ⛓ for pair legs. */
export function ActionKindChip({ input }: { input: ActionInput }) {
  const { t } = useTranslation();
  return (
    <span className="inline-flex items-center gap-1">
      {input.kind === 'close-position' ? <Chip sm tone="amber">{t('pairTicket.preview.closeUpper')}</Chip> : <SideChip side={input.side} />}
      {input.pairGroupId && (
        <span title={t('pairTicket.preview.pairLinkedHint')} className="text-[10px] text-cyan-400">
          ⛓
        </span>
      )}
    </span>
  );
}

/**
 * Estimated margin the basket will consume: Σ estNotional / leverage over the OPEN
 * legs only — reduce-only (close) legs FREE margin, so counting them would make an
 * underwater account (the one that most needs to close) look margin-blocked.
 * leverage = the action's requested leverage, else the symbol's CURRENT position
 * leverage, else 1x (worst case). `confident` is false when any counted leg had to
 * fall back to 1x (no requested and no live position leverage) — the number is still
 * shown, but blocking on it would risk a false block, so callers must not gate on it.
 *
 * CALLER CONTRACT: excluding closes from the SUM is not the same as exempting them from
 * a comparison. An all-close basket returns 0, and `availableMargin` can be NEGATIVE, so
 * any gate must also require `required > 0` — otherwise 0 > -3870 blocks the close.
 */
/**
 * Mirrors of the server preflight's constants (src/core/preflight.ts:
 * PREFLIGHT_MARGIN_BUFFER, TAKER_FEE_RESERVE). The gate below has to refuse
 * exactly what the server refuses, or the hold completes and the POST 400s
 * with a number ~7% above the one the ticket printed. Keep in step.
 */
export const PREFLIGHT_MARGIN_BUFFER = 1.05;
export const TAKER_FEE_RESERVE = 0.001;

export function estimateMargin(
  previews: PreviewResult[],
  positions: CrossexPosition[] | undefined,
  positionMode?: string,
): { required: number; gateRequired: number; confident: boolean; legs: Record<string, number> } {
  const canNet = isOneWayMode(positionMode);
  let required = 0;
  const legs: Record<string, number> = {};
  let notionalSum = 0;
  // Positions unknown while netting is live: an unwind is indistinguishable from an open
  // and would false-block. `[]` is an answer, `undefined` is not. Not-confident fails open.
  let confident = !(canNet && positions === undefined);
  for (const p of previews) {
    legs[p.symbol] = 0;
    if (p.reduceOnly) continue; // a close consumes no margin
    if (!(p.estNotional > 0)) {
      confident = false;
      continue;
    }
    // Case-normalized like every other position lookup here (core/actions.ts, create.ts).
    const pos = positions?.find((x) => (x.symbol ?? '').toUpperCase() === p.symbol.toUpperCase());
    const notional = p.estNotional * (canNet ? 1 - offsetFraction(p, pos) : 1);
    if (!(notional > 0)) continue; // fully offsetting — opens no new exposure
    const posLev = Number(pos?.leverage);
    const known = p.leverage?.requested || (Number.isFinite(posLev) && posLev > 0 ? posLev : 0);
    if (!known) confident = false; // fell back to 1x worst case
    legs[p.symbol] = notional / (known || 1);
    required += legs[p.symbol]!;
    notionalSum += notional;
  }
  // `required` is the honest IM figure the ticket prints; `gateRequired` is
  // what the server preflight will actually demand (buffer + fee reserve).
  return { required, gateRequired: required * PREFLIGHT_MARGIN_BUFFER + notionalSum * TAKER_FEE_RESERVE, confident, legs };
}

/** One-way (netting) mode? In hedge mode a BUY against a short opens a SEPARATE long at
 * full IM. Anything unrecognised answers NO and charges in full. Mirrors core/preflight.ts. */
function isOneWayMode(mode: string | undefined): boolean {
  const m = (mode ?? '').toUpperCase();
  return m === 'SINGLE' || m === 'ONE_WAY' || m === 'ONEWAY';
}

/** Fraction of an OPEN leg that only nets down an opposite position (1 = fully
 * offsetting). A BUY against a short releases IM rather than locking it, so only the
 * excess past flat opens. Unknown/aligned ⇒ 0 (charge in full). One-way mode only. */
function offsetFraction(p: PreviewResult, pos: CrossexPosition | undefined): number {
  const posQty = Number(pos?.positionQty);
  const qty = Number(p.qty);
  if (!Number.isFinite(posQty) || posQty === 0 || !Number.isFinite(qty) || qty <= 0) return 0;
  const opposes = p.side === 'BUY' ? posQty < 0 : posQty > 0;
  if (!opposes) return 0;
  return Math.min(qty, Math.abs(posQty)) / qty;
}

/**
 * What a close is about to do, rendered IN the form rather than on hover.
 *
 * A close dialog that hides its own numbers behind a hover card asks the user
 * to commit before they can read the price, the fee and the PnL they are
 * realising — and on touch there is no hover at all. `ClosePopover` already
 * inlined this for a single leg; this is the same panel, for any number of
 * legs, so the pair and Boros forms cannot drift from it.
 *
 * One row per leg: side and size, the marketable-limit price, the PnL that
 * becomes real, and the estimated fee. Violations and warnings ride underneath
 * because they are about the basket, not any one leg.
 */
export function ClosePreviewPanel({
  previews,
  estimating,
  isError,
  error,
  labelFor,
  realizedFor,
  hedgeAtMarket,
  note,
}: {
  previews: PreviewResult[] | undefined;
  estimating: boolean;
  isError: boolean;
  error: unknown;
  /** How to name a leg — the venue and market, in the caller's own words. */
  labelFor: (p: PreviewResult, i: number) => string;
  /** PnL this leg realises, when the caller can compute it. */
  realizedFor?: (p: PreviewResult, i: number) => number | null;
  note?: string;
  /**
   * A two-leg close: only the FIRST leg carries the limit band; every leg
   * after it is sent as a plain market IOC (see decide.ts). Its row says
   * so instead of printing a limit price the order will never carry.
   */
  hedgeAtMarket?: boolean;
}) {
  const { t } = useTranslation();
  if (!previews || previews.length === 0) {
    return (
      <div className="rounded-lg border border-ink-800 bg-ink-950/60 px-3 py-2.5 text-[11px]">
        <PreviewFallback isError={isError} error={error} />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-ink-800 bg-ink-950/60 px-3 py-2.5 text-[11px]">
      {estimating && <span className="text-amber-400">{t('common.refreshing')}</span>}
      {previews.map((p, i) => {
        const realized = realizedFor?.(p, i) ?? null;
        return (
          <div key={`${p.symbol ?? i}`} className="flex flex-col gap-0.5">
            <span className="flex items-center gap-1.5 text-ink-300">
              <SideChip side={p.side} />
              <span className="text-ink-200">{labelFor(p, i)}</span>
              <span className="num ml-auto text-ink-100">{p.qty ? qtyGrouped(p.qty) : '—'}</span>
            </span>
            {hedgeAtMarket && i > 0 ? (
              <span className="flex justify-between text-ink-400">
                <span title={t('pairTicket.preview.marketIocHint')}>{t('pairTicket.preview.order')}</span>
                <span className="text-ink-100">{t('pairTicket.preview.marketIoc')}</span>
              </span>
            ) : (
              <span className="flex justify-between text-ink-400">
                <span title={t('trade.close.limitPxTitle')}>{t('pairTicket.preview.limitPx')}</span>
                <span className="num text-ink-100">{p.price ? sigGrouped(p.price) : '—'}</span>
              </span>
            )}
            {p.fillEstimate && (
              <span className="flex items-center justify-between text-ink-400">
                <span>{t('pairTicket.preview.slippage')}</span>
                <SlippageBadge est={p.fillEstimate} />
              </span>
            )}
            {realized !== null && (
              <span className="flex justify-between text-ink-400">
                <span>{t('pairTicket.preview.pnlRealised')}</span>
                <SignedNumber value={realized} format={(n) => fmtUsd(n)} />
              </span>
            )}
            <span className="flex justify-between text-ink-400">
              <span>{t('pairTicket.preview.estFee')}</span>
              <span className="text-ink-200">{feeText(p.fees)}</span>
            </span>
          </div>
        );
      })}
      {note && hedgeAtMarket ? (
        <span className="text-ink-500" title={note}>
          {t('pairTicket.preview.reduceOnly')} ⓘ <span className="text-ink-500">{t('pairTicket.preview.hedgeAtMarketNote')}</span>
        </span>
      ) : (
        note && <span className="cursor-help text-ink-500" title={note}>{t('pairTicket.preview.reduceOnly')} ⓘ</span>
      )}
      <ViolationList
        violations={previews.flatMap((p) => p.violations ?? [])}
        warnings={previews.flatMap((p) => p.warnings ?? [])}
      />
    </div>
  );
}
