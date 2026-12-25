'use client';
import type { ReactNode } from 'react';
import { useApi } from '@/hooks/useApi';
import { usePeriod } from '@/components/layout/PeriodContext';
import { Stat } from '@/components/ui/Stat';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { RunStatusStepper } from '@/components/ui/RunStatusStepper';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { Skeleton, SkeletonCard } from '@/components/ui/Skeleton';
import { Button } from '@/components/ui/Button';
import { formatDateTime, rupeesCompact, monthLabel } from '@/lib/format';
import Link from 'next/link';
// The shared run summary - never a local copy. This file once carried its own
// subset interface, and the moment the API gained periodYear/periodMonth and
// failureReason the subset was behind the truth: the fields this screen needs
// to say WHICH month a run pays, and WHY it failed, were missing from its own
// copy of the type.
import type { RunSummary } from './payroll/_components/types';
import { actionLabel, shortActorId } from '@/lib/audit-format';

interface ListResponse<T> { items: T[]; total: number; page: number; pageSize: number; }
interface Employee { id: string; fullName: string; status: string; }
interface RunsResponse { items: RunSummary[]; }
// The audit API's actual field names. A local copy once claimed entityType and
// createdAt - names the API never sends - so recent activity rendered
// "<event> - undefined" with no time and no actor.
interface AuditEntry {
  id: string;
  action: string;
  actor: string | null;
  actorName?: string | null;
  actorEmail?: string | null;
  entity: string;
  entityId: string | null;
  recordedAt: string;
}

/**
 * The error state of a summary cell.
 *
 * The skeleton card occupies 7rem; an error banner is much shorter, so without
 * this the four loading cards collapsed into two short banners on an API outage
 * and pushed everything below them - the page's largest layout shift (0.236
 * measured when the API was unreachable). The height is reserved only in the
 * error state so the normal (loading and data) layout is untouched.
 */
function ErrorCell({ children }: { children: ReactNode }) {
  return <div className="min-h-[7rem]">{children}</div>;
}

/** A summary card whose data could not be read: an honest dash, not a zero. */
function UnavailableStat({ label }: { label: string }) {
  return (
    <div className="card min-h-[7rem] p-5">
      <div className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">{label}</div>
      <div className="mt-2 text-2xl font-semibold text-[var(--muted)]">&mdash;</div>
      <div className="mt-1 text-xs text-[var(--muted)]">Could not be read</div>
    </div>
  );
}

/**
 * The tenant dashboard.
 *
 * It is a client component because every number on it comes from the API with
 * the session cookie - the server cannot fetch it for a signed-in browser.
 * The month is the shell's period, not the browser's clock: the landing screen
 * must not say "No run yet" for a month while the run for the selected month
 * exists.
 */
export function DashboardClient() {
  const period = usePeriod();
  const { year, month } = period;

  const employees = useApi<ListResponse<Employee>>('/v1/employees?pageSize=1');
  const runs = useApi<RunsResponse>(`/v1/payroll/runs?year=${year}&month=${month}`);
  // ALL runs, not the filtered month: a run that needs a person does not stop
  // needing one because the top bar is pointing at another month. The
  // dashboard once said "December - nothing to do" while November's computed
  // run waited for review, which is the worst possible thing a landing screen
  // can say.
  const allRuns = useApi<RunsResponse>('/v1/payroll/runs');
  const audit = useApi<{ items: AuditEntry[] }>('/v1/audit?limit=8');

  const latestRun = runs.data?.items?.[0];
  const blockers = latestRun?.blockers ?? [];
  const warnings = latestRun?.warnings ?? [];
  // The backend approve endpoint (payroll.service.ts) treats BOTH COMPUTED and
  // PENDING_APPROVAL as "awaiting approval", and `attention` below lists both.
  // Counting only PENDING_APPROVAL made the KPI say "0 - Nothing waiting"
  // while a computed run was sitting in Needs attention.
  const pendingApprovals = (allRuns.data?.items ?? []).filter(
    (run) => run.status === 'PENDING_APPROVAL' || run.status === 'COMPUTED',
  ).length;
  // What needs a person, anywhere: a run waiting for its second signature, a
  // computed run nobody has reviewed, a failed run with a reason to act on.
  // A COMPUTING run joins this list only once it has been there too long -
  // the worker marks a run that lost its job as failed within about fifteen
  // minutes, so past that the dashboard must stop presenting it as normal
  // work in progress.
  const STUCK_AFTER_MS = 15 * 60 * 1000;
  const isStuck = (run: RunSummary) =>
    run.status === 'COMPUTING' &&
    !!run.createdAt &&
    Date.now() - new Date(run.createdAt).getTime() > STUCK_AFTER_MS;
  const attention = (allRuns.data?.items ?? []).filter(
    (run) => ['PENDING_APPROVAL', 'COMPUTED', 'FAILED'].includes(run.status) || isStuck(run),
  );

  const headcount = employees.data?.total ?? 0;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Dashboard</h1>
        <p className="text-xs text-[var(--muted)]">{monthLabel(year, month)}</p>
      </div>

      {/*
        What needs a person - ANY month, not the one in the top bar.

        The card is ALWAYS here, with its height reserved: it used to appear
        only once the runs had loaded, which pushed the whole page down when
        the answer arrived - the dashboard's cumulative layout shift, and a
        page that moves under the reader's cursor is a page nobody trusts.
        An empty answer gets its own honest line instead of an empty box.
      */}
      <Card
        title="Needs your attention"
        subtitle={
          allRuns.loading
            ? 'Loading'
            : allRuns.error
              ? 'Could not be read'
              : `${attention.length} run${attention.length === 1 ? '' : 's'} waiting on a person`
        }
        className="min-h-[9rem]"
      >
        {allRuns.loading ? (
          <div className="space-y-2">
            <Skeleton className="h-4 w-2/5" />
            <Skeleton className="h-4 w-1/3" />
          </div>
        ) : allRuns.error ? (
          <ErrorBanner message={allRuns.error} onRetry={allRuns.refetch} />
        ) : attention.length === 0 ? (
          <p className="text-sm text-[var(--muted)]">
            Nothing is waiting on you. A run that needs a second signature, a review or a decision shows up here, whichever
            month it belongs to.
          </p>
        ) : (
          <ul className="space-y-2">
            {attention.map((run) => {
              const label =
                run.periodYear && run.periodMonth
                  ? monthLabel(run.periodYear, run.periodMonth)
                  : `Run ${run.runId.slice(0, 8)}`;
              return (
                <li key={run.runId} className="flex flex-wrap items-center gap-2 text-sm">
                  <Link className="font-medium underline-offset-2 hover:underline" href={`/payroll/runs/${run.runId}`}>
                    {label}
                  </Link>
                  <StatusBadge status={run.status} />
                  <span className="text-xs text-[var(--muted)]">
                    {run.status === 'FAILED'
                      ? run.failureReason ?? 'failed - no reason recorded'
                      : run.status === 'PENDING_APPROVAL'
                        ? 'waiting for a second person to sign off'
                        : run.status === 'COMPUTING'
                          ? `computing since ${formatDateTime(run.createdAt)} - no worker is finishing this; it will be marked failed automatically, then run the month again`
                          : 'computed - review and submit for approval'}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      {/* Summary cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {employees.loading ? <SkeletonCard /> : employees.error ? (
          <ErrorCell><ErrorBanner message={employees.error} onRetry={employees.refetch} /></ErrorCell>
        ) : (
          <Stat label="Headcount" value={headcount} hint="Every employee record the API counts" />
        )}
        {runs.loading ? <SkeletonCard /> : runs.error ? (
          <ErrorCell><ErrorBanner message={runs.error} onRetry={runs.refetch} /></ErrorCell>
        ) : (
          <Stat label="This month gross" value={latestRun ? rupeesCompact(latestRun.totalGrossPaise) : '—'} hint={latestRun ? `${latestRun.employeeCount} employees` : 'No run yet'} />
        )}
        {runs.loading ? <SkeletonCard /> : runs.error ? (
          <UnavailableStat label="This month net" />
        ) : (
          <Stat label="This month net" value={latestRun ? rupeesCompact(latestRun.totalNetPaise) : '—'} tone="success" />
        )}
        {runs.loading ? <SkeletonCard /> : runs.error ? (
          <UnavailableStat label="Pending approvals" />
        ) : (
          <Stat
            label="Pending approvals"
            value={pendingApprovals}
            hint={pendingApprovals > 0 ? 'Runs waiting for a second person' : 'Nothing waiting'}
            tone={pendingApprovals > 0 ? 'warning' : 'default'}
          />
        )}
      </div>

      {/* Latest run */}
      <Card title="Latest run" subtitle={`Payroll for ${monthLabel(year, month)}`}>
        {runs.loading && <Skeleton className="h-16 w-full" />}
        {runs.error && <ErrorBanner message={runs.error} onRetry={runs.refetch} />}
        {!runs.loading && !runs.error && !latestRun && (
          <EmptyState
            title="No run for this month"
            description="Create a payroll run for the period selected in the top bar."
            action={<Link href="/payroll"><Button size="sm">Go to payroll</Button></Link>}
          />
        )}
        {!runs.loading && !runs.error && latestRun && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="mono text-xs text-[var(--muted)]">Run {latestRun.runId.slice(0, 8)}</span>
              <StatusBadge status={latestRun.status} />
            </div>
            <RunStatusStepper status={latestRun.status} />
          </div>
        )}
      </Card>

      {/* Needs attention */}
      <Card title="Needs attention" subtitle="Blockers and warnings from the latest payroll run">
        {runs.loading && <Skeleton className="h-16 w-full" />}
        {runs.error && <ErrorBanner message={runs.error} onRetry={runs.refetch} />}
        {!runs.loading && !runs.error && blockers.length === 0 && warnings.length === 0 && (
          <EmptyState
            title="Nothing needs attention"
            description={latestRun
              ? 'The latest run has no blockers and no warnings.'
              : 'No run exists for this month yet - run payroll to see blockers and warnings.'}
          />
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
      <Card title="Recent activity" subtitle="Latest recorded changes">
        {audit.loading && <Skeleton className="h-24 w-full" />}
        {audit.error && <ErrorBanner message={audit.error} onRetry={audit.refetch} />}
        {!audit.loading && !audit.error && (!audit.data?.items || audit.data.items.length === 0) && (
          <EmptyState title="No recent activity" description="Actions will appear here as they happen." />
        )}
        {!audit.loading && !audit.error && audit.data?.items && audit.data.items.length > 0 && (
          <ul className="divide-y divide-[var(--border)]">
            {audit.data.items.map((a) => (
              <li key={a.id} className="py-2 flex items-center justify-between gap-2 text-sm">
                <span className="min-w-0 truncate">
                  <span title={a.action}>{actionLabel(a.action)}</span>
                  <span className="text-xs text-[var(--muted)]"> &mdash; {a.actorName ?? a.actorEmail ?? (a.actor ? shortActorId(a.actor) : 'System')}</span>
                </span>
                <span className="whitespace-nowrap text-xs text-[var(--muted)]">{formatDateTime(a.recordedAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
