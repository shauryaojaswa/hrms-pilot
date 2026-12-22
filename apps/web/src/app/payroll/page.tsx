'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/api';
import { rupees } from '@/lib/format';
import { Button, Card, Skeleton, EmptyState, ErrorBanner, Modal, Field, Select, Input } from './_components/ui';
import { MonthPicker } from '@/components/ui/MonthPicker';
import { StatusBadge, statusLabel } from '@/components/ui/StatusBadge';
import { Table, THead, TBody } from '@/components/ui/Table';
import { usePeriod } from '@/components/layout/PeriodContext';
import type { RunSummary } from './_components/types';
import { periodLabel } from './_components/period';
import { RUN_STATUSES } from './_components/run-status';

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
            {/* Every state the API can return, in words. A blank "All" that
                sits above raw enums made the filter look like a debug view. */}
            <Select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">All statuses</option>
              {RUN_STATUSES.map((s) => (
                <option key={s} value={s}>{statusLabel(s)}</option>
              ))}
            </Select>
          </Field>
        </div>
      </Card>

      {error && <ErrorBanner message={error} />}

      {loading ? (
        <div className="space-y-2">{[1,2,3].map((i) => <Skeleton key={i} className="h-12" />)}</div>
      ) : items.length === 0 ? (
        <EmptyState
          title={year || month || status ? 'No runs match this month and status' : 'No payroll runs yet — create one'}
          hint={year || month || status ? 'Try another month, or clear the status filter.' : 'Click New run to start.'}
        />
      ) : (
        <Card>
          {/*
            The shared Table wrapper scrolls INSIDE the card. A raw <table>
            here pushed the document itself to 1024px at a 768px viewport -
            the whole page slid sideways for a table that only needed its own
            scroll area. The run hash is hidden below lg: it identifies a run
            for support, it is not what a payroll manager reads first.
          */}
          <Table>
            <THead>
              <tr>
                <th>Period</th><th>Status</th><th>Gross</th><th>Deductions</th><th>Net</th><th>Employees</th><th>Blockers</th><th>Warnings</th><th className="hidden lg:table-cell">Hash</th>
              </tr>
            </THead>
            <TBody>
              {items.map((r) => (
                <tr key={r.runId} className="cursor-pointer hover:bg-gray-50" onClick={() => router.push(`/payroll/runs/${r.runId}`)}>
                  <td>
                    {/* The MONTH the run pays. The run id is still there, but
                        under it: it identifies the run, it does not say which
                        month the money is for. */}
                    <div>{periodLabel(r) || 'Period unknown'}</div>
                    <div className="mono text-xs text-[var(--muted)]">run {r.runId.slice(0, 8)}</div>
                  </td>
                  <td><StatusBadge status={r.status} /></td>
                  <td className="mono">{rupees(r.totalGrossPaise)}</td>
                  <td className="mono">{rupees(r.totalDeductionsPaise)}</td>
                  <td className="mono">{rupees(r.totalNetPaise)}</td>
                  <td>{r.employeeCount}</td>
                  <td><span className={r.blockers?.length ? 'text-red-600 font-semibold' : 'text-[var(--muted)]'}>{r.blockers?.length ?? 0}</span></td>
                  <td><span className={r.warnings?.length ? 'text-amber-600 font-semibold' : 'text-[var(--muted)]'}>{r.warnings?.length ?? 0}</span></td>
                  <td className="mono text-xs hidden lg:table-cell">{r.runHash?.slice(0, 12)}</td>
                </tr>
              ))}
            </TBody>
          </Table>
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
