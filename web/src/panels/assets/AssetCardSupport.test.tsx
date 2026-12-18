import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetGroup, PositionsResponse } from '../../api/types';
import { baseHandlers, makeCrossexPosition } from '../../test/fixtures';
import { env, server } from '../../test/server';
import { renderWithClient } from '../../test/utils';
import { AssetCard } from './AssetCard';
import { deriveAsset } from './assetModel';

const NOW = Date.UTC(2026, 8, 18, 12) / 1000;
const JUNE = Date.UTC(2026, 5, 23, 12) / 1000;
const SOL_SYMBOL = 'GATE_FUTURE_SOL_USDT';

const sol: AssetGroup = {
  base: 'SOL',
  supported: false,
  priceUsd: 105.55,
  earliestSec: JUNE,
  perpOpen: [
    {
      symbol: SOL_SYMBOL,
      venue: 'GATE',
      side: 'LONG',
      qty: 2,
      notionalUsd: 211.1,
      entryPrice: 105,
      markPrice: 105.55,
      leverage: 5,
      upnlUsd: 1.1,
      fundingUsd: -0.11,
      feesUsd: 0.2,
      imUsd: 42.22,
      openedAt: JUNE,
    },
  ],
  perpClosed: [],
  borosOpen: [],
  borosHistory: [],
};

const solPair: AssetGroup = {
  ...sol,
  perpOpen: [...sol.perpOpen, { ...sol.perpOpen[0], symbol: 'OKX_FUTURE_SOL_USDT', venue: 'OKX', side: 'SHORT' }],
};

function renderSol(group = sol) {
  return renderWithClient(
    <AssetCard
      group={group}
      derived={deriveAsset(group, {}, JUNE, NOW, undefined)}
      sinceSec={JUNE}
      windowPending={false}
      storedSinceSec={undefined}
      defaultSinceSec={JUNE}
      onChangeSince={vi.fn()}
      backfilling={false}
      supportedCoins={['ETH', 'HYPE', 'BTC']}
      exclusions={{}}
      onExclude={vi.fn()}
    />,
  );
}

describe('AssetCard for a coin with perps only (no Boros markets, no alerts)', () => {
  beforeEach(() =>
    server.use(
      http.get('/api/positions', () =>
        HttpResponse.json(
          env<PositionsResponse>({
            positions: [makeCrossexPosition({ symbol: SOL_SYMBOL, positionQty: '2' })],
            exposure: [],
          }),
        ),
      ),
      ...baseHandlers(),
    ),
  );

  it('shows the amber perps-only line', () => {
    renderSol();
    const line = screen.getByRole('button', { name: /perps only, no alerts/ }).closest('div')!;
    expect(line).toHaveTextContent(/SOL: perps only, no alerts/);
    expect(line).not.toHaveTextContent(/No Telegram alerts/);
    expect(line).toHaveClass('border-amber-500/40', 'bg-amber-500/10', 'text-amber-400');
  });

  it('names the Boros and alert coins on hover, and says the perps trade without alerts', async () => {
    renderSol();
    await userEvent.hover(screen.getByRole('button', { name: /perps only, no alerts/ }));
    expect(
      await screen.findByText('Boros markets and Telegram alerts cover ETH, HYPE and BTC. SOL perps trade here, but get no liquidation alerts.'),
    ).toBeInTheDocument();
  });

  it('a pair of SOL perps is hedged, and names no missing Boros position', () => {
    renderSol(solPair);
    expect(screen.getByText('Perps hedged')).toHaveAttribute('title', 'The perps cancel.');
    expect(screen.getByRole('button', { name: 'Close perps' })).toBeInTheDocument();
    expect(screen.queryByText(/missing/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /^Open/ })).toBeNull();
  });

  it('one SOL perp alone says the perps do not cancel', () => {
    renderSol();
    expect(screen.getAllByText('Perps don’t cancel').length).toBeGreaterThan(0);
    expect(screen.queryByText(/missing/i)).toBeNull();
  });

  it('keeps Close position on the SOL leg row, close leg stays', async () => {
    renderSol();
    await userEvent.click(screen.getByRole('button', { name: /^Ungrouped positions/ }));
    const close = screen.getByRole('button', { name: /^Close .* Long perp$/ });
    expect(close).toHaveTextContent('Close position');
    await vi.waitFor(() =>
      expect(screen.getByRole('button', { name: /^Close .* Long perp$/ })).not.toBeDisabled(),
    );
  });
});
