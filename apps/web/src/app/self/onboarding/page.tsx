'use client';

/**
 * THE EMPLOYEE'S OWN ONBOARDING (master prompt B1).
 *
 * WHAT THIS PAGE IS
 *
 * The employee's side of the joining checklist: what the employer asked for,
 * what is on file, what a provider has (or has not) confirmed, and whether
 * payroll may proceed. The upload goes through the self documents API
 * (`POST /v1/self/documents`), which is the ONLY upload path in the product:
 * there is no second one to keep in step.
 *
 * NO EMPLOYEE ID, ANYWHERE
 *
 * The route carries no employee id, so there is nothing to name a colleague
 * with. The employee is whoever the session resolves to, and the database
 * narrows the rows to them as well.
 *
 * THE THREE GATES ARE KEPT APART
 *
 * What is on file, what a provider has confirmed, and whether payroll may
 * proceed. They are never merged, and there is no badge that could be read
 * as "verified".
 *
 * THE VERIFICATION STATE IS NOT VERIFIED, AND THE PAGE SAYS WHY
 *
 * No licensed Aadhaar or PAN provider is connected to this build, so every
 * document here is on file and NOT verified. The page says that in words -
 * "verification needs a licensed provider" - instead of leaving the employee
 * to wonder whether a green tick was withheld.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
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
import { PageHeader } from '@/components/ui/PageHeader';
import { NotLinkedCard, SelfLoading } from '../_components/SelfStates';
import { documentStatusLabel, documentTypeLabel } from '../_components/labels';
import { IDENTIFIER_DOCUMENT_TYPES, UPLOAD_TYPE_OPTIONS } from '../_components/self-documents';
import {
  onboardingIdentityLine,
  onboardingItems,
  onboardingOverrideLine,
  onboardingProcessingLine,
  onboardingProgress,
  verificationExplainer,
  type OnboardingChecklist,
} from './_components/onboarding';

/** The API's own cap (DocumentsService.MAX_UPLOAD_BYTES). */
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ALLOWED_TYPES = ['application/pdf', 'image/png', 'image/jpeg'];

export default function SelfOnboardingPage() {
  const [checklist, setChecklist] = useState<OnboardingChecklist | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [unbound, setUnbound] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const [documentType, setDocumentType] = useState<string>(UPLOAD_TYPE_OPTIONS[0]!.value);
  const [identifier, setIdentifier] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const typeSelect = useRef<HTMLSelectElement | null>(null);
  const lastUploaded = useRef<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setUnbound(false);
    try {
      const data = await api.get<OnboardingChecklist>('/v1/self/documents');
      setChecklist(data);
    } catch (e: any) {
      if (e?.status === 403) {
        setChecklist(null);
        setUnbound(true);
        return;
      }
      setError(e?.message ?? 'Could not load your checklist');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * After an upload, the focus moves to the item that changed and the status
   * line announces it. A keyboard user must not have to hunt for what
   * changed.
   */
  useEffect(() => {
    if (!message || !lastUploaded.current) return;
    const element = document.getElementById(`onboarding-item-${lastUploaded.current}`);
    element?.focus();
  }, [message]);

  async function upload() {
    if (!file) return;
    setUploading(true);
    setMessage(null);
    setUploadError(null);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('documentType', documentType);
      if (IDENTIFIER_DOCUMENT_TYPES.includes(documentType) && identifier.trim().length > 0) {
        form.append('identifier', identifier.trim());
      }
      await api.upload('/v1/self/documents', form);
      lastUploaded.current = documentType;
      setIdentifier('');
      setFile(null);
      setMessage('Uploaded. The document is on file and NOT verified - verification needs a licensed provider.');
      await load();
    } catch (e: any) {
      setUploadError(e?.message ?? 'The upload failed');
    } finally {
      setUploading(false);
    }
  }

  const items = onboardingItems(checklist);
  const progress = onboardingProgress(checklist);
  const override = onboardingOverrideLine(checklist);

  if (loading && !checklist) return <SelfLoading />;

  if (unbound) {
    return (
      <div className="space-y-4">
        <PageHeader title="Onboarding" />
        <NotLinkedCard />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Onboarding"
        subtitle="What your employer asked for, what is on file, and what has been verified."
      />

      {error && <ErrorBanner message={error} onRetry={load} />}

      <Card
        title="Your joining checklist"
        subtitle={progress.label}
        actions={
          progress.total > 0 ? (
            <progress
              className="w-28"
              style={{ accentColor: 'var(--accent)' }}
              value={progress.done}
              max={progress.total}
              aria-label="Documents on file"
            />
          ) : null
        }
      >
        {items.length === 0 ? (
          <EmptyState
            title="Nothing has been asked for yet"
            description="Your employer has not added any documents to your checklist. If you were told to send something, ask them to add it to your checklist first."
          />
        ) : (
          <ol className="space-y-2">
            {items.map((item) => (
              <li
                key={item.documentType}
                id={`onboarding-item-${item.documentType}`}
                tabIndex={-1}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] px-3 py-2 focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
              >
                <span className="text-sm">
                  {item.label}
                  {item.required ? '' : ' (optional)'}
                </span>
                <span className="flex flex-wrap items-center gap-2">
                  <Badge tone="neutral">{item.presenceLabel}</Badge>
                  {item.verificationLabel ? (
                    <Badge tone={item.verificationTone}>{item.verificationLabel}</Badge>
                  ) : null}
                  {item.uploadedAt ? (
                    <span className="text-xs text-[var(--muted)]">{formatDate(item.uploadedAt)}</span>
                  ) : null}
                  {item.presence === 'MISSING' ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      className="min-h-[44px]"
                      onClick={() => {
                        setDocumentType(item.documentType);
                        setIdentifier('');
                        typeSelect.current?.focus();
                      }}
                    >
                      Upload this
                    </Button>
                  ) : null}
                </span>
              </li>
            ))}
          </ol>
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
        <Card title="Your documents" subtitle="Everything you have uploaded, newest first">
          {(checklist?.items ?? []).length === 0 ? (
            <p className="text-sm text-[var(--muted)]">
              Nothing uploaded yet. Choose a document below and send it.
            </p>
          ) : (
            <ul className="divide-y divide-[var(--border)]">
              {(checklist?.items ?? []).map((document) => (
                <li key={document.id} className="py-3 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium">{documentTypeLabel(document.documentType)}</span>
                    <Badge tone="neutral">{documentStatusLabel(document.status)}</Badge>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[var(--muted)]">
                    <span>
                      {document.uploadedAt ? `Uploaded ${formatDate(document.uploadedAt)}` : 'Not uploaded yet'}
                    </span>
                    {document.identifierMasked ? <span className="mono">{document.identifierMasked}</span> : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <div className="space-y-4">
          <Card title="Identity" subtitle="Confirmed by a licensed provider">
            <p className="text-sm">{onboardingIdentityLine(checklist?.gates)}</p>
            <p className="mt-2 text-xs text-[var(--muted)]">{verificationExplainer(checklist?.gates)}</p>
          </Card>

          <Card title="Payroll processing" subtitle="A decision, not a document status">
            <p className="text-sm">{onboardingProcessingLine(checklist?.gates)}</p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              {checklist?.gates?.processing?.identityVerified
                ? 'The identity was confirmed by a provider.'
                : 'This says nothing about the identity.'}
            </p>
            {override ? (
              <p className="mt-2 rounded-md border border-[var(--warning-border)] bg-[var(--warning-bg)] px-2 py-1 text-xs text-[var(--warning-text)]">
                {override}
              </p>
            ) : null}
          </Card>
        </div>
      </div>

      <Card title="Send a document" subtitle="The file is checked for what it is, not for its name">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Field label="Document type">
            <select
              ref={typeSelect}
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
          hint="A PDF, a PNG or a JPEG, up to 10 MB. The content is checked, not the file name."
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
            Send the document
          </Button>
          {file && <span className="min-w-0 truncate text-xs text-[var(--muted)]">{file.name}</span>}
        </div>
        {uploadError && <p className="mt-2 text-xs text-[var(--danger)]">{uploadError}</p>}
      </Card>

      {message && (
        <p role="status" className="text-sm text-[var(--muted)]">
          {message}
        </p>
      )}
    </div>
  );
}
