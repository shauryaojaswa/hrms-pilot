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
 * THE THREE GATES ARE KEPT APART
 *
 * What is on file, what a provider has confirmed, and whether payroll may
 * proceed. They are never merged, and there is no badge that could be read
 * as "verified" - the words come from the vault's own module, so the
 * employee reads exactly what the administrator reads.
 *
 * A requirement row says what is on file for it and, separately, whether a
 * provider has verified it. Today the answer to the second is always "no,
 * there is no verification service configured", and that is what it says.
 */
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { Alert } from '@/components/ui/Alert';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { FileDropzone } from '@/components/ui/FileDropzone';
import { VerificationBadge } from '@/app/documents/_components/VerificationBadge';
import { downloadFile } from './download';
import { documentStatusLabel, documentTypeLabel } from './labels';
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
  type SelfDocument,
} from './self-documents';

/** The API's own cap (DocumentsService.MAX_UPLOAD_BYTES). */
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_TYPES = ['application/pdf', 'image/png', 'image/jpeg'];

export function DocumentsPanel() {
  const [checklist, setChecklist] = useState<SelfChecklist | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [documentType, setDocumentType] = useState<string>(UPLOAD_TYPE_OPTIONS[0]!.value);
  const [identifier, setIdentifier] = useState('');
  const [file, setFile] = useState<File | null>(null);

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

  async function upload() {
    if (!file) return;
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
      setFile(null);
      setMessage('Uploaded. The document is on file and NOT verified.');
      await load();
    } catch (e: any) {
      setError(e?.message ?? 'The upload failed');
    } finally {
      setUploading(false);
    }
  }

  async function download(doc: SelfDocument) {
    setDownloadingId(doc.id);
    setMessage(null);
    setError(null);
    try {
      await downloadFile(`/v1/self/documents/${doc.id}/download`);
    } catch (e: any) {
      setError(e?.message ?? 'The download failed');
    } finally {
      setDownloadingId(null);
    }
  }

  const missing = missingDocuments(checklist);
  const rows = requirementRows(checklist);
  const override = selfOverrideLine(checklist);
  const items = checklist?.items ?? [];
  const currentItems = items.filter((item) => item.status === 'UPLOADED');
  const itemFor = (type: string) => currentItems.find((item) => item.documentType === type);

  return (
    <div className="space-y-4">
      <Card
        title="What your employer asked for"
        subtitle={
          checklist
            ? selfHeadline(checklist)
            : loading
              ? 'Loading your checklist…'
              : 'Your checklist could not be loaded'
        }
      >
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
              <ul className="mt-3 space-y-2">
                {rows.map((row) => {
                  const item = itemFor(row.documentType);
                  return (
                    <li
                      key={row.documentType}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] px-3 py-2"
                    >
                      <span className="text-sm">
                        {row.label}
                        {row.required ? '' : ' (optional)'}
                      </span>
                      {item ? (
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="text-xs text-[var(--muted)]">
                            On file {item.uploadedAt ? formatDate(item.uploadedAt) : ''}
                          </span>
                          <VerificationBadge
                            verificationStatus={item.verificationStatus}
                            providerId={item.providerId}
                            verifiedAt={item.verifiedAt}
                            uploadedAt={item.uploadedAt}
                          />
                        </span>
                      ) : (
                        <Badge tone="neutral">Not uploaded</Badge>
                      )}
                    </li>
                  );
                })}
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

      <Alert tone="info" title="Why these documents are collected">
        <p>
          Your employer keeps them in your employment record and uses them to run payroll and
          statutory filings. They are stored in India. For an Aadhaar or a PAN, a recorded consent
          for collecting your identity document is needed before it is accepted - if you want to
          know what was recorded, or to withdraw a consent, ask your employer.
        </p>
      </Alert>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Gate 1 - presence, with each row's verification kept separate. */}
        <Card title="Your documents" subtitle="Everything you have uploaded, newest first">
          {loading && !checklist ? (
            <p className="text-sm text-[var(--muted)]">Loading…</p>
          ) : items.length === 0 ? (
            <EmptyState
              title="No documents on file"
              description="Choose a document below and upload it - it appears here."
            />
          ) : (
            <ul className="divide-y divide-[var(--border)]">
              {items.map((doc) => (
                <li key={doc.id} className="py-3 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium">{documentTypeLabel(doc.documentType)}</span>
                    <div className="flex items-center gap-2">
                      <Badge tone="neutral">{documentStatusLabel(doc.status)}</Badge>
                      {doc.status === 'UPLOADED' && (
                        <Button
                          size="sm"
                          variant="secondary"
                          className="min-h-6"
                          aria-label={`Download ${documentTypeLabel(doc.documentType)}`}
                          loading={downloadingId === doc.id}
                          disabled={downloadingId !== null && downloadingId !== doc.id}
                          onClick={() => download(doc)}
                        >
                          Download
                        </Button>
                      )}
                    </div>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
                    <VerificationBadge
                      verificationStatus={doc.verificationStatus}
                      providerId={doc.providerId}
                      verifiedAt={doc.verifiedAt}
                      uploadedAt={doc.uploadedAt}
                    />
                    <span>{doc.uploadedAt ? `Uploaded ${formatDate(doc.uploadedAt)}` : 'Not uploaded yet'}</span>
                    {doc.identifierMasked && <span className="mono">{doc.identifierMasked}</span>}
                  </div>
                  <p className="mt-1 text-xs text-[var(--muted)]">{selfFormatCheckLine(doc)}</p>
                </li>
              ))}
            </ul>
          )}
        </Card>

        {/* Gates 2 and 3, kept apart. */}
        <div className="space-y-4">
          <Card title="Identity" subtitle="Confirmed by a licensed provider">
            <p className="text-sm">{selfIdentityLine(checklist)}</p>
            <p className="mt-1 text-xs text-[var(--muted)]">A file on file is not a verified identity.</p>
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
      {message && (
        <p role="status" className="text-sm text-[var(--muted)]">
          {message}
        </p>
      )}

      <Card title="Put a document on file" subtitle="The file is checked for what it is, not for its name">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Field label="Document type">
            <select
              className="input min-h-[44px]"
              value={documentType}
              onChange={(e) => {
                setDocumentType(e.target.value);
                // The number belongs to the type: an Aadhaar number must not
                // be carried over as a PAN.
                setIdentifier('');
              }}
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
              className="min-h-[44px]"
              hint="It is masked and keyed, and the clear value is never stored."
            />
          )}
        </div>

        <FileDropzone
          file={file}
          onFile={setFile}
          accept={ALLOWED_TYPES.join(',')}
          prompt="Drop your document here, or click to choose one"
          hint={uploadHint(documentType)}
          disabled={uploading}
          maxSizeBytes={MAX_UPLOAD_BYTES}
          allowedTypes={ALLOWED_TYPES}
        />

        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button
            className="min-h-[44px]"
            onClick={() => void upload()}
            loading={uploading}
            disabled={!file}
            disabledReason={!file ? 'Choose a file first.' : undefined}
          >
            Upload the document
          </Button>
          {file && <span className="min-w-0 truncate text-xs text-[var(--muted)]">{file.name}</span>}
        </div>
      </Card>
    </div>
  );
}

export default DocumentsPanel;
