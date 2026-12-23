'use client';
import { useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Menu, X } from 'lucide-react';
import { MonthPicker } from '@/components/ui/MonthPicker';
import { adminNav, isActive } from './nav';
import { NAV_ICONS } from './nav-icons';
import { BrandMark } from './BrandMark';
import { CompanySwitcher } from './CompanySwitcher';
import { UserMenu } from './UserMenu';
import { useSession } from './SessionContext';

export interface TopBarProps {
  period?: string;
  onPeriodChange?: (value: string) => void;
}

/**
 * The administrator top bar: ONE period control, the account, and - below
 * 1024px, where the sidebar is gone - the menu.
 *
 * The tenant's name used to appear here as well as in the sidebar. It does
 * not any more: the brand lives in the sidebar (or, on a narrow screen, in
 * this bar's own mark), and a name shown twice is a name that reads as two
 * different things.
 */
export function TopBar({ period, onPeriodChange }: TopBarProps) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const { status, session } = useSession();
  const { home, groups } = adminNav();
  const known = status === 'ready' && Array.isArray(session.roles) && session.roles.length > 0;
  const permitted = (item: { roles?: string[] }) =>
    known && (!item.roles || item.roles.some((role) => (session.roles ?? []).includes(role)));

  return (
    <header className="sticky top-0 z-30 border-b border-[var(--border)] bg-[var(--surface)]/95 backdrop-blur">
      <div className="flex items-center gap-3 px-4 py-3">
        <button
          type="button"
          className="rounded-md p-2 hover:bg-[var(--background)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] lg:hidden"
          aria-label={open ? 'Close menu' : 'Open menu'}
          aria-expanded={open}
          aria-controls="mobile-nav"
          onClick={() => setOpen((value) => !value)}
        >
          {open ? <X aria-hidden className="h-5 w-5" strokeWidth={1.75} /> : <Menu aria-hidden className="h-5 w-5" strokeWidth={1.75} />}
        </button>
        <div className="min-w-0 flex-1 lg:hidden">
          <BrandMark className="text-sm" />
        </div>
        <div className="spacer" />
        {/* The company this person is in, when there is more than one to be
            in. It draws nothing at all for a single company: the brand mark
            already says which company this is. */}
        <CompanySwitcher />
        {period !== undefined && onPeriodChange && (
          // The native month input has an intrinsic width that does not fit a
          // 375px bar; on a phone it lives in the menu instead.
          <div className="hidden sm:block">
            <MonthPicker value={period} onChange={onPeriodChange} ariaLabel="Period selector" />
          </div>
        )}
        <UserMenu />
      </div>
      {open && (
        <nav
          id="mobile-nav"
          className="max-h-[70vh] overflow-y-auto border-t border-[var(--border)] px-2 py-2 lg:hidden"
          aria-label="Menu"
        >
          {period !== undefined && onPeriodChange && (
            <div className="px-3 py-2 sm:hidden">
              <MonthPicker label="Payroll period" value={period} onChange={onPeriodChange} />
            </div>
          )}
          {[...home, ...groups.flatMap((group) => group.items)].map((item) => {
            const Icon = NAV_ICONS[item.icon];
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setOpen(false)}
                aria-current={isActive(item.href, pathname) ? 'page' : undefined}
                // Hidden, not unmounted - see the note on adminNav().
                hidden={!permitted(item)}
                className={`flex items-center gap-2 rounded-md px-3 py-2 text-sm ${
                  isActive(item.href, pathname) ? 'bg-[var(--background)] text-[var(--accent)]' : 'text-[var(--text)]'
                }`}
              >
                <Icon aria-hidden className="h-5 w-5 shrink-0" strokeWidth={1.75} />
                {item.label}
              </Link>
            );
          })}
        </nav>
      )}
    </header>
  );
}
