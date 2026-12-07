import { fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetBorosOpen, AssetGroup, AssetPerpOpen, BorosPairRequest } from '../../api/types';
import { versionHandler } from '../../test/fixtures';
import { env, server } from '../../test/server';
import { renderWithClient } from '../../test/utils';
import { ClosePairModal } from './ClosePairModal';
import { pairEntriesOf, type PairEntry } from './pairs';

const openState = vi.hoisted(() => ({ entries: [] as PairEntry[] }));
vi.mock('./pairs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./pairs')>()),
  useOpenPairs: () => ({ pairs: [], entries: openState.entries, perpOnly: [], loading: false, failed: false, retry: () => {} }),
}));

const ACTIVE = '0x1111111111111111111111111111111111111111';
const NOW = Math.floor(Date.now() / 1000);
const MATURITY = NOW + 60 * 86_400;
const GATE = 1;
const HYPERLIQUID = 2;

const perp = (venue: string, side: 'LONG' | 'SHORT'): AssetPerpOpen => ({
  symbol: `${venue}_FUTURE_ETH_USDT`,
  venue,
  side,
  qty: 12,
  notionalUsd: 24_000,
  entryPrice: 2000,
  markPrice: 2000,
  leverage: 10,
  upnlUsd: 0,
  fundingUsd: 0,
  feesUsd: 0,
  imUsd: 2400,
  openedAt: NOW - 1000,
});

const yu = (marketId: number, venue: string, side: 'LONG' | 'SHORT', sizeToken: number): AssetBorosOpen => ({
  marketId,
  venue,
  side,
  sizeToken,
  maturity: MATURITY,
  spreadVenues: null,
  collateral: 'ETH',
  notionalUsd: sizeToken * 2000,
  entryApr: 0.08,
  markApr: 0.08,
  floatingApr: 0.09,
  settleUsd: 0,
  mtmUsd: 0,
  imUsd: 100,
});

const book = (...borosOpen: AssetBorosOpen[]): AssetGroup => ({
  base: 'ETH',
  supported: true,
  priceUsd: 2000,
  earliestSec: NOW - 1000,
  perpOpen: [perp('GATE', 'LONG'), perp('HYPERLIQUID', 'SHORT')],
  perpClosed: [],
  borosOpen,
  borosHistory: [],
});

const entriesOf = (group: AssetGroup) => pairEntriesOf([group], { exclusions: {}, sinceSec: 0, nowSec: NOW });
const WHOLE = book(yu(GATE, 'GATE', 'LONG', 12), yu(HYPERLIQUID, 'HYPERLIQUID', 'SHORT', 12));
const [{ pair }] = entriesOf(WHOLE);

const marketRow = (marketId: number, venue: string, currentSize: number) => ({
  marketId,
  name: venue,
  venue,
  base: 'ETH',
  tokenId: 2,
  collateral: 'ETH',
  maturity: MATURITY,
  midApr: 0.08,
  markApr: 0.08,
  isolatedOnly: false,
  onIsolatedMargin: false,
  isolatedHasPositionOrOrders: false,
  currentSize,
  collateralPriceUsd: 2000,
});

const fill = (marketId: number, filledSize: number, failure: { code: string; message: string } | null = null, shortfallSize = 0) => ({
  marketId,
  direction: 'long',
  filledSize,
  shortfallSize,
  execApr: null,
  feeSize: null,
  failure,
});

const result = (legs: unknown[]) =>
  HttpResponse.json(
    env({
      result: {
        legs,
        allLegsSubmitted: true,
        hedgedSize: 0,
        unhedgedSize: 0,
        unhedgedLeg: null,
        realisedSpreadApr: null,
        partial: false,
        filledNothing: false,
      },
      estimate: {},
      warnings: [],
      replayed: false,
    }),
  );

let sent: Array<Array<[number, number]>>;

const serve = (first: () => Response) =>
  server.use(
    versionHandler(),
    http.get('/api/boros/agent', () => HttpResponse.json(env({ configured: true, expired: false, root: ACTIVE }))),
    http.get('/api/boros/pair/context', () =>
      HttpResponse.json(
        env({
          markets: [marketRow(GATE, 'GATE', 12), marketRow(HYPERLIQUID, 'HYPERLIQUID', -12)],
          spreadMarkets: [],
          crossByToken: [{ tokenId: 2, available: 5 }],
          isolatedByMarket: [],
          defaultSlippageApr: 0.0025,
          maxSlippageApr: 0.1,
        }),
      ),
    ),
    http.post('/api/boros/pair/simulate', () =>
      HttpResponse.json(
        env({
          simulation: { legs: [], collateralPriceUsd: 2000, collateral: 'ETH' },
          gate: { blockers: [], warnings: [], requiresAcknowledgement: false, opposingLegs: [] },
          eligibility: { eligible: true, code: null, reason: null },
          simulatedAtMs: Date.now(),
          gasBalanceUsd: null,
        }),
      ),
    ),
    http.post('/api/boros/pair/execute', async ({ request }) => {
      const { legs } = (await request.json()) as BorosPairRequest;
      sent.push(legs.map((l) => [l.marketId, l.size]));
      return sent.length === 1 ? first() : result(legs.map((l) => fill(l.marketId, l.size)));
    }),
    http.post('/api/boros/pair/market/:id/cancel-and-close', async ({ request, params }) => {
      const { size } = (await request.json()) as { size: number };
      const marketId = Number(params.id);
      sent.push([[marketId, size]]);
      return HttpResponse.json(env({ marketId, cancelled: true, closed: true, fill: fill(marketId, size) }));
    }),
  );

function Host({ after }: { after: AssetGroup }) {
  const [group, setGroup] = useState(WHOLE);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          openState.entries = entriesOf(after);
          setGroup(after);
        }}
      >
        refresh
      </button>
      <ClosePairModal kind="boros" pair={pair} group={group} livePositions={new Map()} onClose={() => {}} />
    </>
  );
}

const hold = async (name: string) => {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.pointerDown(button);
};

const PART = () =>
  result([fill(GATE, 12), fill(HYPERLIQUID, 9, { code: 'insufficient-depth', message: 'The book ran out.' }, 3)]);

describe('Close Boros in the pair window', () => {
  beforeEach(() => {
    localStorage.setItem('crossex.strategy.v1', JSON.stringify({ address: ACTIVE, walletUpgraded: true }));
    openState.entries = entriesOf(WHOLE);
    sent = [];
  });

  it.each([
    ['filled 9 of 12', PART, /Filled 9 ETH/, 3],
    [
      'was refused',
      () => result([fill(GATE, 12), fill(HYPERLIQUID, 0, { code: 'rejected', message: 'Leg refused' }, 12)]),
      /Leg refused/,
      12,
    ],
  ])('one leg closed and the other %s: after the refresh the rest still closes', async (_, first, said, left) => {
    serve(first);
    renderWithClient(<Host after={book(yu(HYPERLIQUID, 'HYPERLIQUID', 'SHORT', left))} />);
    await hold('Close 2 positions');
    await screen.findByText(said, {}, { timeout: 3_000 });
    fireEvent.click(screen.getByText('refresh'));
    expect(screen.queryByRole('status')).toBeNull();
    await hold('Close position');
    expect(await screen.findByText('2 positions closed', {}, { timeout: 3_000 })).toBeInTheDocument();
    expect(sent).toEqual([
      [
        [GATE, 12],
        [HYPERLIQUID, 12],
      ],
      [[HYPERLIQUID, left]],
    ]);
  });

  it('a second press while Positions still shows 12 sends only the 3 left', async () => {
    serve(PART);
    renderWithClient(<Host after={WHOLE} />);
    await hold('Close 2 positions');
    await screen.findByText(/Filled 9 ETH/, {}, { timeout: 3_000 });
    fireEvent.click(screen.getByText('refresh'));
    await hold('Close position');
    await screen.findByText('2 positions closed', {}, { timeout: 3_000 });
    expect(sent[1]).toEqual([[HYPERLIQUID, 3]]);
    expect(sent).toHaveLength(2);
  });

  it.each([
    ['rate-limited', 'Nothing was sent', true],
    ['network', 'Boros close timed out', false],
  ])('the second close fails with %s: the button stays on only when nothing was sent', async (category, message, on) => {
    serve(PART);
    server.use(
      http.post('/api/boros/pair/market/:id/cancel-and-close', () =>
        HttpResponse.json({ ok: false, error: { category, message, retryable: false } }, { status: 503 }),
      ),
    );
    renderWithClient(<Host after={book(yu(HYPERLIQUID, 'HYPERLIQUID', 'SHORT', 3))} />);
    await hold('Close 2 positions');
    await screen.findByText(/Filled 9 ETH/, {}, { timeout: 3_000 });
    fireEvent.click(screen.getByText('refresh'));
    await hold('Close position');
    await screen.findByText(new RegExp(message), {}, { timeout: 3_000 });
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Close position' }).disabled).toBe(!on));
  });

  it.each([
    [
      'one leg has no confirmed result',
      () => result([fill(GATE, 12), fill(HYPERLIQUID, 0, { code: 'unknown', message: 'May have filled' }, 12)]),
    ],
    [
      'the whole answer was lost',
      () =>
        HttpResponse.json(
          { ok: false, error: { category: 'network', message: 'May have filled', retryable: false } },
          { status: 502 },
        ),
    ],
  ])('%s: the button goes off at once and stays off after the refresh', async (_, first) => {
    serve(first);
    renderWithClient(<Host after={book(yu(HYPERLIQUID, 'HYPERLIQUID', 'SHORT', 12))} />);
    await hold('Close 2 positions');
    await screen.findByText(/May have filled/, {}, { timeout: 3_000 });
    expect(screen.getByRole('button', { name: /^Close (2 )?positions?$/ })).toBeDisabled();
    expect(screen.getByText(/This close may have filled/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('refresh'));
    await waitFor(() => expect(screen.getByRole('button', { name: /^Close (2 )?positions?$/ })).toBeDisabled());
    expect(screen.getByText(/May have filled/)).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['both legs', book(), 'status', 'Closed'],
    ['one leg', book(yu(HYPERLIQUID, 'HYPERLIQUID', 'SHORT', 12)), 'alert', 'This pair changed'],
    ['the perps', { ...WHOLE, perpOpen: [] }, 'alert', 'This pair changed'],
  ])('%s closed somewhere else: says what is true and offers no close', async (_, after, role, text) => {
    serve(PART);
    renderWithClient(<Host after={after} />);
    const button = await screen.findByRole('button', { name: 'Close 2 positions' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(screen.getByText('refresh'));
    expect(screen.getByRole(role)).toHaveTextContent(text);
    if (role === 'alert') expect(screen.queryByRole('status')).toBeNull();
    for (const b of screen.queryAllByRole('button', { name: /^Close (\d )?positions?$/ })) expect(b).toBeDisabled();
  });
});
