/**
 * the reconcile loop: OBSERVE (resolve in-doubt orders, re-read open ones) →
 * PROJECT (pure folds) → DECIDE (pure) → ACT (at most ONE wire mutation).
 *
 * Recovery IS this loop: the first tick after a crash is indistinguishable from
 * any other tick, because no decision depends on witnessing an event — only on
 * committed durable state plus current venue state. There is deliberately no
 * recovery module, no adopt-window, no repeg protocol.
 */
import { classifyGateError } from '../core/errors';
import { fx, fxStr } from './fx';
import { HEDGE_WALL_ALERT, POC_REASON, decide, project, sizeFor, type DecideCtx } from './decide';
import type { Store } from './db';
import {
  TUNING,
  type Action,
  type Clock,
  type OrderRow,
  type OrderSnapshot,
  type PairHaltKind,
  type PairRow,
  type VenuePort,
} from './types';

export interface LoopDeps {
  store: Store;
  venue: VenuePort;
  clock: Clock;
  /** Optional overrides (tests); defaults from TUNING. */
  tuning?: Partial<typeof TUNING>;
  /** Simulation hook: when it returns true, the tick aborts right after the
   * write-ahead PENDING commit and before the wire call — the crash-between-
   * commit-and-send window. (Crash after send is simulated by the venue's
   * 'unknown' outcomes; the loop itself keeps no in-memory state, so any other
   * crash point is just "a fresh tick".) */
  crashAfterCommit?: () => boolean;
  onFinish?: (pairId: string) => void;
  onSleep?: (gap: SleepGap) => void;
}

export const SLEEP_GAP_MS = 60_000;

type SleepGap = { fromMs: number; toMs: number };

function reportSleep(deps: LoopDeps, gap: SleepGap): void {
  try {
    deps.onSleep?.(gap);
  } catch (err) {
    console.error('[engine] sleep handler failed', err);
  }
}

export const isOrderAllowanceRefusal = (label: string): boolean =>
  classifyGateError({ response: { data: { label } } }).category === 'order-allowance';

export const ORDER_ALLOWANCE_STOP = 10;

function allowanceRefusalsOf(orders: OrderRow[]): number {
  let n = 0;
  for (const o of orders.filter((x) => x.leg === 'A').sort((x, y) => y.seq - x.seq)) {
    const label = o.state === 'DEAD' && o.kind === 'maker' && o.closeReason?.startsWith('rejected:') ? o.closeReason.slice('rejected:'.length) : null;
    if (label === null || !isOrderAllowanceRefusal(label)) break;
    n++;
  }
  return n;
}

// Open-world status decoder: known strings map; anything else is quarantined,
// never guessed terminal or non-terminal (hazard 11).
// Live-verified CrossEx states (2026-07-23 smoke): OPEN, CANCELLED, REJECT —
// note "REJECT" without the -ED (a would-cross POC lands in state REJECT).
// Same shortening applies to FAIL: CrossEx returned state "FAIL" with label
// NOT_BEST_ACCOUNT_ROUTER (live, 2026-07-31) and the anchored FAILED alone did
// not match, so a dead order quarantined and froze its pair. closeReasonOf has
// always matched /REJECT|FAIL/ — the two halves must agree.
const OPENISH = /^(NEW|OPEN|LIVE|PENDING|ACTIVE|CREATED|ACCEPTED|PARTIAL(LY)?[-_ ]?FILL(ED)?)$/i;
const CLOSEDISH = /^(FILLED|FINISHED|CLOSED|DONE|CANCELL?ED|EXPIRED|REJECT(ED)?|FAIL(ED)?|IOC_?CANCELL?ED)$/i;

export function decodeStatus(raw: string): 'open' | 'closed' | 'unknown' {
  const s = raw.trim();
  if (CLOSEDISH.test(s)) return 'closed';
  if (OPENISH.test(s)) return 'open';
  return 'unknown';
}

/** Terminal close reason encoding. POC insta-cancels become 'poc-reject' so the
 * STOP detector (closeReason === 'cancelled' && !cancelRequested) can never
 * mistake them for a user cancel. The POC check runs FIRST: CrossEx surfaces a
 * would-cross POC as state=REJECT with reason "label: ORDER_POC_IMMEDIATE, …"
 * (live-verified 2026-07-23) — it must take the requote path with the poc
 * budget/backoff, never read as a generic rejection. */
function closeReasonOf(snapshot: OrderSnapshot): string {
  const s = snapshot.rawStatus.trim();
  if (POC_REASON.test(snapshot.reason)) return 'poc-reject';
  if (/REJECT|FAIL/i.test(s)) return `rejected:${snapshot.reason || s}`;
  if (/^FILLED$/i.test(s)) return 'filled';
  if (/CANCELL?ED|EXPIRED|IOC/i.test(s)) return 'cancelled';
  return 'filled'; // FINISHED/CLOSED/DONE with no adverse reason
}

function tuning(deps: LoopDeps): typeof TUNING {
  return { ...TUNING, ...deps.tuning };
}

/**
 * Fold a venue snapshot into an order row: monotone cum merge (a shrink is
 * corruption → alert + quarantine), open-world status decode, terminal encode.
 */
function applySnapshot(deps: LoopDeps, pair: PairRow, o: OrderRow, snap: OrderSnapshot): void {
  const now = deps.clock.now();
  const patch: Parameters<Store['updateOrder']>[3] = {};
  if (snap.venueOrderId && snap.venueOrderId !== o.venueOrderId) {
    patch.venueOrderId = snap.venueOrderId; // persist the numeric id the INSTANT we see it
  }
  // A venue string our exact-decimal parser cannot read is venue weirdness, not
  // a crash: quarantine (freeze) instead of throwing the whole tick away.
  let newCum: ReturnType<typeof fx>;
  try {
    newCum = fx(snap.cumQty || '0');
  } catch {
    deps.store.updateOrder(o.pairId, o.leg, o.seq, {
      ...patch,
      quarantinedStatus: `unparseable-cum:${snap.cumQty}`,
    });
    deps.store.alert(
      'error',
      pair.id,
      `The venue sent a fill size we can't read for order ${o.clientId}. The order is paused. Check it on Gate.`,
      now,
    );
    return;
  }
  const oldCum = fx(o.cumQty);
  if (newCum < oldCum) {
    deps.store.alert(
      'error',
      pair.id,
      `The venue reported a smaller fill on order ${o.clientId} (${o.cumQty} -> ${snap.cumQty}). The order is paused. Check it on Gate.`,
      now,
    );
    patch.quarantinedStatus = `cum-shrink:${snap.rawStatus}`;
    deps.store.updateOrder(o.pairId, o.leg, o.seq, patch);
    return;
  }
  if (newCum > oldCum) patch.cumQty = fxStr(newCum);
  // Persist the venue's average execution price whenever it reports one (it only
  // grows meaningful as fills land) — this is the realized fill price the deal
  // report reads at finish, and the ONLY price a market/IOC hedge exposes.
  if (snap.avgFillPrice && snap.avgFillPrice !== '0' && snap.avgFillPrice !== o.avgFillPrice) {
    patch.avgFillPrice = snap.avgFillPrice;
  }

  // Keep the venue's own explanation for the UI: a status alone ("FAIL") tells
  // the user nothing, while the reason ("all trading channels are currently
  // busy…") tells them whether to retry, resize, or switch venue.
  if (snap.reason && snap.reason !== o.venueReason) patch.venueReason = snap.reason;

  const decoded = decodeStatus(snap.rawStatus);
  if (decoded === 'unknown') {
    patch.quarantinedStatus = snap.rawStatus;
    deps.store.alert(
      'warn',
      pair.id,
      `Order ${o.clientId} has an unknown venue status "${snap.rawStatus}". The deal waits until it resolves${snap.reason ? ` (venue said: ${snap.reason})` : ''}.`,
      now,
    );
  } else {
    if (o.quarantinedStatus) patch.quarantinedStatus = null; // resolved — unfreeze
    if (decoded === 'open' && o.state === 'PENDING') patch.state = 'OPEN';
    if (decoded === 'closed' && o.state !== 'CLOSED') {
      patch.state = 'CLOSED';
      patch.closeReason = closeReasonOf(snap);
      patch.resolvedAt = now;
    }
  }
  deps.store.updateOrder(o.pairId, o.leg, o.seq, patch);

  // Terminal side effects on the PAIR (backoffs/streaks) — committed levels.
  if (patch.state === 'CLOSED') {
    const reason = patch.closeReason!;
    if (o.leg === 'A') {
      const executed = fx(patch.cumQty ?? o.cumQty);
      if (executed > 0n) {
        // Any A-leg progress clears the failure budget (a long clip series with
        // occasional whiffs must not accumulate into a spurious stop).
        if (pair.pocRejects > 0) deps.store.updatePair(pair.id, { pocRejects: 0 });
      } else if (reason === 'poc-reject' || o.kind === 'taker' || !o.cancelRequested) {
        // Zero-progress A-leg terminal: POC insta-reject (requote budget), a
        // taker clip that whiffed/was rejected post-acceptance, or a maker the
        // venue refused after accepting it (CrossEx answers FAIL after a create
        // succeeds). All draw from ONE budget — without it a banded clip on a
        // wide spread spins one new venue order per tick forever, a refused
        // maker is re-placed every fast tick until its deadline, and a
        // REDUCE_ONLY reject (position vanished) never terminates the deal.
        // Our own cancels (re-peg, stop, convert) are not failures.
        bumpClipWall(deps, pair, now);
      }
    }
    if (o.leg === 'B') {
      const executed = fx(patch.cumQty ?? o.cumQty);
      if (executed > 0n) {
        // A hedge that filled ANYTHING clears the wall streak.
        if (pair.hedgeRejectStreak > 0) deps.store.updatePair(pair.id, { hedgeRejectStreak: 0 });
      } else {
        // Zero-fill hedge terminal — a definitive reject OR an IOC whiff. Both
        // count toward the wall: a persistently-empty book is as much a wall as
        // a margin reject, and without a backoff a whiff retries every tick
        // forever while the maker keeps acquiring (hazard 7).
        bumpHedgeWall(deps, pair, now);
      }
    }
  }
}

/** Count a zero-progress A-leg attempt (POC reject, clip reject, clip whiff)
 * toward the shared failure budget: backoff + a standing alert at the cap
 * (decide() then stops the deal honestly instead of retrying forever). */
function bumpClipWall(deps: LoopDeps, pair: PairRow, now: number): void {
  const n = pair.pocRejects + 1;
  deps.store.updatePair(pair.id, {
    pocRejects: n,
    makerNotBefore: now + tuning(deps).POC_BACKOFF_MS,
  });
  const turnsToMarket = pair.mode === 'OPENING' && pair.a.reduceOnly === true && pair.deadlineAt !== null;
  if (n >= tuning(deps).MAX_POC_REJECTS && !turnsToMarket) {
    deps.store.alert(
      'error',
      pair.id,
      'Orders on the first leg keep failing. The deal is stopping with what filled.',
      now,
    );
  }
}

/** Count a failed hedge attempt toward the wall: streak + backoff, and a loud
 * standing alert once the streak crosses the halt threshold (visible even in
 * STOPPING, which the wall no longer re-halts). */
function bumpHedgeWall(deps: LoopDeps, pair: PairRow, now: number): void {
  const streak = pair.hedgeRejectStreak + 1;
  const notBefore = deps.store.getPair(pair.id)?.hedgeNotBefore ?? 0;
  deps.store.updatePair(pair.id, {
    hedgeRejectStreak: streak,
    hedgeNotBefore: Math.max(notBefore, now + tuning(deps).HEDGE_BACKOFF_MS),
  });
  if (streak >= tuning(deps).HEDGE_REJECT_HALT) {
    deps.store.alert(
      'error',
      pair.id,
      HEDGE_WALL_ALERT,
      now,
    );
  }
}

/**
 * Resolution ladder for an in-doubt (PENDING) order — hazards 1, 2, 5:
 * probe by id, never resend; a failed read resolves nothing; declare-dead only
 * after the ambiguity window AND a provably-covering listing sweep.
 */
async function resolvePending(deps: LoopDeps, pair: PairRow, o: OrderRow): Promise<void> {
  const now = deps.clock.now();
  const read = await deps.venue.getOrder({
    venueOrderId: o.venueOrderId ?? undefined,
    clientText: o.clientId,
  });
  if (read.kind === 'error') {
    // Same escalation as observeOpen: a PENDING order may be live and filling.
    const streak = o.readFailStreak + 1;
    deps.store.updateOrder(o.pairId, o.leg, o.seq, { readFailStreak: streak });
    if (streak === tuning(deps).READ_FAIL_ALERT) {
      deps.store.alert(
        'error',
        pair.id,
        `Can't read pending order ${o.clientId} from Gate (${read.message}). It may be live and filling. Check your internet and Gate API key.`,
        now,
      );
    }
    return; // stays PENDING; next tick retries
  }
  if (o.readFailStreak > 0) {
    deps.store.updateOrder(o.pairId, o.leg, o.seq, { readFailStreak: 0 }); // reachable again
  }
  if (read.kind === 'found') {
    applySnapshot(deps, pair, o, read.snapshot);
    return;
  }
  // Authoritative not-found.
  if (now - o.createdAt < tuning(deps).AMBIGUITY_MS) return; // create may still be in flight
  const contract = o.leg === 'A' ? pair.a.contract : pair.b?.contract;
  if (!contract) return; // defensive: a B order cannot exist on a single-leg deal
  // Generous from-bound (10 min before our local creation time): the sweep is
  // symbol-filtered and paginated so the cost is trivial, and a tight bound
  // would let local-vs-venue clock skew exclude the order from its own sweep —
  // a false DEAD verdict is an I1 violation, the one thing we never risk.
  const sweep = await deps.venue.sweepForOrder(contract, o.clientId, o.createdAt - 600_000);
  if (sweep.found) {
    applySnapshot(deps, pair, o, sweep.found);
    return;
  }
  if (sweep.covered) {
    // Proven never to have reached the venue: release the reservation. Clears
    // any quarantine — a DEAD verdict supersedes it (else the row would be
    // re-observed forever and the pair frozen with no way out).
    deps.store.updateOrder(o.pairId, o.leg, o.seq, {
      state: 'DEAD',
      closeReason: 'never-reached-venue',
      quarantinedStatus: null,
      resolvedAt: now,
    });
    // A create that never landed is a failed attempt like a refusal: without
    // this, a refusal we cannot classify re-places one order per ambiguity
    // window forever and the deal never stops.
    if (o.leg === 'A') bumpClipWall(deps, pair, now);
    else bumpHedgeWall(deps, pair, now);
    return;
  }
  deps.store.alert(
    'warn',
    pair.id,
    `Order ${o.clientId} could not be confirmed gone on the venue. The deal stays paused.`,
    now,
  );
}

/** Re-read an OPEN order (fills accrue; cancels land; statuses change). */
async function observeOpen(deps: LoopDeps, pair: PairRow, o: OrderRow): Promise<void> {
  const read = await deps.venue.getOrder({
    venueOrderId: o.venueOrderId ?? undefined,
    clientText: o.clientId,
  });
  if (read.kind === 'error') {
    // A failed read resolves NOTHING, and this order is live on the venue: it
    // keeps filling while our cum_qty freezes at its last good value. project()
    // then computes unhedged from stale numbers and the deal renders as healthy
    // and progressing. Silently returning made a revoked key, a venue outage or
    // a dead link invisible for as long as it lasted.
    //
    // Count the streak and escalate ONCE at the threshold (the alert store
    // de-dupes against unacked rows, so this does not nag every tick).
    const streak = o.readFailStreak + 1;
    deps.store.updateOrder(o.pairId, o.leg, o.seq, { readFailStreak: streak });
    if (streak === tuning(deps).READ_FAIL_ALERT) {
      deps.store.alert(
        'error',
        pair.id,
        `Can't read order ${o.clientId} from Gate (${read.message}). Its fills are not tracked. Check your internet and Gate API key.`,
        deps.clock.now(),
      );
    }
    return; // still OPEN; next tick retries
  }
  if (o.readFailStreak > 0) {
    deps.store.updateOrder(o.pairId, o.leg, o.seq, { readFailStreak: 0 }); // reachable again
  }
  if (read.kind === 'found') {
    applySnapshot(deps, pair, o, read.snapshot);
    return;
  }
  // An OPEN order authoritatively not found is abnormal (venue purge?) — freeze + alert.
  deps.store.updateOrder(o.pairId, o.leg, o.seq, { quarantinedStatus: 'open-but-not-found' });
  deps.store.alert(
    'error',
    pair.id,
    `Open order ${o.clientId} is not on the venue. The order is paused. Check it on Gate.`,
    deps.clock.now(),
  );
}

/** Gate's risk control refuses this account on the market; retrying cannot help. */
const RISK_BLOCKED_ALERT = (contract: string): string =>
  `Gate's risk control blocks this account from trading ${contract} (RISK_CHECK_MARKET_FORBIDDEN). Ask Gate support why, or use another venue.`;

/** The write-ahead submission protocol: reservation commits BEFORE the wire call. */
async function performPlace(
  deps: LoopDeps,
  pair: PairRow,
  a: Extract<Action, { type: 'place' }>,
): Promise<void> {
  const now = deps.clock.now();
  const leg = a.leg === 'A' ? pair.a : pair.b;
  if (!leg) return; // defensive: decide never places on B for a single-leg deal
  const o = deps.store.insertPendingOrder({
    pairId: pair.id,
    leg: a.leg,
    kind: a.kind,
    side: leg.side,
    qty: a.qty,
    price: a.price ?? null,
    tif: a.tif,
    now,
  });
  // Maker placements update the price intent: "maker price ≠ intent" is exactly
  // the re-peg trigger, so the intent must track what we actually placed.
  if (a.kind === 'maker' && a.price !== undefined) {
    deps.store.updatePair(pair.id, { limitPrice: a.price });
  }
  if (deps.crashAfterCommit?.()) return; // simulated crash between commit and wire

  const out = await deps.venue.create({
    contract: leg.contract,
    side: leg.side,
    qty: a.qty,
    price: a.price,
    tif: a.tif,
    reduceOnly: leg.reduceOnly,
    clientText: o.clientId,
  });
  if (out.kind === 'ok') {
    // Streak resets happen in applySnapshot only when a hedge actually FILLED
    // something — a submit-ok that whiffs must still count toward the wall.
    applySnapshot(deps, pair, o, out.snapshot);
    return;
  }
  if (out.kind === 'reject') {
    // Definite (allowlisted) venue business rejection — release the reservation.
    deps.store.updateOrder(o.pairId, o.leg, o.seq, {
      state: 'DEAD',
      closeReason: `rejected:${out.label}`,
      resolvedAt: deps.clock.now(),
    });
    if (/RISK_CHECK_MARKET_FORBIDDEN/i.test(out.label)) {
      deps.store.alert('error', pair.id, RISK_BLOCKED_ALERT(leg.contract), deps.clock.now());
    }
    if (a.leg === 'A' && a.kind === 'maker' && isOrderAllowanceRefusal(out.label)) {
      const refusedAt = deps.clock.now();
      const wait = refusedAt + tuning(deps).REPEG_REFUSED_WAIT_MS;
      deps.store.updatePair(pair.id, { limitPrice: pair.limitPrice, repegNotBefore: wait, makerNotBefore: wait });
      const refusals = allowanceRefusalsOf(deps.store.listOrders(pair.id));
      if (refusals >= ORDER_ALLOWANCE_STOP) {
        deps.store.updatePair(pair.id, {
          mode: 'STOPPING',
          haltReason: `Gate refused the maker order ${refusals} times in a row: the venue has no order allowance left`,
        });
        deps.store.alert(
          'error',
          pair.id,
          `Gate refused the maker order on ${leg.contract} ${refusals} times in a row: the venue has no order allowance left. The deal is stopping with what filled.`,
          refusedAt,
        );
      }
      return;
    }
    if (a.leg === 'A') {
      // Every definitive A-leg create rejection draws the SAME failure budget —
      // POC would-cross (requote), REDUCE_ONLY (position vanished), margin/size
      // walls on clips. decide() stops the deal honestly when it runs out.
      bumpClipWall(deps, pair, deps.clock.now());
    } else {
      bumpHedgeWall(deps, pair, deps.clock.now());
    }
    return;
  }
  // UNKNOWN: stays PENDING — the freeze rule blocks all new placement on this
  // pair until the resolution ladder settles it. Nothing is journaled terminal.
}

async function performCancel(deps: LoopDeps, pair: PairRow, o: OrderRow): Promise<void> {
  deps.store.updateOrder(o.pairId, o.leg, o.seq, { cancelRequested: 1 });
  // Cancel needs no state machine: "not found / already finished" is success
  // (no further fills can land), an unknown outcome is irrelevant — the loop
  // keeps observing the order until the venue reports a terminal cum.
  const outcome = await deps.venue.cancel({
    venueOrderId: o.venueOrderId ?? undefined,
    clientText: o.clientId,
  });

  // THE WAY OUT OF A QUARANTINE. An unclassifiable status freezes the pair, and
  // quarantine only clears when a LATER read returns a status we know — which a
  // venue that already answered with an unknown string will never do. So the
  // deal sits frozen forever and Stop cannot finish it.
  //
  // A cancel answering 'ok' is the proof that breaks the deadlock: it means
  // canceled, or already terminal/not found, i.e. NO FURTHER FILLS CAN LAND.
  // Take one more read first so we close on the freshest cum the venue will
  // give us (finalizing on a stale cum would under-count fills and leave the
  // hedge short), then close the order out and let the pair settle honestly.
  // ONLY when the user asked to get out. During OPENING the engine cancels a
  // resting maker precisely BECAUSE something is quarantined (protecting the
  // unhedged side); force-resolving there would destroy the freeze the cancel
  // exists to honour, and let the deal keep trading on a status we cannot read.
  if (pair.mode !== 'STOPPING' && pair.mode !== 'HALTED') return;
  if (outcome.kind !== 'ok' || !o.quarantinedStatus) return;
  const read = await deps.venue.getOrder({
    venueOrderId: o.venueOrderId ?? undefined,
    clientText: o.clientId,
  });
  if (read.kind === 'found') applySnapshot(deps, pair, o, read.snapshot);
  const fresh = deps.store.listOrders(o.pairId).find((x) => x.leg === o.leg && x.seq === o.seq) ?? o;
  if (fresh.state === 'CLOSED' || !fresh.quarantinedStatus) return; // it resolved itself
  deps.store.updateOrder(o.pairId, o.leg, o.seq, {
    state: 'CLOSED',
    // NOT 'cancelled': that spelling means "the user killed it on the venue"
    // and would be decoded as an explicit STOP (decide.ts).
    closeReason: `force-resolved:${fresh.quarantinedStatus}`,
    quarantinedStatus: null,
    resolvedAt: deps.clock.now(),
  });
  deps.store.alert(
    'warn',
    pair.id,
    `Order ${o.clientId} had an unknown status ("${fresh.quarantinedStatus}"), but the venue confirmed the cancel. It is closed at ${fresh.cumQty} filled so the deal can settle.`,
    deps.clock.now(),
  );
}

async function perform(deps: LoopDeps, pair: PairRow, action: Action): Promise<void> {
  switch (action.type) {
    case 'idle':
      return;
    case 'setMode':
      deps.store.updatePair(pair.id, {
        mode: action.mode,
        ...(action.haltReason ? { haltReason: action.haltReason } : {}),
        ...(action.haltKind ? { haltKind: action.haltKind } : {}),
        ...(action.resetClipBudget ? { pocRejects: 0, makerNotBefore: 0 } : {}),
      });
      if (action.alert) deps.store.alert('warn', pair.id, action.alert, deps.clock.now());
      if (action.mode === 'HALTED') deps.onFinish?.(pair.id);
      return;
    case 'cancel':
      return performCancel(deps, pair, action.order);
    case 'place':
      return performPlace(deps, pair, action);
    case 'finish': {
      // decide.report() is pure (no store access); enrich it here with the
      // quantity-weighted average fill price per leg from the recorded fills so
      // the deal report can show taker-avg-vs-limit slippage.
      const report = {
        ...action.report,
        aAvgFill: deps.store.avgFillPrice(pair.id, 'A'),
        bAvgFill: deps.store.avgFillPrice(pair.id, 'B'),
      };
      deps.store.updatePair(pair.id, { mode: 'DONE', reportJson: JSON.stringify(report) });

      // A deal can legitimately finish holding exposure the hedge venue will not
      // accept - below its lot is a true rounding remainder, and [R1] settled
      // that finishing (named) beats idling forever in that dead zone. But the
      // same terminal covers a residual blocked by minSize/minNotional, which is
      // a WHOLE number of lots and can be most of the deal: stop a pair early
      // with 0.999 filled against a hedge leg whose minimum is 1.0 and the user
      // is 99.9% naked. That must not be discoverable only by reading
      // report_json - raise it where the operator actually looks.
      if (action.alert) {
        deps.store.alert('error', pair.id, action.alert, deps.clock.now());
      } else if (pair.b) {
        const left = fx(report.unhedged);
        if (left >= fx(pair.b.lot)) {
          deps.store.alert(
            'error',
            pair.id,
            `Deal ended with ${report.unhedged} unhedged on ${pair.b.contract}, below the venue minimum. You hold a one-sided position. Close it by hand.`,
            deps.clock.now(),
          );
        }
      }
      deps.onFinish?.(pair.id);
      return;
    }
  }
}

/** One tick for one pair. At most ONE wire mutation leaves this function. */
export async function tickPair(deps: LoopDeps, pairId: string): Promise<Action> {
  const pair0 = deps.store.getPair(pairId);
  if (!pair0 || pair0.mode === 'DONE') return { type: 'idle', reason: 'done' };

  // ---- OBSERVE ----
  for (const o of deps.store.listOrders(pairId)) {
    const pair = deps.store.getPair(pairId)!;
    if (o.state === 'PENDING') await resolvePending(deps, pair, o);
    else if (o.state === 'OPEN' || (o.quarantinedStatus && o.state !== 'DEAD')) {
      await observeOpen(deps, pair, o);
    }
  }

  // ---- PROJECT + DECIDE (pure) ----
  const pair = deps.store.getPair(pairId)!;
  const orders = deps.store.listOrders(pairId);
  const proj = project(pair, orders);

  // Fetch venue prices ONLY when this tick's decision will actually use one —
  // these are slow public-API calls (esp. Hyperliquid), and a blanket fetch
  // every tick blocks the loop for seconds, defeating the fast re-tick and
  // dragging Stop/Convert. While frozen (an order in doubt) decide() only ever
  // cancels — which needs no price — so skip all fetches then.
  const frozen = proj.anyPending || proj.anyQuarantined;
  const needTouch =
    !frozen &&
    pair.mode === 'OPENING' &&
    pair.pricePolicy === 'touch' &&
    pair.repegBehindBp === null &&
    proj.makerOrder?.state !== 'OPEN';
  const needBest = !frozen && pair.mode === 'OPENING' && pair.pricePolicy === 'touch' && pair.repegBehindBp !== null;
  // A reference price is needed ONLY for a min-notional sizing check (taker legs
  // are plain MARKET, so no band pricing). Fetch it only when a leg with a
  // min-notional is actually about to submit.
  const hedgeOwed = !frozen && pair.b !== null && fx(proj.unhedged) > 0n;
  const needRefB = hedgeOwed && fx(pair.b!.minNotional) > 0n;
  // refA prices the min-notional check AND — when the deal carries a slippage
  // band (every close does) — the marketable-limit clip itself, so it must be
  // fetched in that case too or decide() can only defer.
  const needRefA =
    !frozen &&
    pair.mode === 'CONVERTING' &&
    fx(proj.residualA) > 0n &&
    (fx(pair.a.minNotional) > 0n || pair.clipBandBp !== null);
  const ctx: DecideCtx = {
    touchA: needTouch ? await deps.venue.touch(pair.a.contract, pair.a.side, pair.a.tick) : null,
    bestA: needBest ? await deps.venue.best(pair.a.contract, pair.a.side, pair.a.tick) : null,
    // '0' (unused) when no hedge is owed; a real fetch only when one is.
    refB: needRefB ? ((await deps.venue.refPrice(pair.b!.contract)) ?? deps.store.avgFillPrice(pair.id, 'A') ?? pair.limitPrice) : '0',
    refA: needRefA ? await deps.venue.refPrice(pair.a.contract) : '0',
    maxClip: pair.maxClip ?? tuning(deps).MAX_CLIP,
  };
  // A hedge that cannot be SIZED is a hedge wall like any other. refB is null
  // when the hedge venue gives no price and leg A, the same coin, has neither a
  // fill price nor a limit price to stand in — and with a positive
  // min_notional (every CrossEx FUTURE symbol has one) sizeFor then answers
  // "cannot size safely". No B order is created, so no terminal is ever
  // observed, so bumpHedgeWall is never called from applySnapshot and
  // hedgeRejectStreak stays 0 forever: the HEDGE_REJECT_HALT transition was
  // unreachable and a naked deal could sit in an 'active' mode indefinitely
  // with no operator signal. Count it here instead.
  //
  // Gated on the residual being genuinely SUBMITTABLE, not merely positive:
  // sizeFor answers FX_ZERO for sub-lot/sub-minSize dust before ever consulting
  // the ref price, and dust is the steady state between fills whenever leg A's
  // lot is finer than leg B's. Such a residual is unhedgeable whatever the book
  // says, no B order is ever submitted for it, and the streak's only reset is a
  // B fill — so counting dust here would let isolated ref-price blips, even
  // hours apart, ratchet a healthy deal into a spurious HALT. Only when sizeFor
  // says "cannot size safely" (null: a whole number of lots blocked purely by
  // the missing ref) is the null ref a real hedge wall. Backoff-gated, so it
  // increments at most once per HEDGE_BACKOFF_MS rather than once per tick.
  if (
    needRefB &&
    ctx.refB === null &&
    sizeFor(fx(proj.unhedged), pair.b!, null) === null &&
    deps.clock.now() >= pair.hedgeNotBefore
  ) {
    bumpHedgeWall(deps, pair, deps.clock.now());
  }

  // Re-read the intent row: the fetches above are real network calls (a
  // Hyperliquid book can take ~1s), Fastify handlers share this event loop, and
  // a user command is a one-row edit that COMMITS during them. Deciding on the
  // snapshot taken before the awaits would ignore a Stop/Convert/Re-peg the API
  // already acknowledged with a 200 — and then place an order against the mode
  // the user just left. But deciding on the FRESH intent with THIS tick's ctx
  // is just as wrong: the fetch predicates above were computed from the old
  // mode, so a Convert committing mid-await would run CONVERTING with refA
  // still at the '0' sentinel — which sizeFor reads as a real price, sizing a
  // zero-notional clip to FX_ZERO and finishing the deal DONE "converted" with
  // the target unacquired. A changed intent invalidates this tick's context
  // wholesale, so the only safe action is NO action: the command's own wake()
  // has already queued an immediate next tick (wakeQueued in startLoop), which
  // recomputes the predicates from the fresh row.
  const intent = deps.store.getPair(pairId) ?? pair;
  if (
    intent.mode !== pair.mode ||
    intent.haltKind !== pair.haltKind ||
    intent.limitPrice !== pair.limitPrice ||
    intent.pricePolicy !== pair.pricePolicy ||
    intent.repegBehindBp !== pair.repegBehindBp ||
    intent.repegNotBefore !== pair.repegNotBefore ||
    intent.hedgeNotBefore !== pair.hedgeNotBefore
  ) {
    return { type: 'idle', reason: 'intent changed mid-tick — deferring to a fresh tick' };
  }
  const action = decide(pair, proj, deps.clock.now(), ctx);

  // ---- ACT (≤ 1 wire mutation) ----
  await perform(deps, pair, action);
  return action;
}

/** User commands: one-row intent edits — levels, not events. */
export const commands = {
  convertNow(store: Store, pairId: string): void {
    // OPENING only: a STOPPING pair may be a venue-cancel STOP whose semantics
    // are "relinquish — never resume acquisition" (design §8).
    const p = store.getPair(pairId);
    if (p && p.mode === 'OPENING') store.updatePair(pairId, { mode: 'CONVERTING' });
  },
  stop(store: Store, pairId: string, haltKind?: PairHaltKind): void {
    const p = store.getPair(pairId);
    if (!p || p.mode === 'DONE') return;
    const pressed = p.mode === 'OPENING' || p.mode === 'CONVERTING';
    store.updatePair(pairId, { mode: 'STOPPING', ...(pressed ? { haltReason: null } : {}), ...(haltKind ? { haltKind } : {}) });
  },
  stopForGood(store: Store, pairId: string): void {
    commands.stop(store, pairId, 'final-stop');
  },
  /**
   * Re-peg the maker remainder. `pricePolicy` must be set to match WHAT the
   * caller asked for, because decide() re-derives the placement price from it:
   * a 'touch' pair recomputes `ctx.touchA ?? limitPrice` on the next placement,
   * so writing a user's explicit price without pinning the policy means the live
   * touch silently wins and their price is thrown away.
   *   'fixed' — the user typed a price ("Re-peg to price"): honor it verbatim.
   *   'touch' — follow the book ("Re-peg to touch"): also restores tracking on a
   *             pair that a previous explicit re-peg had pinned.
   */
  repeg(store: Store, pairId: string, freshPrice: string, pricePolicy?: PairRow['pricePolicy']): void {
    const p = store.getPair(pairId);
    if (p && p.mode === 'OPENING') {
      store.updatePair(pairId, {
        limitPrice: freshPrice,
        ...(pricePolicy ? { pricePolicy } : {}),
      });
    }
  },
  resumeAfterHalt(store: Store, pairId: string): void {
    const p = store.getPair(pairId);
    if (p && p.mode === 'HALTED') {
      store.updatePair(pairId, { mode: 'STOPPING', hedgeRejectStreak: 0, hedgeNotBefore: 0, haltKind: null });
    }
  },
};

/** The production loop: a setTimeout CHAIN (never setInterval) — the next pass
 * is scheduled only after the current one fully completes, so overlap is
 * impossible by construction.
 *
 * Pacing is WORK-CONSERVING: a pass in which any pair ACTED (placed, canceled,
 * mode-edited — anything non-idle) schedules the next pass at FAST_TICK_MS, so
 * multi-step convergences (Stop = hedge → cancel → observe → finish) complete
 * in network time, not one step per second. Quiet passes fall back to TICK_MS.
 *
 * Returns { wake }: routes call it after a command/create so the loop reacts
 * immediately instead of waiting out the current sleep. Wake during a running
 * pass queues exactly one immediate follow-up pass (still never overlapping). */
export function startLoop(deps: LoopDeps, opts?: { signal?: AbortSignal }): { wake: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let scheduledAt: number | null = null;
  let running = false;
  let wakeQueued = false;

  const arm = (delay: number): void => {
    scheduledAt = Math.min(scheduledAt ?? Infinity, deps.clock.now() + delay);
    timer = setTimeout(run, delay);
  };

  const flagSleep = (): void => {
    const firedAt = deps.clock.now();
    const due = scheduledAt;
    scheduledAt = null;
    if (due === null || firedAt - due <= SLEEP_GAP_MS) return;
    reportSleep(deps, { fromMs: due, toMs: firedAt });
  };

  const run = async (): Promise<void> => {
    if (opts?.signal?.aborted) return;
    timer = null;
    flagSleep();
    running = true;
    let acted = false;
    // The loop's spine is fault-isolated end to end: a throw anywhere (listPairs
    // on a sick disk, a tick bug, even the alert insert itself) must never kill
    // the setTimeout chain — a silently-stopped reconciler with live orders on
    // the venue is the worst possible posture.
    try {
      for (const pair of deps.store.listPairs({ activeOnly: true })) {
        try {
          const action = await tickPair(deps, pair.id);
          if (action.type !== 'idle') acted = true;
        } catch (err) {
          // A handler throw is a code bug: surface loudly, keep other pairs alive.
          try {
            deps.store.alert('error', pair.id, `Deal check failed and retries on its own: ${(err as Error).message}`, deps.clock.now());
          } catch {
            console.error(`[engine] tick failed for ${pair.id} (alert write also failed)`, err);
          }
        }
      }
    } catch (err) {
      console.error('[engine] loop pass failed', err);
    } finally {
      running = false;
      const delay = wakeQueued ? 0 : acted ? tuning(deps).FAST_TICK_MS : tuning(deps).TICK_MS;
      wakeQueued = false;
      arm(delay);
    }
  };

  void run();
  return {
    wake: (): void => {
      if (opts?.signal?.aborted) return;
      if (running) {
        wakeQueued = true; // the in-flight pass reschedules immediately when it ends
        return;
      }
      if (timer) clearTimeout(timer);
      arm(0);
    },
  };
}
