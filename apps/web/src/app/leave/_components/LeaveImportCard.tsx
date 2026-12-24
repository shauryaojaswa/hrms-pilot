'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { API_BASE, AUTH_MODE, api, authHeaders } from '@/lib/api';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Alert } from '@/components/ui/Alert';
import { Badge } from '@/components/ui/Badge';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

type LeaveType = { id?: string; code: string; name?: string };

type UploadPlanRow = {
  rowNumber?: number;
  outcome?: string;
  readyToPost?: boolean;
  matchReason?: string | null;
  leaveTypeCode?: string | null;
  from?: string | null;
  to?: string | null;
  daysRequested?: number;
  paidFromBalanceDays?: number;
  lwpDays?: number;
  clashDays?: number;
  alreadyAppliedDays?: number;
  balanceBefore?: number | null;
  balanceAfter?: number | null;
  issues?: Array<{ row?: number | null; code?: string; message?: string }>;
};

type UploadTotals = {
  rows?: number;
  ready?: number;
  needsDecision?: number;
  errors?: number;
  readyToPost?: number;
  daysRequested?: number;
  paidFromBalanceDays?: number;
  lwpDays?: number;
  clashDays?: number;
  alreadyAppliedDays?: number;
  halfDays?: number;
  lopDaysAdded?: number;
};

type UploadResponse = {
  batchId?: string;
  mode?: string;
  totals?: UploadTotals;
  rows?: UploadPlanRow[];
  committed?: { rows?: number; ledgerEntries?: number; attendanceRows?: number };
  issues?: Array<{ row?: number | null; code?: string; message?: string }>;
};

type OpeningBatch = {
  id: string;
  status: string;
  note?: string | null;
  proposed_at?: string;
  decided_at?: string | null;
  row_count?: number;
  credited_count?: number;
  skipped_existing?: number;
};

type OpeningRowDraft = {
  employeeCode: string;
  leaveTypeCode: string;
  days: string;
};

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function fmtNum(value: unknown): string {
  const n = asNumber(value);
  if (n === null) return '-';
  return n.toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

function outcomeTone(outcome: string | undefined): 'success' | 'danger' | 'warning' | 'neutral' {
  if (outcome === 'READY') return 'success';
  if (outcome === 'ERROR') return 'danger';
  if (outcome === 'NEEDS_DECISION') return 'warning';
  return 'neutral';
}

export function LeaveImportCard() {
  const [leaveTypes, setLeaveTypes] = useState<LeaveType[]>([]);
  const [uploadType, setUploadType] = useState('PL');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadPreview, setUploadPreview] = useState<UploadResponse | null>(null);
  const [uploadCommit, setUploadCommit] = useState<UploadResponse | null>(null);
  const [uploadIdemKey, setUploadIdemKey] = useState('');
  const [uploadBusy, setUploadBusy] = useState<'preview' | 'commit' | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const [openingRows, setOpeningRows] = useState<OpeningRowDraft[]>([]);
  const [openingEmployeeCode, setOpeningEmployeeCode] = useState('');
  const [openingLeaveTypeCode, setOpeningLeaveTypeCode] = useState('PL');
  const [openingDays, setOpeningDays] = useState('');
  const [openingBatches, setOpeningBatches] = useState<OpeningBatch[]>([]);
  const [openingBusy, setOpeningBusy] = useState<string | null>(null);
  const [openingError, setOpeningError] = useState<string | null>(null);
  const [openingStatus, setOpeningStatus] = useState<string | null>(null);

  const loadLeaveTypes = useCallback(async () => {
    try {
      const res = await api.get<any>('/v1/leave/types');
      const items: LeaveType[] = Array.isArray(res) ? res : (res?.items ?? []);
      setLeaveTypes(items);
      if (items.length > 0) {
        setUploadType((prev) => {
          if (prev && items.some((t) => t.code === prev)) return prev;
          const pl = items.find((t) => String(t.code).toUpperCase() === 'PL');
          return pl?.code ?? items[0]!.code;
        });
        setOpeningLeaveTypeCode((prev) => {
          if (prev && items.some((t) => t.code === prev)) return prev;
          const pl = items.find((t) => String(t.code).toUpperCase() === 'PL');
          return pl?.code ?? items[0]!.code;
        });
      }
    } catch {
      // leave types are a convenience; default PL remains usable
    }
  }, []);

  const loadOpeningBatches = useCallback(async () => {
    try {
      const res = await api.get<any>('/v1/leave/opening-balances');
      const items: OpeningBatch[] = Array.isArray(res) ? res : (res?.items ?? []);
      setOpeningBatches(items);
    } catch (e: any) {
      setOpeningError(e?.message ?? 'Opening balance batches could not be loaded.');
    }
  }, []);

  useEffect(() => {
    void loadLeaveTypes();
    void loadOpeningBatches();
  }, [loadLeaveTypes, loadOpeningBatches]);

  const previewRows = useMemo(() => (uploadPreview?.rows ?? []).slice(0, 50), [uploadPreview]);
  const previewTotals = uploadPreview?.totals;

  async function runLeavePreview() {
    setUploadError(null);
    setUploadCommit(null);
    if (!uploadFile) {
      setUploadError('Choose an .xlsx leave file first.');
      return;
    }
    if (!uploadType.trim()) {
      setUploadError('Leave type code is required for the upload.');
      return;
    }
    setUploadBusy('preview');
    try {
      const params = new URLSearchParams({ type: uploadType.trim() });
      const headers = new Headers({ 'content-type': XLSX_TYPE });
      authHeaders(headers);
      const res = await fetch(`${API_BASE}/v1/leave/upload?${params.toString()}`, {
        method: 'POST',
        headers,
        credentials: AUTH_MODE === 'dev' ? 'omit' : 'include',
        body: await uploadFile.arrayBuffer(),
      });
      const text = await res.text();
      const body = text ? JSON.parse(text) : null;
      if (!res.ok) throw new Error(body?.message ?? `Leave upload preview failed (${res.status})`);
      setUploadPreview(body as UploadResponse);
      setUploadIdemKey(crypto.randomUUID());
    } catch (e: any) {
      setUploadPreview(null);
      setUploadError(e?.message ?? 'Leave upload preview failed');
    } finally {
      setUploadBusy(null);
    }
  }

  async function runLeaveCommit() {
    if (!uploadPreview || !uploadFile) return;
    setUploadError(null);
    setUploadBusy('commit');
    try {
      const params = new URLSearchParams({ type: uploadType.trim(), commit: 'true' });
      const headers = new Headers({
        'content-type': XLSX_TYPE,
        'Idempotency-Key': uploadIdemKey || crypto.randomUUID(),
      });
      authHeaders(headers);
      const res = await fetch(`${API_BASE}/v1/leave/upload?${params.toString()}`, {
        method: 'POST',
        headers,
        credentials: AUTH_MODE === 'dev' ? 'omit' : 'include',
        body: await uploadFile.arrayBuffer(),
      });
      const text = await res.text();
      const body = text ? JSON.parse(text) : null;
      if (!res.ok) throw new Error(body?.message ?? `Leave upload commit failed (${res.status})`);
      setUploadCommit(body as UploadResponse);
    } catch (e: any) {
      setUploadError(e?.message ?? 'Leave upload commit failed');
    } finally {
      setUploadBusy(null);
    }
  }

  function addOpeningRow() {
    setOpeningError(null);
    setOpeningStatus(null);
    const code = openingEmployeeCode.trim();
    const type = openingLeaveTypeCode.trim();
    const days = openingDays.trim();
    if (!code || !type || !days) {
      setOpeningError('Employee code, leave type code and days are required to add an opening row.');
      return;
    }
    setOpeningRows((prev) => [...prev, { employeeCode: code, leaveTypeCode: type, days }]);
    setOpeningEmployeeCode('');
    setOpeningDays('');
  }

  async function proposeOpeningBalance() {
    setOpeningError(null);
    setOpeningStatus(null);
    if (openingRows.length === 0) {
      setOpeningError('Add at least one opening balance row before proposing.');
      return;
    }
    setOpeningBusy('propose');
    try {
      const items = openingRows.map((r) => ({
        employeeCode: r.employeeCode,
        leaveTypeCode: r.leaveTypeCode,
        days: Number(r.days),
      }));
      await api.post('/v1/leave/opening-balances', { items });
      setOpeningStatus('Opening balance batch proposed');
      setOpeningRows([]);
      await loadOpeningBatches();
    } catch (e: any) {
      setOpeningError(e?.message ?? 'Opening balance could not be proposed.');
    } finally {
      setOpeningBusy(null);
    }
  }

  async function approveOpeningBatch(batchId: string) {
    setOpeningError(null);
    setOpeningStatus(null);
    setOpeningBusy(`approve:${batchId}`);
    try {
      await api.post(`/v1/leave/opening-balances/${batchId}/approve`, {});
      setOpeningStatus(`Opening balance batch ${shortId(batchId)} approved.`);
      await loadOpeningBatches();
    } catch (e: any) {
      setOpeningError(e?.message ?? 'Opening balance approval failed.');
      await loadOpeningBatches();
    } finally {
      setOpeningBusy(null);
    }
  }

  async function rejectOpeningBatch(batchId: string) {
    setOpeningError(null);
    setOpeningStatus(null);
    setOpeningBusy(`reject:${batchId}`);
    try {
      await api.post(`/v1/leave/opening-balances/${batchId}/reject`, {});
      setOpeningStatus(`Opening balance batch ${shortId(batchId)} rejected.`);
      await loadOpeningBatches();
    } catch (e: any) {
      setOpeningError(e?.message ?? 'Opening balance rejection failed.');
      await loadOpeningBatches();
    } finally {
      setOpeningBusy(null);
    }
  }

  const fuzzyCount = asNumber(previewTotals?.needsDecision) ?? 0;

  return (
    <div className="space-y-4">
      <Card
        title="Leave upload from Excel"
        subtitle="Preview a leave workbook before anything is written. Commit posts leave debits and attendance rows; re-importing the same dates is safe (already-applied days are skipped)."
      >
        <div className="space-y-3">
          {uploadError ? <ErrorBanner message={uploadError} /> : null}
          <div className="flex flex-wrap items-end gap-4">
            <label className="block text-sm">
              <span className="mb-1 block font-medium">Leave upload file (.xlsx)</span>
              <input
                type="file"
                accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                aria-label="Leave upload file (.xlsx)"
                onChange={(e) => {
                  setUploadFile(e.target.files?.[0] ?? null);
                  setUploadPreview(null);
                  setUploadCommit(null);
                  setUploadError(null);
                }}
                className="text-sm"
              />
            </label>
            <label className="block text-sm">
              <span className="mb-1 block font-medium">Leave type for upload</span>
              <select
                aria-label="Leave type for upload"
                value={uploadType}
                onChange={(e) => setUploadType(e.target.value)}
                className="rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5 text-sm"
              >
                {leaveTypes.length === 0 ? <option value={uploadType || 'PL'}>{uploadType || 'PL'}</option> : null}
                {leaveTypes.map((t) => (
                  <option key={t.id ?? t.code} value={t.code}>{t.code}{t.name ? ` - ${t.name}` : ''}</option>
                ))}
              </select>
            </label>
            <Button onClick={() => void runLeavePreview()} loading={uploadBusy === 'preview'}>
              Preview leave upload
            </Button>
            <Button
              variant="secondary"
              onClick={() => void runLeaveCommit()}
              loading={uploadBusy === 'commit'}
              disabled={!uploadPreview || uploadBusy !== null}
              disabledReason={!uploadPreview ? 'Preview the leave file before committing.' : undefined}
            >
              Commit leave upload
            </Button>
          </div>

          {uploadPreview ? (
            <div className="space-y-3">
              <p className="text-sm" aria-label="Leave upload preview counts">
                Rows: <strong>{fmtNum(previewTotals?.rows)}</strong> · Ready:{' '}
                <strong>{fmtNum(previewTotals?.ready)}</strong> · Needs decision:{' '}
                <strong>{fmtNum(previewTotals?.needsDecision)}</strong> · Errors:{' '}
                <strong>{fmtNum(previewTotals?.errors)}</strong> · Ready to post:{' '}
                <strong>{fmtNum(previewTotals?.readyToPost)}</strong>
              </p>
              <p className="text-xs text-[var(--muted)]">
                Paid from balance: {fmtNum(previewTotals?.paidFromBalanceDays)} day(s) · LWP (overdraw): {fmtNum(previewTotals?.lwpDays)} day(s)
                {asNumber(previewTotals?.clashDays) ? ` · Clash days: ${fmtNum(previewTotals?.clashDays)}` : ''}
                {asNumber(previewTotals?.alreadyAppliedDays) ? ` · Already applied: ${fmtNum(previewTotals?.alreadyAppliedDays)}` : ''}
                {asNumber(previewTotals?.lopDaysAdded) ? ` · LOP days added: ${fmtNum(previewTotals?.lopDaysAdded)}` : ''}.
              </p>
              {fuzzyCount > 0 ? (
                <Alert tone="warning">
                  <p>
                    {fuzzyCount} row(s) need a human decision (fuzzy or ambiguous match). They will not be posted until confirmed.
                    This UI does not confirm fuzzy rows; review and resolve them before relying on a full commit.
                  </p>
                </Alert>
              ) : null}

              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr>
                      <th className="py-2 pr-3">Row</th>
                      <th className="py-2 pr-3">Outcome</th>
                      <th className="py-2 pr-3">Leave type</th>
                      <th className="py-2 pr-3">From</th>
                      <th className="py-2 pr-3">To</th>
                      <th className="py-2 pr-3">Days</th>
                      <th className="py-2 pr-3">Paid from balance</th>
                      <th className="py-2 pr-3">LWP</th>
                      <th className="py-2 pr-3">Balance after</th>
                      <th className="py-2">Note</th>
                    </tr>
                  </thead>
                  <tbody>
                    {previewRows.map((r, idx) => {
                      const lwp = asNumber(r.lwpDays) ?? 0;
                      return (
                        <tr key={`${r.rowNumber ?? idx}-${idx}`} className="border-t border-[var(--border)]">
                          <td className="py-2 pr-3">{r.rowNumber ?? '-'}</td>
                          <td className="py-2 pr-3">
                            <Badge tone={outcomeTone(r.outcome)}>{r.outcome ?? 'UNKNOWN'}</Badge>
                          </td>
                          <td className="py-2 pr-3">{r.leaveTypeCode ?? '-'}</td>
                          <td className="py-2 pr-3">{r.from ?? '-'}</td>
                          <td className="py-2 pr-3">{r.to ?? '-'}</td>
                          <td className="py-2 pr-3 tabular-nums">{fmtNum(r.daysRequested)}</td>
                          <td className="py-2 pr-3 tabular-nums">{fmtNum(r.paidFromBalanceDays)}</td>
                          <td className="py-2 pr-3 tabular-nums">
                            {lwp > 0 ? <span className="font-medium text-[var(--warning-text)]">{fmtNum(r.lwpDays)}</span> : fmtNum(r.lwpDays)}
                          </td>
                          <td className="py-2 pr-3 tabular-nums">{fmtNum(r.balanceAfter)}</td>
                          <td className="py-2 text-xs text-[var(--muted)]">
                            {r.matchReason ?? (r.issues?.[0]?.message ?? r.issues?.[0]?.code ?? '-')}
                            {asNumber(r.clashDays) ? ` · clash ${fmtNum(r.clashDays)}` : ''}
                            {asNumber(r.alreadyAppliedDays) ? ` · already applied ${fmtNum(r.alreadyAppliedDays)}` : ''}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {(uploadPreview.rows?.length ?? 0) > 50 ? (
                <p className="text-xs text-[var(--muted)]">Showing first 50 of {uploadPreview.rows?.length} rows.</p>
              ) : null}
            </div>
          ) : null}

          {uploadCommit ? (
            <div className="space-y-2">
              <p role="status" className="text-sm text-[var(--success-text)]">
                Leave upload committed. Rows posted: {fmtNum(uploadCommit.committed?.rows)} · Ledger entries: {fmtNum(uploadCommit.committed?.ledgerEntries)} · Attendance rows: {fmtNum(uploadCommit.committed?.attendanceRows)}.
              </p>
              {(asNumber(uploadCommit.totals?.lwpDays) ?? 0) > 0 ? (
                <p className="text-xs text-[var(--muted)]">
                  LWP recorded: {fmtNum(uploadCommit.totals?.lwpDays)} day(s) (overdraw converted to leave without pay as planned).
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      </Card>

      <Card
        title="Opening leave balances (maker-checker)"
        subtitle="Propose opening balances, then have a different person approve them. A proposer cannot approve their own batch."
      >
        <div className="space-y-3">
          {openingError ? <ErrorBanner message={openingError} /> : null}
          {openingStatus ? <p role="status" className="text-sm text-[var(--success-text)]">{openingStatus}</p> : null}

          <div className="flex flex-wrap items-end gap-3">
            <label className="block text-sm">
              <span className="mb-1 block font-medium">Employee code</span>
              <input
                aria-label="Opening employee code"
                value={openingEmployeeCode}
                onChange={(e) => setOpeningEmployeeCode(e.target.value)}
                className="rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5 text-sm"
                placeholder="EMP-001"
              />
            </label>
            <label className="block text-sm">
              <span className="mb-1 block font-medium">Leave type code</span>
              <input
                aria-label="Opening leave type code"
                value={openingLeaveTypeCode}
                onChange={(e) => setOpeningLeaveTypeCode(e.target.value)}
                className="rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5 text-sm"
                placeholder="PL"
              />
            </label>
            <label className="block text-sm">
              <span className="mb-1 block font-medium">Opening days</span>
              <input
                aria-label="Opening days"
                type="number"
                min="0"
                step="0.25"
                value={openingDays}
                onChange={(e) => setOpeningDays(e.target.value)}
                className="rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5 text-sm"
                placeholder="2"
              />
            </label>
            <Button variant="secondary" onClick={addOpeningRow}>Add opening row</Button>
          </div>

          {openingRows.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr>
                    <th className="py-2 pr-3">Employee code</th>
                    <th className="py-2 pr-3">Leave type</th>
                    <th className="py-2 pr-3">Days</th>
                    <th className="py-2"> </th>
                  </tr>
                </thead>
                <tbody>
                  {openingRows.map((r, i) => (
                    <tr key={`${r.employeeCode}-${r.leaveTypeCode}-${i}`} className="border-t border-[var(--border)]">
                      <td className="py-2 pr-3 mono">{r.employeeCode}</td>
                      <td className="py-2 pr-3">{r.leaveTypeCode}</td>
                      <td className="py-2 pr-3 tabular-nums">{r.days}</td>
                      <td className="py-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setOpeningRows((prev) => prev.filter((_, idx) => idx !== i))}
                        >
                          Remove
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-xs text-[var(--muted)]">No opening rows added yet.</p>
          )}

          <div>
            <Button
              onClick={() => void proposeOpeningBalance()}
              loading={openingBusy === 'propose'}
              disabled={openingRows.length === 0}
              disabledReason={openingRows.length === 0 ? 'Add at least one opening row first.' : undefined}
            >
              Propose opening balance
            </Button>
          </div>

          <div className="space-y-2">
            <h3 className="text-sm font-medium">Recent opening balance batches</h3>
            {openingBatches.length === 0 ? (
              <p className="text-sm text-[var(--muted)]">No opening balance batches yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr>
                      <th className="py-2 pr-3">Batch</th>
                      <th className="py-2 pr-3">Status</th>
                      <th className="py-2 pr-3">Rows</th>
                      <th className="py-2 pr-3">Credited</th>
                      <th className="py-2 pr-3">Skipped existing</th>
                      <th className="py-2">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {openingBatches.map((b) => {
                      const sid = shortId(b.id);
                      const isPending = b.status === 'PENDING';
                      return (
                        <tr key={b.id} className="border-t border-[var(--border)]">
                          <td className="py-2 pr-3 mono text-xs">{sid}</td>
                          <td className="py-2 pr-3">
                            <Badge tone={b.status === 'APPLIED' ? 'success' : b.status === 'REJECTED' ? 'danger' : 'warning'}>
                              {b.status}
                            </Badge>
                          </td>
                          <td className="py-2 pr-3 tabular-nums">{fmtNum(b.row_count)}</td>
                          <td className="py-2 pr-3 tabular-nums">{fmtNum(b.credited_count)}</td>
                          <td className="py-2 pr-3 tabular-nums">{fmtNum(b.skipped_existing)}</td>
                          <td className="py-2">
                            {isPending ? (
                              <div className="flex flex-wrap gap-2">
                                <Button
                                  size="sm"
                                  onClick={() => void approveOpeningBatch(b.id)}
                                  loading={openingBusy === `approve:${b.id}`}
                                  disabled={openingBusy !== null && openingBusy !== `approve:${b.id}`}
                                >
                                  {`Approve opening batch ${sid}`}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  onClick={() => void rejectOpeningBatch(b.id)}
                                  loading={openingBusy === `reject:${b.id}`}
                                  disabled={openingBusy !== null && openingBusy !== `reject:${b.id}`}
                                >
                                  {`Reject opening batch ${sid}`}
                                </Button>
                              </div>
                            ) : (
                              <span className="text-xs text-[var(--muted)]">No actions</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </Card>
    </div>
  );
}
