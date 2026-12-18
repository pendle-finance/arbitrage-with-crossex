import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useRealizeCustom, useStartRebalance } from '../api/queries';
import type { PriceImpactPreview, RealizeAccount, RealizeExec, RealizePlan, RealizeTab as RealizeTabData, RealizeTwap, RealizeTwapTargets, RebalanceView, SliceOption } from '../api/types';
import { AmountPresets } from '../components/AmountPresets';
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
import { useRecentMean } from '../lib/useRecentMean';
import { closingSides, useTrackSubmit } from '../lib/track';
import { borrowRows, RebalanceBeforeAfter, type WalletChange } from './RebalanceBeforeAfter';
import { VerdictAlert } from './RebalanceBits';
import { keyOf, SLICE_HOVER } from './RebalanceHovers';
import { RebalanceModalFooter } from './RebalanceModalFooter';
import { PlanSteps, realizeText, refusalOf, TotalCost, type CostRow } from './RebalancePlanBits';
import { CONVERT_TO, poolCoin, poolKey, WALLET_LABEL } from './rebalanceCopy';
import { BigFirstSlice, realizeStepRows } from './realizeSteps';
import { CUSTOM_DEBOUNCE_MS, parsedAmount } from './rebalanceModalPlan';
import type { RebalanceTab } from './rebalanceOpener';
import { capOf, costOf, hasPlan, legCostsOf, netOf, sliceOf, twapQueryOf, shownCostOf, type Cost, type Slice } from './realizeTabCost';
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
};

export function RealizeTab(props: TabProps) {
  const base = props.view.realize ?? null;
  const [picked, setPicked] = useState<string | null>(null);
  const has = (exchange: string): boolean => base?.accounts.some((row) => row.exchange === exchange) ?? false;
  const exchange = base && picked !== null && has(picked) ? picked : (base?.exchange ?? null);
  const other = base !== null && exchange !== null && exchange !== base.exchange;
  const exchangeQuery = useRealizeCustom(null, other ? exchange : null);
  const loaded = other ? (exchangeQuery.data?.realize ?? null) : null;
  const lost = other && loaded !== null && !loaded.accounts.some((row) => row.exchange === exchange);
  useEffect(() => {
    if (lost) setPicked(null);
  }, [lost]);
  const tab = other ? (loaded?.exchange === exchange ? loaded : null) : base;
  return (
    <>
      {base && exchange && <RealizeAccountPicker accounts={base.accounts} exchange={exchange} onPick={setPicked} />}
      {other && !tab ? <Skeleton className="h-40 w-full" /> : <RealizeBody key={exchange ?? ''} {...props} tab={tab} />}
    </>
  );
}

/** One exchange at a time: each shows the uPnL its winning legs hold. */
function RealizeAccountPicker({ accounts, exchange, onPick }: { accounts: RealizeAccount[]; exchange: string; onPick: (exchange: string) => void }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-1.5">
      <span className={microLabelClass}>{t('accounts.realizeTab.accountLabel')}</span>
      <ListPicker
        label={t('accounts.realizeTab.accountLabel')}
        value={exchange}
        onChange={onPick}
        rows={accounts.map((row) => ({
          key: row.exchange,
          icon: <TokenIcon symbol={poolCoin(row.pool)} size={16} />,
          // Hyperliquid and Lighter are each their own wallet; the USDT
          // exchanges share one, so they also say which exchange.
          name:
            row.pool === 'CROSSEX'
              ? t('accounts.realizeTab.accountName', { venue: prettyVenue(row.exchange), wallet: WALLET_LABEL[poolKey(row.pool)] ?? poolKey(row.pool) })
              : (WALLET_LABEL[poolKey(row.pool)] ?? poolKey(row.pool)),
          value: (
            <>
              {t('accounts.balances.upnl')} <SignedNumber value={row.upnlUsd} format={(n) => num(n, 0)} /> {poolCoin(row.pool)}
            </>
          ),
        }))}
      />
    </div>
  );
}

function RealizeBody({ view, tab, holdMs, lock, onStarted }: TabProps & { tab: RealizeTabData | null }) {
  const { t } = useTranslation();
  const toast = useToast();
  const start = useStartRebalance();
  const track = useTrackSubmit();
  const clearDebt = hasPlan(tab?.clearDebt ?? null) ? (tab?.clearDebt ?? null) : null;
  const all = hasPlan(tab?.all ?? null) ? (tab?.all ?? null) : null;
  const [amount, setAmount] = useState<AmountPick>(() => (clearDebt ? 'clear' : 'all'));
  const [exec, setExec] = useState<RealizeExec>('maker');
  const [customText, setCustomText] = useState('');
  const maker = useCloseMaker();
  const twap = useTwapInput();
  const [customLead, setCustomLead] = useState(0);

  const splitPlan = amount === 'clear' ? clearDebt : all;
  const baseAllNet = all ? capOf(all, costOf(all, exec, sliceOf(tab?.slices.all ?? null))) : 0;
  const [allCap, setAllCap] = useState(baseAllNet);
  const typedUsd = parsedAmount(customText);
  const customUsd = typedUsd !== null && typedUsd > 0 ? Math.min(typedUsd, allCap) : null;
  const debouncedUsd = useDebounced(customUsd, CUSTOM_DEBOUNCE_MS);
  const leadQty = (amount === 'custom' ? customLead : (splitPlan?.legs[0]?.qty ?? 0));
  const twapQuery = twap.on && !twap.startBlocked ? twapQueryOf(twap.input, leadQty) : null;
  const takerSec = maker.taker.sec !== null && maker.taker.picked ? maker.taker.sec : null;
  const never = exec === 'maker' && maker.taker.takerAfter.kind === 'never';
  const close = exec === 'market' ? { exec } : never ? { exec, takerAfterSec: null } : takerSec !== null ? { exec, takerAfterSec: takerSec } : { exec };
  const customQuery = useRealizeCustom(amount === 'custom' ? debouncedUsd : null, tab ? tab.exchange : null, twapQuery, close);
  const customPlan = customQuery.data?.realize?.custom ?? null;
  const fetched = customQuery.data?.realize ?? null;
  const own = amount === 'custom' && (customQuery.isPlaceholderData || !fetched?.custom) ? null : fetched;
  useTwapDefault(twap, own && own.exchange === tab?.exchange ? own.twapDefault[TWAP_TARGET[amount]] : undefined, exec);
  const customLeadNow = customPlan?.legs[0]?.qty ?? 0;
  useEffect(() => {
    if (customLeadNow > 0) setCustomLead(customLeadNow);
  }, [customLeadNow]);
  const twapPricing = customQuery.isPlaceholderData || customQuery.isPending;
  const realizeTwap = twapQuery !== null && !twapPricing ? (customQuery.data?.realizeTwap ?? null) : null;
  const liveTab = !twapPricing ? (customQuery.data?.realize ?? null) : null;
  const shownClear = liveTab ? (hasPlan(liveTab.clearDebt) ? liveTab.clearDebt : null) : clearDebt;
  const shownAll = liveTab ? (hasPlan(liveTab.all) ? liveTab.all : null) : all;
  const shownSlices = liveTab ? liveTab.slices : tab?.slices;
  const optionFor = (plan: RealizePlan): SliceOption | null => {
    const option = plan === shownClear ? shownSlices?.clearDebt : plan === shownAll ? shownSlices?.all : plan === customPlan ? fetched?.slices.custom : null;
    return option ? (withMakerWait([option], maker.taker.sec)[0] ?? null) : null;
  };
  const sliceFor = (plan: RealizePlan): Slice | null => sliceOf(optionFor(plan));
  const twapOf = (plan: RealizePlan): RealizeTwap | null =>
    realizeTwap === null ? null : plan === shownClear ? realizeTwap.clearDebt : plan === shownAll ? realizeTwap.all : plan === customPlan ? realizeTwap.custom : null;
  const liveCostOf = (plan: RealizePlan, mode: RealizeExec): Cost => {
    const twapEstimates = twapOf(plan)?.estimates ?? null;
    return twapEstimates ? costOf({ ...plan, estimates: twapEstimates }, mode, null) : costOf(plan, mode, sliceFor(plan));
  };
  const recentMean = useRecentMean(liveTab ? customQuery.dataUpdatedAt : null);
  const averaged = (plan: RealizePlan, mode: RealizeExec, slices: number | null, live: Cost): Cost => {
    const target = plan === shownClear ? 'clear' : plan === shownAll ? 'all' : `custom ${debouncedUsd}`;
    const legs = plan.legs.map((leg) => `${leg.symbol} ${leg.side}`).join();
    return shownCostOf(live, recentMean([target, mode, slices ?? 'one', legs].join('|'), plan.legs.map((leg) => leg.qty), live.impactUsd));
  };
  const costFor = (plan: RealizePlan, mode: RealizeExec): Cost => {
    const planned = twapOf(plan);
    return averaged(plan, mode, planned?.estimates ? (planned.plan?.slices ?? null) : null, liveCostOf(plan, mode));
  };
  const activeTwap = realizeTwap ? realizeTwap[TWAP_TARGET[amount]] : null;
  const twapPlan = twap.on ? (activeTwap?.plan ?? null) : null;
  const takerOff = useTwapTakerAfter(maker.taker, twap.on, twapPlan?.takerAfterSec ?? null, twap.input);
  const allNet = shownAll ? Math.max(0, netOf(shownAll, costFor(shownAll, exec))) : 0;
  const liveCap = shownAll ? capOf(shownAll, liveCostOf(shownAll, exec)) : 0;
  useEffect(() => {
    if (!twapPricing) setAllCap(liveCap);
  }, [twapPricing, liveCap]);

  // Step 1 with every winning leg realized: the tally under it and its
  // Continue take it from here.
  if (!tab || (!clearDebt && !all)) {
    return <p className="text-xs text-ink-300">{t('accounts.realizeTab.nothingLeft')}</p>;
  }

  const customMissing = amount === 'custom' && customUsd === null;
  const customOverAll = amount === 'custom' && typedUsd !== null && customUsd !== null && typedUsd > customUsd;
  const active = amount === 'clear' ? shownClear : amount === 'all' ? shownAll : customMissing ? null : customPlan;
  const pricing = twapPricing || (amount === 'custom' && customUsd !== null && (customUsd !== debouncedUsd || customQuery.isPlaceholderData || customQuery.isPending));
  const slice = active ? sliceFor(active) : null;
  const cost = active ? costFor(active, exec) : null;
  const legCosts = active && cost && !pricing ? legCostsOf(active, exec, cost) : null;
  const net = active && cost ? netOf(active, cost) : 0;
  const paysNow = active !== null && Math.round(Math.min(net, netOf(active, liveCostOf(active, exec)))) >= 1;
  const twapBlocked = twap.blockedBy(activeTwap);
  const activeOption = active ? optionFor(active) : null;
  const impactTwap = twap.on ? activeTwap : (customQuery.data?.realizeImpact?.[TWAP_TARGET[amount]] ?? null);
  const impact: Pick<PriceImpactPreview, 'whole' | 'sliced'> | null =
    !twapBlocked && !pricing && active && activeOption && impactTwap?.estimates
      ? {
          whole: activeOption.pastBook ? null : averaged(active, exec, null, costOf(active, exec, slice)).impactUsd,
          sliced: averaged(active, exec, impactTwap.plan?.slices ?? null, costOf({ ...active, estimates: impactTwap.estimates }, exec, null)).impactUsd,
        }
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
  const orderCost = perMode((mode) => (active ? costFor(active, mode).totalUsd : null));
  const rows: CostRow[] = cost && !(twap.on && twapBlocked)
    ? [
        { label: t('accounts.realizeTab.tradingFee'), usd: cost.feeUsd },
        ...(cost.convertUsd > 0 ? [{ label: t('accounts.moveCash.convertFee'), usd: cost.convertUsd }] : []),
        { label: t('accounts.realizeTab.priceImpact'), usd: cost.impactUsd, hover: SLICE_HOVER.priceImpact },
        ...(cost.driftUsd >= 0.005 ? [{ label: t('accounts.realizeTab.priceDrift'), usd: cost.driftUsd, hover: SLICE_HOVER.priceDrift(cost.driftUsd), approx: true }] : []),
        { label: t('accounts.realizeTab.totalCost'), usd: cost.totalUsd, strong: true },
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
  // The paying wallet: the closed legs' uPnL turns into cash, less the cost
  // and any Convert sent on to the other wallet's debt.
  const payer = view.buckets.find((b) => keyOf(b) === poolKey(tab.pool));
  const realized = active ? active.legs.reduce((total, leg) => total + leg.realizedUsd, 0) : 0;
  const cashAfter = payer ? payer.cash + net - landed : null;
  const after: WalletChange[] = active && payer
    ? [
        {
          key: poolKey(tab.pool),
          label: wallet,
          rows: [
            { label: t('accounts.balances.upnl'), before: payer.upnl, after: payer.upnl - realized, unit: 'coin' },
            { label: t('accounts.realizeTab.cash'), before: payer.cash, after: cashAfter ?? payer.cash, unit: 'coin' },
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
    track(() => ({
      action: 'realize',
      button: 'realize',
      coin: active.legs[0]?.base,
      legs: active.legs.map((leg) => ({ kind: 'perp', venue: leg.exchange, symbol: leg.symbol, ...closingSides(leg.side), size: leg.qty, reduceOnly: true })),
      shown: {
        netCash: [net, 'usd'], realizedUpnl: [realized, 'usd'], cashAfter: [cashAfter, 'usd'], tradingFee: [cost.feeUsd, 'usd'],
        convertFee: [cost.convertUsd, 'usd'], priceImpact: [cost.impactUsd, 'usd'], priceDrift: [cost.driftUsd, 'usd'], totalCost: [cost.totalUsd, 'usd'], twapDuration: [twapPlan?.durationSec, 'sec'],
      },
      options: { target: TARGET[amount], exchange: tab.exchange, exec, twap: twapPlan !== null, slices: twapPlan?.slices ?? slice?.count },
      warnings: [sentence],
    }));
    start.mutate(
      {
        kind: 'realize',
        exec,
        realizeUsd: amount === 'custom' ? (debouncedUsd ?? net) : net,
        realizeTarget: TARGET[amount],
        realizeExchange: tab.exchange,
        // The server checks a live read, so it gets the live cost, not the averaged one.
        costUsd: liveCostOf(active, exec).totalUsd,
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
      ? t('accounts.realizeTab.customOverAll', { amount: num(allNet, 0), coin: poolCoin(tab.pool) })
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
          // Clear debt step 1 puts the debt card under the hold.
          pinned={false}
          disabled={lock !== null || start.isPending || pricing || (twap.on && twapBlocked) || (exec === 'maker' && takerOff) || !active || active.legs.length === 0 || !paysNow}
          onRefresh={() => void customQuery.refetch()}
          onConfirm={confirm}
        />
      )}
    </>
  );
}
