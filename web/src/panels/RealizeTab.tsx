import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useRealizeCustom, useStartRebalance } from '../api/queries';
import type { Pool, PriceImpactPreview, RealizeExec, RealizePlan, RealizeTab as RealizeTabData, RealizeTwap, RealizeTwapTargets, RebalanceView, RouteName } from '../api/types';
import { AmountPresets } from '../components/AmountPresets';
import { EmptyState } from '../components/EmptyState';
import { OrdersGroup, perMode } from '../components/OrdersGroup';
import { TokenIcon } from '../components/AssetIcon';
import { ListPicker } from '../components/ListPicker';
import { SignedNumber } from '../components/SignedNumber';
import { Skeleton } from '../components/Skeleton';
import { microLabelClass } from '../components/Th';
import { useToast } from '../components/Toast';
import { apiErrorText } from '../lib/apiErrorText';
import { num, prettyVenue, qtyGrouped } from '../lib/fmt';
import { spanText } from '../lib/span';
import { useDebounced } from '../lib/useDebounced';
import { borrowRows, RebalanceBeforeAfter, type WalletChange } from './RebalanceBeforeAfter';
import { VerdictAlert } from './RebalanceBits';
import { keyOf, ROUTE_LABEL, SLICE_HOVER } from './RebalanceHovers';
import { RebalanceModalFooter } from './RebalanceModalFooter';
import { PlanSteps, realizeText, refusalOf, TotalCost, type CostRow } from './RebalancePlanBits';
import { CONVERT_TO, poolCoin, poolKey, WALLET_LABEL } from './rebalanceCopy';
import { BigFirstSlice, realizeStepRows } from './realizeSteps';
import { CUSTOM_DEBOUNCE_MS, parsedAmount } from './rebalanceModalPlan';
import type { RebalanceTab } from './rebalanceOpener';
import { costOf, hasPlan, legCostsOf, netOf, sliceOf, twapQueryOf, type Cost, type Slice } from './realizeTabCost';
import { CloseMakerSettings, useCloseMaker, withMakerWait } from './closeMaker';
import { useTwapTakerAfter } from '../trade/useTwapTakerAfter';
import { TwapArea, useTwapDefault, useTwapInput } from '../trade/TwapArea';
import { CanFundCard, type FundShort } from '../trade/PairTicketBits';

type AmountPick = 'clear' | 'all' | 'custom';

const TARGET: Record<AmountPick, 'clear-debt' | 'all' | 'custom'> = { clear: 'clear-debt', all: 'all', custom: 'custom' };

const TWAP_TARGET: Record<AmountPick, keyof RealizeTwapTargets> = { clear: 'clearDebt', all: 'all', custom: 'custom' };

type TabProps = {
  view: RebalanceView;
  holdMs?: number;
  lock: string | null;
  onTab: (tab: RebalanceTab) => void;
  onStarted: () => void;
  /** The route the cash takes once realized, kept on the job for the transfer after it. */
  route?: RouteName;
};

export function RealizeTab(props: TabProps) {
  const base = props.view.realize ?? null;
  const [picked, setPicked] = useState<Pool | null>(null);
  const pool = base && picked !== null && base.pools.includes(picked) ? picked : (base?.pool ?? null);
  const other = base !== null && pool !== null && pool !== base.pool;
  const poolQuery = useRealizeCustom(null, other ? pool : null);
  const loaded = other ? (poolQuery.data?.realize ?? null) : null;
  const lost = other && loaded !== null && !loaded.pools.includes(pool);
  useEffect(() => {
    if (lost) setPicked(null);
  }, [lost]);
  const tab = other ? (loaded?.pool === pool ? loaded : null) : base;
  return (
    <>
      {base && pool && <RealizeWallet view={props.view} pools={base.pools} pool={pool} onPick={setPicked} />}
      {other && !tab ? <Skeleton className="h-40 w-full" /> : <RealizeBody key={pool ?? ''} {...props} tab={tab} />}
    </>
  );
}

function RealizeWallet({ view, pools, pool, onPick }: { view: RebalanceView; pools: Pool[]; pool: Pool; onPick: (pool: Pool) => void }) {
  const { t } = useTranslation();
  const walletOf = (p: Pool): string => WALLET_LABEL[poolKey(p)] ?? poolKey(p);
  const upnlOf = (p: Pool): number => view.buckets.find((b) => keyOf(b) === poolKey(p))?.upnl ?? 0;
  const shown = pools.includes(pool) ? pools : [pool, ...pools];
  return (
    <div className="flex flex-col gap-1.5">
      <span className={microLabelClass}>{t('accounts.realizeTab.walletLabel')}</span>
      <ListPicker
        label={t('accounts.realizeTab.walletLabel')}
        value={pool}
        onChange={onPick}
        rows={shown.map((p) => ({
          key: p,
          icon: <TokenIcon symbol={poolCoin(p)} size={16} />,
          name: walletOf(p),
          value: (
            <>
              {t('accounts.balances.upnl')} <SignedNumber value={upnlOf(p)} format={(n) => num(n, 0)} /> {poolCoin(p)}
            </>
          ),
        }))}
      />
    </div>
  );
}

function RealizeBody({ view, tab, holdMs, lock, onTab, onStarted, route }: TabProps & { tab: RealizeTabData | null }) {
  const { t } = useTranslation();
  const toast = useToast();
  const start = useStartRebalance();
  const clearDebt = hasPlan(tab?.clearDebt ?? null) ? (tab?.clearDebt ?? null) : null;
  const all = hasPlan(tab?.all ?? null) ? (tab?.all ?? null) : null;
  const [amount, setAmount] = useState<AmountPick>(() => (clearDebt ? 'clear' : 'all'));
  const [exec, setExec] = useState<RealizeExec>('maker');
  const [customText, setCustomText] = useState('');
  const maker = useCloseMaker();
  const twap = useTwapInput();
  const [customLead, setCustomLead] = useState(0);

  const presetOptions = withMakerWait(tab?.sliceOptions ?? [], maker.taker.sec);
  const basePriced = clearDebt && clearDebt.legs.length > 0 ? clearDebt : all;
  const splitPlan = amount === 'clear' ? clearDebt : all;
  const sliceUsd = presetOptions.find((o) => o.whole)?.sizeUsd ?? 0;
  const baseAllNet = all ? Math.max(0, netOf(all, costOf(all, exec, sliceOf(presetOptions, sliceUsd, all.legs[0], all === basePriced)))) : 0;
  const [allCap, setAllCap] = useState(baseAllNet);
  const typedUsd = parsedAmount(customText);
  const customUsd = typedUsd !== null && typedUsd > 0 ? Math.min(typedUsd, allCap) : null;
  const debouncedUsd = useDebounced(customUsd, CUSTOM_DEBOUNCE_MS);
  const leadQty = (amount === 'custom' ? customLead : (splitPlan?.legs[0]?.qty ?? 0));
  const twapQuery = twap.on && !twap.startBlocked ? twapQueryOf(twap.input, leadQty) : null;
  const takerSec = maker.taker.sec !== null && maker.taker.picked ? maker.taker.sec : null;
  const never = exec === 'maker' && maker.taker.takerAfter.kind === 'never';
  const close = exec === 'market' ? { exec } : never ? { exec, takerAfterSec: null } : takerSec !== null ? { exec, takerAfterSec: takerSec } : { exec };
  const customQuery = useRealizeCustom(amount === 'custom' ? debouncedUsd : null, tab ? tab.pool : null, twapQuery, close);
  const customPlan = customQuery.data?.realize?.custom ?? null;
  const fetched = customQuery.data?.realize ?? null;
  const own = amount === 'custom' && (customQuery.isPlaceholderData || !fetched?.custom) ? null : fetched;
  useTwapDefault(twap, own && own.pool === tab?.pool ? own.twapDefault[TWAP_TARGET[amount]] : undefined, exec);
  const customLeadNow = customPlan?.legs[0]?.qty ?? 0;
  useEffect(() => {
    if (customLeadNow > 0) setCustomLead(customLeadNow);
  }, [customLeadNow]);
  const twapPricing = customQuery.isPlaceholderData || customQuery.isPending;
  const realizeTwap = twapQuery !== null && !twapPricing ? (customQuery.data?.realizeTwap ?? null) : null;
  const liveTab = !twapPricing ? (customQuery.data?.realize ?? null) : null;
  const shownClear = liveTab ? (hasPlan(liveTab.clearDebt) ? liveTab.clearDebt : null) : clearDebt;
  const shownAll = liveTab ? (hasPlan(liveTab.all) ? liveTab.all : null) : all;
  const pricedPlan = shownClear && shownClear.legs.length > 0 ? shownClear : shownAll;
  const options = liveTab ? withMakerWait(liveTab.sliceOptions, maker.taker.sec) : presetOptions;
  const shownSliceUsd = options.find((o) => o.whole)?.sizeUsd ?? sliceUsd;
  const sliceFor = (plan: RealizePlan): Slice | null => sliceOf(options, shownSliceUsd, plan.legs[0], plan === pricedPlan);
  const twapOf = (plan: RealizePlan): RealizeTwap | null =>
    realizeTwap === null ? null : plan === shownClear ? realizeTwap.clearDebt : plan === shownAll ? realizeTwap.all : plan === customPlan ? realizeTwap.custom : null;
  const costFor = (plan: RealizePlan, mode: RealizeExec): Cost => {
    const twapEstimates = twapOf(plan)?.estimates ?? null;
    return twapEstimates ? costOf({ ...plan, estimates: twapEstimates }, mode, null) : costOf(plan, mode, sliceFor(plan));
  };
  const activeTwap = realizeTwap ? realizeTwap[TWAP_TARGET[amount]] : null;
  const twapPlan = twap.on ? (activeTwap?.plan ?? null) : null;
  const takerOff = useTwapTakerAfter(maker.taker, twap.on, twapPlan?.takerAfterSec ?? null);
  const allNet = shownAll ? Math.max(0, netOf(shownAll, costFor(shownAll, exec))) : 0;
  useEffect(() => {
    if (!twapPricing) setAllCap(allNet);
  }, [twapPricing, allNet]);

  if (!tab || (!clearDebt && !all)) {
    return (
      <EmptyState
        title={t('accounts.realizeTab.noUpnl')}
        action={
          <button type="button" className="btn" onClick={() => onTab('move')}>
            {t('accounts.rebalanceTabs.move')}
          </button>
        }
      />
    );
  }

  const customMissing = amount === 'custom' && customUsd === null;
  const customOverAll = amount === 'custom' && typedUsd !== null && customUsd !== null && typedUsd > customUsd;
  const active = amount === 'clear' ? shownClear : amount === 'all' ? shownAll : customMissing ? null : customPlan;
  const pricing = twapPricing || (amount === 'custom' && customUsd !== null && (customUsd !== debouncedUsd || customQuery.isPlaceholderData || customQuery.isPending));
  const slice = active ? sliceFor(active) : null;
  const cost = active ? costFor(active, exec) : null;
  const legCosts = active && cost && !pricing ? legCostsOf(active, exec, cost) : null;
  const net = active && cost ? netOf(active, cost) : 0;
  const twapBlocked = twap.blockedBy(activeTwap);
  const wholeOption = options.find((o) => o.whole) ?? null;
  const impactTwap = twap.on ? activeTwap : (customQuery.data?.realizeImpact?.[TWAP_TARGET[amount]] ?? null);
  const wholeSlice = active ? sliceOf(options, shownSliceUsd, active.legs[0], true) : null;
  const impact: Pick<PriceImpactPreview, 'whole' | 'sliced'> | null =
    !twapBlocked && !pricing && active && active === pricedPlan && wholeOption && impactTwap?.estimates
      ? { whole: wholeOption.pastBook ? null : costOf(active, exec, wholeSlice).impactUsd, sliced: impactTwap.estimates[exec].impactUsd }
      : null;
  const otherRefusal = active?.refused && active.refused.reason !== 'past-book' ? active.refused : null;
  const sliceRefused = !otherRefusal && active?.refused?.reason === 'past-book' && (!twap.on || liveTab !== null);
  const refusal = !active
    ? null
    : otherRefusal
      ? refusalOf({ ...view.plans.repay, realize: active })
      : sliceRefused
        ? { title: realizeText('bookTitle'), body: twap.on ? realizeText('bookBody') : t('accounts.deleverTab.bookBody') }
        : null;
  const wallet = WALLET_LABEL[poolKey(tab.pool)] ?? poolKey(tab.pool);
  const clearNet = shownClear ? netOf(shownClear, costFor(shownClear, exec)) : 0;
  const debtNet = clearDebt ? Math.max(0, clearNet) : 0;
  const debtText = String(Math.round(debtNet));
  const allText = String(Math.round(allNet));
  const boxText = amount === 'clear' ? debtText : amount === 'all' ? allText : customText;

  const oneOrder = !twapPlan && slice?.count === 1;
  const orderSec = perMode((mode) => (twapPlan ? twapPlan.durationSec / Math.max(1, twapPlan.slices) : slice ? slice.seconds[mode] / Math.max(1, slice.count) : null));
  // The transfer after it, as the debt plan prices it, so the total reads
  // the same as the way picked above.
  const full = view.fullPlan ?? null;
  const thenPlan = route && full?.needsRealize ? full.routes?.[route] : undefined;
  const thenUsd = thenPlan ? Math.max(0, thenPlan.costUsd - full!.realizeCostUsd) : null;
  // The route goes to the server only with its cost, so a transfer is never
  // started at a price the trader did not see; without it this is a Realize.
  const thenRoute = route && thenUsd !== null ? route : null;
  // Each order card, the total and the method picked above all read the same
  // whole: the realize plus the transfer after it.
  const orderCost = perMode((mode) => (active ? costFor(active, mode).totalUsd + (thenUsd ?? 0) : null));
  const rows: CostRow[] = cost && !(twap.on && twapBlocked)
    ? [
        { label: t('accounts.realizeTab.tradingFee'), usd: cost.feeUsd },
        ...(cost.convertUsd > 0 ? [{ label: t('accounts.moveCash.convertFee'), usd: cost.convertUsd }] : []),
        { label: t('accounts.realizeTab.priceImpact'), usd: cost.impactUsd, hover: SLICE_HOVER.priceImpact },
        ...(thenRoute !== null && thenUsd !== null ? [{ label: t('accounts.realizeTab.thenRoute', { route: ROUTE_LABEL[thenRoute] }), usd: thenUsd }] : []),
        { label: t(thenRoute !== null ? 'accounts.realizeTab.totalWithTransfer' : 'accounts.realizeTab.totalCost'), usd: cost.totalUsd + (thenUsd ?? 0), strong: true },
      ]
    : [];

  const converts = active ? active.legs.flatMap((leg) => (leg.convert ? [leg.convert] : [])) : [];
  const landed = converts.reduce((total, c) => total + c.amount - c.feeUsd, 0);
  const targetKey = poolKey(CONVERT_TO[tab.pool]);
  const target = landed > 0 ? view.buckets.find((b) => keyOf(b) === targetKey && b.borrow > 0) : undefined;
  const marginShort = active && !pricing && !customQuery.isError && active.refused?.reason === 'no-margin' ? (active.refused.margin ?? null) : null;
  const fundShort: FundShort[] | null = marginShort
    ? [{ account: WALLET_LABEL['USDT/CROSSEX'], required: marginShort.requiredUsd, available: marginShort.availableUsd, coin: null, usdPerCoin: null }]
    : null;
  const after: WalletChange[] = active
    ? [
        {
          key: poolKey(tab.pool),
          label: wallet,
          rows: [
            { label: t('accounts.realizeTab.realizedAfterCost'), before: null, after: net, unit: 'coin' },
          ],
        },
        ...(target ? [{ key: targetKey, label: WALLET_LABEL[targetKey] ?? targetKey, rows: borrowRows(target, Math.max(0, target.borrow - landed), null) }] : []),
      ]
    : [];

  const legOf = (symbol: string) => active?.legs.find((l) => l.symbol === symbol);
  const leadRow = activeTwap?.legs.reduce<RealizeTwap['legs'][number] | null>((best, row) => (best === null || row.slices > best.slices ? row : best), null) ?? null;
  const twapCoin = legOf(leadRow?.symbol ?? '')?.base ?? active?.legs[0]?.base ?? '';
  const legSlices =
    twapPlan && !twapBlocked
      ? (activeTwap?.legs ?? []).map((row) => {
          const leg = legOf(row.symbol);
          const coin = leg?.base ?? '';
          const value =
            row.plan && row.plan.lastQty !== row.plan.sliceQty
              ? t('trade.twap.area.slices', { n: row.slices, qty: qtyGrouped(row.plan.lastQty), coin })
              : t('trade.twap.area.slicesOnly', { n: row.slices });
          return { key: row.symbol, label: t('accounts.realizeTab.twapLeg', { coin, venue: prettyVenue(leg?.exchange ?? '') }), value };
        })
      : [];

  const confirm = () => {
    if (!active || !cost) return;
    start.mutate(
      {
        kind: 'realize',
        exec,
        ...(thenRoute !== null && thenUsd !== null ? { route: thenRoute, thenCostUsd: thenUsd } : {}),
        realizeUsd: amount === 'custom' ? (debouncedUsd ?? net) : net,
        realizeTarget: TARGET[amount],
        realizePool: tab.pool,
        costUsd: cost.totalUsd,
        realizeShown: active.legs.map((leg) => ({ symbol: leg.symbol, at: leg.margin?.at ?? null, firstQty: leg.margin?.firstQty ?? null })),
        ...(twapPlan && twapQuery
          ? { twap: { ...twapQuery, ...(exec === 'maker' ? { repegBehindBp: maker.opts.repegBehindBp, ...('takerAfterSec' in close ? { takerAfterSec: close.takerAfterSec } : {}) } : {}) } }
          : exec === 'maker'
            ? { maker: maker.opts }
            : {}),
      },
      { onSuccess: onStarted, onError: (error) => toast.push('error', apiErrorText(error)) },
    );
  };

  const sentence: string | null = customMissing
    ? t('accounts.realizeTab.typeAmount')
    : customOverAll
      ? t('accounts.realizeTab.customOverAll', { amount: num(allCap, 0), coin: poolCoin(tab.pool) })
      : null;

  return (
    <>
      <div className="flex flex-col gap-1.5">
        <span className={microLabelClass}>{t('accounts.realizeTab.amount')}</span>
        <AmountPresets<Exclude<AmountPick, 'custom'>>
          value={boxText}
          onChange={(text) => {
            setCustomText(text);
            setAmount(text.trim() === debtText && Math.round(debtNet) > 0 ? 'clear' : text.trim() === allText && all ? 'all' : 'custom');
          }}
          inputLabel={t('accounts.realizeTab.amountAria')}
          suffix={poolCoin(tab.pool)}
          placeholder={t('accounts.realizeTab.upToShort', { amount: num(allNet, 0) })}
          bad={customOverAll}
          boxClassName="w-40"
          presetsLabel={t('accounts.realizeTab.amountPresets')}
          preset={amount === 'custom' ? null : amount}
          onPreset={setAmount}
          presets={[
            { value: 'clear', label: t('accounts.realizeTab.debtPreset', { amount: num(debtNet, 0), coin: poolCoin(tab.pool) }), disabled: Math.round(debtNet) === 0 },
            { value: 'all', label: t('accounts.realizeTab.allPreset', { amount: num(allNet, 0), coin: poolCoin(tab.pool) }), disabled: !all },
          ]}
        />
        {sentence && <p className="num text-xs text-ink-300">{sentence}</p>}
      </div>

      {active && (!refusal || sliceRefused) && active.legs.length > 0 && (
        <OrdersGroup value={exec} onChange={setExec} cost={orderCost} seconds={orderSec} whole={perMode(() => oneOrder)}>
          <TwapArea on={twap.on} onToggle={twap.setOn} input={twap.input} onInput={twap.setInput} preview={activeTwap} impact={impact} coin={twapCoin} legs={legSlices.length > 1 ? legSlices : []} />
          {exec === 'maker' && <CloseMakerSettings maker={maker} capSec={twapPlan?.takerAfterSec ?? null} symbols={active?.legs.map((l) => l.symbol)} />}
        </OrdersGroup>
      )}

      {active && active.legs.length > 0 && (
        <PlanSteps rows={realizeStepRows(active.legs, legCosts, never)} />
      )}

      {active && (!refusal || sliceRefused) && active.legs.length > 0 && (
        <>
          {!refusal && <BigFirstSlice legs={active.legs} twap={activeTwap} never={never} />}

          {rows.length > 0 && <TotalCost rows={rows} />}

          <RebalanceBeforeAfter rows={after} mode="after" />
        </>
      )}

      {fundShort && <CanFundCard ok={false} short={fundShort} />}

      {refusal ? (
        <VerdictAlert tone="warn" text={refusal.title} sub={refusal.body} />
      ) : (
        <RebalanceModalFooter
          rows={[]}
          holdLabel={
            pricing
              ? t('common.refreshing')
              : thenRoute !== null
                ? twapPlan
                  ? t('accounts.realizeTab.holdRealizeThenTwap', { route: ROUTE_LABEL[thenRoute], duration: spanText(twapPlan.durationSec) })
                  : t('accounts.realizeTab.holdRealizeThen', { route: ROUTE_LABEL[thenRoute] })
                : twapPlan
                  ? t('accounts.realizeTab.holdRealizeTwap', { duration: spanText(twapPlan.durationSec) })
                  : t('accounts.realizeTab.holdRealize')
          }
          optional={false}
          stale={false}
          quoteStale={amount === 'custom' && customQuery.isError}
          lock={lock}
          pricing={pricing}
          holdMs={holdMs}
          disabled={lock !== null || start.isPending || pricing || (twap.on && twapBlocked) || (exec === 'maker' && takerOff) || !active || active.legs.length === 0 || !(Math.round(net) >= 1)}
          onRefresh={() => void customQuery.refetch()}
          onConfirm={confirm}
        />
      )}
    </>
  );
}
