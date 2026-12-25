'use client';

/**
 * The tenant's mark: the logo and the tenant's name.
 *
 * This is the ONE place the logo is drawn. The sidebar, the top bar and the
 * employee shell all render it, and they are all the shell - so the
 * administrator and the employee see the same mark, because it is the same
 * company.
 *
 * Without a logo the mark is a small platform logomark (a rupee on a ledger
 * tile - ours, drawn here, never copied) beside the tenant's name. A payroll
 * screen with a broken image in the corner is worse than one without a logo
 * at all, and a text-only wordmark was the whole of the product's identity.
 */
import { useBranding } from './BrandingContext';

export interface BrandMarkProps {
  className?: string;
  /** Hide the tenant's name (an icon rail has no room for it). */
  showName?: boolean;
}

function Logomark() {
  return (
    <svg viewBox="0 0 24 24" className="h-7 w-7 shrink-0" aria-hidden="true" focusable="false">
      <rect x="1" y="1" width="22" height="22" rx="6" fill="var(--accent)" />
      <path
        d="M7.5 7h9M7.5 10.5h9M15.5 7c0 2.4-1.9 3.9-4.4 3.9H8.2l6 6.1"
        fill="none"
        stroke="#ffffff"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function BrandMark({ className, showName = true }: BrandMarkProps) {
  const branding = useBranding();
  const name = branding.tenantName || 'hrlance';

  if (branding.logoSrc) {
    return (
      <span className={`flex min-w-0 items-center gap-2 ${className ?? ''}`} data-testid="brand-mark">
        <img
          src={branding.logoSrc}
          alt={`${name} logo`}
          data-testid="brand-logo"
          width={160}
          height={28}
          className="h-7 max-h-7 w-auto max-w-[160px] shrink-0 object-contain"
        />
        {showName ? <span className="min-w-0 truncate text-sm font-semibold tracking-tight">{name}</span> : null}
      </span>
    );
  }

  return (
    <span className={`flex min-w-0 items-center gap-2 ${className ?? ''}`} data-testid="brand-mark">
      <span className="shrink-0">
        <Logomark />
      </span>
      {showName ? (
        <span className="min-w-0 truncate text-base font-semibold tracking-tight" data-testid="brand-name">
          {name}
        </span>
      ) : (
        <span className="sr-only">{name}</span>
      )}
    </span>
  );
}
