'use client';

/**
 * The tenant's branding, in the browser.
 *
 * ONE provider, and both ends inherit it: the admin interface and the
 * employee interface are the same shell (AppShell), so a logo loaded here is
 * the logo the administrator sees AND the logo the employee sees on their own
 * payslip. There is no second place to wire it up, so there is no second
 * place where it can be forgotten.
 *
 * The bytes come from the API as a BLOB, not as a data URI: the API is the
 * only authority on what the tenant's logo is, the fetch carries the session
 * (or the dev headers) the same way every other request does, and a logo
 * that is 200 KB of base64 in every JSON response is a logo that is paid for
 * on every page.
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { api } from '@/lib/api';
import { isPublicPath } from '@/lib/public-paths';

export interface BrandingLogo {
  contentType: string;
  sha256: string;
  sizeBytes: number;
  width: number;
  height: number;
  fileName: string;
}

export interface Branding {
  /** The tenant's own name - the mark's fallback when there is no logo. */
  tenantName: string;
  logo: BrandingLogo | null;
  /** The logo as an object URL, ready for an <img src>. */
  logoSrc: string | null;
}

/** What the shell shows when the tenant has no branding (or it cannot be read). */
export const DEFAULT_BRANDING: Branding = {
  tenantName: 'hrlance',
  logo: null,
  logoSrc: null,
};

export const BrandingContext = createContext<Branding>(DEFAULT_BRANDING);

/** The tenant's branding, from wherever the shell gets it. */
export function useBranding(): Branding {
  return useContext(BrandingContext);
}

/**
 * The branding, loaded from the API.
 *
 * A failure is not an error the user has to see: the shell falls back to the
 * platform's name, exactly as it did before there was a logo at all. A logo
 * that cannot be loaded must not take the payroll screens with it.
 */
export function useBrandingData(): Branding {
  const [branding, setBranding] = useState<Branding>(DEFAULT_BRANDING);
  const pathname = usePathname();

  useEffect(() => {
    // A public page has no tenant to brand: a signed-out reader on /login gets
    // a 401 here, and that 401 used to trigger a redirect back to /login - a
    // loop. There is nothing to show and nothing to ask for, so ask for
    // nothing.
    // `/companies` is also readable by a new operator who has no company yet:
    // a tenant branding fetch there would 401 and bounce them to /login.
    if (isPublicPath(pathname)) return;
    if (pathname === '/companies') return;
    let cancelled = false;
    let objectUrl: string | null = null;

    const load = async (): Promise<void> => {
      try {
        const meta = await api.get<{ tenantName?: string; logo?: BrandingLogo | null }>('/v1/branding');
        if (cancelled) return;
        let logoSrc: string | null = null;
        if (meta?.logo) {
          try {
            const { blob } = await api.download('/v1/branding/logo');
            if (cancelled) return;
            objectUrl = URL.createObjectURL(blob);
            logoSrc = objectUrl;
          } catch {
            /* the logo stays absent; the tenant's name is shown instead */
          }
        }
        if (cancelled) return;
        setBranding({
          tenantName: meta?.tenantName || 'hrlance',
          logo: meta?.logo ?? null,
          logoSrc,
        });
      } catch {
        /* no branding: the platform's name is shown instead */
      }
    };

    void load();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
    // The path matters: a public page must not fetch at all, and navigating
    // from a public page to a protected one must fetch then.
  }, [pathname]);

  return branding;
}

/**
 * The provider for the shell.
 *
 * The branding may be handed in (the shell renders it before the API has
 * answered, and a test renders it with a known value); when it is not, it is
 * loaded.
 */
export function BrandingProvider({
  children,
  branding,
}: {
  children: ReactNode;
  branding?: Branding;
}) {
  const loaded = useBrandingData();
  return (
    <BrandingContext.Provider value={branding ?? loaded}>
      {children}
    </BrandingContext.Provider>
  );
}
