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
  const { period, setPeriod, year, month } = usePeriod();
  const [report, setReport] = useState<Report | null>(null);
  const [history, setHistory] = useState<Report[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'findings' | 'history'>('findings');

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
      setTab('history');
    } catch (e: any) { setError(e?.message ?? 'Failed'); }
  };

  return (
    <div className="p-4 space-y-4">
      <h1 className="text-xl font-semibold">Pre-flight validation</h1>
      {error && <ErrorBanner message={error} />}
      <Card>
        <div className="flex gap-2 mb-2 items-end flex-wrap">
          <MonthPicker label="Period" value={period} onChange={setPeriod} />
          <Button onClick={run} disabled={loading}>Check {monthLabel(year, month)}</Button>
        </div>
      </Card>
      <div className="flex gap-2 border-b border-[var(--border)]">
        <button type="button" className={`px-3 py-1.5 text-sm ${tab === 'findings' ? 'border-b-2 border-[var(--accent)] text-[var(--accent)]' : 'text-[var(--muted)]'}`} onClick={() => setTab('findings')}>Findings</button>
        {/* One control called History, not two: a button that loads the history
            AND a tab that shows it were the same action twice, and a person
            (or a journey) could not tell which one to press. The tab loads it. */}
        <button
          type="button"
          className={`px-3 py-1.5 text-sm ${tab === 'history' ? 'border-b-2 border-[var(--accent)] text-[var(--accent)]' : 'text-[var(--muted)]'}`}
          onClick={() => void loadHistory()}
        >
          History
        </button>
      </div>
      {loading && <Skeleton className="h-12" />}
      {tab === 'findings' && report && (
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
          {(['BLOCKER','WARNING'] as const).map((sev) => {
            const fs = report.findings.filter((f) => f.severity === sev);
            if (fs.length === 0) return null;
            return (
              <Card key={sev}>
                <h2 className="font-medium mb-2">{sev === 'BLOCKER' ? 'Blockers' : 'Warnings'} ({fs.length})</h2>
                <div className="overflow-x-auto">
                <table className="table">
                  <thead><tr><th>Employee</th><th>Code</th><th>What is wrong</th><th>What to do</th><th></th></tr></thead>
                  <tbody>
                    {fs.map((f, i) => (
                      <tr key={i}>
                        <td>{f.employeeCode ?? '-'}</td>
                        <td>{f.code}</td>
                        <td>{f.message}</td>
                        <td>{f.action}</td>
                        <td>
                          {f.employeeId ? (
                            <a className="text-xs text-[var(--accent)] underline" href={`/employees/${f.employeeId}`}>Open resolver</a>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              </Card>
            );
          })}
          {report.findings.length === 0 && <EmptyState title="Nothing to fix" />}
        </>
      )}
      {tab === 'history' && (
        <Card>
          <h2 className="font-medium mb-2">Stored reports</h2>
          {history.length === 0 ? <EmptyState title="No stored reports" /> : (
            <div className="overflow-x-auto">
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
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
