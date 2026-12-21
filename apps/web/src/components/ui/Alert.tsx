import type { ReactNode } from 'react';

export type AlertTone = 'info' | 'success' | 'warning' | 'danger';

export interface AlertProps {
  tone?: AlertTone;
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
  /** Set when the alert appears in response to an action and must be announced. */
  role?: 'alert' | 'status';
  className?: string;
}

const TONE_CLASS: Record<AlertTone, string> = {
  info: 'border-[#b2ddff] bg-[#eff8ff] text-[#175cd3]',
  success: 'border-[#abefc6] bg-[#ecfdf3] text-[var(--success)]',
  warning: 'border-[#fedf89] bg-[#fffaeb] text-[var(--warning)]',
  danger: 'border-[#fecdca] bg-[#fef3f2] text-[var(--danger)]',
};

/**
 * A callout with a tone.
 *
 * The product repeated this as inline divs with a different colour on nearly
 * every page. This is the one shape: a tone, an optional title, the message,
 * and an optional action. `role` is opt-in - a standing notice should not be
 * announced on every visit, an error caused by an action should.
 */
export function Alert({ tone = 'info', title, children, action, role, className }: AlertProps) {
  return (
    <div
      role={role}
      className={`flex items-start justify-between gap-3 rounded-lg border px-4 py-3 text-sm ${TONE_CLASS[tone]} ${className ?? ''}`.trim()}
    >
      <div className="min-w-0">
        {title && <p className="font-semibold">{title}</p>}
        {children && <div className={title ? 'mt-1' : ''}>{children}</div>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}
