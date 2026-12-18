import { routeStepsOf } from '../rebalanceJob';
import { POLL_MS } from '../slices/schedule';
import type { PlanNext, RunCtx } from './runCtx';

/** The transfer a Realize hands on to (Clear debt, realize first). Once the
 * last Realize step is done, the runner plans the picked route again on
 * fresh reads and adds its steps to the same job, so the slot is never free
 * between the two. When the route is closed, cannot be read or now costs too
 * much more than the form showed, the run halts while it plans, and Resume
 * plans again. It ends done with no transfer only when the debt is clear. */

/** How long the runner keeps trying a plan whose reads fail. */
export const PLAN_NEXT_MS = 60_000;
const PLAN_NEXT_MAX_WAIT_MS = 16_000;
export const PLAN_NEXT_UNREAD = 'Gate did not answer while the app planned the transfer.';

export async function planRoute(ctx: RunCtx): Promise<void> {
  const { job, deps } = ctx;
  const then = job.then;
  if (!then || then.state !== 'planning') return;
  // A pause asked while the transfer is planned ends the run paused, as a
  // pause in the transfer's steps does; Resume plans again.
  if (job.pauseRequested) return ctx.pauseNow();
  const halt = (reason: string) => {
    job.pauseRequested = false;
    return ctx.halt(reason);
  };
  const since = then.since ?? deps.now();
  let next: PlanNext;
  try {
    if (!deps.planNext) throw new Error(PLAN_NEXT_UNREAD);
    next = await deps.planNext(job);
  } catch {
    const waited = deps.now() - since;
    if (waited >= PLAN_NEXT_MS) return halt(PLAN_NEXT_UNREAD);
    const tries = (then.tries ?? 0) + 1;
    job.then = { ...then, since, tries };
    deps.jobs.write(job);
    await deps.sleep(Math.min(POLL_MS * 2 ** (tries - 1), PLAN_NEXT_MAX_WAIT_MS, PLAN_NEXT_MS - waited));
    return;
  }
  if (next.kind === 'refused') {
    job.then = { ...then, ...next.offer };
    return halt(next.reason);
  }
  const { since: _since, tries: _tries, ...shown } = then;
  if (next.kind === 'nothing') {
    job.then = { ...shown, state: 'nothing' };
    job.status = 'done';
    deps.jobs.write(job);
    deps.onDone?.();
    return;
  }
  const steps = routeStepsOf(next.steps);
  job.steps.push(...steps);
  job.stepIndex += 1;
  job.fundsAt = steps[0].from;
  job.target = next.target;
  job.routeImpactUsd = next.routeImpactUsd;
  if (next.idleSaleUsd > 0) job.idleSaleUsd = next.idleSaleUsd;
  else delete job.idleSaleUsd;
  job.routeCostUsd = 0;
  job.then = { ...shown, route: next.route, state: 'started', costUsd: next.costUsd, priceGainUsd: next.priceGainUsd, amount: next.amount, debtLeftUsd: next.debtLeftUsd };
  deps.jobs.write(job);
}
