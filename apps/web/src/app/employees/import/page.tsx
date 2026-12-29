'use client';

/**
 * Employee Master .xlsx import — with unmistakable upload status, explicit
 * delete/clear options, and per-field + per-row verification.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { FileDropzone } from '@/components/ui/FileDropzone';
import { Select } from '@/components/ui/Select';
import { Stat } from '@/components/ui/Stat';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { useToast } from '@/hooks/useToast';
import { API_BASE, api, authHeaders } from '@/lib/api';

const XLSX_CT = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

interface ColumnSpec {
  key: string;
  header: string;
  colLetter: string;
  label: string;
  defaultRequired: boolean;
  locked?: boolean;
  format: string;
  example: string;
  note: string;
}

const COLUMNS: ColumnSpec[] = [
  { key: 'project', header: 'Project', colLetter: 'A', label: 'Project', defaultRequired: false, format: 'Text', example: 'Bengaluru Plant', note: 'Project / unit tag (checked if marked required).' },
  { key: 'employeeCode', header: 'Emp Code', colLetter: 'B', label: 'Emp Code', defaultRequired: true, locked: true, format: 'Text', example: 'EMP001', note: 'The employee code from HR (always required).' },
  { key: 'fullName', header: 'Emp Name', colLetter: 'C', label: 'Emp Name', defaultRequired: true, locked: true, format: 'Text', example: 'Ananya Rao', note: 'The full name (always required).' },
  { key: 'fatherName', header: 'Father name', colLetter: 'D', label: 'Father name', defaultRequired: false, format: 'Text', example: 'Rohan Rao', note: 'The father’s name.' },
  { key: 'dateOfBirth', header: 'DOB', colLetter: 'E', label: 'DOB', defaultRequired: false, format: 'YYYY-MM-DD', example: '1992-04-11', note: 'Needed for the age-based rules.' },
  { key: 'dateOfJoining', header: 'DOJ', colLetter: 'F', label: 'DOJ', defaultRequired: true, format: 'YYYY-MM-DD', example: '2024-02-01', note: 'The date they joined. If optional and blank, saved as DRAFT.' },
  { key: 'dateOfExit', header: 'DOL', colLetter: 'G', label: 'DOL', defaultRequired: false, format: 'YYYY-MM-DD', example: '2026-10-31', note: 'Date of leaving — leave blank for current staff.' },
  { key: 'gender', header: 'Gender', colLetter: 'H', label: 'Gender', defaultRequired: false, format: 'MALE | FEMALE | OTHER', example: 'FEMALE', note: 'Some rules differ by gender (M / F also accepted).' },
  { key: 'presentAddress', header: 'Present Address', colLetter: 'I', label: 'Present Address', defaultRequired: false, format: 'Text', example: 'Flat 12, MG Road', note: 'Address they live at now (used on payslip).' },
  { key: 'city', header: 'City', colLetter: 'J', label: 'City (present)', defaultRequired: false, format: 'Text', example: 'Bengaluru', note: 'City of present address (first City column, J).' },
  { key: 'state', header: 'State', colLetter: 'K', label: 'State', defaultRequired: false, format: 'State or 2-letter code', example: 'Karnataka', note: 'Present/work state (first State column, K) — picks work location for PT.' },
  { key: 'permanentAddress', header: 'Permanent Address', colLetter: 'L', label: 'Permanent Address', defaultRequired: false, format: 'Text', example: 'Flat 12, MG Road', note: 'Permanent address (blank = same as present).' },
  { key: 'permanentCity', header: 'City ', colLetter: 'M', label: 'City (permanent)', defaultRequired: false, format: 'Text', example: 'Bengaluru', note: 'Second City column (M) — permanent city. Blank = same as present.' },
  { key: 'permanentState', header: 'State', colLetter: 'N', label: 'State (permanent)', defaultRequired: false, format: 'Text', example: 'Karnataka', note: 'Second State column (N) — permanent state. Blank = same as present.' },
  { key: 'mobile', header: 'Mobile No', colLetter: 'O', label: 'Mobile No', defaultRequired: false, format: 'Digits', example: '9822000001', note: 'Contact phone number.' },
  { key: 'aadhaar', header: 'Aadhar Card No', colLetter: 'P', label: 'Aadhar Card No', defaultRequired: false, format: '12 digits (optional)', example: '(blank)', note: 'Optional. Validated and encrypted at rest; blank allowed.' },
  { key: 'pan', header: 'Pan No', colLetter: 'Q', label: 'Pan No', defaultRequired: false, format: 'ABCDE1234F', example: 'QZKAA3101R', note: 'PAN for tax. Encrypted at rest.' },
  { key: 'bankAccountNumber', header: 'Bank No', colLetter: 'R', label: 'Bank No', defaultRequired: false, format: '6-25 digits', example: '660100000001', note: 'Bank account number. Shown masked afterwards; needs IFSC.' },
  { key: 'ifsc', header: 'IFSC Code', colLetter: 'S', label: 'IFSC Code', defaultRequired: false, format: '11 characters', example: 'HDFC0001234', note: 'Bank branch IFSC. Validated on import.' },
  { key: 'uan', header: 'UAN No', colLetter: 'T', label: 'UAN No', defaultRequired: false, format: '12 digits', example: '992000000001', note: 'Universal Account Number for PF. Encrypted at rest.' },
  { key: 'pfAccountNumber', header: 'PF Account No', colLetter: 'U', label: 'PF Account No', defaultRequired: false, format: '4-32 letters/digits', example: 'PF841001', note: 'PF member account number. Encrypted at rest.' },
  { key: 'esicNumber', header: 'ESIC N0', colLetter: 'V', label: 'ESIC N0', defaultRequired: false, format: '10 digits', example: '5400100001', note: 'ESIC IP number (10 digits; "No ESIC" treated as blank). Encrypted.' },
];

const DEFAULT_REQUIRED_MAP: Record<string, boolean> = Object.fromEntries(
  COLUMNS.map((c) => [c.key, c.defaultRequired]),
);

const REQUIRED_OPTIONS = [
  { value: 'required', label: 'required' },
  { value: 'optional', label: 'optional' },
];

interface WorkLocation {
  id: string;
  name: string;
}

interface RowResult {
  row: number;
  employeeCode: string | null;
  outcome: 'CREATED' | 'SKIPPED_EXISTING' | 'REJECTED';
  employeeId?: string | null;
  employeeStatus?: string;
  reason: string | null;
}

interface FieldSummaryRow {
  key: string;
  header: string;
  colLetter: string;
  label: string;
  required: boolean;
  inFile: boolean;
  provided: number;
  missing: number;
  invalid: number;
}

interface ImportOutcome {
  importId?: string;
  importedAt?: string;
  imported?: { employees?: number; bankAccounts?: number; active?: number; draft?: number };
  skipped?: number;
  skippedExisting?: number;
  errors?: Array<{ row?: number; message?: string }>;
  warnings?: string[];
  unmappedColumns?: string[];
  results?: RowResult[];
  fieldSummary?: FieldSummaryRow[];
}

interface UndoOutcome {
  deleted?: number;
  markedExited?: number;
  alreadyGone?: number;
}

export default function EmployeeImportPage() {
  const toast = useToast();

  const [file, setFile] = useState<File | null>(null);
  const [dropzoneKey, setDropzoneKey] = useState(0);
  const [selectedAt, setSelectedAt] = useState<string | null>(null);
  const [requiredMap, setRequiredMap] = useState<Record<string, boolean>>({ ...DEFAULT_REQUIRED_MAP });
  const [locations, setLocations] = useState<WorkLocation[]>([]);
  const [locationId, setLocationId] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportOutcome | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [undoResult, setUndoResult] = useState<UndoOutcome | null>(null);
  const [deletedBatch, setDeletedBatch] = useState(false);

  const requiredKeys = useMemo(
    () => COLUMNS.filter((c) => requiredMap[c.key] || c.locked).map((c) => c.key),
    [requiredMap],
  );
  const requiredLabels = useMemo(
    () => COLUMNS.filter((c) => requiredKeys.includes(c.key)).map((c) => c.header.trim()),
    [requiredKeys],
  );

  useEffect(() => {
    let cancelled = false;
    api
      .get<{ items: WorkLocation[] }>('/v1/work-locations')
      .then((r) => {
        if (!cancelled) setLocations(r.items ?? []);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const locationOptions = useMemo(
    () => [
      { value: '', label: 'Auto by employee State (fallback to first work location)' },
      ...locations.map((l) => ({ value: l.id, label: `Default: ${l.name}` })),
    ],
    [locations],
  );

  const setColumnRequired = useCallback((key: string, isRequired: boolean) => {
    setRequiredMap((prev) => ({ ...prev, [key]: isRequired }));
  }, []);

  const clearFileSelection = useCallback(() => {
    setFile(null);
    setSelectedAt(null);
    setDropzoneKey((k) => k + 1);
  }, []);

  const clearAllStatus = useCallback(() => {
    setFile(null);
    setSelectedAt(null);
    setResult(null);
    setUploadError(null);
    setUndoResult(null);
    setDeletedBatch(false);
    setDropzoneKey((k) => k + 1);
  }, []);

  const onFile = useCallback((selected: File | null) => {
    setFile(selected);
    setSelectedAt(selected ? new Date().toLocaleTimeString() : null);
    setResult(null);
    setUploadError(null);
    setUndoResult(null);
    setDeletedBatch(false);
    if (!selected) setDropzoneKey((k) => k + 1);
  }, []);

  const downloadTemplate = useCallback(async () => {
    setDownloading(true);
    setUploadError(null);
    try {
      const qs = `?requiredFields=${encodeURIComponent(JSON.stringify(requiredKeys))}`;
      const fileOut = await api.download(`/v1/employee-imports/master-template${qs}`);
      const url = URL.createObjectURL(fileOut.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileOut.filename || 'employee-master-template.xlsx';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (reason) {
      setUploadError(reason instanceof Error ? reason.message : 'Template download failed.');
    } finally {
      setDownloading(false);
    }
  }, [requiredKeys]);

  const upload = useCallback(async () => {
    if (!file) return;
    setUploading(true);
    setUploadError(null);
    setResult(null);
    setUndoResult(null);
    setDeletedBatch(false);
    try {
      const params = new URLSearchParams();
      params.set('requiredFields', JSON.stringify(requiredKeys));
      if (locationId) params.set('locationId', locationId);
      const headers = new Headers({ 'content-type': XLSX_CT });
      authHeaders(headers);
      const response = await fetch(`${API_BASE}/v1/employee-imports/master-xlsx?${params.toString()}`, {
        method: 'POST',
        headers,
        credentials: 'include',
        body: await file.arrayBuffer(),
      });
      const text = await response.text();
      let payload: unknown = null;
      try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
      if (!response.ok) {
        const msg = (payload as { message?: unknown })?.message;
        throw new Error(Array.isArray(msg) ? msg.join(' ') : typeof msg === 'string' ? msg : `Import failed (${response.status})`);
      }
      const out = payload as ImportOutcome;
      setResult(out);
      const created = Number(out.imported?.employees ?? 0);
      const rejected = Array.isArray(out.errors) ? out.errors.length : 0;
      if (created > 0 && rejected === 0) toast.push(`Uploaded & imported ${created} employees.`, 'success');
      else toast.push(`Imported ${created}, rejected ${rejected} rows — see details below.`, rejected > 0 ? 'error' : 'info');
    } catch (reason) {
      setUploadError(reason instanceof Error ? reason.message : 'The import failed.');
    } finally {
      setUploading(false);
    }
  }, [file, locationId, requiredKeys, toast]);

  const undoBatch = useCallback(async () => {
    if (!result?.results) return;
    const ids = result.results
      .filter((r) => r.outcome === 'CREATED' && r.employeeId)
      .map((r) => r.employeeId as string);
    if (ids.length === 0) return;
    const confirmed = window.confirm(
      `Delete the ${ids.length} employees created by this batch?\n\n` +
      'Employees not linked to any payroll/attendance/other records are permanently deleted. ' +
      'Anyone already linked to protected records is marked EXITED instead so they never enter payroll.',
    );
    if (!confirmed) return;

    setUndoing(true);
    try {
      const out = await api.post<UndoOutcome>('/v1/employee-imports/master-xlsx/undo', {
        employeeIds: ids,
        batchImportId: result.importId ?? null,
      });
      setUndoResult(out);
      setDeletedBatch(true);
      toast.push(`Undo complete: ${Number(out.deleted ?? 0)} deleted, ${Number(out.markedExited ?? 0)} marked EXITED.`, 'success');
    } catch (reason) {
      setUploadError(reason instanceof Error ? reason.message : 'Batch delete failed.');
    } finally {
      setUndoing(false);
    }
  }, [result, toast]);

  const imported = result?.imported ?? {};
  const errors = Array.isArray(result?.errors) ? result.errors : [];
  const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
  const skippedExisting = Number(result?.skippedExisting ?? 0);
  const createdCount = Number(imported.employees ?? 0);
  const batchEmployeeIds = (result?.results ?? [])
    .filter((r) => r.outcome === 'CREATED' && r.employeeId)
    .map((r) => r.employeeId as string);
  const fieldSummary = Array.isArray(result?.fieldSummary) ? result.fieldSummary : [];
  const problemFields = fieldSummary.filter((f) => (f.required && f.missing > 0) || f.invalid > 0 || !f.inFile);

  return (
    <div>
      <div className="mb-4">
        <h1 className="text-xl font-semibold tracking-tight">Import employees</h1>
        <p className="text-sm text-[var(--muted)]">
          Upload your <strong>Employee Master</strong> <code>.xlsx</code> workbook directly. Choose which columns are
          compulsory (required) and which are optional in the table below before importing.
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card
          title="1 · File"
          subtitle="Employee Master format (.xlsx) — Emp Code, Emp Name, DOB, DOJ, Project…"
        >
          {/* Unmistakable current status banner */}
          <div
            role="status"
            aria-live="polite"
            className="mb-3 rounded-lg border p-3 text-sm"
            style={{
              borderColor: uploading
                ? 'var(--accent)'
                : result
                  ? createdCount > 0 && errors.length === 0
                    ? 'var(--success, #16a34a)'
                    : 'var(--danger, #dc2626)'
                  : uploadError
                    ? 'var(--danger, #dc2626)'
                    : file
                      ? 'var(--accent)'
                      : 'var(--border)',
              background: 'var(--surface)',
            }}
          >
            <div className="font-semibold text-xs uppercase tracking-wide text-[var(--muted)]">Current upload status</div>
            {uploading ? (
              <p className="mt-1 font-semibold">⏳ Uploading &amp; validating now… please do not close this page.</p>
            ) : result ? (
              <div className="mt-1 space-y-1">
                {createdCount > 0 && errors.length === 0 ? (
                  <p className="font-semibold text-[var(--success-text)]">
                    ✓ UPLOADED &amp; IMPORTED SUCCESSFULLY — {createdCount} employees saved ({Number(imported.active ?? 0)} ACTIVE, {Number(imported.draft ?? 0)} DRAFT).
                  </p>
                ) : createdCount > 0 ? (
                  <p className="font-semibold text-[var(--warning-text)]">
                    ⚠ PARTIALLY IMPORTED — {createdCount} employees saved, {errors.length} rows rejected. See field check &amp; row reasons below.
                  </p>
                ) : (
                  <p className="font-semibold text-[var(--danger)]">
                    ✗ NOTHING IMPORTED — {errors.length} rows rejected. Fix the listed reasons below and import again.
                  </p>
                )}
                <p className="text-xs text-[var(--muted)]">
                  {result.importedAt ? `Completed at ${new Date(result.importedAt).toLocaleString()}. ` : ''}
                  {skippedExisting > 0 ? `${skippedExisting} already-existing code(s) skipped (no duplicates). ` : ''}
                  {deletedBatch
                    ? 'This batch was subsequently deleted / marked EXITED via undo (see Undo result below).'
                    : 'These counts are from this import run — see the row-by-row table below for every row.'}
                </p>
              </div>
            ) : uploadError ? (
              <p className="mt-1 font-semibold text-[var(--danger)]">✗ UPLOAD FAILED — {uploadError}</p>
            ) : file ? (
              <p className="mt-1 font-semibold">
                ○ FILE SELECTED — NOT UPLOADED YET: <span className="mono">{file.name}</span> ({Math.ceil(file.size / 1024)} KB{selectedAt ? `, chosen ${selectedAt}` : ''}). Click Import file to upload it.
              </p>
            ) : (
              <p className="mt-1 text-[var(--muted)]">○ NOT UPLOADED YET — choose an .xlsx file below to begin.</p>
            )}
          </div>

          <FileDropzone
            key={dropzoneKey}
            file={file}
            onFile={onFile}
            accept={`.xlsx,${XLSX_CT}`}
            disabled={uploading}
            prompt="Drop your Employee Master .xlsx here, or click to choose"
            hint="Exact 22-column Employee Master format. Required choices below are enforced on upload."
          />

          <div className="mt-4">
            <Select
              label="Default work location (used when State is blank or not matched)"
              value={locationId}
              options={locationOptions}
              onChange={(e) => setLocationId(e.target.value)}
            />
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button onClick={upload} loading={uploading} disabled={!file}>
              Import file
            </Button>
            <Button variant="secondary" onClick={clearFileSelection} disabled={uploading || !file}>
              Delete selected file
            </Button>
            <Button variant="secondary" onClick={clearAllStatus} disabled={uploading}>
              Clear status
            </Button>
            <Link href="/employees" className="ml-auto text-xs text-[var(--accent)] underline">
              Verify in Employees register →
            </Link>
          </div>
          <p className="mt-2 text-[11px] text-[var(--muted)]">
            <strong>Delete selected file</strong> removes the file from this picker (before upload, or from the screen).{' '}
            <strong>Clear status</strong> resets the status banner and result tables below. Neither deletes employees already saved — to remove employees this batch created, use{' '}
            <strong>Delete uploaded batch</strong> after importing.
          </p>

          <div className="mt-2 text-xs text-[var(--muted)]">
            Prefer to check before saving? Use the{' '}
            <Link href="/employees/import-v2" className="underline">
              Advanced preview &amp; mapping wizard
            </Link>
            .
          </div>
        </Card>

        <Card
          title="2 · Expected columns"
          subtitle={`Select required (compulsory) or optional per column. Now required: ${requiredLabels.join(', ')}.`}
          actions={
            <Button variant="secondary" size="sm" onClick={downloadTemplate} loading={downloading}>
              Download template
            </Button>
          }
        >
          <Table>
            <THead>
              <TR>
                <TH>Column</TH>
                <TH>Required</TH>
                <TH>Format</TH>
                <TH>Example</TH>
              </TR>
            </THead>
            <TBody>
              {COLUMNS.map((column) => (
                <TR key={column.key}>
                  <TD>
                    <div className="mono text-xs font-medium">
                      {column.header.trim()}
                      {column.header.endsWith(' ') ? <span className="ml-1 text-[10px] text-[var(--muted)]">(col {column.colLetter})</span> : null}
                    </div>
                    <div className="text-xs text-[var(--muted)]">
                      <span className="text-[var(--text)]">{column.label}</span> — {column.note}
                    </div>
                  </TD>
                  <TD>
                    {column.locked ? (
                      <Badge tone="warning">required</Badge>
                    ) : (
                      <Select
                        aria-label={`Required setting for ${column.label}`}
                        value={requiredMap[column.key] ? 'required' : 'optional'}
                        options={REQUIRED_OPTIONS}
                        className="w-28 text-xs"
                        onChange={(e) => setColumnRequired(column.key, e.target.value === 'required')}
                      />
                    )}
                  </TD>
                  <TD className="text-xs">{column.format}</TD>
                  <TD className="mono text-xs">{column.example}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
          <p className="mt-3 text-xs text-[var(--muted)]">
            Template downloads as <strong>employee-master-template.xlsx</strong> with the exact 22 headers as a blank template{' '}
            (header row only, no pre-filled employee rows), plus a <strong>Column Guide</strong> sheet showing your current required/optional choices.{' '}
            Emp Code and Emp Name are fixed required by the database.
          </p>
        </Card>
      </div>

      {result ? (
        <div className="mt-4 space-y-4">
          <div className="grid gap-3 sm:grid-cols-4">
            <Stat
              label="Employees created"
              value={createdCount}
              hint={`${Number(imported.active ?? 0)} ACTIVE, ${Number(imported.draft ?? 0)} DRAFT`}
              tone="success"
            />
            <Stat
              label="Bank accounts"
              value={Number(imported.bankAccounts ?? 0)}
              hint="Pending second-person approval"
            />
            <Stat
              label="Already existed (skipped)"
              value={skippedExisting}
              hint="Re-importing never duplicates codes"
            />
            <Stat
              label="Rejected"
              value={errors.length}
              hint={errors.length > 0 ? 'Missing required columns or invalid values' : 'Nothing was rejected'}
              tone={errors.length > 0 ? 'danger' : 'default'}
            />
          </div>

          {/* Batch undo / delete uploaded batch */}
          {!deletedBatch && batchEmployeeIds.length > 0 ? (
            <Card
              title="Delete uploaded batch (undo this import)"
              subtitle={`Permanently deletes the ${batchEmployeeIds.length} employees created by this import run (not employees that already existed before).`}
            >
              <div className="flex flex-wrap items-center gap-3">
                <Button onClick={undoBatch} loading={undoing}>
                  Delete uploaded employees ({batchEmployeeIds.length})
                </Button>
                <span className="text-xs text-[var(--muted)]">
                  Safe by database rule: anyone already linked to payroll, attendance, leave or documents is automatically marked <strong>EXITED</strong> instead of deleted.
                </span>
              </div>
            </Card>
          ) : null}

          {undoResult ? (
            <Card title="Undo result" subtitle="What happened to the employees from this batch">
              <p className="text-sm">
                <strong>{Number(undoResult.deleted ?? 0)} permanently deleted</strong>,{' '}
                <strong>{Number(undoResult.markedExited ?? 0)} marked EXITED</strong> (protected by linked records),{' '}
                {Number(undoResult.alreadyGone ?? 0)} already gone.
              </p>
            </Card>
          ) : null}

          {warnings.length > 0 ? (
            <Card title="Notes" subtitle="Rows that imported with non-blocking notes">
              <ul className="list-disc pl-5 text-xs text-[var(--muted)] space-y-1">
                {warnings.map((w, i) => <li key={i}>{w}</li>)}
              </ul>
            </Card>
          ) : null}

          {fieldSummary.length > 0 ? (
            <Card
              title="Field check — why fields passed or were rejected"
              subtitle={
                problemFields.length > 0
                  ? `${problemFields.length} column(s) had missing-required or invalid-format values (highlighted below).`
                  : 'All columns in your file passed your required/optional rules.'
              }
            >
              <Table>
                <THead>
                  <TR>
                    <TH>Column</TH>
                    <TH>Your setting</TH>
                    <TH>In file</TH>
                    <TH>Present</TH>
                    <TH>Missing</TH>
                    <TH>Invalid format</TH>
                    <TH>Check result</TH>
                  </TR>
                </THead>
                <TBody>
                  {fieldSummary.map((f) => {
                    const bad = (f.required && f.missing > 0) || f.invalid > 0 || !f.inFile;
                    const detail = !f.inFile
                      ? 'Column not found in file'
                      : bad
                        ? [
                            f.required && f.missing > 0 ? `${f.missing} missing (required)` : '',
                            f.invalid > 0 ? `${f.invalid} invalid format` : '',
                          ].filter(Boolean).join(', ')
                        : 'OK';
                    return (
                      <TR key={f.key}>
                        <TD>
                          <div className="mono text-xs font-medium">{f.header}</div>
                          <div className="text-xs text-[var(--muted)]">{f.label}</div>
                        </TD>
                        <TD>
                          {f.required ? <Badge tone="warning">required</Badge> : <Badge>optional</Badge>}
                        </TD>
                        <TD className="text-xs">{f.inFile ? 'Yes' : 'No'}</TD>
                        <TD className="mono text-xs">{f.provided}</TD>
                        <TD className={`mono text-xs ${f.required && f.missing > 0 ? 'font-semibold text-[var(--danger)]' : ''}`}>{f.missing}</TD>
                        <TD className={`mono text-xs ${f.invalid > 0 ? 'font-semibold text-[var(--danger)]' : ''}`}>{f.invalid}</TD>
                        <TD>
                          {bad ? <Badge tone="danger">{detail}</Badge> : <Badge tone="success">{detail}</Badge>}
                        </TD>
                      </TR>
                    );
                  })}
                </TBody>
              </Table>
            </Card>
          ) : null}

          {(result.results ?? []).length > 0 ? (
            <Card title="Row-by-row verification" subtitle="Every row in your file and what the server did with it — cross-check with the Employees page">
              <Table>
                <THead>
                  <TR>
                    <TH>Row</TH>
                    <TH>Emp Code</TH>
                    <TH>Outcome</TH>
                    <TH>Saved as</TH>
                    <TH>Details</TH>
                  </TR>
                </THead>
                <TBody>
                  {(result.results ?? []).map((r, i) => (
                    <TR key={`${r.row}-${i}`}>
                      <TD className="mono text-xs">{r.row}</TD>
                      <TD className="mono text-xs font-medium">{r.employeeCode ?? '—'}</TD>
                      <TD>
                        {r.outcome === 'CREATED' ? <Badge tone="success">Created</Badge>
                          : r.outcome === 'SKIPPED_EXISTING' ? <Badge>Already existed</Badge>
                            : <Badge tone="danger">Rejected</Badge>}
                      </TD>
                      <TD className="text-xs">{r.employeeStatus ?? '—'}</TD>
                      <TD className={`text-xs ${r.outcome === 'REJECTED' ? 'text-[var(--danger)]' : 'text-[var(--muted)]'}`}>{r.reason ?? '—'}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </Card>
          ) : null}

          {errors.length > 0 ? (
            <Card title="Rejected rows" subtitle="Exact reason per rejected row — fix these cells in Excel and import again (already-imported codes are skipped safely)">
              <Table>
                <THead>
                  <TR>
                    <TH>Row</TH>
                    <TH>Message</TH>
                  </TR>
                </THead>
                <TBody>
                  {errors.map((entry, index) => (
                    <TR key={index}>
                      <TD className="mono text-xs">{entry.row ?? '—'}</TD>
                      <TD className="text-xs text-[var(--danger)]">{entry.message ?? '—'}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </Card>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
