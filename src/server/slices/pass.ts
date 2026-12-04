import type { PairRow } from '../../engine/types';
import { haltWalled, isWalledStop } from '../walledStop';
import { isLive, type SliceEngine } from './child';

/** `go` lets the pass go on; `stop` ends it (the plug-in halted, finished,
 * paused, slept or sent something). */
export type Gate = 'go' | 'stop';

/** What a sliced run (a TWAP, a Realize or a Delever) brings to the shared
 * pass. The pass owns the order of checks on the current child; the plug-in
 * owns its saved progress, its sizing and its halts. */
export interface SlicePlugin {
  /** The child of the current slice, or null before the first. */
  child(): PairRow | null;
  /** Books what the child filled so far into the plug-in's progress. */
  credit?(child: PairRow): void;
  pauseRequested(): boolean;
  /** Waits while the child is live, or acts on a clock (a TWAP interval). */
  whileLive(child: PairRow, now: number): Promise<void>;
  /** A pause asked while the child is live: stop it at once, or let it end. */
  pauseLive(child: PairRow): Promise<void>;
  /** A halted child: a refused hedge or an error. Comes before a pause, so
   * an error never shows as a pause. */
  onHalted(child: PairRow): Promise<void>;
  /** A child the pass just halted on a walled hedge; without it, the halt
   * goes to `onHalted`. */
  onWalled?(child: PairRow): Promise<void>;
  /** The child ended: settle it, then go on or stop. */
  afterSlice(child: PairRow): Promise<Gate>;
  /** Work the plug-in finishes before a pause takes effect (a Realize gap). */
  beforePause?(): Promise<Gate>;
  pause(): void;
  /** Sizes and sends the next slice, waits on its clock, or finishes. */
  next(now: number): Promise<void>;
  /** Maps an error out of the pass to a halt or a wait; without it the
   * error goes up to the run's loop. */
  onError?(err: unknown): Promise<void>;
}

/** One pass of a sliced run, in the same order for every kind. */
export async function passSlices(engine: Pick<SliceEngine, 'store'>, p: SlicePlugin, now: number): Promise<void> {
  try {
    const child = p.child();
    if (child) {
      p.credit?.(child);
      if (isLive(child) && isWalledStop(engine.store, child)) {
        haltWalled(engine.store, child);
        const halted = engine.store.getPair(child.id) ?? child;
        return p.onWalled ? await p.onWalled(halted) : await p.onHalted(halted);
      }
      if (isLive(child)) return p.pauseRequested() ? await p.pauseLive(child) : await p.whileLive(child, now);
      if (child.mode === 'HALTED') return await p.onHalted(child);
      if ((await p.afterSlice(child)) === 'stop') return;
    }
    if (p.beforePause && (await p.beforePause()) === 'stop') return;
    if (p.pauseRequested()) return p.pause();
    await p.next(now);
  } catch (err) {
    if (!p.onError) throw err;
    await p.onError(err);
  }
}
