'use client';
import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { MoreHorizontal } from 'lucide-react';
import { employeeNav, isActive } from './nav';
import { NAV_ICONS } from './nav-icons';
import { BrandMark } from './BrandMark';
import { UserMenu } from './UserMenu';

/**
 * The employee shell: a calm pocket app, not an administrator console.
 *
 * An employee signing in used to land inside the full administrator chrome -
 * sixteen links to payroll, setup, admin and audit - with their own page as
 * one item in it. This shell has no administrator link at all, ever: the
 * employee's destinations on a rail (desktop) or a bottom tab bar (phone),
 * and the company's mark at the top.
 *
 * The phone tabs are Home, Payslips, Leave, Attendance and More; anything that
 * is not a tab lives under More. Every target is at least 44px tall, because
 * this is the shell a person uses on a phone with one thumb.
 */
export function EmployeeShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { tabs, more } = employeeNav();
  const [moreOpen, setMoreOpen] = useState(false);

  const link = (item: (typeof tabs)[number], vertical: boolean) => {
    const active = isActive(item.href, pathname);
    const Icon = NAV_ICONS[item.icon];
    return (
      <Link
        key={item.href}
        href={item.href}
        aria-current={active ? 'page' : undefined}
        onClick={() => setMoreOpen(false)}
        className={`flex min-h-[44px] items-center gap-2 rounded-md border-l-2 px-3 py-2 text-sm font-medium focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${
          vertical ? 'flex-1 flex-col justify-center gap-1 border-l-0 border-t-2 px-1 text-xs' : ''
        } ${
          active
            ? 'border-[var(--accent)] text-[var(--accent)]'
            : 'border-transparent text-[var(--text)] hover:bg-[var(--background)]'
        }`}
      >
        <Icon aria-hidden className="h-5 w-5 shrink-0" strokeWidth={1.75} />
        <span className={vertical ? '' : 'truncate'}>{item.label}</span>
      </Link>
    );
  };

  return (
    <div className="employee-shell flex min-h-screen flex-col">
      {/* The first focusable element: the tab bar must not come before the
          page content for a keyboard user. */}
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded-lg focus:bg-[var(--surface)] focus:px-3 focus:py-2 focus:text-sm focus:shadow-lg focus:outline-2 focus:outline-[var(--accent)]"
      >
        Skip to content
      </a>
      <header className="sticky top-0 z-30 border-b border-[var(--border)] bg-[var(--surface)]/95 backdrop-blur">
        <div className="flex items-center gap-3 px-4 py-3">
          <BrandMark />
          <div className="spacer" />
          <UserMenu />
        </div>
      </header>
      <div className="flex flex-1">
        <nav
          aria-label="Employee"
          className="hidden w-16 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--surface)] md:flex lg:w-56"
        >
          <div className="flex-1 overflow-y-auto px-2 py-2">
            {tabs.map((item) => link(item, false))}
            {more.map((item) => link(item, false))}
          </div>
        </nav>
        <main id="main" className="min-w-0 flex-1 p-4 pb-24 md:p-6 md:pb-6">
          {children}
        </main>
      </div>
      <nav
        aria-label="Employee"
        className="fixed inset-x-0 bottom-0 z-30 flex border-t border-[var(--border)] bg-[var(--surface)] md:hidden"
      >
        {tabs.map((item) => link(item, true))}
        {more.length > 0 ? (
          <button
            type="button"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((value) => !value)}
            className="flex min-h-[44px] flex-1 flex-col items-center justify-center gap-1 px-1 text-xs text-[var(--text)]"
          >
            <MoreHorizontal aria-hidden className="h-5 w-5" strokeWidth={1.75} />
            More
          </button>
        ) : null}
      </nav>
      {moreOpen && more.length > 0 ? (
        <div className="fixed inset-x-0 bottom-[56px] z-40 border-t border-[var(--border)] bg-[var(--surface)] p-2 shadow-lg md:hidden">
          {more.map((item) => link(item, false))}
        </div>
      ) : null}
    </div>
  );
}
