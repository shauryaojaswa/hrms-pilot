'use client';

import { useState } from 'react';
import { api } from '@/lib/api';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Alert } from '@/components/ui/Alert';
import { ErrorBanner } from '@/components/ui/ErrorBanner';

/**
 * The run's own files: the salary register (Excel / PDF / CSV) and the
 * per-day salary views.
 *
 * The statutory exports (ECR, ESI, PT, LWF, TDS, employee register) live in
 * the header's ExportMenu; this card adds the files that menu does not offer
 * and duplicates none of it.
 *
 * An unlocked run is a DRAFT. The API says so in the file itself - a
 * watermark and a `-DRAFT` filename - and the card says so BEFORE anyone
 * downloads, so a draft is never mistaken for the money that was finalised.
 */

interface FileAction {
  key: string;
  label: string;
  path: string;
}

function actionsFor(runId: string): FileAction[] {
  const base = `/v1/payroll/runs/${runId}`;
  return [
    { key: 'register-xlsx', label: 'Download salary register (Excel)', path: `${base}/register.xlsx` },
    { key: 'register-pdf', label: 'Download salary register (PDF)', path: `${base}/register.pdf` },
    { key: 'register-csv', label: 'Download salary register (CSV)', path: `${base}/register.csv` },
    { key: 'per-day-rate-xlsx', label: 'Download per-day rate view (Excel)', path: `${base}/per-day?view=rate&format=xlsx` },
    { key: 'per-day-day-xlsx', label: 'Download per-day day view (Excel)', path: `${base}/per-day?view=day&format=xlsx` },
    { key: 'payslips-zip', label: 'Download all salary slips (ZIP)', path: `/v1/payroll/payslips/archive?runId=${runId}` },
  ];
}

export function RunExportsCard({ runId, status }: { runId: string; status: string }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastDownloaded, setLastDownloaded] = useState<string | null>(null);

  // The status the page already loaded tells us whether the run is final:
  // the API also sends it as a header, but a header is not a prop.
  const isFinal = status === 'LOCKED' || status === 'PUBLISHED';

  const download = async (action: FileAction) => {
    setBusy(action.key);
    setError(null);
    try {
      const file = await api.download(action.path);
      const url = URL.createObjectURL(file.blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = file.filename || action.key;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      // Revoking synchronously after anchor.click() cancels large blob downloads
      // (e.g. a multi-MB 95-payslip ZIP) before Chromium's download manager opens
      // the URL. Defer revocation just like single payslip downloads do.
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setLastDownloaded(file.filename || action.key);
    } catch (e: any) {
      // A missing role (403), an unknown run (404) or a refused format (400)
      // must say so: a button that silently does nothing is worse than none.
      setError(e?.message ?? 'Download failed');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card title="Run files" subtitle="The salary register and the per-day salary views for this run.">
      <div className="space-y-3">
        {isFinal ? (
          <p className="text-sm text-[var(--muted)]">Finalised files for a locked run - no DRAFT watermark.</p>
        ) : (
          <Alert tone="warning">
            <p>
              DRAFT - not final. This run is not locked, so every file is watermarked and its
              filename carries -DRAFT.
            </p>
          </Alert>
        )}

        <div className="flex flex-wrap gap-2">
          {actionsFor(runId).map((action) => (
            <Button
              key={action.key}
              variant="secondary"
              size="sm"
              loading={busy === action.key}
              disabled={busy !== null && busy !== action.key}
              onClick={() => download(action)}
            >
              {action.label}
            </Button>
          ))}
        </div>

        <p className="text-xs text-[var(--muted)]">
          Excel is the large-run format: the per-day day view can hold thousands of rows.
        </p>

        {error && <ErrorBanner message={error} />}
        {lastDownloaded && (
          <p role="status" className="text-sm text-[var(--success-text)]">
            Last downloaded: <span className="mono">{lastDownloaded}</span>
          </p>
        )}
      </div>
    </Card>
  );
}
