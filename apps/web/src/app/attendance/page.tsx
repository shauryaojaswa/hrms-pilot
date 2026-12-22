'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { EmptyState } from '@/components/ui/EmptyState';
import { Skeleton } from '@/components/ui/Skeleton';
import { Stat } from '@/components/ui/Stat';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { Table, TBody, TD, TH, THead, TR, EmptyTableRow } from '@/components/ui/Table';
import { usePeriod } from '@/components/layout/PeriodContext';
import { monthLabel } from '@/lib/format';
import {
  DAY_STATUSES,
  STATUS_LABEL,
  STATUS_STYLE,
  formatDays,
  minutesToHours,
  periodForMonth,
  summarizeDays,
  type DayStatus,
  type DaySummary,
} from './_components/data';
import { usePeriodSheets } from './_components/hooks';

const EMPTY_SUMMARY: DaySummary = summarizeDays([]);

export default function AttendanceOverviewPage() {
  const router = useRouter();
  // The shell owns the month. This screen used to keep its own, so attendance
  // could show a different month from the one in the top bar.
  const { period: month, year, month: monthNumber } = usePeriod();
  const [query, setQuery] = useState('');
  const period = useMemo(() => periodForMonth(month), [month]);
  const { rows, loading, error, reload } = usePeriodSheets(period);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter(
      (row) =>
        row.employee.fullName.toLowerCase().includes(needle) ||
        row.employee.employeeCode.toLowerCase().includes(needle),
    );
  }, [rows, query]);

  const totals = useMemo(() => {
    return rows.reduce(
      (acc, row) => {
        if (row.error) return acc;
        const s = summarizeDays(row.days);
        acc.present += s.present;
        acc.halfDays += s.halfDays;
        acc.absent += s.absent;
        acc.lopLeave += s.lopLeave;
        acc.paidLeave += s.paidLeave;
        acc.weeklyOff += s.weeklyOff;
        acc.holidays += s.holidays;
        acc.onDuty += s.onDuty + s.wfh + s.maternity;
        acc.otMinutes += s.otMinutes;
        acc.payableDays += s.payableDays;
        acc.lopDays += s.lopDays;
        return acc;
      },
      { ...EMPTY_SUMMARY },
    );
  }, [rows]);

  const failed = rows.filter((row) => row.error).length;

  const statusCounts = useMemo(() => {
    const counts: Record<DayStatus, number> = {
      PRESENT: 0, HALF_DAY: 0, ABSENT: 0, WEEKLY_OFF: 0, HOLIDAY: 0,
      PAID_LEAVE: 0, LOP_LEAVE: 0, ON_DUTY: 0, WFH: 0, MATERNITY: 0,
    };
    for (const row of rows) {
      if (row.error) continue;
      for (const day of row.days) {
        counts[day.status] = (counts[day.status] ?? 0) + 1;
      }
    }
    return counts;
  }, [rows]);

  const statusTotal = useMemo(() => DAY_STATUSES.reduce((n, s) => n + (statusCounts[s] ?? 0), 0), [statusCounts]);

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Attendance</h1>
          <p className="text-sm text-[var(--muted)]">
            {monthLabel(year, monthNumber)} A� {period.days.length} days A� one row per employee
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* One month control: the top bar's. A second picker here, even
              bound to the same context, reads as a separate setting and
              invites "which month am I looking at?" - the subtitle already
              names the month this screen is showing. */}
          <input
            className="input w-auto"
            placeholder="Search name or code"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label="Search employees"
          />
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1">
            <span className="px-2 text-xs font-medium text-[var(--muted)]">Actions</span>
            <Link href="/attendance/import" className="btn btn-secondary">
              Import
            </Link>
            <Link href="/attendance/punches" className="btn btn-secondary">
              Punches
            </Link>
            <Link href="/attendance/lock" className="btn btn-secondary">
              Lock
            </Link>
          </div>
          <button type="button" className="btn btn-secondary" onClick={reload} disabled={loading}>
            Refresh
          </button>
        </div>
      </div>

      <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Employees" value={rows.length} hint={failed ? `${failed} sheet(s) failed to load` : 'Sheets loaded for the period'} />
        <Stat label="Payable days" value={formatDays(totals.payableDays)} hint="Recorded non-LOP days, half days as 0.5" tone="success" />
        <Stat label="LOP days" value={formatDays(totals.lopDays)} hint="Absent + LOP leave + A� per half day" tone={totals.lopDays > 0 ? 'danger' : 'default'} />
        <Stat label="Overtime" value={minutesToHours(totals.otMinutes)} hint={`${totals.otMinutes} minutes`} tone="warning" />
      </div>

      {!loading && rows.length > 0 ? (
        <div className="card mb-4 p-4">
          <div className="mb-2 flex flex-wrap items-end justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold">Month status summary</h2>
              <p className="text-xs text-[var(--muted)]">Distribution of recorded day statuses for {monthLabel(year, monthNumber)}. Uses the same status color language as the day grid.</p>
            </div>
            <div className="text-xs text-[var(--muted)]">Total recorded day entries: <span className="tabular-nums font-medium text-[var(--text)]">{statusTotal}</span></div>
          </div>

          <div className="mb-3" aria-hidden="true">
            <div className="flex h-4 w-full overflow-hidden rounded-full border border-[var(--border)] bg-[var(--background)]">
              {DAY_STATUSES.map((status) => {
                const count = statusCounts[status] ?? 0;
                if (count === 0 || statusTotal === 0) return null;
                const pct = (count / statusTotal) * 100;
                const style = STATUS_STYLE[status];
                return (
                  <div
                    key={status}
                    title={`${STATUS_LABEL[status]}: ${count}`}
                    style={{ width: `${pct}%`, background: style.border, minWidth: count > 0 ? 2 : 0 }}
                  />
                );
              })}
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              {DAY_STATUSES.map((status) => {
                const count = statusCounts[status] ?? 0;
                const style = STATUS_STYLE[status];
                return (
                  <span key={status} className="inline-flex items-center gap-1 text-[11px] text-[var(--muted)]">
                    <span style={{ width: 10, height: 10, borderRadius: 2, background: style.background, border: `1px solid ${style.border}` }} />
                    {STATUS_LABEL[status]}
                  </span>
                );
              })}
            </div>
          </div>

          {/* Text alternative for screen readers (and for anyone who needs exact counts). */}
          <div className="overflow-x-auto">
            <table className="w-full text-xs" aria-label="Attendance status counts text alternative">
              <thead>
                <tr className="text-left text-[var(--muted)]">
                  <th className="py-1 pr-3 font-medium">Status</th>
                  <th className="py-1 pr-3 font-medium text-right">Count</th>
                  <th className="py-1 font-medium">Meaning</th>
                </tr>
              </thead>
              <tbody>
                {DAY_STATUSES.map((status) => (
                  <tr key={status} className="border-t border-[var(--border)]">
                    <td className="py-1 pr-3">
                      <span className="inline-flex items-center gap-2">
                        <span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: 2, background: STATUS_STYLE[status].background, border: `1px solid ${STATUS_STYLE[status].border}` }} />
                        {STATUS_LABEL[status]}
                      </span>
                    </td>
                    <td className="py-1 pr-3 text-right tabular-nums">{statusCounts[status] ?? 0}</td>
                    <td className="py-1 text-[var(--muted)]">{status === 'PRESENT' ? 'Worked day' : status === 'HALF_DAY' ? 'Half day (0.5 payable / 0.5 LOP)' : status === 'ABSENT' ? 'Absent (LOP)' : status === 'LOP_LEAVE' ? 'Leave without pay' : status === 'PAID_LEAVE' ? 'Paid leave' : status === 'WEEKLY_OFF' ? 'Weekly off' : status === 'HOLIDAY' ? 'Holiday' : status === 'ON_DUTY' ? 'On duty' : status === 'WFH' ? 'Work from home' : 'Maternity'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {error ? <div className="mb-4"><ErrorBanner message={error} onRetry={reload} /></div> : null}

      {loading ? (
        <div className="card space-y-3 p-5">
          {Array.from({ length: 6 }, (_, index) => (
            <Skeleton key={index} className="h-5 w-full" />
          ))}
        </div>
      ) : error && rows.length === 0 ? (
        <EmptyState
          title="Attendance could not be loaded"
          description={`${error} Check the API connection, then retry.`}
          action={<button type="button" className="btn btn-secondary" onClick={reload}>Retry</button>}
        />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No employees yet"
          description="Add employees first, then their attendance sheets appear here for the period."
          action={<Link href="/employees" className="btn btn-primary">Go to employees</Link>}
        />
      ) : visible.length === 0 ? (
        <EmptyState title="No matches" description={`No employee matches �?o${query}�??.`} />
      ) : (
        <div className="card p-0">
          <Table>
            <THead>
              <TR>
                <TH className="sticky left-0 z-10 bg-[var(--surface)]">Employee</TH>
                <TH>Present</TH>
                <TH>Half</TH>
                <TH>Absent</TH>
                <TH>LOP leave</TH>
                <TH>Paid leave</TH>
                <TH>W/Off</TH>
                <TH>Holiday</TH>
                <TH>On duty</TH>
                <TH>OT</TH>
                <TH>Payable</TH>
                <TH>LOP days</TH>
              </TR>
            </THead>
            <TBody>
              {visible.map((row) => {
                const summary = summarizeDays(row.days);
                const href = `/attendance/${encodeURIComponent(row.employee.id)}?periodStart=${period.start}&periodEnd=${period.end}`;
                const open = () => router.push(href);
                return (
                  <tr
                    key={row.employee.id}
                    onClick={open}
                    className="cursor-pointer hover:bg-[var(--background)] focus-within:bg-[var(--background)]"
                  >
                    <TD className="sticky left-0 z-10 bg-[var(--surface)]">
                      <Link
                        href={href}
                        className="font-medium hover:underline"
                        onClick={(event) => event.stopPropagation()}
                      >
                        {row.employee.fullName}
                      </Link>
                      <div className="text-xs text-[var(--muted)]">
                        {row.employee.employeeCode}
                        {row.error ? (
                          <> A� <span className="text-[var(--danger)]">sheet failed: {row.error}</span></>
                        ) : (
                          <> A� {row.days.length}/{period.days.length} days recorded</>
                        )}
                      </div>
                    </TD>
                    <TD className="tabular-nums">{row.error ? '�?"' : summary.present}</TD>
                    <TD className="tabular-nums">{row.error ? '�?"' : summary.halfDays}</TD>
                    <TD className="tabular-nums">{row.error ? '�?"' : summary.absent}</TD>
                    <TD className="tabular-nums">{row.error ? '�?"' : summary.lopLeave}</TD>
                    <TD className="tabular-nums">{row.error ? '�?"' : summary.paidLeave}</TD>
                    <TD className="tabular-nums">{row.error ? '�?"' : summary.weeklyOff}</TD>
                    <TD className="tabular-nums">{row.error ? '�?"' : summary.holidays}</TD>
                    <TD
                      className="tabular-nums"
                      title={`On duty ${summary.onDuty} A� WFH ${summary.wfh} A� Maternity ${summary.maternity}`}
                    >
                      {row.error ? '�?"' : summary.onDuty + summary.wfh + summary.maternity}
                    </TD>
                    <TD className="tabular-nums">{row.error ? '�?"' : minutesToHours(summary.otMinutes)}</TD>
                    <TD className="tabular-nums font-medium">{row.error ? '�?"' : formatDays(summary.payableDays)}</TD>
                    <TD className="tabular-nums">
                      {row.error ? '�?"' : summary.lopDays > 0 ? <StatusBadge status="LOP_LEAVE" label={formatDays(summary.lopDays)} /> : '0'}
                    </TD>
                  </tr>
                );
              })}
              <TR>
                <TD className="sticky left-0 z-10 bg-[var(--surface)] font-semibold">Total</TD>
                <TD className="tabular-nums font-semibold">{totals.present}</TD>
                <TD className="tabular-nums font-semibold">{totals.halfDays}</TD>
                <TD className="tabular-nums font-semibold">{totals.absent}</TD>
                <TD className="tabular-nums font-semibold">{totals.lopLeave}</TD>
                <TD className="tabular-nums font-semibold">{totals.paidLeave}</TD>
                <TD className="tabular-nums font-semibold">{totals.weeklyOff}</TD>
                <TD className="tabular-nums font-semibold">{totals.holidays}</TD>
                <TD className="tabular-nums font-semibold">{totals.onDuty}</TD>
                <TD className="tabular-nums font-semibold">{minutesToHours(totals.otMinutes)}</TD>
                <TD className="tabular-nums font-semibold">{formatDays(totals.payableDays)}</TD>
                <TD className="tabular-nums font-semibold">{formatDays(totals.lopDays)}</TD>
              </TR>
              {visible.length === 0 ? <EmptyTableRow colSpan={12}>No rows</EmptyTableRow> : null}
            </TBody>
          </Table>
        </div>
      )}

      <p className="mt-3 text-xs text-[var(--muted)]">
        Payable days count every recorded day that earns pay (weekly offs and holidays included) with a half
        day as 0.5. LOP days are absent + LOP leave + 0.5 per half day �?" the days payroll will not pay.
        Click a row to open the day grid.
      </p>
    </div>
  );
}
