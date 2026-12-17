'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

const nav = [
  { href: '/', label: 'Dashboard' },
  { href: '/employees', label: 'Employees' },
  { href: '/payroll', label: 'Payroll' },
  { href: '/attendance', label: 'Attendance' },
  { href: '/setup', label: 'Setup' },
];

export function Sidebar() {
  const pathname = usePathname();
  return (
    <aside className="hidden md:flex md:w-56 flex-col border-r border-[var(--border)] bg-[var(--surface)]">
      <div className="px-5 py-4 text-base font-semibold tracking-tight">HRMS</div>
      <nav className="flex-1 px-2 py-2" aria-label="Primary">
        {nav.map((item) => {
          const active = item.href === '/' ? pathname === '/' : pathname?.startsWith(item.href);
          return (
            <Link
              key={item.href}
              href={item.href}
              className={`block rounded-md px-3 py-2 text-sm font-medium focus-visible:outline-2 focus-visible:outline-[var(--accent)] ${active ? 'bg-[var(--background)] text-[var(--accent)]' : 'text-[var(--text)] hover:bg-[var(--background)]'}`}
            >
              {item.label}
            </Link>
          );
        })}
      </nav>
    </aside>
  );
}