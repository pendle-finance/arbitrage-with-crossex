const TONE = {
  neutral: { on: 'bg-wash/[0.16] text-ink-100', off: 'bg-wash/[0.08] text-ink-400' },
  info: { on: 'bg-info/25 text-info', off: 'bg-info/15 text-info' },
};

export function CountBadge({
  n,
  active = false,
  tone = 'neutral',
  title,
}: {
  n: number;
  active?: boolean;
  tone?: keyof typeof TONE;
  title?: string;
}) {
  return (
    <span
      title={title}
      className={`num inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1.5 text-[11px] font-medium leading-none ${
        active ? TONE[tone].on : TONE[tone].off
      }`}
    >
      {n}
    </span>
  );
}
