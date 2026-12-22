'use client';

import { useCallback, useMemo, useState } from 'react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Select } from '@/components/ui/Select';
import { Skeleton } from '@/components/ui/Skeleton';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { api } from '@/lib/api';
import { currentMonth, errorMessage, periodForMonth } from '../_components/data';
import { useEmployees } from '../_components/hooks';

type PunchRecord = Record<string, unknown>;

const TIME_KEYS = ['occurredAt', 'punchedAt', 'punchTime', 'timestamp', 'time', 'at'];
const DIRECTION_KEYS = ['punchType', 'direction', 'type'];
const SOURCE_KEYS = ['source', 'channel'];
const DEVICE_KEYS = ['deviceName', 'deviceLabel', 'deviceId', 'device'];

function firstValue(record: PunchRecord, keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
    if (typeof value === 'number') return String(value);
  }
  return null;
}

/** Accept an array or the usual envelope keys, without inventing a shape. */
function punchList(response: unknown): PunchRecord[] {
  if (Array.isArray(response)) return response as PunchRecord[];
  if (response && typeof response === 'object') {
    const record = response as Record<string, unknown>;
    for (const key of ['items', 'punches', 'data', 'rows']) {
      if (Array.isArray(record[key])) return record[key] as PunchRecord[];
    }
  }
  return [];
}

function formatPunchTime(raw: string | null): string {
  if (!raw) return '—';
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw.replace('T', ' ').slice(0, 16);
  return parsed.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function directionTone(direction: string | null): 'success' | 'info' | 'neutral' {
  if (direction === 'IN') return 'success';
  if (direction === 'OUT') return 'info';
  return 'neutral';
}

export default function PunchLogPage() {
  const { employees, loading: employeesLoading, error: employeesError, reload } = useEmployees();
  const [employeeId, setEmployeeId] = useState('');
  const [from, setFrom] = useState(() => periodForMonth(currentMonth()).start);
  const [to, setTo] = useState(() => periodForMonth(currentMonth()).end);

  const [punches, setPunches] = useState<PunchRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const employee = useMemo(
    () => employees.find((item) => item.id === employeeId) ?? null,
    [employees, employeeId],
  );

  const load = useCallback(async () => {
    if (!employeeId) {
      setError('Choose an employee first.');
      return;
    }
    if (from > to) {
      setError('The “from” date must be on or before the “to” date.');
      return;
    }
    setLoading(true);
    setError(null);
    setLoaded(false);
    try {
      const query = new URLSearchParams({ employeeId, from, to });
      const response = await api.get<unknown>(`/v1/attendance/punches?${query.toString()}`);
      setPunches(punchList(response));
      setLoaded(true);
    } catch (reason: unknown) {
      setError(errorMessage(reason));
      setPunches([]);
    } finally {
      setLoading(false);
    }
  }, [employeeId, from, to]);

  const employeeOptions = [
    { value: '', label: employeesLoading ? 'Loading employees…' : 'Select employee…' },
    ...employees.map((item) => ({ value: item.id, label: `${item.employeeCode} · ${item.fullName}` })),
  ];

  return (
    <div>
      <div className="mb-4">
        <h1 className="text-xl font-semibold tracking-tight">Punch log</h1>
        <p className="text-sm text-[var(--muted)]">
          Raw punches for an employee and date range. Read-only.
        </p>
      </div>

      <div className="card mb-4 p-4">
        <div className="mb-3 rounded-lg border border-[var(--info-border)] bg-[var(--info-bg)] px-4 py-3 text-sm text-[var(--info-text)]">
          Biometric device pushes (and web check-in) land here as raw punches. Day status is computed from
          them on the attendance sheet. This log is read-only; correct a day on the sheet instead.
        </div>
        <div className="grid gap-3 md:grid-cols-4">
          <Select
            label="Employee"
            options={employeeOptions}
            value={employeeId}
            onChange={(event) => setEmployeeId(event.target.value)}
            disabled={employeesLoading}
          />
          <div>
            <label className="label" htmlFor="punch-from">From</label>
            <input id="punch-from" type="date" className="input" value={from} onChange={(event) => setFrom(event.target.value)} />
          </div>
          <div>
            <label className="label" htmlFor="punch-to">To</label>
            <input id="punch-to" type="date" className="input" value={to} onChange={(event) => setTo(event.target.value)} />
          </div>
          <div className="flex items-end">
            <Button onClick={() => void load()} loading={loading} disabled={!employeeId} className="w-full justify-center">
              Load punches
            </Button>
          </div>
        </div>
        {employeesError ? (
          <div className="mt-3"><ErrorBanner message={employeesError} onRetry={reload} /></div>
        ) : null}
        {error ? (
          <div className="mt-3"><ErrorBanner message={error} onRetry={employeeId ? () => void load() : undefined} /></div>
        ) : null}
      </div>

      <Card
        title={employee ? `Punches · ${employee.fullName}` : 'Punches'}
        subtitle={loaded ? `${punches.length} punch(es) between ${from} and ${to}` : 'Pick an employee and a range to load the log.'}
      >
        {loading ? (
          <div className="space-y-2">
            {Array.from({ length: 5 }, (_, index) => <Skeleton key={index} className="h-5 w-full" />)}
          </div>
        ) : !loaded ? (
          <EmptyState title="Nothing loaded yet" description="The log is fetched on demand so a year of punches is never pulled by accident." />
        ) : punches.length === 0 ? (
          <EmptyState
            title="No punches in this range"
            description="Either the devices have not pushed for these days, or the employee was on leave, a holiday or a weekly off."
          />
        ) : (
          <Table>
            <THead>
              <TR>
                <TH>Punched at</TH>
                <TH>Direction</TH>
                <TH>Device</TH>
                <TH>Source</TH>
              </TR>
            </THead>
            <TBody>
              {punches.map((punch, index) => {
                const direction = firstValue(punch, DIRECTION_KEYS);
                return (
                  <TR key={firstValue(punch, ['id']) ?? String(index)}>
                    <TD className="tabular-nums">{formatPunchTime(firstValue(punch, TIME_KEYS))}</TD>
                    <TD>{direction ? <Badge tone={directionTone(direction)}>{direction}</Badge> : '—'}</TD>
                    <TD className="mono text-xs">{firstValue(punch, DEVICE_KEYS) ?? '—'}</TD>
                    <TD className="text-xs">{firstValue(punch, SOURCE_KEYS) ?? '—'}</TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        )}
      </Card>
    </div>
  );
}
