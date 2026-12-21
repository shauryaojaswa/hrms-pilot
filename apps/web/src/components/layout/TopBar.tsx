'use client';
import { useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { clearDevContext, AUTH_MODE, getDevContext } from '@/lib/api';
import { logout } from '@/lib/session.client';
import { visibleNav, isActive } from './nav';
import { BrandMark } from './BrandMark';

export interface TopBarProps {
  tenantName?: string;
  userName?: string;
  period?: string;
  onPeriodChange?: (value: string) => void;
}

export function TopBar({ tenantName = 'Tenant', userName = 'User', period, onPeriodChange }: TopBarProps) {
  const router = useRouter();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const items = visibleNav(getDevContext()?.roles);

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
          className="md:hidden rounded-md p-2 hover:bg-[var(--background)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          aria-label="Open menu"
          onClick={() => setOpen((v) => !v)}
        >
          ☰
        </button>
        <div className="md:hidden">
          <BrandMark className="text-sm" />
        </div>
        <div className="hidden sm:block text-sm font-medium">{tenantName}</div>
        <div className="spacer" />
        {period !== undefined && onPeriodChange && (
          <select
            value={period}
            onChange={(e) => onPeriodChange(e.target.value)}
            className="input w-auto text-xs"
            aria-label="Period selector"
          >
            {periodOptions().map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        )}
        <div className="text-xs text-[var(--muted)] hidden sm:block">{userName}</div>
        <button
          onClick={signOut}
          className="text-xs text-[var(--muted)] hover:text-[var(--text)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
        >
          Sign out
        </button>
      </div>
      {open && (
        <nav className="md:hidden border-t border-[var(--border)] px-2 py-2 max-h-[70vh] overflow-y-auto" aria-label="Mobile">
          {items.map((item) => (
            <Link key={item.href} href={item.href} onClick={() => setOpen(false)}
              aria-current={isActive(item.href, pathname) ? 'page' : undefined}
              className={`block rounded-md px-3 py-2 text-sm ${isActive(item.href, pathname) ? 'text-[var(--accent)]' : 'text-[var(--text)]'}`}>
              {item.label}
            </Link>
          ))}
        </nav>
      )}
    </header>
  );
}

function periodOptions(): string[] {
  const now = new Date();
  const opts: string[] = [];
  for (let i = -2; i <= 2; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() + i, 1);
    opts.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }
  return opts;
}