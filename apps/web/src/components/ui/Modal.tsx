'use client';
import { useId, type ReactNode } from 'react';
import { useFocusTrap } from './useFocusTrap';

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  footer?: ReactNode;
  /** `alertdialog` for a destructive confirmation, `dialog` for everything else. */
  role?: 'dialog' | 'alertdialog';
  /** Id of the element that describes the dialog, when there is one. */
  describedBy?: string;
  className?: string;
}

/**
 * A dialog.
 *
 * Three things are load-bearing and easy to lose:
 *
 *  - focus moves into the dialog when it opens and RETURNS to the trigger
 *    when it closes (useFocusTrap),
 *  - Tab wraps inside it and Escape closes it,
 *  - the title id is unique per instance (useId), so two dialogs on one page
 *    never share an accessible name.
 */
export function Modal({ open, onClose, title, children, footer, role = 'dialog', describedBy, className }: ModalProps) {
  const titleId = useId();
  const containerRef = useFocusTrap(open, onClose);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} aria-hidden="true" />
      <div
        ref={containerRef}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={describedBy}
        tabIndex={-1}
        className={`relative flex max-h-[calc(100dvh-2rem)] w-full max-w-lg flex-col rounded-xl bg-[var(--surface)] border border-[var(--border)] shadow-lg outline-none ${className ?? ''}`.trim()}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-[var(--border)] px-5 py-3">
          <h2 id={titleId} className="text-sm font-semibold">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="rounded p-1 text-[var(--muted)] hover:text-[var(--text)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3 3l10 10M13 3L3 13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          </button>
        </div>
        {/* The body scrolls, the actions do not: a tall form must never push
            its Save button outside the viewport. */}
        <div className="min-h-0 overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="flex shrink-0 justify-end gap-2 border-t border-[var(--border)] px-5 py-3">{footer}</div>}
      </div>
    </div>
  );
}
