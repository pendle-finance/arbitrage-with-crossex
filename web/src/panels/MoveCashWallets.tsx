import { ArrowRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { PlannedStep, Pool } from '../api/types';
import { AmountBox } from '../components/AmountBox';
import { TokenIcon } from '../components/AssetIcon';
import { ListPicker } from '../components/ListPicker';
import { microLabelClass } from '../components/Th';
import { num } from '../lib/fmt';
import { poolCoin } from './rebalanceCopy';
import { walletOf } from './RebalancePlanBits';

function WalletBox({ children }: { children: ReactNode }) {
  return <div className="card flex min-w-0 flex-1 flex-col gap-2 px-3 py-2 text-xs">{children}</div>;
}

function WalletLine({ label, wallet, children }: { label?: string; wallet?: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex min-h-4 items-center justify-between gap-2">
        <span className={microLabelClass}>{label}</span>
        {wallet}
      </div>
      {children && <div className="flex items-baseline gap-2">{children}</div>}
    </div>
  );
}

function amountOf(steps: PlannedStep[], pool: Pool, side: 'from' | 'to'): string | null {
  const own = steps.filter((step) => step[side] === pool);
  const total = own.reduce((sum, step) => {
    if (side === 'to') return sum + step.arrives;
    return sum + (step.kind === 'round' && pool === 'CROSSEX' ? step.buy : step.move);
  }, 0);
  return num(total) === num(0) ? null : `${num(total)} ${poolCoin(pool)}`;
}

export function MoveCashWallets({
  custom,
  sent,
  arrives,
  steps,
  hasBorrow,
  pools,
  from,
  to,
  text,
  fromCash,
  onFrom,
  onTo,
  onText,
}: {
  custom: boolean;
  sent: Pool[];
  arrives: Pool[];
  steps: PlannedStep[];
  hasBorrow: boolean;
  pools: Pool[];
  from: Pool;
  to: Pool;
  text: string;
  fromCash: number;
  onFrom: (pool: Pool) => void;
  onTo: (pool: Pool) => void;
  onText: (text: string) => void;
}) {
  const { t } = useTranslation();
  const rows = pools.map((pool) => ({ key: pool, icon: <TokenIcon symbol={poolCoin(pool)} size={16} />, name: walletOf(pool) }));
  const walletName = (pool: Pool) => (
    <span className="flex items-center gap-1.5 font-medium text-ink-50">
      <TokenIcon symbol={poolCoin(pool)} size={16} />
      {walletOf(pool)}
    </span>
  );
  const fromLabel = t('accounts.moveCash.from');
  const toLabel = t('accounts.moveCash.to');
  const stacked = sent.length > 1 || arrives.length > 1;
  const amountText = (pool: Pool, side: 'from' | 'to') => {
    const amount = amountOf(steps, pool, side);
    if (amount === null) return null;
    const text = t(side === 'from' ? 'accounts.moveCash.leaves' : 'accounts.moveCash.lands', { amount });
    return <span className="num text-sm font-semibold text-ink-50">{text}</span>;
  };
  const walletRows = (label: string, pools: Pool[], side: 'from' | 'to') => (
    <>
      <span className={microLabelClass}>{label}</span>
      {pools.map((pool) => (
        <div key={pool} className="flex min-w-0 items-center justify-between gap-3">
          {walletName(pool)}
          {amountText(pool, side)}
        </div>
      ))}
    </>
  );
  const fromBox = custom ? (
    <>
      <WalletLine
        label={fromLabel}
        wallet={
          <button
            type="button"
            className="num text-[11px] text-link underline decoration-link/40 underline-offset-2 hover:text-ink-50 disabled:cursor-not-allowed disabled:no-underline disabled:opacity-40"
            title={t('accounts.moveCash.upTo', { amount: num(fromCash), coin: poolCoin(from), wallet: walletOf(from) })}
            disabled={fromCash <= 0}
            onClick={() => onText(String(fromCash))}
          >
            {t('accounts.moveCash.maxAmount', { amount: num(fromCash), coin: poolCoin(from) })}
          </button>
        }
      />
      <ListPicker label={t('accounts.rebalanceModal.from')} value={from} onChange={onFrom} rows={rows} />
      <AmountBox className="w-full" inputLabel={t('accounts.rebalanceModal.amount')} value={text} onChange={onText} suffix={poolCoin(from)} />
    </>
  ) : stacked ? (
    walletRows(fromLabel, sent, 'from')
  ) : (
    sent.map((pool, i) => (
      <WalletLine key={pool} label={i === 0 ? fromLabel : undefined} wallet={walletName(pool)}>
        {amountText(pool, 'from')}
      </WalletLine>
    ))
  );
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-stretch gap-3">
        <WalletBox>{fromBox}</WalletBox>
        <span className="flex shrink-0 items-center text-ink-500">
          <ArrowRight size={16} aria-hidden />
        </span>
        <WalletBox>
          {custom ? (
            <>
              <WalletLine label={toLabel} />
              <ListPicker label={t('accounts.rebalanceModal.to')} value={to} onChange={onTo} rows={rows} />
            </>
          ) : stacked ? (
            <>
              {walletRows(toLabel, arrives, 'to')}
              {hasBorrow && <span className="text-ink-400">{t('accounts.moveCash.repays')}</span>}
            </>
          ) : (
            arrives.map((pool, i) => (
              <WalletLine key={pool} label={i === 0 ? toLabel : undefined} wallet={walletName(pool)}>
                {amountText(pool, 'to')}
                {hasBorrow && <span className="ml-auto text-ink-400">{t('accounts.moveCash.repays')}</span>}
              </WalletLine>
            ))
          )}
        </WalletBox>
      </div>
    </div>
  );
}
