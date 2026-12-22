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
            {title && <h3 className="text-sm font-semibold text-[var(--text)]">{title}</h3>}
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
