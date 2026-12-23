'use client';

/**
 * Per-employee payable-days derivation on the run page (O8).
 *
 * Under FIXED_DIVISOR the divisor basis is `divisor − LOP days` while the
 * engine's `payableDays` field is calendar-based (`daysInPeriod − LOP`). The
 * two disagree in a 31-day month (30 vs 31 days minus 1 LOP = 29 vs 30). This
 * component shows BOTH: the basis figure (used with `factor`) and the real
 * calendar days and calendar payable days, plus the attendance counts behind
 * them, read from the run's frozen inputs via the per-day report endpoints.
 */
import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

export interface BasisInfo {
  basisPayableDays: number;
  calendarPayableDays: number;
  lopDays: number;
}

export async function fetchBasisMap(runId: string): Promise<Record<string, BasisInfo>> {
  const res = await api.get<{ rows?: Array<Record<string, unknown>> }>(
    `/v1/payroll/runs/${encodeURIComponent(runId)}/per-day?view=rate&format=json`,
  );
  const out: Record<string, BasisInfo> = {};
  for (const row of res.rows ?? []) {
    const code = String(row.employeeCode ?? '');
    if (!code || out[code]) continue;
    out[code] = {
      basisPayableDays: Number(row.payableDays),
      calendarPayableDays: Number(row.calendarPayableDays),
      lopDays: Number(row.lopDays),
    };
  }
  return out;
}

export interface DayStatusCounts {
  calendarDays: number;
  present: number;
  weekOff: number;
  holiday: number;
  paidLeave: number;
  onDuty: number;
  halfDays: number;
  absent: number;
  lopLeave: number;
  outsideService: number;
  unmarked: number;
}

export function countDayStatuses(rows: Array<{ status?: unknown }>): DayStatusCounts {
  const c: DayStatusCounts = {
    calendarDays: 0,
    present: 0,
    weekOff: 0,
    holiday: 0,
    paidLeave: 0,
    onDuty: 0,
    halfDays: 0,
    absent: 0,
    lopLeave: 0,
    outsideService: 0,
    unmarked: 0,
  };
  for (const r of rows) {
    const s = String(r.status ?? '').toUpperCase();
    if (s === 'RESIDUAL') continue;
    c.calendarDays += 1;
    if (s === 'PRESENT' || s === 'WFH' || s === 'MATERNITY') c.present += 1;
    else if (s === 'WEEKLY_OFF') c.weekOff += 1;
    else if (s === 'HOLIDAY') c.holiday += 1;
    else if (s === 'PAID_LEAVE') c.paidLeave += 1;
    else if (s === 'ON_DUTY') c.onDuty += 1;
    else if (s === 'HALF_DAY') c.halfDays += 1;
    else if (s === 'ABSENT') c.absent += 1;
    else if (s === 'LOP_LEAVE') c.lopLeave += 1;
    else if (s === 'OUTSIDE_SERVICE') c.outsideService += 1;
    else c.unmarked += 1; // NOT_ON_SHEET or any unknown code: reported, never guessed present
  }
  return c;
}

export function PayableDaysDerivation({
  runId,
  employeeId,
  employeeCode,
  basisInfo,
  fallbackPayableDays,
  fallbackLopDays,
  factor,
}: {
  runId: string;
  employeeId: string;
  employeeCode: string;
  basisInfo: BasisInfo | undefined;
  fallbackPayableDays: string;
  fallbackLopDays: string;
  factor: string;
}) {
  const [counts, setCounts] = useState<DayStatusCounts | null>(null);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .get<{ rows?: Array<{ status?: unknown }> }>(
        `/v1/payroll/runs/${encodeURIComponent(runId)}/per-day?view=day&format=json&employeeId=${encodeURIComponent(employeeId)}`,
      )
      .then((res) => {
        if (!cancelled) setCounts(countDayStatuses(res.rows ?? []));
      })
      .catch((e: any) => {
        if (!cancelled) setNote(e?.message ?? 'Could not load day breakdown');
      });
    return () => {
      cancelled = true;
    };
  }, [runId, employeeId]);

  const basis = basisInfo?.basisPayableDays;
  const calendarPayable = basisInfo?.calendarPayableDays;

  return (
    <div
      aria-label={`Payable days derivation ${employeeCode}`}
      className="mb-3 rounded-md border border-[var(--border)] bg-[var(--surface)] p-3 text-xs"
    >
      <p className="mb-1 font-semibold">Payable days derivation</p>
      {basis !== undefined ? (
        <p>
          Basis payable days (divisor − LOP): <strong className="mono">{basis}</strong>
          {calendarPayable !== undefined && counts ? (
            <>
              {' '}· Real calendar days in period: <span className="mono">{counts.calendarDays}</span>, calendar
              payable days (calendar − LOP): <span className="mono">{calendarPayable}</span>
            </>
          ) : null}
        </p>
      ) : (
        <p>
          Stored payable days: <span className="mono">{fallbackPayableDays}</span> (basis view not loaded)
        </p>
      )}
      {counts ? (
        <p className="mt-1 text-[var(--muted)]">
          Present {counts.present} · Week off {counts.weekOff} · Holiday {counts.holiday} · Paid leave{' '}
          {counts.paidLeave} · On duty {counts.onDuty} · Half days {counts.halfDays} · Absent {counts.absent} · Leave
          without pay {counts.lopLeave} · Days outside service {counts.outsideService} · Unmarked {counts.unmarked} ·
          LOP days {basisInfo?.lopDays ?? fallbackLopDays} · Factor {factor}
        </p>
      ) : note ? (
        <p className="mt-1 text-[var(--muted)]">Day breakdown unavailable: {note}</p>
      ) : (
        <p className="mt-1 text-[var(--muted)]">Loading day breakdown…</p>
      )}
    </div>
  );
}
