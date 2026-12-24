'use client';

/**
 * BULK DOCUMENT UPLOAD (O6).
 *
 * Name files `<employee_code>__<document_type>.<ext>` (or zip them under those
 * names) and drop them here. The server matches the code and document type
 * exactly and runs every file through the vault's own magic-byte, size and
 * consent checks. Files that do not match are listed with their reason,
 * never guessed.
 */
import { useMemo, useState } from 'react';
import Link from 'next/link';
import { API_BASE, authHeaders } from '@/lib/api';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { PageHeader } from '@/components/ui/PageHeader';
import { Stat } from '@/components/ui/Stat';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';

interface BulkItem {
  fileName: string;
  employeeCode?: string;
  documentType?: string;
  outcome: 'UPLOADED' | 'REJECTED' | 'FAILED';
  documentId?: string;
  reason?: string;
}

interface BulkResult {
  items: BulkItem[];
  summary: { total: number; uploaded: number; rejected: number; failed: number };
}

export default function BulkDocumentsUploadPage() {
  const [files, setFiles] = useState<File[]>([]);
  // One Idempotency-Key per chosen batch, kept if the user retries the upload
  // so a retried click never uploads the same batch twice.
  const [batchKey, setBatchKey] = useState(() => crypto.randomUUID());
  const [result, setResult] = useState<BulkResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isSingleZip = useMemo(
    () => files.length === 1 && files[0]!.name.toLowerCase().endsWith('.zip'),
    [files],
  );

  const upload = async () => {
    if (files.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      if (isSingleZip) form.append('file', files[0]!);
      else for (const file of files) form.append('files', file);
      const headers = new Headers({ 'idempotency-key': batchKey });
      authHeaders(headers);
      const response = await fetch(`${API_BASE}/v1/documents/bulk-upload`, {
        method: 'POST',
        headers,
        credentials: 'include',
        body: form,
      });
      const text = await response.text();
      const json = text ? JSON.parse(text) : null;
      if (!response.ok) {
        throw new Error(json?.message ?? json?.error ?? `bulk upload failed (${response.status})`);
      }
      setResult(json as BulkResult);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The upload failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Bulk upload documents"
        subtitle="Upload a ZIP archive or several files at once."
        backHref="/reports/documents"
        backLabel="Missing documents"
        actions={
          <Link href="/reports/documents" className="text-sm underline">
            View missing documents
          </Link>
        }
      />

      {error && <ErrorBanner message={error} />}

      <Card
        title="Choose files"
        subtitle="Each file must be named <employee_code>__<document_type>.<ext> — for example EMP-001__BANK_PROOF.pdf"
      >
        <div className="space-y-3">
          <div>
            <label htmlFor="bulk-files" className="label">
              Document files or ZIP
            </label>
            <input
              id="bulk-files"
              type="file"
              multiple
              accept=".zip,.pdf,image/png,image/jpeg"
              className="input"
              onChange={(event) => {
                const chosen = Array.from(event.target.files ?? []);
                setFiles(chosen);
                setBatchKey(crypto.randomUUID());
                setResult(null);
              }}
            />
            <p className="mt-1 text-xs text-[var(--muted)]">
              PDF, PNG or JPEG up to 10 MB each; a ZIP up to 100 MB uncompressed. Aadhaar and PAN uploads still need a recorded consent on the employee and are refused here if they do not have one.
            </p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              Uploads are stored against the employee code on the file name. Scans are not linked to
              Aadhaar numbers automatically and are never marked verified automatically.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button loading={busy} disabled={files.length === 0} onClick={() => void upload()}>
              Upload {files.length > 0 ? `${files.length} file${files.length === 1 ? '' : 's'}` : 'files'}
            </Button>
            <span className="text-xs text-[var(--muted)]">
              {isSingleZip ? 'Uploading one ZIP archive.' : files.length > 1 ? `Uploading ${files.length} separate files.` : 'Choose a .zip or select several files.'}
            </span>
          </div>
        </div>
      </Card>

      {result && (
        <Card title="Batch result" subtitle="Every file is listed with its outcome">
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Stat label="Files" value={result.summary.total} />
              <Stat label="Uploaded" value={result.summary.uploaded} tone="success" />
              <Stat label="Rejected" value={result.summary.rejected} tone={result.summary.rejected > 0 ? 'warning' : 'default'} />
              <Stat label="Failed" value={result.summary.failed} tone={result.summary.failed > 0 ? 'danger' : 'default'} />
            </div>
            <div className="overflow-x-auto">
              <Table>
                <THead>
                  <TR>
                    <TH>File</TH>
                    <TH>Employee code</TH>
                    <TH>Document type</TH>
                    <TH>Outcome</TH>
                    <TH>Reason</TH>
                  </TR>
                </THead>
                <TBody>
                  {result.items.map((item, index) => (
                    <TR key={`${item.fileName}-${index}`}>
                      <TD>{item.fileName}</TD>
                      <TD>{item.employeeCode ?? '—'}</TD>
                      <TD>{item.documentType ?? '—'}</TD>
                      <TD>{item.outcome}</TD>
                      <TD>{item.reason ?? '—'}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </div>
          </div>
        </Card>
      )}
    </div>
  );
}
