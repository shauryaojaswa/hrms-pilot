'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Skeleton } from '@/components/ui/Skeleton';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';

type Notice = { id: string; version: number; text: string; effective_from: string; published_at: string };
type Consent = { id: string; employee_id: string; purpose: string; notice_version: number; recorded_at: string; withdrawal_id?: string; withdrawn_at?: string; withdrawal_reason?: string };
type Request = { id: string; employee_id: string; request_type: string; status: string; requested_at: string; resolution?: any };

export default function PrivacyPage() {
  const [notices, setNotices] = useState<Notice[]>([]);
  const [consents, setConsents] = useState<Consent[]>([]);
  const [requests, setRequests] = useState<Request[]>([]);
  const [employeeId, setEmployeeId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true); setError(null);
    try {
      const n: any = await api.get('/v1/privacy/notices');
      setNotices(n?.items ?? n ?? []);
      const r: any = await api.get('/v1/privacy/requests');
      setRequests(r?.items ?? r ?? []);
    } catch (e: any) { setError(e?.message ?? 'Failed'); }
    finally { setLoading(false); }
  };

  const loadConsents = async () => {
    if (!employeeId) return;
    try {
      const c: any = await api.get(`/v1/privacy/consents?employeeId=${employeeId}`);
      setConsents(c?.items ?? c ?? []);
    } catch (e: any) { setError(e?.message ?? 'Failed'); }
  };

  useEffect(() => { load(); }, []);

  return (
    <div className="p-4 space-y-4">
      <h1 className="text-xl font-semibold">Privacy (DPDP Act 2023)</h1>
      {error && <ErrorBanner message={error} />}
      {loading ? <Skeleton className="h-12" /> : (
        <>
          <Card>
            <h2 className="font-medium mb-2">Notice versions</h2>
            {notices.length === 0 ? <EmptyState title="No notices" /> : (
              <table className="table">
                <thead><tr><th>Version</th><th>Effective from</th><th>Published at</th><th>Text</th></tr></thead>
                <tbody>
                  {notices.map((n) => (
                    <tr key={n.id}><td>{n.version}</td><td>{n.effective_from}</td><td>{n.published_at}</td><td>{n.text}</td></tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>

          <Card>
            <h2 className="font-medium mb-2">Consent record for an employee</h2>
            <div className="flex gap-2 mb-2">
              <input className="border rounded p-2 flex-1" placeholder="Employee ID" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} />
              <Button onClick={loadConsents}>Load</Button>
            </div>
            {consents.length > 0 && (
              <table className="table">
                <thead><tr><th>Purpose</th><th>Notice version</th><th>Recorded at</th><th>Withdrawn</th></tr></thead>
                <tbody>
                  {consents.map((c) => (
                    <tr key={c.id}>
                      <td>{c.purpose}</td>
                      <td>{c.notice_version}</td>
                      <td>{c.recorded_at}</td>
                      <td>{c.withdrawn_at ? `${c.withdrawn_at} — ${c.withdrawal_reason}` : 'active'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>

          <Card>
            <h2 className="font-medium mb-2">Data-subject request queue</h2>
            {requests.length === 0 ? <EmptyState title="No requests" /> : (
              <table className="table">
                <thead><tr><th>Type</th><th>Employee</th><th>Status</th><th>Requested at</th><th>Resolution</th></tr></thead>
                <tbody>
                  {requests.map((r) => (
                    <tr key={r.id}>
                      <td>{r.request_type}</td>
                      <td>{r.employee_id}</td>
                      <td><Badge>{r.status}</Badge></td>
                      <td>{r.requested_at}</td>
                      <td>{r.resolution ? JSON.stringify(r.resolution) : '-'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        </>
      )}
    </div>
  );
}