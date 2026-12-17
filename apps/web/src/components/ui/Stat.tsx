import type { ReactNode } from 'react';

export interface StatProps {
  label: string;
  value: ReactNode;
  hint?: string;
  tone?: 'default' | 'success' | 'warning' | 'danger';
}

const toneClass: Record<NonNullable<StatProps['tone']>, string> = {
  default: 'text-[var(--text)]',
  success: 'text-[var(--success)]',
  warning: 'text-[var(--warning)]',
  danger: 'text-[var(--danger)]',
};

export function Stat({ label, value, hint, tone = 'default' }: StatProps) {
  return (
    <div className="card p-5">
      <div className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">{label}</div>
      <div className={`mt-2 text-2xl font-semibold tabular-nums ${toneClass[tone]}`}>{value}</div>
      {hint && <div className="mt-1 text-xs text-[var(--muted)]">{hint}</div>}
    </div>
  );
}