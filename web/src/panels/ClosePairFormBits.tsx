import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { PreviewResult } from '../api/types';
import { SignedNumber } from '../components/SignedNumber';
import { AmountPresets } from '../components/AmountPresets';
import { fieldValue, fmtDateLocal, fmtUsd, prettyVenue, qtyGrouped } from '../lib/fmt';
import { decimalsOf, stripZeros } from '../lib/ticks';
import { costRows, DetailsFold, LegTable, ResultGrid, ThinBookNotice, tileUsd, usdCell } from '../trade/PairTicketBits';
import { type CostParts, PreviewFallback } from '../trade/previewBits';
import { FieldLabel } from '../trade/SymbolCombobox';

const UNKNOWN_LOT_DECIMALS = 8;

const CLOSE_SHARES = ['25', '50', '75', '100'] as const;

type CloseShare = (typeof CLOSE_SHARES)[number];

const shareText = (max: number, share: number) => fieldValue((max * share) / 100);

export function CloseSizePresets({
  label,
  inputLabel,
  coin,
  max,
  value,
  invalid,
  onChange,
  children,
}: {
  label: string;
  inputLabel: string;
  coin: string;
  max: number;
  value: string;
  invalid: boolean;
  onChange: (text: string) => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const typed = Number(value);
  const typedOk = value.trim() !== '' && Number.isFinite(typed);
  const lit: CloseShare | null = typedOk ? (CLOSE_SHARES.find((share) => Number(shareText(max, Number(share))) === typed) ?? null) : null;
  const pct = typedOk && !invalid && max > 0 ? Math.round((typed / max) * 100) : null;
  return (
    <div className="flex flex-col gap-1.5">
      <FieldLabel>{label}</FieldLabel>
      <AmountPresets<CloseShare>
        value={value}
        onChange={onChange}
        inputLabel={inputLabel}
        suffix={pct === null ? coin : t('accounts.deleverTab.sizeSuffix', { coin, pct })}
        bad={invalid}
        boxClassName="w-48"
        presetsLabel={t('assetCard.roll.shareShortcuts')}
        preset={lit}
        onPreset={(share) => onChange(shareText(max, Number(share)))}
        presets={CLOSE_SHARES.map((share) => ({ value: share, label: `${share}%` }))}
        custom={{
          label: t('accounts.deleverTab.custom'),
          unit: '%',
          inputLabel: t('accounts.deleverTab.customPctAria'),
          max: 100,
          onApply: (share) => onChange(shareText(max, share)),
        }}
      />
      {children}
    </div>
  );
}

function decimalText(units: bigint, decimals: number): string {
  if (decimals === 0) return String(units);
  const scale = 10n ** BigInt(decimals);
  return stripZeros(`${units / scale}.${(units % scale).toString().padStart(decimals, '0')}`);
}

export function matchedCloseOf(
  legQtys: number[],
  typedQty: number | null,
  lots: Array<string | undefined>,
): { qty: string; whole: boolean[]; rests: string[] } {
  const known = lots.every((lot) => lot !== undefined && Number(lot) > 0);
  const decimals = known ? Math.max(...lots.map((lot) => decimalsOf(lot as string))) : UNKNOWN_LOT_DECIMALS;
  const scale = 10 ** decimals;
  const lotUnits = known
    ? lots.reduce((most, lot) => {
        const units = BigInt(Math.round(Number(lot) * scale));
        return units > most ? units : most;
      }, 1n)
    : 1n;
  const held = legQtys.map((qty) => BigInt(Math.round(qty * scale)));
  const least = held.reduce((min, units) => (units < min ? units : min));
  const cap = typedQty === null ? least : BigInt(Math.floor(typedQty * scale + 1e-6));
  const target = cap < least ? cap : least;
  const floored = (target / lotUnits) * lotUnits;
  const matched = floored > 0n ? floored : target;
  return {
    qty: decimalText(matched, decimals),
    whole: held.map((units) => units === matched),
    rests: held.map((units) => decimalText(units - matched, decimals)),
  };
}

export type CloseCostRow = {
  symbol: string;
  venue: string;
  side: 'LONG' | 'SHORT';
  p: PreviewResult | undefined;
  rests: boolean;
  size: { before: number; after: number } | null;
  leverage: number | null;
  /** The initial margin this leg's close frees. */
  marginFreed: number | null;
};

export type ClosePairLegPnl = { symbol: string; venue: string; side: 'LONG' | 'SHORT'; pnl: number | null; earlier: number | null };

/**
 * The close's result as a table, a column per leg and their total — what it
 * nets, what it costs (fee and slippage), the margin it frees, the legs'
 * leverage — with the legs' prices and sizes after folded under it.
 */
export function ClosePairCost({
  previews,
  isError,
  error,
  twapOn,
  rows,
  coin,
  parts,
  legPnl,
  booked,
}: {
  previews: PreviewResult[] | undefined;
  isError: boolean;
  error: unknown;
  twapOn: boolean;
  rows: CloseCostRow[];
  coin: string;
  parts: CostParts | null;
  legPnl: ClosePairLegPnl[];
  booked: { sinceSec: number; shared: boolean } | null;
}) {
  const { t } = useTranslation();
  const beforeAfter = (size: { before: number; after: number }) => `${qtyGrouped(size.before)} → ${qtyGrouped(size.after)} ${coin}`;
  const symbols = rows.map((r) => r.symbol);
  const costOf = (symbol: string) => {
    const l = parts?.legs.find((x) => x.symbol.toUpperCase() === symbol.toUpperCase());
    return l ? l.fee + l.slip : null;
  };
  const priceOf = (symbol: string) => {
    const l = legPnl.find((x) => x.symbol === symbol);
    return l && l.pnl !== null ? l.pnl + (l.earlier ?? 0) : null;
  };
  const netOf = (symbol: string) => {
    const price = priceOf(symbol);
    const cost = costOf(symbol);
    return price !== null && cost !== null ? price - cost : null;
  };
  const priced = legPnl.filter((l) => l.pnl !== null);
  const price = priced.length > 0 ? priced.reduce((s, l) => s + (l.pnl ?? 0) + (l.earlier ?? 0), 0) : null;
  const net = price !== null && parts !== null ? price - parts.fee - parts.slip : null;
  const signed = (n: number | null) => (n === null ? '—' : <SignedNumber value={n} format={tileUsd} plus />);
  const freed = rows.every((r) => r.marginFreed !== null) ? rows.reduce((s, r) => s + (r.marginFreed ?? 0), 0) : null;
  return (
    <section aria-label={t('pairTicket.bits.summary')} className="flex flex-col gap-3">
      <ResultGrid
        legs={rows.map((r) => ({ venue: r.venue, side: r.side }))}
        rows={[
          {
            label: t('pairTicket.result.estPnl'),
            hover: <PnlBreakdown legPnl={legPnl} booked={booked} />,
            legs: symbols.map((s) => signed(netOf(s))),
            total: signed(net),
            strong: true,
          },
          ...costRows(t, parts, symbols),
          { label: t('pairTicket.result.marginFreed'), legs: rows.map((r) => usdCell(r.marginFreed)), total: usdCell(freed) },
          { label: t('pairTicket.result.leverage'), legs: rows.map((r) => (r.leverage === null ? '—' : `${r.leverage}x`)), total: '' },
        ]}
      />
      {twapOn && <span className="text-[11px] text-ink-400">{t('pairTicket.result.wholeRun')}</span>}
      {!(previews && previews.length > 0) && (
        <div className="text-[11px]">
          <PreviewFallback isError={isError} error={error} />
        </div>
      )}
      {!twapOn && <ThinBookNotice legs={rows.map((r) => r.p)} />}
      <DetailsFold>
        <LegTable
          lean
          rows={rows.map((r) => ({ side: r.side, p: r.p, rests: r.rests, venue: r.venue, after: r.size ? beforeAfter(r.size) : '—' }))}
        />
      </DetailsFold>
    </section>
  );
}

/** Each leg's price PnL, and what was booked on it earlier, behind the PnL tile. */
function PnlBreakdown({ legPnl, booked }: { legPnl: ClosePairLegPnl[]; booked: { sinceSec: number; shared: boolean } | null }) {
  const { t } = useTranslation();
  const earlierLabel = t(booked?.shared ? 'accounts.closePair.bookedBeforePerp' : 'accounts.closePair.bookedBefore');
  return (
    <span className="flex flex-col gap-1">
      <span>
        {booked !== null ? t('accounts.closePair.priceBookedSince', { date: fmtDateLocal(booked.sinceSec) }) : t('pairTicket.result.estPnlHover')}
      </span>
      {legPnl.map((l) => (
        <span key={`${l.venue}-${l.side}`} className="flex flex-col gap-1">
          <span className="flex justify-between gap-4">
            <span>{`${prettyVenue(l.venue)} ${t(l.side === 'LONG' ? 'common.longUpper' : 'common.shortUpper')}`}</span>
            <span className="num">{l.pnl !== null ? <SignedNumber value={l.pnl} format={(n) => fmtUsd(n)} /> : '—'}</span>
          </span>
          {l.earlier !== null && Math.abs(l.earlier) >= 0.005 && (
            <span className="flex justify-between gap-4 pl-3 text-ink-400">
              <span>{earlierLabel}</span>
              <span className="num">
                <SignedNumber value={l.earlier} format={(n) => fmtUsd(n)} />
              </span>
            </span>
          )}
        </span>
      ))}
    </span>
  );
}
