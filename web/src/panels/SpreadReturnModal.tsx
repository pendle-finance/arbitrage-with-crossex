/** Simulate returns: one card's spread → return view in a pop-up, with the
 * what-ifs that only matter here — capital, perp leverage and the CrossEx fee
 * tier. Changing any of them re-prices the list at those settings and picks
 * the same pair back out by its key, so every number (slippage at the new
 * size included) stays the server's own pricing. */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  isValidOpportunitySize,
  OPPORTUNITY_FEE_TIERS,
  opportunitySizeBounds,
  useOpportunities,
  type OpportunitiesParams,
  type OpportunityFeeTier,
} from '../api/queries';
import type { OpportunityGroup, OpportunityPair, Rebate } from '../api/types';
import { Modal } from '../components/Modal';
import { SegmentedToggle } from '../components/SegmentedToggle';
import { localizeServerText } from '../i18n/serverMessages';
import { amountError } from '../lib/amount';
import { fmtDateShort, prettyVenue } from '../lib/fmt';
import { useDebounced } from '../lib/useDebounced';
import { SIZE_PRESETS } from './opportunitySizes';
import { opportunityPairKey } from './opportunityFilters';
import { applyRebate } from './opportunityRebate';
import { SpreadReturn } from './SpreadReturn';

/** The Swiss Knife's three leverage picks: max, 90% and 80% of each venue's max. */
const LEVERAGE_SHARES = ['1', '0.9', '0.8'] as const;
type LeverageShare = (typeof LEVERAGE_SHARES)[number];

export function SpreadReturnModal({
  params,
  pairKey,
  group: openedGroup,
  pair: openedPair,
  hasPerps,
  rebate,
  onClose,
}: {
  /** The list's own settings; the pop-up adds its what-ifs on top. */
  params: OpportunitiesParams;
  pairKey: string;
  /** The card as it was priced when the pop-up opened — shown until the
   * what-if pricing lands, and the fallback if the pair drops out of it. */
  group: OpportunityGroup;
  pair: OpportunityPair;
  /** The card's "I already hold the perps" state. */
  hasPerps: boolean;
  /** The rebate to credit, when the list credits one; null otherwise. */
  rebate: Rebate | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [leverage, setLeverage] = useState<LeverageShare>('1');
  const [feeTier, setFeeTier] = useState<OpportunityFeeTier | 'account'>('account');
  // Capital starts at the list's; a half-typed entry keeps the last valid one.
  const [capitalStr, setCapitalStr] = useState(String(params.sizeUsd));
  const [capitalFocused, setCapitalFocused] = useState(false);
  const [capitalUsd, setCapitalUsd] = useState(params.sizeUsd);
  const debouncedCapital = useDebounced(capitalStr, 400);
  useEffect(() => {
    const n = Number(debouncedCapital);
    if (isValidOpportunitySize('capital', n)) setCapitalUsd(n);
  }, [debouncedCapital]);
  const capitalBad = !isValidOpportunitySize('capital', Number(capitalStr));
  const capitalErr = amountError(capitalStr, opportunitySizeBounds('capital'));
  const query = useOpportunities({
    ...params,
    sizeUsd: capitalUsd,
    leverageShare: Number(leverage),
    feeTier: feeTier === 'account' ? null : feeTier,
  });

  // The same pair at the what-if settings. Missing = it does not price there
  // (e.g. it can't be sized to the capital at that leverage).
  const repriced = useMemo(() => {
    for (const group of query.data?.groups ?? []) {
      for (const pair of group.pairs) {
        if (opportunityPairKey(group, pair) === pairKey) return { group, pair };
      }
    }
    return null;
  }, [query.data?.groups, pairKey]);
  const whatIf = leverage !== '1' || feeTier !== 'account' || capitalUsd !== params.sizeUsd;
  const missing = query.data !== undefined && !query.isPlaceholderData && repriced === null;
  // A failed re-price has no data: never show the opened pair's numbers under
  // it. Each poll retries it, and while it does, placeholder data holds the
  // last settings' list, so a key that has failed stays failed until it prices.
  const failed = whatIf && ((query.isError && repriced === null) || (query.isPlaceholderData && query.errorUpdatedAt > 0));
  const served = repriced?.pair ?? openedPair;
  const group = repriced?.group ?? openedGroup;
  // A perp's position limit can stop the pair short of the capital typed: the
  // returns are then on the smaller capital, and the server's reason says so.
  const capped = served.reasons.find((reason) => reason.startsWith('This pair takes at most '));

  // The rebate credit, as the card applies it. NOT the held reprice: holding
  // the perps only picks which scenario the card quotes (keep it rolling);
  // roll once must still charge the entry.
  const pair = useMemo(
    () => (rebate ? applyRebate(served, rebate, served.notionalUsd) : served),
    [served, rebate],
  );

  const title = (
    <span className="flex flex-wrap items-baseline gap-x-2">
      {t('opportunities.spreadReturn.modalTitle', { base: pair.base || group.underlying })}
      <span className="text-[13px] font-normal text-ink-400">
        {t('opportunities.spreadReturn.modalSub', {
          long: prettyVenue(pair.longLeg.venue),
          short: prettyVenue(pair.shortLeg.venue),
          date: fmtDateShort(group.maturity, { year: 'numeric' }),
        })}
      </span>
    </span>
  );

  const preset = SIZE_PRESETS.find((o) => o.usd === capitalUsd)?.value ?? null;
  const settings = (
    <>
      <div className="flex flex-col gap-1.5">
        <label htmlFor="sr-capital" className="text-[11px] text-ink-500" title={t('opportunities.spreadReturn.capitalTitle')}>
          {t('common.capital')}
        </label>
        <span className="flex flex-col gap-1.5">
          <span
            className={`flex h-8 items-center gap-1.5 rounded-md border bg-ink-950/60 px-2.5 ${
              capitalBad && capitalStr.trim() !== '' ? 'border-guava/60' : 'border-wash/[0.12] focus-within:border-info/60'
            }`}
          >
            <span aria-hidden className="text-[12px] text-ink-500">$</span>
            <input
              id="sr-capital"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              aria-invalid={capitalBad && capitalStr.trim() !== ''}
              value={capitalFocused || capitalBad ? capitalStr : Number(capitalStr).toLocaleString('en-US')}
              onChange={(e) => setCapitalStr(e.target.value)}
              onFocus={() => setCapitalFocused(true)}
              onBlur={() => setCapitalFocused(false)}
              className="num w-full min-w-0 border-0 bg-transparent p-0 text-[13px] font-semibold text-ink-50 outline-none focus:ring-0"
            />
          </span>
          <SegmentedToggle<string>
            fill
            value={preset ?? ''}
            onChange={(v) => {
              const o = SIZE_PRESETS.find((p) => p.value === v);
              if (!o) return;
              setCapitalStr(String(o.usd));
              setCapitalUsd(o.usd);
            }}
            ariaLabel={t('opportunities.panel.capitalPresets')}
            options={SIZE_PRESETS.map((o) => ({ value: o.value, label: o.label }))}
          />
        </span>
        {capitalErr && (
          <span role="alert" className="text-[11px] text-guava">
            {capitalErr}
          </span>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-[11px] text-ink-500" title={t('opportunities.spreadReturn.leverageTitle')}>
          {t('opportunities.spreadReturn.leverage')}
        </span>
        <SegmentedToggle<LeverageShare>
          fill
          value={leverage}
          onChange={setLeverage}
          ariaLabel={t('opportunities.spreadReturn.leverage')}
          options={LEVERAGE_SHARES.map((share) => ({
            value: share,
            label:
              share === '1'
                ? t('opportunities.spreadReturn.leverageMax')
                : t('opportunities.spreadReturn.leverageShare', { pct: Math.round(Number(share) * 100) }),
          }))}
        />
      </div>
      <label className="flex flex-col gap-1.5">
        <span className="text-[11px] text-ink-500" title={t('opportunities.spreadReturn.feesTitle')}>
          {t('opportunities.spreadReturn.fees')}
        </span>
        <select
          className="h-8 rounded-md border border-wash/[0.12] bg-ink-950/60 px-2 text-[12px] text-ink-50"
          value={feeTier}
          onChange={(e) => setFeeTier(e.target.value as OpportunityFeeTier | 'account')}
        >
          <option value="account">{t('opportunities.spreadReturn.feesAccount')}</option>
          {OPPORTUNITY_FEE_TIERS.map((tier) => (
            <option key={tier} value={tier}>{`VIP ${tier.slice(3)}`}</option>
          ))}
        </select>
      </label>
      {whatIf && !failed && (query.isFetching || query.isPlaceholderData) && (
        <span className="text-[11px] text-ink-500" role="status">
          {t('opportunities.panel.recomputing')}
        </span>
      )}
      {(whatIf && missing) || failed ? (
        <span className="text-[11px] leading-[15px] text-warning" role="alert">
          {t(failed ? 'opportunities.spreadReturn.repriceFailed' : 'opportunities.spreadReturn.notPriced')}
        </span>
      ) : capped ? (
        <span className="num text-[11px] leading-[15px] text-warning" role="alert">
          {localizeServerText(capped)}
        </span>
      ) : null}
    </>
  );

  return (
    <Modal title={title} onClose={onClose} widthClass="w-[1360px] max-w-[calc(100vw-32px)]">
      {/* Never the default-priced pair under a what-if it doesn't price at. */}
      <SpreadReturn pair={pair} settings={settings} unpriced={(whatIf && missing) || failed} whatIf={whatIf} hasPerps={hasPerps} />
    </Modal>
  );
}
