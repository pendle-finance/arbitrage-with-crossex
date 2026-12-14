import { useState, type ReactNode } from 'react';
import { useAccount, useDeleverPlan, usePositions, useStartRebalance, useSymbolDetail } from '../api/queries';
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
import { fmtUsd, prettyVenue, sig, sigGrouped, WALLET_SHORT } from '../lib/fmt';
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
import { closeTextOf, DEBT_TARGET, imPerCoinOf, imUsedAfter, leverageOf, sizeToTarget } from './leverageTarget';
import { IM_STOP } from './rebalanceImStop';
import { readJson, writeJson } from '../lib/storage';
import { closingSides, useTrackSubmit } from '../lib/track';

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

const TARGET_KEY = 'crossex.resizeTarget.v1';

/** A typed target, % of max leverage: 1 to 99. */
const targetOf = (text: string): number | null => {
  const pct = Number(text.trim());
  return text.trim() !== '' && Number.isFinite(pct) && pct >= 1 && pct <= 99 ? pct / 100 : null;
};

/** The stored target: null follows the guide. */
const storedTarget = (): string | null => {
  const text = readJson<string>(TARGET_KEY, '', (v) => (typeof v === 'string' ? v : ''));
  return text.trim() === '' ? null : text;
};

/**
 * Delever one pair on one page: the pair, how much, then the orders and the
 * hold.
 * The size is prefilled to bring CrossEx IM used (leverage as a share of
 * max) down to the target: the user guide's buffer by default, or the
 * user's own.
 */
export function DeleverTab({
  pairKey,
  holdMs,
  lock,
  onStarted,
}: {
  pairKey: string | null;
  holdMs?: number;
  lock: string | null;
  onStarted: () => void;
}) {
  const now = useNow(60_000);
  const toast = useToast();
  const start = useStartRebalance();
  const track = useTrackSubmit();
  const wallet = useActiveWallet();
  const { pairs: open, loading, failed, retry } = useOpenPairs();
  const positionsData = usePositions().data;
  const lev = leverageOf(useAccount().data, positionsData);
  // The target box holds the guide's figure until the trader types their own;
  // a typed target that does not parse sizes nothing, never the guide's. A
  // box left blank follows the guide.
  const [targetText, setTargetText] = useState<string | null>(storedTarget);
  const guide = lev?.guideTarget ?? null;
  const debtNote = lev?.forDebt ? t('accounts.resize.debtNote', { pct: pctText(DEBT_TARGET * 100), stop: pctText(IM_STOP * 100) }) : null;
  const ownTarget = targetText !== null && targetText.trim() !== '' ? targetText : null;
  const targetBad = ownTarget !== null && targetOf(ownTarget) === null;
  const target = ownTarget !== null ? targetOf(ownTarget) : guide;
  const [picked, setPicked] = useState<string | null>(pairKey);
  const [typed, setTyped] = useState<string | null>(null);
  const [exec, setExec] = useState<RealizeExec>('maker');
  const pairs = open.filter((p) => p.unit === 'base');
  const pair = pairs.find((p) => p.key === picked) ?? largestIm(pairs);
  const perCoin = pair ? imPerCoinOf(pair, positionsData) : 0;
  const toTarget = lev && target !== null && pair ? sizeToTarget(lev, target, perCoin, pair) : null;
  const targetQty = toTarget !== null && toTarget.qty > 0 ? toTarget.qty : null;
  // IM used already at or under the target: nothing to close for it, so the
  // size falls back to a fifth of the pair.
  const underTarget = lev !== null && target !== null && toTarget === null && lev.imUsd <= target * lev.marginUsd;
  const lotA = useSymbolDetail(pair?.perps[0]?.symbol ?? null).data?.lotSize;
  const lotB = useSymbolDetail(pair?.perps[1]?.symbol ?? null).data?.lotSize;
  const prefill = !pair || targetBad ? '' : targetQty !== null ? closeTextOf(targetQty, pair.size, [lotA, lotB]) : shareText(pair, '20');
  const amountText = typed ?? prefill;
  const { close, error: amountProblem } = pair ? closeOf(pair, amountText) : { close: null, error: null };
  const twap = useTwapInput();
  const maker = useCloseMaker();
  const makerOpts = maker.opts;
  const twapSent = twap.on && !twap.startBlocked ? { ...twap.input, ...(exec === 'maker' ? makerOpts : {}) } : undefined;
  const request = pair !== null && close !== null ? requestOf(pair, close, exec, twapSent) : null;
  const query = useDeleverPlan(request);
  const twapWait = useTwapDefault(twap, query.data && query.data.twapDefault, exec, query.data !== undefined && !query.isPlaceholderData);
  const takerOff = useTwapTakerAfter(maker.taker, twap.on, query.data?.twap?.plan?.takerAfterSec ?? null, twap.input);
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
  const qty = close;
  const pct = qty === null ? 0 : (qty / pair.size) * 100;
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
  const gasRow =
    (plan?.borosCloses ?? 0) > 0 && (plan?.borosGasUsd ?? 0) > 0
      ? [{ label: t('accounts.delever.borosGas', { count: plan?.borosCloses, n: plan?.borosCloses }), usd: plan?.borosGasUsd as number }]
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
        { label: t('accounts.deleverTab.priceImpact'), usd: estimate.impactUsd, hover: t('accounts.deleverTab.priceImpactHover') },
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
    track(() => {
      const legs = plan
        ? [
            ...plan.legs.map((leg) => ({ kind: 'perp' as const, venue: leg.exchange, symbol: leg.symbol, ...closingSides(leg.side), size: leg.closeQty, reduceOnly: true })),
            ...plan.boros.map((b) => ({ kind: 'boros' as const, marketId: b.marketId, ...(b.before === 0 ? {} : closingSides(b.before > 0 ? 'long' : 'short')), size: b.closeSize, reduceOnly: true })),
          ]
        : [];
      const imAfter = (plan?.imUsed ?? []).map((row) => [`imUsedAfter${row.account[0]}${row.account.slice(1).toLowerCase()}`, [row.after, 'pct'] as const]);
      return {
        action: 'delever',
        button: 'delever',
        coin: pair.base,
        legs,
        shown: {
          closeQty: [holdQty, 'coin'], imUsedTarget: [target, 'pct'], tradingFeePerps: [estimate.feePerpsUsd, 'usd'], tradingFeeBoros: [estimate.feeBorosUsd, 'usd'],
          borosGas: [gasUsd, 'usd'], priceImpact: [estimate.impactUsd, 'usd'], totalCost: [estimate.totalUsd + gasUsd, 'usd'], twapDuration: [twapPlan?.durationSec, 'sec'],
          ...Object.fromEntries(imAfter),
        },
        options: { exec, twap: twapPlan !== null, slices: twapPlan?.slices ?? option?.count },
      };
    });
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
              impact={twapBlocked ? null : (plan.priceImpact ?? null)}              waiting={twapWait}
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

  // The whole pair cannot reach the target: say where closing all of it
  // lands, in the plan's own figure once the plan is for the whole pair.
  const crossexAfter = plan && !query.isPlaceholderData && qty === pair.size ? (plan.imUsed.find((row) => row.account === 'CROSSEX')?.after ?? null) : null;
  const cappedAt = toTarget?.capped && lev ? (crossexAfter ?? imUsedAfter(lev, perCoin, pair.size)) : null;
  const editTarget = (text: string | null) => {
    setTargetText(text);
    writeJson(TARGET_KEY, text ?? '');
    setTyped(null);
  };

  return (
    <div className="flex flex-col gap-4">
      {lev && (
        <Field label={t('accounts.resize.leverage')}>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[5px] border border-ink-700 px-3 py-2.5">
            <span className="num text-[13px] text-ink-50">
              {t('accounts.resize.imUsed', { pct: pctText(lev.imUsed * 100), usd: fmtUsd(lev.availableUsd, 0) })}
            </span>
            <label className="flex items-center gap-2 text-[12px] text-ink-300">
              {t('accounts.resize.target')}
              <span
                className={`flex h-8 w-20 items-center gap-1 rounded-[5px] border border-ink-600 px-2 focus-within:border-info ${targetBad ? '!border-rose-500/60' : ''}`}
              >
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label={t('accounts.resize.targetAria')}
                  value={targetText ?? (guide !== null ? pctText(guide * 100) : '')}
                  onChange={(e) => editTarget(e.target.value)}
                  aria-invalid={targetBad || undefined}
                  className="num w-full min-w-0 bg-transparent text-xs font-semibold text-ink-50 outline-none"
                />
                <span className="shrink-0 text-xs text-ink-400">%</span>
              </span>
              {t('accounts.resize.ofMax')}
            </label>
          </div>
          {underTarget && typed === null && target !== null && (
            <p className="num text-[11.5px] text-ink-400">{t('accounts.resize.underTarget', { pct: pctText(target * 100) })}</p>
          )}
          {(targetBad || guide !== null) && (
            <p className="num flex flex-wrap items-center gap-x-2 text-[11.5px] text-ink-400">
              {targetBad && <span className="text-guava">{t('accounts.resize.targetBad')}</span>}
              {ownTarget === null && guide !== null && (debtNote ?? t('accounts.resize.guideNote', { pct: pctText(guide * 100) }))}
              {ownTarget !== null && guide !== null && (
                <button type="button" className="btn-link" onClick={() => editTarget(null)}>
                  {debtNote ?? t('accounts.resize.useGuide', { pct: pctText(guide * 100) })}
                </button>
              )}
            </p>
          )}
        </Field>
      )}
      <Field label={t('accounts.deleverTab.pair')}>
        <PairPicker
          rows={pairs.map((p) => pairPickerRowOf(p, now / 1000))}
          value={pair.key}
          onChange={(key) => {
            const next = pairs.find((p) => p.key === key);
            const lit = litShare(pair, amountText);
            setPicked(key);
            setTyped(next && lit ? shareText(next, lit) : null);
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
          suffix={qty !== null ? t('accounts.deleverTab.sizeSuffix', { coin: pair.base, pct: pctText(pct) }) : pair.base}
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
        {/* IM used after is the plan's row below, said once. */}
        {cappedAt !== null && <p className="num text-[11.5px] text-gold">{t('accounts.resize.capped', { to: pctText(cappedAt * 100) })}</p>}
      </Field>
      {planBody()}
    </div>
  );
}
