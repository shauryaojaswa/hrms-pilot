'use client';

/**
 * One-time entries upload card (O5) over `/v1/payroll/one-time-entries/import`.
 * Preview is read-only; commit (`?commit=true`) writes entries and is
 * idempotent by content (re-import reports ALREADY_EXISTS and creates 0 new).
 */
import { useEffect, useState } from 'react';
import { API_BASE, AUTH_MODE, api, authHeaders } from '@/lib/api';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Badge } from '@/components/ui/Badge';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

interface PeriodOption {
  id: string;
  periodKey: string | null;
  label: string | null;
  startDate: string;
  endDate: string;
}

interface EntryItem {
  code: string;
  label: string;
  kind: 'EARNING' | 'DEDUCTION';
  amountPaisa: string;
  wageCharacter: string | null;
  outcome: string;
}

interface ImportRow {
  row: number;
  employeeCode: string;
  outcome: 'READY' | 'REJECT';
  items: EntryItem[];
  errors: Array<{ code: string; message: string }>;
}

interface ImportResponse {
  status: 'PREVIEWED' | 'COMMITTED';
  counts: {
    rows: number;
    rowsRejected: number;
    plannedCreate: number;
    entriesCreated: number;
    entriesAlreadyExists: number;
    duplicateInFile: number;
    entriesFailed: number;
    skippedBlankRows: number;
  };
  rows: ImportRow[];
}

export function OneTimeImportCard() {
  const [periods, setPeriods] = useState<PeriodOption[]>([]);
  const [periodId, setPeriodId] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportResponse | null>(null);
  const [committed, setCommitted] = useState(false);
  const [idemKey, setIdemKey] = useState('');
  const [busy, setBusy] = useState<'preview' | 'commit' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .get<{ items: PeriodOption[] }>('/v1/payroll/periods')
      .then((res) => {
        const items = res.items ?? [];
        setPeriods(items);
        if (items.length > 0) setPeriodId((cur) => cur || items[0]!.id);
      })
      .catch(() => {
        setPeriods([]);
      });
  }, []);

  async function send(commitMode: boolean) {
    setError(null);
    if (!file) {
      setError('Choose an .xlsx one-time entries file first.');
      return;
    }
    if (!periodId) {
      setError('Choose a stored payroll period first (one-time entries attach to an existing period).');
      return;
    }
    setBusy(commitMode ? 'commit' : 'preview');
    try {
      const params = new URLSearchParams({ periodId });
      if (commitMode) params.set('commit', 'true');
      const headers = new Headers({ 'content-type': XLSX_TYPE });
      authHeaders(headers);
      if (commitMode) headers.set('idempotency-key', idemKey || crypto.randomUUID());
      const res = await fetch(
        `${API_BASE}/v1/payroll/one-time-entries/import?${params.toString()}`,
        {
          method: 'POST',
          headers,
          credentials: AUTH_MODE === 'dev' ? 'omit' : 'include',
          body: await file.arrayBuffer(),
        },
      );
      const text = await res.text();
      const body = text ? JSON.parse(text) : null;
      if (!res.ok) throw new Error(body?.message ?? `Request failed (${res.status})`);
      if (commitMode) {
        setCommitted(true);
        setPreview(body as ImportResponse);
      } else {
        setPreview(body as ImportResponse);
        setCommitted(false);
        setIdemKey(crypto.randomUUID());
      }
    } catch (e: any) {
      setError(e?.message ?? 'One-time upload failed');
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card
      title="One-time entries upload"
      subtitle="Upload incentive, travel reimbursement, advance or other deduction rows for an existing payroll period. Preview writes nothing; committing twice adds nothing a second time."
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <label className="block text-sm">
            <span className="mb-1 block font-medium">Payroll period for one-time upload</span>
            <select
              aria-label="Payroll period for one-time upload"
              value={periodId}
              onChange={(e) => {
                setPeriodId(e.target.value);
                setPreview(null);
                setCommitted(false);
              }}
              className="rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5"
            >
              {periods.length === 0 ? <option value="">No stored periods yet</option> : null}
              {periods.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label ?? `${p.startDate} to ${p.endDate}`}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium">One-time entries Excel file</span>
            <input
              type="file"
              aria-label="One-time entries Excel file"
              accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null);
                setPreview(null);
                setCommitted(false);
              }}
            />
          </label>
          <Button variant="secondary" onClick={() => void send(false)} loading={busy === 'preview'}>
            Preview one-time upload
          </Button>
          <Button
            onClick={() => void send(true)}
            loading={busy === 'commit'}
            disabled={!preview || committed}
            disabledReason={!preview ? 'Preview first' : committed ? 'Already committed; preview again' : undefined}
          >
            Commit one-time upload
          </Button>
        </div>

        {error ? <ErrorBanner message={error} /> : null}

        {preview ? (
          <div className="space-y-2">
            <p className="text-sm" aria-label="One-time preview summary">
              {preview.status === 'COMMITTED'
                ? `Committed entries: ${preview.counts.entriesCreated} created, ${preview.counts.entriesAlreadyExists} already existing, ${preview.counts.entriesFailed} failed.`
                : `Planned new entries: ${preview.counts.plannedCreate} · Already existing: ${preview.counts.entriesAlreadyExists} · Duplicate in file: ${preview.counts.duplicateInFile} · Rows rejected: ${preview.counts.rowsRejected}`}
            </p>
            {committed ? (
              <p role="status" className="text-sm text-[var(--success-text)]">
                One-time upload committed: {preview.counts.entriesCreated} new entries written.
              </p>
            ) : null}
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr>
                    <th className="py-1.5 pr-2">Row</th>
                    <th className="py-1.5 pr-2">Code</th>
                    <th className="py-1.5 pr-2">Row outcome</th>
                    <th className="py-1.5 pr-2">Items</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.slice(0, 50).map((r) => (
                    <tr key={r.row} className="border-t border-[var(--border)]">
                      <td className="py-1.5 pr-2">{r.row}</td>
                      <td className="mono py-1.5 pr-2">{r.employeeCode || '—'}</td>
                      <td className="py-1.5 pr-2">
                        <Badge tone={r.outcome === 'REJECT' ? 'danger' : 'success'}>{r.outcome}</Badge>
                      </td>
                      <td className="mono py-1.5 pr-2">
                        {r.items.length
                          ? r.items.map((i) => `${i.code}:${i.outcome}`).join(', ')
                          : r.errors.map((e) => e.code).join(', ') || '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
      </div>
    </Card>
  );
}
