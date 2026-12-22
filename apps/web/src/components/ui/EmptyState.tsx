import type { ReactNode } from 'react';

export interface EmptyStateProps {
  title: string;
  description?: string;
  action?: ReactNode;
  /** A 24px line icon, `aria-hidden`. No stock illustration: a dashed frame and one motif. */
  icon?: ReactNode;
}

/**
 * Nothing here - which is not the same as "all good".
 *
 * The tone is deliberately neutral: an empty list is not a success, and a
 * screen that paints "no results" green has told the reader something it does
 * not know. Every empty state names the next action.
 */
export function EmptyState({ title, description, action, icon }: EmptyStateProps) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-[var(--border)] bg-[var(--surface)] px-6 py-10 text-center">
      {icon ? (
        <span aria-hidden className="text-[var(--muted)]">
          {icon}
        </span>
      ) : null}
      {/*
        The title is a LEVEL 2 heading: an empty state IS the page's content
        (there is nothing else to show), so it sits directly under the page's
        h1. An h3 here skipped a level and axe's heading-order rule flagged it
        on every page whose empty state was the first thing on it.
      */}
      <h2 className="text-sm font-semibold text-[var(--text)]">{title}</h2>
      {description && <p className="max-w-md text-xs text-[var(--muted)]">{description}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}
