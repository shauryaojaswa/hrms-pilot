'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { Skeleton } from '@/components/ui/Skeleton';
import { formatDate } from '@/lib/format';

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
  const [period] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  });
  const [acting, setActing] = useState<string | null>(null);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [rejecting, setRejecting] = useState<Approval | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [bulkConfirm, setBulkConfirm] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);

  async function load() {
    setLoading(true);
    setError(null);
    setForbidden(false);
    try {
      const t: any = await api.get(`/v1/manager/team?period=${period}`);
      setTeam(t);
      const a: any = await api.get('/v1/manager/approvals');
      setApprovals((a?.items ?? []) as Approval[]);
      setSelected({});
    } catch (e: any) {
      const msg = e?.message ?? 'Failed to load';
      if (/forbidden|403/i.test(msg)) setForbidden(true);
      else setError(msg);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, [period]);

  async function act(item: Approval, action: 'approve' | 'reject', reason?: string) {
    setActing(item.id);
    try {
      const path = item.kind === 'leave'
        ? `/v1/leave/requests/${item.id}/${action === 'approve' ? 'approve' : 'reject'}`
        : `/v1/attendance/regularizations/${item.id}/${action === 'approve' ? 'approve' : 'reject'}`;
      await api.post(path, action === 'reject' ? { note: reason } : undefined);
      await load();
    } catch (e: any) {
      setError(e?.message ?? 'Action failed');
    } finally {
      setActing(null);
    }
  }

  const grouped = useMemo(() => {
    const map = new Map<string, Approval[]>();
    for (const item of approvals) {
      const key = item.kind || 'other';
      const arr = map.get(key) ?? [];
      arr.push(item);
      map.set(key, arr);
    }
    return Array.from(map.entries());
  }, [approvals]);

  const selectedItems = approvals.filter((a) => selected[a.id]);

  const toggleGroup = (items: Approval[], checked: boolean) => {
    setSelected((prev) => {
      const next = { ...prev };
      for (const item of items) next[item.id] = checked;
      return next;
    });
  };

  const bulkApprove = async () => {
    setBulkBusy(true);
    try {
      for (const item of selectedItems) {
        const path = item.kind === 'leave'
          ? `/v1/leave/requests/${item.id}/approve`
          : `/v1/attendance/regularizations/${item.id}/approve`;
        await api.post(path);
      }
      setBulkConfirm(false);
      await load();
    } catch (e: any) {
      setError(e?.message ?? 'Bulk approve failed');
    } finally {
      setBulkBusy(false);
    }
  };

  const heading = <h1 className="text-xl font-semibold">My team</h1>;

  if (loading)
    return (
      <div className="space-y-4">
        {heading}
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  if (forbidden)
    return (
      <div className="space-y-4">
        {heading}
        <ErrorBanner message="You do not have permission to view this page." />
      </div>
    );
  if (error)
    return (
      <div className="space-y-4">
        {heading}
        <ErrorBanner message={error} onRetry={() => void load()} />
      </div>
    );

  if (!team?.isManager) {
    return (
      <div className="space-y-4">
        {heading}
        <EmptyState
          title="You are not a manager"
          description="No direct reports are assigned to you. A manager sees their team here when an administrator assigns direct reports."
          action={<Link className="btn btn-secondary" href="/admin">Go to admin</Link>}
        />
        <p className="text-xs text-[var(--muted)]">If you should be a manager, ask an administrator to assign your direct reports.</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div>
        {heading}
        <p className="text-sm text-[var(--muted)]">Your direct reports and the requests waiting for your decision.</p>
      </div>

      <Card title={`Team (${team.reports.length})`} subtitle="Direct reports assigned to you">
        {team.reports.length === 0 ? (
          <EmptyState
            title="No direct reports"
            description="No direct reports are assigned to you. An administrator assigns direct reports."
            action={<Link className="btn btn-secondary" href="/admin">Go to admin</Link>}
          />
        ) : (
          <div className="overflow-x-auto">
          <table className="table">
            <thead><tr><th>Code</th><th>Name</th><th>Attendance</th><th>Pending</th></tr></thead>
            <tbody>
              {team.reports.map((r) => (
                <tr key={r.employee.id}>
                  <td className="mono text-xs">{r.employee.employeeCode}</td>
                  <td>{r.employee.fullName}</td>
                  <td className="text-xs">{Object.entries(r.attendanceSummary).map(([k, v]) => `${k}: ${v}`).join(', ') || '—'}</td>
                  <td className="tabular-nums">{r.pendingItems}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </Card>

      <Card
        title={`Approval inbox (${approvals.length})`}
        subtitle="Grouped by request type. Money/pay-affecting items need a second confirmation when approving in bulk."
        actions={
          <Button
            variant="secondary"
            disabled={selectedItems.length === 0}
            disabledReason={selectedItems.length === 0 ? 'Select at least one request to bulk approve.' : undefined}
            onClick={() => setBulkConfirm(true)}
          >
            Bulk approve ({selectedItems.length})
          </Button>
        }
      >
        {approvals.length === 0 ? (
          <EmptyState title="Nothing pending" description="There are no requests waiting for your approval." />
        ) : (
          <div className="space-y-4">
            {grouped.map(([kind, items]) => {
              const allSelected = items.length > 0 && items.every((i) => selected[i.id]);
              return (
                <div key={kind} className="rounded-lg border border-[var(--border)]">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--background)] px-3 py-2">
                    <div className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        aria-label={`Select all ${kind} requests`}
                        checked={allSelected}
                        onChange={(e) => toggleGroup(items, e.target.checked)}
                      />
                      <span className="text-sm font-medium capitalize">{kind}</span>
                      <Badge tone="warning">Affects pay/attendance</Badge>
                    </div>
                    <span className="text-xs text-[var(--muted)]">{items.length} pending</span>
                  </div>
                  <div className="overflow-x-auto">
                  <table className="table">
                    <thead><tr><th><span className="sr-only">Select</span></th><th>Employee</th><th>Dates</th><th>Reason</th><th>Actions</th></tr></thead>
                    <tbody>
                      {items.map((a) => (
                        <tr key={a.id}>
                          <td>
                            <input
                              type="checkbox"
                              aria-label={`Select ${a.employeeName ?? a.employeeCode ?? a.id}`}
                              checked={Boolean(selected[a.id])}
                              onChange={(e) => setSelected((prev) => ({ ...prev, [a.id]: e.target.checked }))}
                            />
                          </td>
                          <td>{a.employeeName ?? a.employeeCode ?? a.employeeId}</td>
                          <td className="text-xs">{a.kind === 'leave' ? `${formatDate(a.startDate)} to ${formatDate(a.endDate)}` : formatDate(a.date)}</td>
                          <td className="text-xs text-[var(--muted)]">{a.reason ?? '—'}</td>
                          <td>
                            <div className="flex flex-wrap gap-2">
                              <Button size="sm" onClick={() => void act(a, 'approve')} disabled={acting === a.id} loading={acting === a.id}>Approve</Button>
                              <Button size="sm" variant="secondary" onClick={() => { setRejectReason(''); setRejecting(a); }} disabled={acting === a.id}>Reject</Button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <Modal
        open={rejecting !== null}
        title="Reject request"
        onClose={() => { setRejecting(null); setRejectReason(''); }}
        footer={
          <>
            <Button variant="secondary" onClick={() => { setRejecting(null); setRejectReason(''); }}>Cancel</Button>
            <Button
              variant="danger"
              disabled={!rejectReason.trim()}
              loading={acting === rejecting?.id}
              onClick={async () => {
                if (!rejecting || !rejectReason.trim()) return;
                await act(rejecting, 'reject', rejectReason.trim());
                setRejecting(null);
                setRejectReason('');
              }}
            >
              Reject request
            </Button>
          </>
        }
      >
        <p className="mb-3 text-sm text-[var(--muted)]">A reason is required. The requester will see the decision state.</p>
        <Field label="Reason for rejection" value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} placeholder="Explain why this request is rejected" />
      </Modal>

      <ConfirmDialog
        open={bulkConfirm}
        title={`Approve ${selectedItems.length} request(s)?`}
        message="These requests affect pay or attendance. Approving will apply each decision. This is a second confirmation for a money/pay-affecting bulk action."
        confirmLabel="Approve selected"
        loading={bulkBusy}
        onConfirm={() => void bulkApprove()}
        onCancel={() => setBulkConfirm(false)}
      />
    </div>
  );
}
