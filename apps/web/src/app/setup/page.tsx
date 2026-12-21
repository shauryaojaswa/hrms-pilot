'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { PageHeader } from '@/components/ui/PageHeader';
import { Skeleton } from '@/components/ui/Skeleton';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { api, type ListResponse } from '@/lib/api';
import { currentMonth, periodForMonth } from '@/app/attendance/_components/data';
import { errorMessage, listRef, type LegalEntity } from './_components/reference';

type CheckStatus = 'loading' | 'done' | 'pending' | 'unknown';

interface CheckState {
  status: CheckStatus;
  count?: number;
  detail?: string;
}

interface ChecklistItem {
  key: string;
  label: string;
  href: string;
  description: string;
}

const ITEMS: ChecklistItem[] = [
  { key: 'entities', label: 'Legal entity', href: '/setup/entities', description: 'The statutory employer: name, GSTIN, PAN, PF and ESI codes.' },
  { key: 'locations', label: 'Work locations', href: '/setup/locations', description: 'Offices and plants. The state code drives PT and LWF.' },
  { key: 'departments', label: 'Departments', href: '/setup/departments', description: 'The org tree attached to employee records.' },
  { key: 'designations', label: 'Designations', href: '/setup/designations', description: 'Job titles, with supervisory / managerial flags used by LWF.' },
  { key: 'shifts', label: 'Shifts', href: '/setup/shifts', description: 'Start and end times, break, half/full day minutes, OT and weekly offs.' },
  { key: 'employees', label: 'Employees', href: '/employees', description: 'Everyone on payroll, with their statutory flags.' },
  { key: 'salary', label: 'Salary structures', href: '/employees', description: 'At least one employee needs a salary version before payroll can run.' },
  { key: 'attendance', label: 'Attendance', href: '/attendance', description: 'This month’s sheet needs rows before the period can be locked.' },
  { key: 'branding', label: 'Company logo', href: '/setup/branding', description: 'The logo on every screen of this tenant — the administrator’s and the employee’s.' },
];

function badgeFor(state: CheckState | undefined) {
  const status = state?.status ?? 'loading';
  if (status === 'done') return <StatusBadge status="DONE" label="Done" tone="success" />;
  if (status === 'pending') return <StatusBadge status="PENDING" label="Not set up" tone="warning" />;
  // Unknown means the probe FAILED - it is not a neutral state.
  if (status === 'unknown') return <StatusBadge status="UNKNOWN" label="Unknown" tone="danger" />;
  return <StatusBadge status="CHECKING" label="Checking…" />;
}

export default function SetupPage() {
  const [states, setStates] = useState<Record<string, CheckState>>({});
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    async function run(): Promise<void> {
      setLoading(true);
      const probes: Array<[string, () => Promise<CheckState>]> = [
        ['entities', async () => countOf(await listRef<LegalEntity>('/v1/legal-entities'))],
        ['locations', async () => countOf(await listRef('/v1/work-locations'))],
        ['departments', async () => countOf(await listRef('/v1/departments'))],
        ['designations', async () => countOf(await listRef('/v1/designations'))],
        ['shifts', async () => countOf(await listRef('/v1/shifts'))],
      ];

      // One employees request shared by the employee, salary and attendance probes.
      const firstEmployee = api
        .get<ListResponse<{ id: string }>>('/v1/employees?pageSize=1')
        .then((response) => ({ total: response.total ?? response.items?.length ?? 0, first: response.items?.[0] ?? null }))
        .catch(() => null);

      probes.push(['employees', async () => {
        const employees = await firstEmployee;
        if (!employees) throw new Error('Employees could not be loaded');
        return { status: employees.total > 0 ? 'done' : 'pending', count: employees.total };
      }]);

      probes.push(['salary', async () => {
        const employees = await firstEmployee;
        if (!employees) throw new Error('Employees could not be loaded');
        if (!employees.first) return { status: 'pending', detail: 'No employees yet' };
        const versions = await api.get<unknown>(`/v1/employees/${employees.first.id}/salary-versions`);
        const list = Array.isArray(versions) ? versions : ((versions as { items?: unknown[] } | null)?.items ?? []);
        return list.length > 0
          ? { status: 'done', count: list.length }
          : { status: 'pending', detail: 'The first employee has no salary version' };
      }]);

      probes.push(['attendance', async () => {
        const employees = await firstEmployee;
        if (!employees) throw new Error('Employees could not be loaded');
        if (!employees.first) return { status: 'pending', detail: 'No employees yet' };
        const period = periodForMonth(currentMonth());
        const query = new URLSearchParams({
          employeeId: employees.first.id,
          periodStart: period.start,
          periodEnd: period.end,
        });
        const sheet = await api.get<{ days?: unknown[] }>(`/v1/attendance/sheet?${query.toString()}`);
        const days = Array.isArray(sheet.days) ? sheet.days.length : 0;
        return days > 0
          ? { status: 'done', count: days }
          : { status: 'pending', detail: 'No rows this month' };
      }]);

      probes.push(['branding', async () => {
        const branding = await api.get<{ logo?: unknown }>('/v1/branding');
        return branding?.logo
          ? { status: 'done', count: 1 }
          : { status: 'pending', detail: 'No logo yet' };
      }]);

      await Promise.all(
        probes.map(async ([key, probe]) => {
          try {
            const state = await probe();
            if (!cancelled) setStates((previous) => ({ ...previous, [key]: state }));
          } catch (reason: unknown) {
            if (!cancelled) {
              setStates((previous) => ({
                ...previous,
                [key]: { status: 'unknown', detail: errorMessage(reason) },
              }));
            }
          }
        }),
      );

      if (!cancelled) setLoading(false);
    }

    void run();
    return () => {
      cancelled = true;
    };
  }, []);

  const done = ITEMS.filter((item) => states[item.key]?.status === 'done').length;

  return (
    <div>
      <PageHeader
        className="mb-4"
        title="Setup"
        subtitle={`The reference data payroll needs. ${loading ? 'Checking…' : `${done} of ${ITEMS.length} complete.`}`}
        actions={
          <div className="flex items-center gap-2 text-sm">
            <div
              role="progressbar"
              aria-label="Setup progress"
              aria-valuemin={0}
              aria-valuemax={ITEMS.length}
              aria-valuenow={done}
              className="h-2 w-40 overflow-hidden rounded-full bg-[var(--border)]"
            >
              <div
                className="h-full rounded-full bg-[var(--success)] transition-all"
                style={{ width: `${ITEMS.length === 0 ? 0 : (done / ITEMS.length) * 100}%` }}
              />
            </div>
            <span className="tabular-nums text-[var(--muted)]">{done}/{ITEMS.length}</span>
          </div>
        }
      />

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {ITEMS.map((item) => {
          const state = states[item.key];
          return (
            <Link
              key={item.key}
              href={item.href}
              className="card group flex flex-col gap-2 p-5 transition hover:border-[var(--accent)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
            >
              <div className="flex items-start justify-between gap-2">
                <span className="text-sm font-semibold">{item.label}</span>
                {loading && !state ? <StatusBadge status="CHECKING" label="Checking…" /> : badgeFor(state)}
              </div>
              <p className="text-xs text-[var(--muted)]">{item.description}</p>
              <div className="mt-auto flex items-center justify-between pt-2 text-xs text-[var(--muted)]">
                <span>
                  {state?.count !== undefined
                    ? `${state.count} record${state.count === 1 ? '' : 's'}`
                    : state?.detail ?? ''}
                </span>
                {/* No opacity here: a translucent accent text on the card
                    background drops under the 4.5:1 AA floor (axe reported it
                    on 8 cards). The hover cue is the underline instead. */}
                <span className="text-[var(--accent)] transition group-hover:underline">Open →</span>
              </div>
            </Link>
          );
        })}
      </div>

      {loading ? (
        <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 3 }, (_, index) => <Skeleton key={index} className="h-24 w-full" />)}
        </div>
      ) : null}
    </div>
  );
}

function countOf(list: unknown[]): CheckState {
  return { status: list.length > 0 ? 'done' : 'pending', count: list.length };
}
