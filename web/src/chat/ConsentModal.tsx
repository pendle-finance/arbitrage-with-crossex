import { ChevronDown } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal } from '../components/Modal';
import { Spinner } from '../components/Spinner';
import { SharingBenefits } from './SharingBenefits';

const Row = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="grid grid-cols-[116px_1fr] gap-4 border-t border-ink-800 py-3 first:border-t-0 max-sm:grid-cols-1 max-sm:gap-1.5">
    <span className="text-ink-400">{label}</span>
    <ul className="flex flex-col gap-1.5 text-ink-100">{children}</ul>
  </div>
);

/** Every field group the snapshot and events carry (src/server/sharing/types.ts), in the order of the Sent list. */
const SENT_FIELDS = [
  'deals',
  'perps',
  'boros',
  'liquidation',
  'account',
  'balances',
  'borosAccounts',
  'pnl',
  'viewed',
  'kind',
  'status',
  'detail',
  'preview',
  'contact',
  'execution',
  'errors',
  'alerts',
  'app',
  'time',
] as const;

function AllFields() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <li>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-1 text-ink-300 transition-colors hover:text-ink-50"
      >
        {t('chat.consent.allFields')}
        <ChevronDown size={14} aria-hidden className={`transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <table className="mt-2 w-full text-[12px]">
          <thead>
            <tr className="text-left text-ink-400">
              <th className="pb-1 pr-3 font-normal">{t('chat.consent.fieldCol')}</th>
              <th className="pb-1 font-normal">{t('chat.consent.detailCol')}</th>
            </tr>
          </thead>
          <tbody>
            {SENT_FIELDS.map((key) => (
              <tr key={key} className="border-t border-ink-800 align-top">
                <td className="whitespace-nowrap py-1.5 pr-3 text-ink-100">{t(`chat.consent.fieldNames.${key}`)}</td>
                <td className="py-1.5 text-ink-300">{t(`chat.consent.fields.${key}`)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </li>
  );
}

/**
 * What sharing sends and who keeps it. With `onTurnOn` it asks for consent; without it, it
 * only shows the list.
 */
export function ConsentModal({
  wallet,
  onClose,
  onTurnOn,
  pending = false,
  error = null,
}: {
  /** The logged-in wallet, masked. */
  wallet: string | null;
  onClose: () => void;
  onTurnOn?: () => void;
  pending?: boolean;
  error?: string | null;
}) {
  const { t } = useTranslation();
  return (
    <Modal title={t('chat.consent.title')} onClose={onClose} locked={pending} widthClass="w-[540px]">
      <div className="flex flex-col gap-4 text-[13px] leading-[1.45]">
        <div>
          <div className="grid grid-cols-[116px_1fr] gap-4 pb-3 max-sm:grid-cols-1 max-sm:gap-1.5">
            <span className="text-ink-400">{t('chat.consent.youGet')}</span>
            <SharingBenefits compact />
          </div>
          <Row label={t('chat.consent.sent')}>
            <li>{t('chat.consent.sentPositions')}</li>
            <li>{t('chat.consent.sentOpportunities')}</li>
            <li>{t('chat.consent.sentActions')}</li>
            <li>{t('chat.consent.sentExecution')}</li>
            <li>{t('chat.consent.sentApp')}</li>
            <AllFields />
          </Row>
          <Row label={t('chat.consent.when')}>
            <li>{t('chat.consent.whenEvery')}</li>
          </Row>
          <Row label={t('chat.consent.linkedTo')}>
            <li className="num">
              {wallet ? t('chat.consent.linkedWallet', { wallet }) : t('chat.consent.linkedWalletNone')}
            </li>
            <li>{t('chat.consent.linkedTelegram')}</li>
          </Row>
          <Row label={t('chat.consent.neverSent')}>
            <li>{t('chat.consent.neverKeys')}</li>
          </Row>
          <Row label={t('chat.consent.aiChat')}>
            <li>{t('chat.consent.chatGoogle')}</li>
            <li>{t('chat.consent.chatKept')}</li>
          </Row>
          <Row label={t('chat.consent.turnOffLabel')}>
            <li>{t('chat.consent.offAnyTime')}</li>
            <li>{t('chat.consent.offKept')}</li>
          </Row>
        </div>
        {error && (
          <p role="alert" className="text-[12px] text-guava">
            {error}
          </p>
        )}
        <div className="flex items-center justify-end gap-2">
          {onTurnOn ? (
            <>
              <button type="button" className="btn" onClick={onClose} disabled={pending}>
                {t('chat.consent.cancel')}
              </button>
              <button type="button" className="btn-primary" onClick={onTurnOn} disabled={pending}>
                {pending && <Spinner />}
                {t('chat.consent.turnOn')}
              </button>
            </>
          ) : (
            <button type="button" className="btn" onClick={onClose}>
              {t('chat.consent.close')}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
