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
  formatDays,
  minutesToHours,
  periodForMonth,
  summarizeDays,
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

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Attendance</h1>
          <p className="text-sm text-[var(--muted)]">
            {monthLabel(year, monthNumber)} · {period.days.length} days · one row per employee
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
          <Link href="/attendance/import" className="btn btn-secondary">
            Import attendance
          </Link>
          <Link href="/attendance/punches" className="btn btn-secondary">
            Punch log
          </Link>
          <Link href="/attendance/lock" className="btn btn-secondary">
            Lock period
          </Link>
          <button type="button" className="btn btn-secondary" onClick={reload} disabled={loading}>
            Refresh
          </button>
        </div>
      </div>

      <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Employees" value={rows.length} hint={failed ? `${failed} sheet(s) failed to load` : 'Sheets loaded for the period'} />
        <Stat label="Payable days" value={formatDays(totals.payableDays)} hint="Recorded non-LOP days, half days as 0.5" tone="success" />
        <Stat label="LOP days" value={formatDays(totals.lopDays)} hint="Absent + LOP leave + ½ per half day" tone={totals.lopDays > 0 ? 'danger' : 'default'} />
        <Stat label="Overtime" value={minutesToHours(totals.otMinutes)} hint={`${totals.otMinutes} minutes`} tone="warning" />
      </div>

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
        <EmptyState title="No matches" description={`No employee matches “${query}”.`} />
      ) : (
        <div className="card p-0">
          <Table>
            <THead>
              <TR>
                <TH>Employee</TH>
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
                    <TD>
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
                          <> · <span className="text-[var(--danger)]">sheet failed: {row.error}</span></>
                        ) : (
                          <> · {row.days.length}/{period.days.length} days recorded</>
                        )}
                      </div>
                    </TD>
                    <TD className="tabular-nums">{row.error ? '—' : summary.present}</TD>
                    <TD className="tabular-nums">{row.error ? '—' : summary.halfDays}</TD>
                    <TD className="tabular-nums">{row.error ? '—' : summary.absent}</TD>
                    <TD className="tabular-nums">{row.error ? '—' : summary.lopLeave}</TD>
                    <TD className="tabular-nums">{row.error ? '—' : summary.paidLeave}</TD>
                    <TD className="tabular-nums">{row.error ? '—' : summary.weeklyOff}</TD>
                    <TD className="tabular-nums">{row.error ? '—' : summary.holidays}</TD>
                    <TD
                     
                      className="tabular-nums"
                      title={`On duty ${summary.onDuty} · WFH ${summary.wfh} · Maternity ${summary.maternity}`}
                    >
                      {row.error ? '—' : summary.onDuty + summary.wfh + summary.maternity}
                    </TD>
                    <TD className="tabular-nums">{row.error ? '—' : minutesToHours(summary.otMinutes)}</TD>
                    <TD className="tabular-nums font-medium">{row.error ? '—' : formatDays(summary.payableDays)}</TD>
                    <TD className="tabular-nums">
                      {row.error ? '—' : summary.lopDays > 0 ? <StatusBadge status="LOP_LEAVE" label={formatDays(summary.lopDays)} /> : '0'}
                    </TD>
                  </tr>
                );
              })}
              <TR>
                <TD className="font-semibold">Total</TD>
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
        day as 0.5. LOP days are absent + LOP leave + 0.5 per half day — the days payroll will not pay.
        Click a row to open the day grid.
      </p>
    </div>
  );
}
