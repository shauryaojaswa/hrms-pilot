'use client';

import { useParams } from 'next/navigation';
import { useState } from 'react';
import { Alert } from '@/components/ui/Alert';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Modal } from '@/components/ui/Modal';
import { Skeleton } from '@/components/ui/Skeleton';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { useApi } from '@/hooks/useApi';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { BankAccounts } from '../../_components/BankAccounts';
import { EmployeeTabs } from '../../_components/EmployeeTabs';
import { OnboardingPanel } from '../../_components/OnboardingPanel';
import { PageHeader, TextArea } from '../../_components/ui';
import type { Employee } from '../../_components/types';
import { VerificationBadge } from '../../../documents/_components/VerificationBadge';
import {
  checklistHeadline,
  formatCheckLine,
  overrideLine,
  processingLine,
  type GateSummary,
} from '../../../documents/_components/verification-badge';
import {
  accountStateLine,
  inviteStateLine,
  type EmployeeAccountView,
} from '../../_components/invite-state';
import { documentTypeLabel } from '../onboarding/_components/checklist';

/**
 * The employee's documents, and the THREE gates (design §2.3).
 *
 * Three columns, three sets of words:
 *
 *   1. ON FILE      - what the employee uploaded.
 *   2. IDENTITY     - what a licensed provider confirmed. Today: nothing,
 *                     and the screen says so.
 *   3. PROCESSING   - whether payroll may proceed. A decision, not a status.
 *
 * The screen never merges them, and it never shows a single "Complete" badge
 * that could be read as "verified" (design §4.6).
 *
 * THE OVERRIDE IS AUDITED AND LOUD (master prompt B5)
 *
 * The button is no longer a placeholder. Recording an override writes a
 * REQUEST with the reason and a snapshot of what was missing; a second person
 * approves it, and only then does it open the processing gate. The person
 * who asked cannot approve their own request.
 */

type DocumentRow = {
  id: string;
  documentType: string;
  status: string;
  verificationStatus: string;
  formatCheck: string;
  providerId: string | null;
  verifiedAt: string | null;
  identifierMasked: string | null;
  uploadedAt: string | null;
  fileName: string | null;
};

type OverrideRequest = {
  id: string;
  status: string;
  reason: string | null;
  requestedByName: string | null;
  createdAt: string | null;
  missing: string[];
};

type Checklist = {
  employeeId: string;
  requirements: { documentType: string; label: string; required: boolean }[];
  documents: {
    documentType: string;
    status: string;
    verificationStatus: string;
    formatCheck: string;
    providerId: string | null;
    verifiedAt: string | null;
    identifierMasked: string | null;
  }[];
  gates: GateSummary;
  override: {
    id: string;
    actorId: string;
    actorName: string | null;
    reason: string;
    grantedAt: string;
    expiresAt: string | null;
  } | null;
  overrideRequests: OverrideRequest[];
};

/** The document types the vault accepts. The API is the authority. */
const UPLOAD_TYPES = [
  'AADHAAR',
  'PAN',
  'MARKSHEET_10',
  'MARKSHEET_12',
  'BANK_PROOF',
  'ADDRESS_PROOF',
  'PASSPORT_PHOTO',
];

export default function EmployeeDocumentsPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';
  const checklist = useApi<Checklist>(id ? `/v1/employees/${id}/onboarding` : null);
  const documents = useApi<{ items: DocumentRow[] }>(id ? `/v1/employees/${id}/documents` : null);
  const account = useApi<EmployeeAccountView>(id ? `/v1/employees/${id}/account` : null);
  const employee = useApi<Employee>(id ? `/v1/employees/${id}` : null);
  // Bumped after an override action so the OnboardingPanel history reloads.
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [issuedCode, setIssuedCode] = useState<string | null>(null);
  const [issuing, setIssuing] = useState(false);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const gates = checklist.data?.gates;
  const items = documents.data?.items ?? [];
  const override = overrideLine(gates);
  const requests = checklist.data?.overrideRequests ?? [];
  const pendingRequests = requests.filter((request) => request.status === 'PENDING');
  const missing = gates?.presence?.missing ?? [];

  async function upload(file: File, documentType: string) {
    setUploading(true);
    setMessage(null);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('documentType', documentType);
      await api.upload(`/v1/employees/${id}/documents`, form);
      setMessage('Uploaded. The document is on file and NOT verified.');
      checklist.refetch();
      documents.refetch();
    } catch (e: any) {
      setMessage(e?.message ?? 'The upload failed');
    } finally {
      setUploading(false);
    }
  }

  /**
   * Mint an invite code for this employee.
   *
   * The code is shown ONCE. It is never stored in the clear, so there is no
   * way to show it again - if it is lost, another one is minted.
   */
  async function issueInvite() {
    setIssuing(true);
    setInviteError(null);
    setIssuedCode(null);
    try {
      const result = await api.post<{ code: string }>(`/v1/employees/${id}/invites`, {});
      setIssuedCode(result.code);
      account.refetch();
    } catch (e: any) {
      setInviteError(e?.message ?? 'The invite could not be issued');
    } finally {
      setIssuing(false);
    }
  }

  /** ASK for an override - the maker's half. */
  async function requestOverride() {
    setBusy(true);
    setActionError(null);
    setMessage(null);
    try {
      await api.post(`/v1/employees/${id}/onboarding/overrides`, { reason: reason.trim() });
      setReason('');
      setOverrideOpen(false);
      setMessage(
        'The request is recorded and audited. A second person has to approve it before payroll may proceed.',
      );
      checklist.refetch();
      setRefreshSignal((value) => value + 1);
    } catch (e: any) {
      setActionError(e?.message ?? 'The request could not be recorded');
    } finally {
      setBusy(false);
    }
  }

  /** APPROVE a request - the checker's half. */
  async function approveOverride(requestId: string) {
    setBusy(true);
    setActionError(null);
    setMessage(null);
    try {
      await api.post(`/v1/employees/${id}/onboarding/overrides/${requestId}/approve`, {});
      setMessage('The override is recorded and audited, with both names and the reason.');
      checklist.refetch();
      setRefreshSignal((value) => value + 1);
    } catch (e: any) {
      setActionError(e?.message ?? 'The request could not be approved');
    } finally {
      setBusy(false);
    }
  }

  /** REFUSE a request - a refusal is audited too. */
  async function rejectOverride(requestId: string) {
    setBusy(true);
    setActionError(null);
    setMessage(null);
    try {
      await api.post(`/v1/employees/${id}/onboarding/overrides/${requestId}/reject`, {
        reason: 'The document has been asked for again; the override is not needed.',
      });
      setMessage('The request was refused, and the refusal is in the audit trail.');
      checklist.refetch();
      setRefreshSignal((value) => value + 1);
    } catch (e: any) {
      setActionError(e?.message ?? 'The request could not be refused');
    } finally {
      setBusy(false);
    }
  }

  /** REVOKE a granted override. */
  async function revokeOverride(overrideId: string) {
    setBusy(true);
    setActionError(null);
    setMessage(null);
    try {
      await api.post(`/v1/employees/${id}/onboarding/overrides/${overrideId}/revoke`, {
        reason: 'The missing document has arrived; the override is no longer needed.',
      });
      setMessage('The override was revoked, and the revocation is in the audit trail.');
      checklist.refetch();
      setRefreshSignal((value) => value + 1);
    } catch (e: any) {
      setActionError(e?.message ?? 'The override could not be revoked');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Documents"
        subtitle={
          gates
            ? checklistHeadline(gates)
            : 'Documents, onboarding checklist and bank accounts for this employee'
        }
        breadcrumbs={[
          { label: 'Employees', href: '/employees' },
          { label: employee.data?.fullName ?? 'Employee', href: `/employees/${id}` },
          { label: 'Documents' },
        ]}
      />
      {id ? <EmployeeTabs employeeId={id} /> : null}

      {checklist.error && <ErrorBanner message={checklist.error} onRetry={checklist.refetch} />}
      {actionError && <ErrorBanner message={actionError} onRetry={() => setActionError(null)} />}

      {checklist.loading && !checklist.data && (
        <Card>
          <Skeleton className="h-24 w-full" />
        </Card>
      )}

      {gates && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {/* Gate 1 - presence. */}
          <Card title="On file" subtitle="Presence checklist (what was uploaded)">
            <p className="text-sm">{gates.presence?.presentCount ?? 0} of{' '}
              {gates.presence?.requiredCount ?? 0} required documents on file.</p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              {gates.presence?.missing?.length
                ? `Missing: ${gates.presence.missing.map((type) => documentTypeLabel(type)).join(', ')}`
                : 'Nothing required is missing.'}
            </p>
            <p className="mt-3 text-xs text-[var(--muted)]">Presence is not verification.</p>
          </Card>

          {/* Gate 2 - verification. */}
          <Card title="Verification" subtitle="A licensed provider confirms identity">
            <p className="text-sm">
              {gates.verification?.available
                ? `Verification state: ${gates.verification.state}`
                : 'No verification service is configured. A document on file is NOT verified (today: NoopVerifier means NOT_VERIFIED is the honest state).'}
            </p>
            <p className="mt-2 text-xs text-[var(--muted)]">
              A file on file is not a verified identity. Verification is separate from presence.
            </p>
          </Card>

          {/* Gate 3 - processing. */}
          <Card title="Processing allowed" subtitle="A decision (presence OR an audited override)">
            <p className="text-sm">{processingLine(gates)}</p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              {gates.processing?.identityVerified
                ? 'The identity was confirmed by a provider.'
                : 'This does not say the identity was verified.'}
            </p>
            {override && (
              <p className="mt-2 rounded-md border border-[var(--warning-border)] bg-[var(--warning-bg)] px-2 py-1 text-xs text-[var(--warning-text)]">
                {override}
              </p>
            )}
            {checklist.data?.override ? (
              <p className="mt-1 text-xs text-[var(--muted)]">
                Granted by {checklist.data.override.actorName ?? 'an administrator'} on{' '}
                {formatDate(checklist.data.override.grantedAt)}.
              </p>
            ) : null}
            <div className="mt-3 space-y-2">
              {pendingRequests.map((request) => (
                <div key={request.id} className="rounded-md border border-[var(--border)] p-2">
                  <p className="text-xs">
                    Waiting for a second person - asked by {request.requestedByName ?? 'an administrator'}{' '}
                    on {formatDate(request.createdAt)}.
                  </p>
                  <p className="mt-1 text-xs text-[var(--muted)]">{request.reason}</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      className="min-h-[44px]"
                      loading={busy}
                      onClick={() => void approveOverride(request.id)}
                    >
                      Approve
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      className="min-h-[44px]"
                      loading={busy}
                      onClick={() => void rejectOverride(request.id)}
                    >
                      Refuse
                    </Button>
                    <a
                      href="#onboarding-checklist"
                      className="inline-flex min-h-[44px] items-center rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-xs font-medium text-[var(--text)] hover:bg-[var(--background)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                    >
                      See the checklist below
                    </a>
                  </div>
                </div>
              ))}
              {checklist.data?.override ? (
                <Button
                  variant="secondary"
                  size="sm"
                  className="min-h-[44px]"
                  loading={busy}
                  onClick={() => void revokeOverride(checklist.data!.override!.id)}
                >
                  Revoke the override
                </Button>
              ) : (
                <Button
                  variant="secondary"
                  className="min-h-[44px]"
                  onClick={() => setOverrideOpen(true)}
                  disabled={missing.length === 0}
                  disabledReason={
                    missing.length === 0
                      ? 'Every required document is on file, so there is nothing to override.'
                      : undefined
                  }
                >
                  Record audited override
                </Button>
              )}
              <p className="mt-1 text-xs text-[var(--muted)]">
                The override is loud and audited: no silent bypass here. It needs a reason and a
                second person.
              </p>
            </div>
          </Card>
        </div>
      )}

      {pendingRequests.length > 0 && (
        <Alert tone="info" title="An override is waiting for a second person">
          <p>
            It opens nothing until somebody else approves it, and the person who asked cannot
            approve their own request.
          </p>
        </Alert>
      )}

      {message && <p role="status" className="text-sm text-[var(--muted)]">{message}</p>}

      {/* THE EMPLOYEE'S ACCOUNT - can this person sign in at all? */}
      <Card
        title="Employee account"
        subtitle="Whether this employee can sign in, and what is outstanding"
      >
        {account.error && <ErrorBanner message={account.error} onRetry={account.refetch} />}
        {account.loading && !account.data ? (
          <Skeleton className="h-16 w-full" />
        ) : (
          <>
            <p className="text-sm">{accountStateLine(account.data)}</p>

            {(account.data?.invites ?? []).length > 0 && (
              <table className="table mt-3">
                <thead>
                  <tr>
                    <th>Issued</th>
                    <th>Expires</th>
                    <th>State</th>
                  </tr>
                </thead>
                <tbody>
                  {(account.data?.invites ?? []).map((invite) => (
                    <tr key={invite.id}>
                      <td>{invite.issuedAt}</td>
                      <td>{invite.expiresAt}</td>
                      <td className="text-xs text-[var(--muted)]">{inviteStateLine(invite)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            {issuedCode && (
              <div className="mt-3 rounded-lg border border-[var(--border)] p-3">
                <p className="text-xs text-[var(--muted)]">
                  This code is shown ONCE. Send it to the employee over a channel you control - it
                  is single use, it expires, and it binds this employee record only.
                </p>
                <div className="mt-1 font-mono text-base tracking-wider">{issuedCode}</div>
              </div>
            )}

            {inviteError && (
              <p className="mt-2 text-xs text-[var(--danger)]">{inviteError}</p>
            )}

            <div className="mt-3">
              <Button
                variant="secondary"
                className="min-h-[44px]"
                onClick={issueInvite}
                loading={issuing}
              >
                {issuing ? 'Issuing…' : 'Issue an invite code'}
              </Button>
            </div>
          </>
        )}
      </Card>

      <Card title="Documents" subtitle="Every version; a replacement supersedes the old one">
        {items.length === 0 ? (
          <p className="text-sm text-[var(--muted)]">No documents on file.</p>
        ) : (
          <div className="overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Type</th>
                <th>Status</th>
                <th>Identity</th>
                <th>Format check</th>
                <th>Identifier</th>
              </tr>
            </thead>
            <tbody>
              {items.map((doc) => (
                <tr key={doc.id}>
                  <td>{documentTypeLabel(doc.documentType)}</td>
                  <td>
                    <StatusBadge status={doc.status} />
                  </td>
                  <td>
                    <VerificationBadge
                      verificationStatus={doc.verificationStatus}
                      providerId={doc.providerId}
                      verifiedAt={doc.verifiedAt}
                      uploadedAt={doc.uploadedAt}
                    />
                  </td>
                  <td className="text-xs text-[var(--muted)]">{formatCheckLine(doc.formatCheck)}</td>
                  <td className="mono text-xs">{doc.identifierMasked ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </Card>

      <Card title="Put a document on file" subtitle="The bytes go to the bucket; the row stays here">
        <div className="flex flex-wrap items-center gap-2">
          {UPLOAD_TYPES.map((type) => (
            <label key={type} className="btn-secondary inline-flex min-h-[44px] cursor-pointer items-center text-xs">
              {documentTypeLabel(type)}
              <input
                type="file"
                className="hidden"
                disabled={uploading}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void upload(file, type);
                  e.target.value = '';
                }}
              />
            </label>
          ))}
          {uploading && <span className="text-xs text-[var(--muted)]">Uploading…</span>}
        </div>
        <p className="mt-2 text-xs text-[var(--muted)]">
          An Aadhaar or a PAN needs the number it carries and a recorded consent. The number is masked
          and keyed, and the clear value is never stored.
        </p>
      </Card>

      {/* ── ONBOARDING CHECKLIST SECTION (merged from the old Onboarding tab) ── */}
      {id ? (
        <OnboardingPanel
          employeeId={id}
          checklist={checklist}
          employee={employee.data}
          refreshSignal={refreshSignal}
        />
      ) : null}

      {/* ── BANK ACCOUNTS (moved off the Overview page) ── */}
      <Card
        title="Bank accounts"
        subtitle="Salary payment accounts live here. Account numbers are always shown masked."
      >
        {employee.error && <ErrorBanner message={employee.error} onRetry={employee.refetch} />}
        {employee.loading && !employee.data ? (
          <Skeleton className="h-16 w-full" />
        ) : (
          <BankAccounts
            employeeId={id}
            accounts={employee.data?.bankAccounts ?? []}
            onChanged={() => employee.refetch()}
            showHeading={false}
          />
        )}
      </Card>

      {/* THE OVERRIDE DIALOG */}
      <Modal
        open={overrideOpen}
        onClose={() => (busy ? undefined : setOverrideOpen(false))}
        title="Record an audited override"
        footer={
          <>
            <Button
              variant="secondary"
              className="min-h-[44px]"
              onClick={() => setOverrideOpen(false)}
              disabled={busy}
            >
              Cancel
            </Button>
            <Button
              className="min-h-[44px]"
              onClick={() => void requestOverride()}
              loading={busy}
              disabled={reason.trim().length < 10}
              disabledReason={
                reason.trim().length < 10
                  ? 'Write at least 10 characters: the reason is the whole point of the record.'
                  : undefined
              }
            >
              Ask for the override
            </Button>
          </>
        }
      >
        <p className="text-sm text-[var(--muted)]">
          An override lets payroll proceed without the missing document(s). It is recorded with your
          name, the time, this reason and a snapshot of exactly what was missing, and a second
          person has to approve it before it opens anything.
        </p>
        <p className="mt-2 text-sm text-[var(--muted)]">
          Missing right now:{' '}
          {missing.length > 0 ? missing.map((type) => documentTypeLabel(type)).join(', ') : 'nothing'}.
        </p>
        <div className="mt-3">
          <TextArea
            label="Why"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="The marksheet is with the notary and the joining date cannot move"
            hint="At least 10 characters."
          />
        </div>
      </Modal>
    </div>
  );
}
