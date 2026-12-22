'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { MonthPicker } from '@/components/ui/MonthPicker';
import { Select } from '@/components/ui/Select';
import { Skeleton } from '@/components/ui/Skeleton';
import { Stat } from '@/components/ui/Stat';
import { useToast } from '@/hooks/useToast';
import { api } from '@/lib/api';
import { formatDate, monthLabel } from '@/lib/format';
import {
  DAY_STATUSES,
  STATUS_LABEL,
  errorMessage,
  fetchEmployee,
  fetchSheet,
  formatDays,
  minutesToHours,
  monthOf,
  periodForMonth,
  summarizeDays,
  timeOf,
  timestampOf,
  type AttendanceDay,
  type DayStatus,
  type Employee,
} from '../_components/data';
import { StatusChip } from '../_components/StatusChip';

interface RegularizationRequest {
  id: string;
  employeeId: string;
  employeeCode?: string;
  fullName?: string;
  date: string;
  requestedStatus: DayStatus;
  requestedWorkedMinutes: number;
  requestedOtMinutes: number;
  reason: string;
  requestedBy: string;
  requestedAt: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  decidedBy?: string | null;
  decidedAt?: string | null;
  decisionNote?: string | null;
  originalStatus?: DayStatus | null;
  originalWorkedMinutes?: number | null;
  originalOtMinutes?: number | null;
  appliedAt?: string | null;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export interface DayGridProps {
  employeeId: string;
  initialPeriodStart?: string;
  initialPeriodEnd?: string;
}

export function DayGrid({ employeeId, initialPeriodStart, initialPeriodEnd }: DayGridProps) {
  const toast = useToast();
  const [month, setMonth] = useState(() => monthOf(initialPeriodStart ?? initialPeriodEnd));
  const period = useMemo(() => periodForMonth(month), [month]);

  const [employee, setEmployee] = useState<Employee | null>(null);
  const [days, setDays] = useState<Record<string, AttendanceDay>>({});
  const [savedDays, setSavedDays] = useState<Record<string, AttendanceDay>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<AttendanceDay | null>(null);
  const [draftErrors, setDraftErrors] = useState<Record<string, string>>({});

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [regularizations, setRegularizations] = useState<RegularizationRequest[]>([]);
  const [regLoading, setRegLoading] = useState(false);
  const [regError, setRegError] = useState<string | null>(null);
  const [regReason, setRegReason] = useState('');
  const [regNote, setRegNote] = useState('');
  const [regSubmitting, setRegSubmitting] = useState(false);
  const [regActionId, setRegActionId] = useState<string | null>(null);
  const [focusedDay, setFocusedDay] = useState<string | null>(null);
  const [focusAnnouncement, setFocusAnnouncement] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setSaveError(null);
    Promise.all([fetchEmployee(employeeId), fetchSheet(employeeId, period.start, period.end)])
      .then(([loadedEmployee, sheet]) => {
        if (cancelled) return;
        setEmployee(loadedEmployee);
        const map: Record<string, AttendanceDay> = {};
        for (const day of sheet) map[day.date] = day;
        setDays(map);
        setSavedDays(map);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setLoadError(errorMessage(reason));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [employeeId, period.start, period.end, tick]);

  const loadRegularizations = useCallback(async () => {
    setRegLoading(true);
    setRegError(null);
    try {
      const res = await api.get<RegularizationRequest[] | { items?: RegularizationRequest[] }>(
        `/v1/attendance/regularizations?employeeId=${encodeURIComponent(employeeId)}`,
      );
      const items = Array.isArray(res) ? res : (res.items ?? []);
      setRegularizations(items);
    } catch (reason: unknown) {
      setRegError(errorMessage(reason));
    } finally {
      setRegLoading(false);
    }
  }, [employeeId]);

  useEffect(() => { void loadRegularizations(); }, [loadRegularizations, tick]);

  const dirtyDates = useMemo(
    () =>
      period.days.filter((date) => {
        const current = days[date];
        const saved = savedDays[date];
        if (!current && !saved) return false;
        if (!current || !saved) return true;
        return (
          current.status !== saved.status ||
          current.workedMinutes !== saved.workedMinutes ||
          current.otMinutes !== saved.otMinutes ||
          (current.firstInAt ?? '') !== (saved.firstInAt ?? '') ||
          (current.lastOutAt ?? '') !== (saved.lastOutAt ?? '')
        );
      }),
    [days, savedDays, period.days],
  );

  const summary = useMemo(() => summarizeDays(Object.values(days)), [days]);
  const firstWeekday = new Date(`${period.start}T00:00:00Z`).getUTCDay();
  const [year, monthNumber] = month.split('-').map(Number) as [number, number];

  const openEditor = useCallback(
    (date: string) => {
      const existing = days[date];
      setEditing(date);
      setDraftErrors({});
      setRegReason('');
      setDraft(
        existing
          ? { ...existing }
          : {
              date,
              // No row yet: default to the conservative status payroll understands.
              status: 'ABSENT',
              workedMinutes: 0,
              otMinutes: 0,
              firstInAt: null,
              lastOutAt: null,
            },
      );
    },
    [days],
  );

  const focusDayButton = useCallback((date: string) => {
    setFocusedDay(date);
    const day = days[date];
    const label = day ? `${formatDate(date)}, ${STATUS_LABEL[day.status]}` : `${formatDate(date)}, no row`;
    setFocusAnnouncement(label);
    const el = document.getElementById(`day-${date}`);
    if (el instanceof HTMLElement) el.focus();
  }, [days]);

  const onDayKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>, date: string) => {
    const idx = period.days.indexOf(date);
    if (idx < 0) return;
    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = Math.min(period.days.length - 1, idx + 1);
    else if (event.key === 'ArrowLeft') nextIdx = Math.max(0, idx - 1);
    else if (event.key === 'ArrowDown') nextIdx = Math.min(period.days.length - 1, idx + 7);
    else if (event.key === 'ArrowUp') nextIdx = Math.max(0, idx - 7);
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = period.days.length - 1;
    if (nextIdx >= 0 && nextIdx !== idx) {
      event.preventDefault();
      const next = period.days[nextIdx];
      if (next) focusDayButton(next);
    }
  }, [period.days, focusDayButton]);

  const applyDraft = useCallback(() => {
    if (!draft) return;
    const errors: Record<string, string> = {};
    if (!Number.isInteger(draft.workedMinutes) || draft.workedMinutes < 0 || draft.workedMinutes > 1440) {
      errors.workedMinutes = 'Worked minutes must be a whole number between 0 and 1440.';
    }
    if (!Number.isInteger(draft.otMinutes) || draft.otMinutes < 0 || draft.otMinutes > 1440) {
      errors.otMinutes = 'OT minutes must be a whole number between 0 and 1440.';
    }
    setDraftErrors(errors);
    if (Object.keys(errors).length > 0) return;
    setDays((previous) => ({ ...previous, [draft.date]: draft }));
    setEditing(null);
    setDraft(null);
  }, [draft]);

  const discard = useCallback(() => {
    setDays(savedDays);
    setSaveError(null);
  }, [savedDays]);

  const saveAll = useCallback(async () => {
    if (dirtyDates.length === 0) return;
    setSaving(true);
    setSaveError(null);
    try {
      const payload = dirtyDates.map((date) => {
        const day = days[date]!;
        return {
          employeeId,
          date,
          status: day.status,
          workedMinutes: day.workedMinutes,
          otMinutes: day.otMinutes,
          // The contract's AttendanceDay carries these optional timestamps;
          // send them only when the editor actually set them.
          ...(day.firstInAt ? { firstInAt: day.firstInAt } : {}),
          ...(day.lastOutAt ? { lastOutAt: day.lastOutAt } : {}),
        };
      });
      const result = await api.post<{ written?: number }>('/v1/attendance/days', { days: payload });
      setSavedDays(days);
      toast.push(`Saved ${result?.written ?? payload.length} day(s).`, 'success');
    } catch (reason: unknown) {
      setSaveError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  }, [dirtyDates, days, employeeId, toast]);

  const submitRegularization = useCallback(async () => {
    if (!draft) return;
    const errors: Record<string, string> = {};
    if (!Number.isInteger(draft.workedMinutes) || draft.workedMinutes < 0 || draft.workedMinutes > 1440) {
      errors.workedMinutes = 'Worked minutes must be a whole number between 0 and 1440.';
    }
    if (!Number.isInteger(draft.otMinutes) || draft.otMinutes < 0 || draft.otMinutes > 1440) {
      errors.otMinutes = 'OT minutes must be a whole number between 0 and 1440.';
    }
    if (!regReason.trim()) {
      errors.reason = 'A reason is required for a regularization request.';
    }
    setDraftErrors(errors);
    if (Object.keys(errors).length > 0) return;
    setRegSubmitting(true);
    try {
      await api.post('/v1/attendance/regularizations', {
        employeeId,
        date: draft.date,
        status: draft.status,
        workedMinutes: draft.workedMinutes,
        otMinutes: draft.otMinutes,
        reason: regReason.trim(),
      });
      toast.push('Regularization request raised. A second person must approve it before payroll uses it.', 'success');
      setEditing(null);
      setDraft(null);
      setRegReason('');
      await loadRegularizations();
    } catch (reason: unknown) {
      toast.push(`Could not raise regularization: ${errorMessage(reason)}`, 'error');
    } finally {
      setRegSubmitting(false);
    }
  }, [draft, regReason, employeeId, toast, loadRegularizations]);

  const decideRegularization = useCallback(async (id: string, decision: 'approve' | 'reject') => {
    setRegActionId(id);
    try {
      await api.post(`/v1/attendance/regularizations/${encodeURIComponent(id)}/${decision}`, { note: regNote.trim() || undefined });
      toast.push(decision === 'approve' ? 'Regularization approved and applied to the day.' : 'Regularization rejected.', 'success');
      setRegNote('');
      await loadRegularizations();
      // Refresh sheet because an approval changes the day row.
      if (decision === 'approve') setTick((v) => v + 1);
    } catch (reason: unknown) {
      toast.push(`Could not ${decision}: ${errorMessage(reason)}`, 'error');
    } finally {
      setRegActionId(null);
    }
  }, [regNote, toast, loadRegularizations]);

  return (
    <div>
      <div className="mb-3 text-sm">
        <Link href="/attendance" className="text-[var(--accent)] hover:underline">
          ← Attendance
        </Link>
      </div>

      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">
            {employee ? employee.fullName : 'Employee'}
            {employee ? <span className="ml-2 text-sm font-normal text-[var(--muted)]">{employee.employeeCode}</span> : null}
            {employee?.status && employee.status !== 'ACTIVE' ? (
              <span className="ml-2 align-middle"><Badge tone="warning">{employee.status}</Badge></span>
            ) : null}
          </h1>
          <p className="text-sm text-[var(--muted)]">
            {monthLabel(year, monthNumber)} · click a day to edit it
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <MonthPicker
            value={month}
            ariaLabel="Attendance month"
            onChange={(next) => {
              if (!next || next === month) return;
              if (dirtyDates.length > 0 && !window.confirm('Discard unsaved attendance changes for this month?')) return;
              setMonth(next);
            }}
          />
          {dirtyDates.length > 0 ? (
            <Badge tone="warning">{dirtyDates.length} unsaved</Badge>
          ) : (
            <Badge tone="success">All saved</Badge>
          )}
          <Button variant="secondary" onClick={discard} disabled={dirtyDates.length === 0 || saving}>
            Discard
          </Button>
          <Button onClick={saveAll} loading={saving} disabled={dirtyDates.length === 0}>
            Save all
          </Button>
        </div>
      </div>

      {loadError ? (
        <div className="mb-4">
          <ErrorBanner message={loadError} onRetry={() => setTick((value) => value + 1)} />
        </div>
      ) : null}
      {saveError ? (
        <div className="mb-4">
          <ErrorBanner message={`Could not save: ${saveError}`} />
        </div>
      ) : null}

      {loading ? (
        <div className="card grid gap-2 p-4" style={{ gridTemplateColumns: 'repeat(7, minmax(0, 1fr))' }}>
          {Array.from({ length: 28 }, (_, index) => (
            <Skeleton key={index} className="h-20 w-full" />
          ))}
        </div>
      ) : (
        <>
          <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Recorded days" value={`${summary.recordedDays}/${period.days.length}`} hint="Rows on the sheet" />
            <Stat label="Payable days" value={formatDays(summary.payableDays)} hint="Half days as 0.5" tone="success" />
            <Stat label="LOP days" value={formatDays(summary.lopDays)} hint="Absent + LOP leave + ½ half day" tone={summary.lopDays > 0 ? 'danger' : 'default'} />
            <Stat label="Overtime" value={minutesToHours(summary.otMinutes)} hint={`${summary.otMinutes} minutes`} tone="warning" />
          </div>

          <div className="card p-4">
            <div className="sr-only" aria-live="polite" aria-atomic="true">{focusAnnouncement}</div>
            <div
              className="mb-2 hidden text-xs font-semibold uppercase tracking-wide text-[var(--muted)] md:grid"
              style={{ gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: 6 }}
            >
              {WEEKDAYS.map((day) => (
                <div key={day} className="px-1">{day}</div>
              ))}
            </div>
            <div className="hidden md:grid" role="grid" aria-label="Attendance month grid. Use arrow keys to move between days." style={{ gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: 6 }}>
              {Array.from({ length: firstWeekday }, (_, index) => (
                <div key={`blank-${index}`} aria-hidden="true" />
              ))}
              {period.days.map((date) => {
                const day = days[date];
                const dirty = dirtyDates.includes(date);
                const weekend = [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());
                const isFocused = focusedDay === date;
                const isAnomaly = day ? (day.status === 'ABSENT' || day.status === 'LOP_LEAVE' || day.status === 'HALF_DAY') : false;
                return (
                  <button
                    key={date}
                    id={`day-${date}`}
                    type="button"
                    onClick={() => { setFocusedDay(date); openEditor(date); }}
                    onFocus={() => setFocusedDay(date)}
                    onKeyDown={(e) => onDayKeyDown(e, date)}
                    tabIndex={isFocused || (!focusedDay && date === period.days[0]) ? 0 : -1}
                    className="relative rounded-lg border p-1.5 text-left transition hover:border-[var(--accent)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
                    style={{
                      minHeight: 78,
                      borderColor: isFocused ? 'var(--accent)' : (day ? 'var(--border)' : 'var(--border)'),
                      background: day ? 'var(--surface)' : weekend ? 'var(--background)' : 'var(--surface)',
                      boxShadow: isFocused ? '0 0 0 2px var(--surface), 0 0 0 4px var(--accent)' : undefined,
                    }}
                    aria-label={`Edit ${formatDate(date)}${day ? `, ${STATUS_LABEL[day.status]}` : ', no row'}${isAnomaly ? '. Anomaly: regularization may be needed.' : ''}`}
                  >
                    <div className="mb-1 flex items-center justify-between">
                      <span className="text-xs tabular-nums text-[var(--muted)]">{Number(date.slice(8, 10))}</span>
                      <div className="flex items-center gap-1">
                        {isAnomaly ? <span title="Anomaly" aria-hidden="true" style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--danger)' }} /> : null}
                        {dirty ? (
                          <span
                            title="Unsaved change"
                            style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--warning)' }}
                          />
                        ) : null}
                      </div>
                    </div>
                    {day ? (
                      <>
                        <StatusChip status={day.status} short />
                        <div className="mt-1 text-[10px] leading-tight text-[var(--muted)]">
                          {day.workedMinutes > 0 ? minutesToHours(day.workedMinutes) : '—'}
                          {day.otMinutes > 0 ? ` · OT ${day.otMinutes}m` : ''}
                        </div>
                      </>
                    ) : (
                      <span className="text-[11px] text-[var(--muted)]">No row</span>
                    )}
                  </button>
                );
              })}
            </div>

            {/*
              A calendar with seven fixed columns is unreadable at 375 px -
              each cell is ~45 px and the chip cannot wrap. On a phone the same
              days are a vertical list: date, status, hours, edit.
            */}
            <ul className="divide-y divide-[var(--border)] md:hidden">
              {period.days.map((date) => {
                const day = days[date];
                const dirty = dirtyDates.includes(date);
                return (
                  <li key={`mobile-${date}`}>
                    <button
                      type="button"
                      onClick={() => openEditor(date)}
                      className="flex w-full items-center justify-between gap-3 py-2 text-left focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                      aria-label={`Open ${formatDate(date)}${day ? `, ${STATUS_LABEL[day.status]}` : ', no row'}`}
                    >
                      <span className="min-w-0">
                        <span className="block text-sm font-medium tabular-nums">{formatDate(date)}</span>
                        <span className="block text-xs text-[var(--muted)]">
                          {day ? `${day.workedMinutes > 0 ? minutesToHours(day.workedMinutes) : '0h'}${day.otMinutes > 0 ? ` · OT ${day.otMinutes}m` : ''}` : 'No row'}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        {dirty ? <Badge tone="warning">unsaved</Badge> : null}
                        {day ? <StatusChip status={day.status} short /> : <span className="text-xs text-[var(--muted)]">No row</span>}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            {DAY_STATUSES.map((status) => (
              <StatusChip key={status} status={status} />
            ))}
          </div>

          <div className="card mt-6 p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold">Regularization requests</h2>
                <p className="text-xs text-[var(--muted)]">
                  A correction changes the day only after a different person approves it. Pending requests do not affect payroll.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Field
                  label="Decision note (optional)"
                  value={regNote}
                  onChange={(event) => setRegNote(event.target.value)}
                  placeholder="Note for approve/reject"
                />
              </div>
            </div>
            {regError ? <div className="mb-3"><ErrorBanner message={regError} onRetry={() => void loadRegularizations()} /></div> : null}
            {regLoading ? (
              <div className="grid gap-2">{Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-10 w-full" />)}</div>
            ) : regularizations.length === 0 ? (
              <p className="text-sm text-[var(--muted)]">No regularization requests for this employee.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm" style={{ borderCollapse: 'collapse' }}>
                  <thead>
                    <tr className="text-left text-xs uppercase tracking-wide text-[var(--muted)]">
                      <th className="sticky left-0 z-10 bg-[var(--surface)] py-2 pr-3">Date</th>
                      <th className="py-2 pr-3">Requested change</th>
                      <th className="py-2 pr-3">Original</th>
                      <th className="py-2 pr-3">Reason</th>
                      <th className="py-2 pr-3">Status</th>
                      <th className="py-2 pr-3">Requested by</th>
                      <th className="py-2 pr-3">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {regularizations.map((r) => (
                      <tr key={r.id} style={{ borderTop: '1px solid var(--border)' }}>
                        <td className="sticky left-0 z-10 bg-[var(--surface)] py-2 pr-3 tabular-nums">{formatDate(r.date)}</td>
                        <td className="py-2 pr-3">
                          <span className="font-medium">{STATUS_LABEL[r.requestedStatus] ?? r.requestedStatus}</span>
                          <span className="text-[var(--muted)]"> · {r.requestedWorkedMinutes}m / OT {r.requestedOtMinutes}m</span>
                        </td>
                        <td className="py-2 pr-3 text-[var(--muted)]">
                          {r.originalStatus ? `${STATUS_LABEL[r.originalStatus] ?? r.originalStatus} · ${r.originalWorkedMinutes ?? 0}m / OT ${r.originalOtMinutes ?? 0}m` : '—'}
                        </td>
                        <td className="py-2 pr-3">{r.reason}</td>
                        <td className="py-2 pr-3">
                          <Badge tone={r.status === 'APPROVED' ? 'success' : r.status === 'REJECTED' ? 'danger' : 'warning'}>
                            {r.status}
                          </Badge>
                        </td>
                        <td className="py-2 pr-3 text-xs text-[var(--muted)]">
                          <div>{r.requestedBy.slice(0, 8)}…</div>
                          <div>{new Date(r.requestedAt).toLocaleString()}</div>
                          {r.decidedBy ? <div className="mt-1">decided by {r.decidedBy.slice(0, 8)}…</div> : null}
                        </td>
                        <td className="py-2 pr-3">
                          {r.status === 'PENDING' ? (
                            <div className="flex gap-2">
                              <Button size="sm" onClick={() => void decideRegularization(r.id, 'approve')} loading={regActionId === r.id} disabled={regActionId !== null && regActionId !== r.id}>
                                Approve
                              </Button>
                              <Button size="sm" variant="secondary" onClick={() => void decideRegularization(r.id, 'reject')} loading={regActionId === r.id} disabled={regActionId !== null && regActionId !== r.id}>
                                Reject
                              </Button>
                            </div>
                          ) : (
                            <span className="text-xs text-[var(--muted)]">{r.appliedAt ? `Applied ${new Date(r.appliedAt).toLocaleString()}` : r.decidedAt ? new Date(r.decidedAt).toLocaleString() : '—'}</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      <Modal
        open={editing !== null && draft !== null}
        onClose={() => {
          setEditing(null);
          setDraft(null);
        }}
        title={editing ? `Edit ${formatDate(editing)}` : 'Edit day'}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => {
                setEditing(null);
                setDraft(null);
              }}
            >
              Cancel
            </Button>
            {/* The staged direct edit is the ordinary path, so it is the
                primary action; a maker-checker request is the deliberate one. */}
            <Button onClick={applyDraft} disabled={regSubmitting}>Apply to sheet</Button>
            <Button variant="secondary" onClick={submitRegularization} loading={regSubmitting}>
              Submit regularization request
            </Button>
          </>
        }
      >
        {draft ? (
          <div>
            {(draft.status === 'ABSENT' || draft.status === 'LOP_LEAVE' || draft.status === 'HALF_DAY') ? (
              <div className="mb-3 rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] px-3 py-2 text-sm">
                <div className="font-medium text-[var(--warning-text)]">This day looks like an anomaly ({STATUS_LABEL[draft.status]}).</div>
                <p className="mt-1 text-xs text-[var(--muted)]">If this is wrong, submit a regularization request with a reason. A different person must approve it before payroll uses it.</p>
              </div>
            ) : null}
            <Select
              label="Status"
              value={draft.status}
              options={DAY_STATUSES.map((status) => ({ value: status, label: STATUS_LABEL[status] }))}
              onChange={(event) => setDraft({ ...draft, status: event.target.value as DayStatus })}
            />
            <div className="grid-2">
              <Field
                label="Worked minutes"
                type="number"
                min={0}
                max={1440}
                step={1}
                value={String(draft.workedMinutes)}
                error={draftErrors.workedMinutes}
                onChange={(event) => setDraft({ ...draft, workedMinutes: Number(event.target.value) })}
              />
              <Field
                label="OT minutes"
                type="number"
                min={0}
                max={1440}
                step={1}
                value={String(draft.otMinutes)}
                error={draftErrors.otMinutes}
                onChange={(event) => setDraft({ ...draft, otMinutes: Number(event.target.value) })}
              />
              <Field
                label="First in"
                type="time"
                value={timeOf(draft.firstInAt)}
                onChange={(event) =>
                  setDraft({ ...draft, firstInAt: timestampOf(draft.date, event.target.value) })
                }
              />
              <Field
                label="Last out"
                type="time"
                value={timeOf(draft.lastOutAt)}
                onChange={(event) =>
                  setDraft({ ...draft, lastOutAt: timestampOf(draft.date, event.target.value) })
                }
              />
            </div>
            <Field
              label="Reason (required for regularization)"
              value={regReason}
              error={draftErrors.reason}
              onChange={(event) => setRegReason(event.target.value)}
              placeholder="Why is this correction needed?"
            />
            <p className="text-xs text-[var(--muted)]">
              <strong>Apply to sheet</strong> stages a direct edit (saved with Save all).{' '}
              <strong>Submit regularization request</strong> raises a maker-checker request: the day does not
              change until a different person approves it. A reason is mandatory for regularization.
            </p>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
