'use client';

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { Alert } from '@/components/ui/Alert';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { MonthPicker } from '@/components/ui/MonthPicker';
import { Skeleton } from '@/components/ui/Skeleton';
import { Stat } from '@/components/ui/Stat';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { useToast } from '@/hooks/useToast';
import { api } from '@/lib/api';
import { formatDate, monthLabel } from '@/lib/format';
import { currentMonth, errorMessage, periodForMonth } from '../_components/data';
import { usePeriodSheets } from '../_components/hooks';

interface MissingRow {
  employeeId: string;
  employeeCode: string;
  fullName: string;
  joined: string | null;
  missing: string[];
  recorded: number;
  total: number;
}

export default function AttendanceLockPage() {
  const toast = useToast();
  const [month, setMonth] = useState(currentMonth);
  const period = useMemo(() => periodForMonth(month), [month]);
  const { rows, loading, error, reload } = usePeriodSheets(period);

  const [confirming, setConfirming] = useState(false);
  const [locking, setLocking] = useState(false);
  const [lockError, setLockError] = useState<string | null>(null);
  const [lockedCount, setLockedCount] = useState<number | null>(null);

  const [year, monthNumber] = month.split('-').map(Number) as [number, number];

  const incomplete = useMemo<MissingRow[]>(() => {
    return rows
      .filter((row) => !row.error)
      .map((row) => {
        const recorded = new Set(row.days.map((day) => day.date));
        const missing = period.days.filter((date) => !recorded.has(date));
        return {
          employeeId: row.employee.id,
          employeeCode: row.employee.employeeCode,
          fullName: row.employee.fullName,
          joined: row.employee.dateOfJoining ?? null,
          missing,
          recorded: row.days.length,
          total: period.days.length,
        };
      })
      .filter((row) => row.missing.length > 0);
  }, [rows, period.days]);

  const failed = rows.filter((row) => row.error).length;
  const complete = rows.length - incomplete.length - failed;
  const canLock = !loading && rows.length > 0 && incomplete.length === 0 && failed === 0 && lockedCount === null;

  const lock = async () => {
    setLocking(true);
    setLockError(null);
    try {
      const result = await api.post<{ locked?: number }>('/v1/attendance/lock', {
        periodStart: period.start,
        periodEnd: period.end,
      });
      setLockedCount(result?.locked ?? 0);
      setConfirming(false);
      toast.push(`Locked attendance for ${monthLabel(year, monthNumber)}.`, 'success');
    } catch (reason: unknown) {
      setLockError(errorMessage(reason));
      setConfirming(false);
    } finally {
      setLocking(false);
    }
  };

  const showLocked = lockedCount !== null;

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Lock attendance</h1>
          <p className="text-sm text-[var(--muted)]">
            Freeze {monthLabel(year, monthNumber)} so payroll can snapshot it.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <MonthPicker
            value={month}
            ariaLabel="Period to lock"
            onChange={(next) => {
              setMonth(next || currentMonth());
              setLockedCount(null);
              setLockError(null);
            }}
          />
          <Button variant="secondary" onClick={reload} disabled={loading}>
            Refresh
          </Button>
          <Button
            variant="danger"
            onClick={() => setConfirming(true)}
            disabled={!canLock}
            loading={locking}
          >
            {showLocked ? 'Locked' : 'Lock period'}
          </Button>
        </div>
      </div>

      {error ? <div className="mb-4"><ErrorBanner message={error} onRetry={reload} /></div> : null}
      {lockError ? <div className="mb-4"><ErrorBanner message={`Lock failed: ${lockError}`} onRetry={() => setConfirming(true)} /></div> : null}

      {showLocked ? (
        <Alert tone="success" title={`${monthLabel(year, monthNumber)} is locked`}>
          {lockedCount} row(s) frozen. Payroll can snapshot it. Later corrections must go through the
          arrears path.
        </Alert>
      ) : null}

      <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Employees" value={rows.length} hint={`${period.days.length} days in ${monthLabel(year, monthNumber)}`} />
        <Stat label="Complete" value={complete} hint="Every day has a row" tone="success" />
        <Stat
          label="Missing rows"
          value={incomplete.length}
          hint={incomplete.length > 0 ? 'Locking is blocked until these are filled' : 'Nothing missing'}
          tone={incomplete.length > 0 ? 'danger' : 'default'}
        />
        <Stat label="Sheet errors" value={failed} hint={failed > 0 ? 'Some sheets could not be loaded' : 'All sheets loaded'} tone={failed > 0 ? 'warning' : 'default'} />
      </div>

      {loading ? (
        <div className="card space-y-3 p-5">
          {Array.from({ length: 6 }, (_, index) => <Skeleton key={index} className="h-5 w-full" />)}
        </div>
      ) : rows.length === 0 ? (
        <EmptyState
          title="No employees"
          description="There is nothing to lock until employees exist."
          action={<Link href="/employees" className="btn btn-primary">Go to employees</Link>}
        />
      ) : incomplete.length === 0 && failed === 0 ? (
        <EmptyState
          title={showLocked ? 'Period is locked' : 'Every employee has a complete sheet'}
          description={
            showLocked
              ? 'Payroll can now snapshot this period. Changes after this point are arrears.'
              : 'You can lock the period now. Locking freezes the rows for payroll.'
          }
          action={!showLocked ? <Button variant="danger" onClick={() => setConfirming(true)}>Lock period</Button> : undefined}
        />
      ) : (
        <Card
          title="Employees missing attendance rows"
          subtitle="The lock is rejected while any employee-day has no row. Open a day grid to fill the gaps."
        >
          <Table>
            <THead>
              <TR>
                <TH>Employee</TH>
                <TH>Recorded</TH>
                <TH>Missing</TH>
                <TH>Missing dates</TH>
                <TH />
              </TR>
            </THead>
            <TBody>
              {incomplete.map((row) => {
                const preview = row.missing.slice(0, 5);
                return (
                  <TR key={row.employeeId}>
                    <TD>
                      <div className="font-medium">{row.fullName}</div>
                      <div className="text-xs text-[var(--muted)]">
                        {row.employeeCode}
                        {row.joined ? ` · joined ${formatDate(row.joined)}` : ''}
                      </div>
                    </TD>
                    <TD className="tabular-nums">{row.recorded}/{row.total}</TD>
                    <TD><Badge tone="danger">{row.missing.length}</Badge></TD>
                    <TD className="text-xs">
                      {preview.map((date) => date.slice(8, 10)).join(', ')}
                      {row.missing.length > preview.length ? ` +${row.missing.length - preview.length} more` : ''}
                      <div className="mt-0.5 text-[var(--muted)]">{formatDate(preview[0])} → {formatDate(row.missing[row.missing.length - 1])}</div>
                    </TD>
                    <TD>
                      <Link
                        className="btn btn-secondary"
                        href={`/attendance/${encodeURIComponent(row.employeeId)}?periodStart=${period.start}&periodEnd=${period.end}`}
                      >
                        Open grid
                      </Link>
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        </Card>
      )}

      <ConfirmDialog
        open={confirming}
        title={`Lock attendance for ${monthLabel(year, monthNumber)}?`}
        message="Locking freezes every attendance row in this period for payroll. Payroll runs will snapshot exactly these rows, and later corrections must go through the arrears path instead of editing the sheet. You cannot unlock from this screen."
        confirmLabel="Lock period"
        loading={locking}
        onConfirm={() => void lock()}
        onCancel={() => setConfirming(false)}
      />
    </div>
  );
}
