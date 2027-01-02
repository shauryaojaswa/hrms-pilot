'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  ArrowRight,
  Building2,
  CalendarDays,
  FileSpreadsheet,
  FileText,
  ShieldCheck,
  Users,
  Wallet,
} from 'lucide-react';
import { PageHeader } from '@/components/ui/PageHeader';
import { Card } from '@/components/ui/Card';
import { useSession } from '@/components/layout/SessionContext';
import { useBranding } from '@/components/layout/BrandingContext';
import { roleLabel } from '@/components/layout/nav';
import { fetchTenants } from '@/lib/session.client';
import {
  CLIENT_PRESET_DESCRIPTIONS,
  CLIENT_PRESET_LABELS,
  presetForRoles,
} from '@/lib/client-presets';

interface QuickLink {
  href: string;
  title: string;
  body: string;
  icon: typeof Users;
  roles: string[];
}

const QUICK_LINKS: readonly QuickLink[] = [
  {
    href: '/employees',
    title: 'Employees',
    body: 'View employee profiles, statutory details and salary structures.',
    icon: Users,
    roles: ['hr.view', 'hr.write'],
  },
  {
    href: '/employees/import',
    title: 'Import employees',
    body: 'Upload an Excel onboarding sheet and add new employees in one go.',
    icon: FileSpreadsheet,
    roles: ['hr.write'],
  },
  {
    href: '/payroll',
    title: 'Payroll',
    body: 'Open payroll runs for the month, compute salaries and review payslips.',
    icon: Wallet,
    roles: ['payroll.view', 'payroll.run'],
  },
  {
    href: '/attendance',
    title: 'Attendance',
    body: 'Check daily attendance and fix missing punches before payroll.',
    icon: CalendarDays,
    roles: ['hr.view', 'hr.write'],
  },
  {
    href: '/employees/import-salary',
    title: 'Salary import',
    body: 'Update employee salary structures in bulk from an Excel file.',
    icon: FileSpreadsheet,
    roles: ['hr.write'],
  },
  {
    href: '/reports',
    title: 'Reports',
    body: 'Open employee and statutory reports and download Excel files.',
    icon: FileText,
    roles: ['hr.view', 'hr.write'],
  },
];

/**
 * MY COMPANY — the home screen for a company-scoped portal login.
 *
 * A client login sees ONE company and never the master portal. It lands here
 * after signing in and gets:
 *   1. the company's NAME (never its uuid), headcount and its permission level
 *      in plain words;
 *   2. only the shortcuts its roles allow — an HR Editor never sees a payroll
 *      card that would fail with 403; a Payroll Preparer gets payroll cards
 *      without an approval promise they do not hold;
 *   3. an honest explanation of their access instead of a page full of
 *      forbidden-data error banners.
 *
 * Security stays in the API on every endpoint; this page never fetches data a
 * role cannot read in the first place.
 */
export default function MyCompanyHomePage() {
  const { status, session } = useSession();
  const branding = useBranding();
  const [companyName, setCompanyName] = useState<string | null>(null);
  const [isOperator, setIsOperator] = useState(false);
  const [headcount, setHeadcount] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchTenants()
      .then((body) => {
        if (cancelled || !body) return;
        setIsOperator(body.operator === true);
        const current =
          (body.tenants ?? []).find((t) => t.tenantId === body.current) ?? (body.tenants ?? [])[0];
        if (current?.tenantName) setCompanyName(current.tenantName);
        if (
          body.operator !== true &&
          current &&
          typeof current.headcount === 'number' &&
          Number.isFinite(current.headcount)
        ) {
          setHeadcount(current.headcount);
        }
      })
      .catch(() => {
        // Branding below still names the company; cards never fail over this.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const name = companyName ?? branding.tenantName ?? 'Your company';
  const roles = status === 'ready' ? session.roles : [];
  const preset = presetForRoles(roles);
  const accessTitle = preset
    ? CLIENT_PRESET_LABELS[preset]
    : 'Company access';
  const accessBody = preset
    ? CLIENT_PRESET_DESCRIPTIONS[preset]
    : 'Your account can open the sections below. The server checks permission on every action.';
  const links = QUICK_LINKS.filter((l) => l.roles.some((r) => roles.includes(r)));

  return (
    <div className="space-y-6">
      <PageHeader
        title="My Company"
        subtitle={name}
      />

      {isOperator ? (
        <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm">
          <span className="text-[var(--muted)]">
            You are signed in as a platform operator. For all companies,{' '}
          </span>
          <Link href="/companies" className="font-medium text-[var(--accent)] hover:underline">
            open Manage companies
          </Link>
          <span className="text-[var(--muted)]"> or go to the </span>
          <Link href="/" className="font-medium text-[var(--accent)] hover:underline">
            main dashboard
          </Link>
          <span className="text-[var(--muted)]">.</span>
        </div>
      ) : null}

      <section aria-label="Company at a glance" className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Card title="Company" subtitle="The company this login belongs to">
          <p className="flex items-center gap-2 text-base font-semibold text-[var(--text)]">
            <Building2 aria-hidden className="h-5 w-5 shrink-0 text-[var(--accent)]" />
            <span className="break-words">{name}</span>
          </p>
          <p className="mt-2 text-xs text-[var(--muted)]">
            {headcount !== null && !isOperator
              ? `${headcount.toLocaleString('en-IN')} ${headcount === 1 ? 'employee' : 'employees'} on record`
              : 'Locked to this one company only'}
          </p>
        </Card>

        <Card title="Your access level" subtitle="What this login can do">
          <p className="flex items-center gap-2 text-base font-semibold text-[var(--text)]">
            <ShieldCheck aria-hidden className="h-5 w-5 shrink-0 text-[var(--accent)]" />
            {accessTitle}
          </p>
          <p className="mt-2 text-xs text-[var(--muted)]">{accessBody}</p>
        </Card>

        <Card title="Permissions" subtitle="Granted by your company">
          <ul className="flex flex-wrap gap-1.5" aria-label="Granted permissions">
            {roles.length > 0 ? (
              roles.map((role) => (
                <li
                  key={role}
                  className="rounded-full border border-[var(--border)] bg-[var(--background)] px-2.5 py-1 text-xs text-[var(--text)]"
                >
                  {roleLabel(role)}
                </li>
              ))
            ) : (
              <li className="text-xs text-[var(--muted)]">
                {status === 'loading' ? 'Loading your permissions…' : 'Permissions are checked by the server'}
              </li>
            )}
          </ul>
        </Card>
      </section>

      <section aria-labelledby="my-company-shortcuts" className="space-y-3">
        <h2 id="my-company-shortcuts" className="text-base font-semibold text-[var(--text)]">
          What would you like to do?
        </h2>
        {links.length > 0 ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {links.map((item) => {
              const Icon = item.icon;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className="group card flex flex-col justify-between p-4 transition-colors hover:border-[var(--accent)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                >
                  <div>
                    <div className="flex items-center gap-2.5">
                      <span
                        aria-hidden
                        className="flex h-9 w-9 items-center justify-center rounded-lg bg-[var(--background)] text-[var(--accent)]"
                      >
                        <Icon className="h-5 w-5" strokeWidth={1.75} />
                      </span>
                      <h3 className="text-sm font-semibold text-[var(--text)]">{item.title}</h3>
                    </div>
                    <p className="mt-2.5 text-xs leading-relaxed text-[var(--muted)]">{item.body}</p>
                  </div>
                  <span className="mt-4 inline-flex items-center gap-1 text-xs font-medium text-[var(--accent)]">
                    Open {item.title}
                    <ArrowRight aria-hidden className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
                  </span>
                </Link>
              );
            })}
          </div>
        ) : (
          <p className="rounded-lg border border-dashed border-[var(--border)] bg-[var(--surface)] px-4 py-6 text-sm text-[var(--muted)]">
            {status === 'loading'
              ? 'Checking which sections your account can open…'
              : 'No company sections are assigned to this login yet. Ask your administrator to review its permissions.'}
          </p>
        )}
      </section>
    </div>
  );
}
