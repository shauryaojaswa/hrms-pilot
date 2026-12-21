import type { ReactNode } from 'react';
import Link from 'next/link';

export interface PageHeaderProps {
  title: string;
  /** Secondary line under the title. */
  subtitle?: ReactNode;
  /** Alias of subtitle, kept from the setup copy. */
  description?: ReactNode;
  actions?: ReactNode;
  /** Alias of actions, kept from the setup copy. */
  action?: ReactNode;
  backHref?: string;
  backLabel?: string;
  className?: string;
}

/**
 * The one page header.
 *
 * Two copies existed - one in the employees kit (back link, actions, truncated
 * title) and one in setup (description, single action, always-on margin). This
 * is the union: both APIs work, and the margin is the caller's decision
 * (`className`) because most pages space their children with `space-y-*`.
 */
export function PageHeader({
  title,
  subtitle,
  description,
  actions,
  action,
  backHref,
  backLabel = 'Back',
  className,
}: PageHeaderProps) {
  const secondary = subtitle ?? description;
  const right = actions ?? action;
  return (
    <div className={`flex flex-wrap items-start justify-between gap-3 ${className ?? ''}`.trim()}>
      <div className="min-w-0">
        {backHref && (
          <Link
            href={backHref}
            className="inline-block text-xs text-[var(--muted)] hover:text-[var(--text)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          >
            ← {backLabel}
          </Link>
        )}
        <h1 className="truncate text-xl font-semibold">{title}</h1>
        {secondary && <p className="text-xs text-[var(--muted)]">{secondary}</p>}
      </div>
      {right && <div className="flex flex-wrap items-center gap-2">{right}</div>}
    </div>
  );
}
