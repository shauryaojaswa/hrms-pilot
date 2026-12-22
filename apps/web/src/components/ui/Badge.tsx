import type { ReactNode } from 'react';

export type BadgeTone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

export interface BadgeProps {
  children: ReactNode;
  tone?: BadgeTone;
  /**
   * An optional leading icon, 14px, `aria-hidden` - it accompanies the text,
   * it never replaces it (colour and words carry the meaning; the icon makes
   * the same meaning visible without colour).
   */
  icon?: ReactNode;
  className?: string;
}

/**
 * The tone values live in globals.css as --info-bg / --info-border /
 * --info-text and friends. They used to be hex literals here, in Alert, in
 * StatusBadge and in the stepper: four copies of the same palette that a
 * theme change would have had to chase.
 */
const toneClass: Record<BadgeTone, string> = {
  neutral: 'border-[var(--neutral-border)] text-[var(--neutral-text)] bg-[var(--neutral-bg)]',
  success: 'border-[var(--success-border)] text-[var(--success-text)] bg-[var(--success-bg)]',
  warning: 'border-[var(--warning-border)] text-[var(--warning-text)] bg-[var(--warning-bg)]',
  danger: 'border-[var(--danger-border)] text-[var(--danger-text)] bg-[var(--danger-bg)]',
  info: 'border-[var(--info-border)] text-[var(--info-text)] bg-[var(--info-bg)]',
};

export function Badge({ children, tone = 'neutral', icon, className }: BadgeProps) {
  return (
    <span className={`badge inline-flex items-center gap-1 ${toneClass[tone]} ${className ?? ''}`.trim()}>
      {icon ? (
        <span aria-hidden className="inline-flex shrink-0">
          {icon}
        </span>
      ) : null}
      {children}
    </span>
  );
}
