/**
 * The ONE execute affordance — replaces the review modal for every path.
 *
 * Hold-to-confirm button (the modal's 800ms gate, now inline) + a hover review
 * card (the modal's per-leg rows/totals, fed by a live preview) + the execute
 * mutation. The maker/qty pricing is resolved at CONFIRM from the freshest
 * preview, never frozen at click.
 *
 * Two shapes, inferred from the actions:
 *  - EAGER (a leg carries `notional`, e.g. the tickets): a resolved preview is
 *    REQUIRED — confirm stamps `finalizeActions(previews)` and is gated on the
 *    preview being present, fresh (<10s), and violation-free. The caller already
 *    runs this preview for its own summary box; sharing the `scope` dedupes it.
 *  - LAZY (no `notional` — closes, server-built remediation): the raw actions are
 *    already execute-ready, so confirm works immediately and the preview is a
 *    hover-gated decoration (it still blocks on any violation it surfaces).
 *
 * Idempotency: one basketId per staged intent, generated on first confirm and
 * REUSED across error-retries (the server dedupes on it, so a lost-response
 * resend is a no-op), cleared only on a 202 (and, for a prefixed hedge id, on a 4xx refusal).
 * A control with `beforeSend` mints a new id on every press: its caller settles saved ids first.
 */
import { Check, X } from 'lucide-react';
import { useMutation } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Trans, useTranslation } from 'react-i18next';
import { ApiError, postJson } from '../api/client';
import { submitHeader } from '../api/submitHeader';
import { perpPreviewLegs, useTrackBlocked, useTrackSimulationError, useTrackSubmit, type BlockedPress, type ShownMap } from '../lib/track';
import { liveTwapsOf, useAccount, usePositions, useRebalance, useStartTwap, useTwaps } from '../api/queries';
import type { ActionInput, DealRequest, DealResponse, PreviewResult, RebalanceJob, TwapPlanView, TwapRunView } from '../api/types';
import { HoldToConfirmButton } from '../components/HoldToConfirmButton';
import { ResultBox } from '../components/ResultBox';
import { Spinner } from '../components/Spinner';
import { SymbolCell } from '../components/VenueChip';
import { fmtUsd, groupedExact, parseSymbol, prettyVenue, qtyGrouped, sigGrouped } from '../lib/fmt';
import { uuid } from '../lib/uuid';
import { useNow } from '../lib/useNow';
import { dealFromActions, twapStartFrom, type DealOpts } from './deal';
import { finalizeActions } from './finalize';
import { clearPendingBasket, readPendingBasket, writePendingBasket } from './pendingBasket';
import { ActionKindChip, estFeeOf, estimateMargin, feeText, SlippageBadge, ViolationList } from './previewBits';
import { useTradeFlow } from './TradeFlow';
import { t as i18nT } from '../i18n';
import { liveRunJob, twapSymbolsOf } from './twapJob';
import { useRebalanceOpener } from '../panels/rebalanceOpener';
import { usePreviewDebounced } from './usePreview';
import { withinTrackedDrift } from './trackedPriceDrift';
import { useActiveWallet } from '../panels/trackedAddress';
import type { RunRef } from './RunPanel';

const STALE_MS = 10_000;

type TwapLockKey = 'running' | 'paused' | 'error' | 'errorOrders';

const LOCK_TEXT = {
  running: 'trade.twap.lock.running',
  paused: 'trade.twap.lock.paused',
  error: 'trade.twap.lock.error',
  errorOrders: 'trade.twap.lock.errorOrders',
} as const;

const ERROR_HALTS: readonly (TwapRunView['haltKind'] | undefined)[] = ['error', 'hedge-margin'];

/** What holds the button back, and the run its View link opens. */
type RunLock =
  | { kind: 'twap'; key: TwapLockKey; job: TwapRunView }
  | { kind: 'clash'; symbol: string; job: TwapRunView }
  | { kind: 'clashRun'; symbol: string; job: RebalanceJob }
  | { kind: 'clearDebt'; job: RebalanceJob };

function twapLockKeyOf(job: TwapRunView): TwapLockKey {
  const childLive = job.child != null && job.child.mode !== 'DONE';
  // As the server words it: a halt that is not an error (a pause, a restart,
  // a sleep) is paused, even with its slice still live.
  if (job.status === 'halted') {
    if (!ERROR_HALTS.includes(job.haltKind)) return 'paused';
    return childLive ? 'error' : 'errorOrders';
  }
  return job.paused && !childLive ? 'paused' : 'running';
}

/** The contracts a live Realize or Delever trades. */
const rebalanceSymbolsOf = (job: RebalanceJob): string[] =>
  job.kind === 'delever' ? (job.delever?.legs ?? []).map((leg) => leg.symbol) : job.kind === 'realize' ? (job.realize?.legs ?? []).map((leg) => leg.symbol) : [];

/**
 * A plain order waits for any live TWAP, as the server refuses it. A TWAP
 * start waits for a live Clear debt run (a Move or a Realize), whatever it
 * trades, and for a live run on one of its own contracts: TWAPs and a
 * Delever on other contracts run side by side.
 */
export function runLockOf(twaps: readonly TwapRunView[], rebalance: RebalanceJob | null, startSymbols: readonly string[] | null): RunLock | null {
  if (startSymbols === null) {
    const job = twaps[0];
    return job ? { kind: 'twap', key: twapLockKeyOf(job), job } : null;
  }
  const run = liveRunJob(rebalance);
  if (run && (run.kind === 'move' || run.kind === 'realize' || run.kind === undefined)) return { kind: 'clearDebt', job: run };
  for (const job of twaps) {
    const symbol = twapSymbolsOf(job).find((candidate) => startSymbols.includes(candidate));
    if (symbol) return { kind: 'clash', symbol, job };
  }
  const symbol = run ? rebalanceSymbolsOf(run).find((candidate) => startSymbols.includes(candidate)) : undefined;
  return run && symbol ? { kind: 'clashRun', symbol, job: run } : null;
}

function lockTextOf(lock: RunLock): string {
  if ((lock.kind === 'twap' || lock.kind === 'clash') && lock.job.twap?.singleClose) {
    return i18nT('trade.twap.run.onceLocked');
  }
  if (lock.kind === 'twap') return i18nT(LOCK_TEXT[lock.key]);
  if (lock.kind === 'clearDebt') return i18nT(lock.job.status === 'halted' ? 'trade.twap.lock.clearDebtHalted' : 'trade.twap.lock.clearDebt');
  const { pair, exchange } = parseSymbol(lock.symbol);
  const values = { pair, venue: prettyVenue(exchange) };
  if (lock.kind === 'clash') return i18nT('trade.twap.lock.clash', values);
  return i18nT(lock.job.kind === 'realize' ? 'trade.twap.lock.clashRealize' : 'trade.twap.lock.clashDelever', values);
}

interface Props {
  /** react-query preview scope — match the caller's own ticket preview to dedupe. */
  scope: string;
  /** Preview-shaped actions (NEVER with execute-only fields like pegToTouch). */
  actions: ActionInput[] | null;
  tone?: 'green' | 'red' | 'cyan' | 'buy' | 'sell';
  label: ReactNode;
  /** Only fetch the preview while hovered (for closes / server-built actions). */
  lazyPreview?: boolean;
  /** Inject execute-only fields into the finalized payload (e.g. maker pegToTouch). */
  decorate?: (actions: ActionInput[]) => ActionInput[];
  /** Extra display line in the hover card (e.g. leverage / peg note). */
  detail?: ReactNode;
  /** Fired after a successful 202 (e.g. bump the ticket's pairGroup nonce). */
  onExecuted?: () => void;
  onSent?: () => void;
  onBusyChange?: (busy: boolean) => void;
  /** Stable identity of the USER'S intent — a change to it mints a fresh
   * basketId (so an edited order after a lost response isn't deduped against the
   * original). Defaults to the serialized actions. Callers whose `actions`
   * mutate on their own WITHOUT a real edit (e.g. the maker price auto-tracking
   * the touch every preview cycle) MUST pass a key that excludes that churn, or
   * a genuine same-intent retry would mint a new id and risk a double-execute. */
  intentKey?: string;
  /** Caller-specific gate on top of the preview gating (e.g. maker price not yet
   * tracked) — blocks confirm without blocking the preview that fills it. */
  extraDisabled?: boolean;
  previewOpts?: { debounceMs?: number; refetchInterval?: number };
  /**
   * Keep Execute armed while the ONLY change is the auto-tracked maker price,
   * moved by at most this fraction since the shown preview. Pass it only while
   * the price tracks the book; a typed price is the user's and re-previews.
   */
  trackedPriceTolerance?: number;
  className?: string;
  buttonClassName?: string;
  /** Test hook only — the product gate stays at 800ms. */
  holdMs?: number;
  /** Set false when the caller's own summary already reviews the legs (the pair
   * ticket) — the hover review card is then redundant. Execution errors still
   * open the card: they must never be silent. */
  hoverCard?: boolean;
  dealOpts?: DealOpts;
  singleCloseSpread?: number;
  twap?: { plan: TwapPlanView; blocked: boolean; maxCloseSpread?: number } | null;
  /** The form shows the run in its own place. Without it the run opens in
   * its own window. */
  onRun?: (run: RunRef) => void;
  /** Numbers the host's own summary shows, recorded with the press. */
  trackShown?: ShownMap;
  idPrefix?: string;
  offText?: string | null;
  working?: boolean;
  sendingText?: ReactNode;
  beforeSend?: () => Promise<Pick<DealRequest, 'collateral'> | null>;
  onSendFailed?: (failure: SendFailure) => void;
}

export type SendFailure = { kind: 'refused'; message: string } | { kind: 'lost'; message: string; id: string; resend: () => void };

const refusedForSure = (err: unknown): boolean =>
  err instanceof ApiError && err.httpStatus !== undefined && err.httpStatus >= 400 && err.httpStatus < 500;

/** The control a press came from, named by the host's scope. */
const buttonOf = (scope: string): string =>
  scope === 'ticket-pair'
    ? 'pair-ticket'
    : scope === 'ticket-single'
      ? 'single-ticket'
      : scope.startsWith('close-both-')
        ? 'close-perp-pair'
        : scope.startsWith('close-')
          ? 'close-perp'
          : 'perp-ticket';

export function ExecuteControl({
  scope,
  actions,
  tone = 'cyan',
  label,
  lazyPreview = false,
  decorate,
  detail,
  onExecuted,
  onSent,
  onBusyChange,
  intentKey,
  extraDisabled = false,
  previewOpts,
  trackedPriceTolerance,
  className,
  buttonClassName,
  holdMs,
  hoverCard = true,
  dealOpts,
  singleCloseSpread,
  twap = null,
  onRun,
  trackShown,
  idPrefix,
  offText = null,
  working = false,
  sendingText,
  beforeSend,
  onSendFailed,
}: Props) {
  const { t } = useTranslation();
  const flow = useTradeFlow();
  // View-only shows every position but trades none of them.
  const viewOnly = useActiveWallet().viewOnly;
  const account = useAccount();
  const positions = usePositions();
  const now = useNow(1_000);
  const twaps = useTwaps();
  const rebalance = useRebalance();
  const openRebalance = useRebalanceOpener();
  const managedRun = twap !== null || singleCloseSpread !== undefined;
  const startSymbols = managedRun ? (actions ?? []).map((action) => action.symbol) : null;
  const lock = runLockOf(liveTwapsOf(twaps.data), rebalance.data?.job ?? null, startSymbols);
  const lockUnknown = twaps.isError && !twaps.data;
  const showRun = (run: RunRef) => (onRun ? onRun(run) : flow.openRun(run));
  const startTwap = useStartTwap();
  const track = useTrackSubmit();
  const trackBlocked = useTrackBlocked();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [hovering, setHovering] = useState(false);
  const basketIdRef = useRef<string | null>(null);
  // The intent (resetKey) whose POST is currently in flight — captured at
  // confirm, NOT read from the render scope in onSuccess: the user can edit the
  // ticket while the request is pending, and clearing the EDITED key would
  // leave the original intent's now-executed id in the pending store, where a
  // later identical ticket would recover it and be deduped into the OLD deal.
  const inflightIntentRef = useRef('');
  // A SINGLE resting limit order is a plain order, not a process to supervise:
  // no hedge leg, no deadline, nothing to babysit. It should not drag the user
  // into the deal view — it belongs in Open Orders like any other limit order.
  const restingOnlyRef = useRef(false);
  const placedSummaryRef = useRef<string | null>(null);
  const [placedResting, setPlacedResting] = useState<string | null>(null);
  /** The server answered `duplicate: true`: this confirm matched an earlier
   * submission and placed nothing new. Said out loud — the Boros ticket does
   * the same for `replayed` — because the ticket clearing itself and the deal
   * view opening otherwise read as "your order went out just now". */
  const [replayedDeal, setReplayedDeal] = useState<string | null>(null);

  // Lazy previews only run while the card is shown; eager previews run always so
  // the button is armed the moment the ticket is complete.
  const previewActions = lazyPreview && !hovering ? null : actions;
  const preview = usePreviewDebounced(scope, previewActions, {
    debounceMs: previewOpts?.debounceMs ?? 400,
    refetchInterval: previewOpts?.refetchInterval ?? 3_000,
    twap: twap ? { durationSec: twap.plan.durationSec, slices: twap.plan.slices } : undefined,
    tolerate:
      trackedPriceTolerance !== undefined
        ? (shown, current) => withinTrackedDrift(shown, current, trackedPriceTolerance)
        : undefined,
  });
  const previews = preview.previews;

  const execute = useMutation({
    mutationFn: (body: Parameters<typeof postJson>[1] & { id: string }) =>
      postJson<DealResponse>('/deals', body, submitHeader()),
    onSuccess: (r) => {
      basketIdRef.current = null; // intent completed — next confirm is a new deal
      // Clear ONLY the intent this success belongs to — other ExecuteControl
      // instances may have their own unresolved ids pending in the same store,
      // and wiping those would re-open their double-execute window.
      clearPendingBasket(inflightIntentRef.current);
      onExecuted?.();
      setReplayedDeal(r.duplicate ? r.id : null);
      if (restingOnlyRef.current) setPlacedResting(placedSummaryRef.current);
      else showRun({ kind: 'deal', ids: [r.id] });
    },
    onError: (err, deal) => {
      const message = err instanceof ApiError ? err.message : (err as Error).message;
      if (!refusedForSure(err)) {
        onSendFailed?.({ kind: 'lost', message, id: deal.id, resend: () => execute.mutate(deal) });
        return;
      }
      if (idPrefix) {
        basketIdRef.current = null;
        clearPendingBasket(inflightIntentRef.current);
      }
      onSendFailed?.({ kind: 'refused', message });
    },
  });

  /**
   * The split close: two single-leg deals, posted in order, one intent.
   *
   * Each leg's OUTCOME is recorded as it lands, so a failure on the second
   * leg is reported beside a first leg that already closed — the hedge is
   * then half gone, and one error string in a hover card did not say so.
   */
  const [splitLegs, setSplitLegs] = useState<
    Array<{ symbol: string; state: 'sent' | 'done' | 'failed'; message?: string }>
  >([]);
  const executeSplit = useMutation({
    mutationFn: async (deals: Array<Parameters<typeof postJson>[1] & { id: string; a: { symbol: string } }>) => {
      const out: DealResponse[] = [];
      // Both deals come from one press.
      const press = submitHeader();
      setSplitLegs(deals.map((d) => ({ symbol: d.a.symbol, state: 'sent' })));
      for (let i = 0; i < deals.length; i += 1) {
        try {
          out.push(await postJson<DealResponse>('/deals', deals[i], press));
          setSplitLegs((prev) => prev.map((l, k) => (k === i ? { ...l, state: 'done' } : l)));
        } catch (err) {
          const message = err instanceof ApiError ? err.message : (err as Error).message;
          setSplitLegs((prev) =>
            prev.map((l, k) => (k === i ? { ...l, state: 'failed', message } : k > i ? { ...l, state: 'failed', message: t('trade.execute.notSent') } : l)),
          );
          throw err;
        }
      }
      return out;
    },
    onSuccess: (rs) => {
      basketIdRef.current = null;
      clearPendingBasket(inflightIntentRef.current);
      onExecuted?.();
      setReplayedDeal(rs.every((r) => r.duplicate) && rs.length > 0 ? rs.map((r) => r.id).join(', ') : null);
      if (rs.length > 0) showRun({ kind: 'deal', ids: rs.map((r) => r.id) });
    },
  });

  const [checking, setChecking] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const sending = checking || execute.isPending || executeSplit.isPending || startTwap.isPending;
  useEffect(() => {
    onBusyChange?.(sending);
    return () => onBusyChange?.(false);
  }, [sending, onBusyChange]);

  // A CHANGED intent must mint a fresh basketId: an id retained after a lost-
  // response error would otherwise be reused with EDITED actions, which the
  // server dedupes against the original — silently dropping the edit and
  // surfacing the wrong basket. But the key must track the USER'S intent, not
  // incidental churn: the maker price auto-tracks the touch every preview cycle,
  // and if that reset the id, a genuine same-intent retry would mint a new id
  // and DOUBLE-EXECUTE (the server can't dedupe two different ids). So callers
  // with self-mutating actions pass an intentKey that excludes that churn.
  const resetKey = intentKey ?? (actions ? JSON.stringify(actions) : '');
  const pendingKey = idPrefix && resetKey ? `${idPrefix}${resetKey}` : resetKey;
  useEffect(() => {
    // Recover an id whose POST never resolved, so a remount (the Single/Pair
    // toggle unmounts this component outright) or a page reload still resends
    // the SAME id and the server dedupes it. Scoped to this exact intent, so an
    // edited ticket still mints a fresh one; null whenever there is nothing
    // pending, which is the previous behaviour.
    basketIdRef.current = readPendingBasket(pendingKey);
    // Deliberately NOT clearing the "placed" receipt here: the ticket clears
    // ITSELF on success (onExecuted), which changes resetKey in the very cycle
    // the receipt is set — so clearing on resetKey wiped it instantly. The
    // receipt is cleared when the next order is confirmed, so it stays on
    // screen until the user actually does something else.
  }, [pendingKey]);

  // Every deal shape needs the CURRENT preview at confirm (closes get side/qty
  // from the resolver), so the preview gate applies to all actions now.
  const needsPreview = (actions ?? []).length > 0;
  // The age of what is SHOWN: a tolerated tick keeps the previous key's result
  // on screen, and it is that result's age the stale gate must judge.
  const ageMs = preview.shownAt > 0 ? Math.max(0, now - preview.shownAt) : Infinity;
  const stale = needsPreview && ageMs > STALE_MS;
  const previewMissing = needsPreview && (!previews || preview.estimating || preview.isError || stale);
  const hasViolations = previews?.some((p) => p.violations.length > 0) ?? false;

  // Money-safety: block confirm when the basket's estimated margin exceeds available
  // (the same shortfall the server preflight rejects — this just spares the round-trip
  // and explains why). Only when the estimate is CONFIDENT (every open leg has a known
  // leverage), so a fallback-to-1x guess can't false-block.
  //
  // `required > 0` is load-bearing: an all-close basket requires 0, and 0 still "exceeds"
  // a NEGATIVE availableMargin (which CrossEx reports when a sub-account borrows against
  // the others) — that blocked every close on the account that most needs to close.
  const available = Number(account.data?.availableMargin ?? NaN);
  const margin = previews
    ? estimateMargin(previews, positions.data?.positions, account.data?.positionMode)
    : { required: 0, gateRequired: 0, confident: false };
  // Gate on the server's threshold (IM × buffer + fee reserve), not the raw IM
  // the ticket displays — the raw figure let a basket through that the
  // preflight then refused.
  const marginBlocked =
    Boolean(previews) && margin.confident && Number.isFinite(available) && margin.gateRequired > 0 && margin.gateRequired > available;
  // The confirmed intent must map onto a deal shape the engine models (probe
  // with a placeholder id) — an unmappable shape must disable, not no-op.
  const probeActions = previews ? (decorate ? decorate(finalizeActions(previews)) : finalizeActions(previews)) : null;
  /**
   * Two closes of DIFFERENT sizes cannot be one deal — a DealRequest carries
   * a single qty for both legs — but each is a perfectly good single-leg
   * reduce-only deal, so the intent runs as two. Only closes: an open pair
   * genuinely needs the hedge loop that one deal buys.
   */
  const splitClose =
    !managedRun &&
    !!actions &&
    !!previews &&
    !!probeActions &&
    !preview.estimating &&
    actions.length === 2 &&
    actions.every((a) => a.kind === 'close-position') &&
    dealFromActions('probe-0', probeActions, previews, dealOpts) === null &&
    dealFromActions('probe-a', [probeActions[0]], [previews[0]]) !== null &&
    dealFromActions('probe-b', [probeActions[1]], [previews[1]]) !== null;
  const mappable =
    !actions ||
    !previews ||
    preview.estimating ||
    !probeActions ||
    dealFromActions('probe-0', probeActions, previews, dealOpts) !== null ||
    splitClose;
  const disabled =
    !actions ||
    viewOnly ||
    extraDisabled ||
    offText !== null ||
    working ||
    sending ||
    (twap?.blocked ?? false) ||
    previewMissing ||
    hasViolations ||
    marginBlocked ||
    !mappable;

  const blocked = (stage: BlockedPress['stage'], code: string, message?: string | null, more?: Partial<BlockedPress>) =>
    trackBlocked(() => ({
      button: buttonOf(scope),
      stage,
      code,
      message,
      coin: previews?.[0] ? parseSymbol(previews[0].symbol).base || null : null,
      ...more,
    }));

  /** The first gate that holds the button, as the ticket shows it. */
  const onBlockedPress = () => {
    if (sending) return;
    const violation = previews?.flatMap((p) => p.violations)[0];
    if (!actions) blocked('press', 'no-order');
    else if (viewOnly) blocked('press', 'view-only');
    else if (twap?.blocked) blocked('press', 'twap-blocked');
    else if (previewMissing) blocked('press', preview.isError ? 'preview-failed' : stale ? 'stale-preview' : 'estimating');
    else if (violation) blocked('press', violation.code, violation.message);
    else if (marginBlocked) blocked('press', 'margin', null, { marginRequired: margin.gateRequired, availableMargin: available });
    else if (!mappable) blocked('press', 'unmappable');
    else if (extraDisabled || offText !== null) blocked('press', 'ticket-blocked');
  };

  useTrackSimulationError(buttonOf(scope), preview.isError ? preview.error : null, {
    coin: previews?.[0] ? parseSymbol(previews[0].symbol).base || null : null,
    active: Boolean(actions),
    fallbackCode: 'preview-failed',
  });

  const onConfirm = () => {
    if (!actions || !previews || preview.estimating) {
      // Deal mapping needs the CURRENT preview.
      blocked('send', 'estimating');
      return;
    }
    if (!beforeSend) {
      send(previews);
      return;
    }
    setChecking(true);
    void beforeSend()
      .catch(() => null)
      .then((more) => {
        if (!mounted.current) return;
        setChecking(false);
        if (!more) return;
        basketIdRef.current = null;
        send(previews, more);
      });
  };

  const send = (previews: PreviewResult[], more: Pick<DealRequest, 'collateral'> = {}) => {
    if (!basketIdRef.current) basketIdRef.current = `${idPrefix ?? ''}${uuid()}`;
    // Persist BEFORE the request leaves: the response is exactly what can go
    // missing, so the id has to survive independently of it.
    inflightIntentRef.current = pendingKey;
    writePendingBasket(pendingKey, basketIdRef.current);
    // Stamp resolver qty/price from the preview, apply confirm-time decorations
    // (pegToTouch), then map the confirmed intent onto the deal contract.
    const base = finalizeActions(previews);
    const decorated = decorate ? decorate(base) : base;
    const mapped = dealFromActions(basketIdRef.current, decorated, previews, dealOpts);
    const deal = mapped && { ...mapped, ...more };
    const press = (sent: DealRequest) =>
      track(() => ({
        action: twap ? 'twap' : sent.a.reduceOnly ? 'close' : 'open',
        button: buttonOf(scope),
        coin: parseSymbol(sent.a.symbol).base || null,
        legs: perpPreviewLegs(previews),
        shown: {
          sizeUsd: [Math.max(0, ...previews.map((p) => p.estNotional)), 'usd'],
          feesUsd: [previews.reduce((sum, p) => sum + (p.fees?.est.taker ?? p.fees?.est.maker ?? 0), 0), 'usd'],
          slippageBp: [Math.max(0, ...previews.map((p) => (p.fillEstimate?.slippagePct ?? 0) * 100)), 'bp'],
          marginRequired: [margin.confident ? margin.required : null, 'usd'],
          availableMargin: [available, 'usd'],
          ...trackShown,
        },
        options: {
          execution: sent.execution,
          makerLeg: sent.makerLeg,
          takerAfterSec: sent.timeoutSec,
          repegBehindBp: sent.repegBehindBp,
          slippagePct: sent.clipBandPct,
          twap: twap !== null,
          slices: twap?.plan.slices,
          durationSec: twap?.plan.durationSec,
        },
        warnings: previews.flatMap((p) => p.warnings),
      }));
    if (twap || singleCloseSpread !== undefined) {
      if (!deal) {
        blocked('send', 'unmappable');
        return;
      }
      press(deal);
      const clientId = basketIdRef.current;
      setPlacedResting(null);
      setReplayedDeal(null);
      onSent?.();
      const { id: _id, ...ticket } = deal;
      const request = twap
        ? { ...twapStartFrom(deal, twap.plan, clientId), maxCloseSpread: twap.maxCloseSpread }
        : { clientId, deal: ticket, maxCloseSpread: singleCloseSpread! };
      startTwap.mutate(request, {
        onSuccess: (r) => {
          basketIdRef.current = null;
          clearPendingBasket(inflightIntentRef.current);
          onExecuted?.();
          showRun({ kind: 'twap', jobId: r.id });
        },
      });
      return;
    }
    if (!deal && splitClose) {
      // Two single-leg deals under ONE basket: ids derived from the basket id
      // so a retry after a lost response re-sends the same two ids and the
      // server dedupes each leg. The pending record clears only once both
      // have landed (see executeSplit.onSuccess).
      const a = dealFromActions(`${basketIdRef.current}-a`, [decorated[0]], [previews[0]]);
      const b = dealFromActions(`${basketIdRef.current}-b`, [decorated[1]], [previews[1]]);
      if (!a || !b) {
        blocked('send', 'unmappable');
        return;
      }
      press(a);
      restingOnlyRef.current = false;
      placedSummaryRef.current = null;
      setPlacedResting(null);
      setReplayedDeal(null);
      onSent?.();
      executeSplit.mutate([a, b]);
      return;
    }
    if (!deal) {
      // Unmappable shape: the button was disabled anyway.
      blocked('send', 'unmappable');
      return;
    }
    // `b` is OMITTED for a single leg, not set to null — hence ?? null.
    restingOnlyRef.current = (deal.b ?? null) === null && deal.execution === 'maker';
    placedSummaryRef.current = restingOnlyRef.current
      ? t('trade.execute.placedSummary', {
          side: deal.a.side === 'BUY' ? t('trade.single.buy') : t('trade.single.sell'),
          qty: deal.qty,
          base: parseSymbol(deal.a.symbol).base,
          price: deal.price,
        })
      : null;
    setPlacedResting(null);
    setReplayedDeal(null);
    onSent?.();
    press(deal);
    execute.mutate(deal);
  };

  const anyError = execute.error ?? executeSplit.error ?? startTwap.error;
  const errMsg =
    anyError instanceof ApiError ? anyError.message : (anyError as Error | null)?.message ?? null;
  const cardOpen = lock === null && ((hoverCard && hovering) || (execute.isError && !onSendFailed) || executeSplit.isError || startTwap.isError);

  return (
    <div
      ref={wrapRef}
      className={`relative ${className ?? ''}`}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
      onFocusCapture={() => setHovering(true)}
      onBlurCapture={() => setHovering(false)}
    >
      {lock !== null ? (
        <p role="status" className="flex flex-wrap items-baseline gap-x-2 text-xs text-ink-400">
          {lockTextOf(lock)}
          <button
            type="button"
            className="btn-link"
            onClick={() => (lock.kind === 'clashRun' || lock.kind === 'clearDebt' ? openRebalance() : flow.openRun({ kind: 'twap', jobId: lock.job.id }))}
          >
            {t('trade.recovery.view')}
          </button>
        </p>
      ) : (
        <HoldToConfirmButton tone={tone} disabled={disabled} holdMs={holdMs} onConfirm={onConfirm} onBlockedPress={onBlockedPress} className={buttonClassName}>
          {sending || working ? (
            <span className="inline-flex items-center gap-1.5">
              <Spinner className="h-3.5 w-3.5" /> {sending ? (sendingText ?? t('trade.execute.executing')) : (offText ?? label)}
            </span>
          ) : (
            (offText ?? label)
          )}
        </HoldToConfirmButton>
      )}
      {lockUnknown && <p role="status" className="mt-1 text-[11px] text-amber-200">{t('trade.twap.lock.unknown')}</p>}
      {viewOnly && <p className="mt-1 text-[11px] text-ink-400">{t('trade.execute.viewOnly')}</p>}
      {placedResting && (
        <div className="relative mt-1">
          <ResultBox
            tone="done"
            title={t('trade.execute.placedTitle')}
            lines={[placedResting, t('trade.execute.placedLine')]}
          />
          <button
            type="button"
            aria-label={t('common.dismiss')}
            className="absolute right-2 top-2 px-1 leading-none text-grass/70 transition-colors hover:text-grass"
            onClick={() => setPlacedResting(null)}
          >
            <X size={12} aria-hidden />
          </button>
        </div>
      )}
      {replayedDeal && (
        <div role="status" className="mt-1 flex items-start gap-2 rounded border border-amber-500/30 bg-amber-500/[0.06] px-2 py-1.5 text-[11px] leading-relaxed text-amber-200">
          <span>
            <Trans
              i18nKey="trade.execute.replayed"
              values={{ id: replayedDeal }}
              components={{ n: <span className="num" /> }}
            />
          </span>
          <button
            type="button"
            aria-label={t('common.dismiss')}
            className="px-1 leading-none text-amber-400/70 transition-colors hover:text-amber-200"
            onClick={() => setReplayedDeal(null)}
          >
            <X size={12} aria-hidden />
          </button>
        </div>
      )}
      {lock === null && marginBlocked && (
        <div role="alert" className="mt-1 text-[11px] text-rose-400">
          {t('trade.execute.marginBlocked', {
            required: fmtUsd(margin.gateRequired),
            available: Number.isFinite(available) ? fmtUsd(available) : '—',
          })}
        </div>
      )}
      {lock === null && !mappable && (
        <div role="alert" className="mt-1 text-[11px] text-amber-400">
          {t('trade.execute.notMappable')}
        </div>
      )}
      {splitClose && splitLegs.length === 0 && (
        <div className="mt-1 text-[11px] text-ink-400">
          {t('trade.execute.splitNote')}
        </div>
      )}
      {splitLegs.some((l) => l.state === 'failed') && (
        <div role="alert" className="mt-1 flex flex-col gap-0.5 text-[11px]">
          {splitLegs.map((l) => (
            <div key={l.symbol} className={l.state === 'done' ? 'text-emerald-300' : l.state === 'failed' ? 'text-rose-300' : 'text-ink-400'}>
              {l.state === 'done' ? <Check size={12} aria-hidden className="inline" /> : l.state === 'failed' ? <X size={12} aria-hidden className="inline" /> : '…'} {l.state === 'done'
                ? t('trade.execute.legClosed', { venue: parseSymbol(l.symbol).exchange })
                : l.state === 'failed'
                  ? t('trade.execute.legNotClosed', {
                      venue: parseSymbol(l.symbol).exchange,
                      reason: l.message ?? t('trade.execute.failed'),
                    })
                  : t('trade.execute.legSending', { venue: parseSymbol(l.symbol).exchange })}
            </div>
          ))}
          {splitLegs.some((l) => l.state === 'done') && (
            <div className="text-amber-400">
              {t('trade.execute.halfHedged')}
            </div>
          )}
        </div>
      )}
      {cardOpen && (
        <HoverCard
          anchorRef={wrapRef}
          previews={previews}
          estimating={preview.estimating}
          isError={preview.isError}
          ageMs={ageMs}
          available={available}
          marginRequired={margin.required}
          marginExceeds={marginBlocked}
          detail={detail}
          execError={errMsg}
          errorOnly={!hoverCard}
        />
      )}
    </div>
  );
}

/** The read-only review popover — fixed + portaled so no overflow ancestor
 * (the deal modal body, a table cell, the close popover) can clip it.
 * Opens upward, right-aligned to the button. */
function HoverCard({
  anchorRef,
  previews,
  estimating,
  isError,
  ageMs,
  available,
  marginRequired,
  marginExceeds,
  detail,
  execError,
  errorOnly,
}: {
  anchorRef: React.RefObject<HTMLElement>;
  previews: PreviewResult[] | undefined;
  estimating: boolean;
  isError: boolean;
  ageMs: number;
  available: number;
  marginRequired: number;
  marginExceeds: boolean;
  detail: ReactNode;
  execError: string | null;
  /** The caller's own panel reviews the legs. Its rows can differ from the raw
   * preview (a maker close rests one leg; the preview prices both as IOC), so
   * an error card must not repeat them. */
  errorOnly: boolean;
}) {
  const { t } = useTranslation();
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null);
  useLayoutEffect(() => {
    const reposition = () => {
      const el = anchorRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      setPos({ left: Math.max(8, r.right - 320), bottom: window.innerHeight - r.top + 8 });
    };
    reposition();
    // Fixed positioning is viewport-relative, so a scroll/resize while the card
    // is held open (e.g. by an execute error) must re-anchor it to the button.
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
    return () => {
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', reposition);
    };
  }, [anchorRef]);
  if (!pos) return null;

  const fees = previews ? previews.reduce((s, p) => s + estFeeOf(p), 0) : 0;

  return createPortal(
    <div
      role="tooltip"
      className="fixed z-[55] w-[320px] rounded-xl border border-ink-600 bg-ink-900 p-3 text-xs"
      style={{ left: pos.left, bottom: pos.bottom }}
    >
      {execError && (
        <div role="alert" className="mb-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-rose-300">
          {execError}
        </div>
      )}
      {errorOnly ? (
        detail && <div className="text-[11px] text-ink-400">{detail}</div>
      ) : (
        <>
      <div className="mb-1.5 flex items-center justify-between text-[12px] font-normal text-ink-300">
        <span>{t('trade.execute.review')}</span>
        <span className="num">
          {isError
            ? t('pairTicket.bits.previewFailed')
            : estimating
              ? t('common.refreshing')
              : Number.isFinite(ageMs)
                ? t('trade.execute.secondsAgo', { s: Math.floor(ageMs / 1000) })
                : '—'}
        </span>
      </div>
      {previews ? (
        <div className="flex flex-col gap-1.5">
          {previews.map((p) => (
            <div key={p.index} className="flex flex-col gap-0.5 border-t border-ink-800 pt-1.5 first:border-0 first:pt-0">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5">
                  <ActionKindChip input={p.input} />
                  <SymbolCell symbol={p.symbol} />
                </span>
                <span className="num text-ink-100">{p.qty ? qtyGrouped(p.qty) : '—'}</span>
              </div>
              <div className="flex items-center justify-between gap-2 text-[11px] text-ink-400">
                <span className="num">
                  {p.type === 'MARKET'
                    ? t('trade.execute.mkt')
                    : p.input.kind === 'close-position'
                      ? t('trade.execute.iocAt', { price: p.price ? groupedExact(p.price) : '—' })
                      : t('trade.execute.lmtAt', {
                          price: p.price ? groupedExact(p.price) : '—',
                          tif: p.tif && p.tif !== 'GTC' ? ` ${p.tif}` : '',
                        })}
                  {p.fillEstimate && (
                    <>
                      {' · '}
                      {sigGrouped(p.fillEstimate.avgPrice)} <SlippageBadge est={p.fillEstimate} />
                    </>
                  )}
                </span>
                <span className="num">{feeText(p.fees)}</span>
              </div>
              {(p.violations.length > 0 || p.warnings.length > 0) && (
                <ViolationList violations={p.violations} warnings={p.warnings} />
              )}
            </div>
          ))}
          <div className="mt-1 flex flex-wrap items-center justify-between gap-x-4 gap-y-0.5 border-t border-ink-800 pt-1.5 text-[11px] text-ink-400">
            <span>
              <Trans
                i18nKey="trade.execute.sumFees"
                values={{ fees: fmtUsd(fees, 4) }}
                components={{ n: <span className="num text-ink-100" /> }}
              />
            </span>
            <span>
              <Trans
                i18nKey="trade.execute.marginOf"
                values={{ required: fmtUsd(marginRequired), available: Number.isFinite(available) ? fmtUsd(available) : '—' }}
                components={{
                  m: <span className={`num ${marginExceeds ? 'font-semibold text-rose-400' : 'text-ink-100'}`} />,
                  d: <span className="text-ink-500" />,
                }}
              />
            </span>
          </div>
        </div>
      ) : (
        <div className="py-2 text-center text-ink-500">
          <Spinner className="inline h-3 w-3" /> <span className="ml-1 align-middle">{t('common.refreshing')}</span>
        </div>
      )}
      {detail && <div className="mt-1.5 border-t border-ink-800 pt-1.5 text-[11px] text-ink-400">{detail}</div>}
      <div className="mt-1.5 text-center text-[10px] text-ink-500">{t('trade.execute.pressHold')}</div>
        </>
      )}
    </div>,
    document.body,
  );
}
