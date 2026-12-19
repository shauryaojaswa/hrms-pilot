'use client';
import { useMemo } from 'react';
import { useApi } from '@/hooks/useApi';
import { Stat } from '@/components/ui/Stat';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Skeleton, SkeletonCard } from '@/components/ui/Skeleton';
import { Button } from '@/components/ui/Button';
import { rupees, rupeesCompact, monthLabel } from '@/lib/format';
import Link from 'next/link';

interface ListResponse<T> { items: T[]; total: number; page: number; pageSize: number; }
interface Employee { id: string; fullName: string; status: string; }
interface RunSummary {
  runId: string; status: string; totalGrossPaise: string; totalNetPaise: string;
  employeeCount: number; blockers: { employeeCode: string; code: string; message: string }[];
  warnings: { employeeCode: string; code: string; message: string; scope?: string }[];
}
interface RunsResponse { items: RunSummary[]; }
interface AuditEntry { id: string; action: string; entityType: string; entityId: string; createdAt: string; actorId?: string; }

/**
 * The tenant dashboard.
 *
 * It is a client component because every number on it comes from the API with
 * the session cookie - the server cannot fetch it for a signed-in browser.
 * The entry page (/page.tsx) is a server component that renders an honest
 * static description for a reader with no JavaScript and hands this
 * component to the browser.
 */
export function DashboardClient() {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;

  const employees = useApi<ListResponse<Employee>>('/v1/employees?pageSize=1');
  const runs = useApi<RunsResponse>(`/v1/payroll/runs?year=${year}&month=${month}`);
  const audit = useApi<{ items: AuditEntry[] }>('/v1/audit?limit=8');

  const latestRun = runs.data?.items?.[0];
  const blockers = latestRun?.blockers ?? [];
  const warnings = latestRun?.warnings ?? [];

  const headcount = employees.data?.total ?? 0;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold">Dashboard</h1>
          <p className="text-xs text-[var(--muted)]">{monthLabel(year, month)}</p>
        </div>
        <div className="flex gap-2">
          <Link href="/employees"><Button variant="secondary" size="sm">Add employee</Button></Link>
          <Link href="/payroll"><Button size="sm">Run payroll</Button></Link>
        </div>
      </div>

      {/* Summary cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {employees.loading ? <SkeletonCard /> : employees.error ? <ErrorBanner message={employees.error} onRetry={employees.refetch} /> : (
          <Stat label="Headcount" value={headcount} hint="Active + draft employees" />
        )}
        {runs.loading ? <SkeletonCard /> : runs.error ? <ErrorBanner message={runs.error} onRetry={runs.refetch} /> : (
          <Stat label="This month gross" value={latestRun ? rupeesCompact(latestRun.totalGrossPaise) : '—'} hint={latestRun ? `${latestRun.employeeCount} employees` : 'No run yet'} />
        )}
        {runs.loading ? <SkeletonCard /> : runs.error ? null : (
          <Stat label="This month net" value={latestRun ? rupeesCompact(latestRun.totalNetPaise) : '—'} tone="success" />
        )}
        {runs.loading ? <SkeletonCard /> : runs.error ? null : (
          <Stat label="Pending approvals" value={latestRun && latestRun.status !== 'LOCKED' ? 1 : 0} hint={latestRun?.status ?? 'none'} tone="warning" />
        )}
      </div>

      {/* Needs attention */}
      <Card title="Needs attention" subtitle="Blockers and warnings from the latest payroll run">
        {runs.loading && <Skeleton className="h-16 w-full" />}
        {runs.error && <ErrorBanner message={runs.error} onRetry={runs.refetch} />}
        {!runs.loading && !runs.error && blockers.length === 0 && warnings.length === 0 && (
          <EmptyState title="Nothing needs attention" description="Run payroll to see blockers and warnings." />
        )}
        {(blockers.length > 0 || warnings.length > 0) && (
          <ul className="space-y-2">
            {blockers.map((b, i) => (
              <li key={`b-${i}`} className="flex items-start gap-2 text-sm">
                <Badge tone="danger">Blocker</Badge>
                <span className="font-mono text-xs">{b.employeeCode}</span>
                <span className="text-[var(--muted)]">{b.message}</span>
              </li>
            ))}
            {warnings.map((w, i) => (
              <li key={`w-${i}`} className="flex items-start gap-2 text-sm">
                <Badge tone="warning">Warning</Badge>
                <span className="font-mono text-xs">{w.employeeCode}</span>
                <span className="text-[var(--muted)]">{w.message}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* Quick actions */}
      <Card title="Quick actions">
        <div className="flex flex-wrap gap-2">
          <Link href="/employees"><Button variant="secondary" size="sm">Add employee</Button></Link>
          <Link href="/payroll"><Button variant="secondary" size="sm">Run payroll</Button></Link>
          <Link href="/attendance"><Button variant="secondary" size="sm">Import attendance</Button></Link>
        </div>
      </Card>

      {/* Recent activity */}
      <Card title="Recent activity" subtitle="From /v1/audit">
        {audit.loading && <Skeleton className="h-24 w-full" />}
        {audit.error && <EmptyState title="Audit unavailable" description={audit.error} />}
        {!audit.loading && !audit.error && (!audit.data?.items || audit.data.items.length === 0) && (
          <EmptyState title="No recent activity" description="Actions will appear here as they happen." />
        )}
        {!audit.loading && !audit.error && audit.data?.items && audit.data.items.length > 0 && (
          <ul className="divide-y divide-[var(--border)]">
            {audit.data.items.map((a) => (
              <li key={a.id} className="py-2 flex items-center justify-between text-sm">
                <span>{a.action} · {a.entityType}</span>
                <span className="text-xs text-[var(--muted)]">{a.createdAt}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}