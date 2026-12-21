import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AssetBorosHistory, AssetGroup, AssetPerpClosed, AssetPerpClosedRow, AssetPerpOpen } from '../../api/types';
import { fmtTokenQty, fmtUsd } from '../../lib/fmt';
import { server } from '../../test/server';
import { renderWithClient } from '../../test/utils';
import { AssetCard } from './AssetCard';
import { deriveAsset, perpKey, type Exclusions } from './assetModel';

const DAY = 86_400;
const PX = 2500;
const NOW = Math.floor(Date.now() / 1000);

const perp = (venue: string, side: 'LONG' | 'SHORT', qty: number, fundingUsd: number, upnlUsd: number): AssetPerpOpen => ({
  symbol: `${venue}_FUTURE_ETH_USDT`,
  venue,
  side,
  qty,
  notionalUsd: qty * PX,
  entryPrice: PX,
  markPrice: PX,
  leverage: 10,
  upnlUsd,
  fundingUsd,
  feesUsd: 0,
  imUsd: qty * 250,
  openedAt: NOW - 30 * DAY,
});

const closedRow = (over: Partial<AssetPerpClosedRow>): AssetPerpClosedRow => ({
  closedAt: NOW - 5 * DAY,
  qty: 1,
  openPx: PX,
  closePx: PX,
  priceUsd: 0,
  fundingUsd: 0,
  feesUsd: 0,
  complete: false,
  dedupedIntoOpen: false,
  ...over,
});

const closedAgg = (venue: string, rows: AssetPerpClosedRow[]): AssetPerpClosed => ({
  symbol: `${venue}_FUTURE_ETH_USDT`,
  venue,
  closedPnlUsd: rows.reduce((t, r) => t + r.priceUsd, 0),
  fundingUsd: rows.reduce((t, r) => t + r.fundingUsd, 0),
  feesUsd: 0,
  count: rows.length,
  lastClosedAt: rows[0]?.closedAt ?? null,
  rows,
});

const matured = (venue: string, qty: number, settleUsd: number): AssetBorosHistory => ({
  marketId: 7,
  venue,
  spreadVenues: null,
  maturity: NOW - 2 * DAY,
  settleUsd,
  settleFeeUsd: settleUsd / 8,
  tradePnlUsd: 0,
  tradeFeeUsd: 0,
  peakSizeToken: qty,
  peakNotionalUsd: qty * PX,
  entryApr: 0.05,
  side: 'SHORT',
});

const renderCard = (group: AssetGroup, exclusions: Exclusions = {}) => {
  renderWithClient(
    <AssetCard
      group={group}
      derived={deriveAsset(group, exclusions, 0, NOW)}
      sinceSec={0}
      windowPending={false}
      storedSinceSec={undefined}
      defaultSinceSec={null}
      backfilling={false}
      supportedCoins={['ETH']}
      onChangeSince={() => {}}
      exclusions={exclusions}
      onExclude={() => {}}
    />,
  );
  fireEvent.click(screen.getByRole('tab', { name: /^Funding Bundles/ }));
};

const headerOf = (incl: HTMLElement) => (incl.closest('td')?.firstElementChild?.textContent ?? '').trim();
const historyCard = () => screen.getByText('History').closest('div.overflow-x-auto') as HTMLElement;

beforeEach(() => {
  server.use(
    http.get('/api/positions', () => HttpResponse.json({ positions: [] })),
    http.get('/api/boros/pair/context', () =>
      HttpResponse.json({ ok: true, data: { markets: [], crossByToken: [], isolatedByMarket: [], defaultSlippageApr: 0.005, maxSlippageApr: 0.05 } }),
    ),
  );
});
afterEach(cleanup);

describe('Funding Bundles History', () => {
  for (const usd of [50, 6_000_000]) {
    it(`at $${usd}: finished rows leave the cards, totals hold, and "incl." equals the History rows`, () => {
      const q = usd / PX;
      const closeFunding = 0.002 * usd;
      const closePnl = 100 * (q / 2);
      const settle = 0.003 * usd;
      const group: AssetGroup = {
        base: 'ETH',
        supported: true,
        priceUsd: PX,
        earliestSec: NOW - 30 * DAY,
        perpOpen: [perp('GATE', 'LONG', q, -0.005 * usd, -0.02 * usd), perp('HYPERLIQUID', 'SHORT', q, 0.008 * usd, 0.01 * usd)],
        perpClosed: [closedAgg('HYPERLIQUID', [closedRow({ qty: q / 2, openPx: 2600, closePx: 2500, priceUsd: closePnl, fundingUsd: closeFunding })])],
        borosOpen: [],
        borosHistory: [matured('HYPERLIQUID', q, settle)],
      };
      renderCard(group);

      expect(screen.queryByText(/inactive/)).toBeNull();
      const settleIncl = screen.getByText(`incl. ${fmtUsd(closeFunding + settle)} in History`);
      const tradeIncl = screen.getByText(`incl. ${fmtUsd(closePnl)} in History`);
      expect(screen.getAllByText(/^incl\. /)).toHaveLength(2);
      const settleHeader = fmtUsd(0.008 * usd + closeFunding + settle);
      const tradeHeader = fmtUsd(0.01 * usd + closePnl);
      expect(headerOf(settleIncl)).toBe(settleHeader);
      expect(headerOf(tradeIncl)).toBe(tradeHeader);

      const card = historyCard();
      expect(within(card).getByText('2 events · already in the totals above')).toBeInTheDocument();
      expect(within(card).queryByRole('table')).toBeNull();
      fireEvent.click(within(card).getByRole('button', { name: 'Show' }));

      const rows = within(card).getAllByRole('row');
      expect(rows).toHaveLength(2);
      expect(rows[0]).toHaveTextContent('Matured');
      expect(rows[0]).toHaveTextContent('Boros Hyperliquid');
      expect(rows[1]).toHaveTextContent('Closed');
      expect(rows[1]).toHaveTextContent('Hyperliquid perp');
      expect(card).not.toHaveTextContent('Partial close');
      const fundingCell = (r: HTMLElement) => r.querySelectorAll('td')[3].textContent ?? '';
      const tradeCell = (r: HTMLElement) => r.querySelectorAll('td')[4].textContent ?? '';
      expect(fundingCell(rows[0])).toContain(fmtUsd(settle));
      expect(fundingCell(rows[1])).toContain(fmtUsd(closeFunding));
      expect(tradeCell(rows[1])).toContain(fmtUsd(closePnl));

      expect(headerOf(screen.getByText(`incl. ${fmtUsd(closeFunding + settle)} in History`))).toBe(settleHeader);
      expect(headerOf(screen.getByText(`incl. ${fmtUsd(closePnl)} in History`))).toBe(tradeHeader);
      fireEvent.click(within(card).getByRole('button', { name: 'Hide' }));
      expect(within(card).queryByRole('table')).toBeNull();
    });
  }

  it('a symbol excluded whole drops its closes from the bundles, as from the totals', () => {
    const closed = closedAgg('HYPERLIQUID', [closedRow({ qty: 5, openPx: 2600, closePx: 2500, priceUsd: 500, fundingUsd: 40 })]);
    renderCard(
      {
        base: 'ETH',
        supported: true,
        priceUsd: PX,
        earliestSec: NOW - 30 * DAY,
        perpOpen: [perp('GATE', 'LONG', 10, 20, 0)],
        perpClosed: [closed],
        borosOpen: [],
        borosHistory: [],
      },
      { [perpKey(closed.symbol)]: 'all' },
    );
    expect(screen.queryByText('Closed funding bundles')).toBeNull();
    expect(screen.queryByText('History')).toBeNull();
  });

  it('a single bundle with history still gets the History card', () => {
    renderCard({
      base: 'ETH',
      supported: true,
      priceUsd: PX,
      earliestSec: NOW - 30 * DAY,
      perpOpen: [perp('HYPERLIQUID', 'SHORT', 10, 20, 0)],
      perpClosed: [closedAgg('HYPERLIQUID', [closedRow({ qty: 5, openPx: 2600, closePx: 2500, priceUsd: 500 })])],
      borosOpen: [],
      borosHistory: [],
    });
    expect(within(historyCard()).getByText('1 event · already in the totals above')).toBeInTheDocument();
    expect(screen.getByText('incl. $500.00 in History')).toBeInTheDocument();
  });

  it('a row whose averages cannot rebuild its PnL reads "Several closes"; a matching row keeps size and prices', () => {
    renderCard({
      base: 'ETH',
      supported: true,
      priceUsd: PX,
      earliestSec: NOW - 30 * DAY,
      perpOpen: [perp('HYPERLIQUID', 'SHORT', 66, 0, 0)],
      perpClosed: [
        closedAgg('HYPERLIQUID', [
          closedRow({ closedAt: NOW - 14 * DAY, qty: 76.61, openPx: 2021.36, closePx: 1823.92, priceUsd: 29447.48, dedupedIntoOpen: true }),
          closedRow({ closedAt: NOW - 20 * DAY, qty: 10, openPx: 2000, closePx: 1900, priceUsd: 1000 }),
        ]),
      ],
      borosOpen: [],
      borosHistory: [],
    });
    const card = historyCard();
    fireEvent.click(within(card).getByRole('button', { name: 'Show' }));
    const [several, matching] = within(card).getAllByRole('row');
    expect(several).toHaveTextContent('Several closes');
    expect(several).not.toHaveTextContent('76.61');
    expect(several).not.toHaveTextContent('$2,021.36');
    expect(several).toHaveTextContent('$29,447.48');
    expect(matching).not.toHaveTextContent('Several closes');
    expect(matching).toHaveTextContent(fmtTokenQty(10, 'ETH'));
    expect(matching).toHaveTextContent('$2,000.00 → $1,900.00');
    expect(matching).toHaveTextContent('$1,000.00');
  });
  for (const usd of [50, 6_000_000]) {
    it(`at $${usd}: closes past the listed rows add one "older closes" row, so the list adds up to "incl."`, () => {
      const shown = Array.from({ length: 20 }, (_, i) => closedRow({ closedAt: NOW - (i + 1) * DAY, qty: 1, openPx: PX, closePx: PX, priceUsd: usd / 100, fundingUsd: usd / 1_000 }));
      const total = closedAgg('HYPERLIQUID', shown);
      renderCard({
        base: 'ETH',
        supported: true,
        priceUsd: PX,
        earliestSec: NOW - 60 * DAY,
        perpOpen: [perp('HYPERLIQUID', 'SHORT', 10, 0, 0)],
        perpClosed: [{ ...total, closedPnlUsd: total.closedPnlUsd + usd / 2, fundingUsd: total.fundingUsd + usd / 20, count: 25 }],
        borosOpen: [],
        borosHistory: [],
      });
      expect(screen.getByText(`incl. ${fmtUsd(usd / 5 + usd / 2)} in History`)).toBeInTheDocument();
      const card = historyCard();
      fireEvent.click(within(card).getByRole('button', { name: 'Show' }));
      const rows = within(card).getAllByRole('row');
      expect(rows).toHaveLength(21);
      const older = rows[20];
      expect(older).toHaveTextContent('5 older closes');
      expect(older).not.toHaveTextContent('Several closes');
      expect(older.querySelectorAll('td')[2].textContent ?? '').toContain(fmtUsd(usd / 20));
      expect(older.querySelectorAll('td')[3].textContent ?? '').toContain(fmtUsd(usd / 2));
    });
  }
});
