'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { rupees } from '@/lib/format';
import { Button, Card, Badge, Skeleton, EmptyState, ErrorBanner, Modal, Field, Select, Input } from './_components/ui';
import { MonthPicker } from '@/components/ui/MonthPicker';
import { usePeriod } from '@/components/layout/PeriodContext';
import type { RunSummary } from './_components/types';
import { periodLabel } from './_components/period';

// The run lifecycle the API actually uses (payroll_runs.status CHECK).
const STATUSES = ['', 'DRAFT', 'COMPUTING', 'COMPUTED', 'PENDING_APPROVAL', 'APPROVED', 'LOCKED', 'VOIDED'];

export default function PayrollRunsPage() {
  const router = useRouter();
  const period = usePeriod();
  const [items, setItems] = useState<RunSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [year, setYear] = useState(String(period.year));
  const [month, setMonth] = useState(String(period.month));
  const [status, setStatus] = useState('');
  const [newOpen, setNewOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ periodStart: '', periodEnd: '', financialYear: '', entityId: '' });

  // The top bar's period is the period of the month: follow it.
  useEffect(() => {
    setYear(String(period.year));
    setMonth(String(period.month));
  }, [period.year, period.month]);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (year) params.set('year', year);
      if (month) params.set('month', month);
      if (status) params.set('status', status);
      const res: any = await api.get(`/v1/payroll/runs?${params.toString()}`);
      setItems(res?.items ?? res ?? []);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load runs');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [year, month, status]);

  const createRun = async () => {
    setCreating(true);
    try {
      const body: any = { period: { periodStart: form.periodStart, periodEnd: form.periodEnd, financialYear: form.financialYear } };
      if (form.entityId) body.entityId = form.entityId;
      const res: any = await api.post('/v1/payroll/runs', body);
      setNewOpen(false);
      const id = res?.runId ?? res?.id ?? res?.run?.runId;
      if (id) router.push(`/payroll/runs/${id}`);
      else load();
    } catch (e: any) {
      setError(e?.message ?? 'Create failed');
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="p-4 space-y-4">
      <div className="row">
        <h1 className="text-xl font-semibold">Payroll runs</h1>
        <div className="spacer" />
        <Button variant="primary" onClick={() => {
          // The new run follows the selected period unless the manager changes it.
          setForm({
            periodStart: period.periodStart,
            periodEnd: period.periodEnd,
            financialYear: period.financialYear,
            entityId: form.entityId,
          });
          setNewOpen(true);
        }}>New run</Button>
      </div>

      <Card>
        <div className="row">
          <Field label="Period">
            {/* One month control, not two free-text boxes. The old pair accepted
                "13" and "abc" and then sent NaN to the API, which answered 400 -
                seen in the production logs. */}
            <MonthPicker
              value={`${year}-${month.padStart(2, '0')}`}
              onChange={(v) => {
                const [y, m] = v.split('-');
                setYear(y);
                setMonth(m);
              }}
            />
          </Field>
          <Field label="Status">
            <Select value={status} onChange={(e) => setStatus(e.target.value)}>
              {STATUSES.map((s) => <option key={s} value={s}>{s || 'All'}</option>)}
            </Select>
          </Field>
        </div>
      </Card>

      {error && <ErrorBanner message={error} />}

      {loading ? (
        <div className="space-y-2">{[1,2,3].map((i) => <Skeleton key={i} className="h-12" />)}</div>
      ) : items.length === 0 ? (
        <EmptyState title="No payroll runs yet — create one" hint="Click New run to start." />
      ) : (
        <Card>
          <table className="table">
            <thead>
              <tr>
                <th>Period</th><th>Status</th><th>Gross</th><th>Deductions</th><th>Net</th><th>Employees</th><th>Blockers</th><th>Warnings</th><th>Hash</th>
              </tr>
            </thead>
            <tbody>
              {items.map((r) => (
                <tr key={r.runId} className="cursor-pointer hover:bg-gray-50" onClick={() => router.push(`/payroll/runs/${r.runId}`)}>
                  <td>{periodLabel(r) || <span className="mono text-xs">{r.runId.slice(0, 8)}</span>}</td>
                  <td><Badge tone={r.status === 'LOCKED' || r.status === 'APPROVED' ? 'success' : r.blockers?.length ? 'danger' : 'warning'}>{r.status}</Badge></td>
                  <td className="mono">{rupees(r.totalGrossPaise)}</td>
                  <td className="mono">{rupees(r.totalDeductionsPaise)}</td>
                  <td className="mono">{rupees(r.totalNetPaise)}</td>
                  <td>{r.employeeCount}</td>
                  <td><span className={r.blockers?.length ? 'text-red-600 font-semibold' : 'text-muted'}>{r.blockers?.length ?? 0}</span></td>
                  <td><span className={r.warnings?.length ? 'text-amber-600 font-semibold' : 'text-muted'}>{r.warnings?.length ?? 0}</span></td>
                  <td className="mono text-xs">{r.runHash?.slice(0, 12)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      <Modal open={newOpen} title="New payroll run" onClose={() => setNewOpen(false)}>
        <div className="space-y-3">
          <Field label="Period start"><Input value={form.periodStart} onChange={(e) => setForm({ ...form, periodStart: e.target.value })} placeholder="2026-04-01" /></Field>
          <Field label="Period end"><Input value={form.periodEnd} onChange={(e) => setForm({ ...form, periodEnd: e.target.value })} placeholder="2026-04-30" /></Field>
          <Field label="Financial year"><Input value={form.financialYear} onChange={(e) => setForm({ ...form, financialYear: e.target.value })} placeholder="2026-27" /></Field>
          <Field label="Entity id (optional)"><Input value={form.entityId} onChange={(e) => setForm({ ...form, entityId: e.target.value })} /></Field>
          <div className="row justify-end">
            <Button onClick={() => setNewOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={createRun} disabled={creating}>{creating ? 'Creating…' : 'Create'}</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
