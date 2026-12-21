'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useDevContext } from '@/hooks/useDevContext';
import { groupedNav, isActive } from './nav';
import { BrandMark } from './BrandMark';

export function Sidebar() {
  const pathname = usePathname();
  const { home, groups } = groupedNav(useDevContext()?.roles);
  const link = (item: { href: string; label: string }) => {
    const active = isActive(item.href, pathname);
    return (
      <Link
        key={item.href}
        href={item.href}
        aria-current={active ? 'page' : undefined}
        className={`block rounded-md px-3 py-2 text-sm font-medium focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${active ? 'bg-[var(--background)] text-[var(--accent)]' : 'text-[var(--text)] hover:bg-[var(--background)]'}`}
      >
        {item.label}
      </Link>
    );
  };
  return (
    <aside className="hidden md:flex md:w-56 flex-col border-r border-[var(--border)] bg-[var(--surface)]">
      <div className="px-5 py-4">
        <BrandMark />
      </div>
      <nav className="flex-1 px-2 py-2 overflow-y-auto" aria-label="Primary">
        {home.map(link)}
        {groups.map((group) => (
          <div key={group.name} className="mt-3">
            <div className="px-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--muted)]">
              {group.name}
            </div>
            {group.items.map(link)}
          </div>
        ))}
      </nav>
    </aside>
  );
}
