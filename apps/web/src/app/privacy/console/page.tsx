'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { formatDate, formatDateTime } from '@/lib/format';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import { Select } from '@/components/ui/Select';
import { Skeleton } from '@/components/ui/Skeleton';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';

type Notice = { id: string; version: number; text: string; effective_from: string; published_at: string };
type Consent = { id: string; employee_id: string; purpose: string; notice_version: number; recorded_at: string; withdrawal_id?: string; withdrawn_at?: string; withdrawal_reason?: string };
type Request = { id: string; employee_id: string; request_type: string; status: string; requested_at: string; resolution?: any };
type Employee = { id: string; employeeCode: string; fullName: string };

/** A resolution is JSON of any shape; render it as words, never as a blob. */
function Value({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span>—</span>;
  if (Array.isArray(value)) {
    return (
      <ul className="list-disc pl-4">
        {value.map((item, index) => <li key={index}><Value value={item} /></li>)}
      </ul>
    );
  }
  if (typeof value === 'object') {
    return (
      <dl className="space-y-1">
        {Object.entries(value as Record<string, unknown>).map(([key, item]) => (
          <div key={key}>
            <dt className="text-xs font-medium">{key}</dt>
            <dd className="text-xs text-[var(--muted)]"><Value value={item} /></dd>
          </div>
        ))}
      </dl>
    );
  }
  return <span>{String(value)}</span>;
}

export default function PrivacyPage() {
  const [notices, setNotices] = useState<Notice[]>([]);
  const [consents, setConsents] = useState<Consent[]>([]);
  const [purposes, setPurposes] = useState<string[]>([]);
  const [requests, setRequests] = useState<Request[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [employeeId, setEmployeeId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [consentOpen, setConsentOpen] = useState(false);
  const [consentForm, setConsentForm] = useState({ purpose: '', noticeId: '', method: 'WRITTEN' });
  const [consentError, setConsentError] = useState<string | null>(null);
  const [savingConsent, setSavingConsent] = useState(false);

  const [withdrawing, setWithdrawing] = useState<Consent | null>(null);
  const [withdrawForm, setWithdrawForm] = useState({ reason: '', effect: '' });
  const [withdrawError, setWithdrawError] = useState<string | null>(null);
  const [withdrawBusy, setWithdrawBusy] = useState(false);

  const [requestOpen, setRequestOpen] = useState(false);
  const [requestForm, setRequestForm] = useState({ employeeId: '', requestType: 'ACCESS' });
  const [requestError, setRequestError] = useState<string | null>(null);
  const [savingRequest, setSavingRequest] = useState(false);

  const [resolving, setResolving] = useState<Request | null>(null);
  const [resolveForm, setResolveForm] = useState({ status: 'IN_PROGRESS', reason: '' });
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [resolveBusy, setResolveBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [noticeRes, requestRes, employeeRes] = await Promise.all([
        api.get<any>('/v1/privacy/notices'),
        api.get<any>('/v1/privacy/requests'),
        api.get<any>('/v1/employees?page=1&pageSize=200'),
      ]);
      setNotices(noticeRes?.items ?? noticeRes ?? []);
      setRequests(requestRes?.items ?? requestRes ?? []);
      setEmployees(employeeRes?.items ?? []);
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : 'The privacy console could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadConsents = useCallback(async (id: string) => {
    if (!id) { setConsents([]); return; }
    try {
      const c: any = await api.get(`/v1/privacy/consents?employeeId=${encodeURIComponent(id)}`);
      setConsents(c?.items ?? c ?? []);
      setPurposes(c?.purposes ?? []);
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : 'The consents could not be loaded.');
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { void loadConsents(employeeId); }, [employeeId, loadConsents]);

  const employeeName = useMemo(() => {
    const map = new Map(employees.map((e) => [e.id, `${e.fullName} (${e.employeeCode})`]));
    return (id: string) => map.get(id) ?? id;
  }, [employees]);

  const recordConsent = async () => {
    setConsentError(null);
    if (!employeeId || !consentForm.purpose || !consentForm.noticeId) {
      setConsentError('Choose an employee above, a purpose and a notice version.');
      return;
    }
    setSavingConsent(true);
    try {
      await api.post('/v1/privacy/consents', {
        employeeId,
        purpose: consentForm.purpose,
        noticeId: consentForm.noticeId,
        method: consentForm.method.trim() || undefined,
      });
      setConsentOpen(false);
      await loadConsents(employeeId);
    } catch (reason: unknown) {
      setConsentError(reason instanceof Error ? reason.message : 'The consent could not be recorded.');
    } finally {
      setSavingConsent(false);
    }
  };

  const withdraw = async () => {
    if (!withdrawing) return;
    setWithdrawError(null);
    if (!withdrawForm.reason.trim() || !withdrawForm.effect.trim()) {
      setWithdrawError('A reason and the effect on the employee are both required.');
      return;
    }
    setWithdrawBusy(true);
    try {
      await api.post('/v1/privacy/consents/withdraw', {
        consentId: withdrawing.id,
        reason: withdrawForm.reason.trim(),
        effect: withdrawForm.effect.trim(),
      });
      setWithdrawing(null);
      await loadConsents(employeeId);
    } catch (reason: unknown) {
      setWithdrawError(reason instanceof Error ? reason.message : 'The consent could not be withdrawn.');
    } finally {
      setWithdrawBusy(false);
    }
  };

  const raiseRequest = async () => {
    setRequestError(null);
    if (!requestForm.employeeId) {
      setRequestError('Choose an employee.');
      return;
    }
    setSavingRequest(true);
    try {
      await api.post('/v1/privacy/requests', {
        employeeId: requestForm.employeeId,
        requestType: requestForm.requestType,
      });
      setRequestOpen(false);
      await load();
    } catch (reason: unknown) {
      setRequestError(reason instanceof Error ? reason.message : 'The request could not be raised.');
    } finally {
      setSavingRequest(false);
    }
  };

  const resolve = async () => {
    if (!resolving) return;
    setResolveError(null);
    setResolveBusy(true);
    try {
      await api.post(`/v1/privacy/requests/${resolving.id}/resolve`, {
        status: resolveForm.status,
        resolution: resolveForm.reason.trim() ? { reason: resolveForm.reason.trim() } : undefined,
      });
      setResolving(null);
      await load();
    } catch (reason: unknown) {
      setResolveError(reason instanceof Error ? reason.message : 'The request could not be resolved.');
    } finally {
      setResolveBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-semibold">Privacy (DPDP Act 2023)</h1>
        <p className="text-sm text-[var(--muted)]">Notice versions, consent records and data-subject requests.</p>
      </div>
      {error ? <ErrorBanner message={error} onRetry={() => void load()} /> : null}
      {loading ? (
        <div className="space-y-4">
          {Array.from({ length: 3 }, (_, index) => (
            <div key={index} className="card space-y-3 p-5">
              <Skeleton className="h-4 w-1/4" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-2/3" />
            </div>
          ))}
        </div>
      ) : (
        <>
          <Card title="Notice versions" subtitle="What the employee was asked to consent to">
            {notices.length === 0 ? (
              <EmptyState title="No notices" description="Publish a notice version before recording a consent." />
            ) : (
              <Table>
                <THead><TR><TH>Version</TH><TH>Effective from</TH><TH>Published at</TH><TH>Text</TH></TR></THead>
                <TBody>
                  {notices.map((n) => (
                    <TR key={n.id}>
                      <TD className="tabular-nums">{n.version}</TD>
                      <TD className="whitespace-nowrap text-xs">{formatDate(n.effective_from)}</TD>
                      <TD className="whitespace-nowrap text-xs">{formatDateTime(n.published_at)}</TD>
                      <TD className="max-w-md text-xs" title={n.text}>{n.text}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            )}
          </Card>

          <Card title="Consent record for an employee" subtitle="Record a consent, or withdraw one">
            <div className="mb-3 grid gap-3 sm:grid-cols-[1fr_auto_auto] sm:items-end">
              <Select
                label="Employee"
                value={employeeId}
                onChange={(event) => setEmployeeId(event.target.value)}
                options={[
                  { value: '', label: 'Choose an employee' },
                  ...employees.map((e) => ({ value: e.id, label: `${e.fullName} (${e.employeeCode})` })),
                ]}
              />
              <Button variant="secondary" onClick={() => { setConsentForm({ purpose: purposes[0] ?? '', noticeId: notices[0]?.id ?? '', method: 'WRITTEN' }); setConsentError(null); setConsentOpen(true); }} disabled={!employeeId || notices.length === 0}>
                Record consent
              </Button>
            </div>
            {!employeeId ? (
              <p className="text-sm text-[var(--muted)]">Choose an employee to see their consent records.</p>
            ) : consents.length === 0 ? (
              <EmptyState title="No consents recorded" description="Record what this employee consented to, and when." />
            ) : (
              <Table>
                <THead><TR><TH>Purpose</TH><TH>Notice</TH><TH>Recorded</TH><TH>Withdrawn</TH><TH><span className="sr-only">Actions</span></TH></TR></THead>
                <TBody>
                  {consents.map((c) => (
                    <TR key={c.id}>
                      <TD>{c.purpose}</TD>
                      <TD className="tabular-nums">v{c.notice_version}</TD>
                      <TD className="whitespace-nowrap text-xs">{formatDateTime(c.recorded_at)}</TD>
                      <TD className="text-xs">
                        {c.withdrawn_at ? (
                          <span className="text-[var(--danger)]">{formatDateTime(c.withdrawn_at)} · {c.withdrawal_reason}</span>
                        ) : (
                          <StatusBadge status="ACTIVE" label="Active" />
                        )}
                      </TD>
                      <TD>
                        {!c.withdrawn_at ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => { setWithdrawing(c); setWithdrawForm({ reason: '', effect: '' }); setWithdrawError(null); }}
                          >
                            Withdraw
                          </Button>
                        ) : null}
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            )}
          </Card>

          <Card
            title="Data-subject request queue"
            subtitle="An ACCESS or ERASURE request, and what happened to it"
            actions={<Button variant="secondary" size="sm" onClick={() => { setRequestForm({ employeeId, requestType: 'ACCESS' }); setRequestError(null); setRequestOpen(true); }}>Raise request</Button>}
          >
            {requests.length === 0 ? (
              <EmptyState title="No requests" description="Raise the first ACCESS or ERASURE request for an employee." />
            ) : (
              <Table>
                <THead><TR><TH>Type</TH><TH>Employee</TH><TH>Status</TH><TH>Requested at</TH><TH>Resolution</TH><TH><span className="sr-only">Actions</span></TH></TR></THead>
                <TBody>
                  {requests.map((r) => (
                    <TR key={r.id}>
                      <TD className="text-xs font-medium">{r.request_type}</TD>
                      <TD className="text-xs">{employeeName(r.employee_id)}</TD>
                      <TD><StatusBadge status={r.status} /></TD>
                      <TD className="whitespace-nowrap text-xs">{formatDateTime(r.requested_at)}</TD>
                      <TD className="max-w-md"><Value value={r.resolution} /></TD>
                      <TD>
                        {r.status !== 'COMPLETED' && r.status !== 'REFUSED' ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => { setResolving(r); setResolveForm({ status: 'IN_PROGRESS', reason: '' }); setResolveError(null); }}
                          >
                            Resolve
                          </Button>
                        ) : null}
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            )}
          </Card>
        </>
      )}

      <Modal
        open={consentOpen}
        title="Record a consent"
        onClose={() => setConsentOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setConsentOpen(false)}>Cancel</Button>
            <Button loading={savingConsent} onClick={() => void recordConsent()}>Record</Button>
          </>
        }
      >
        <p className="mb-3 text-sm text-[var(--muted)]">For {employeeName(employeeId)}.</p>
        <Select
          label="Purpose"
          value={consentForm.purpose}
          onChange={(event) => setConsentForm({ ...consentForm, purpose: event.target.value })}
          options={[{ value: '', label: 'Choose a purpose' }, ...purposes.map((p) => ({ value: p, label: p }))]}
        />
        <Select
          label="Notice version"
          value={consentForm.noticeId}
          onChange={(event) => setConsentForm({ ...consentForm, noticeId: event.target.value })}
          options={[{ value: '', label: 'Choose a notice' }, ...notices.map((n) => ({ value: n.id, label: `Version ${n.version} (${formatDate(n.effective_from)})` }))]}
        />
        <Field label="Method" value={consentForm.method} onChange={(event) => setConsentForm({ ...consentForm, method: event.target.value })} placeholder="WRITTEN" />
        {consentError ? <ErrorBanner message={consentError} /> : null}
      </Modal>

      <Modal
        open={withdrawing !== null}
        title="Withdraw this consent"
        onClose={() => setWithdrawing(null)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setWithdrawing(null)}>Cancel</Button>
            <Button variant="danger" loading={withdrawBusy} onClick={() => void withdraw()}>Withdraw</Button>
          </>
        }
      >
        <p className="mb-3 text-sm text-[var(--muted)]">
          Withdrawing {withdrawing?.purpose} is recorded with a reason, and the employee&apos;s consent is no longer
          valid for that purpose.
        </p>
        <Field label="Reason" value={withdrawForm.reason} onChange={(event) => setWithdrawForm({ ...withdrawForm, reason: event.target.value })} />
        <Field label="Effect on the employee" value={withdrawForm.effect} onChange={(event) => setWithdrawForm({ ...withdrawForm, effect: event.target.value })} placeholder="e.g. biometric attendance stops" />
        {withdrawError ? <ErrorBanner message={withdrawError} /> : null}
      </Modal>

      <Modal
        open={requestOpen}
        title="Raise a data-subject request"
        onClose={() => setRequestOpen(false)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setRequestOpen(false)}>Cancel</Button>
            <Button loading={savingRequest} onClick={() => void raiseRequest()}>Raise</Button>
          </>
        }
      >
        <Select
          label="Employee"
          value={requestForm.employeeId}
          onChange={(event) => setRequestForm({ ...requestForm, employeeId: event.target.value })}
          options={[{ value: '', label: 'Choose an employee' }, ...employees.map((e) => ({ value: e.id, label: `${e.fullName} (${e.employeeCode})` }))]}
        />
        <Select
          label="Request type"
          value={requestForm.requestType}
          onChange={(event) => setRequestForm({ ...requestForm, requestType: event.target.value })}
          options={[{ value: 'ACCESS', label: 'ACCESS - what is held about me' }, { value: 'ERASURE', label: 'ERASURE - delete what can be deleted' }]}
        />
        {requestForm.requestType === 'ERASURE' ? (
          <div className="mt-2 rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] px-3 py-2 text-sm text-[var(--warning-text)]">
            Erasure removes personal data that can be deleted. Payroll and statutory records needed for the law (for example salary, tax, and payment records) must be kept for eight years, so those records will be retained with the legal reason recorded.
          </div>
        ) : null}
        {requestError ? <ErrorBanner message={requestError} /> : null}
      </Modal>

      <Modal
        open={resolving !== null}
        title="Resolve this request"
        onClose={() => setResolving(null)}
        footer={
          <>
            <Button variant="secondary" onClick={() => setResolving(null)}>Cancel</Button>
            <Button loading={resolveBusy} onClick={() => void resolve()}>Save</Button>
          </>
        }
      >
        <p className="mb-3 text-sm text-[var(--muted)]">
          {resolving?.request_type} for {resolving ? employeeName(resolving.employee_id) : ''}.
        </p>
        <Select
          label="Status"
          value={resolveForm.status}
          onChange={(event) => setResolveForm({ ...resolveForm, status: event.target.value })}
          options={[
            { value: 'IN_PROGRESS', label: 'In progress' },
            { value: 'COMPLETED', label: 'Completed' },
            { value: 'REFUSED', label: 'Refused' },
          ]}
        />
        <Field label="Reason (optional - a refusal gets the statutory reason automatically)" value={resolveForm.reason} onChange={(event) => setResolveForm({ ...resolveForm, reason: event.target.value })} />
        {resolveError ? <ErrorBanner message={resolveError} /> : null}
      </Modal>
    </div>
  );
}
