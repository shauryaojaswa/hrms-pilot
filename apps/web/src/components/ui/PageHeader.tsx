import type { ReactNode } from 'react';
import Link from 'next/link';
import { ArrowLeft, ChevronRight } from 'lucide-react';

export interface Breadcrumb {
  label: string;
  /** Omit on the current page. */
  href?: string;
}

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
  /** The trail above the title, for depth-2+ routes (employee → salary → version). */
  breadcrumbs?: Breadcrumb[];
  className?: string;
}

/**
 * The one page header.
 *
 * Two copies existed - one in the employees kit (back link, actions, truncated
 * title) and one in setup (description, single action, always-on margin). This
 * is the union: both APIs work, and the margin is the caller's decision
 * (`className`) because most pages space their children with `space-y-*`.
 * There is exactly one <h1> here; a page that renders its own second one is
 * a bug the axe gate catches.
 */
export function PageHeader({
  title,
  subtitle,
  description,
  actions,
  action,
  backHref,
  backLabel = 'Back',
  breadcrumbs,
  className,
}: PageHeaderProps) {
  const secondary = subtitle ?? description;
  const right = actions ?? action;
  return (
    <div className={`flex flex-wrap items-start justify-between gap-3 ${className ?? ''}`.trim()}>
      <div className="min-w-0">
        {breadcrumbs && breadcrumbs.length > 0 ? (
          <nav aria-label="Breadcrumb" className="mb-1">
            <ol className="flex flex-wrap items-center gap-1 text-xs text-[var(--muted)]">
              {breadcrumbs.map((crumb, index) => (
                <li key={`${crumb.label}-${index}`} className="flex items-center gap-1">
                  {index > 0 ? <ChevronRight aria-hidden className="h-3 w-3 shrink-0" strokeWidth={1.75} /> : null}
                  {crumb.href ? (
                    <Link href={crumb.href} className="hover:text-[var(--text)] hover:underline">
                      {crumb.label}
                    </Link>
                  ) : (
                    <span aria-current="page" className="text-[var(--text)]">
                      {crumb.label}
                    </span>
                  )}
                </li>
              ))}
            </ol>
          </nav>
        ) : backHref ? (
          <Link
            href={backHref}
            className="inline-flex items-center gap-1 text-xs text-[var(--muted)] hover:text-[var(--text)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          >
            <ArrowLeft aria-hidden className="h-3 w-3" strokeWidth={1.75} />
            {backLabel}
          </Link>
        ) : null}
        <h1 className="truncate text-xl font-semibold">{title}</h1>
        {secondary && <p className="text-xs text-[var(--muted)]">{secondary}</p>}
      </div>
      {right && <div className="flex flex-wrap items-center gap-2">{right}</div>}
    </div>
  );
}
