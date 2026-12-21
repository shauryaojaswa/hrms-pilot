import type { ReactNode } from 'react';

export type BadgeTone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

export interface BadgeProps {
  children: ReactNode;
  tone?: BadgeTone;
}

const toneClass: Record<BadgeTone, string> = {
  neutral: 'border-[var(--border)] text-[var(--muted)] bg-[var(--surface)]',
  success: 'border-[#abefc6] text-[var(--success)] bg-[#ecfdf3]',
  warning: 'border-[#fedf89] text-[var(--warning)] bg-[#fffaeb]',
  danger: 'border-[#fecdca] text-[var(--danger)] bg-[#fef3f2]',
  info: 'border-[#b2ddff] text-[var(--accent)] bg-[#eff8ff]',
};

export function Badge({ children, tone = 'neutral' }: BadgeProps) {
  return (
    <span className={`badge ${toneClass[tone]}`}>{children}</span>
  );
}