import type { ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, Info, XCircle } from 'lucide-react';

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

/** The tone values live in globals.css; no component carries its own hexes. */
const TONE_CLASS: Record<AlertTone, string> = {
  info: 'border-[var(--info-border)] bg-[var(--info-bg)] text-[var(--info-text)]',
  success: 'border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success-text)]',
  warning: 'border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning-text)]',
  danger: 'border-[var(--danger-border)] bg-[var(--danger-bg)] text-[var(--danger-text)]',
};

/** The icon that goes with each tone - it accompanies the words, never replaces them. */
const TONE_ICON: Record<AlertTone, ReactNode> = {
  info: <Info className="h-4 w-4" strokeWidth={1.75} />,
  success: <CheckCircle2 className="h-4 w-4" strokeWidth={1.75} />,
  warning: <AlertTriangle className="h-4 w-4" strokeWidth={1.75} />,
  danger: <XCircle className="h-4 w-4" strokeWidth={1.75} />,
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
      <div className="flex min-w-0 items-start gap-2">
        <span aria-hidden className="mt-0.5 shrink-0">
          {TONE_ICON[tone]}
        </span>
        <div className="min-w-0">
          {title && <p className="font-semibold">{title}</p>}
          {children && <div className={title ? 'mt-1' : ''}>{children}</div>}
        </div>
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}
