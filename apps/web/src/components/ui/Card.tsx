import type { HTMLAttributes, ReactNode } from 'react';

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  title?: string;
  subtitle?: string;
  actions?: ReactNode;
  /** No inner padding, for a card whose content is a dense table. */
  flush?: boolean;
  /** Compact is p-3 (operator density); the default is p-5. */
  density?: 'default' | 'compact';
  /** A footer band under the content, separated by a rule. */
  footer?: ReactNode;
  children: ReactNode;
}

export function Card({
  title,
  subtitle,
  actions,
  flush,
  density = 'default',
  footer,
  children,
  className,
  ...rest
}: CardProps) {
  return (
    <div className={`card ${flush ? '' : density === 'compact' ? 'p-3' : 'p-5'} ${className ?? ''}`.trim()} {...rest}>
      {(title || actions) && (
        <div className="mb-3 flex items-start justify-between gap-3">
          <div>
            {/*
            The title is a LEVEL 2 heading. A card is a section of the page,
            and a page's <h1> is followed by its sections: an <h3> here
            skipped a level and axe's heading-order rule flagged it on every
            page whose first card sat directly under the page heading.
          */}
          {title && <h2 className="text-sm font-semibold text-[var(--text)]">{title}</h2>}
            {subtitle && <p className="mt-0.5 text-xs text-[var(--muted)]">{subtitle}</p>}
          </div>
          {actions}
        </div>
      )}
      {children}
      {footer && <div className="mt-3 border-t border-[var(--border)] pt-3 text-xs text-[var(--muted)]">{footer}</div>}
    </div>
  );
}
