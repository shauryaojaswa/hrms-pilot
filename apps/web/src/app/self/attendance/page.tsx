'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { formatDate, monthLabel } from '@/lib/format';
import { Badge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { MonthPicker } from '@/components/ui/MonthPicker';
import { PageHeader } from '@/components/ui/PageHeader';
import { Stat } from '@/components/ui/Stat';
import { StatusBadge } from '@/components/ui/StatusBadge';
import {
  currentMonth,
  lopLabel,
  minutesLabel,
  monthBounds,
  timeLabel,
} from '../_components/labels';
import { NotLinkedCard, SelfLoading } from '../_components/SelfStates';

/**
 * THE EMPLOYEE'S OWN ATTENDANCE, month by month.
 *
 * The self endpoint is bounded (62 days per call) and carries no employee id:
 * the employee is the session. A month is at most 31 days, so the month view
 * is always inside the bound - and the page never asks for a wider range.
 *
 * A day shows what was recorded: the status, the in/out times, the worked and
 * overtime minutes, and a loss-of-pay weight when there is one. The summary
 * adds them up, and an empty month says so plainly - no green "all good".
 */

type AttendanceDay = {
  date: string;
  status: string;
  firstInAt: string | null;
  lastOutAt: string | null;
  workedMinutes: number;
  otMinutes: number;
  lopWeight: string;
  locked: boolean;
};

type AttendanceResponse = {
  from: string;
  to: string;
  items: AttendanceDay[];
};

export default function SelfAttendancePage() {
  const [month, setMonth] = useState(currentMonth());
  const [data, setData] = useState<AttendanceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [unbound, setUnbound] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setUnbound(false);
    try {
      try {
        await api.get('/v1/self/profile');
      } catch (e: any) {
        if (e?.status === 403) {
          setUnbound(true);
          return;
        }
        throw e;
      }
      const { from, to } = monthBounds(month);
      const response = await api.get<AttendanceResponse>(
        `/v1/self/attendance?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      );
      setData(response);
    } catch (e: any) {
      setError(e?.message ?? 'Could not load your attendance');
    } finally {
      setLoading(false);
    }
  }, [month]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) return <SelfLoading />;
  if (unbound) {
    return (
      <div className="space-y-4">
        <PageHeader title="Attendance" />
        <NotLinkedCard />
      </div>
    );
  }
  if (error) {
    return (
      <div className="space-y-4">
        <PageHeader title="Attendance" />
        <ErrorBanner message={error} onRetry={load} />
      </div>
    );
  }

  const items = data?.items ?? [];
  const workedMinutes = items.reduce((sum, day) => sum + Number(day.workedMinutes ?? 0), 0);
  const otMinutes = items.reduce((sum, day) => sum + Number(day.otMinutes ?? 0), 0);
  const lopDays = items.reduce((sum, day) => sum + Number(day.lopWeight ?? 0), 0);
  const [year, monthNumber] = month.split('-').map(Number);
  const readableMonth = year && monthNumber ? monthLabel(year, monthNumber) : month;

  return (
    <div className="space-y-6">
      <PageHeader title="Attendance" subtitle="Your own days, month by month." />

      <MonthPicker label="Month" value={month} onChange={setMonth} />

      <div className="grid gap-3 sm:grid-cols-3">
        <Stat label="Days recorded" value={String(items.length)} empty={items.length === 0} />
        <Stat
          label="Worked"
          value={minutesLabel(workedMinutes)}
          empty={workedMinutes === 0}
          hint={otMinutes > 0 ? `${minutesLabel(otMinutes)} overtime` : undefined}
        />
        <Stat label="Loss of pay" value={lopLabel(lopDays)} empty={lopDays === 0} />
      </div>

      <Card title={`Your days in ${readableMonth}`} subtitle="Only days that were recorded are listed">
        {items.length === 0 ? (
          <EmptyState
            title={`No attendance for ${readableMonth}`}
            description="Nothing has been recorded for this month yet. Once attendance is punched or imported, your days appear here."
          />
        ) : (
          <ul className="divide-y divide-[var(--border)]">
            {items.map((day) => {
              const clockIn = timeLabel(day.firstInAt);
              const clockOut = timeLabel(day.lastOutAt);
              return (
                <li key={day.date} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                  <span className="w-28 shrink-0 text-sm font-medium">{formatDate(day.date)}</span>
                  <StatusBadge status={day.status} />
                  {clockIn || clockOut ? (
                    <span className="text-xs text-[var(--muted)]">
                      {clockIn ? `In ${clockIn}` : ''}
                      {clockIn && clockOut ? ' · ' : ''}
                      {clockOut ? `Out ${clockOut}` : ''}
                    </span>
                  ) : null}
                  {Number(day.workedMinutes) > 0 && (
                    <span className="text-xs text-[var(--muted)]">
                      Worked {minutesLabel(day.workedMinutes)}
                    </span>
                  )}
                  {Number(day.otMinutes) > 0 && (
                    <span className="text-xs text-[var(--muted)]">
                      OT {minutesLabel(day.otMinutes)}
                    </span>
                  )}
                  {Number(day.lopWeight) > 0 && (
                    <Badge tone="warning">LOP {lopLabel(day.lopWeight)}</Badge>
                  )}
                  {day.locked && <Badge tone="neutral">Locked</Badge>}
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}
