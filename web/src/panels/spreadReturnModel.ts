/**
 * The card's spread → return view (the Swiss Knife layout, our pricing): the
 * return on capital a locked Boros spread earns under three ways of running the
 * perps, each a straight line in the spread.
 *
 *   profit_k(S) = S × N × T − borosUsd − perpUsd_k
 *   R_k(S)      = profit_k(S) / (C × T)
 *
 * S is the locked spread before any fee, N the pair's notional, T its years to
 * maturity, C its modelled capital. `borosUsd` is the pair's Boros fee bill as
 * the card charges it (after a credited rebate). The perp bill is charged where
 * it is paid, for THIS maturity:
 *   openClose   — open now, close at maturity: entry + close
 *   rollOnce    — open now, roll at maturity: entry only (a later maturity
 *                 pays the close)
 *   keepRolling — the perps came in from an earlier maturity and roll on: 0
 *
 * At S = execSpreadApr the scenario that matches the card's exit mode returns
 * exactly `netFixedAprOnCapital` — one model, not a second one beside it.
 * Capital is held at the pair's own figure: Boros margin follows each leg's
 * rate, not the spread, so a dragged spread cannot say which leg moved.
 */
import type { OpportunityPair } from '../api/types';

/** Mirrors the server's SECONDS_IN_YEAR (src/core/boros/venue.ts). */
const SECONDS_IN_YEAR = 365 * 24 * 3600;

export const SCENARIOS = ['openClose', 'rollOnce', 'keepRolling'] as const;
export type ScenarioId = (typeof SCENARIOS)[number];

/** Which Boros fees the shown spread already has taken off. */
export type SpreadBasis = 'before' | 'trade' | 'all';

export interface SpreadReturnModel {
  /** N × T. */
  notionalYears: number;
  /** C × T. */
  capitalYears: number;
  /** Boros taker fee as an APR on notional. */
  borosTradeApr: number;
  /** Boros settlement fee net of any credited rebate, as an APR on notional. */
  borosSettleApr: number;
  /** The perp bill each scenario charges this maturity, USD. */
  perpUsd: Record<ScenarioId, number>;
  /** The Boros mid spread, before price impact. */
  midSpreadApr: number;
  /** The spread the size locks, after price impact; null when the books can't fill it. */
  execSpreadApr: number | null;
}

/** Null when any input the lines need is unknown. */
export function spreadReturnModel(pair: OpportunityPair): SpreadReturnModel | null {
  const c = pair.costs;
  const years = pair.secondsToMaturity / SECONDS_IN_YEAR;
  const notionalYears = pair.notionalUsd * years;
  const capital = pair.capitalUsd;
  if (capital === null || !(capital > 0) || !(notionalYears > 0)) return null;
  const parts = [c.totalUsd, c.perpEntryFeesUsd, c.perpEntrySlippageUsd, c.perpExitFeesUsd, c.perpExitSlippageUsd, c.perpCloseUsd];
  if (parts.some((p) => p === null || p === undefined)) return null;
  const entryUsd = (c.perpEntryFeesUsd as number) + (c.perpEntrySlippageUsd as number);
  const exitUsd = (c.perpExitFeesUsd as number) + (c.perpExitSlippageUsd as number);
  // What is left of the card's bill once the perps are out: both Boros fees,
  // less the rebate when one is credited.
  const borosUsd = (c.totalUsd as number) - entryUsd - exitUsd;
  return {
    notionalYears,
    capitalYears: capital * years,
    borosTradeApr: c.borosTakerFeeUsd / notionalYears,
    borosSettleApr: (borosUsd - c.borosTakerFeeUsd) / notionalYears,
    perpUsd: {
      openClose: entryUsd + (c.perpCloseUsd as number),
      rollOnce: entryUsd,
      keepRolling: 0,
    },
    midSpreadApr: pair.grossSpreadApr,
    execSpreadApr: pair.execSpreadApr,
  };
}

const borosUsdOf = (m: SpreadReturnModel): number => (m.borosTradeApr + m.borosSettleApr) * m.notionalYears;

/** R_k at a spread before fees. */
export function returnOnCapital(m: SpreadReturnModel, spreadApr: number, id: ScenarioId): number {
  return (spreadApr * m.notionalYears - borosUsdOf(m) - m.perpUsd[id]) / m.capitalYears;
}

/** Profit to maturity, USD, at a spread before fees. */
export function profitUsd(m: SpreadReturnModel, spreadApr: number, id: ScenarioId): number {
  return spreadApr * m.notionalYears - borosUsdOf(m) - m.perpUsd[id];
}

/** Inverse of returnOnCapital: the spread before fees that earns `apr` on capital. */
export function spreadForReturn(m: SpreadReturnModel, apr: number, id: ScenarioId): number {
  return (apr * m.capitalYears + borosUsdOf(m) + m.perpUsd[id]) / m.notionalYears;
}

/** What the spread loses going from "before all fees" to `basis`. */
export function basisOffset(m: SpreadReturnModel, basis: SpreadBasis): number {
  if (basis === 'before') return 0;
  return basis === 'trade' ? m.borosTradeApr : m.borosTradeApr + m.borosSettleApr;
}

/** The scenario the card's headline APR is quoted on, or null when it is
 * none of the three. Read off the DATA (not the live exit control, which moves
 * before the refetch lands): an exit cost means the perps close, none means
 * they roll. "I already hold the perps" drops the entry: held + roll is keep
 * it rolling; held + close charges the close alone, which no scenario does.
 * `pair` is the card's pair BEFORE the held reprice — the scenarios always
 * charge the entry where they open the perps. */
export function headlineScenario(pair: OpportunityPair, hasPerps: boolean): ScenarioId | null {
  const c = pair.costs;
  const closes = (c.perpExitFeesUsd ?? 0) + (c.perpExitSlippageUsd ?? 0) > 0;
  if (hasPerps) return closes ? null : 'keepRolling';
  return closes ? 'openClose' : 'rollOnce';
}

/** A round step for an axis spanning `raw` units over ~5 ticks. */
export function niceStep(raw: number): number {
  if (!(raw > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}

export interface ChartAxes {
  /** Spread axis, in the shown basis. */
  y: { min: number; max: number; step: number };
  /** Return-on-capital axis. */
  x: { min: number; max: number; step: number };
}

/** How far the spread axis reaches either side of the live spread. */
export const SPREAD_BAND = 0.04;

/**
 * Ranges for the chart, all APR fractions. The spread axis is the live spread
 * (in the shown basis) ± SPREAD_BAND, floored at 0 — it is also the range a
 * dragged or typed spread is held to, and it stays put while one is dragged.
 * The return axis spans where the three lines cross that band, rounded out to
 * whole ticks.
 */
export function chartAxes(m: SpreadReturnModel, liveShown: number, basis: SpreadBasis): ChartAxes {
  const offset = basisOffset(m, basis);
  const yMin = Math.max(0, liveShown - SPREAD_BAND);
  const yMax = Math.max(yMin + SPREAD_BAND, liveShown + SPREAD_BAND);
  const xs = SCENARIOS.flatMap((id) => [returnOnCapital(m, yMin + offset, id), returnOnCapital(m, yMax + offset, id)]);
  const xStep = niceStep((Math.max(...xs) - Math.min(...xs)) / 7);
  return {
    y: { min: yMin, max: yMax, step: niceStep((yMax - yMin) / 7) },
    x: { min: Math.floor(Math.min(...xs) / xStep) * xStep, max: Math.ceil(Math.max(...xs) / xStep) * xStep, step: xStep },
  };
}
