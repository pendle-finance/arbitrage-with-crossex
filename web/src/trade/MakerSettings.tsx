import { useEffect, useState, type ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { useFees } from '../api/queries';
import type { MakerLegPreview, VenueFees } from '../api/types';
import { Chip } from '../components/Chip';
import { HoverCard } from '../components/HoverCard';
import { SegmentedToggle } from '../components/SegmentedToggle';
import { num, parseSymbol, sigGrouped } from '../lib/fmt';
import { parseSpan, spanText } from '../lib/span';
import { stripZeros } from '../lib/ticks';
import { FoldRow } from './FoldRow';

export type TakerAfter = { kind: '5m' | '10m' | 'never' | 'custom'; sec: number | null };

type Side = 'LONG' | 'SHORT';
type LegPick = 'a' | 'b';

const PRESET_SEC = { '5m': 300, '10m': 600 } as const;
const CUSTOM_MIN_SEC = 30;
const CUSTOM_MAX_SEC = 86_400;
export const REPEG_DEFAULT_BP = 5;
const REPEG_BP = [2, 5, 10] as const;
const MARKET_SLIPPAGE_PCT = [0.2, 0.5, 1, 2] as const;

export function takerAfterSec(v: TakerAfter): number | null {
  if (v.kind === 'never') return null;
  if (v.kind === 'custom') return v.sec;
  return PRESET_SEC[v.kind];
}

const pct = (p: number) => `${stripZeros(num(p, 2))}%`;

type FeeSide = 'maker' | 'taker';

function feeRateOf(rows: readonly VenueFees[] | undefined, symbol: string, side: FeeSide): number | null {
  const sym = symbol.toUpperCase();
  const row = rows?.find((r) => (r.exchangeType ?? '').toUpperCase() === parseSymbol(sym).exchange);
  if (!row) return null;
  const special = (row.specialFeeList ?? []).find((s) => s.symbol.toUpperCase() === sym);
  const rate = Number(side === 'maker' ? (special?.makerFeeRate ?? row.futureMakerFee) : (special?.takerFeeRate ?? row.futureTakerFee));
  return Number.isFinite(rate) ? rate : null;
}

function feeValues(rates: (number | null)[]): { bp: string; pct: string } | null {
  if (!rates.length || rates.some((r) => r === null)) return null;
  const known = rates as number[];
  const lo = Math.min(...known);
  const hi = Math.max(...known);
  const text = (scale: number, dp: number) => {
    const one = (r: number) => stripZeros(num(r * scale, dp));
    return lo === hi ? one(lo) : `${one(lo)}–${one(hi)}`;
  };
  return { bp: text(10_000, 2), pct: text(100, 4) };
}

const FEE_KEYS = {
  rests: { side: 'maker', rate: 'pairTicket.makerSettings.hoverRests', plain: 'pairTicket.makerSettings.hoverRestsPlain' },
  hedges: { side: 'taker', rate: 'pairTicket.makerSettings.hoverHedges', plain: 'pairTicket.makerSettings.hoverHedgesPlain' },
  taker: { side: 'taker', rate: 'pairTicket.makerSettings.takerHover', plain: 'pairTicket.makerSettings.takerHoverPlain' },
} as const;

function FeeLine({ kind, symbols }: { kind: keyof typeof FEE_KEYS; symbols: readonly string[] }) {
  const { t } = useTranslation();
  const rows = useFees().data;
  const keys = FEE_KEYS[kind];
  const values = feeValues(symbols.map((s) => feeRateOf(rows, s, keys.side)));
  return <>{values ? t(keys.rate, values) : t(keys.plain)}</>;
}

function SettingLabel({ label, children }: { label: string; children: ReactNode }) {
  return (
    <HoverCard label={<span className="text-[11.5px] text-ink-200">{label}</span>} widthPx={320}>
      <div className="flex flex-col gap-1.5 text-[11.5px] text-ink-200">{children}</div>
    </HoverCard>
  );
}

function sideKey(side: Side, upper: boolean): 'common.longUpper' | 'common.shortUpper' | 'common.long' | 'common.short' {
  if (upper) return side === 'LONG' ? 'common.longUpper' : 'common.shortUpper';
  return side === 'LONG' ? 'common.long' : 'common.short';
}

function CustomTakerBox({
  sec,
  capSec,
  onSec,
}: {
  sec: number | null;
  capSec: number | null;
  onSec: (sec: number | null) => void;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState(sec !== null ? spanText(sec) : '');
  useEffect(() => {
    if (sec !== null && parseSpan(text) !== sec) setText(spanText(sec));
  }, [sec]);
  const parsed = parseSpan(text);
  const inRange = parsed !== null && parsed >= CUSTOM_MIN_SEC && parsed <= CUSTOM_MAX_SEC;
  const overCap = parsed !== null && capSec !== null && parsed > capSec;
  const reads = parsed !== null && spanText(parsed) !== text.trim().toLowerCase() ? spanText(parsed) : null;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <input
          className={`input num min-w-0 flex-1 ${text !== '' && (!inRange || overCap) ? '!border-rose-500/60' : ''}`}
          aria-label={t('pairTicket.makerSettings.customAria')}
          placeholder={t('pairTicket.makerSettings.customRange')}
          value={text}
          onChange={(e) => {
            const next = e.target.value;
            const s = parseSpan(next);
            setText(next);
            onSec(s !== null && s >= CUSTOM_MIN_SEC && s <= CUSTOM_MAX_SEC && (capSec === null || s <= capSec) ? s : null);
          }}
        />
        {reads !== null && <span className="num shrink-0 text-[11px] text-ink-400">{t('pairTicket.makerSettings.customReads', { span: reads })}</span>}
      </div>
      {text !== '' && overCap && capSec !== null && (
        <span className="text-[11px] text-rose-300">{t('pairTicket.makerSettings.takerOver', { max: spanText(capSec) })}</span>
      )}
      {text !== '' && !inRange && !overCap && (
        <span className="text-[11px] text-rose-300">{t('pairTicket.makerSettings.customRange')}</span>
      )}
    </div>
  );
}

const SLIPPAGE_HINT = {
  order: 'accounts.closePair.twap.marketSlippageHint',
  firstLeg: 'accounts.closePair.twap.marketSlippageHintPair',
  makerLeg: 'accounts.closePair.twap.marketSlippageHintMaker',
} as const;

type MarketSlippage = {
  value: string;
  invalid: boolean;
  onChange: (v: string) => void;
  covers?: keyof typeof SLIPPAGE_HINT;
};

/** The worst a taker order may fill against the mid — the same cap on either way. */
function SlippageSetting({ value, invalid, onChange, covers = 'order' }: MarketSlippage) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-1.5">
      <SettingLabel label={t('accounts.closePair.twap.marketSlippage')}>
        <span>{t(SLIPPAGE_HINT[covers])}</span>
      </SettingLabel>
      <div className="flex items-center gap-1.5">
        <div className="min-w-0 flex-1">
          <SegmentedToggle<string>
            ariaLabel={t('accounts.closePair.twap.marketSlippage')}
            fill
            value={value.trim() === '' ? '' : String(Number(value))}
            onChange={onChange}
            options={MARKET_SLIPPAGE_PCT.map((p) => ({ value: String(p), label: pct(p) }))}
          />
        </div>
        <input
          className={`input num !h-8 !w-16 px-2 !text-[12px] ${invalid ? '!border-rose-500/60' : ''}`}
          inputMode="decimal"
          aria-label={t('trade.close.slipAria')}
          aria-invalid={invalid || undefined}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <span className="text-[11px] text-ink-400">%</span>
      </div>
      {invalid && <span className="text-[11px] text-rose-300">{t('trade.close.slipInvalid')}</span>}
    </div>
  );
}

/**
 * The order settings under the fill choice, one fold for either way: the
 * slippage cap (when the form has one), then — on the maker way — which leg
 * rests, when it turns taker, and how far it re-pegs.
 */
export function MakerSettings({
  legs,
  makerLeg,
  autoPick,
  saving,
  savingHint,
  onMakerLeg,
  takerAfter,
  onTakerAfter,
  takerCapSec: capSec,
  repegBehindBp,
  repegLocked,
  onRepeg,
  marketSlippage,
  closeSpread,
  market = false,
  symbols = [],
  price,
  pinnedPrice = null,
}: {
  /** The taker + taker way: only the slippage cap applies. */
  market?: boolean;
  price?: ReactNode;
  pinnedPrice?: string | null;
  legs: { name: string; side: Side }[] | null;
  symbols?: readonly string[];
  makerLeg: 'auto' | LegPick;
  autoPick: MakerLegPreview | null;
  saving?: number | null;
  savingHint?: string;
  onMakerLeg: (v: 'auto' | LegPick) => void;
  takerAfter: TakerAfter;
  onTakerAfter: (v: TakerAfter) => void;
  takerCapSec: number | null;
  repegBehindBp: number | null;
  repegLocked: boolean;
  onRepeg: (v: number | null) => void;
  marketSlippage?: MarketSlippage;
  closeSpread?: { value: string; invalid: boolean; onChange: (value: string) => void; coin: string; sliced: boolean };
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const picked: LegPick | null = makerLeg !== 'auto' ? makerLeg : autoPick?.auto ?? null;
  const pickedLeg = legs && picked ? legs[picked === 'a' ? 0 : 1] ?? null : null;
  const pickedSymbol = legs && picked ? symbols[picked === 'a' ? 0 : 1] : undefined;
  const takerSymbols = pickedSymbol !== undefined ? [pickedSymbol] : symbols;
  const autoWhy = autoPick ? t(autoPick.why === 'fees' ? 'pairTicket.makerSettings.autoFees' : 'pairTicket.makerSettings.autoBook') : undefined;
  const takerSec = takerAfterSec(takerAfter);
  const takerText =
    takerAfter.kind === 'never' ? t('pairTicket.makerSettings.takerNever') : takerSec !== null ? spanText(takerSec) : '—';
  const repegOnBp = !repegLocked ? repegBehindBp : null;
  const repegText = repegOnBp !== null ? pct(repegOnBp / 100) : t('pairTicket.makerSettings.repegOff');
  const summary = legs
    ? pinnedPrice
      ? t('pairTicket.makerSettings.foldValuePinned', { leg: pickedLeg?.name ?? t('pairTicket.makerSettings.auto'), price: pinnedPrice, taker: takerText })
      : t('pairTicket.makerSettings.foldValue', {
        leg: pickedLeg?.name ?? t('pairTicket.makerSettings.auto'),
        taker: takerText,
        repeg: repegText,
      })
    : t('pairTicket.makerSettings.foldValueSingle', { taker: takerText, repeg: repegText });
  const slipPct = marketSlippage ? (marketSlippage.invalid ? '—' : pct(Number(marketSlippage.value))) : null;
  const shown =
    market && slipPct !== null
      ? t('pairTicket.makerSettings.slipOnly', { pct: slipPct })
      : slipPct !== null
        ? `${summary} · ${t('pairTicket.makerSettings.slipValue', { pct: slipPct })}`
        : summary;
  const spreadSummary = closeSpread?.value.trim()
    ? t('accounts.closePair.twap.spreadSummary', { limit: closeSpread.invalid ? '—' : closeSpread.value, coin: closeSpread.coin }) + ' · '
    : '';
  const overText = capSec !== null ? t('pairTicket.makerSettings.takerOver', { max: spanText(capSec) }) : undefined;
  const presetOff = (sec: number) => capSec !== null && sec > capSec;

  return (
    <FoldRow label={t('pairTicket.makerSettings.title')} summary={spreadSummary + shown} open={open} onToggle={() => setOpen((v) => !v)}>
      {marketSlippage && <SlippageSetting {...marketSlippage} />}
      {closeSpread && (
        <div className="flex flex-col gap-1.5">
          <label className="flex items-center gap-2 text-[12px] text-ink-300">
            <span className="flex-1">{t('accounts.closePair.twap.maxCloseSpread')}</span>
            <input
              className={'input num !h-8 !w-28 px-2 !text-[12px] ' + (closeSpread.invalid ? '!border-rose-500/60' : '')}
              aria-label={t('accounts.closePair.twap.maxCloseSpread')}
              aria-invalid={closeSpread.invalid || undefined}
              inputMode="decimal"
              placeholder={t('accounts.closePair.twap.noLimit')}
              value={closeSpread.value}
              onChange={(e) => closeSpread.onChange(e.target.value)}
            />
            <span className="text-ink-400">USD / {closeSpread.coin}</span>
          </label>
          <span className="text-[11px] text-ink-400">{t(closeSpread.sliced ? 'accounts.closePair.twap.spreadHint' : 'accounts.closePair.twap.spreadHintOnce')}</span>
          {closeSpread.invalid && <span className="text-[11px] text-rose-300">{t('accounts.closePair.twap.spreadInvalid')}</span>}
        </div>
      )}
      {!market && legs && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-2">
            <SettingLabel label={t('pairTicket.makerSettings.makerLeg')}>
              {legs.map((leg, i) => {
                const rests = picked === (i === 0 ? 'a' : 'b');
                return (
                  <div key={i} className="flex items-center gap-2">
                    <Chip sm tone={leg.side === 'LONG' ? 'green' : 'red'} className="font-semibold">
                      {t(sideKey(leg.side, true))}
                    </Chip>
                    <span className="text-ink-50">{leg.name}</span>
                    {picked && (
                      <span className="text-ink-300">
                        <FeeLine kind={rests ? 'rests' : 'hedges'} symbols={symbols[i] !== undefined ? [symbols[i]] : []} />
                      </span>
                    )}
                  </div>
                );
              })}
              {makerLeg === 'auto' && autoWhy && <span className="text-ink-400">{autoWhy}</span>}
            </SettingLabel>
          </div>
          <SegmentedToggle<LegPick | ''>
            ariaLabel={t('pairTicket.makerSettings.makerLeg')}
            fill
            value={picked ?? ''}
            onChange={(v) => {
              if (v) onMakerLeg(v);
            }}
            options={legs.slice(0, 2).map((leg, i) => ({
              value: i === 0 ? 'a' : 'b',
              label: (
                <>
                  {leg.name}{' '}
                  <span className={leg.side === 'LONG' ? 'text-emerald-400' : 'text-rose-400'}>{t(sideKey(leg.side, false))}</span>
                </>
              ),
            }))}
          />
          <div className="flex items-center gap-2">
            {makerLeg === 'auto' ? (
              <Chip sm tone="info" title={autoWhy}>
                {t('pairTicket.makerSettings.auto')}
              </Chip>
            ) : (
              <button type="button" className="btn-link text-[11px]" onClick={() => onMakerLeg('auto')}>
                {t('pairTicket.makerSettings.reset')}
              </button>
            )}
            {saving != null && saving > 0 && (
              <span className="ml-auto text-[11px] text-ink-400" title={savingHint ?? t('pairTicket.makerSettings.savingHint')}>
                <Trans
                  i18nKey="pairTicket.makerSettings.saving"
                  values={{ amount: sigGrouped(saving) }}
                  components={{ g: <span className="num text-emerald-400" /> }}
                />
              </span>
            )}
          </div>
        </div>
      )}

      {!market && price}

      {!market && (
        <div className="flex flex-col gap-1.5">
          <SettingLabel label={t('pairTicket.makerSettings.takerAfter')}>
            <span>
              <FeeLine kind="taker" symbols={takerSymbols} />
            </span>
            <span className="text-ink-400">{t('pairTicket.makerSettings.takerNeverHover')}</span>
          </SettingLabel>
          <SegmentedToggle<TakerAfter['kind']>
            ariaLabel={t('pairTicket.makerSettings.takerAfter')}
            fill
            value={takerAfter.kind}
            onChange={(kind) =>
              onTakerAfter(
                kind === 'custom'
                  ? { kind, sec: takerAfter.kind === 'custom' ? takerAfter.sec : null }
                  : { kind, sec: kind === 'never' ? null : PRESET_SEC[kind] },
              )
            }
            options={[
              { value: '5m', label: t('pairTicket.makerSettings.takerChoice.m5'), disabled: presetOff(PRESET_SEC['5m']), title: presetOff(PRESET_SEC['5m']) ? overText : undefined },
              { value: '10m', label: t('pairTicket.makerSettings.takerChoice.m10'), disabled: presetOff(PRESET_SEC['10m']), title: presetOff(PRESET_SEC['10m']) ? overText : undefined },
              { value: 'never', label: t('pairTicket.makerSettings.takerChoice.never') },
              { value: 'custom', label: t('pairTicket.makerSettings.takerChoice.custom') },
            ]}
          />
          {takerAfter.kind === 'custom' && (
            <CustomTakerBox sec={takerAfter.sec} capSec={capSec} onSec={(sec) => onTakerAfter({ kind: 'custom', sec })} />
          )}
        </div>
      )}

      {!market && (
        <div className="flex flex-col gap-1.5">
          <SettingLabel label={t('pairTicket.makerSettings.repeg')}>
            <span>{t('pairTicket.makerSettings.repegHover')}</span>
            {repegLocked && <span className="text-ink-400">{t('pairTicket.limitPrice.typedHint')}</span>}
          </SettingLabel>
          <SegmentedToggle<string>
            ariaLabel={t('pairTicket.makerSettings.repeg')}
            fill
            value={repegOnBp !== null ? String(repegOnBp) : 'off'}
            onChange={(v) => {
              if (!repegLocked) onRepeg(v === 'off' ? null : Number(v));
            }}
            options={[
              ...REPEG_BP.map((bp) => ({
                value: String(bp),
                label: pct(bp / 100),
                disabled: repegLocked,
                title: repegLocked ? t('pairTicket.limitPrice.typedHint') : undefined,
              })),
              { value: 'off', label: t('pairTicket.makerSettings.repegChoiceOff') },
            ]}
          />
        </div>
      )}
    </FoldRow>
  );
}
