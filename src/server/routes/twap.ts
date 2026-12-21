import type { FastifyInstance, FastifyReply } from 'fastify';
import { classifyPlain, CoreError, describeError } from '../../core/errors';
import { BOOK_VENUES } from '../../core/estimate/books';
import { parseSymbol } from '../../core/numbers';
import type { TwapInput, TwapPlan } from '../../core/twap';
import { type DealRequest, timeoutOf } from '../../engine/create';
import { fx, FX_ZERO } from '../../engine/fx';
import type { AppDeps } from '../app';
import { TTL } from '../cache';
import { autoMakerLeg, createChildFor, fxOrZero, repegOf, rulesForLegs, runViewFor, sliceEngineOf, takerAfterOf, twapPlanFor } from '../childDeals';
import { DISCLAIMER_NOT_ACCEPTED, isDisclaimerAccepted } from '../disclaimer';
import { catchRateLimit, refuse, sendError } from '../errorReply';
import { haltReasonFor, isChildOf, jobIdOf } from '../rebalanceJob';
import { resumeLock, startLock } from '../runLocks';
import { isDealLegInput, newTwapJob, type TwapJob, type TwapStore } from '../twap/twapJob';
import { fixTwap, runTwapLoop, SleepWatch, type TwapEngineDeps, type TwapFixAction, type TwapFixDeps } from '../twap/twapRunner';
import { breachOf } from '../slices/size';
import { ENGINE_MISSING, stopLiveChild } from '../slices/child';
import { haltTwap, resumeNextAt } from '../twap/twapPlugin';
import type { DealBody } from './deals';
import { conflict, FIX_RUNNING, NOTHING_TO_FIX, PLAN_CHANGED_LABEL, sleep, STALE_TEXT } from './rebalance';

const TWAP_NEEDS = 'A TWAP needs a client id, a deal, a duration and a slice count.';
const TWAP_PLAN_CHANGED_TEXT = 'The TWAP plan changed. Check the new slices before you start.';
const TWAP_GAP_FIRST = 'A leg is not hedged. Close or reopen it with a hold first.';
const OTHER_ACCOUNT = 'This TWAP was started on another Gate account. Stop it.';
const FIX_ACTIONS: readonly string[] = ['market', 'unwind'];

const isDecimalQty = (value: string): boolean => /^\d+(\.\d{1,12})?$/.test(value) && fx(value) > FX_ZERO;
const isPositive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

interface ShownPlan {
  intervalSec: number;
  sliceQty: string;
}

function shownPlanOf(body: { intervalSec?: unknown; sliceQty?: unknown }): ShownPlan | null {
  if (body.intervalSec === undefined && body.sliceQty === undefined) return null;
  const { intervalSec, sliceQty } = body;
  if (!isPositive(intervalSec) || !Number.isInteger(intervalSec) || typeof sliceQty !== 'string' || !isDecimalQty(sliceQty)) {
    throw new CoreError(TWAP_NEEDS);
  }
  return { intervalSec, sliceQty };
}

const isShownPlan = (plan: TwapPlan | null, shown: ShownPlan, slices: number): boolean =>
  plan !== null && plan.slices === slices && plan.intervalSec === shown.intervalSec && fx(plan.sliceQty) === fx(shown.sliceQty);

export interface TwapStartBody {
  maxCloseSpread?: unknown;
  clientId?: unknown;
  deal?: unknown;
  durationSec?: unknown;
  slices?: unknown;
  intervalSec?: unknown;
  sliceQty?: unknown;
}

const isLive = (job: TwapJob): boolean => job.status === 'running' || job.status === 'halted';

/** The TWAPs of one app: their store, the loop each running TWAP has, and the
 * fix each one runs. Both the TWAP routes and the old rebalance alias start
 * TWAPs through it. */
interface TwapService {
  twaps: TwapStore | null;
  start(id: string): void;
  startTwap(body: TwapStartBody, reply: FastifyReply, singleClose?: boolean): Promise<FastifyReply>;
  currentUserId(): Promise<string | null>;
  engine: TwapEngineDeps & { sleep: (ms: number) => Promise<void> };
  fixDeps: TwapFixDeps;
  fixing: Map<string, Promise<TwapJob>>;
}

const services = new WeakMap<AppDeps, TwapService>();

function twapServiceOf(deps: AppDeps): TwapService {
  const known = services.get(deps);
  if (known) return known;
  const twaps = deps.twaps?.jobs ?? null;
  const now = (): number => deps.engine!.clock.now();
  const loops = new Map<string, Promise<void>>();
  const requireTwaps = (): TwapStore => {
    if (!twaps) throw new CoreError('TWAP store not configured', 'not-configured');
    return twaps;
  };
  // Each slice or fix order counts as on its way from the call, before its
  // first await, so a halted TWAP whose order is still on its way holds a
  // manual transfer.
  const baseCreate = deps.engine ? createChildFor(deps) : null;
  const countedCreate = (req: DealRequest): Promise<void> => {
    const id = jobIdOf(req.id) ?? req.id;
    twaps?.sendStarted(id);
    return baseCreate!(req).finally(() => twaps?.sendEnded(id));
  };
  const engine = deps.engine
    ? {
        ...sliceEngineOf(deps, countedCreate),
        jobs: twaps as TwapStore,
        // One watch with the boot's sleep halt, so a halt it forgets is gone here too.
        watch: deps.twaps?.watch ?? new SleepWatch(),
        sleep: deps.twaps?.sleep ?? sleep,
      }
    : (null as unknown as TwapService['engine']);
  const fixDeps: TwapFixDeps = {
    clients: () => deps.getClients(),
    cache: deps.cache,
    now,
    sleep: deps.twaps?.sleep ?? sleep,
    ...(engine ? { twap: engine } : {}),
    jobs: twaps as TwapStore,
  };

  // A TWAP that cannot run halts with the reason, so it never shows as
  // running with nothing behind it.
  const haltCrashed = (id: string, reason: string): void => {
    const job = twaps?.read(id);
    if (job?.status !== 'running') return;
    if (engine) {
      try {
        haltTwap(engine, job, 'error', reason);
        return;
      } catch (err) {
        console.error(`TWAP ${id} halt: ${describeError(err)}`);
      }
    }
    job.status = 'halted';
    job.haltKind = 'error';
    job.haltReason = reason;
    job.twap.nextAt = null;
    twaps?.write(job);
  };

  const start = (id: string): void => {
    if (loops.has(id) || !twaps) return;
    if (!engine) {
      haltCrashed(id, ENGINE_MISSING);
      deps.twaps?.onDone?.();
      return;
    }
    // A Resume or a fix starts with no last pass: the time it sat halted is
    // not a sleep.
    engine.watch.forget(id);
    const loop = runTwapLoop(engine, id).then(
      () => {
        loops.delete(id);
        deps.twaps?.onDone?.();
        // A resume that came while this loop was ending runs on a new loop.
        if (twaps.read(id)?.status === 'running') start(id);
      },
      (err: unknown) => {
        loops.delete(id);
        console.error(`TWAP ${id} stopped: ${describeError(err)}`);
        haltCrashed(id, haltReasonFor(err));
        deps.twaps?.onDone?.();
      },
    );
    loops.set(id, loop);
  };

  const currentUserId = async (): Promise<string | null> => {
    const { value } = await deps.cache.get('account', TTL.live, async () => (await deps.getClients().crossEx.getCrossexAccount()).body);
    return value.userId ? String(value.userId) : null;
  };

  const sameTwap = (store: TwapStore, clientId: string): TwapJob | null => store.list().find((job) => job.twap.clientId === clientId) ?? null;

  const refuse400 = (reply: FastifyReply, message: string): FastifyReply =>
    refuse(reply, { code: 400, category: 'validation', message, retryable: false });

  const startTwap = async (body: TwapStartBody, reply: FastifyReply, singleClose = false): Promise<FastifyReply> => {
    const { clientId } = body;
    const durationSec = singleClose ? 0 : body.durationSec;
    const slices = singleClose ? 1 : body.slices;
    const deal = (body.deal ?? null) as Partial<DealBody> | null;
    if (typeof clientId !== 'string' || clientId === '' || typeof durationSec !== 'number' || typeof slices !== 'number') {
      throw new CoreError(TWAP_NEEDS);
    }
    if (!isDealLegInput(deal?.a) || (deal?.b !== undefined && deal.b !== null && !isDealLegInput(deal.b))) throw new CoreError(TWAP_NEEDS);
    if (!deal?.a || typeof deal.qty !== 'string' || (deal.execution !== 'maker' && deal.execution !== 'taker')) {
      throw new CoreError(TWAP_NEEDS);
    }
    if (!isDecimalQty(deal.qty)) throw new CoreError('qty must be a positive decimal string');
    const { maxCloseSpread } = body;
    if (maxCloseSpread !== undefined) {
      if (typeof maxCloseSpread !== 'number' || !Number.isFinite(maxCloseSpread)) throw new CoreError('Invalid maximum close spread');
      if (!deal.a.reduceOnly || !deal.b?.reduceOnly || deal.a.side === deal.b.side) throw new CoreError('A spread limit requires a paired close');
      const left = parseSymbol(deal.a.symbol);
      const right = parseSymbol(deal.b.symbol);
      const supported = [left, right].every((s) => s.business === 'FUTURE' && BOOK_VENUES.has(s.exchange) && ['USD', 'USDT', 'USDC'].includes(s.quote));
      if (!supported || !left.base || left.base !== right.base || left.exchange === right.exchange) {
        throw new CoreError('A spread limit requires matching perpetual markets on two supported venues');
      }
    }
    const shown = shownPlanOf(body);
    if (deal.makerLeg !== undefined && !['auto', 'a', 'b'].includes(deal.makerLeg)) throw new CoreError(`unknown maker leg ${String(deal.makerLeg)}`);
    const store = requireTwaps();
    const seen = sameTwap(store, clientId);
    const existing = (job: TwapJob) => job.twap.maxCloseSpread === maxCloseSpread && !!job.twap.singleClose === singleClose
      ? reply.code(202).ok({ id: job.id })
      : conflict(reply, 'This TWAP already exists with a different close spread limit');
    if (seen) return existing(seen);
    const a = { symbol: deal.a.symbol, side: deal.a.side, opens: deal.a.reduceOnly !== true };
    const b = deal.b ? { symbol: deal.b.symbol, side: deal.b.side, opens: deal.b.reduceOnly !== true } : null;
    const legs = b ? [a, b] : [a];
    const want = { kind: 'twap' as const, symbols: legs.map((leg) => leg.symbol) };
    const locked = startLock(deps, want);
    if (locked) return conflict(reply, locked);
    const planFor = (input: TwapInput) => catchRateLimit(twapPlanFor(deps, legs, deal.qty as string, input, true, null));
    // A conditional close shares the run lock, book check and stop controls,
    // but never sizes or schedules a TWAP, even when the book is thin.
    const qtyText = deal.qty;
    const plannedClose = async () => {
      const rules = await rulesForLegs(deps, legs, true);
      const breach = breachOf(fx(qtyText), rules, null, 1);
      if (breach) throw new CoreError(breach.line);
      const plan: TwapPlan = { slices: 1, sliceQty: qtyText, lastQty: qtyText, intervalSec: 0, durationSec: 0, takerAfterSec: 0 };
      return { rules, result: { ok: true as const, plan } };
    };
    let planned = singleClose
      ? await catchRateLimit(plannedClose())
      : await planFor(shown ? { intervalSec: shown.intervalSec, slices } : { durationSec, slices });
    if (planned && shown && !isShownPlan(planned.result.plan, shown, slices)) {
      planned = await planFor({ intervalSec: shown.intervalSec, sliceQty: shown.sliceQty });
    }
    if (!planned) return conflict(reply, STALE_TEXT);
    const total = fx(deal.qty);
    const offLot = planned.rules.findIndex((rule) => fxOrZero(rule.lot) > FX_ZERO && total % fxOrZero(rule.lot) !== FX_ZERO);
    if (offLot >= 0) throw new CoreError(`Size ${deal.qty} is not a multiple of ${legs[offLot].symbol}'s lot ${planned.rules[offLot].lot}`);
    if (shown && !isShownPlan(planned.result.plan, shown, slices)) return conflict(reply, TWAP_PLAN_CHANGED_TEXT, PLAN_CHANGED_LABEL);
    if (!planned.result.ok) return refuse400(reply, planned.result.refusal.text);
    const plan = planned.result.plan;
    const takerAfterSec = singleClose
      ? deal.execution === 'taker' ? 0 : timeoutOf({ timeoutSec: deal.timeoutSec })
      : takerAfterOf(deal, plan);
    const repegBehindBp = repegOf(deal);
    const makerLeg = !b || (singleClose && deal.execution === 'taker') ? 'a' : deal.makerLeg === 'a' || deal.makerLeg === 'b' ? deal.makerLeg : await autoMakerLeg(deps, a, b, deal.qty);
    const userId = await currentUserId();
    // From here to the write there is no await, so two starts cannot both pass.
    const again = sameTwap(store, clientId);
    if (again) return existing(again);
    const lockedNow = startLock(deps, want);
    if (lockedNow) return conflict(reply, lockedNow);
    const { id: _id, qty, price: _price, pricePolicy: _policy, timeoutSec: _timeout, deadlineCapSec: _cap, repegBehindBp: _repeg, makerLeg: _leg, ...template } =
      deal as DealBody;
    const at = now();
    const job = newTwapJob(
      {
        userId,
        deal: { ...template, totalQty: qty, coin: parseSymbol(a.symbol).base, rules: planned.rules },
        plan,
        makerLeg,
        singleClose: singleClose || undefined,
        maxCloseSpread,
        repegBehindBp,
        takerAfterSec,
        clientId,
      },
      at,
      store.freshId(at),
    );
    store.write(job);
    start(job.id);
    return reply.code(202).ok({ id: job.id });
  };

  const service: TwapService = { twaps, start, startTwap, currentUserId, engine, fixDeps, fixing: new Map() };
  services.set(deps, service);
  return service;
}

/** The TWAP start, for the old `POST /rebalance {kind:'twap'}` alias. */
export const startTwapFor =
  (deps: AppDeps) =>
  (body: TwapStartBody, reply: FastifyReply): Promise<FastifyReply> =>
    twapServiceOf(deps).startTwap(body, reply);

export function twapRoutes(deps: AppDeps) {
  return async function plugin(app: FastifyInstance): Promise<void> {
    app.setErrorHandler((err, req, reply) => sendError(err, req, reply, classifyPlain));
    const service = twapServiceOf(deps);
    const { twaps, engine, fixDeps, fixing, start, currentUserId } = service;

    const requireTwaps = (): TwapStore => {
      if (!twaps) throw new CoreError('TWAP store not configured', 'not-configured');
      return twaps;
    };

    const jobOr404 = (store: TwapStore, id: string): TwapJob => {
      const job = store.read(id);
      if (!job) throw new CoreError(`unknown TWAP ${id}`);
      return job;
    };

    const viewOf = async (job: TwapJob, opts: { estimateFees?: boolean } = {}) => ({ ...job, ...(await runViewFor(deps, job, opts)) });

    // The list polls; only a live TWAP reads its fees from the venue. GET
    // /twap/:id reads them for an ended one.
    app.get('/twap', async (_req, reply) => {
      const store = requireTwaps();
      const ended = store.list().filter((job) => !isLive(job));
      const jobs = await Promise.all([...store.live().map((job) => viewOf(job)), ...ended.map((job) => viewOf(job, { estimateFees: true }))]);
      return reply.ok({ jobs });
    });

    app.get('/twap/:id', async (req, reply) => {
      const job = jobOr404(requireTwaps(), (req.params as { id: string }).id);
      return reply.ok(await viewOf(job));
    });

    // A guarded start must fail on older servers that would ignore the new field.
    for (const route of ['/twap', '/twap/close-spread', '/twap/close-once']) {
      app.post(route, async (req, reply) => {
        const body = (req.body ?? {}) as TwapStartBody;
        const singleClose = route === '/twap/close-once';
        if (singleClose && [body.slices, body.durationSec, body.sliceQty, body.intervalSec].some((v) => v !== undefined)) {
          throw new CoreError('A single close cannot have a TWAP schedule');
        }
        if (route !== '/twap' && body.maxCloseSpread === undefined) throw new CoreError('Missing maximum close spread');
        const envPath = deps.credentials?.envPath;
        if (envPath && !isDisclaimerAccepted(envPath)) return reply.code(403).send(DISCLAIMER_NOT_ACCEPTED);
        return service.startTwap(body, reply, singleClose);
      });
    }

    app.post('/twap/:id/pause', async (req, reply) => {
      const store = requireTwaps();
      const job = jobOr404(store, (req.params as { id: string }).id);
      if (job.status !== 'running') return conflict(reply, `TWAP ${job.id} is ${job.status}`);
      if (!job.pauseRequested) {
        job.pauseRequested = true;
        store.write(job);
      }
      await stopLiveChild(engine, job);
      return reply.ok(job);
    });

    app.post('/twap/:id/resume', async (req, reply) => {
      const store = requireTwaps();
      const id = (req.params as { id: string }).id;
      const job = jobOr404(store, id);
      if (job.status !== 'halted') return conflict(reply, `TWAP ${job.id} is ${job.status}`);
      if (job.sizeRefusal?.wholeRest && job.haltReason) return conflict(reply, job.haltReason);
      if (fixing.has(id)) return conflict(reply, FIX_RUNNING);
      const working = resumeLock(deps, 'twap');
      if (working) return conflict(reply, working);
      if (job.userId !== null && (await currentUserId()) !== job.userId) return conflict(reply, OTHER_ACCOUNT);
      const current = store.read(id);
      if (current?.status !== 'halted') return conflict(reply, 'This TWAP is no longer halted');
      const lockedNow = resumeLock(deps, 'twap');
      if (lockedNow) return conflict(reply, lockedNow);
      if (current.notHedgedQty > 0 && !deps.engine!.store.listPairs().some((pair) => isChildOf(current.id, pair.id) && pair.mode === 'HALTED')) {
        return conflict(reply, TWAP_GAP_FIRST);
      }
      current.status = 'running';
      current.haltReason = null;
      current.paused = false;
      current.pauseRequested = false;
      current.haltKind = null;
      current.sizeRefusal = null;
      current.twap.nextAt = deps.engine ? resumeNextAt(deps.engine.store, current, deps.engine.clock.now()) : null;
      store.write(current);
      start(id);
      return reply.ok(current);
    });

    app.post('/twap/:id/stop', async (req, reply) => {
      const store = requireTwaps();
      const id = (req.params as { id: string }).id;
      const live = jobOr404(store, id);
      if (!isLive(live)) return conflict(reply, `TWAP ${live.id} is ${live.status}`);
      if (fixing.has(id)) return conflict(reply, FIX_RUNNING);
      await stopLiveChild(engine, { ...live, status: 'abandoned' });
      const ended = jobOr404(store, id);
      ended.status = 'abandoned';
      ended.twap.nextAt = null;
      delete ended.twap.spreadWait;
      store.write(ended);
      return reply.ok(ended);
    });

    app.post('/twap/:id/fix', async (req, reply) => {
      const { action } = (req.body ?? {}) as { action?: unknown };
      if (typeof action !== 'string' || !FIX_ACTIONS.includes(action)) throw new CoreError(`unknown fix ${String(action)}`);
      const store = requireTwaps();
      const id = (req.params as { id: string }).id;
      const inFix = fixing.get(id);
      if (inFix) return reply.ok(await inFix);
      const job = jobOr404(store, id);
      if (job.status !== 'halted') return conflict(reply, `TWAP ${job.id} is ${job.status}`);
      const hedgeRefused = job.haltKind === 'hedge-margin' || job.notHedgedQty > 0;
      const open = action === 'unwind' ? hedgeRefused : hedgeRefused || (job.follow?.qty ?? 0) > 0;
      if (!open) return conflict(reply, NOTHING_TO_FIX);
      const working = resumeLock(deps, 'twap');
      if (working) return conflict(reply, working);
      if (job.userId !== null && (await currentUserId()) !== job.userId) return conflict(reply, OTHER_ACCOUNT);
      const again = fixing.get(id);
      if (again) return reply.ok(await again);
      const run = fixTwap(fixDeps, job, action as TwapFixAction);
      fixing.set(id, run);
      try {
        const fixed = await run;
        if (fixed.status === 'running') start(id);
        return reply.ok(fixed);
      } finally {
        fixing.delete(id);
      }
    });
  };
}
