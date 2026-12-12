import { BellRing, Handshake, LifeBuoy, Sparkles, Users, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

const BENEFITS: readonly { key: 'chat' | 'group' | 'otc' | 'alerts' | 'support'; icon: LucideIcon }[] = [
  { key: 'chat', icon: Sparkles },
  { key: 'group', icon: Users },
  { key: 'otc', icon: Handshake },
  { key: 'alerts', icon: BellRing },
  { key: 'support', icon: LifeBuoy },
];

/** What sharing unlocks, one short line each: the Ask AI panel and the consent list both read it. */
export function SharingBenefits({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation();
  return (
    <ul className={`flex flex-col ${compact ? 'gap-1.5' : 'gap-2'}`}>
      {BENEFITS.map(({ key, icon: Icon }) => (
        <li key={key} className="flex items-center gap-2.5 text-ink-50">
          <Icon size={compact ? 14 : 16} strokeWidth={1.7} aria-hidden className="shrink-0 text-info" />
          {t(`chat.benefits.${key}` as const)}
        </li>
      ))}
    </ul>
  );
}
