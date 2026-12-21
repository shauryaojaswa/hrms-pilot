import type { HTMLAttributes, ReactNode } from 'react';

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  title?: string;
  subtitle?: string;
  actions?: ReactNode;
  /** No inner padding, for a card whose content is a dense table. */
  flush?: boolean;
  children: ReactNode;
}

export function Card({ title, subtitle, actions, flush, children, className, ...rest }: CardProps) {
  return (
    <div className={`card ${flush ? '' : 'p-5'} ${className ?? ''}`.trim()} {...rest}>
      {(title || actions) && (
        <div className="mb-3 flex items-start justify-between gap-3">
          <div>
            {title && <h3 className="text-sm font-semibold text-[var(--text)]">{title}</h3>}
            {subtitle && <p className="text-xs text-[var(--muted)] mt-0.5">{subtitle}</p>}
          </div>
          {actions}
        </div>
      )}
      {children}
    </div>
  );
}