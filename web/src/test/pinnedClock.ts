/** Before every maturity the fixtures hold. Move it only with the fixtures. */
const TEST_START_MS = Date.UTC(2026, 11, 20, 8);

const RealDate = Date;
const offsetMs = TEST_START_MS - RealDate.now();
const now = (): number => RealDate.now() + offsetMs;

/** A plain function, so a test can still replace `Date.now`. */
function PinnedDate(...args: unknown[]): unknown {
  if (!new.target) return new RealDate(now()).toString();
  return Reflect.construct(RealDate, args.length === 0 ? [now()] : args, new.target === PinnedDate ? RealDate : new.target);
}
PinnedDate.now = now;
PinnedDate.parse = RealDate.parse;
PinnedDate.UTC = RealDate.UTC;
PinnedDate.prototype = RealDate.prototype;

/**
 * Starts the test clock at a fixed moment, so a fixture never expires. It still
 * ticks: a frozen clock would hang code that waits for time to pass. A clock a
 * test set itself is left alone.
 */
export function pinClock(): void {
  if (globalThis.Date === RealDate) globalThis.Date = PinnedDate as unknown as DateConstructor;
}
