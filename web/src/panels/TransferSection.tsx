import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { liveTwapsOf, useStartTransfer, useTransfer, useTwaps } from '../api/queries';
import type { TransferJob, TransferLock } from '../api/types';
import { useToast } from '../components/Toast';
import { t } from '../i18n';
import { num } from '../lib/fmt';
import { useSettledError } from '../lib/useSettledError';
import { transferCta, waitsForDeal, waitsForRebalance, waitsForStoppedRebalance } from './rebalanceCopy';
import { walletName } from './TransferBits';
import { TransferModal, type TransferPick } from './TransferModal';

/** A TWAP's lock says why in one line of the Clear debt card, under both
 * buttons; the others say it beside this button. */
const LOCK_SHORT: Readonly<Record<TransferLock, string | null>> = {
  get rebalance() { return waitsForRebalance(); },
  get halted() { return waitsForStoppedRebalance(); },
  get deal() { return waitsForDeal(); },
  twapRunning: null,
  twapError: null,
  twapPaused: null,
};

function doneText(transfer: TransferJob): string {
  const values = { amount: num(transfer.amount), coin: transfer.coin, to: walletName(transfer.to) };
  if (transfer.received === null) return t('accounts.transfer.sent', values);
  return t('accounts.transfer.sentArrived', { ...values, received: num(transfer.received) });
}

export function TransferSection({ holdMs, pick }: { holdMs?: number; pick?: TransferPick | null }) {
  const { t } = useTranslation();
  const query = useTransfer();
  const start = useStartTransfer();
  const [open, setOpen] = useState(false);
  const [modalPick, setModalPick] = useState<TransferPick | null>(null);
  const appliedNonce = useRef<number | null>(null);
  const seenMoving = useRef(new Set<string>());
  const { push } = useToast();
  const loadError = useSettledError(query.status, query.error);
  const view = query.data;
  const job = view?.transfer ?? null;
  // Any live TWAP holds a transfer here, as it holds Clear debt beside it.
  const twapLive = liveTwapsOf(useTwaps().data).length > 0;

  useEffect(() => {
    if (!pick || pick.nonce === appliedNonce.current) return;
    appliedNonce.current = pick.nonce;
    setModalPick(pick);
    setOpen(true);
  }, [pick]);

  useEffect(() => {
    if (!job) return;
    const { id } = job;
    if (job.status === 'moving') {
      seenMoving.current.add(id);
      return;
    }
    if (job.status !== 'done' || !seenMoving.current.has(id)) return;
    const text = doneText(job);
    const fire = () => {
      if (document.visibilityState !== 'visible' || !seenMoving.current.delete(id)) return;
      push('success', text);
    };
    fire();
    document.addEventListener('visibilitychange', fire);
    return () => document.removeEventListener('visibilitychange', fire);
  }, [job, push]);

  if (!view) {
    if (!loadError) return null;
    return (
      <div role="group" aria-label={t('accounts.rebalanceHovers.transfer')} className="flex items-center gap-2">
        <p role="alert" className="text-xs text-rose-300">
          {t('accounts.transfer.loadFailed', { message: loadError.message })}
        </p>
        <button type="button" className="btn-ghost-xs leading-4" onClick={() => void query.refetch()}>
          {t('common.retry')}
        </button>
      </div>
    );
  }

  const lock: TransferLock | null = view.lock ?? (twapLive ? 'twapRunning' : null);
  const moving = job?.status === 'moving' ? job : null;
  const failed = job !== null && job.status === 'failed' && job.failText !== null ? job : null;

  const openModal = () => {
    setModalPick(null);
    setOpen(true);
  };

  const closeModal = () => {
    setOpen(false);
    if (!start.isPending) start.reset();
  };

  let note: ReactNode = null;
  let button: ReactNode;
  if (moving) {
    button = (
      <button type="button" className="btn !border-info/40 !text-pastel-blue" onClick={openModal}>
        <span className="num">{t('accounts.transfer.sendingAmount', { amount: num(moving.amount), coin: moving.coin })}</span>
      </button>
    );
  } else if (failed) {
    button = (
      <button type="button" className="btn !border-guava/60 !text-guava" onClick={openModal}>
        {t('accounts.transfer.failedOpen')}
      </button>
    );
  } else {
    const short = lock ? LOCK_SHORT[lock] : null;
    if (short) note = <span className="text-xs text-ink-500">{short}</span>;
    button = (
      <button type="button" className="btn" disabled={lock !== null} onClick={openModal}>
        {transferCta()}
      </button>
    );
  }

  return (
    <div role="group" aria-label={t('accounts.rebalanceHovers.transfer')} className="flex items-center gap-2">
      {note}
      {button}
      {open && <TransferModal view={view} onClose={closeModal} holdMs={holdMs} pick={modalPick} start={start} />}
    </div>
  );
}
