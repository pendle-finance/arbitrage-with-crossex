import { ArrowRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { PriceImpactPreview, TwapDefault, TwapPlanPreview, TwapPlanView, TwapRefusalView } from '../api/types';
import { HoverCard } from '../components/HoverCard';
import { Switch } from '../components/Switch';
import { localizeServerText } from '../i18n/serverMessages';
import { fmtPct, fmtUsd, qtyGrouped } from '../lib/fmt';
import { parseSpan, spanText } from '../lib/span';
import { sectionHeadClass } from './FoldRow';
import type { ExecMode } from './PairTicketBits';
import { ViolationList } from './previewBits';

import type { TwapInput } from '../api/types';

export type { TwapInput };

type Box = 'durationSec' | 'slices';

const BOX_OF_FIELD: Record<TwapRefusalView['field'], Box> = {
  duration: 'durationSec',
  interval: 'slices',
  sliceSize: 'slices',
};

const EMPTY_PLAN: TwapPlanView = { slices: 0, sliceQty: '0', lastQty: '0', intervalSec: 0, durationSec: 0, takerAfterSec: 0 };

export function twapControlOf(
  on: boolean,
  plan: TwapPlanView | null,
  blocked: boolean,
): { plan: TwapPlanView; blocked: boolean } | null {
  if (!on) return null;
  return { plan: plan ?? EMPTY_PLAN, blocked: blocked || plan === null };
}

function lotDigits(lot: string | undefined): number | null {
  if (!lot || !/^\d*\.?\d+$/.test(lot)) return null;
  return (lot.split('.')[1] ?? '').replace(/0+$/, '').length;
}

function atLot(text: string, coin: string, lot: string | undefined): string {
  const digits = lotDigits(lot);
  if (digits === null || !coin) return text;
  const pattern = new RegExp(`(\\d[\\d,]*)(\\.\\d+)? ${coin}\\b`, 'g');
  return text.replace(pattern, (_, whole: string, frac: string | undefined) => {
    const kept = (frac ?? '').slice(1, 1 + digits).replace(/0+$/, '');
    const grouped = Number(whole.replace(/,/g, '')).toLocaleString('en-US', { maximumFractionDigits: 0 });
    return `${grouped}${kept ? `.${kept}` : ''} ${coin}`;
  });
}

const MIN_INTERVAL_SEC = 60;

const DEFAULT_INPUT: TwapInput = { durationSec: 3_600, slices: 12 };

function slicesAt(durationSec: number, intervalSec: number): number {
  return intervalSec > 0 ? Math.max(1, Math.floor(durationSec / intervalSec)) : 1;
}

function parseCount(raw: string): number | null {
  const text = raw.trim();
  return /^\d+$/.test(text) && Number(text) > 0 ? Number(text) : null;
}

function isParsed(box: Box, raw: string): boolean {
  return (box === 'slices' ? parseCount(raw) : parseSpan(raw)) !== null;
}

function typedEntry(box: Box, raw: string): TwapInput | null {
  if (box === 'slices') {
    const count = parseCount(raw);
    return count === null ? null : { slices: count };
  }
  const sec = parseSpan(raw);
  return sec === null ? null : { durationSec: sec };
}

function patchOf(input: TwapInput, patch: TwapInput): TwapInput {
  const durationSec = patch.durationSec ?? input.durationSec;
  const slices =
    patch.slices ??
    (patch.intervalSec !== undefined && durationSec !== undefined ? slicesAt(durationSec, patch.intervalSec) : input.slices);
  return { durationSec, slices };
}

function isComplete(input: TwapInput): boolean {
  return input.durationSec !== undefined && input.slices !== undefined;
}

type Suggested = { on: boolean; input: TwapInput };

export interface TwapInputState {
  on: boolean;
  setOn: (on: boolean) => void;
  input: TwapInput;
  setInput: (input: TwapInput) => void;
  startBlocked: boolean;
  blockedBy: (preview: TwapPlanPreview | null | undefined) => boolean;
  suggest: (suggested: Suggested | null) => void;
  decided: boolean;
}

export function useTwapInput(): TwapInputState {
  const [picked, setOn] = useState<boolean | null>(null);
  const [typed, setTyped] = useState<TwapInput | null>(null);
  const [suggested, suggest] = useState<Suggested | null>(null);
  const on = picked ?? suggested?.on ?? false;
  const input = typed ?? suggested?.input ?? DEFAULT_INPUT;
  const setInput = (next: TwapInput) => {
    setTyped(next);
    setOn((current) => current ?? true);
  };
  const startBlocked = on && !isComplete(input);
  const blockedBy = (preview: TwapPlanPreview | null | undefined): boolean =>
    on && (startBlocked || !preview?.plan || preview.refusal !== null);
  return { on, setOn, input, setInput, startBlocked, blockedBy, suggest, decided: picked !== null };
}

export function useTwapDefault(twap: TwapInputState, value: TwapDefault | null | undefined, exec: ExecMode, landed = false): boolean {
  const none = value === null;
  const on = value?.on;
  const span = value?.[exec];
  const durationSec = span?.durationSec;
  const intervalSec = span?.intervalSec;
  const { suggest } = twap;
  useEffect(() => {
    if (none) suggest(null);
    else if (on !== undefined && durationSec !== undefined && intervalSec !== undefined) {
      suggest({ on, input: { durationSec, slices: slicesAt(durationSec, intervalSec) } });
    }
  }, [suggest, none, on, durationSec, intervalSec]);
  return landed && value === undefined && !twap.decided;
}

function impactPct(ratio: number): string {
  return ratio !== 0 && fmtPct(ratio, 3) === fmtPct(0, 3) ? '<0.001%' : fmtPct(ratio, 3);
}

function impactUsd(value: number): string {
  return fmtUsd(value, Math.abs(value) < 100 ? 2 : 0);
}

function slicingSaves(impact: Pick<PriceImpactPreview, 'whole' | 'sliced'>): boolean {
  return impact.whole === null || (impact.sliced < impact.whole && impactUsd(impact.sliced) !== impactUsd(impact.whole));
}

export function ImpactRow({
  impact,
  notionalUsd,
  off = false,
}: {
  impact: Pick<PriceImpactPreview, 'whole' | 'sliced'>;
  notionalUsd?: number | null;
  off?: boolean;
}) {
  const { t } = useTranslation();
  const hasPct = notionalUsd !== undefined && notionalUsd !== null && notionalUsd > 0;
  const slicedPct = hasPct ? impactPct(impact.sliced / notionalUsd) : '';
  const onLabel = !hasPct
    ? t('trade.twap.area.priceImpact')
    : impact.whole === null
      ? t('trade.twap.area.priceImpactOne', { to: slicedPct })
      : t('trade.twap.area.priceImpactPct', { from: impactPct(impact.whole / notionalUsd), to: slicedPct });
  const label = off ? t('trade.twap.area.priceImpactOff', { label: onLabel }) : onLabel;
  return (
    <div className="flex items-center justify-between gap-2 text-[11px] text-ink-400">
      <HoverCard label={label} widthPx={260}>
        {t('trade.twap.area.priceImpactTitle')}
      </HoverCard>
      <span className="flex items-center gap-1.5">
        <span className="num text-ink-200">{impact.whole === null ? t('trade.twap.area.tooThin') : impactUsd(impact.whole)}</span>
        <ArrowRight size={12} aria-hidden />
        <span className="num text-grass">{impactUsd(impact.sliced)}</span>
      </span>
    </div>
  );
}

function RefusalLine({
  refusal,
  onFix,
  coin,
  lot,
  durationSec,
}: {
  refusal: TwapRefusalView;
  onFix: (patch: TwapInput) => void;
  coin: string;
  lot?: string;
  durationSec: number | undefined;
}) {
  const { t } = useTranslation();
  const fix = refusal.fix;
  const slicesFix = fix && refusal.field !== 'duration' && fix.patch.intervalSec !== undefined && fix.patch.durationSec !== undefined;
  let text = atLot(localizeServerText(refusal.text), coin, lot);
  const tooMany = /^([\d,]+) slices\. Max (\d+)/.exec(refusal.text);
  if (refusal.field === 'interval') {
    if (/^Interval at most /.test(refusal.text)) text = t('trade.twap.area.slicesMin');
    else if (tooMany) text = t('trade.twap.area.slicesTooMany', { count: tooMany[1], max: tooMany[2] });
    else if (/^Interval at least /.test(refusal.text)) {
      text = t('trade.twap.area.slicesMax', { n: slicesAt(durationSec ?? 0, MIN_INTERVAL_SEC) });
    }
  }
  return (
    <div>
      <ViolationList violations={[{ message: text }]} />
      {fix && (
        <button type="button" className="btn-link text-[11px]" onClick={() => onFix(fix.patch)}>
          {slicesFix
            ? t('trade.twap.area.useSlices', { n: slicesAt(fix.patch.durationSec ?? 0, fix.patch.intervalSec ?? 0) })
            : atLot(localizeServerText(fix.label), coin, lot)}
        </button>
      )}
    </div>
  );
}

export function TwapArea({
  on,
  onToggle,
  input,
  onInput,
  preview,
  impact,
  notionalUsd,
  coin,
  lot,
  waiting = false,
}: {
  on: boolean;
  onToggle: (on: boolean) => void;
  input: TwapInput;
  onInput: (input: TwapInput) => void;
  preview: TwapPlanPreview | null;
  impact: Pick<PriceImpactPreview, 'whole' | 'sliced'> | null;
  notionalUsd?: number | null;
  coin: string;
  lot?: string;
  waiting?: boolean;
}) {
  const { t } = useTranslation();
  const [drafts, setDrafts] = useState<Partial<Record<Box, string>>>({});
  const plan = preview?.plan ?? null;
  const refusal = preview?.refusal ?? null;

  const shown = (box: Box): string => {
    const draft = drafts[box];
    if (draft !== undefined) return draft;
    if (box === 'slices') return String(input.slices ?? plan?.slices ?? '');
    const sec = input.durationSec ?? plan?.durationSec;
    return sec === undefined ? '' : spanText(sec);
  };

  const type = (box: Box, raw: string) => {
    setDrafts((current) => ({ ...current, [box]: raw }));
    const own = typedEntry(box, raw);
    if (own === null) {
      if (raw.trim() === '' && input[box] !== undefined) {
        const { [box]: _cleared, ...rest } = input;
        onInput(rest);
      }
      return;
    }
    onInput({ ...input, ...own });
  };

  const settle = (box: Box) =>
    setDrafts((current) => {
      const next = { ...current };
      delete next[box];
      return next;
    });

  const applyFix = (patch: TwapInput) => {
    setDrafts({});
    if (Object.keys(patch).length === 0) onToggle(false);
    else onInput(patchOf(input, patch));
  };

  const isBad = (box: Box): boolean => {
    const draft = drafts[box];
    if (refusal !== null && BOX_OF_FIELD[refusal.field] === box) return true;
    return draft !== undefined && draft.trim() !== '' && !isParsed(box, draft);
  };

  const field = (box: Box, label: string) => (
    <label className="flex min-w-0 flex-col gap-1 text-[11px] text-ink-400">
      {label}
      <input
        aria-label={label}
        className={`input num text-ink-50 ${isBad(box) ? '!border-rose-500/60' : ''}`}
        inputMode={box === 'slices' ? 'numeric' : 'text'}
        aria-invalid={isBad(box) || undefined}
        value={shown(box)}
        onChange={(e) => type(box, e.target.value)}
        onBlur={() => settle(box)}
      />
    </label>
  );

  return (
    <div className="flex flex-col rounded-md border border-ink-700">
      <div className={`flex items-center gap-3 ${sectionHeadClass(on)}`}>
        <HoverCard underline={false} wrapsControl widthPx={260} label={<Switch on={on} onChange={onToggle} label={t('trade.twap.area.title')} heading />}>
          {t('trade.twap.area.hover')}
        </HoverCard>
        {waiting && <span className="ml-auto text-[11px] text-ink-400">{t('trade.twap.area.readingBook')}</span>}
      </div>
      {!on && !waiting && impact && slicingSaves(impact) && (
        <div className="border-t border-ink-700 px-3 py-2">
          <ImpactRow impact={impact} notionalUsd={notionalUsd} off />
        </div>
      )}
      {on && (
        <div className="flex flex-col gap-2.5 border-t border-ink-700 px-3 py-2.5">
          <div className="grid grid-cols-2 gap-2">
            {field('durationSec', t('trade.twap.area.duration'))}
            {field('slices', t('trade.twap.area.sliceCount'))}
          </div>
          {refusal && <RefusalLine refusal={refusal} onFix={applyFix} coin={coin} lot={lot} durationSec={input.durationSec ?? plan?.durationSec} />}
          {!isComplete(input) && (
            <span className="text-[11px] text-ink-400">{t('trade.twap.area.needTwo')}</span>
          )}
          {!waiting && impact && <ImpactRow impact={impact} notionalUsd={notionalUsd} />}
          {plan && !refusal && isComplete(input) && (
            <span className="num text-[11px] text-ink-300">
              {plan.lastQty === plan.sliceQty
                ? t('trade.twap.area.result', { interval: spanText(plan.intervalSec), qty: qtyGrouped(plan.sliceQty), coin })
                : t('trade.twap.area.resultLast', {
                    interval: spanText(plan.intervalSec),
                    qty: qtyGrouped(plan.sliceQty),
                    last: qtyGrouped(plan.lastQty),
                    coin,
                  })}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
