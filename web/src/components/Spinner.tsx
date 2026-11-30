import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';

export function Spinner({ className = 'h-3.5 w-3.5', label }: { className?: string; label?: string }) {
  const { t } = useTranslation();
  return <Loader2 role="status" aria-label={label ?? t('app.loadingLower')} className={`inline-block shrink-0 animate-spin ${className}`} />;
}

export function RunningIcon() {
  const { t } = useTranslation();
  return (
    <span className="flex h-5 shrink-0 items-center">
      <Spinner className="h-3.5 w-3.5 text-pastel-blue" label={t('common.running')} />
    </span>
  );
}
