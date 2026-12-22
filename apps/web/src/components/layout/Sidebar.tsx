'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { groupedNav, isActive, type NavItem } from './nav';
import { NAV_ICONS } from './nav-icons';
import { BrandMark } from './BrandMark';
import { useSession } from './SessionContext';

/**
 * The administrator navigation.
 *
 * Three things changed from the list of plain links this used to be:
 *
 *  - it is filtered by the roles the SERVER reported. An employee who signs in
 *    no longer sees Payroll, Setup, Admin and Audit; a person whose roles
 *    could not be read sees an explanation, not sixteen links;
 *  - below 1024px it is gone entirely. At 768px the old sidebar left ~540px
 *    for a ten-column table and pushed the page 256px sideways; a tablet gets
 *    the menu in the top bar instead;
 *  - between 1024 and 1279px it is an icon rail, so a wide table keeps its
 *    width.
 */
export function Sidebar() {
  const pathname = usePathname();
  const { status, session } = useSession();
  const roles = status === 'ready' ? session.roles : null;
  const { home, groups } = groupedNav(roles);

  const link = (item: NavItem) => {
    const active = isActive(item.href, pathname);
    const Icon = NAV_ICONS[item.icon];
    return (
      <Link
        key={item.href}
        href={item.href}
        title={item.label}
        aria-current={active ? 'page' : undefined}
        className={`flex items-center gap-2 rounded-md border-l-2 px-3 py-2 text-sm font-medium focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${
          active
            ? 'border-[var(--accent)] bg-[var(--background)] text-[var(--accent)]'
            : 'border-transparent text-[var(--text)] hover:bg-[var(--background)]'
        }`}
      >
        <Icon aria-hidden className="h-5 w-5 shrink-0" strokeWidth={1.75} />
        <span className="hidden truncate xl:inline">{item.label}</span>
      </Link>
    );
  };

  return (
    <aside className="hidden w-16 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--surface)] lg:flex xl:w-56">
      <div className="px-3 py-4">
        <BrandMark showName={false} className="xl:hidden" />
        <BrandMark className="hidden xl:flex" />
      </div>
      <nav className="flex-1 overflow-y-auto px-2 py-2" aria-label="Primary">
        {status === 'ready' && roles && roles.length > 0 ? null : (
          <p className="px-3 pb-2 text-xs text-[var(--muted)]">
            {status === 'loading'
              ? 'Loading your roles.'
              : 'Your roles could not be read, so no administrator links are shown. Reload, or ask an administrator.'}
          </p>
        )}
        {home.map(link)}
        {groups.map((group) => (
          <div key={group.name} className="mt-3">
            <div className="hidden px-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--muted)] xl:block">
              {group.name}
            </div>
            {group.items.map(link)}
          </div>
        ))}
      </nav>
    </aside>
  );
}
