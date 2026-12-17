'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Skeleton } from '@/components/ui/Skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';

type LeaveType = { id: string; code: string; name: string; leave_kind: string; annual_quota: number | null; accrual_frequency: string };
type Balance = { leaveType: LeaveType; balanceDays: number };
type Request = { id: string; employee_id: string; leave_type_id: string; start_date: string; end_date: string; days: number; status: string };

export default function LeavePage() {
  const [types, setTypes] = useState<LeaveType[]>([]);
  const [employeeId, setEmployeeId] = useState('');
  const [balances, setBalances] = useState<Balance[]>([]);
  const [requests, setRequests] = useState<Request[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadTypes = async () => {
    const t: any = await api.get('/v1/leave/types');
    setTypes(t?.items ?? t ?? []);
  };
  const loadBalances = async () => {
    if (!employeeId) return;
    const b: any = await api.get(`/v1/leave/balance?employeeId=${employeeId}`);
    setBalances(b?.items ?? b ?? []);
  };
  const loadRequests = async () => {
    const r: any = await api.get('/v1/leave/requests');
    setRequests(r?.items ?? r ?? []);
  };

  useEffect(() => { (async () => { try { await Promise.all([loadTypes(), loadRequests()]); } catch (e: any) { setError(e?.message ?? 'Failed'); } finally { setLoading(false); } })(); }, []);

  return (
    <div className="p-4 space-y-4">
      <h1 className="text-xl font-semibold">Leave</h1>
      {error && <ErrorBanner message={error} />}
      {loading ? <Skeleton className="h-12" /> : (
        <>
          <Card>
            <h2 className="font-medium mb-2">Leave types</h2>
            {types.length === 0 ? <EmptyState title="No leave types" /> : (
              <table className="table">
                <thead><tr><th>Code</th><th>Name</th><th>Kind</th><th>Annual quota</th><th>Accrual</th></tr></thead>
                <tbody>{types.map((t) => (
                  <tr key={t.id}><td>{t.code}</td><td>{t.name}</td><td>{t.leave_kind}</td><td>{t.annual_quota ?? '-'}</td><td>{t.accrual_frequency}</td></tr>
                ))}</tbody>
              </table>
            )}
          </Card>
          <Card>
            <h2 className="font-medium mb-2">Balance</h2>
            <div className="flex gap-2 mb-2">
              <input className="border rounded p-2 flex-1" placeholder="Employee ID" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} />
              <button className="border rounded px-3" onClick={loadBalances}>Load</button>
            </div>
            {balances.length > 0 && (
              <table className="table">
                <thead><tr><th>Type</th><th>Balance (days)</th></tr></thead>
                <tbody>{balances.map((b) => (
                  <tr key={b.leaveType.id}><td>{b.leaveType.name}</td><td>{b.balanceDays}</td></tr>
                ))}</tbody>
              </table>
            )}
          </Card>
          <Card>
            <h2 className="font-medium mb-2">Requests</h2>
            {requests.length === 0 ? <EmptyState title="No requests" /> : (
              <table className="table">
                <thead><tr><th>Employee</th><th>Type</th><th>Days</th><th>Period</th><th>Status</th></tr></thead>
                <tbody>{requests.map((r) => (
                  <tr key={r.id}><td>{r.employee_id}</td><td>{r.leave_type_id}</td><td>{r.days}</td><td>{r.start_date}..{r.end_date}</td><td><Badge>{r.status}</Badge></td></tr>
                ))}</tbody>
              </table>
            )}
          </Card>
        </>
      )}
    </div>
  );
}