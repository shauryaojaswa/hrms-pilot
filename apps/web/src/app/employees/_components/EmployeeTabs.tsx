'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

export const EMPLOYEE_TABS = [
  { label: 'Overview', suffix: '' },
  { label: 'Salary', suffix: '/salary' },
  { label: 'Offer Letter', suffix: '/offer-letter' },
  { label: 'Documents', suffix: '/documents' },
] as const;

export function EmployeeTabs({ employeeId }: { employeeId: string }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Employee sections" className="border-b border-[var(--border)]">
      <ul className="flex flex-wrap gap-1">
        {EMPLOYEE_TABS.map((tab) => {
          const href = `/employees/${employeeId}${tab.suffix}`;
          const active = pathname === href;
          return (
            <li key={tab.label}>
              <Link
                href={href}
                aria-current={active ? 'page' : undefined}
                className={`inline-flex min-h-[44px] items-center border-b-2 px-3 py-2 text-sm font-medium transition ${
                  active
                    ? 'border-[var(--accent)] text-[var(--accent)]'
                    : 'border-transparent text-[var(--muted)] hover:text-[var(--text)]'
                }`}
              >
                {tab.label}
              </Link>
            </li>
          );
        })}
      </ul>
      <p className="sr-only">
        Tabs shown only for sections that exist in this product (Overview, Salary, Offer Letter, Documents).
      </p>
    </nav>
  );
}
