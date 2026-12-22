'use client';

import { useState } from 'react';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Skeleton } from '@/components/ui/Skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { MonthPicker } from '@/components/ui/MonthPicker';
import { usePeriod } from '@/components/layout/PeriodContext';
import { monthLabel } from '@/lib/format';

type Finding = {
  employeeId: string | null;
  employeeCode: string | null;
  severity: 'BLOCKER' | 'WARNING';
  code: string;
  message: string;
  action: string;
};

type Report = {
  reportId: string;
  period: string;
  runAt: string;
  summary: { employeeCount: number; readyCount: number; notReadyCount: number; byFinding: Record<string, number> };
  findings: Finding[];
};

export default function ValidationPage() {
  // The shell owns the month - the top bar's selector is the one source of
  // truth. This page used to keep its own free-text YYYY-MM input, which
  // could disagree with the bar and accepted "13" or "abc".
  const { period, setPeriod, year, month } = usePeriod();
  const [report, setReport] = useState<Report | null>(null);
  const [history, setHistory] = useState<Report[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setLoading(true); setError(null);
    try {
      const r: any = await api.get(`/v1/validation/report?period=${period}`);
      setReport(r);
      const h: any = await api.get('/v1/validation/reports');
      setHistory(Array.isArray(h) ? h : h?.items ?? []);
    } catch (e: any) { setError(e?.message ?? 'Failed'); }
    finally { setLoading(false); }
  };

  const loadHistory = async () => {
    try {
      const h: any = await api.get('/v1/validation/reports');
      setHistory(Array.isArray(h) ? h : h?.items ?? []);
    } catch (e: any) { setError(e?.message ?? 'Failed'); }
  };

  return (
    <div className="p-4 space-y-4">
      <h1 className="text-xl font-semibold">Pre-flight validation</h1>
      {error && <ErrorBanner message={error} />}
      <Card>
        <div className="flex gap-2 mb-2 items-end">
          {/* The same month picker as the top bar, bound to the same state,
              and the action names the month so a check cannot be mistaken
              for another month's. */}
          <MonthPicker value={period} onChange={setPeriod} ariaLabel="Validation month" />
          <Button onClick={run} disabled={loading}>Check {monthLabel(year, month)}</Button>
          <Button onClick={loadHistory}>History</Button>
        </div>
      </Card>
      {loading && <Skeleton className="h-12" />}
      {report && (
        <>
          <Card>
            <h2 className="font-medium mb-2">Summary</h2>
            <p>Employees: {report.summary.employeeCount} · Ready: {report.summary.readyCount} · Not ready: {report.summary.notReadyCount}</p>
            <ul className="text-sm">
              {Object.entries(report.summary.byFinding).map(([code, n]) => (
                <li key={code}>{code}: {n}</li>
              ))}
            </ul>
          </Card>
          <Card>
            <h2 className="font-medium mb-2">Findings by employee</h2>
            {report.findings.length === 0 ? <EmptyState title="Nothing to fix" /> : (
              <table className="table">
                <thead><tr><th>Employee</th><th>Severity</th><th>Code</th><th>What is wrong</th><th>What to do</th></tr></thead>
                <tbody>
                  {report.findings.map((f, i) => (
                    <tr key={i}>
                      <td>{f.employeeCode ?? '-'}</td>
                      <td><Badge>{f.severity}</Badge></td>
                      <td>{f.code}</td>
                      <td>{f.message}</td>
                      <td>{f.action}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        </>
      )}
      {history.length > 0 && (
        <Card>
          <h2 className="font-medium mb-2">Stored reports</h2>
          <table className="table">
            <thead><tr><th>Period</th><th>Run at</th><th>Ready</th><th>Findings</th></tr></thead>
            <tbody>
              {history.map((h) => (
                <tr key={h.reportId}>
                  <td>{h.period}</td>
                  <td>{h.runAt}</td>
                  <td>{h.summary?.readyCount}</td>
                  <td>{h.findings?.length ?? 0}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}