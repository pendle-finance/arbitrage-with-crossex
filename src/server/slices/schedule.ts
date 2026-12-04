import { SLEEP_GAP_MS } from '../../engine/loop';

/** How often a sliced run takes a pass while it waits on a child or a clock. */
export const POLL_MS = 1_000;

/** Remembers each run's last pass, so a pass that comes long after the last
 * one is seen as the machine waking from sleep. */
export class SleepWatch {
  private readonly last = new Map<string, number>();

  /** The gap the run slept through, or null; a pass with no gap is noted. */
  pass(runId: string, now: number): { fromMs: number; toMs: number } | null {
    const last = this.last.get(runId);
    if (last !== undefined && now - last > SLEEP_GAP_MS) return { fromMs: last, toMs: now };
    this.last.set(runId, now);
    return null;
  }

  note(runId: string, now: number): void {
    this.last.set(runId, now);
  }

  forget(runId: string): void {
    this.last.delete(runId);
  }
}

/** True while the interval after the last slice start is not up yet. */
export const waitsForInterval = (lastStartAt: number | null, intervalSec: number | null, now: number): boolean =>
  lastStartAt !== null && intervalSec !== null && now < lastStartAt + intervalSec * 1000;
