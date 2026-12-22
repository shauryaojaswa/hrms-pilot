'use client';

import { useParams } from 'next/navigation';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Skeleton } from '@/components/ui/Skeleton';
import { StatusBadge } from '@/components/ui/StatusBadge';
import { useApi } from '@/hooks/useApi';
import { api } from '@/lib/api';
import { EmployeeTabs } from '../../_components/EmployeeTabs';
import { PageHeader } from '../../_components/ui';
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
};

export default function EmployeeDocumentsPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';
  const checklist = useApi<Checklist>(id ? `/v1/employees/${id}/onboarding` : null);
  const documents = useApi<{ items: DocumentRow[] }>(id ? `/v1/employees/${id}/documents` : null);
  const account = useApi<EmployeeAccountView>(id ? `/v1/employees/${id}/account` : null);
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [issuedCode, setIssuedCode] = useState<string | null>(null);
  const [issuing, setIssuing] = useState(false);

  const gates = checklist.data?.gates;
  const items = documents.data?.items ?? [];
  const override = overrideLine(gates);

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

  return (
    <div className="space-y-4">
      <PageHeader
        title="Documents"
        subtitle={checklistHeadline(gates)}
        breadcrumbs={[
          { label: 'Employees', href: '/employees' },
          { label: 'Employee', href: `/employees/${id}` },
          { label: 'Documents' },
        ]}
      />
      {id ? <EmployeeTabs employeeId={id} /> : null}

      {checklist.error && <ErrorBanner message={checklist.error} onRetry={checklist.refetch} />}

      {checklist.loading && !checklist.data && (
        <Card>
          <Skeleton className="h-24 w-full" />
        </Card>
      )}

      {gates && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {/* Gate 1 - presence. */}
          <Card title="On file" subtitle="Presence checklist (what was uploaded)">
            <p className="text-sm">{gates.presence?.requiredCount ? gates.presence.presentCount : 0} of{' '}
              {gates.presence?.requiredCount ?? 0} required documents on file.</p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              {gates.presence?.missing?.length
                ? `Missing: ${gates.presence.missing.join(', ')}`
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
            <div className="mt-3">
              <Button
                variant="secondary"
                disabled
                disabledReason="An override is an audited decision. Use the existing audited override action for this tenant when it is available; this screen does not invent one."
              >
                Record audited override
              </Button>
              <p className="mt-1 text-xs text-[var(--muted)]">
                The override button is loud and audited: no silent bypass here.
              </p>
            </div>
          </Card>
        </div>
      )}

      {message && <p className="text-sm text-[var(--muted)]">{message}</p>}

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
              <Button variant="secondary" onClick={issueInvite} loading={issuing}>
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
                  <td>{doc.documentType}</td>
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
          {['AADHAAR', 'PAN', 'MARKSHEET_10', 'MARKSHEET_12', 'BANK_PROOF', 'ADDRESS_PROOF', 'PASSPORT_PHOTO'].map(
            (type) => (
              <label key={type} className="btn-secondary cursor-pointer text-xs">
                {type}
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
            ),
          )}
          {uploading && <span className="text-xs text-[var(--muted)]">Uploading…</span>}
        </div>
        <p className="mt-2 text-xs text-[var(--muted)]">
          An Aadhaar or a PAN needs the number it carries and a recorded consent. The number is masked
          and keyed, and the clear value is never stored.
        </p>
      </Card>
    </div>
  );
}
