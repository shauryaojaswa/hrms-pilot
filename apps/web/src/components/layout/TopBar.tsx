'use client';
import { useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { clearDevContext, AUTH_MODE } from '@/lib/api';
import { useDevContext } from '@/hooks/useDevContext';
import { logout } from '@/lib/session.client';
import { MonthPicker } from '@/components/ui/MonthPicker';
import { groupedNav, isActive } from './nav';
import { BrandMark } from './BrandMark';
import { useBranding } from './BrandingContext';

export interface TopBarProps {
  userName?: string;
  period?: string;
  onPeriodChange?: (value: string) => void;
}

export function TopBar({ userName = 'User', period, onPeriodChange }: TopBarProps) {
  const router = useRouter();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const { home, groups } = groupedNav(useDevContext()?.roles);
  // The tenant's own name - not the uuid in dev, not the literal "Tenant".
  const branding = useBranding();

  const signOut = async () => {
    if (AUTH_MODE === 'jwt') {
      // The session lives on the server: signing out revokes it there, and
      // the API clears the cookie.
      try {
        await logout();
      } catch {
        /* the browser is leaving either way */
      }
    } else {
      clearDevContext();
    }
    router.push('/login');
  };

  return (
    <header className="sticky top-0 z-30 border-b border-[var(--border)] bg-[var(--surface)]/95 backdrop-blur">
      <div className="flex items-center gap-3 px-4 py-3">
        <button
          type="button"
          className="md:hidden rounded-md p-2 hover:bg-[var(--background)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          aria-label="Open menu"
          aria-expanded={open}
          aria-controls="mobile-nav"
          onClick={() => setOpen((v) => !v)}
        >
          ☰
        </button>
        <div className="md:hidden">
          <BrandMark className="text-sm" />
        </div>
        <div className="hidden sm:block text-sm font-medium">{branding.tenantName}</div>
        <div className="spacer" />
        {period !== undefined && onPeriodChange && (
          // The native month input has an intrinsic width that does not fit a
          // 375 px bar; on a phone it lives in the menu instead.
          <div className="hidden sm:block">
            <MonthPicker value={period} onChange={onPeriodChange} ariaLabel="Period selector" />
          </div>
        )}
        <div className="text-xs text-[var(--muted)] hidden sm:block" title={userName}>
          {userName}
        </div>
        <button
          type="button"
          onClick={signOut}
          className="text-xs text-[var(--muted)] hover:text-[var(--text)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
        >
          Sign out
        </button>
      </div>
      {open && (
        <nav id="mobile-nav" className="md:hidden border-t border-[var(--border)] px-2 py-2 max-h-[70vh] overflow-y-auto" aria-label="Mobile">
          {period !== undefined && onPeriodChange && (
            <div className="px-3 py-2">
              <MonthPicker label="Payroll period" value={period} onChange={onPeriodChange} />
            </div>
          )}
          {home.map((item) => (
            <Link key={item.href} href={item.href} onClick={() => setOpen(false)}
              aria-current={isActive(item.href, pathname) ? 'page' : undefined}
              className={`block rounded-md px-3 py-2 text-sm ${isActive(item.href, pathname) ? 'bg-[var(--background)] text-[var(--accent)]' : 'text-[var(--text)]'}`}>
              {item.label}
            </Link>
          ))}
          {groups.map((group) => (
            <div key={group.name} className="mt-2">
              <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--muted)]">{group.name}</div>
              {group.items.map((item) => (
                <Link key={item.href} href={item.href} onClick={() => setOpen(false)}
                  aria-current={isActive(item.href, pathname) ? 'page' : undefined}
                  className={`block rounded-md px-3 py-2 text-sm ${isActive(item.href, pathname) ? 'bg-[var(--background)] text-[var(--accent)]' : 'text-[var(--text)]'}`}>
                  {item.label}
                </Link>
              ))}
            </div>
          ))}
        </nav>
      )}
    </header>
  );
}
