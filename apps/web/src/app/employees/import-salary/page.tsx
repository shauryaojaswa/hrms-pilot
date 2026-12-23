'use client';

/**
 * Per-employee salary register import wizard (O5) over `/v1/salary-imports`.
 *
 * Two real steps against the API:
 *   1. Preview: raw `.xlsx` bytes + required `validFrom` (never defaulted to
 *      today). Shows CREATE/UPDATE/UNCHANGED/REJECT counts, rows and the
 *      `Fixed Inhand` CHECK (a check only, never a component).
 *   2. Commit: `POST /v1/salary-imports/:id/commit` with one Idempotency-Key
 *      per preview. Commit response shows how many salary versions were
 *      created/updated and a re-check shows `alreadyCommitted` (re-import
 *      adds nothing).
 */
import { useState } from 'react';
import { API_BASE, AUTH_MODE, api, authHeaders } from '@/lib/api';
import { PageHeader } from '@/components/ui/PageHeader';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Alert } from '@/components/ui/Alert';
import { Badge } from '@/components/ui/Badge';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

interface PreviewRow {
  sheet: string;
  row: number;
  employeeCode: string | null;
  outcome: string;
  reason: string | null;
  monthly?: Record<string, string>;
  fixedInhand?: { status: 'MATCH' | 'DIFFERS' | 'UNVERIFIED' } | null;
}

interface PreviewResponse {
  importId: string;
  status: string;
  validFrom: string;
  counts: { create: number; update: number; unchanged: number; needsDecision: number; rejected: number };
  fixedInhand?: { present: boolean; matched: number; differed: number; unverified: number };
  rows: PreviewRow[];
}

interface CommitResponse {
  status: string;
  alreadyCommitted: boolean;
  created: number;
  updated: number;
  unchanged: number;
  rejected: number;
}

interface RawCommitResponse {
  status?: string;
  alreadyCommitted?: boolean;
  unchanged?: number;
  committed?: {
    created?: number;
    updated?: number;
    unchanged?: number;
    rejected?: number;
  };
}

function rupeesFromPaise(paise: string): string {
  const n = Number(paise) / 100;
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export default function SalaryImportPage() {
  const [file, setFile] = useState<File | null>(null);
  const [validFrom, setValidFrom] = useState('');
  const [sheet, setSheet] = useState('');
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [commitResult, setCommitResult] = useState<CommitResponse | null>(null);
  const [idemKey, setIdemKey] = useState('');
  const [busy, setBusy] = useState<'preview' | 'commit' | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function runPreview() {
    setError(null);
    setCommitResult(null);
    if (!file) {
      setError('Choose an .xlsx salary register file first.');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(validFrom)) {
      setError('Effective from date is required (YYYY-MM-DD); a salary effective date is never invented.');
      return;
    }
    setBusy('preview');
    try {
      const params = new URLSearchParams({ validFrom });
      if (sheet.trim()) params.set('sheet', sheet.trim());
      const headers = new Headers({ 'content-type': XLSX_TYPE });
      authHeaders(headers);
      const res = await fetch(`${API_BASE}/v1/salary-imports?${params.toString()}`, {
        method: 'POST',
        headers,
        credentials: AUTH_MODE === 'dev' ? 'omit' : 'include',
        body: await file.arrayBuffer(),
      });
      const text = await res.text();
      const body = text ? JSON.parse(text) : null;
      if (!res.ok) throw new Error(body?.message ?? `Preview failed (${res.status})`);
      setPreview(body as PreviewResponse);
      setIdemKey(crypto.randomUUID());
    } catch (e: any) {
      setPreview(null);
      setError(e?.message ?? 'Preview failed');
    } finally {
      setBusy(null);
    }
  }

  async function runCommit() {
    if (!preview) return;
    setError(null);
    setBusy('commit');
    try {
      const raw = await api.post<RawCommitResponse>(
        `/v1/salary-imports/${preview.importId}/commit`,
        {},
        { 'Idempotency-Key': idemKey || crypto.randomUUID() },
      );
      // The API nests actual commit outcomes under `committed` (top-level
      // create/update are the earlier PREVIEW counts — never show them as
      // what commit just wrote).
      const made = raw.committed ?? {};
      setCommitResult({
        status: String(raw.status ?? 'COMMITTED'),
        alreadyCommitted: raw.alreadyCommitted === true,
        created: Number(made.created ?? 0),
        updated: Number(made.updated ?? 0),
        unchanged: Number(made.unchanged ?? 0),
        rejected: Number(made.rejected ?? 0),
      });
    } catch (e: any) {
      setError(e?.message ?? 'Commit failed');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Import salaries from Excel"
        subtitle="Preview fixed component amounts from a salary register before anything is written. Commit creates effective-dated salary versions; re-importing the same file changes nothing."
      />
      {error ? <ErrorBanner message={error} /> : null}

      <Card title="1. Choose register and effective date" subtitle="Columns recognised: Emp Code (or Update Emp code), Basic + DA, HRA, Mobile, TA, Washing Allowance, Statutory_ Bonus, Stipend. Fixed Inhand is checked, never stored as a component.">
        <div className="flex flex-wrap items-end gap-4">
          <label className="block text-sm">
            <span className="mb-1 block font-medium">Salary register file (.xlsx)</span>
            <input
              type="file"
              accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              aria-label="Salary register file (.xlsx)"
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null);
                setPreview(null);
                setCommitResult(null);
              }}
              className="text-sm"
            />
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium">Effective from</span>
            <input
              type="date"
              aria-label="Effective from"
              value={validFrom}
              onChange={(e) => setValidFrom(e.target.value)}
              className="rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5"
            />
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium">Sheet name (optional)</span>
            <input
              type="text"
              aria-label="Sheet name (optional)"
              value={sheet}
              onChange={(e) => setSheet(e.target.value)}
              placeholder="First salary sheet"
              className="rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5"
            />
          </label>
          <Button onClick={() => void runPreview()} loading={busy === 'preview'}>
            Preview salary import
          </Button>
        </div>
      </Card>

      {preview ? (
        <Card title="2. Review preview and commit" subtitle={`Effective from ${preview.validFrom} · batch ${preview.importId.slice(0, 8)}`}>
          <div className="space-y-3">
            <p className="text-sm" aria-label="Preview counts">
              New versions: <strong>{preview.counts.create}</strong> · Updates:{' '}
              <strong>{preview.counts.update}</strong> · Already unchanged:{' '}
              <strong>{preview.counts.unchanged}</strong> · Rejected:{' '}
              <strong>{preview.counts.rejected}</strong>
            </p>
            {preview.fixedInhand?.present ? (
              <p className="text-xs text-[var(--muted)]">
                Fixed Inhand check (never a component): {preview.fixedInhand.matched} match,{' '}
                {preview.fixedInhand.differed} differ, {preview.fixedInhand.unverified} unverified.
              </p>
            ) : null}

            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr>
                    <th className="py-2 pr-3">Row</th>
                    <th className="py-2 pr-3">Employee code</th>
                    <th className="py-2 pr-3">Outcome</th>
                    <th className="py-2 pr-3">Monthly components (Rs)</th>
                    <th className="py-2">Fixed Inhand</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((r) => (
                    <tr key={`${r.sheet}-${r.row}`} className="border-t border-[var(--border)]">
                      <td className="py-2 pr-3">{r.row}</td>
                      <td className="mono py-2 pr-3">{r.employeeCode ?? '—'}</td>
                      <td className="py-2 pr-3">
                        <Badge tone={r.outcome === 'REJECT' ? 'danger' : r.outcome === 'UNCHANGED' ? 'neutral' : 'success'}>
                          {r.outcome}
                        </Badge>
                        {r.reason ? <span className="ml-2 text-xs text-[var(--muted)]">{r.reason}</span> : null}
                      </td>
                      <td className="mono py-2 pr-3">
                        {r.monthly
                          ? Object.entries(r.monthly)
                              .map(([code, paise]) => `${code}: ${rupeesFromPaise(paise)}`)
                              .join(', ')
                          : '—'}
                      </td>
                      <td className="py-2">{r.fixedInhand?.status ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <Button
                onClick={() => void runCommit()}
                loading={busy === 'commit'}
                disabled={commitResult !== null}
                disabledReason={commitResult !== null ? 'This preview was already committed; preview again for a new import.' : undefined}
              >
                Commit salary import
              </Button>
              {commitResult ? (
                <p role="status" className="text-sm text-[var(--success-text)]">
                  {commitResult.alreadyCommitted
                    ? 'Already committed: re-commit wrote nothing new.'
                    : `Committed: ${commitResult.created} created, ${commitResult.updated} updated, ${commitResult.unchanged} unchanged, ${commitResult.rejected} rejected.`}
                </p>
              ) : null}
            </div>
            {commitResult ? (
              <Alert tone="info">
                <p>
                  Re-preview the same file to confirm every row comes back Unchanged and no second salary
                  version is created.
                </p>
              </Alert>
            ) : null}
          </div>
        </Card>
      ) : null}
    </div>
  );
}
