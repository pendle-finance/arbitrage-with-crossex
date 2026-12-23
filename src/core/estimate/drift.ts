/**
 * Price drift: how far the price moves between a maker close filling and the
 * reopen that follows it. It is an average, not a fee: one run can pay several
 * times it, and another can gain.
 *
 * The average grows with the square root of how fast the coin moves, so it is
 * worked out from the last hour of one-minute prices.
 */
import axios from 'axios';
import { HL_INFO_URL, TIMEOUT_MS } from './books';
import { parseSymbol } from '../numbers';

const MINUTE_MS = 60_000;
const RETURNS = 60;
const HALF_LIFE_MIN = 15;
/** Below this many returns the weights hold too little of the hour. */
const MIN_RETURNS = 15;

/** Measured on 61 days of prices. A coin with no measure takes the larger one. */
const PER_ROOT_SPEED = { DEFAULT: { ETH: 0.549, BTC: 0.418 }, GATE: { ETH: 0.29, BTC: 0.31 } } as const;
const UNMEASURED = 0.549;

/** The 61-day average speed, in bp a minute, for a coin whose prices cannot be read. */
const USUAL_SPEED_BP = { ETH: 7.77, BTC: 6.8 } as const;

type Measured = keyof typeof USUAL_SPEED_BP;
const isMeasured = (base: string): base is Measured => base in USUAL_SPEED_BP;

export const usualSpeedBp = (base: string): number => USUAL_SPEED_BP[isMeasured(base) ? base : 'ETH'];

/** How fast the price moves, in bp a minute, the last minutes counting most. Oldest close first. */
export function speedBpOf(closes: number[]): number | null {
  const used = closes.slice(-(RETURNS + 1));
  if (used.length <= MIN_RETURNS || used.some((close) => !(close > 0) || !Number.isFinite(close))) return null;
  let weights = 0;
  let squares = 0;
  for (let i = 1; i < used.length; i += 1) {
    const weight = 0.5 ** ((used.length - 1 - i) / HALF_LIFE_MIN);
    const moveBp = Math.log(used[i] / used[i - 1]) * 10_000;
    weights += weight;
    squares += weight * moveBp * moveBp;
  }
  return Math.sqrt(squares / weights);
}

export function driftBpOf(symbol: string, speedBp: number): number {
  const { exchange, base } = parseSymbol(symbol);
  const rates = exchange === 'GATE' ? PER_ROOT_SPEED.GATE : PER_ROOT_SPEED.DEFAULT;
  return (isMeasured(base) ? rates[base] : UNMEASURED) * Math.sqrt(Math.max(0, speedBp));
}

/** One coin's prices serve every exchange: they move together. */
export async function readSpeedBp(base: string, nowMs: number): Promise<number> {
  const req = { coin: base, interval: '1m', startTime: nowMs - (RETURNS + 1) * MINUTE_MS, endTime: nowMs };
  const { data } = await axios.post(HL_INFO_URL, { type: 'candleSnapshot', req }, { timeout: TIMEOUT_MS });
  const speed = speedBpOf((Array.isArray(data) ? data : []).map((candle: { c?: string }) => Number(candle?.c)));
  if (speed === null) throw new Error(`no minute prices for ${base}`);
  return speed;
}
