/**
 * The press a send belongs to. A hold arms its submit id just before the send
 * request; the send hook reads it once, so no later request can take it.
 */
import { SUBMIT_HEADER } from './sharing';

/** A press older than this no longer names the send: that send came from somewhere else. */
const ARMED_MS = 10_000;
let armed: { id: string; at: number } | null = null;

export function armSubmit(id: string | null): void {
  armed = id === null ? null : { id, at: Date.now() };
}

export function submitHeader(): Record<string, string> | undefined {
  const press = armed;
  armed = null;
  return press && Date.now() - press.at < ARMED_MS ? { [SUBMIT_HEADER]: press.id } : undefined;
}
