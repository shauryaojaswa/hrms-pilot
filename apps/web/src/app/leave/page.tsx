'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { Select } from '@/components/ui/Select';
import { Skeleton } from '@/components/ui/Skeleton';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { LeaveImportCard } from './_components/LeaveImportCard';

type LeaveType = {
  id: string;
  code: string;
  name: string;
  leave_kind: string;
  annual_quota: number | null;
  accrual_frequency: string;
};
type Balance = { leaveType: LeaveType; balanceDays: number };
type Request = {
  id: string;
  employee_id: string;
  leave_type_id: string;
  start_date: string;
  end_date: string;
  days: number;
  status: string;
  reason?: string | null;
  /** The note the decision carried - the reason a request was turned down. */
  decision_note?: string | null;
};
type Employee = { id: string; employeeCode: string; fullName: string };

const KINDS = ['EARNED', 'CASUAL', 'SICK', 'MATERNITY', 'UNPAID'];
const ACCRUAL = ['YEARLY', 'MONTHLY', 'QUARTERLY', 'NONE'];

function daysBetween(start: string, end: string): number {
  if (!start || !end) return 0;
  const a = new Date(`${start}T00:00:00Z`).getTime();
  const b = new Date(`${end}T00:00:00Z`).getTime();
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return 0;
  return Math.round((b - a) / 86_400_000) + 1;
}

export default function LeavePage() {
  const [types, setTypes] = useState<LeaveType[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [employeeId, setEmployeeId] = useState('');
  const [balances, setBalances] = useState<Balance[]>([]);
  const [balanceLoading, setBalanceLoading] = useState(false);
  const [requests, setRequests] = useState<Request[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [applyOpen, setApplyOpen] = useState(false);
  const [applyForm, setApplyForm] = useState({ employeeId: '', leaveTypeId: '', startDate: '', endDate: '', reason: '' });
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);

  const [typeOpen, setTypeOpen] = useState(false);
  const [typeForm, setTypeForm] = useState({ code: '', name: '', leaveKind: 'EARNED', annualQuota: '', accrualFrequency: 'YEARLY' });
  const [typeError, setTypeError] = useState<string | null>(null);
  const [savingType, setSavingType] = useState(false);

  const [deciding, setDeciding] = useState<{ request: Request; decision: 'approve' | 'reject' } | null>(null);
  const [decisionReason, setDecisionReason] = useState('');
  const [decisionBusy, setDecisionBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [typeRes, requestRes, employeeRes] = await Promise.all([
        api.get<any>('/v1/leave/types'),
        api.get<any>('/v1/leave/requests'),
        api.get<any>('/v1/employees?page=1&pageSize=200'),
      ]);
      setTypes(typeRes?.items ?? typeRes ?? []);
      setRequests(requestRes?.items ?? requestRes ?? []);
      setEmployees(employeeRes?.items ?? []);
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : 'Leave could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const loadBalances = useCallback(async (id: string) => {
    if (!id) { setBalances([]); return; }
    setBalanceLoading(true);
    try {
      const b: any = await api.get(`/v1/leave/balance?employeeId=${encodeURIComponent(id)}`);
      setBalances(b?.items ?? b ?? []);
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : 'The balance could not be loaded.');
    } finally {
      setBalanceLoading(false);
    }
  }, []);

  useEffect(() => { void loadBalances(employeeId); }, [employeeId, loadBalances]);

  const employeeName = useMemo(() => {
    const map = new Map(employees.map((e) => [e.id, `${e.fullName} (${e.employeeCode})`]));
    return (id: string) => map.get(id) ?? id;
  }, [employees]);
  const typeName = useMemo(() => {
    const map = new Map(types.map((t) => [t.id, t.name]));
    return (id: string) => map.get(id) ?? id;
  }, [types]);

  const submitApply = async () => {
    setApplyError(null);
    if (!applyForm.employeeId || !applyForm.leaveTypeId || !applyForm.startDate || !applyForm.endDate) {
      setApplyError('Employee, leave type, start and end date are all required.');
      return;
    }
    setApplying(true);
    try {
      await api.post('/v1/leave/requests', {
        employeeId: applyForm.employeeId,
        leaveTypeId: applyForm.leaveTypeId,
        startDate: applyForm.startDate,
        endDate: applyForm.endDate,
        reason: applyForm.reason.trim() || undefined,
      });
      setApplyOpen(false);
      setApplyForm({ employeeId: '', leaveTypeId: '', startDate: '', endDate: '', reason: '' });
      await load();
      if (employeeId) await loadBalances(employeeId);
    } catch (reason: unknown) {
      setApplyError(reason instanceof Error ? reason.message : 'The request could not be raised.');
    } finally {
      setApplying(false);
    }
  };

  const submitType = async () => {
    setTypeError(null);
    if (!typeForm.code.trim() || !typeForm.name.trim()) {
      setTypeError('Code and name are required.');
      return;
    }
    setSavingType(true);
    try {
      await api.post('/v1/leave/types', {
        code: typeForm.code.trim().toUpperCase(),
        name: typeForm.name.trim(),
        leaveKind: typeForm.leaveKind,
        annualQuota: typeForm.annualQuota ? Number(typeForm.annualQuota) : null,
        accrualFrequency: typeForm.accrualFrequency,
      });
      setTypeOpen(false);
      setTypeForm({ code: '', name: '', leaveKind: 'EARNED', annualQuota: '', accrualFrequency: 'YEARLY' });
      await load();
    } catch (reason: unknown) {
      setTypeError(reason instanceof Error ? reason.message : 'The leave type could not be created.');
    } finally {
      setSavingType(false);
    }
  };

  const decide = async () => {
    if (!deciding) return;
    if (deciding.decision === 'reject' && !decisionReason.trim()) {
      setError('A reason is required to reject a leave request.');
      return;
    }
    setDecisionBusy(true);
    try {
      const body = deciding.decision === 'reject' ? { reason: decisionReason.trim() } : undefined;
      await api.post(`/v1/leave/requests/${deciding.request.id}/${deciding.decision}`, body);
      setDeciding(null);
      setDecisionReason('');
      await load();
      if (employeeId) await loadBalances(employeeId);
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : 'The request could not be updated.');
      setDeciding(null);
    } finally {
      setDecisionBusy(false);
    }
  };

  const openApply = () => {
    setApplyForm({ employeeId, leaveTypeId: types[0]?.id ?? '', startDate: '', endDate: '', reason: '' });
    setApplyError(null);
    setApplyOpen(true);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold">Leave</h1>
          <p className="text-sm text-[var(--muted)]">Types, balances and requests - the leave payroll pays for.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button onClick={openApply} disabled={types.length === 0} disabledReason={types.length === 0 ? 'Create a leave type first.' : undefined}>Raise a request</Button>
        </div>
      </div>

      {error ? <ErrorBanner message={error} onRetry={() => void load()} /> : null}

      {loading ? (
        <div className="grid gap-4 lg:grid-cols-2">
          {Array.from({ length: 2 }, (_, index) => (
            <div key={index} className="card space-y-3 p-5">
              <Skeleton className="h-4 w-1/3" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-2/3" />
            </div>
          ))}
        </div>
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            <Card
              title="Leave types"
              subtitle="What can be taken, and how much"
              actions={<Button variant="secondary" size="sm" onClick={() => setTypeOpen(true)}>New leave type</Button>}
            >
              {types.length === 0 ? (
                <EmptyState
                  title="No leave types yet"
                  description="Create a type first - a request needs one."
                  action={<Button size="sm" onClick={() => setTypeOpen(true)}>New leave type</Button>}
                />
              ) : (
                <Table>
                  <THead>
                    <TR><TH>Code</TH><TH>Name</TH><TH>Kind</TH><TH>Annual quota</TH><TH>Accrual</TH></TR>
                  </THead>
                  <TBody>
                    {types.map((t) => (
                      <TR key={t.id}>
                        <TD className="mono text-xs">{t.code}</TD>
                        <TD>{t.name}</TD>
                        <TD className="text-xs">{t.leave_kind}</TD>
                        <TD className="tabular-nums">{t.annual_quota ?? '—'}</TD>
                        <TD className="text-xs">{t.accrual_frequency}</TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              )}
            </Card>

            <Card title="Balance" subtitle="For one employee, per leave type">
              <Select
                label="Employee"
                value={employeeId}
                onChange={(event) => setEmployeeId(event.target.value)}
                options={[
                  { value: '', label: 'Choose an employee' },
                  ...employees.map((e) => ({ value: e.id, label: `${e.fullName} (${e.employeeCode})` })),
                ]}
              />
              {!employeeId ? (
                <p className="text-sm text-[var(--muted)]">Choose an employee to see their leave balance.</p>
              ) : balanceLoading ? (
                <div className="space-y-2">
                  {Array.from({ length: 3 }, (_, index) => <Skeleton key={index} className="h-5 w-full" />)}
                </div>
              ) : balances.length === 0 ? (
                <p className="text-sm text-[var(--muted)]">No balance recorded for this employee yet.</p>
              ) : (
                <Table>
                  <THead><TR><TH>Type</TH><TH className="text-right">Balance (days)</TH></TR></THead>
                  <TBody>
                    {balances.map((b) => (
                      <TR key={b.leaveType.id}>
                        <TD>{b.leaveType.name}</TD>
                        <TD className="text-right tabular-nums">{b.balanceDays}</TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              )}
            </Card>
          </div>

          <Card
            title="Requests"
            subtitle="Approve or reject a pending request here"
            actions={undefined}
          >
            {requests.length === 0 ? (
              <EmptyState
                title="No leave requests yet"
                description={types.length === 0 ? 'Create a leave type, then raise the first request.' : 'Raise a request for an employee and it appears here for approval.'}
                action={<Button size="sm" onClick={types.length === 0 ? () => setTypeOpen(true) : openApply}>{types.length === 0 ? 'New leave type' : 'Raise a request'}</Button>}
              />
            ) : (
              <Table>
                <THead>
                  <TR><TH>Employee</TH><TH>Type</TH><TH>Days</TH><TH>Period</TH><TH>Status</TH><TH>Reason</TH><TH><span className="sr-only">Actions</span></TH></TR>
                </THead>
                <TBody>
                  {requests.map((r) => (
                    <TR key={r.id}>
                      <TD className="text-sm">{employeeName(r.employee_id)}</TD>
                      <TD className="text-sm">{typeName(r.leave_type_id)}</TD>
                      <TD className="tabular-nums">{r.days}</TD>
                      <TD className="whitespace-nowrap text-xs">{formatDate(r.start_date)} – {formatDate(r.end_date)}</TD>
                      <TD><StatusBadge status={r.status} /></TD>
                      <TD className="text-xs text-[var(--muted)]">
                        {r.reason || '—'}
                        {r.status !== 'PENDING' && r.decision_note ? (
                          <span className="block">
                            <span className="font-medium">Decision: </span>
                            {r.decision_note}
                          </span>
                        ) : null}
                      </TD>
                      <TD>
                        {r.status === 'PENDING' ? (
                          <div className="flex gap-2">
                            <Button size="sm" onClick={() => setDeciding({ request: r, decision: 'approve' })}>Approve</Button>
                            <Button size="sm" variant="secondary" onClick={() => setDeciding({ request: r, decision: 'reject' })}>Reject</Button>
                          </div>
                        ) : null}
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            )}
          </Card>

          <LeaveImportCard />
        </>
      )}

      <Modal
        open={applyOpen}
        title="Raise a leave request"
        onClose={() => setApplyOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setApplyOpen(false)}>Cancel</Button>
            <Button loading={applying} onClick={() => void submitApply()}>Raise request</Button>
          </>
        }
      >
        <Select
          label="Employee"
          value={applyForm.employeeId}
          onChange={(event) => setApplyForm({ ...applyForm, employeeId: event.target.value })}
          options={[
            { value: '', label: 'Choose an employee' },
            ...employees.map((e) => ({ value: e.id, label: `${e.fullName} (${e.employeeCode})` })),
          ]}
        />
        <Select
          label="Leave type"
          value={applyForm.leaveTypeId}
          onChange={(event) => setApplyForm({ ...applyForm, leaveTypeId: event.target.value })}
          options={[
            { value: '', label: 'Choose a leave type' },
            ...types.map((t) => ({ value: t.id, label: `${t.name} (${t.code})` })),
          ]}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Start date" type="date" value={applyForm.startDate} onChange={(event) => setApplyForm({ ...applyForm, startDate: event.target.value })} />
          <Field label="End date" type="date" value={applyForm.endDate} onChange={(event) => setApplyForm({ ...applyForm, endDate: event.target.value })} />
        </div>
        <p className="mb-3 text-xs text-[var(--muted)]">
          {daysBetween(applyForm.startDate, applyForm.endDate)} day(s) · the API checks the balance and eligibility.
        </p>
        <Field label="Reason (optional)" value={applyForm.reason} onChange={(event) => setApplyForm({ ...applyForm, reason: event.target.value })} placeholder="Family function" />
        {applyError ? <ErrorBanner message={applyError} /> : null}
      </Modal>

      <Modal
        open={typeOpen}
        title="New leave type"
        onClose={() => setTypeOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setTypeOpen(false)}>Cancel</Button>
            <Button loading={savingType} onClick={() => void submitType()}>Create</Button>
          </>
        }
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Code" value={typeForm.code} onChange={(event) => setTypeForm({ ...typeForm, code: event.target.value })} placeholder="EL" />
          <Field label="Name" value={typeForm.name} onChange={(event) => setTypeForm({ ...typeForm, name: event.target.value })} placeholder="Earned leave" />
        </div>
        <Select label="Kind" value={typeForm.leaveKind} onChange={(event) => setTypeForm({ ...typeForm, leaveKind: event.target.value })} options={KINDS.map((kind) => ({ value: kind, label: kind }))} />
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Annual quota (days)" type="number" min={0} value={typeForm.annualQuota} onChange={(event) => setTypeForm({ ...typeForm, annualQuota: event.target.value })} />
          <Select label="Accrual" value={typeForm.accrualFrequency} onChange={(event) => setTypeForm({ ...typeForm, accrualFrequency: event.target.value })} options={ACCRUAL.map((a) => ({ value: a, label: a }))} />
        </div>
        {typeError ? <ErrorBanner message={typeError} /> : null}
      </Modal>

      <ConfirmDialog
        open={deciding?.decision === 'approve'}
        title="Approve this request?"
        message={deciding ? `Approving writes paid-leave attendance for ${formatDate(deciding.request.start_date)} to ${formatDate(deciding.request.end_date)} and takes ${deciding.request.days} day(s) from the balance.` : ''}
        confirmLabel="Approve"
        loading={decisionBusy}
        onConfirm={() => void decide()}
        onCancel={() => { setDeciding(null); setDecisionReason(''); }}
      />
      <Modal
        open={deciding?.decision === 'reject'}
        title="Reject this request?"
        onClose={() => { setDeciding(null); setDecisionReason(''); }}
        footer={
          <>
            <Button variant="secondary" onClick={() => { setDeciding(null); setDecisionReason(''); }}>Cancel</Button>
            <Button variant="danger" loading={decisionBusy} disabled={!decisionReason.trim()} onClick={() => void decide()}>
              Reject request
            </Button>
          </>
        }
      >
        <p className="mb-3 text-sm text-[var(--muted)]">The request is marked rejected and the balance is untouched. A reason is required.</p>
        <Field
          label="Reason for rejection"
          value={decisionReason}
          onChange={(e) => setDecisionReason(e.target.value)}
          placeholder="Explain why this request is rejected"
        />
      </Modal>
    </div>
  );
}