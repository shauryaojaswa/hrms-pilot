'use client';

/**
 * THE EMPLOYEE'S OWN DOCUMENTS (design §3.1, §2.3).
 *
 * The upload surface the API has always had and the screen never offered:
 * `POST /v1/self/documents` writes the employee's OWN document through the
 * vault's own path - the same magic-byte check, the same size cap, the same
 * allowlist, the same consent rule, the same ledger and the same audit row.
 * There is no second upload path.
 *
 * THERE IS NO EMPLOYEE ID ON THIS SCREEN
 *
 * The route carries no employee id, so there is nothing to name a colleague
 * with. The employee is whoever the session resolves to, and the database
 * narrows the rows to them as well.
 *
 * THE THREE GATES ARE THREE CARDS
 *
 * What is on file, what a provider has confirmed, and whether payroll may
 * proceed. They are never merged, and there is no badge that could be read
 * as "verified" - the words come from the vault's own module, so the
 * employee reads exactly what the administrator reads.
 */
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { VerificationBadge } from '@/app/documents/_components/VerificationBadge';
import {
  IDENTIFIER_DOCUMENT_TYPES,
  UPLOAD_TYPE_OPTIONS,
  missingDocuments,
  requirementRows,
  selfFormatCheckLine,
  selfHeadline,
  selfIdentityLine,
  selfMissingStatement,
  selfOverrideLine,
  selfProcessingLine,
  uploadHint,
  type SelfChecklist,
} from './self-documents';

export function DocumentsPanel() {
  const [checklist, setChecklist] = useState<SelfChecklist | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [documentType, setDocumentType] = useState<string>(UPLOAD_TYPE_OPTIONS[0]!.value);
  const [identifier, setIdentifier] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.get<SelfChecklist>('/v1/self/documents');
      setChecklist(data);
    } catch (e: any) {
      setError(e?.message ?? 'Could not load your documents');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function upload(file: File) {
    setUploading(true);
    setMessage(null);
    setError(null);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('documentType', documentType);
      if (IDENTIFIER_DOCUMENT_TYPES.includes(documentType) && identifier.trim().length > 0) {
        form.append('identifier', identifier.trim());
      }
      await api.upload('/v1/self/documents', form);
      setIdentifier('');
      setMessage('Uploaded. The document is on file and NOT verified.');
      await load();
    } catch (e: any) {
      setError(e?.message ?? 'The upload failed');
    } finally {
      setUploading(false);
    }
  }

  const missing = missingDocuments(checklist);
  const rows = requirementRows(checklist);
  const override = selfOverrideLine(checklist);

  return (
    <div className="space-y-4">
      <Card title="My onboarding" subtitle={selfHeadline(checklist)}>
        {loading && !checklist ? (
          <p className="text-sm text-[var(--muted)]">Loading your checklist…</p>
        ) : (
          <>
            <p className="text-sm">{selfMissingStatement(checklist)}</p>
            {rows.length === 0 ? (
              <p className="mt-2 text-xs text-[var(--muted)]">
                Your employer has not asked for any documents yet.
              </p>
            ) : (
              <ul className="mt-2 space-y-1 text-sm">
                {rows.map((row) => (
                  <li key={row.documentType} className="flex items-center justify-between gap-2">
                    <span>
                      {row.label}
                      {row.required ? '' : ' (optional)'}
                    </span>
                    <span className="text-xs text-[var(--muted)]">
                      {row.present ? 'On file' : 'Not on file'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {missing.length > 0 && (
              <p className="mt-2 text-xs text-[var(--muted)]">
                Still missing: {missing.map((row) => row.label).join(', ')}.
              </p>
            )}
          </>
        )}
      </Card>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Gate 1 - presence. */}
        <Card title="Documents on file" subtitle="What you have uploaded">
          {loading && !checklist ? (
            <p className="text-sm text-[var(--muted)]">Loading…</p>
          ) : (checklist?.items ?? []).length === 0 ? (
            <EmptyState title="No documents on file" />
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Type</th>
                  <th>Status</th>
                  <th>Identity</th>
                  <th>Format check</th>
                </tr>
              </thead>
              <tbody>
                {(checklist?.items ?? []).map((doc) => (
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
                    <td className="text-xs text-[var(--muted)]">{selfFormatCheckLine(doc)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>

        {/* Gates 2 and 3, kept apart. */}
        <div className="space-y-4">
          <Card title="Identity" subtitle="Confirmed by a licensed provider">
            <p className="text-sm">{selfIdentityLine(checklist)}</p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              A file on file is not a verified identity.
            </p>
          </Card>

          <Card title="Payroll processing" subtitle="A decision, not a document status">
            <p className="text-sm">{selfProcessingLine(checklist)}</p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              {checklist?.gates?.processing?.identityVerified
                ? 'The identity was confirmed by a provider.'
                : 'This says nothing about the identity.'}
            </p>
            {override && <p className="mt-2 text-xs text-[var(--muted)]">{override}</p>}
          </Card>
        </div>
      </div>

      {error && <ErrorBanner message={error} onRetry={load} />}
      {message && <p className="text-sm text-[var(--muted)]">{message}</p>}

      <Card title="Put a document on file" subtitle="The bytes go to the bucket; the row stays here">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Field
            label="Document type"
            value={documentType}
            onChange={(e) => setDocumentType(e.target.value)}
          >
            <select
              className="input"
              value={documentType}
              onChange={(e) => setDocumentType(e.target.value)}
            >
              {UPLOAD_TYPE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </Field>

          {IDENTIFIER_DOCUMENT_TYPES.includes(documentType) && (
            <Field
              label="The number this document carries"
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              hint="It is masked and keyed, and the clear value is never stored."
            />
          )}
        </div>

        <label className="btn-secondary mt-2 inline-flex cursor-pointer items-center gap-2 text-xs">
          {uploading ? 'Uploading…' : 'Choose a file and upload'}
          <input
            type="file"
            className="hidden"
            accept="application/pdf,image/png,image/jpeg"
            disabled={uploading}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void upload(file);
              e.target.value = '';
            }}
          />
        </label>

        <p className="mt-2 text-xs text-[var(--muted)]">{uploadHint(documentType)}</p>
      </Card>
    </div>
  );
}

export default DocumentsPanel;
