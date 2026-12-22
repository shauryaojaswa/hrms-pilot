'use client';
import { useId, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useFocusTrap } from './useFocusTrap';

export type ModalSize = 'md' | 'lg' | 'xl';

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
  /** md for a form, lg for a wide one, xl for a trace drawer. */
  size?: ModalSize;
  className?: string;
}

const SIZE_CLASS: Record<ModalSize, string> = {
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  xl: 'max-w-4xl',
};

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
 *
 * The enter transition is 180ms ease-out and is switched off by the global
 * prefers-reduced-motion rule; there is no exit animation because the dialog
 * unmounts, and a dialog that lingers while fading is a dialog that can be
 * clicked through.
 */
export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  role = 'dialog',
  describedBy,
  size = 'md',
  className,
}: ModalProps) {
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
        className={`dialog-enter relative flex max-h-[calc(100dvh-2rem)] w-full flex-col rounded-xl border border-[var(--border)] bg-[var(--surface)] shadow-lg outline-none ${SIZE_CLASS[size]} ${className ?? ''}`.trim()}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-[var(--border)] px-5 py-3">
          <h2 id={titleId} className="text-sm font-semibold">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="rounded p-1 text-[var(--muted)] hover:text-[var(--text)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          >
            <X className="h-4 w-4" strokeWidth={1.75} aria-hidden />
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
