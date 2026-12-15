import { ArrowRight } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { PriceImpactPreview, TwapDefault, TwapPlanPreview, TwapPlanView, TwapRefusalView } from '../api/types';
import { HoverCard } from '../components/HoverCard';
import { Switch } from '../components/Switch';
import { localizeServerText } from '../i18n/serverMessages';
import { fmtUsd, qtyGrouped } from '../lib/fmt';
import { spanText } from '../lib/span';
import { ListPicker } from '../components/ListPicker';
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

const MIN_INTERVAL_SEC = 60;
/** The most slices a duration takes: one a minute at the shortest. The
 * server's per-plan maximum stays its own check: a realize counts slices
 * over all its legs. */
export function maxSlicesFor(durationSec: number | undefined): number {
  return durationSec === undefined ? Infinity : Math.max(1, Math.floor(durationSec / MIN_INTERVAL_SEC));
}

const DEFAULT_INPUT: TwapInput = { durationSec: 3_600, slices: 12 };

function slicesAt(durationSec: number, intervalSec: number): number {
  return intervalSec > 0 ? Math.max(1, Math.floor(durationSec / intervalSec)) : 1;
}

function parseCount(raw: string): number | null {
  const text = raw.trim();
  return /^\d+$/.test(text) && Number(text) > 0 ? Number(text) : null;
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
  // The slice count as typed is kept, and read through the cap of one slice a
  // minute: a duration typed through 1 minute on its way to 15 brings the
  // count back once it is 15.
  const raw = typed ?? suggested?.input ?? DEFAULT_INPUT;
  const input = raw.slices === undefined ? raw : { ...raw, slices: Math.min(raw.slices, maxSlicesFor(raw.durationSec)) };
  const setInput = (next: TwapInput) => {
    // A new duration passes the shown (capped) count through: keep the count
    // as typed. A count typed in the box is stored as typed.
    const carried = next.durationSec !== raw.durationSec && next.slices === input.slices && raw.slices !== undefined;
    setTyped(carried ? { ...next, slices: raw.slices } : next);
    setOn((current) => current ?? true);
  };
  const startBlocked = on && !isComplete(input);
  const blockedBy = (preview: TwapPlanPreview | null | undefined): boolean =>
    on && (startBlocked || !preview?.plan || preview.refusal !== null);
  return { on, setOn, input, setInput, startBlocked, blockedBy, suggest, decided: picked !== null };
}

export function useTwapDefault(twap: TwapInputState, value: TwapDefault | null | undefined, exec: ExecMode, landed = false): boolean {
  const none = value === null;
  const on = value?.onBy?.[exec] ?? value?.on;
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

function impactUsd(value: number): string {
  return fmtUsd(value, Math.abs(value) < 100 ? 2 : 0);
}

/** Under this, slicing saves too little to be worth the wait. */
const LITTLE_GAIN_USD = 5;

/**
 * Whether to slice, in two lines: what it saves on the right, and what
 * slicing does with the price of waiting under it (the book's impact at once
 * against over all slices sits behind the hover).
 */
function twapWhy(t: TFunction, impact: Pick<PriceImpactPreview, 'whole' | 'sliced'>, on: boolean) {
  const saving = impact.whole === null ? null : impact.whole - impact.sliced;
  const worth = saving === null || saving >= LITTLE_GAIN_USD;
  return {
    head: (
      <span className={`num ml-auto shrink-0 text-[12px] ${worth ? 'text-grass' : 'text-ink-400'} ${on ? '' : 'opacity-80'}`}>
        {saving === null ? t('trade.twap.area.tooThin') : worth ? t('trade.twap.area.saves', { usd: impactUsd(saving) }) : t('trade.twap.area.littleGain')}
      </span>
    ),
    line: (
      <span className="text-[11px] text-ink-400">
        <HoverCard label={t('trade.twap.area.splits')} widthPx={260}>
          <span className="flex flex-col gap-1">
            <span>{t('trade.twap.area.priceImpactTitle')}</span>
            <span className="num text-ink-50">
              {impact.whole === null ? '—' : impactUsd(impact.whole)}
              <ArrowRight size={11} aria-hidden className="mx-1 inline align-[-1px]" />
              {impactUsd(impact.sliced)}
            </span>
          </span>
        </HoverCard>
        {worth && ` · ${t('trade.twap.area.tradeOff')}`}
      </span>
    ),
  };
}

function RefusalLine({
  refusal,
  onFix,
  durationSec,
}: {
  refusal: TwapRefusalView;
  onFix: (patch: TwapInput) => void;
  durationSec: number | undefined;
}) {
  const { t } = useTranslation();
  const fix = refusal.fix;
  const slicesFix = fix && refusal.field !== 'duration' && fix.patch.intervalSec !== undefined && fix.patch.durationSec !== undefined;
  let text = localizeServerText(refusal.text);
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
            : localizeServerText(fix.label)}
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
  coin,
  waiting = false,
  legs = [],
}: {
  on: boolean;
  onToggle: (on: boolean) => void;
  input: TwapInput;
  onInput: (input: TwapInput) => void;
  preview: TwapPlanPreview | null;
  impact: Pick<PriceImpactPreview, 'whole' | 'sliced'> | null;
  coin: string;
  waiting?: boolean;
  /** Per-leg slice counts, when the legs split differently. */
  legs?: { key: string; label: string; value: string }[];
}) {
  const { t } = useTranslation();
  // The slice count as typed, until the box loses focus. Duration is its own
  // DurationField.
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const plan = preview?.plan ?? null;
  const refusal = preview?.refusal ?? null;
  const why = impact ? twapWhy(t, impact, on) : null;

  const shown = draft ?? String(input.slices ?? plan?.slices ?? '');

  const type = (raw: string) => {
    setDraft(raw);
    const count = parseCount(raw);
    if (count === null) {
      if (raw.trim() === '' && input.slices !== undefined) {
        const { slices: _cleared, ...rest } = input;
        onInput(rest);
      }
      return;
    }
    // A slice a minute at the most: past that the box shows the cap.
    const most = maxSlicesFor(input.durationSec ?? plan?.durationSec);
    if (count > most) setDraft(undefined);
    onInput({ ...input, slices: Math.min(count, most) });
  };

  const applyFix = (patch: TwapInput) => {
    setDraft(undefined);
    if (Object.keys(patch).length === 0) onToggle(false);
    else onInput(patchOf(input, patch));
  };

  const bad = (refusal !== null && BOX_OF_FIELD[refusal.field] === 'slices') || (draft !== undefined && draft.trim() !== '' && parseCount(draft) === null);

  const slicesField = (label: string) => (
    <label className="flex min-w-0 flex-col gap-1 text-[11px] text-ink-400">
      {label}
      <input
        aria-label={label}
        className={`input num text-ink-50 ${bad ? '!border-rose-500/60' : ''}`}
        inputMode="numeric"
        aria-invalid={bad || undefined}
        value={shown}
        onChange={(e) => type(e.target.value)}
        onBlur={() => setDraft(undefined)}
      />
    </label>
  );

  return (
    <div className="flex flex-col rounded-md border border-ink-700">
      <div className={`flex flex-col gap-1 ${sectionHeadClass(on)}`}>
        <div className="flex items-center gap-3">
          <HoverCard underline={false} wrapsControl widthPx={260} label={<Switch on={on} onChange={onToggle} label={t('trade.twap.area.title')} heading />}>
            {t('trade.twap.area.hover')}
          </HoverCard>
          {waiting ? <span className="ml-auto text-[11px] text-ink-400">{t('trade.twap.area.readingBook')}</span> : why?.head}
        </div>
        {!waiting && why?.line}
      </div>
      {on && (
        <div className="flex flex-col gap-2.5 border-t border-ink-700 px-3 py-2.5">
          {/* Duration (a count and a unit picker) needs the wider share; on a
              narrow ticket it wraps to a full row above Slices. */}
          <div className="flex flex-wrap gap-2">
            <div className="flex min-w-[13rem] flex-[2_1_0%] flex-col gap-1 text-[11px] text-ink-400">
              {t('trade.twap.area.duration')}
              <DurationField
                label={t('trade.twap.area.duration')}
                value={input.durationSec ?? plan?.durationSec}
                bad={refusal !== null && BOX_OF_FIELD[refusal.field] === 'durationSec'}
                onChange={(durationSec) => {
                  if (durationSec !== undefined) onInput({ ...input, durationSec });
                  else {
                    const { durationSec: _cleared, ...rest } = input;
                    onInput(rest);
                  }
                }}
              />
            </div>
            <div className="min-w-[6rem] flex-[1_1_0%]">{slicesField(t('trade.twap.area.sliceCount'))}</div>
          </div>
          {refusal && <RefusalLine refusal={refusal} onFix={applyFix} durationSec={input.durationSec ?? plan?.durationSec} />}
          {!isComplete(input) && (
            <span className="text-[11px] text-ink-400">{t('trade.twap.area.needTwo')}</span>
          )}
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
          {legs.map((row) => (
            <div key={row.key} className="flex justify-between gap-3 text-[11px] text-ink-300">
              <span>{row.label}</span>
              <span className="num">{row.value}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

type DurationUnit = 'm' | 'h';
const UNIT_SEC: Record<DurationUnit, number> = { m: 60, h: 3_600 };

/** A whole number of hours reads in hours; anything else in minutes. */
const unitFor = (sec: number): DurationUnit => (sec > 0 && sec % 3_600 === 0 ? 'h' : 'm');

/**
 * The duration as a number and a unit (minutes or hours, the server's span
 * being 5 min – 24 h), the way an expiry is picked: type the count, pick the
 * unit. Changing the unit keeps the count, so 3 minutes becomes 3 hours.
 * The unit is read off the value until the trader types; from then on only
 * the picker changes it.
 */
function DurationField({ label, value, bad, onChange }: { label: string; value: number | undefined; bad: boolean; onChange: (sec: number | undefined) => void }) {
  const { t } = useTranslation();
  const [unit, setUnit] = useState<DurationUnit | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const shownUnit = unit ?? (value === undefined ? 'm' : unitFor(value));
  const count = (sec: number, u: DurationUnit) => String(+(sec / UNIT_SEC[u]).toFixed(2));
  const text = draft ?? (value === undefined ? '' : count(value, shownUnit));
  const parsed = (raw: string): number | null => {
    const n = Number(raw.trim());
    return raw.trim() !== '' && Number.isFinite(n) && n > 0 ? n : null;
  };
  const typedBad = draft !== null && draft.trim() !== '' && parsed(draft) === null;
  return (
    <span className="flex min-w-0 gap-2">
      <input
        aria-label={label}
        className={`input num min-w-0 flex-1 text-ink-50 ${bad || typedBad ? '!border-rose-500/60' : ''}`}
        inputMode="decimal"
        aria-invalid={bad || typedBad || undefined}
        value={text}
        onChange={(e) => {
          // Freeze the unit on the first keystroke: 2 h read as "2" hours, and
          // typing "2.25" must stay hours, not flip to minutes mid-word.
          if (unit === null) setUnit(shownUnit);
          setDraft(e.target.value);
          const n = parsed(e.target.value);
          if (n !== null) onChange(Math.round(n * UNIT_SEC[shownUnit]));
          else if (e.target.value.trim() === '') onChange(undefined);
        }}
        onBlur={() => setDraft(null)}
      />
      <span className="w-28 shrink-0">
        <ListPicker<DurationUnit>
          label={t('trade.twap.area.durationUnit')}
          value={shownUnit}
          onChange={(next) => {
            setUnit(next);
            const n = parsed(text);
            if (n !== null) onChange(Math.round(n * UNIT_SEC[next]));
          }}
          rows={[
            { key: 'm', name: t('trade.twap.area.minutes') },
            { key: 'h', name: t('trade.twap.area.hours') },
          ]}
        />
      </span>
    </span>
  );
}
