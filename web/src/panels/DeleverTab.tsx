import { useState, type ReactNode } from 'react';
import { useDeleverPlan, useStartRebalance } from '../api/queries';
import type { DeleverPlan, DeleverRequest, RealizeExec } from '../api/types';
import { EmptyState } from '../components/EmptyState';
import { OrdersGroup, perMode } from '../components/OrdersGroup';
import { PairPicker } from '../components/PairPicker';
import { AmountPresets } from '../components/AmountPresets';
import { Skeleton } from '../components/Skeleton';
import { microLabelClass } from '../components/Th';
import { useToast } from '../components/Toast';
import { t } from '../i18n';
import { amountError } from '../lib/amount';
import { prettyVenue, sig, sigGrouped, WALLET_SHORT } from '../lib/fmt';
import { apiErrorText } from '../lib/apiErrorText';
import { useNow } from '../lib/useNow';
import { BorosLogInButton } from '../trade/BorosAgentSetup';
import { TwapArea, useTwapDefault, useTwapInput } from '../trade/TwapArea';
import { useTwapTakerAfter } from '../trade/useTwapTakerAfter';
import { pairPickerRowOf, useOpenPairs, type OpenPair } from './assets/pairs';
import { CloseMakerSettings, type MakerOpts, useCloseMaker, withMakerWait } from './closeMaker';
import { RebalanceBeforeAfter, type ChangeRow, type WalletChange } from './RebalanceBeforeAfter';
import { VerdictAlert } from './RebalanceBits';
import { spanText } from '../lib/span';
import { poolKey } from './rebalanceCopy';
import { SLICE_HOVER } from './RebalanceHovers';
import { RebalanceModalFooter } from './RebalanceModalFooter';
import { PlanSteps, realizeText, TotalCost, type CostRow, type PlanStep } from './RebalancePlanBits';
import { useActiveWallet } from './trackedAddress';

type Share = '10' | '20' | '30';
const SHARES: Share[] = ['10', '20', '30'];

const largestIm = (pairs: OpenPair[]): OpenPair | null =>
  pairs.reduce<OpenPair | null>((best, p) => (best === null || p.imUsd > best.imUsd ? p : best), null);

const qtyText = (qty: number): string => sigGrouped(qty);

const pctText = (pct: number): string => sigGrouped(pct >= 0.1 ? Math.round(pct * 10) / 10 : Math.round(pct * 1000) / 1000);

const shareQty = (pair: OpenPair, share: Share): number => (pair.size * Number(share)) / 100;
const shareText = (pair: OpenPair, share: Share): string => sig(shareQty(pair, share));

function litShare(pair: OpenPair, text: string): Share | null {
  const trimmed = text.trim();
  if (trimmed === '' || amountError(trimmed) !== null) return null;
  return SHARES.find((share) => Number(shareText(pair, share)) === Number(trimmed)) ?? null;
}

function closeOf(pair: OpenPair, raw: string): { close: number | null; error: string | null } {
  const lit = litShare(pair, raw);
  if (lit !== null) return { close: shareQty(pair, lit), error: null };
  const text = raw.trim();
  if (text === '') return { close: null, error: t('app.amount.notPositive') };
  const error = amountError(text);
  if (error !== null) return { close: null, error };
  const close = Number(text);
  if (close > pair.size) return { close: null, error: t('app.amount.max', { value: qtyText(pair.size) }) };
  return { close, error: null };
}

type BorosGas = { borosCloses?: number; borosGasUsd?: number | null };

function requestOf(
  pair: OpenPair,
  close: number,
  exec: RealizeExec,
  twap: (DeleverRequest['twap'] & Partial<MakerOpts>) | undefined,
): DeleverRequest {
  return {
    perps: pair.perps.map((p) => ({ symbol: p.symbol, qty: close })),
    boros: pair.boros.map((b) => ({ marketId: b.marketId, size: (b.size * close) / pair.size })),
    exec,
    ...(twap ? { twap } : {}),
  };
}

const qtyRow = (label: string, before: number, after: number, suffix: string): ChangeRow => ({
  label,
  before,
  after,
  unit: 'text',
  text: { before: qtyText(before), after: qtyText(after) },
  suffix,
});

function afterChanges(plan: DeleverPlan, pair: OpenPair): WalletChange[] {
  const lead = plan.legs[0];
  const sizes = (before: number, after: number): string => `${qtyText(before)}|${qtyText(after)}`;
  const leadSizes = lead ? sizes(lead.before, lead.after) : null;
  const perpsEven = plan.legs.every((leg) => sizes(leg.before, leg.after) === leadSizes);
  const borosSizes = plan.boros.map((b) => sizes(Math.abs(b.before), Math.abs(b.after)));
  const borosEven = borosSizes.length > 1 && borosSizes.every((s) => s === borosSizes[0]);
  const each = t('accounts.deleverTab.coinEach', { coin: pair.base });
  const perpsLabel = t('accounts.deleverTab.perpsLabel', { longVenue: prettyVenue(pair.longVenue), shortVenue: prettyVenue(pair.shortVenue) });
  const legLabel = (leg: DeleverPlan['legs'][number]): string =>
    t('accounts.deleverTab.perpLegLabel', { venue: prettyVenue(leg.exchange), side: t(leg.side === 'LONG' ? 'common.long' : 'common.short') });
  const perps = !lead
    ? []
    : perpsEven
      ? [qtyRow(perpsLabel, lead.before, lead.after, each)]
      : plan.legs.map((leg) => qtyRow(legLabel(leg), leg.before, leg.after, pair.base));
  const borosLabel = (b: DeleverPlan['boros'][number]): string =>
    b.name ? t('accounts.deleverTab.borosMarketLabel', { market: b.name }) : t('accounts.deleverTab.borosLabel');
  const boros = borosEven
    ? [qtyRow(t('accounts.deleverTab.borosLabel'), Math.abs(plan.boros[0].before), Math.abs(plan.boros[0].after), t('accounts.deleverTab.yuEach'))]
    : plan.boros.map((b) => qtyRow(borosLabel(b), Math.abs(b.before), Math.abs(b.after), t('accounts.deleverTab.yu')));
  const hedged = lead !== undefined && perpsEven && borosSizes.length > 0 && borosSizes.every((s) => s === leadSizes);
  const legs = hedged ? [qtyRow(t('accounts.deleverTab.hedgedPair'), lead.before, lead.after, each)] : [...perps, ...boros];
  const im = plan.imUsed.map((row): ChangeRow => ({
    label: t('accounts.deleverTab.imUsedLabel', { account: WALLET_SHORT[poolKey(row.account)] ?? row.account }),
    before: row.before,
    after: row.after,
    unit: 'pct',
    hover: SLICE_HOVER.imUsed,
  }));
  return [{ key: pair.key, label: pair.base, rows: [...legs, ...im] }];
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className={microLabelClass}>{label}</span>
      {children}
    </div>
  );
}

export function DeleverTab({ pairKey, holdMs, lock, onStarted }: { pairKey: string | null; holdMs?: number; lock: string | null; onStarted: () => void }) {
  const now = useNow(60_000);
  const toast = useToast();
  const start = useStartRebalance();
  const wallet = useActiveWallet();
  const { pairs: open, loading, failed, retry } = useOpenPairs();
  const [picked, setPicked] = useState<string | null>(pairKey);
  const [typed, setTyped] = useState<string | null>(null);
  const [exec, setExec] = useState<RealizeExec>('maker');
  const pairs = open.filter((p) => p.unit === 'base');
  const pair = pairs.find((p) => p.key === picked) ?? largestIm(pairs);
  const amountText = typed ?? (pair ? shareText(pair, '20') : '');
  const { close, error: amountProblem } = pair ? closeOf(pair, amountText) : { close: null, error: null };
  const twap = useTwapInput();
  const maker = useCloseMaker();
  const makerOpts = maker.opts;
  const twapSent = twap.on && !twap.startBlocked ? { ...twap.input, ...(exec === 'maker' ? makerOpts : {}) } : undefined;
  const request = pair !== null && close !== null ? requestOf(pair, close, exec, twapSent) : null;
  const query = useDeleverPlan(request);
  const twapWait = useTwapDefault(twap, query.data && query.data.twapDefault, exec, query.data !== undefined && !query.isPlaceholderData);
  const takerOff = useTwapTakerAfter(maker.taker, twap.on, query.data?.twap?.plan?.takerAfterSec ?? null);
  const takerBad = exec === 'maker' && takerOff;

  if (loading) return <Skeleton className="h-40 w-full" />;
  if (failed) {
    return (
      <EmptyState
        title={t('accounts.deleverTab.pairsFailed')}
        action={
          <button type="button" className="btn" onClick={retry}>
            {t('common.retry')}
          </button>
        }
      />
    );
  }
  if (pair === null) return <EmptyState title={t('accounts.deleverTab.noPairs')} />;

  const plan = request !== null ? (query.data ?? null) : null;
  const pct = close === null ? 0 : (close / pair.size) * 100;
  const option = plan ? (withMakerWait(plan.sliceOptions, maker.taker.sec).find((o) => o.whole) ?? null) : null;
  const estimate = plan?.estimates[exec] ?? null;
  const borosSizes = plan ? plan.boros.map((b) => b.closeSize).filter((s) => s > 0) : [];
  const borosYu = borosSizes.reduce((sum, s) => sum + s, 0);
  const borosEach = borosSizes.length > 1 && borosSizes.every((s) => qtyText(s) === qtyText(borosSizes[0]));
  const borosStep = borosEach
    ? t('accounts.deleverTab.stepBorosEach', { qty: qtyText(borosSizes[0]) })
    : t('accounts.deleverTab.stepBoros', { qty: borosSizes.map(qtyText).join(' + ') });
  const needsBoros = pair.boros.length > 0;
  const walletBlocked = needsBoros && wallet.state !== null && !wallet.canTrade;
  const walletReady = !needsBoros || wallet.canTrade;
  const stale = plan !== null && query.isError;
  const twapPlan = twap.on ? (plan?.twap?.plan ?? null) : null;
  const gas = (plan ?? {}) as BorosGas;
  const gasRow =
    twapPlan && (gas.borosCloses ?? 0) > 0 && (gas.borosGasUsd ?? 0) > 0
      ? [{ label: t('accounts.delever.borosGas', { n: gas.borosCloses }), usd: gas.borosGasUsd as number }]
      : [];
  const gasUsd = gasRow[0]?.usd ?? 0;
  const slicePastBook = !twap.on && option?.pastBook === true;
  const twapBlocked = twap.blockedBy(plan?.twap);
  const ready =
    plan !== null &&
    !query.isPlaceholderData &&
    !stale &&
    plan.refused === null &&
    !slicePastBook &&
    !twapBlocked &&
    !twapWait &&
    !takerBad &&
    lock === null &&
    !start.isPending &&
    walletReady;

  const oneOrder = !twapPlan && option?.count === 1;
  const twapSpan = plan?.twapDefault ?? null;
  const orderSec = (mode: RealizeExec): number =>
    twapPlan
      ? mode !== exec && twapSpan
        ? twapSpan[mode].intervalSec
        : twapPlan.durationSec / Math.max(1, twapPlan.slices)
      : option
        ? option.seconds[mode] / Math.max(1, option.count)
        : 0;
  const orderCost = perMode((mode) => (plan ? plan.estimates[mode].totalUsd + gasUsd : null));
  const orderTime = perMode((mode) => (plan ? orderSec(mode) : null));

  const costRows: CostRow[] = estimate
    ? [
        { label: t('accounts.deleverTab.tradingFeePerps'), usd: estimate.feePerpsUsd, hover: SLICE_HOVER.tradingFeePerps },
        ...(plan && plan.boros.length > 0 ? [{ label: t('accounts.deleverTab.tradingFeeBoros'), usd: estimate.feeBorosUsd }] : []),
        ...gasRow,
        { label: t('accounts.deleverTab.priceImpact'), usd: estimate.impactUsd, hover: SLICE_HOVER.priceImpact },
        { label: t('accounts.deleverTab.totalCost'), usd: estimate.totalUsd + gasUsd, strong: true },
      ]
    : [];

  const sentQty = plan && !query.isPlaceholderData ? (plan.legs[0]?.closeQty ?? null) : null;
  const typedQty = Number(amountText.trim());
  const holdQty = sentQty ?? close ?? (typedQty > 0 ? typedQty : null);
  const holdLabel =
    holdQty === null
      ? t('accounts.deleverTab.holdNoSize')
      : twapPlan
        ? t('accounts.delever.holdTwap', { coin: pair.base, qty: qtyText(holdQty), duration: spanText(twapPlan.durationSec) })
        : t('accounts.deleverTab.hold', { coin: pair.base, qty: qtyText(holdQty) });

  const confirm = () => {
    if (request === null || estimate === null) return;
    start.mutate(
      { kind: 'delever', exec, delever: request, costUsd: estimate.totalUsd, ...(exec === 'maker' && !request.twap ? { maker: makerOpts } : {}) },
      { onSuccess: onStarted, onError: (error) => toast.push('error', apiErrorText(error)) },
    );
  };

  const shareOptions: { value: Share; label: string }[] = [
    { value: '10', label: t('accounts.deleverTab.pct10') },
    { value: '20', label: t('accounts.deleverTab.pct20') },
    { value: '30', label: t('accounts.deleverTab.pct30') },
  ];

  const planBody = (): ReactNode => {
    if (request === null) {
      return (
        <RebalanceModalFooter
          rows={[]}
          holdLabel={holdLabel}
          optional={false}
          stale={false}
          quoteStale={false}
          lock={lock}
          pricing={false}
          disabled
          holdMs={holdMs}
          onRefresh={() => undefined}
          onConfirm={() => undefined}
        />
      );
    }
    if (query.isError && plan === null) return <VerdictAlert tone="warn" text={query.error.message} />;
    if (plan === null) return <Skeleton className="h-48 w-full" />;
    const costBox = costRows.length > 0 && !twapBlocked && !plan.refused && !slicePastBook ? <TotalCost rows={costRows} /> : null;
    const venue = plan.refused?.reason === 'below-min' ? prettyVenue(plan.refused.venue) : '';
    const lead = plan.legs[0];
    const twapQty = plan.twap?.plan ? Number(plan.twap.plan.sliceQty) * (plan.twap.plan.slices - 1) + Number(plan.twap.plan.lastQty) : null;
    const twapNotional = twapQty !== null && !query.isPlaceholderData && plan.twap ? twapQty * plan.twap.price * plan.legs.length : null;
    const borosUsd = estimate ? estimate.feeBorosUsd + (estimate.impactBorosUsd ?? 0) + gasUsd : null;
    const totalUsd = estimate ? estimate.totalUsd + gasUsd : null;
    const steps: PlanStep[] =
      plan.refused || !lead
        ? []
        : [
            {
              key: 'perps',
              icon: pair.base,
              text: t('accounts.deleverTab.stepPerps', {
                pair: t('accounts.deleverTab.perpsLabel', { longVenue: prettyVenue(pair.longVenue), shortVenue: prettyVenue(pair.shortVenue) }),
                qty: qtyText(lead.closeQty),
                coin: pair.base,
              }),
              usd: totalUsd !== null && borosUsd !== null ? totalUsd - (borosYu > 0 ? borosUsd : 0) : null,
            },
            ...(borosYu > 0 ? [{ key: 'boros', icon: pair.base, text: borosStep, usd: borosUsd }] : []),
          ];
    return (
      <>
        {!plan.refused && (
          <OrdersGroup value={exec} onChange={setExec} cost={orderCost} seconds={orderTime} whole={perMode(() => oneOrder)}>
            <TwapArea
              on={twap.on}
              onToggle={twap.setOn}
              input={twap.input}
              onInput={twap.setInput}
              preview={plan.twap ?? null}
              impact={twapBlocked ? null : (plan.priceImpact ?? null)}
              notionalUsd={twapNotional}
              waiting={twapWait}
              coin={pair.base}
            />
            {exec === 'maker' && <CloseMakerSettings maker={maker} capSec={twapPlan?.takerAfterSec ?? null} symbols={pair.perps.map((p) => p.symbol)} />}
          </OrdersGroup>
        )}
        <PlanSteps rows={steps} />
        {costBox}
        {!plan.refused && <RebalanceBeforeAfter rows={afterChanges(plan, pair)} mode="after" />}
        {walletBlocked && !wallet.loginLabel && (
          <p className="text-xs text-gold">{t('pairTicket.closeBoros.agentReason')}</p>
        )}
        {plan.refused ? (
          <VerdictAlert
            tone="warn"
            text={
              plan.refused.reason === 'same-side'
                ? t('accounts.deleverTab.sameSide')
                : t('accounts.deleverTab.belowMin', { venue, min: qtyText(plan.refused.minQty), coin: plan.refused.coin })
            }
          />
        ) : slicePastBook ? (
          <VerdictAlert tone="warn" text={realizeText('bookTitle')} sub={t('accounts.deleverTab.bookBody')} />
        ) : walletBlocked && wallet.loginLabel ? (
          <BorosLogInButton />
        ) : (
          <RebalanceModalFooter
            rows={[]}
            holdLabel={holdLabel}
            optional={false}
            stale={false}
            quoteStale={stale}
            lock={lock}
            pricing={query.isPlaceholderData}
            disabled={!ready}
            holdMs={holdMs}
            onRefresh={() => void query.refetch()}
            onConfirm={confirm}
          />
        )}
      </>
    );
  };

  return (
    <div className="flex flex-col gap-4">
      <Field label={t('accounts.deleverTab.pair')}>
        <PairPicker
          rows={pairs.map((p) => pairPickerRowOf(p, now / 1000))}
          value={pair.key}
          onChange={(key) => {
            const next = pairs.find((p) => p.key === key);
            const lit = litShare(pair, amountText);
            setPicked(key);
            setTyped(next && lit ? shareText(next, lit) : '');
          }}
          label={t('accounts.deleverTab.pair')}
          searchLabel={t('accounts.deleverTab.search')}
          columns={{ pair: t('accounts.deleverTab.pair'), size: t('accounts.deleverTab.size'), im: t('accounts.deleverTab.initialMargin') }}
          emptyText={t('accounts.deleverTab.noPairsMatch')}
        />
      </Field>
      <Field label={t('accounts.deleverTab.reduceBy')}>
        <AmountPresets<Share>
          value={amountText}
          onChange={setTyped}
          inputLabel={t('accounts.deleverTab.amountAria')}
          suffix={close !== null ? t('accounts.deleverTab.sizeSuffix', { coin: pair.base, pct: pctText(pct) }) : pair.base}
          bad={amountProblem !== null && amountText.trim() !== ''}
          boxClassName="w-60"
          presetsLabel={t('accounts.deleverTab.reduceBy')}
          preset={litShare(pair, amountText)}
          onPreset={(share) => setTyped(shareText(pair, share))}
          presets={shareOptions}
          custom={{
            label: t('accounts.deleverTab.custom'),
            unit: '%',
            inputLabel: t('accounts.deleverTab.customPctAria'),
            max: 100,
            onApply: (pctPicked) => {
              const text = sig((pair.size * pctPicked) / 100);
              setTyped(pctPicked >= 100 || Number(text) > pair.size ? String(pair.size) : text);
            },
          }}
        />
        {amountProblem !== null && amountText.trim() !== '' && <p className="num text-xs text-guava">{amountProblem}</p>}
      </Field>
      {planBody()}
    </div>
  );
}
