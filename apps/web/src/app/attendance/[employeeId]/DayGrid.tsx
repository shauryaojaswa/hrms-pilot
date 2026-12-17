'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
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
          <input
            type="month"
            className="input w-auto"
            value={month}
            onChange={(event) => {
              const next = event.target.value;
              if (!next || next === month) return;
              if (dirtyDates.length > 0 && !window.confirm('Discard unsaved attendance changes for this month?')) return;
              setMonth(next);
            }}
            aria-label="Attendance month"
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
            <div
              className="mb-2 grid text-xs font-semibold uppercase tracking-wide text-[var(--muted)]"
              style={{ gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: 6 }}
            >
              {WEEKDAYS.map((day) => (
                <div key={day} className="px-1">{day}</div>
              ))}
            </div>
            <div className="grid" style={{ gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: 6 }}>
              {Array.from({ length: firstWeekday }, (_, index) => (
                <div key={`blank-${index}`} />
              ))}
              {period.days.map((date) => {
                const day = days[date];
                const dirty = dirtyDates.includes(date);
                const weekend = [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());
                return (
                  <button
                    key={date}
                    type="button"
                    onClick={() => openEditor(date)}
                    className="relative rounded-lg border p-1.5 text-left transition hover:border-[var(--accent)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                    style={{
                      minHeight: 78,
                      borderColor: day ? 'var(--border)' : '#f0f1f3',
                      background: day ? 'var(--surface)' : weekend ? '#fafafa' : '#fff',
                    }}
                    aria-label={`Edit ${formatDate(date)}${day ? `, ${STATUS_LABEL[day.status]}` : ', no row'}`}
                  >
                    <div className="mb-1 flex items-center justify-between">
                      <span className="text-xs tabular-nums text-[var(--muted)]">{Number(date.slice(8, 10))}</span>
                      {dirty ? (
                        <span
                          title="Unsaved change"
                          style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--warning)' }}
                        />
                      ) : null}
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
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            {DAY_STATUSES.map((status) => (
              <StatusChip key={status} status={status} />
            ))}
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
            <Button onClick={applyDraft}>Apply</Button>
          </>
        }
      >
        {draft ? (
          <div>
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
            <p className="text-xs text-[var(--muted)]">
              Times are saved as timestamps with your browser&apos;s offset. Worked and OT minutes are what
              payroll reads. Changes stay on this screen until you press <strong>Save all</strong>.
            </p>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
