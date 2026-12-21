'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Skeleton } from '@/components/ui/Skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';

type Report = {
  employee: { id: string; employeeCode: string; fullName: string };
  attendanceSummary: Record<string, number>;
  pendingItems: number;
};

type Approval = {
  kind: string;
  id: string;
  employeeId: string;
  employeeName: string | null;
  employeeCode: string | null;
  startDate?: string;
  endDate?: string;
  days?: number;
  date?: string;
  requestedStatus?: string;
  reason?: string;
};

export default function ManagerPage() {
  const [team, setTeam] = useState<{ isManager: boolean; reports: Report[] } | null>(null);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [period, setPeriod] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  });
  const [acting, setActing] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    setError(null);
    setForbidden(false);
    try {
      const t: any = await api.get(`/v1/manager/team?period=${period}`);
      setTeam(t);
      const a: any = await api.get('/v1/manager/approvals');
      setApprovals((a?.items ?? []) as Approval[]);
    } catch (e: any) {
      const msg = e?.message ?? 'Failed to load';
      if (/forbidden|403/i.test(msg)) setForbidden(true);
      else setError(msg);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(); }, [period]);

  async function act(item: Approval, action: 'approve' | 'reject') {
    setActing(item.id);
    try {
      const path = item.kind === 'leave'
        ? `/v1/leave/requests/${item.id}/${action === 'approve' ? 'approve' : 'reject'}`
        : `/v1/attendance/regularizations/${item.id}/${action === 'approve' ? 'approve' : 'reject'}`;
      await api.post(path, { note: action === 'reject' ? 'Rejected by manager' : undefined });
      await load();
    } catch (e: any) {
      setError(e?.message ?? 'Action failed');
    } finally {
      setActing(null);
    }
  }

  // Every state of this page carries its heading. A page with no heading at
  // all - the "not a manager" state was one - gives a screen-reader user
  // nothing to navigate by and looks unfinished to everyone else.
  const heading = <h1 className="text-xl font-semibold">Manager</h1>;

  if (loading)
    return (
      <div className="p-4 space-y-4">
        {heading}
        <Skeleton className="h-12" />
      </div>
    );
  if (forbidden)
    return (
      <div className="p-4 space-y-4">
        {heading}
        <ErrorBanner message="You do not have permission to view this page." />
      </div>
    );
  if (error)
    return (
      <div className="p-4 space-y-4">
        {heading}
        <ErrorBanner message={error} />
      </div>
    );

  if (!team?.isManager) {
    return (
      <div className="p-4 space-y-4">
        {heading}
        <EmptyState title="You are not a manager" description="No direct reports are assigned to you." />
      </div>
    );
  }

  return (
    <div className="p-4 space-y-4">
      {heading}

      <Card>
        <h2 className="font-medium mb-2">Team ({team.reports.length})</h2>
        {team.reports.length === 0 ? <EmptyState title="No direct reports" /> : (
          <table className="table">
            <thead><tr><th>Code</th><th>Name</th><th>Attendance</th><th>Pending</th></tr></thead>
            <tbody>
              {team.reports.map((r) => (
                <tr key={r.employee.id}>
                  <td>{r.employee.employeeCode}</td>
                  <td>{r.employee.fullName}</td>
                  <td>{Object.entries(r.attendanceSummary).map(([k, v]) => `${k}: ${v}`).join(', ') || '—'}</td>
                  <td>{r.pendingItems}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Card>
        <h2 className="font-medium mb-2">Approval inbox ({approvals.length})</h2>
        {approvals.length === 0 ? <EmptyState title="Nothing pending" /> : (
          <table className="table">
            <thead><tr><th>Type</th><th>Employee</th><th>Dates</th><th>Reason</th><th></th></tr></thead>
            <tbody>
              {approvals.map((a) => (
                <tr key={a.id}>
                  <td><Badge>{a.kind}</Badge></td>
                  <td>{a.employeeName ?? a.employeeCode ?? a.employeeId}</td>
                  <td>{a.kind === 'leave' ? `${a.startDate} → ${a.endDate}` : a.date}</td>
                  <td>{a.reason ?? '—'}</td>
                  <td className="space-x-2">
                    <Button onClick={() => act(a, 'approve')} disabled={acting === a.id}>Approve</Button>
                    <Button variant="secondary" onClick={() => act(a, 'reject')} disabled={acting === a.id}>Reject</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}