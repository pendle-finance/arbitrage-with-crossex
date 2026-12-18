/**
 * The roll-over as ONE atomic batch: close both rate legs at the old maturity
 * and open both at the new one, all-or-nothing. These pin the single execute
 * call and the four distinct ids it carries, the three verdicts read back
 * (rolled / refused / unconfirmed), that a retry re-sends the SAME ids, the
 * replay note, and that the server's gate — blockers, warnings and margin —
 * drives the review. The pick page still prices its options over
 * /boros/pair/simulate, so those mocks stay.
 */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetBorosOpen, AssetGroup, AssetPerpOpen, BorosPairFunding, BorosRollGate, PreviewResult } from '../../api/types';
import { previewFor } from '../../test/fixtures';
import { server } from '../../test/server';
import { renderWithClient } from '../../test/utils';
import { OPPORTUNITIES_STORAGE_KEY } from '../../lib/storage';
import { STRATEGY_STORAGE_KEY } from '../HomeControls';
import { TradeFlowProvider, useTradeFlowOptional } from '../../trade/TradeFlow';
import { RollOverModal } from './AssetCard';
import { deriveAsset } from './assetModel';

const ADDRESS = '0x1111111111111111111111111111111111111111';
const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const OLD = NOW + 8 * DAY;
const NEW = NOW + 45 * DAY;
const GATE_OLD = 1;
const HL_OLD = 2;
const GATE_NEW = 11;
const HL_NEW = 12;

const env = <T,>(data: T) => ({ ok: true, data, meta: { ts: Date.now() } });

const perp = (venue: string, side: 'LONG' | 'SHORT'): AssetPerpOpen => ({
  symbol: `${venue}_FUTURE_ETH_USDT`,
  venue,
  side,
  qty: 100,
  notionalUsd: 250_000,
  entryPrice: 2500,
  markPrice: 2500,
  leverage: 10,
  upnlUsd: 0,
  fundingUsd: 0,
  feesUsd: 0,
  imUsd: 25_000,
  openedAt: NOW - 10 * DAY,
});
const yu = (marketId: number, venue: string, side: 'LONG' | 'SHORT'): AssetBorosOpen => ({
  spreadVenues: null,
  marketId,
  venue,
  side,
  sizeToken: 100,
  collateral: 'ETH',
  notionalUsd: 250_000,
  entryApr: side === 'LONG' ? 0.04 : 0.08,
  markApr: 0.06,
  floatingApr: 0.07,
  settleUsd: 0,
  mtmUsd: 0,
  imUsd: 10_000,
  maturity: OLD,
});
const group: AssetGroup = {
  base: 'ETH',
  supported: true,
  priceUsd: 2500,
  earliestSec: NOW - 10 * DAY,
  perpOpen: [perp('GATE', 'LONG'), perp('HYPERLIQUID', 'SHORT')],
  perpClosed: [],
  borosOpen: [yu(GATE_OLD, 'GATE', 'LONG'), yu(HL_OLD, 'HYPERLIQUID', 'SHORT')],
  borosHistory: [],
};
const pair = deriveAsset(group, {}, 0, NOW).pairs[0];

const marketRow = (marketId: number, venue: string, maturity: number) => ({
  marketId,
  name: `${venue} ETH`,
  venue,
  base: 'ETH',
  tokenId: 3,
  collateral: 'ETH',
  maturity,
  midApr: 0.06,
  markApr: 0.06,
  spreadVenues: null as [string, string] | null,
  isolatedOnly: false,
  onIsolatedMargin: false,
  isolatedHasPositionOrOrders: false,
  currentSize: 0,
  collateralPriceUsd: 2500,
});
const SPREAD_NEW = 59;
let spreadListed = false;
let spreadCloseOnly = false;
/** A Hyperliquid market on another collateral at the new maturity, listed first. */
const HL_NEW_USDT = 13;
let otherCollateral = false;
let hlNewCloseOnly = false;
const context = () => ({
  markets: [
    ...(otherCollateral ? [{ ...marketRow(HL_NEW_USDT, 'Hyperliquid', NEW), tokenId: 1, collateral: 'USDT' }] : []),
    marketRow(GATE_OLD, 'Gate', OLD),
    marketRow(HL_OLD, 'Hyperliquid', OLD),
    marketRow(GATE_NEW, 'Gate', NEW),
    { ...marketRow(HL_NEW, 'Hyperliquid', NEW), closeOnly: hlNewCloseOnly },
  ],
  spreadMarkets: spreadListed ? [{ ...marketRow(SPREAD_NEW, 'HL-GATE', NEW), spreadVenues: ['HYPERLIQUID', 'GATE'] as [string, string], closeOnly: spreadCloseOnly }] : [],
  crossByToken: [{ tokenId: 3, available: 1_000 }],
  isolatedByMarket: [],
  defaultSlippageApr: 0.0025,
  maxSlippageApr: 0.1,
});
/** The venue a simulated leg names; a spread market names its own pair of
 * venues, as the server's market does. */
const venueOf = (marketId: number) =>
  marketId === SPREAD_NEW ? 'HL-GATE' : marketId === GATE_OLD || marketId === GATE_NEW ? 'Gate' : 'Hyperliquid';
/**
 * Each leg's book, as the depth ladder the server quotes: `fitSize` sits 0.1%
 * from mid (inside the 1% seed), `deepSize` more sits 1.3% out — reachable
 * only by widening. Unset (an older server) quotes no ladder and leaves the
 * modal on the whole position. `bandApr` is the venue's rate band, as the
 * widest tolerance it allows; unset = no cap reported.
 */
let fitSize: number | undefined;
let deepSize = 60;
let deepApr = 0.013;
let bandApr: number | undefined;
const simLeg = (marketId: number, direction: 'long' | 'short', size: number, intent: string) => ({
  marketId,
  marketName: `${venueOf(marketId)} ETH ${marketId >= GATE_NEW ? '30 Oct' : '25 Sep'} 2026`,
  venue: venueOf(marketId),
  base: 'ETH',
  direction,
  execApr: 0.06,
  worstApr: 0.06,
  estFillSize: size,
  shortfallSize: 0,
  bookStatus: 'ok',
  marginRequired: 5,
  slippageApr: 0.0025,
  depth: fitSize === undefined ? undefined : [[0.001, fitSize], [deepApr, fitSize + deepSize]],
  maxToleranceApr: bandApr ?? null,
  /**
   * A CLOSE ends flat (the exit); an OPEN adds to what the new markets
   * already hold (the re-entry). The open case matters: Boros nets to one
   * position per market, so `marginRequired` is quoted on the RESULTING
   * size, and the roll must only be charged the share it opens.
   */
  sizing:
    intent === 'close'
      ? { currentSize: direction === 'short' ? 100 : -100, deltaSize: size, resultingSize: 0, opposing: true, flips: false, clampedToClose: false, orderSide: direction }
      : {
          currentSize: direction === 'short' ? -size : size,
          deltaSize: direction === 'short' ? -size : size,
          resultingSize: direction === 'short' ? -size * 2 : size * 2,
          opposing: false,
          flips: false,
          clampedToClose: false,
          orderSide: direction,
        },
});
type StepInput = { legs: Leg[] };
const simulation = (body: StepInput & { intent: string }) => ({
  legs: body.legs.map((l) => simLeg(l.marketId, l.direction, l.size, body.intent)),
  receiveLeg: body.legs.length === 2 ? 1 : 0,
  estSpreadApr: 0.04,
  worstSpreadApr: 0.035,
  costToCrossSize: 0.02,
  slippageApr: 0.001,
  feeDragApr: 0.003,
  marginRequiredTotal: 8,
  hedgedSize: body.legs[0].size,
  unhedgedSize: 0,
  collateral: 'ETH',
  collateralPriceUsd: 2500,
  secondsToMaturity: 45 * DAY,
  reasons: [],
});
/** A clean pair gate — the exit/entry gates the server nests under each roll
 * step. The roll's own gate is the one that matters, so these stay empty. */
const pairGate = () => ({ blockers: [], warnings: [], requiresAcknowledgement: false, opposingLegs: [] });
/** The roll gate: the whole margin/eligibility verdict. `margin` is comfortably
 * funded by default (1,000 ETH available, 5 needed). */
const rollGate = (o: Partial<ReturnType<typeof rollGateBase>> = {}) => ({ ...rollGateBase(), ...o });
const rollGateBase = () => ({
  blockers: [] as Array<{ code: string; message: string; step?: string; leg?: string; marketId?: number }>,
  warnings: [] as string[],
  margin: { need: 5, availableBefore: 895, availableAfter: 900, shortfall: 0 } as BorosRollGate['margin'],
});

/**
 * Choose → review: presses the forward button ("Roll over ›" / "Open new
 * maturity ›") once the option is priced and the size settled. A no-op on
 * the review page, which has no size box.
 */
async function toReview(dialog: HTMLElement): Promise<void> {
  if (within(dialog).queryByLabelText(/^Size to (roll|open) /) === null) return;
  const next = await within(dialog).findByRole('button', { name: /^(Roll over|Open new maturity)$/ }, { timeout: 4_000 });
  await waitFor(() => expect(next).not.toBeDisabled(), { timeout: 4_000 });
  fireEvent.click(next);
  await within(dialog).findByRole('button', { name: 'Back' });
}

/** A review card by its name: the summary, a batch ("Exit", "Roll into",
 * "Open"), or the margin card. */
const region = (dialog: HTMLElement, name: string): HTMLElement => within(dialog).getByRole('region', { name });
const MARGIN_CARD = 'Do you have enough margin?';
/** One label/value row's whole text. */
const rowText = (scope: HTMLElement, label: string | RegExp): string =>
  (within(scope).getByText(label).closest('.justify-between') as HTMLElement).textContent ?? '';
/** A batch card's "Position after" lines — the only rows in it with an arrow. */
const positionLines = (card: HTMLElement): string[] =>
  [...card.querySelectorAll('.justify-between')].map((e) => e.textContent ?? '').filter((t) => t.includes('→'));

type Leg = { marketId: number; direction: 'long' | 'short'; slippageApr: number; size: number; clientOrderId?: string };
type Step = { legs: Leg[] };
type RollBody = {
  address: string;
  exit: Step;
  entry: Step;
  opposingAcknowledged?: boolean;
  clientOrderIds: Record<string, string>;
};
type LegFailure = { code: string; message: string; cause?: 'this-leg' | 'batch' } | null;
const legFill = (marketId: number, direction: string, filledSize: number, shortfallSize = 0, failure: LegFailure = null) => ({
  marketId,
  direction,
  filledSize,
  shortfallSize,
  execApr: filledSize > 0 ? 0.06 : null,
  feeSize: filledSize > 0 ? 0.01 : null,
  failure,
});
type RollLegKey = string;
const legsOf = (body: RollBody, make: (key: RollLegKey, leg: Leg, size: number) => ReturnType<typeof legFill>) =>
  Object.fromEntries(
    (['exit', 'entry'] as const).flatMap((step) =>
      body[step].legs.map((l) => [`${step}:${l.marketId}`, make(`${step}:${l.marketId}`, l, l.size)]),
    ),
  );
const rolledResult = (body: RollBody) => ({
  status: 'rolled',
  legs: legsOf(body, (_k, leg, size) => legFill(leg.marketId, leg.direction, size)),
  reason: null,
  rolledSize: body.exit.legs[0].size,
});
const refusedResult = (body: RollBody, named: RollLegKey, code: string, message: string) => ({
  status: 'refused',
  legs: legsOf(body, (k, leg, size) => legFill(leg.marketId, leg.direction, 0, size, { code, message, cause: k === named ? 'this-leg' : 'batch' })),
  reason: { code, message, leg: named },
  rolledSize: 0,
});
const unknownResult = (body: RollBody) => {
  const message = 'the venue never answered';
  return {
    status: 'unknown',
    legs: legsOf(body, (_k, leg, size) => legFill(leg.marketId, leg.direction, 0, size, { code: 'unknown', message })),
    reason: { code: 'unknown', message, leg: null },
    rolledSize: 0,
  };
};
const executeBody = (body: RollBody, result: unknown, replayed = false) =>
  env({
    result,
    exit: { simulation: simulation({ ...body.exit, intent: 'close' }), gate: pairGate() },
    entry: { simulation: simulation({ ...body.entry, intent: 'open' }), gate: pairGate() },
    gate: rollGate(),
    replayed,
  });
const okRoll = (body: RollBody) => HttpResponse.json(executeBody(body, rolledResult(body)));

type PairSimBody = { intent: string; legs: Leg[] };

function install(
  opts: {
    onRollExecute?: (body: RollBody, n: number) => Response | Promise<Response>;
    onRollSimulate?: (body: RollBody) => void;
    onPairSimulate?: (body: PairSimBody) => void;
    /** Override the roll gate the review reads (blockers, warnings, margin). */
    gate?: () => ReturnType<typeof rollGate>;
    /** Held roll simulations wait on this before answering — for the
     * "confirm stays disabled until a fresh quote lands" case. */
    rollSimGate?: Promise<void>;
    gasBalanceUsd?: number;
    /** The old markets with resting orders the roll cancels. */
    cancelOrdersOn?: number[];
  } = {},
) {
  let n = 0;
  const onRollExecute = opts.onRollExecute ?? ((body) => okRoll(body));
  server.use(
    http.get('/api/boros/agent', () =>
      HttpResponse.json(env({ configured: true, root: ADDRESS, rootMasked: '0x1111…1111', accountId: 0, expiry: null, expired: false, canProvision: true })),
    ),
    http.get('/api/boros/pair/context', () => HttpResponse.json(env(context()))),
    http.post('/api/boros/pair/simulate', async ({ request }) => {
      const body = (await request.json()) as PairSimBody;
      opts.onPairSimulate?.(body);
      return HttpResponse.json(
        env({
          simulation: simulation(body),
          gate: pairGate(),
          eligibility: { eligible: true, code: null, reason: null },
          simulatedAtMs: Date.now(),
          gasBalanceUsd: opts.gasBalanceUsd ?? 5,
        }),
      );
    }),
    http.post('/api/boros/roll/simulate', async ({ request }) => {
      const body = (await request.json()) as RollBody;
      opts.onRollSimulate?.(body);
      if (opts.rollSimGate) await opts.rollSimGate;
      return HttpResponse.json(
        env({
          exit: { simulation: simulation({ ...body.exit, intent: 'close' }), gate: pairGate() },
          entry: { simulation: simulation({ ...body.entry, intent: 'open' }), gate: pairGate() },
          gate: opts.gate ? opts.gate() : rollGate(),
          cancelOrdersOn: opts.cancelOrdersOn ?? [],
          simulatedAtMs: Date.now(),
          gasBalanceUsd: opts.gasBalanceUsd ?? 5,
        }),
      );
    }),
    http.post('/api/boros/roll/execute', async ({ request }) => {
      n += 1;
      return onRollExecute((await request.json()) as RollBody, n);
    }),
  );
}

async function armAndHold(user: ReturnType<typeof userEvent.setup>, opts: { sharingOn?: boolean } = {}) {
  renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />, opts);
  const dialog = await screen.findByRole('dialog');
  // REVIEW: the hold unlocks once the roll is quoted and the agent is live.
  await toReview(dialog);
  const confirm = await within(dialog).findByRole('button', { name: 'Roll over' });
  await waitFor(() => expect(confirm).not.toBeDisabled(), { timeout: 4_000 });
  await user.pointer({ keys: '[MouseLeft>]', target: confirm });
  return dialog;
}

beforeEach(() => {
  localStorage.setItem(STRATEGY_STORAGE_KEY, JSON.stringify({ address: ADDRESS }));
  fitSize = undefined;
  deepSize = 60;
  deepApr = 0.013;
  bandApr = undefined;
  spreadListed = false;
  spreadCloseOnly = false;
  otherCollateral = false;
  hlNewCloseOnly = false;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('RollOverModal — the pick page', () => {
  it('defaults the size to what fills at the WIDEST tolerance the roll may carry, LESS a 5% buffer; the shortcuts override it', async () => {
    const user = userEvent.setup();
    fitSize = 40;
    deepSize = 50; // the whole side holds 90
    install();
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    const box = within(dialog).getByLabelText('Size to roll (ETH)');
    // Whole position until the quotes land, then the books' own limit. Only
    // 40 fills inside the 1% seed, but the modal widens the tolerance for any
    // size the band reaches, so the level 1.3% out counts too: 90. A size ON
    // the limit is one cancelled lot from a refused batch, so 5% is kept
    // back: 85.5. Sizing at the seed defaulted a live 870 ETH pair to 0.0095
    // ETH off one stray level (his catch 2026-09-23).
    await waitFor(() => expect(box).toHaveValue('85.5'), { timeout: 4_000 });
    expect(within(dialog).getByText('ETH · 86%')).toBeInTheDocument();
    // The size speaks for itself: no sentence explaining it (his call 2026-09-20).
    expect(within(dialog).queryByRole('note')).not.toBeInTheDocument();

    // The four grips: each sets the share and counts as the trader's choice,
    // so the default's note goes and no later quote moves the size back.
    const shortcuts = within(dialog).getByRole('radiogroup', { name: 'Share shortcuts' });
    expect(within(shortcuts).getAllByRole('radio').map((b) => b.textContent)).toEqual(['25%', '50%', '75%', '100%', 'Custom %']);
    await user.click(within(shortcuts).getByRole('radio', { name: '75%' }));
    expect(box).toHaveValue('75');
    await user.click(within(shortcuts).getByRole('radio', { name: '25%' }));
    expect(box).toHaveValue('25');
    await user.click(within(shortcuts).getByRole('radio', { name: '100%' }));
    expect(box).toHaveValue('100');
  });

  it('the buffer never shaves a position the books hold with room to spare', async () => {
    // 106 inside the seed: 106 × 0.95 = 100.7 still covers the 100 held.
    fitSize = 106;
    install();
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findAllByText(/^\d+\.\d+%$/, undefined, { timeout: 4_000 });
    await new Promise((r) => setTimeout(r, 300));
    expect(within(dialog).getByLabelText('Size to roll (ETH)')).toHaveValue('100');
  });

  it('sizing up past the seed WIDENS the tolerance silently, and the review opens on it', async () => {
    const user = userEvent.setup();
    const pairSims: PairSimBody[] = [];
    const rollSims: RollBody[] = [];
    fitSize = 40;
    install({ onPairSimulate: (b) => pairSims.push(b), onRollSimulate: (b) => rollSims.push(b) });
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    const box = within(dialog).getByLabelText('Size to roll (ETH)');
    // The whole 100 sits inside the band (40 + 60), so it is the default.
    await waitFor(() => expect(box).toHaveValue('95'), { timeout: 4_000 });

    // 75 needs the level 1.3% out: 1.3% × 1.1 headroom = 1.43%, on BOTH
    // batches (both books are this ladder). No warning — it is just done.
    await user.click(within(dialog).getByRole('radio', { name: '75%' }));
    await waitFor(() => {
      const last = pairSims.at(-1)!;
      expect(last.legs[0].size).toBe(75);
      expect(last.legs[0].slippageApr).toBeCloseTo(0.0143, 9);
      expect(last.legs[1].slippageApr).toBeCloseTo(0.0143, 9);
    }, { timeout: 4_000 });
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();

    // The review inherits it rather than falling back to the 1% seed.
    await toReview(dialog);
    await waitFor(() => {
      const last = rollSims.at(-1)!;
      expect(last.exit.legs[0].slippageApr).toBeCloseTo(0.0143, 9);
      expect(last.entry.legs[1].slippageApr).toBeCloseTo(0.0143, 9);
    }, { timeout: 4_000 });
  });

  it('warns when the book does not hold the size, and offers the most that rolls', async () => {
    const user = userEvent.setup();
    fitSize = 40;
    deepSize = 30; // the whole side holds 70
    install();
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    const box = within(dialog).getByLabelText('Size to roll (ETH)');
    // The default already sits inside what the book holds: no warning.
    await waitFor(() => expect(box).toHaveValue('66.5'), { timeout: 4_000 });
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('radio', { name: '75%' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(/Size too big: .+ does not hold this much liquidity\. The most that rolls now is 70 ETH\./);
    // One click takes the most that rolls, less the buffer: 70 × 0.95.
    await user.click(within(alert).getByRole('button', { name: /Roll 66\.5 ETH instead/ }));
    expect(box).toHaveValue('66.5');
    await waitFor(() => expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument());
  });

  it("warns when the size only fills past the venue's rate limit", async () => {
    const user = userEvent.setup();
    fitSize = 40;
    bandApr = 0.012; // the level 1.3% out is past the band
    install();
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    const box = within(dialog).getByLabelText('Size to roll (ETH)');
    // Past the band nothing more counts: the default is what fills inside
    // it, 40, less the buffer.
    await waitFor(() => expect(box).toHaveValue('38'), { timeout: 4_000 });
    await user.click(within(dialog).getByRole('radio', { name: '75%' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /Size too big: .+ only fills it past the venue's rate limit\. The most that rolls now is 40 ETH\./,
    );
  });

  it('a cleared size keeps the hold on screen, disabled', async () => {
    const user = userEvent.setup();
    install();
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    const box = within(dialog).getByLabelText('Size to roll (ETH)');
    await waitFor(() => expect(box).toHaveValue('100'), { timeout: 4_000 });
    await user.clear(box);
    expect(await within(dialog).findByRole('button', { name: 'Roll over' })).toBeDisabled();
  });

  it('the header is the title alone; the venues sit in the steps below', async () => {
    install();
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading').textContent).toBe('Roll over Boros position');
    await waitFor(() => expect(within(dialog).getAllByText(/Gate/).length).toBeGreaterThan(0));
  });

  it('with no ladder reported, or one that holds the position many times over, the whole position is the default', async () => {
    fitSize = 500;
    install();
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findAllByText(/^\d+\.\d+%$/, undefined, { timeout: 4_000 });
    await new Promise((r) => setTimeout(r, 300));
    expect(within(dialog).getByLabelText('Size to roll (ETH)')).toHaveValue('100');
  });

  it('prices the options at each batch\'s own seeded tolerance, not the server\'s flat default', async () => {
    const sims: PairSimBody[] = [];
    install({ onPairSimulate: (b) => sims.push(b) });
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    await screen.findByRole('dialog');
    await waitFor(() => expect(sims.filter((s) => s.intent === 'open').length).toBeGreaterThan(0), { timeout: 4_000 });
    // These fixture markets report no deviation cap, so the seed is the 1%
    // fallback — which is NOT the context's 0.25% default.
    for (const s of sims) {
      expect(s.legs[0].slippageApr).toBeCloseTo(0.01, 9);
      expect(s.legs[1].slippageApr).toBeCloseTo(0.01, 9);
    }
  });
});

describe('RollOverModal — spread target', () => {
  it('spread target: the next maturity with a spread rolls into the one spread market', async () => {
    spreadListed = true;
    const user = userEvent.setup();
    const entries: PairSimBody[] = [];
    const sent: RollBody[] = [];
    install({
      onPairSimulate: (b) => {
        if (b.intent === 'open') entries.push(b);
      },
      onRollExecute: (body) => {
        sent.push(body);
        return okRoll(body);
      },
    });
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(entries.length).toBeGreaterThan(0), { timeout: 4_000 });
    expect(entries.at(-1)!.legs).toEqual([expect.objectContaining({ marketId: SPREAD_NEW, direction: 'short' })]);
    await toReview(dialog);
    const confirm = await within(dialog).findByRole('button', { name: 'Roll over' });
    await waitFor(() => expect(confirm).not.toBeDisabled(), { timeout: 4_000 });
    expect((await within(dialog).findAllByText(/4\.00%/)).length).toBeGreaterThan(0);
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: 4_000 });
    expect(sent[0].entry.legs).toEqual([expect.objectContaining({ marketId: SPREAD_NEW, direction: 'short', size: 100 })]);
    expect(sent[0].exit.legs).toHaveLength(2);
    expect(Object.keys(sent[0].clientOrderIds)).toContain(`entry:${SPREAD_NEW}`);
  });

  it('spread target, open only: the review names the spread market it opens, not the two venues', async () => {
    spreadListed = true;
    const user = userEvent.setup();
    const entries: PairSimBody[] = [];
    install({
      onPairSimulate: (b) => {
        if (b.intent === 'open') entries.push(b);
      },
    });
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: 'Open only (keep old positions)' }));
    await toReview(dialog);
    await waitFor(() => expect(entries.at(-1)!.legs).toEqual([expect.objectContaining({ marketId: SPREAD_NEW, direction: 'short' })]), { timeout: 4_000 });
    const open = region(dialog, 'Open');
    // Margin is the total only, no per-market row; the one position under it
    // does not repeat the market's name.
    expect(await within(open).findByText('Margin usage', undefined, { timeout: 4_000 })).toBeInTheDocument();
    expect(within(open).queryByText(/margin$/)).toBeNull();
    expect(rowText(open, 'Position after')).toBe('Position after100 ETH→200 ETH');
  });

  it('the Open only hover says the old positions stay open with no perps', async () => {
    const user = userEvent.setup();
    install({});
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: 'Open only (keep old positions)' }));
    await within(dialog).findByText('Size to open');
    await user.hover(within(dialog).getByText('Open only (keep old positions)'));
    const card = await screen.findByRole('tooltip');
    expect(card).toHaveTextContent('Your perps hedge the new positions.');
    expect(card).toHaveTextContent(/positions stay open with no perps until they mature/);
  });

  it('a close-only single at the target maturity is no target: the window does not open on a market that takes no open', async () => {
    hlNewCloseOnly = true;
    const entries: PairSimBody[] = [];
    install({
      onPairSimulate: (b) => {
        if (b.intent === 'open') entries.push(b);
      },
    });
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/No later maturity on both venues yet/, undefined, { timeout: 4_000 })).toBeInTheDocument();
    expect(entries).toEqual([]);
    expect(within(dialog).queryByRole('button', { name: 'Roll over' })).not.toBeInTheDocument();
  });

  it('a close-only spread at the target maturity counts as no spread: the roll goes into the two singles', async () => {
    spreadListed = true;
    spreadCloseOnly = true;
    const entries: PairSimBody[] = [];
    install({
      onPairSimulate: (b) => {
        if (b.intent === 'open') entries.push(b);
      },
    });
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    await screen.findByRole('dialog');
    await waitFor(() => expect(entries.length).toBeGreaterThan(0), { timeout: 4_000 });
    expect(entries.at(-1)!.legs.map((l) => l.marketId).sort()).toEqual([GATE_NEW, HL_NEW].sort());
    expect(entries.some((b) => b.legs.some((l) => l.marketId === SPREAD_NEW))).toBe(false);
  });
});

describe('RollOverModal — collateral', () => {
  it('rolls into the held coin\'s market when the venue lists another collateral at the new maturity', async () => {
    otherCollateral = true;
    const entries: PairSimBody[] = [];
    install({
      onPairSimulate: (b) => {
        if (b.intent === 'open') entries.push(b);
      },
    });
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    await screen.findByRole('dialog');
    await waitFor(() => expect(entries.length).toBeGreaterThan(0), { timeout: 4_000 });
    expect(entries.at(-1)!.legs.map((l) => l.marketId).sort()).toEqual([GATE_NEW, HL_NEW].sort());
    expect(entries.some((b) => b.legs.some((l) => l.marketId === HL_NEW_USDT))).toBe(false);
  });
});

describe('RollOverModal — the atomic roll', () => {
  it('with data sharing on, records the press with both quotes, and the roll send names it', async () => {
    const user = userEvent.setup();
    const events: Array<Record<string, unknown>> = [];
    const sends: Array<string | null> = [];
    install();
    server.use(
      http.post('/api/sharing/events', async ({ request }) => {
        events.push((await request.json()) as Record<string, unknown>);
        return new HttpResponse(null, { status: 204 });
      }),
      http.post('/api/boros/roll/execute', async ({ request }) => {
        sends.push(request.headers.get('x-sharing-submit'));
        return okRoll((await request.json()) as RollBody);
      }),
    );
    await armAndHold(user, { sharingOn: true });
    await waitFor(() => expect(sends).toHaveLength(1), { timeout: 4_000 });
    await waitFor(() => expect(events).toHaveLength(1));
    const event = events[0] as { id: string; legs: Array<Record<string, unknown>>; shown: Array<{ key: string; value: number | null }> };
    expect(event).toMatchObject({ type: 'submit', action: 'roll', button: 'boros-roll' });
    expect(event.legs.map((l) => l.marketId).sort()).toEqual([GATE_OLD, HL_OLD, GATE_NEW, HL_NEW].sort());
    expect(event.shown).toContainEqual(expect.objectContaining({ key: 'size', value: 100 }));
    expect(event.shown.map((r) => r.key)).toEqual(expect.arrayContaining(['netApr', 'exitToleranceApr', 'entryToleranceApr']));
    expect(sends).toEqual([event.id]);
  });

  it('sends ONE roll carrying both steps, the size and four distinct ids, then shows the rolled line', async () => {
    const user = userEvent.setup();
    const sent: RollBody[] = [];
    install({ onRollExecute: (body) => { sent.push(body); return okRoll(body); } });
    const dialog = await armAndHold(user);
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: 4_000 });

    const [body] = sent;
    // Closing reverses the held sides: Gate LONG is sold, Hyperliquid SHORT bought.
    expect(body.exit.legs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ marketId: GATE_OLD, direction: 'short', size: 100 }),
        expect.objectContaining({ marketId: HL_OLD, direction: 'long', size: 100 }),
      ]),
    );
    expect(body.entry.legs[0]).toMatchObject({ marketId: GATE_NEW, direction: 'long', size: 100 });
    expect(body.entry.legs[1]).toMatchObject({ marketId: HL_NEW, direction: 'short', size: 100 });

    expect(Object.keys(body.clientOrderIds).sort()).toEqual(
      [`entry:${GATE_NEW}`, `entry:${HL_NEW}`, `exit:${GATE_OLD}`, `exit:${HL_OLD}`].sort(),
    );
    expect(new Set(Object.values(body.clientOrderIds)).size).toBe(4);
    expect(Object.values(body.clientOrderIds).every(Boolean)).toBe(true);

    expect(await within(dialog).findByText(/Rolled 100 ETH to/)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();
    expect(within(dialog).getByRole('status')).toHaveTextContent(/Exit · .*2 of 2 legs/);
    // No second send, and no alert on a clean roll.
    await new Promise((r) => setTimeout(r, 250));
    expect(sent).toHaveLength(1);
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a refused roll trades nothing: it names the leg and Retry re-sends the SAME four ids', async () => {
    const user = userEvent.setup();
    const sent: RollBody[] = [];
    install({
      onRollExecute: (body, n) => {
        sent.push(body);
        if (n === 1) return HttpResponse.json(executeBody(body, refusedResult(body, `entry:${GATE_NEW}`, 'insufficient-margin', 'not enough margin')));
        return okRoll(body);
      },
    });
    const dialog = await armAndHold(user);
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: 4_000 });

    // Nothing traded, and the reason is prefixed with the named leg's market.
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(/Nothing was traded/);
    expect(alert).toHaveTextContent(/Gate ETH 30 Oct 2026: not enough margin/);
    expect(within(dialog).queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Back' })).toHaveClass('flex-1');
    await user.click(within(dialog).getByRole('button', { name: 'Legs' }));
    expect(within(dialog).getByText('Exit')).toBeInTheDocument();
    expect(within(dialog).getByText('Re-entry')).toBeInTheDocument();

    const retry = within(dialog).getByRole('button', { name: 'Retry' });
    await user.pointer({ keys: '[MouseLeft>]', target: retry });
    await waitFor(() => expect(sent).toHaveLength(2), { timeout: 4_000 });
    // The whole point of the memo: the same four ids, never re-minted.
    expect(sent[1].clientOrderIds).toEqual(sent[0].clientOrderIds);
    expect(await within(dialog).findByText(/Rolled 100 ETH/)).toBeInTheDocument();
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a re-quote that widens the bound during a refused send does not reach Retry: it re-sends the first body, and the pick stays off screen', async () => {
    const user = userEvent.setup();
    fitSize = 40;
    const sent: RollBody[] = [];
    install({
      onRollExecute: async (body, n) => {
        sent.push(body);
        if (n > 1) return okRoll(body);
        deepApr = 0.016;
        await new Promise((r) => setTimeout(r, 11_000));
        return HttpResponse.json(executeBody(body, refusedResult(body, `entry:${GATE_NEW}`, 'insufficient-margin', 'not enough margin')));
      },
    });
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByLabelText('Size to roll (ETH)')).toHaveValue('95'), { timeout: 4_000 });
    await toReview(dialog);
    const confirm = await within(dialog).findByRole('button', { name: 'Roll over' }, { timeout: 4_000 });
    await waitFor(() => expect(confirm).not.toBeDisabled(), { timeout: 4_000 });
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: 4_000 });
    expect(sent[0].exit.legs[0].slippageApr).toBeCloseTo(0.0143, 9);
    // The size was fixed on the choose step; the review has no box to edit.
    expect(within(dialog).queryByLabelText('Size to roll (ETH)')).not.toBeInTheDocument();
    const retry = await within(dialog).findByRole('button', { name: 'Retry' }, { timeout: 15_000 });
    expect(within(dialog).queryByLabelText('Size to roll (ETH)')).not.toBeInTheDocument();
    await user.pointer({ keys: '[MouseLeft>]', target: retry });
    await waitFor(() => expect(sent).toHaveLength(2), { timeout: 4_000 });
    expect(sent[1]).toEqual(sent[0]);
  }, 30_000);

  it('a roll refused for slippage: Back reopens the review, and the raised bound goes out with the same ids', async () => {
    const user = userEvent.setup();
    const sent: RollBody[] = [];
    install({
      onRollExecute: (body, n) => {
        sent.push(body);
        if (n === 1) return HttpResponse.json(executeBody(body, refusedResult(body, `entry:${GATE_NEW}`, 'slippage-exceeds-max', 'fills past your max slippage')));
        return okRoll(body);
      },
    });
    const dialog = await armAndHold(user);
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: 4_000 });
    await user.click(await within(dialog).findByRole('button', { name: 'Back' }));
    // Back is the REVIEW, not the pick: the size and maturity stay fixed, and
    // the max slippage is raised right here.
    expect(within(dialog).queryByLabelText('Size to roll (ETH)')).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('radiogroup')).not.toBeInTheDocument();
    const [, entryMax] = within(dialog).getAllByTitle(/Change max slippage/);
    await user.click(entryMax);
    const entrySlip = within(dialog).getByLabelText('Re-entry max slippage, % APR');
    await user.clear(entrySlip);
    await user.type(entrySlip, '2');
    const confirm = within(dialog).getByRole('button', { name: 'Roll over' });
    await waitFor(() => expect(confirm).not.toBeDisabled(), { timeout: 4_000 });
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(sent).toHaveLength(2), { timeout: 4_000 });
    expect(sent[1].entry.legs[0].slippageApr).toBeCloseTo(0.02, 9);
    expect(sent[1].exit.legs[0].size).toBe(sent[0].exit.legs[0].size);
    expect(sent[1].clientOrderIds).toEqual(sent[0].clientOrderIds);
  });

  it.each([
    [409, true],
    [500, false],
  ])('a %i on send offers Back only when the server refused before sending: %s', async (status, back) => {
    const user = userEvent.setup();
    install({
      onRollExecute: () =>
        HttpResponse.json({ ok: false, error: { category: status === 409 ? 'validation' : 'upstream', message: 'refused', retryable: false } }, { status }),
    });
    const dialog = await armAndHold(user);
    await within(dialog).findByRole('button', { name: 'Retry' }, { timeout: 4_000 });
    expect(within(dialog).queryByRole('button', { name: 'Back' }) !== null).toBe(back);
  });

  it('the forward button waits while a typed size settles, and the new positions show at that size, one line per market', async () => {
    const user = userEvent.setup();
    install();
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    const next = await within(dialog).findByRole('button', { name: 'Roll over' });
    await waitFor(() => expect(next).not.toBeDisabled(), { timeout: 4_000 });
    const box = within(dialog).getByLabelText('Size to roll (ETH)');
    await user.clear(box);
    await user.type(box, '50');
    expect(next).toBeDisabled();
    await waitFor(() => expect(next).not.toBeDisabled(), { timeout: 4_000 });
    await toReview(dialog);
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Roll over' })).not.toBeDisabled(), { timeout: 4_000 });
    // Two separate markets: "Position after", then each market by name.
    const into = region(dialog, 'Roll into');
    expect(positionLines(into)).toEqual(['Gate50 ETH→100 ETH', 'Hyperliquid50 ETH→100 ETH']);
    expect(rowText(region(dialog, 'Summary'), 'Size')).toMatch(/50 ETH/);
  });

  it('an unconfirmed roll shows a rose warning and offers no retry', async () => {
    const user = userEvent.setup();
    const sent: RollBody[] = [];
    install({ onRollExecute: (body) => { sent.push(body); return HttpResponse.json(executeBody(body, unknownResult(body))); } });
    const dialog = await armAndHold(user);
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: 4_000 });

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/did not confirm this roll/);
    expect(within(dialog).queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();
    // No straggling resend from the unknown verdict.
    await new Promise((r) => setTimeout(r, 250));
    expect(sent).toHaveLength(1);
  });

  it('a 409 from execute is "not sent", and Retry re-sends the same ids', async () => {
    const user = userEvent.setup();
    const sent: RollBody[] = [];
    install({
      onRollExecute: (body, n) => {
        sent.push(body);
        if (n === 1) {
          return HttpResponse.json(
            { ok: false, error: { category: 'validation', message: 'Exit: the book moved', retryable: false }, data: { blockers: [] } },
            { status: 409 },
          );
        }
        return okRoll(body);
      },
    });
    const dialog = await armAndHold(user);
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: 4_000 });

    expect(await within(dialog).findByText('Roll not sent')).toBeInTheDocument();
    expect(within(dialog).getByText('the book moved')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Retry' })).toHaveClass('h-9');

    const retry = within(dialog).getByRole('button', { name: 'Retry' });
    await user.pointer({ keys: '[MouseLeft>]', target: retry });
    await waitFor(() => expect(sent).toHaveLength(2), { timeout: 4_000 });
    // A thrown request must reuse the ids too: a lost response is answered
    // from the memo, a 409 or refusal executes again.
    expect(sent[1].clientOrderIds).toEqual(sent[0].clientOrderIds);
    expect(await within(dialog).findByText(/Rolled 100 ETH/)).toBeInTheDocument();
  });

  it('a replayed response notes that nothing was sent twice', async () => {
    const user = userEvent.setup();
    install({ onRollExecute: (body) => HttpResponse.json(executeBody(body, rolledResult(body), true)) });
    const dialog = await armAndHold(user);
    expect(await within(dialog).findByText(/Rolled 100 ETH/)).toBeInTheDocument();
    expect(within(dialog).getByText(/This result is from the earlier send/)).toBeInTheDocument();
  });
});

describe('RollOverModal — the review page', () => {
  it('carries a per-batch tolerance into the one roll request and its execute body, with no acknowledgement box', async () => {
    const user = userEvent.setup();
    const sims: RollBody[] = [];
    const sent: RollBody[] = [];
    install({ onRollExecute: (body) => { sent.push(body); return okRoll(body); }, onRollSimulate: (b) => sims.push(b) });
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');

    // Max slippage is not on Choose: it is set on the review.
    expect(within(dialog).queryByTitle(/Change max slippage/)).not.toBeInTheDocument();

    // A roll IS a close of these legs: no box to tick, no acknowledgement blocker.
    await toReview(dialog);
    const confirm = await within(dialog).findByRole('button', { name: 'Roll over' });
    await waitFor(() => expect(confirm).not.toBeDisabled(), { timeout: 4_000 });
    expect(within(dialog).queryByText(/Tick the acknowledgement/)).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('checkbox')).not.toBeInTheDocument();

    // Two tolerances, one per batch: widening the EXIT re-quotes only the
    // close side of the roll; the re-entry keeps its seed.
    const [exitMax, entryMax] = within(dialog).getAllByTitle(/Change max slippage/);
    await user.click(exitMax);
    const exitSlip = within(dialog).getByLabelText('Exit max slippage, % APR');
    await user.clear(exitSlip);
    await user.type(exitSlip, '1.5');
    await waitFor(() => {
      const last = sims.at(-1)!;
      expect(last.exit.legs[0].slippageApr).toBeCloseTo(0.015, 9);
      expect(last.exit.legs[1].slippageApr).toBeCloseTo(0.015, 9);
      // Untouched, so still on its seed (the 1% fallback for these markets).
      expect(last.entry.legs[0].slippageApr).toBeCloseTo(0.01, 9);
    }, { timeout: 4_000 });

    await user.click(entryMax);
    const entrySlip = within(dialog).getByLabelText('Re-entry max slippage, % APR');
    await user.clear(entrySlip);
    await user.type(entrySlip, '2');
    await waitFor(() => {
      const last = sims.at(-1)!;
      expect(last.entry.legs[0].slippageApr).toBeCloseTo(0.02, 9);
      expect(last.entry.legs[1].slippageApr).toBeCloseTo(0.02, 9);
    }, { timeout: 4_000 });

    // The hold sends ONE roll, each batch at the tolerance set on the review.
    await waitFor(() => expect(confirm).not.toBeDisabled(), { timeout: 4_000 });
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: 4_000 });
    expect(sent[0].exit.legs[0].slippageApr).toBeCloseTo(0.015, 9);
    expect(sent[0].exit.legs[1].slippageApr).toBeCloseTo(0.015, 9);
    expect(sent[0].entry.legs[0].slippageApr).toBeCloseTo(0.02, 9);
    expect(sent[0].entry.legs[1].slippageApr).toBeCloseTo(0.02, 9);
  });

  it('a max slippage out of range on the review blocks the hold and says why', async () => {
    const user = userEvent.setup();
    install({});
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await toReview(dialog);
    const confirm = await within(dialog).findByRole('button', { name: 'Roll over' });
    await waitFor(() => expect(confirm).not.toBeDisabled(), { timeout: 4_000 });
    const [, entryMax] = within(dialog).getAllByTitle(/Change max slippage/);
    await user.click(entryMax);
    const entrySlip = within(dialog).getByLabelText('Re-entry max slippage, % APR');
    await user.clear(entrySlip);
    await waitFor(() => expect(confirm).toBeDisabled(), { timeout: 4_000 });
    await user.type(entrySlip, '2');
    await waitFor(() => expect(confirm).not.toBeDisabled(), { timeout: 4_000 });
  });

  it('the review fixes size and maturity as chosen — no box, no shares, no maturities — and Back keeps them', async () => {
    const user = userEvent.setup();
    const sims: RollBody[] = [];
    install({ onRollSimulate: (b) => sims.push(b) });
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    const box = within(dialog).getByLabelText('Size to roll (ETH)');
    await waitFor(() => expect(box).toHaveValue('100'), { timeout: 4_000 });
    // A non-default choice: 50%.
    await user.click(within(dialog).getByRole('radio', { name: '50%' }));
    await toReview(dialog);

    await waitFor(() => expect(sims.length).toBeGreaterThan(0), { timeout: 4_000 });
    const last = sims.at(-1)!;
    expect(last.exit.legs.map((l) => [l.marketId, l.size])).toEqual([[GATE_OLD, 50], [HL_OLD, 50]]);
    expect(last.entry.legs.map((l) => [l.marketId, l.size])).toEqual([[GATE_NEW, 50], [HL_NEW, 50]]);
    expect(rowText(region(dialog, 'Summary'), 'Size')).toMatch(/50 ETH/);
    // No size box, no shares, no maturities: the only inputs are the
    // slippage editors, closed until opened.
    expect(within(dialog).queryByLabelText('Size to roll (ETH)')).not.toBeInTheDocument();
    expect(within(dialog).queryAllByRole('textbox')).toHaveLength(0);
    expect(within(dialog).queryByRole('radiogroup')).not.toBeInTheDocument();
    expect(within(dialog).getAllByTitle(/Change max slippage/)).toHaveLength(2);

    // A bound raised on the review re-prices at the SAME size and markets.
    await user.click(within(dialog).getAllByTitle(/Change max slippage/)[1]);
    const entrySlip = within(dialog).getByLabelText('Re-entry max slippage, % APR');
    await user.clear(entrySlip);
    await user.type(entrySlip, '1.2');
    await waitFor(() => {
      const q = sims.at(-1)!;
      expect(q.entry.legs.map((l) => [l.marketId, l.size, l.slippageApr])).toEqual([[GATE_NEW, 50, 0.012], [HL_NEW, 50, 0.012]]);
      expect(q.exit.legs.map((l) => [l.marketId, l.size])).toEqual([[GATE_OLD, 50], [HL_OLD, 50]]);
    }, { timeout: 4_000 });

    // Back: the pick as the trader left it, with no slippage editor on it.
    await user.click(within(dialog).getByRole('button', { name: 'Back' }));
    expect(within(dialog).getByLabelText('Size to roll (ETH)')).toHaveValue('50');
    const options = within(dialog).getAllByRole('radio', { name: /2026|2027/ });
    expect(options.filter((o) => o.getAttribute('aria-checked') === 'true')).toHaveLength(1);
    expect(within(dialog).queryByTitle(/Change max slippage/)).not.toBeInTheDocument();
  });

  it('F-D: a new market that holds the other side asks for the tick, shows it, and sends it', async () => {
    const user = userEvent.setup();
    const sims: RollBody[] = [];
    const sent: RollBody[] = [];
    install({ onRollExecute: (body) => { sent.push(body); return okRoll(body); } });
    // Another pair holds 0.004 the other way on the re-entry's first market:
    // Boros nets the two, so the roll flips that position.
    server.use(
      http.post('/api/boros/roll/simulate', async ({ request }) => {
        const body = (await request.json()) as RollBody;
        sims.push(body);
        const acked = body.opposingAcknowledged === true;
        const entry = simulation({ ...body.entry, intent: 'open' });
        const l0 = entry.legs[0];
        const held = l0.direction === 'short' ? 0.004 : -0.004;
        l0.sizing = { ...l0.sizing, currentSize: held, resultingSize: held + l0.sizing.deltaSize, opposing: true, flips: true };
        return HttpResponse.json(
          env({
            exit: { simulation: simulation({ ...body.exit, intent: 'close' }), gate: pairGate() },
            entry: { simulation: entry, gate: { ...pairGate(), requiresAcknowledgement: true, opposingLegs: [0] } },
            gate: rollGate({
              blockers: acked ? [] : [{ code: 'flip-unacknowledged', message: 'Re-entry: Tick the acknowledgement to confirm what happens to your existing position.' }],
            }),
            cancelOrdersOn: [],
            simulatedAtMs: Date.now(),
            gasBalanceUsd: 5,
          }),
        );
      }),
    );
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await toReview(dialog);

    const box = await within(dialog).findByRole('checkbox');
    expect(within(dialog).getByText(/I understand this closes my existing .* position of 0\.004 ETH, realizing its PnL, and opens/)).toBeInTheDocument();
    const confirm = within(dialog).getByRole('button', { name: 'Roll over' });
    expect(confirm).toBeDisabled();
    expect(sims.at(-1)!.opposingAcknowledged).toBe(false);

    await user.click(box);
    await waitFor(() => expect(confirm).not.toBeDisabled(), { timeout: 4_000 });
    expect(sims.at(-1)!.opposingAcknowledged).toBe(true);
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: 4_000 });
    expect(sent[0].opposingAcknowledged).toBe(true);
  });

  it('reads the margin, the warnings and the blockers straight from the roll gate', async () => {
    install({
      gate: () =>
        rollGate({
          blockers: [{ code: 'venue-refused', message: 'The venue refuses this roll — Re-entry Gate ETH 30 Oct 2026: Insufficient liquidity. Widen the tolerance or reduce the size.' }],
          warnings: ['Rolling will auto-top-up gas by about $2 — it is billed to your prepaid gas pot.'],
          margin: { need: 5, availableBefore: 4, availableAfter: -2, shortfall: 2 },
        }),
    });
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await toReview(dialog);

    // A refusal the cards do not explain is listed once, and holds the confirm shut.
    expect(await within(dialog).findByText(/Re-entry Gate ETH 30 Oct 2026: Insufficient liquidity/)).toBeInTheDocument();
    expect(within(dialog).getAllByText(/Insufficient liquidity/)).toHaveLength(1);
    expect(within(dialog).getByRole('button', { name: 'Roll over' })).toBeDisabled();
    // The gate warning renders (the two-batch flow dropped these).
    expect(within(dialog).getByText(/auto-top-up gas by about \$2/)).toBeInTheDocument();
    const fund = region(dialog, MARGIN_CARD);
    expect(rowText(fund, 'Margin required')).toBe('Margin requiredfor the new positions5 ETH ≈ $12,500');
    expect(rowText(fund, 'Available margin')).toMatch(/^Available marginBefore → after4→-2 ETH ≈ -\$5,000$/);
    expect(within(fund).getByText(/^About 2 ETH short — the venue refuses the roll\./)).toBeInTheDocument();
    expect(within(fund).getByLabelText('Not enough margin')).toHaveClass('text-guava');
    expect(fund).toHaveClass('border-amber-500/40');
  });

  for (const [label, before, gap, qty] of [
    ['$50', 0.004, 0.0200001234, '0.020001 ETH'],
    ['$6M', 900, 2400.123456, '2,400.13 ETH'],
  ] as const) {
    it(`a roll short by ${label} says the shortfall once, rounded up, and keeps the larger suggested top-up in the margin card`, async () => {
      install({
        gate: () => rollGate({ margin: { need: before + gap, availableBefore: before, availableAfter: -gap, shortfall: gap, suggestedTopUp: gap * 2 } as BorosRollGate['margin'] }),
      });
      renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
      const dialog = await screen.findByRole('dialog');
      await toReview(dialog);
      const fund = await within(dialog).findByRole('region', { name: MARGIN_CARD });
      const short = await within(fund).findByText(/^About .* short — /, undefined, { timeout: 4_000 });
      expect(short.textContent).toBe(`About ${qty} short — the venue refuses the roll. Top up before rolling, or roll a smaller size.`);
      expect(within(fund).getByText('Suggested top-up amount')).toBeInTheDocument();
      expect(within(dialog).getAllByText(/ short — /)).toHaveLength(1);
    });
  }

  it('a batch the venue refused for margin: the card shows before → after the closes and the shortfall, and the refusal is not said twice', async () => {
    install({
      gate: () =>
        rollGate({
          blockers: [{ code: 'venue-refused', message: 'The venue refuses this roll:\nRe-entry · Hyperliquid ETH 30 Oct 2026 — Not enough margin. Add margin or roll a smaller size.' }],
          // The batch reverted: no after — but the venue reports the state between the closes and the opens.
          margin: { need: 0.113, availableBefore: 0.0525, availableAfter: null, availableAfterExit: 0.084, shortfall: 0.029 },
        }),
    });
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await toReview(dialog);
    const fund = await within(dialog).findByRole('region', { name: MARGIN_CARD });
    await within(fund).findByText(/^About 0\.029 ETH short — the venue refuses the roll\./, undefined, { timeout: 4_000 });
    expect(rowText(fund, 'Available margin')).toBe('Available marginBefore → after the old positions close0.0525→0.084 ETH ≈ $210');
    // The margin card already says it: no red "The venue refuses this roll" box.
    expect(within(dialog).queryByText(/The venue refuses this roll/)).toBeNull();
    expect(within(dialog).queryByText(/Not enough margin\. Add margin/)).toBeNull();
    expect(within(dialog).queryByText('Simulation failed')).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Roll over' })).toBeDisabled();
  });

  it('a comfortably funded roll ticks the margin card green and shows the suggested top-up in it', async () => {
    install({
      gate: () => rollGate({ margin: { need: 5, availableBefore: 895, availableAfter: 900, shortfall: 0, suggestedTopUp: 2.5 } as BorosRollGate['margin'] }),
    });
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await toReview(dialog);
    const fund = await within(dialog).findByRole('region', { name: MARGIN_CARD });
    await within(fund).findByLabelText('Enough margin', undefined, { timeout: 4_000 });
    expect(fund).toHaveClass('border-emerald-500/25');
    expect(within(fund).getByText(MARGIN_CARD)).toBeInTheDocument();
    expect(rowText(fund, 'Suggested top-up amount')).toMatch(/\+2\.5 ETH ≈ \$6,250/);
    expect(rowText(fund, 'Available margin')).toBe('Available marginBefore → after895→900 ETH ≈ $2,250,000');
    expect(within(fund).queryByText(/ short — /)).toBeNull();
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
  });

  for (const [label, margin, fees, need] of [
    ['the open fees explain a shortfall', { need: 0.00098552, availableBefore: 0.00081451, availableAfter: null, availableAfterExit: 0.00099395, openFees: 0.0000191, shortfall: 0.00001067 }, '0.0000191', '0.00098552'],
    ['rows that rounding would make look enough show every decimal', { need: 1, availableBefore: 0.5, availableAfter: null, availableAfterExit: 1.01906, openFees: 0.01908, shortfall: 0.00002 }, '0.01908', '1'],
  ] as const) {
    it(`Roll over margin card: ${label}`, async () => {
      install({ gate: () => rollGate({ blockers: [{ code: 'venue-refused', message: 'Not enough margin' }], margin: { ...margin } }) });
      renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
      const dialog = await screen.findByRole('dialog');
      await toReview(dialog);
      const fund = await within(dialog).findByRole('region', { name: MARGIN_CARD });
      await within(fund).findByText(/ short — the venue refuses the roll\./, undefined, { timeout: 4_000 });
      expect(rowText(fund, 'Open fees')).toContain(`Open fees${fees} ETH`);
      expect(rowText(fund, 'Margin required')).toContain(`${need} ETH`);
      expect(rowText(fund, 'Available margin')).toContain(`${margin.availableAfterExit} ETH`);
    });
  }

  it('a margin refusal with no figure for the account still shows the cross and one plain sentence', async () => {
    install({
      gate: () =>
        rollGate({
          blockers: [{ code: 'venue-refused', message: 'The venue refuses this roll — Not enough margin. Add margin or roll a smaller size.' }],
          margin: { need: null, availableBefore: null, availableAfter: null, availableAfterExit: null, shortfall: 0, marginRefused: true },
        }),
    });
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await toReview(dialog);
    const fund = await within(dialog).findByRole('region', { name: MARGIN_CARD });
    await within(fund).findByLabelText('Not enough margin', undefined, { timeout: 4_000 });
    expect(within(fund).getByText(/^Not enough margin — the venue refuses the roll\./)).toBeInTheDocument();
    expect(within(dialog).queryByText(/The venue refuses this roll/)).toBeNull();
  });

  it('a refusal that is not only about margin stays in the blocker box beside the margin card', async () => {
    const mixed = 'The venue refuses this roll:\n• Re-entry · Gate ETH 30 Oct 2026: Not enough margin.\n• Exit · Hyperliquid ETH 25 Sep 2026: Insufficient liquidity.\nFix: Add margin or roll a smaller size.\nFix: Reduce the size.';
    install({
      gate: () => rollGate({ blockers: [{ code: 'venue-refused', message: mixed }], margin: { need: 5, availableBefore: 4, availableAfter: -2, shortfall: 2 } }),
    });
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await toReview(dialog);
    expect(await within(dialog).findByText(/Insufficient liquidity/, undefined, { timeout: 4_000 })).toBeInTheDocument();
    expect(within(region(dialog, MARGIN_CARD)).getByText(/^About 2 ETH short/)).toBeInTheDocument();
  });

  it('a quote that has aged out takes the tick off the margin card, with no cross', async () => {
    install();
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await toReview(dialog);
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Roll over' })).not.toBeDisabled(), { timeout: 4_000 });
    const fund = region(dialog, MARGIN_CARD);
    expect(within(fund).getByLabelText('Enough margin')).toBeInTheDocument();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 60_000);
    await waitFor(() => expect(within(fund).queryByLabelText('Enough margin')).toBeNull(), { timeout: 3_000 });
    expect(within(fund).queryByLabelText('Not enough margin')).toBeNull();
  });

  it('a pending quote shows the margin card with no mark, then ticks it once the roll can fund', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    install({ rollSimGate: gate });
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await toReview(dialog);
    const fund = await within(dialog).findByRole('region', { name: MARGIN_CARD });
    expect(within(fund).queryByLabelText('Not enough margin')).toBeNull();
    expect(within(fund).queryByLabelText('Enough margin')).toBeNull();
    // Both cards wait for the quote, the tolerance still editable.
    expect(within(region(dialog, 'Exit')).getByText('Pricing…')).toBeInTheDocument();
    expect(within(region(dialog, 'Roll into')).getByTitle('Change max slippage')).toBeInTheDocument();
    release();
    await within(fund).findByLabelText('Enough margin', undefined, { timeout: 4_000 });
  });

  it('two steps: the picker on Choose; on Review the summary, then 1 Exit and 2 Roll into, then 3 the margin card — every row shown, no Details toggle', async () => {
    install();
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} picker={<div>Pair picker</div>} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    // Choose: the picker, no cards, no Back.
    expect(within(dialog).getByRole('heading', { name: 'Roll over Boros position' })).toBeInTheDocument();
    expect(within(dialog).getByText('Pair picker')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('region', { name: 'Exit' })).toBeNull();
    await toReview(dialog);
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Roll over' })).not.toBeDisabled(), { timeout: 4_000 });
    expect(within(dialog).queryByText('Pair picker')).not.toBeInTheDocument();

    // In page order: Summary, How it executes, 1 Exit, 2 Roll into, 3 margin.
    const order = ['Summary', 'Exit', 'Roll into', MARGIN_CARD].map((name) => region(dialog, name));
    for (let i = 1; i < order.length; i += 1) {
      expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    const how = within(dialog).getByText('How it executes');
    expect(how.compareDocumentPosition(order[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const [, exit, into] = order;
    expect(exit.textContent).toMatch(/^1Exit\d{4}-\d{2}-\d{2}/);
    expect(into.textContent).toMatch(/^2Roll into\d{4}-\d{2}-\d{2}/);
    expect(region(dialog, MARGIN_CARD).textContent).toMatch(/^3Do you have enough margin\?/);

    // Exit: the trade PnL, its slippage, the margin it frees, its fee, and
    // where each old position ends — two markets, so each by name.
    for (const label of ['Est. total trade PnL', 'Margin freed', 'Trade fee · 2 markets', 'Position after']) {
      expect(within(exit).getByText(label)).toBeInTheDocument();
    }
    expect(positionLines(exit)).toEqual(['Gate100 ETH→0 ETH', 'Hyperliquid100 ETH→0 ETH']);
    // Roll into: the spread, liquidation, total margin, fee, slippage and the
    // positions after — no per-market margin rows repeating the total.
    for (const label of ['Est. spread after settlement fees', 'Liquidation APR', 'Margin usage', 'Trade fee · 2 markets', 'Position after']) {
      expect(within(into).getByText(label)).toBeInTheDocument();
    }
    expect(within(into).queryByText(/^(Gate|Hyperliquid) margin$/)).toBeNull();
    // Slippage is a tolerance, never a cost: each card's line carries its Max
    // control and no dollar figure.
    for (const card of [exit, into]) {
      const line = rowText(card, 'Slippage');
      expect(line).toMatch(/^SlippageEst\. \d[\d.,]*% \/ Max \d[\d.,]*% APR$/);
    }
    // Nothing folded away.
    expect(within(dialog).queryByRole('button', { name: /Details|Less|steps/ })).toBeNull();
    expect(within(dialog).queryByText('Total cost')).toBeNull();
  });

  it('the summary: You lock, the term, Size, Est. profit at maturity and Cost today with its parts on hover', async () => {
    const user = userEvent.setup();
    install();
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    // $1,232.87 of carry, less $100 of fees, plus a $219.18 exit gain.
    const option = () => within(dialog).getAllByRole('radio').find((r) => /left/.test(r.textContent ?? '')) as HTMLElement;
    await waitFor(() => expect(option().textContent).toMatch(/\$1,352\.05\$100\.00$/), { timeout: 4_000 });
    await toReview(dialog);
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Roll over' })).not.toBeDisabled(), { timeout: 4_000 });
    const summary = region(dialog, 'Summary');
    expect(summary.textContent).toMatch(/^You lock\+?\d[\d.]*%45dNet of fees and exit PnL/);
    expect(summary.textContent).toMatch(/Size100 ETH/);
    expect(summary.textContent).toMatch(/Est\. profit at maturity\+?\$1,352\.05/);
    expect(summary.textContent).toMatch(/Cost today[-−]\$100\.00/);
    await user.hover(within(summary).getByText('Cost today'));
    const card = await screen.findByRole('tooltip');
    expect(card.textContent).toBe('Exit fee−$50.00Re-entry fee−$50.00');
    // The exit's PnL in its own card, the same figure.
    expect(rowText(region(dialog, 'Exit'), 'Est. total trade PnL')).toMatch(/\$219\.18$/);
  });
});

/**
 * Open-only: open the new maturity and LEAVE the old legs running. No close,
 * so it is an ordinary pair OPEN over /boros/pair/execute — never the atomic
 * /boros/roll/execute — and the review has no exit batch.
 */
describe('RollOverModal — open only (keep old legs)', () => {
  type PairExecBody = {
    address: string;
    intent: string;
    legs: Leg[];
  };
  const pairExecuteBody = (body: PairExecBody) =>
    env({
      result: {
        legs: body.legs.map((l) => legFill(l.marketId, l.direction, l.size)),
        allLegsSubmitted: true,
        hedgedSize: body.legs[0].size,
        unhedgedSize: 0,
        unhedgedLeg: null,
        realisedSpreadApr: 0.04,
        partial: false,
        filledNothing: false,
      },
      estimate: simulation({ ...body, intent: 'open' }),
      warnings: [],
      replayed: false,
    });

  it('open only: the review fixes the mode, size and maturity as chosen, the Open max slippage is set there and sent, and Back keeps the pick', async () => {
    const user = userEvent.setup();
    const sims: PairSimBody[] = [];
    const opened: PairExecBody[] = [];
    install({ onPairSimulate: (b) => sims.push(b) });
    server.use(
      http.post('/api/boros/pair/execute', async ({ request }) => {
        const body = (await request.json()) as PairExecBody;
        opened.push(body);
        return HttpResponse.json(pairExecuteBody(body));
      }),
    );
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: 'Open only (keep old positions)' }));
    const box = within(dialog).getByLabelText('Size to open (ETH)');
    await user.clear(box);
    await user.type(box, '30');
    // No slippage editor on Choose.
    expect(within(dialog).queryByTitle(/Change max slippage/)).not.toBeInTheDocument();
    await toReview(dialog);

    await waitFor(() => {
      const last = sims.filter((b) => b.intent === 'open').at(-1)!;
      expect(last.legs.map((l) => [l.marketId, l.size])).toEqual([[GATE_NEW, 30], [HL_NEW, 30]]);
    }, { timeout: 4_000 });
    expect(rowText(region(dialog, 'Summary'), 'Size')).toMatch(/30 ETH/);
    expect(within(dialog).queryByLabelText('Size to open (ETH)')).not.toBeInTheDocument();
    expect(within(dialog).queryAllByRole('textbox')).toHaveLength(0);
    expect(within(dialog).queryByRole('radiogroup')).not.toBeInTheDocument();

    // The Open bound is the review's: set here, priced and sent at 30.
    await user.click(within(dialog).getByTitle(/Change max slippage/));
    const slip = within(dialog).getByLabelText('Max slippage, % APR');
    await user.clear(slip);
    await user.type(slip, '1.7');
    await waitFor(() => {
      const last = sims.filter((b) => b.intent === 'open').at(-1)!;
      expect(last.legs.map((l) => [l.marketId, l.size, l.slippageApr])).toEqual([[GATE_NEW, 30, 0.017], [HL_NEW, 30, 0.017]]);
    }, { timeout: 4_000 });

    // Back first: the pick as the trader left it, open-only at 30.
    await user.click(within(dialog).getByRole('button', { name: 'Back' }));
    expect(within(dialog).getByLabelText('Size to open (ETH)')).toHaveValue('30');
    expect(within(dialog).getByRole('radio', { name: 'Open only (keep old positions)' })).toHaveAttribute('aria-checked', 'true');
    expect(within(dialog).queryByTitle(/Change max slippage/)).not.toBeInTheDocument();

    // Forward again, raise the bound on the review, and send it.
    await toReview(dialog);
    const confirm = await within(dialog).findByRole('button', { name: 'Open new maturity' });
    await waitFor(() => expect(confirm).not.toBeDisabled(), { timeout: 4_000 });
    await user.click(within(dialog).getByTitle(/Change max slippage/));
    const slip2 = within(dialog).getByLabelText('Max slippage, % APR');
    // A fresh review starts from the seed the pick settled on.
    expect(slip2).not.toHaveValue('1.7');
    await user.clear(slip2);
    await user.type(slip2, '1.8');
    await waitFor(() => expect(confirm).not.toBeDisabled(), { timeout: 4_000 });
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(opened).toHaveLength(1), { timeout: 4_000 });
    expect(opened[0].legs.map((l) => [l.marketId, l.size])).toEqual([[GATE_NEW, 30], [HL_NEW, 30]]);
    for (const l of opened[0].legs) expect(l.slippageApr).toBeCloseTo(0.018, 9);
  });

  it('sends a pair OPEN at the target market ids and size, not a roll, and shows no exit', async () => {
    const user = userEvent.setup();
    const opened: PairExecBody[] = [];
    let rolls = 0;
    install();
    server.use(
      http.post('/api/boros/pair/execute', async ({ request }) => {
        const body = (await request.json()) as PairExecBody;
        opened.push(body);
        return HttpResponse.json(pairExecuteBody(body));
      }),
      http.post('/api/boros/roll/execute', () => {
        rolls += 1;
        return HttpResponse.json({ ok: false, error: { category: 'validation', message: 'should not roll', retryable: false } }, { status: 409 });
      }),
    );
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');

    // Switch to open-only; the primary button renames accordingly.
    await user.click(within(dialog).getByRole('radio', { name: 'Open only (keep old positions)' }));

    // The review has NO exit batch — just the new legs.
    expect(within(dialog).queryByText('Exit')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('Re-entry')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('Stay open, no perps')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('Matures')).not.toBeInTheDocument();

    await toReview(dialog);
    const confirm = await within(dialog).findByRole('button', { name: 'Open new maturity' });
    await waitFor(() => expect(confirm).not.toBeDisabled(), { timeout: 4_000 });
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(opened).toHaveLength(1), { timeout: 4_000 });

    const [body] = opened;
    expect(body.intent).toBe('open');
    // The new maturity's two markets, each taking the pair's own side.
    expect(body.legs[0]).toMatchObject({ marketId: GATE_NEW, direction: 'long', size: 100 });
    expect(body.legs[1]).toMatchObject({ marketId: HL_NEW, direction: 'short', size: 100 });
    // Two distinct ids, kept for replay.
    expect(body.legs[0].clientOrderId).toBeTruthy();
    expect(body.legs[1].clientOrderId).toBeTruthy();
    expect(body.legs[0].clientOrderId).not.toBe(body.legs[1].clientOrderId);
    // Nothing was ever rolled.
    expect(rolls).toBe(0);

    expect(await within(dialog).findByText(/Opened 100 ETH/)).toBeInTheDocument();
  });

  it('with "close the perps at maturity" chosen in Opportunities, the option APR pays the perp close', async () => {
    install();
    const aprOf = async () => {
      renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
      const dialog = await screen.findByRole('dialog');
      const [option] = await within(dialog).findAllByRole('radio', { name: /2026|2027/ });
      let text = '';
      await waitFor(
        () => {
          text = option.children[1].textContent ?? '';
          expect(text).toMatch(/%/);
        },
        { timeout: 4_000 },
      );
      cleanup();
      return Number.parseFloat(text.replace(/[^\d.-]/g, ''));
    };
    const rolled = await aprOf();

    const bodies: { actions: { kind: string; symbol: string }[] }[] = [];
    server.use(
      http.post('/api/preview', async ({ request }) => {
        const body = (await request.json()) as { actions: { kind: 'close-position'; symbol: string }[] };
        bodies.push(body);
        return HttpResponse.json(
          env({
            makerLeg: null,
            previews: body.actions.map((a) =>
              previewFor(a, {
                qty: '30',
                estNotional: 60_000,
                fees: { takerRate: 0.0005, makerRate: 0.0002, specialOverride: false, quote: 'USDT', est: { taker: 30 } },
                fillEstimate: { midPrice: 2000, avgPrice: 2001, slippagePct: 0.05 } as PreviewResult['fillEstimate'],
              }),
            ),
          }),
        );
      }),
    );
    localStorage.setItem(OPPORTUNITIES_STORAGE_KEY, JSON.stringify({ exitMode: 'close', entryMode: 'both-market' }));
    const closed = await aprOf();

    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies[0].actions.every((a) => a.kind === 'close-position')).toBe(true);
    expect(closed).toBeLessThan(rolled);
  });

  it('prices the options without an exit: the cost is the opening fee alone, with no exit PnL', async () => {
    const user = userEvent.setup();
    install();
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    expect((await within(dialog).findAllByText('$100.00', undefined, { timeout: 4_000 })).length).toBeGreaterThan(0);

    await user.click(within(dialog).getByRole('radio', { name: 'Open only (keep old positions)' }));
    // The same $1,232.87 carry, less only the $50 opening fee.
    expect((await within(dialog).findAllByText('$1,182.88', undefined, { timeout: 4_000 })).length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText('$50.00').length).toBeGreaterThan(0);
    await waitFor(() => expect(within(dialog).queryByText('$100.00')).not.toBeInTheDocument());
  });

  const openWithFunding = async (funding: BorosPairFunding[]) => {
    const user = userEvent.setup();
    install();
    server.use(
      http.post('/api/boros/pair/simulate', async ({ request }) => {
        const body = (await request.json()) as PairSimBody;
        return HttpResponse.json(
          env({
            simulation: simulation(body),
            gate: { ...pairGate(), funding },
            eligibility: { eligible: true, code: null, reason: null },
            simulatedAtMs: Date.now(),
            gasBalanceUsd: 5,
          }),
        );
      }),
    );
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: 'Open only (keep old positions)' }));
    await toReview(dialog);
    return dialog;
  };

  for (const [label, before, after, qty] of [
    ['$50', 0.004, -0.02, '0.02 ETH'],
    ['$6M', 900, -2_400, '2,400 ETH'],
  ] as const) {
    it(`an open short by ${label} shows the red cross and says the shortfall once, in the margin card`, async () => {
      const dialog = await openWithFunding([{ marketId: null, availableBefore: before, availableAfter: after, suggestedTopUp: 1 }]);
      const fund = await within(dialog).findByRole('region', { name: MARGIN_CARD }, { timeout: 4_000 });
      const short = await within(fund).findByText(/^About .* short — /, undefined, { timeout: 4_000 });
      expect(short.textContent).toBe(`About ${qty} short — the venue refuses the open. Top up before opening, or open a smaller size.`);
      expect(within(fund).getByLabelText('Not enough margin')).toHaveClass('text-guava');
      expect(within(dialog).queryByText('Suggested top-up amount') !== null).toBe(1 > -after);
      expect(within(dialog).getAllByText(/ short — /)).toHaveLength(1);
      // Summary, then the one Open card, then the margin card.
      const open = region(dialog, 'Open');
      expect(region(dialog, 'Summary').compareDocumentPosition(open) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(open.compareDocumentPosition(fund) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
  }

  it('an open that can fund ticks the margin card and puts the suggested top-up in it', async () => {
    const dialog = await openWithFunding([{ marketId: null, availableBefore: 900, availableAfter: 895, suggestedTopUp: 2.5 }]);
    const fund = await within(dialog).findByRole('region', { name: MARGIN_CARD });
    const suggested = await within(fund).findByText('Suggested top-up amount', undefined, { timeout: 4_000 });
    expect((suggested.closest('.justify-between') as HTMLElement).textContent).toMatch(/\+2\.5 ETH/);
    await within(fund).findByLabelText('Enough margin', undefined, { timeout: 4_000 });
    expect(fund.textContent).toMatch(/^2Do you have enough margin\?/);
    expect(rowText(fund, 'Margin required')).toBe('Margin requiredfor the new positions8 ETH ≈ $20,000');
    expect(rowText(fund, 'Available margin')).toMatch(/^Available margin900→895 ETH ≈ \$/);
  });

  it('the open-only review: a summary net of fees, one Open card and no Exit card', async () => {
    const user = userEvent.setup();
    const dialog = await openWithFunding([{ marketId: null, availableBefore: 900, availableAfter: 895, suggestedTopUp: null }]);
    const open = await within(dialog).findByRole('region', { name: 'Open' });
    await waitFor(() => expect(within(open).getByText('Margin usage')).toBeInTheDocument(), { timeout: 4_000 });
    expect(open.textContent).toMatch(/^1Open\d{4}-\d{2}-\d{2}/);
    expect(within(dialog).queryByRole('region', { name: 'Exit' })).toBeNull();
    expect(within(dialog).queryByRole('region', { name: 'Roll into' })).toBeNull();
    expect(positionLines(open)).toEqual(['Gate100 ETH→200 ETH', 'Hyperliquid100 ETH→200 ETH']);
    const summary = region(dialog, 'Summary');
    expect(summary.textContent).toMatch(/^You lock\+?\d[\d.]*%45dNet of fees(?! and)/);
    expect(summary.textContent).toMatch(/Cost today-\$50\.00/);
    await user.hover(within(summary).getByText('Cost today'));
    expect((await screen.findByRole('tooltip')).textContent).toBe('Open fee−$50.00');
    expect(within(dialog).queryByRole('button', { name: /Details|Less|steps/ })).toBeNull();
  });

  it('offers no Retry after a partial fill — the same ids would only replay it', async () => {
    const user = userEvent.setup();
    let sends = 0;
    install();
    server.use(
      http.post('/api/boros/pair/execute', async ({ request }) => {
        sends += 1;
        const body = (await request.json()) as PairExecBody;
        const full = pairExecuteBody(body) as { data: { result: Record<string, unknown> } };
        Object.assign(full.data.result, {
          legs: [legFill(body.legs[0].marketId, body.legs[0].direction, 100), legFill(body.legs[1].marketId, body.legs[1].direction, 60)],
          hedgedSize: 60,
          unhedgedSize: 40,
          unhedgedLeg: 0,
          partial: true,
        });
        return HttpResponse.json(full);
      }),
    );
    renderWithClient(<RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: 'Open only (keep old positions)' }));
    await toReview(dialog);
    const confirm = await within(dialog).findByRole('button', { name: 'Open new maturity' });
    await waitFor(() => expect(confirm).not.toBeDisabled(), { timeout: 4_000 });
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });

    expect(await within(dialog).findByText(/the rest did not fill\. Open the rest from Fixed Rate Pairs\./)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: /Retry/ })).not.toBeInTheDocument();
    expect(sends).toBe(1);
  });

  it('a part open keeps its result and arms Fixed Rate Pairs with the rest', async () => {
    const user = userEvent.setup();
    let closed = 0;
    install();
    server.use(
      http.post('/api/boros/pair/execute', async ({ request }) => {
        const body = (await request.json()) as PairExecBody;
        const full = pairExecuteBody(body) as { data: { result: Record<string, unknown> } };
        Object.assign(full.data.result, {
          legs: [legFill(body.legs[0].marketId, body.legs[0].direction, 60), legFill(body.legs[1].marketId, body.legs[1].direction, 60)],
          hedgedSize: 60,
          unhedgedSize: 0,
          unhedgedLeg: null,
          partial: true,
        });
        return HttpResponse.json(full);
      }),
    );
    let flow: ReturnType<typeof useTradeFlowOptional> = null;
    function Probe() {
      flow = useTradeFlowOptional();
      return null;
    }
    renderWithClient(
      <TradeFlowProvider>
        <Probe />
        <RollOverModal pair={pair} base="ETH" nowSec={NOW} onClose={() => (closed += 1)} />
      </TradeFlowProvider>,
    );
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: 'Open only (keep old positions)' }));
    await toReview(dialog);
    const confirm = await within(dialog).findByRole('button', { name: 'Open new maturity' });
    await waitFor(() => expect(confirm).not.toBeDisabled(), { timeout: 4_000 });
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });

    expect(await within(dialog).findByText(/the rest did not fill/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Open the rest' }));
    const armed = (flow as ReturnType<typeof useTradeFlowOptional>)?.borosOpenPrefill;
    expect(armed).toMatchObject({ base: 'ETH', longVenue: pair.longVenue, shortVenue: pair.shortVenue, maturity: NEW });
    expect(armed?.sizeBase).toBeCloseTo(pair.size - 60, 9);
    expect((flow as ReturnType<typeof useTradeFlowOptional>)?.railOpen).toBe(true);
    expect(closed).toBe(1);
  });
});

describe('RollOverModal — per-venue exposure', () => {
  const SPREAD_OLD = 58;
  const bookOf = (single: { gate: number; hl: number }, spread: number, kind?: 'spread' | 'singles') => {
    const sized = (l: AssetBorosOpen, size: number): AssetBorosOpen => ({ ...l, sizeToken: size, notionalUsd: size * 2500 });
    const g: AssetGroup = {
      ...group,
      perpOpen: [
        { ...perp('GATE', 'LONG'), qty: single.gate + spread, notionalUsd: (single.gate + spread) * 2500 },
        { ...perp('HYPERLIQUID', 'SHORT'), qty: single.hl + spread, notionalUsd: (single.hl + spread) * 2500 },
      ],
      borosOpen: [
        sized(yu(GATE_OLD, 'GATE', 'LONG'), single.gate),
        sized(yu(HL_OLD, 'HYPERLIQUID', 'SHORT'), single.hl),
        ...(spread > 0
          ? [{ ...sized(yu(SPREAD_OLD, 'HYPERLIQUID', 'SHORT'), spread), spreadVenues: ['HYPERLIQUID', 'GATE'] as [string, string] }]
          : []),
      ],
    };
    const pairs = deriveAsset(g, {}, 0, NOW).pairs;
    return pairs.find((p) => p.kind === kind) ?? pairs[0];
  };
  const exposureOf = (legs: { marketId: number; size: number }[], sign: 1 | -1) => {
    let gate = 0;
    let hl = 0;
    for (const l of legs) {
      if (l.marketId === GATE_OLD || l.marketId === GATE_NEW) gate += sign * l.size;
      else if (l.marketId === HL_OLD || l.marketId === HL_NEW) hl += sign * l.size;
      else {
        gate += sign * l.size;
        hl += sign * l.size;
      }
    }
    return { gate, hl };
  };
  const quoted = async (p: ReturnType<typeof bookOf>, share?: '50%') => {
    const user = userEvent.setup();
    const closes: PairSimBody[] = [];
    const opens: PairSimBody[] = [];
    install({ onPairSimulate: (b) => (b.intent === 'open' ? opens : closes).push(b) });
    renderWithClient(<RollOverModal pair={p} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    if (share) {
      await waitFor(() => expect(opens.length).toBeGreaterThan(0), { timeout: 4_000 });
      await user.click(within(within(dialog).getByRole('radiogroup', { name: 'Share shortcuts' })).getByRole('radio', { name: share }));
    }
    const size = Number((within(dialog).getByLabelText('Size to roll (ETH)') as HTMLInputElement).value);
    await waitFor(
      () => {
        expect(closes.at(-1)?.legs[0].size).toBeLessThanOrEqual(size);
        expect(opens.length).toBeGreaterThan(0);
      },
      { timeout: 4_000 },
    );
    await waitFor(() => expect(Math.max(...opens.at(-1)!.legs.map((l) => l.size))).toBe(size), { timeout: 4_000 });
    return { exit: closes.at(-1)!.legs, entry: opens.at(-1)!.legs, size };
  };
  const held = (p: ReturnType<typeof bookOf>) =>
    exposureOf(p.legs.filter((l) => l.kind === 'yu').map((l) => ({ marketId: l.marketId!, size: l.sizeToken })), 1);

  /** Roll the default size, or a typed one; the sizes the execute sends, by market. */
  const rollAt = async (p: ReturnType<typeof bookOf>, typed?: string) => {
    const user = userEvent.setup();
    const sent: RollBody[] = [];
    install({ onRollExecute: (body) => { sent.push(body); return okRoll(body); } });
    renderWithClient(<RollOverModal pair={p} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    if (typed !== undefined) {
      const box = within(dialog).getByLabelText('Size to roll (ETH)');
      await user.clear(box);
      await user.type(box, typed);
    }
    await toReview(dialog);
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Roll over' })).not.toBeDisabled(), { timeout: 4_000 });
    const confirm = within(dialog).getByRole('button', { name: 'Roll over' });
    await user.pointer({ keys: '[MouseLeft>]', target: confirm });
    await waitFor(() => expect(sent).toHaveLength(1), { timeout: 4_000 });
    const sizes = (legs: Leg[]) => Object.fromEntries(legs.map((l) => [l.marketId, l.size]));
    return { exit: sizes(sent[0].exit.legs), entry: sizes(sent[0].entry.legs) };
  };

  // A part fill leaves more decimals than the box shows (0.3598764 reads
  // 0.359876); the whole roll must still move every wei, on each venue. A
  // pair holds the smaller venue's size, so Hyperliquid's extra stays put.
  for (const [label, gate, hl] of [
    ['coin-sized', 0.3598764, 0.3598764],
    ['dollar-sized', 1261.2500004, 1261.2500004],
    ['uneven', 0.3598764, 0.5000004],
    // Under $20 apart: the grouper rides Hyperliquid's extra onto this card,
    // and the roll still moves the smaller leg (report 2026-12-14).
    ['dust-uneven', 0.3598764, 0.3638764],
  ] as const) {
    it(`${label} hold: the default whole roll sends the pair's size exactly on each venue`, async () => {
      const p = bookOf({ gate, hl }, 0);
      const { exit, entry } = await rollAt(p);
      expect(exit).toEqual({ [GATE_OLD]: gate, [HL_OLD]: gate });
      expect(entry).toEqual({ [GATE_NEW]: gate, [HL_NEW]: gate });
    });
  }

  it('a size typed as the held size to display precision rolls the whole', async () => {
    const p = bookOf({ gate: 0.3598764, hl: 0.3598764 }, 0);
    expect((await rollAt(p, '0.359876')).exit).toEqual({ [GATE_OLD]: 0.3598764, [HL_OLD]: 0.3598764 });
  });

  it('a smaller typed size still rolls part', async () => {
    const p = bookOf({ gate: 0.3598764, hl: 0.3598764 }, 0);
    const { exit, entry } = await rollAt(p, '0.35');
    expect(exit).toEqual({ [GATE_OLD]: 0.35, [HL_OLD]: 0.35 });
    expect(entry).toEqual({ [GATE_NEW]: 0.35, [HL_NEW]: 0.35 });
  });

  /** Open the review at the default size, or a typed one; its text. */
  const reviewAt = async (p: ReturnType<typeof bookOf>, typed?: string, cancelOrdersOn = [GATE_OLD]) => {
    const user = userEvent.setup();
    install({ cancelOrdersOn });
    renderWithClient(<RollOverModal pair={p} base="ETH" nowSec={NOW} onClose={() => {}} />);
    const dialog = await screen.findByRole('dialog');
    if (typed !== undefined) {
      const box = within(dialog).getByLabelText('Size to roll (ETH)');
      await user.clear(box);
      await user.type(box, typed);
    }
    await toReview(dialog);
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Roll over' })).not.toBeDisabled(), { timeout: 4_000 });
    return dialog.textContent ?? '';
  };

  it('G10: a part roll says the kept part loses its orders too; a whole roll keeps the plain line', async () => {
    const p = bookOf({ gate: 0.3598764, hl: 0.3598764 }, 0);
    const part = await reviewAt(p, '0.2');
    expect(part).toMatch(/Open orders · \S+Cancelled, also on the part kept/);
    cleanup();
    const whole = await reviewAt(p);
    expect(whole).toMatch(/Open orders · \S+Cancelled/);
    expect(whole).not.toMatch(/also on the part kept/);
    cleanup();
    // No resting order on the old markets: no cancel line at all.
    const none = await reviewAt(p, '0.2', []);
    expect(none).not.toMatch(/Open orders/);
  });

  for (const [label, single, spread] of [
    ['$50 (#14)', 0.02, 0.02],
    ['$6M', 1261.25, 1071.75],
  ] as const) {
    // A mixed book is two pairs (mozzarella 2026-10-14); each rolls on its own.
    it(`mixed book at ${label}: the spread pair's whole roll closes the spread and opens the new one`, async () => {
      spreadListed = true;
      const p = bookOf({ gate: single, hl: single }, spread, 'spread');
      expect(p.legs.filter((l) => l.kind === 'yu').map((l) => l.marketId)).toEqual([SPREAD_OLD]);
      const { exit, entry } = await quoted(p);
      expect(exit.map((l) => [l.marketId, l.size])).toEqual([[SPREAD_OLD, spread]]);
      expect(entry).toEqual([expect.objectContaining({ marketId: SPREAD_NEW, direction: 'short', size: spread })]);
    });

    it(`mixed book at ${label}: the singles pair's whole roll closes both singles and opens one spread at the venue exposure`, async () => {
      spreadListed = true;
      const p = bookOf({ gate: single, hl: single }, spread, 'singles');
      expect(p.legs.filter((l) => l.kind === 'yu')).toHaveLength(2);
      const { exit, entry } = await quoted(p);
      expect(exit.map((l) => [l.marketId, l.size])).toEqual([
        [GATE_OLD, single],
        [HL_OLD, single],
      ].sort((a, b) => p.legs.findIndex((l) => l.marketId === a[0]) - p.legs.findIndex((l) => l.marketId === b[0])));
      expect(entry).toEqual([expect.objectContaining({ marketId: SPREAD_NEW, direction: 'short', size: single })]);
      const before = held(p);
      const out = exposureOf(exit, -1);
      const add = exposureOf(entry, 1);
      expect(before.gate + out.gate + add.gate).toBe(before.gate);
      expect(before.hl + out.hl + add.hl).toBe(before.hl);
    });

    it(`mixed book at ${label}: half a roll keeps each venue's exposure`, async () => {
      spreadListed = true;
      const p = bookOf({ gate: single, hl: single }, spread, 'singles');
      const { exit, entry, size } = await quoted(p, '50%');
      expect(entry).toEqual([expect.objectContaining({ marketId: SPREAD_NEW, size })]);
      const before = held(p);
      const out = exposureOf(exit, -1);
      const add = exposureOf(entry, 1);
      expect(Math.abs(before.gate + out.gate + add.gate - before.gate)).toBeLessThan(before.gate * 1e-12);
      expect(Math.abs(before.hl + out.hl + add.hl - before.hl)).toBeLessThan(before.hl * 1e-12);
    });

    for (const share of [undefined, '50%'] as const) {
      it(`plain pair at ${label}, ${share ?? 'whole'}: sends the same size on all four legs, as before`, async () => {
        const eth = single + spread;
        const { exit, entry, size } = await quoted(bookOf({ gate: eth, hl: eth }, 0), share);
        expect(exit.map((l) => l.size)).toEqual([size, size]);
        expect(entry.map((l) => [l.marketId, l.size])).toEqual([
          [GATE_NEW, size],
          [HL_NEW, size],
        ]);
      });
    }
  }
});
