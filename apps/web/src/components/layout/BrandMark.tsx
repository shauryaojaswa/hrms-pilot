'use client';

/**
 * The tenant's mark: the logo and the tenant's name.
 *
 * This is the ONE place the logo is drawn. The sidebar and the top bar both
 * render it, and the sidebar and the top bar are the shell - so the
 * administrator and the employee see the same mark, because they are the same
 * shell.
 *
 * Without a logo the mark is the tenant's name (or the platform's name): a
 * payroll screen with a broken image in the corner is worse than one without
 * a logo at all.
 */
import { useBranding } from './BrandingContext';

export function BrandMark({ className }: { className?: string }) {
  const branding = useBranding();
  const name = branding.tenantName || 'HRMS';

  if (branding.logoSrc) {
    return (
      <span className={`flex items-center gap-2 ${className ?? ''}`} data-testid="brand-mark">
        <img
          src={branding.logoSrc}
          alt={`${name} logo`}
          data-testid="brand-logo"
          className="h-7 max-h-7 w-auto max-w-[160px] object-contain"
        />
        <span className="truncate text-sm font-semibold tracking-tight">{name}</span>
      </span>
    );
  }

  return (
    <span
      className={`truncate text-base font-semibold tracking-tight ${className ?? ''}`}
      data-testid="brand-mark"
    >
      {name}
    </span>
  );
}
