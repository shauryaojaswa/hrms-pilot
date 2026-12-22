'use client';

import { Fragment, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { rupees } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Skeleton } from '@/components/ui/Skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Select } from '@/components/ui/Select';
import { LineTable } from '../_components/LineTable';
import { TotalsCards } from '../_components/TotalsCards';
import type { PayrollRunResult, PayrollResult } from '../_components/types';

export default function PreviewPage() {
  const [employees, setEmployees] = useState<any[]>([]);
  const [loadingEmps, setLoadingEmps] = useState(true);
  const [selected, setSelected] = useState<string[]>([]);
  const [periodStart, setPeriodStart] = useState('');
  const [periodEnd, setPeriodEnd] = useState('');
  const [financialYear, setFinancialYear] = useState('');
  const [result, setResult] = useState<PayrollRunResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const res: any = await api.get('/v1/employees?pageSize=200');
        setEmployees(res?.items ?? res ?? []);
      } catch (e: any) {
        setError(e?.message ?? 'Failed to load employees');
      } finally {
        setLoadingEmps(false);
      }
    })();
  }, []);

  const toggle = (id: string) => {
    setSelected((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);
  };

  const runPreview = async () => {
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const body: any = { period: { periodStart, periodEnd, financialYear } };
      if (selected.length > 0) body.employeeIds = selected;
      const res: any = await api.post('/v1/payroll/preview', body);
      setResult(res as PayrollRunResult);
    } catch (e: any) {
      setError(e?.message ?? 'Preview failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="p-4 space-y-4">
      <div className="row">
        <h1 className="text-xl font-semibold">Payroll preview</h1>
        <Badge tone="warning">Writes nothing</Badge>
      </div>
      <div className="text-sm text-muted">This calculates payroll without writing any run. Safe to experiment.</div>

      <Card>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <Field label="Period start"><input className="input" value={periodStart} onChange={(e) => setPeriodStart(e.target.value)} placeholder="2026-04-01" /></Field>
          <Field label="Period end"><input className="input" value={periodEnd} onChange={(e) => setPeriodEnd(e.target.value)} placeholder="2026-04-30" /></Field>
          <Field label="Financial year"><input className="input" value={financialYear} onChange={(e) => setFinancialYear(e.target.value)} placeholder="2026-27" /></Field>
        </div>
      </Card>

      <Card>
        <h2 className="mb-2 font-semibold">Select employees</h2>
        {loadingEmps ? <Skeleton className="h-24" /> : (
          <div className="max-h-60 overflow-auto grid grid-cols-1 md:grid-cols-2 gap-1">
            {employees.map((e: any) => (
              <label key={e.id} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={selected.includes(e.id)} onChange={() => toggle(e.id)} />
                <span className="mono text-xs">{e.employeeCode}</span>
                <span>{e.fullName}</span>
              </label>
            ))}
          </div>
        )}
        {employees.length === 0 && !loadingEmps && <EmptyState title="No employees" />}
      </Card>

      <div className="row">
        <Button variant="primary" onClick={runPreview} disabled={loading}>{loading ? 'Calculating…' : 'Preview'}</Button>
      </div>

      {error && <ErrorBanner message={error} />}

      {result && (
        <div className="space-y-4">
          <TotalsCards
            gross={result.totals.totalGrossPaise}
            deductions={result.totals.totalDeductionsPaise}
            net={result.totals.totalNetPaise}
            employer={result.totals.totalEmployerPaise}
            employees={result.results.length}
          />
          {result.blockers?.length > 0 && (
            <Card>
              <h3 className="font-semibold mb-2 text-red-600">Blockers</h3>
              <ul className="text-sm space-y-1">
                {result.blockers.map((b, i) => <li key={i}>{b.employeeCode}: {b.code} — {b.message}</li>)}
              </ul>
            </Card>
          )}
          {result.warnings?.length > 0 && (
            <Card>
              <h3 className="font-semibold mb-2 text-amber-600">Warnings</h3>
              <ul className="text-sm space-y-1">
                {result.warnings.map((w, i) => <li key={i}>{w.employeeCode}: {w.code} — {w.message}</li>)}
              </ul>
            </Card>
          )}
          <Card>
            <div className="overflow-x-auto">
            <table className="table">
              <thead>
                <tr><th>Code</th><th>Gross</th><th>Deductions</th><th>Net</th><th>Payable days</th><th>LOP days</th><th></th></tr>
              </thead>
              <tbody>
                {result.results.map((r: PayrollResult) => (
                  <Fragment key={r.employeeId}>
                    <tr>
                      <td className="mono text-xs">{r.employeeCode}</td>
                      <td className="mono">{rupees(r.grossPaise)}</td>
                      <td className="mono">{rupees(r.employeeDeductionsPaise)}</td>
                      <td className="mono">{rupees(r.netPaise)}</td>
                      <td>{r.payableDays}</td>
                      <td>{r.lopDays}</td>
                      <td>
                        <Button className="text-xs" onClick={() => setExpanded(expanded === r.employeeId ? null : r.employeeId)}>
                          {expanded === r.employeeId ? 'Hide' : 'Lines & trace'}
                        </Button>
                      </td>
                    </tr>
                    {expanded === r.employeeId && (
                      <tr>
                        <td colSpan={7} className="bg-gray-50">
                          <LineTable lines={r.lines} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}
