'use client';

import { useParams } from 'next/navigation';
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Skeleton } from '@/components/ui/Skeleton';
import { useApi } from '@/hooks/useApi';
import { api } from '@/lib/api';
import { PageHeader } from '../../_components/ui';
import { VerificationBadge } from '../../../documents/_components/VerificationBadge';
import {
  checklistHeadline,
  formatCheckLine,
  overrideLine,
  processingLine,
  type GateSummary,
} from '../../../documents/_components/verification-badge';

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
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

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

  return (
    <div className="space-y-4">
      <PageHeader
        title="Documents"
        subtitle={checklistHeadline(gates)}
        backHref={`/employees/${id}`}
        backLabel="Employee"
      />

      {checklist.error && <ErrorBanner message={checklist.error} onRetry={checklist.refetch} />}

      {checklist.loading && !checklist.data && (
        <Card>
          <Skeleton className="h-24 w-full" />
        </Card>
      )}

      {gates && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {/* Gate 1 - presence. */}
          <Card title="On file" subtitle="What the employee uploaded">
            <p className="text-sm">{gates.presence?.requiredCount ? gates.presence.presentCount : 0} of{' '}
              {gates.presence?.requiredCount ?? 0} required documents on file.</p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              {gates.presence?.missing?.length
                ? `Missing: ${gates.presence.missing.join(', ')}`
                : 'Nothing required is missing.'}
            </p>
          </Card>

          {/* Gate 2 - verification. */}
          <Card title="Identity" subtitle="Confirmed by a licensed provider">
            <p className="text-sm">
              {gates.verification?.available
                ? `Verification state: ${gates.verification.state}`
                : 'Identity verification: not available - no verification service is configured'}
            </p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              A file on file is not a verified identity.
            </p>
          </Card>

          {/* Gate 3 - processing. */}
          <Card title="Payroll processing" subtitle="A decision, not a document status">
            <p className="text-sm">{processingLine(gates)}</p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              {gates.processing?.identityVerified
                ? 'The identity was confirmed by a provider.'
                : 'This says nothing about the identity.'}
            </p>
            {override && (
              <p className="mt-2 text-xs text-[var(--muted)]">{override}</p>
            )}
          </Card>
        </div>
      )}

      {message && <p className="text-sm text-[var(--muted)]">{message}</p>}

      <Card title="Documents" subtitle="Every version; a replacement supersedes the old one">
        {items.length === 0 ? (
          <p className="text-sm text-[var(--muted)]">No documents on file.</p>
        ) : (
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
                  <td>{doc.status}</td>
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
