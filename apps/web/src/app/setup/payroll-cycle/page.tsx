'use client';

/**
 * Payroll cycle and period picker admin (O7 Model A).
 *
 * Shows the company's effective-dated cycles (or its creation-time calendar
 * fallback before a cycle row is saved), creates a new effective-dated cycle
 * version (closing the prior one, never editing history in place), generates
 * periods from the cycle (`period_key` = `start/end`) and lists the stored
 * periods by key and range rather than only a calendar month.
 */
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { PageHeader } from '@/components/ui/PageHeader';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Alert } from '@/components/ui/Alert';

interface CycleView {
  id: string | null;
  cycleKind: 'CALENDAR_MONTH' | 'ANCHOR_DAY';
  anchorDay: number | null;
  payDay: number | null;
  attendanceCutoffDay: number | null;
  payrollStartDate: string | null;
  effectiveFrom: string;
  effectiveTo: string | null;
  source: 'PAYROLL_CYCLES' | 'TENANT_CALENDAR_FALLBACK';
}

interface PeriodRow {
  id: string;
  periodKey: string | null;
  label: string | null;
  startDate: string;
  endDate: string;
  status: string;
}

function describeCycle(c: CycleView): string {
  if (c.cycleKind === 'ANCHOR_DAY') return `Anchor day ${c.anchorDay ?? '?'}`;
  return 'Calendar month';
}

export default function PayrollCycleSetupPage() {
  const [cycles, setCycles] = useState<CycleView[]>([]);
  const [source, setSource] = useState<string>('PAYROLL_CYCLES');
  const [periods, setPeriods] = useState<PeriodRow[]>([]);

  const [cycleKind, setCycleKind] = useState<'CALENDAR_MONTH' | 'ANCHOR_DAY'>('CALENDAR_MONTH');
  const [anchorDay, setAnchorDay] = useState('21');
  const [payDay, setPayDay] = useState('');
  const [cutoffDay, setCutoffDay] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState('');

  const [rangeFrom, setRangeFrom] = useState('');
  const [rangeTo, setRangeTo] = useState('');

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const res = await api.get<{ source: string; items: CycleView[] }>('/v1/payroll/cycles');
    setCycles(res.items ?? []);
    setSource(res.source);
    const per = await api.get<{ items: PeriodRow[] }>('/v1/payroll/periods');
    setPeriods(per.items ?? []);
  }, []);

  useEffect(() => {
    refresh().catch((e: any) => setError(e?.message ?? 'Could not load payroll cycles (payroll.view role needed)'));
  }, [refresh]);

  async function saveCycle() {
    setError(null);
    setStatusNote(null);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) {
      setError('Effective from is required as a YYYY-MM-DD date; an effective date is never invented.');
      return;
    }
    setBusy('save-cycle');
    try {
      await api.post('/v1/payroll/cycles', {
        cycleKind,
        ...(cycleKind === 'ANCHOR_DAY' ? { anchorDay: Number(anchorDay) } : {}),
        ...(payDay ? { payDay: Number(payDay) } : {}),
        ...(cutoffDay ? { attendanceCutoffDay: Number(cutoffDay) } : {}),
        effectiveFrom,
      });
      setStatusNote(`Saved payroll cycle effective from ${effectiveFrom}.`);
      await refresh();
    } catch (e: any) {
      setError(e?.message ?? 'Could not save the cycle');
    } finally {
      setBusy(null);
    }
  }

  async function generate() {
    setError(null);
    setStatusNote(null);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rangeFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(rangeTo)) {
      setError('Provide both From date and To date as YYYY-MM-DD.');
      return;
    }
    setBusy('generate');
    try {
      const res = await api.post<{ storedCount: number; skippedCount: number }>(
        '/v1/payroll/cycles/periods/generate',
        { from: rangeFrom, to: rangeTo },
      );
      setStatusNote(
        `Periods now stored in range: ${res.storedCount}; skipped: ${res.skippedCount}. Existing periods were left unchanged.`,
      );
      await refresh();
    } catch (e: any) {
      setError(e?.message ?? 'Could not generate periods');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Payroll cycle and periods"
        subtitle="Effective-dated cycles per company. A cycle change creates a short transition period; periods are identified by their start/end key."
      />
      {error ? <ErrorBanner message={error} /> : null}
      {statusNote ? (
        <p role="status" className="text-sm text-[var(--success-text)]">
          {statusNote}
        </p>
      ) : null}
      {source === 'TENANT_CALENDAR_FALLBACK' ? (
        <Alert tone="info">
          <p>
            This company is using the payroll calendar recorded when it was created. Save a cycle version below to
            manage cycles here.
          </p>
        </Alert>
      ) : null}

      <Card title="Effective-dated cycles" subtitle={`${cycles.length} cycle version(s)`}>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr>
                <th className="py-2 pr-3">Cycle</th>
                <th className="py-2 pr-3">Anchor</th>
                <th className="py-2 pr-3">Pay day</th>
                <th className="py-2 pr-3">Effective from</th>
                <th className="py-2 pr-3">Effective to</th>
              </tr>
            </thead>
            <tbody>
              {cycles.map((c) => (
                <tr key={`${c.effectiveFrom}-${c.id ?? 'fallback'}`} className="border-t border-[var(--border)]">
                  <td className="py-2 pr-3">{describeCycle(c)}</td>
                  <td className="py-2 pr-3">{c.anchorDay ?? '—'}</td>
                  <td className="py-2 pr-3">{c.payDay ?? '—'}</td>
                  <td className="mono py-2 pr-3">{c.effectiveFrom}</td>
                  <td className="mono py-2 pr-3">{c.effectiveTo ?? 'open'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="New cycle version" subtitle="Effective date is required. A backdated or overlapping change is refused.">
        <div className="flex flex-wrap items-end gap-3">
          <label className="block text-sm">
            <span className="mb-1 block font-medium">Cycle kind</span>
            <select
              aria-label="Cycle kind"
              value={cycleKind}
              onChange={(e) => setCycleKind(e.target.value as 'CALENDAR_MONTH' | 'ANCHOR_DAY')}
              className="rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5"
            >
              <option value="CALENDAR_MONTH">Calendar month</option>
              <option value="ANCHOR_DAY">Anchor day</option>
            </select>
          </label>
          {cycleKind === 'ANCHOR_DAY' ? (
            <label className="block text-sm">
              <span className="mb-1 block font-medium">Anchor day</span>
              <input
                type="number"
                min={1}
                max={31}
                aria-label="Anchor day"
                value={anchorDay}
                onChange={(e) => setAnchorDay(e.target.value)}
                className="w-24 rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5"
              />
            </label>
          ) : null}
          <label className="block text-sm">
            <span className="mb-1 block font-medium">Pay day</span>
            <input
              type="number"
              min={1}
              max={31}
              aria-label="Pay day"
              value={payDay}
              onChange={(e) => setPayDay(e.target.value)}
              className="w-24 rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5"
            />
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium">Attendance cutoff day</span>
            <input
              type="number"
              min={1}
              max={31}
              aria-label="Attendance cutoff day"
              value={cutoffDay}
              onChange={(e) => setCutoffDay(e.target.value)}
              className="w-24 rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5"
            />
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium">Effective from</span>
            <input
              type="date"
              aria-label="Effective from"
              value={effectiveFrom}
              onChange={(e) => setEffectiveFrom(e.target.value)}
              className="rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5"
            />
          </label>
          <Button onClick={() => void saveCycle()} loading={busy === 'save-cycle'}>
            Save cycle version
          </Button>
        </div>
      </Card>

      <Card title="Generate periods" subtitle="Generates missing periods from the cycle and never rewrites an existing period.">
        <div className="flex flex-wrap items-end gap-3">
          <label className="block text-sm">
            <span className="mb-1 block font-medium">From date</span>
            <input
              type="date"
              aria-label="From date"
              value={rangeFrom}
              onChange={(e) => setRangeFrom(e.target.value)}
              className="rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5"
            />
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium">To date</span>
            <input
              type="date"
              aria-label="To date"
              value={rangeTo}
              onChange={(e) => setRangeTo(e.target.value)}
              className="rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5"
            />
          </label>
          <Button variant="secondary" onClick={() => void generate()} loading={busy === 'generate'}>
            Generate periods
          </Button>
        </div>
      </Card>

      <Card title="Stored periods" subtitle={`${periods.length} stored period(s), selected by period key rather than month`}>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr>
                <th className="py-2 pr-3">Period key</th>
                <th className="py-2 pr-3">Label</th>
                <th className="py-2 pr-3">Start</th>
                <th className="py-2 pr-3">End</th>
                <th className="py-2">Status</th>
              </tr>
            </thead>
            <tbody>
              {periods.map((p) => (
                <tr key={p.id} className="border-t border-[var(--border)]">
                  <td className="mono py-2 pr-3">{p.periodKey ?? `${p.startDate}/${p.endDate}`}</td>
                  <td className="py-2 pr-3">{p.label ?? '—'}</td>
                  <td className="mono py-2 pr-3">{p.startDate}</td>
                  <td className="mono py-2 pr-3">{p.endDate}</td>
                  <td className="py-2">{p.status}</td>
                </tr>
              ))}
              {periods.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-3 text-[var(--muted)]">
                    No periods stored yet. Save a cycle and generate periods for a date range.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
