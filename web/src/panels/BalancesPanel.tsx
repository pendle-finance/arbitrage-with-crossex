import { ChevronRight, Wallet } from 'lucide-react';
import { AccountsOverview, Identity, TILE_CELL, TILE_HEAD } from './accounts/AccountsUi';
import { useCallback, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAccount, useTransfer } from '../api/queries';
import type { CrossexAsset, GateAccount, SpotBalance, TransferCoin } from '../api/types';
import { TokenIcon } from '../components/AssetIcon';
import { EmptyState } from '../components/EmptyState';
import { HoverCard } from '../components/HoverCard';
import { QueryError } from '../components/QueryError';
import { SignedNumber } from '../components/SignedNumber';
import { TableSkeleton, TilesSkeleton } from '../components/Skeleton';
import { t } from '../i18n';
import { num, prettyVenue } from '../lib/fmt';
import { gateSpot, HOVER } from './rebalanceCopy';
import { Term } from './RebalanceHovers';
import { RebalanceSection } from './RebalanceSection';
import { NoSpotReadHow } from './TransferBits';
import { TransferSection } from './TransferSection';
import type { TransferPick } from './TransferModal';
import { useTransferPickTarget } from './rebalanceOpener';

type AssetRow =
  | { kind: 'crossex'; asset: CrossexAsset }
  | { kind: 'spotGroup' }
  | { kind: 'noSpotRead' }
  | { kind: 'spot'; spot: SpotBalance };

/** Where a CrossEx coin sits, in words: "CrossEx", "Hyperliquid". */
const walletName = (exchangeType: string) =>
  exchangeType.toUpperCase() === 'CROSSEX' ? 'CrossEx' : prettyVenue(exchangeType);

function CoinCell({ coin, account }: { coin: string; account: string }) {
  return <Identity icon={<TokenIcon symbol={coin} size={32} />} name={coin} sub={account} />;
}

function NoSpotReadRow() {
  const { t } = useTranslation();
  return (
    <span className="flex flex-wrap items-center gap-2 text-[12px]">
      <span className="text-ink-300">{t('accounts.transfer.addSpotRead')}</span>
      <HoverCard label={<span className="text-pastel-blue">{t('accounts.transfer.how')} <ChevronRight size={12} aria-hidden className="inline" /></span>} icon={false} underline={false}>
        <NoSpotReadHow />
      </HoverCard>
    </span>
  );
}

function amountCell(value: number | string | null): ReactNode {
  return value === null ? null : <span className="num text-ink-50">{num(value, 2)}</span>;
}

function spotBalanceCell(spot: SpotBalance): ReactNode {
  const total = amountCell(spot.available + spot.locked);
  if (spot.locked <= 0) return total;
  return (
    <HoverCard icon={false} widthPx={320} label={<span className="text-ink-100">{total}</span>}>
      <p className="text-xs leading-snug">{t('accounts.balances.spotHeld', { free: num(spot.available, 2), held: num(spot.locked, 2) })}</p>
    </HoverCard>
  );
}

/** One asset as a list tile; the Gate spot group and the no-read line run
 * across the row. */
function AssetLine({ row }: { row: AssetRow }) {
  const cell = `${TILE_CELL} bg-wash/[0.05] group-hover:bg-wash/[0.08] text-[12px]`;
  if (row.kind === 'spotGroup') {
    return (
      <tr>
        <td colSpan={4} className="px-4 pb-0 pt-3 text-[12px] text-ink-300">
          <Term label={<span>{gateSpot()}</span>} text={HOVER.gateSpotAssets} />
        </td>
      </tr>
    );
  }
  if (row.kind === 'noSpotRead') {
    return (
      <tr>
        <td colSpan={4} className="px-4">
          <NoSpotReadRow />
        </td>
      </tr>
    );
  }
  if (row.kind === 'spot') {
    return (
      <tr className="group">
        <td className={cell}>
          <CoinCell coin={row.spot.coin} account={gateSpot()} />
        </td>
        <td className={cell} />
        <td className={`${cell} text-right`}>{spotBalanceCell(row.spot)}</td>
        <td className={cell} />
      </tr>
    );
  }
  return (
    <tr className="group">
      <td className={cell}>
        <CoinCell coin={row.asset.coin} account={walletName(row.asset.exchangeType)} />
      </td>
      {/* Fixed 2dp on every money column: tabular figures only line up when
          the decimal point sits in the same place on every row. */}
      <td className={`${cell} text-right`}>{amountCell(row.asset.equity)}</td>
      <td className={`${cell} text-right`}>{amountCell(row.asset.balance)}</td>
      <td className={`${cell} text-right`}>
        <SignedNumber value={row.asset.upnl} format={(n) => num(n, 2)} />
      </td>
    </tr>
  );
}

function AssetList({ rows }: { rows: AssetRow[] }) {
  const { t } = useTranslation();
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] table-fixed border-separate border-spacing-x-0 border-spacing-y-2 text-[13px]">
        {/* The accounts list's columns, so the two lists line up. */}
        <colgroup>
          <col style={{ width: '25%' }} />
          <col style={{ width: '25%' }} />
          <col style={{ width: '25%' }} />
          <col />
        </colgroup>
        <thead>
          <tr className="text-left">
            <th className={TILE_HEAD}>{t('common.coin')}</th>
            <th className={`${TILE_HEAD} text-right`}>{t('accounts.balances.equity')}</th>
            <th className={`${TILE_HEAD} text-right`}>{t('accounts.balances.balance')}</th>
            <th className={`${TILE_HEAD} text-right`}>
              <span className="tip-label" title={t('accounts.rebalance.bar.upnl')}>
                {t('accounts.balances.upnl')}
              </span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <AssetLine key={rowKeyOf(row)} row={row} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function rowKeyOf(row: AssetRow): string {
  if (row.kind === 'crossex') return `${row.asset.exchangeType}:${row.asset.coin}`;
  if (row.kind === 'spot') return `spot:${row.spot.coin}`;
  return row.kind;
}

function spotRows(spot: SpotBalance[] | null | undefined): AssetRow[] {
  if (spot === undefined) return [];
  if (spot === null) return [{ kind: 'spotGroup' }, { kind: 'noSpotRead' }];
  const held = spot.filter((row) => row.available + row.locked > 0).map((row): AssetRow => ({ kind: 'spot', spot: row }));
  return held.length === 0 ? [] : [{ kind: 'spotGroup' }, ...held];
}

/** A page card: a quiet ground and hairline, the Boros radius. */
const CARD = 'flex flex-col gap-10 rounded-2xl border border-wash/[0.08] bg-wash/[0.03] p-6';

/** Accounts tab: one card for every account's margin, one for the CrossEx
 * coins, then the borrow facts and the two actions. */
export function BalancesPanel() {
  const { t } = useTranslation();
  const { data: acc, isPending, isError, error } = useAccount();
  const spot = useTransfer().data?.spot;
  const [pick, setPick] = useState<TransferPick | null>(null);
  const assetsSection = useRef<HTMLElement>(null);
  const openTransfer = useCallback((coin: TransferCoin, wallet: GateAccount) => {
    setPick((prev) => ({ coin, wallet, nonce: (prev?.nonce ?? 0) + 1 }));
    assetsSection.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, []);
  useTransferPickTarget(openTransfer);

  if (isPending) {
    return (
      <div className="flex flex-col gap-6">
        <TilesSkeleton />
        <TableSkeleton rows={3} cols={4} />
      </div>
    );
  }
  if (isError && !acc) {
    return <QueryError title={t('accounts.balances.loadFailed')} error={error} />;
  }
  if (!acc) return null;

  const assets = (acc.assets ?? [])
    .filter((a) => Number(a.equity) !== 0 || Number(a.balance) !== 0 || Number(a.upnl) !== 0)
    .map((asset): AssetRow => ({ kind: 'crossex', asset }));
  const rows = assets.length === 0 && spot === null ? [] : [...assets, ...spotRows(spot)];

  return (
    <div className="flex flex-col gap-6" data-testid="balances-tabpanel">
      {/* Two cards: every account, CrossEx and Boros apart; then the CrossEx
          coins with the borrow they carry and what to do about it — the
          borrow is read off those coins, so they sit together (his call). */}
      <div className={CARD}>
        <AccountsOverview />
      </div>
      <div className={CARD}>
        <section ref={assetsSection} aria-label={t('accounts.balances.title')} className="flex flex-col gap-4">
          <h2 className="text-[16px] font-semibold leading-5 text-ink-50">
            {t('accounts.balances.title')}{' '}
            <span className="text-[12px] font-normal normal-case text-ink-500">{t('accounts.balances.nonZeroOnly')}</span>
          </h2>
          {rows.length === 0 ? (
            <div>
              <EmptyState icon={<Wallet size={22} />} title={t('accounts.balances.emptyTitle')} hint={t('accounts.balances.emptyHint')} />
              {spot === null && <NoSpotReadRow />}
            </div>
          ) : (
            <AssetList rows={rows} />
          )}
        </section>
        <RebalanceSection actions={<TransferSection pick={pick} />} />
      </div>
    </div>
  );
}
