'use client';

/**
 * Employee Master .xlsx import — with unmistakable upload status and
 * per-field + per-row verification.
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
  { key: 'email', header: 'Email', colLetter: 'P', label: 'Email', defaultRequired: true, format: 'name@company.com', example: 'ananya.rao@example.com', note: 'Employee email — saved onto the employee record. Required by default; switch to optional if rows have no email.' },
  { key: 'aadhaar', header: 'Aadhar Card No', colLetter: 'Q', label: 'Aadhar Card No', defaultRequired: false, format: '12 digits (optional)', example: '(blank)', note: 'Optional. Validated and encrypted at rest; blank allowed.' },
  { key: 'pan', header: 'Pan No', colLetter: 'R', label: 'Pan No', defaultRequired: false, format: 'ABCDE1234F', example: 'QZKAA3101R', note: 'PAN for tax. Encrypted at rest.' },
  { key: 'bankAccountNumber', header: 'Bank No', colLetter: 'S', label: 'Bank No', defaultRequired: false, format: '6-25 digits', example: '660100000001', note: 'Bank account number. Shown masked afterwards; needs IFSC.' },
  { key: 'ifsc', header: 'IFSC Code', colLetter: 'T', label: 'IFSC Code', defaultRequired: false, format: '11 characters', example: 'HDFC0001234', note: 'Bank branch IFSC. Validated on import.' },
  { key: 'uan', header: 'UAN No', colLetter: 'U', label: 'UAN No', defaultRequired: false, format: '12 digits', example: '992000000001', note: 'Universal Account Number for PF. Encrypted at rest.' },
  { key: 'pfAccountNumber', header: 'PF Account No', colLetter: 'V', label: 'PF Account No', defaultRequired: false, format: '4-32 letters/digits', example: 'PF841001', note: 'PF member account number. Encrypted at rest.' },
  { key: 'esicNumber', header: 'ESIC N0', colLetter: 'W', label: 'ESIC N0', defaultRequired: false, format: '10 digits', example: '5400100001', note: 'ESIC IP number (10 digits; "No ESIC" treated as blank). Encrypted.' },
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
  autoRelaxed?: boolean;
}

/**
 * How the server matched the uploaded sheet to the 23 Employee Master fields.
 * Optional on the response so older API builds (or mocks without it) never
 * break the page.
 */
interface ImportLayout {
  sheetsUsed?: string[];
  skippedSheets?: string[];
  headerRows?: Array<{ sheet: string; rowNumber: number }>;
  matchedColumnsCount?: number;
  unmappedColumns?: string[];
  skippedInstructionOrBlankRows?: number;
  skippedFooterRows?: number;
  relaxMissingColumns?: boolean;
  autoRelaxedColumns?: string[];
  defaultDojApplied?: number;
}

interface ImportOutcome {
  importId?: string;
  importedAt?: string;
  imported?: { employees?: number; bankAccounts?: number; active?: number; draft?: number };
  skipped?: number;
  skippedExisting?: number;
  errors?: Array<{ row?: number; message?: string }>;
  warnings?: string[];
  skippedSheets?: string[];
  unmappedColumns?: string[];
  results?: RowResult[];
  fieldSummary?: FieldSummaryRow[];
  layout?: ImportLayout;
}

export default function EmployeeImportPage() {
  const toast = useToast();

  const [file, setFile] = useState<File | null>(null);
  const [dropzoneKey, setDropzoneKey] = useState(0);
  const [selectedAt, setSelectedAt] = useState<string | null>(null);
  const [requiredMap, setRequiredMap] = useState<Record<string, boolean>>({ ...DEFAULT_REQUIRED_MAP });
  const [locations, setLocations] = useState<WorkLocation[]>([]);
  const [locationId, setLocationId] = useState('');
  const [relaxMissing, setRelaxMissing] = useState(true);
  const [defaultDoj, setDefaultDoj] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportOutcome | null>(null);
  const [downloading, setDownloading] = useState(false);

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
    setDropzoneKey((k) => k + 1);
  }, []);

  const onFile = useCallback((selected: File | null) => {
    setFile(selected);
    setSelectedAt(selected ? new Date().toLocaleTimeString() : null);
    setResult(null);
    setUploadError(null);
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
    try {
      const params = new URLSearchParams();
      params.set('requiredFields', JSON.stringify(requiredKeys));
      if (locationId) params.set('locationId', locationId);
      // Always explicit: 1 = columns whose header is absent from the file are
      // auto-relaxed; 0 = strict. Columns present in the file always follow
      // the required/optional choices either way.
      params.set('relaxMissingColumns', relaxMissing ? '1' : '0');
      if (defaultDoj) params.set('defaultDoj', defaultDoj);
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
  }, [defaultDoj, file, locationId, relaxMissing, requiredKeys, toast]);

  const imported = result?.imported ?? {};
  const errors = Array.isArray(result?.errors) ? result.errors : [];
  const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
  const skippedExisting = Number(result?.skippedExisting ?? 0);
  const createdCount = Number(imported.employees ?? 0);
  const fieldSummary = Array.isArray(result?.fieldSummary) ? result.fieldSummary : [];

  const layout = result?.layout;
  const layoutSheets = Array.isArray(layout?.sheetsUsed) && layout.sheetsUsed.length > 0 ? layout.sheetsUsed : [];
  const layoutHeaderRows = Array.isArray(layout?.headerRows) ? layout.headerRows : [];
  const layoutMatched = typeof layout?.matchedColumnsCount === 'number' ? layout.matchedColumnsCount : null;
  const autoRelaxedColumns = Array.isArray(layout?.autoRelaxedColumns) ? layout.autoRelaxedColumns : [];
  const skippedInstructionRows = Number(layout?.skippedInstructionOrBlankRows ?? 0);
  const skippedFooterRows = Number(layout?.skippedFooterRows ?? 0);
  const skippedNonEmployeeRows = skippedInstructionRows + skippedFooterRows;
  const defaultDojApplied = Number(layout?.defaultDojApplied ?? 0);
  const layoutUnmapped = Array.isArray(layout?.unmappedColumns)
    ? layout.unmappedColumns
    : Array.isArray(result?.unmappedColumns)
      ? result.unmappedColumns
      : [];

  // A column that is absent from the file but auto-relaxed is NOT a problem:
  // it was deliberately allowed by Auto-fit.
  const fieldIsBad = (f: FieldSummaryRow) =>
    (f.required && f.missing > 0) || f.invalid > 0 || (!f.inFile && !f.autoRelaxed);
  const problemFields = fieldSummary.filter(fieldIsBad);

  return (
    <div>
      <div className="mb-4">
        <h1 className="text-xl font-semibold tracking-tight">Import employees</h1>
        <p className="text-sm text-[var(--muted)]">
          Upload your <strong>Employee Master</strong> <code>.xlsx</code> workbook directly. Choose which columns are
          compulsory (required) and which are optional in the table below before importing.
        </p>
      </div>

      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Card
          className="min-w-0 max-w-full"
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
                  These counts are from this import run — see the row-by-row table below for every row.
                </p>
              </div>
            ) : uploadError ? (
              <p className="mt-1 break-words font-semibold text-[var(--danger)]">✗ UPLOAD FAILED — {uploadError}</p>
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
            hint="Employee Master format: 23 columns including Email (original 22-column workbooks still accepted). Required choices below are enforced on upload."
          />

          <div className="mt-4">
            <Select
              label="Default work location (used when State is blank or not matched)"
              value={locationId}
              options={locationOptions}
              onChange={(e) => setLocationId(e.target.value)}
            />
          </div>

          <div className="mt-1 min-w-0 space-y-3 rounded-lg border border-[var(--border)] p-3">
            <div className="min-w-0">
              <label htmlFor="import-relax-missing" className="flex cursor-pointer items-start gap-2 text-sm">
                <input
                  id="import-relax-missing"
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]"
                  checked={relaxMissing}
                  onChange={(e) => setRelaxMissing(e.target.checked)}
                  disabled={uploading}
                />
                <span className="min-w-0 font-medium">Auto-fit to file&apos;s columns</span>
              </label>
              <p className="mt-1 text-xs text-[var(--muted)]">
                Columns missing from your sheet (e.g. DOJ or Email) will not block rows. Columns that ARE in your file
                still follow your required/optional choices.
              </p>
            </div>
            <div className="min-w-0">
              <label htmlFor="import-default-doj" className="label">
                Default joining date (optional)
              </label>
              <input
                id="import-default-doj"
                type="date"
                className="input w-full min-w-0 max-w-full sm:max-w-[220px]"
                value={defaultDoj}
                onChange={(e) => setDefaultDoj(e.target.value)}
                disabled={uploading}
              />
              <p className="mt-1 text-xs text-[var(--muted)]">
                Used only when a row&apos;s DOJ is blank (or your file has no DOJ column) so rows import ACTIVE. Leave
                blank to save them as DRAFT.
              </p>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button className="min-h-[44px]" onClick={upload} loading={uploading} disabled={!file}>
              Import file
            </Button>
            <Button className="min-h-[44px]" variant="secondary" onClick={clearFileSelection} disabled={uploading || !file}>
              Remove selected file
            </Button>
            <Button className="min-h-[44px]" variant="secondary" onClick={clearAllStatus} disabled={uploading}>
              Clear status
            </Button>
            <Link href="/employees" className="ml-auto text-xs text-[var(--accent)] underline">
              Verify in Employees register →
            </Link>
          </div>
          <p className="mt-2 text-[11px] text-[var(--muted)]">
            <strong>Remove selected file</strong> removes the file from this picker (before upload, or from the screen).{' '}
            <strong>Clear status</strong> resets the status banner and result tables below. Neither deletes employees
            already saved.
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
          className="min-w-0 max-w-full"
          title="2 · Expected columns"
          subtitle={`Select required (compulsory) or optional per column. Now required: ${requiredLabels.join(', ')}.`}
          actions={
            <Button variant="secondary" size="sm" onClick={downloadTemplate} loading={downloading}>
              Download template
            </Button>
          }
        >
          <div className="min-w-0 max-w-full overflow-x-auto">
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
                        className="w-32 min-w-[124px] text-xs"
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
          </div>
          <p className="mt-3 text-xs text-[var(--muted)]">
            Template downloads as <strong>employee-master-template.xlsx</strong> with the exact 23 headers (including Email) as a blank template{' '}
            (header row only, no pre-filled employee rows), plus a <strong>Column Guide</strong> sheet showing your current required/optional choices.{' '}
            Original 22-column workbooks without an Email column are still readable. Emp Code and Emp Name are fixed required by the database.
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

          <Card className="min-w-0 max-w-full" title="Layout matched from your file" density="compact">
            <div className="min-w-0 space-y-2 text-xs">
              <p className="break-words text-[var(--muted)]">
                <span>Sheet: <span className="font-medium text-[var(--text)]">{layoutSheets.join(', ') || 'Employee Master'}</span></span>
                {layoutHeaderRows.length > 0 ? (
                  <> · Header row: <span className="font-medium text-[var(--text)]">{layoutHeaderRows.map((h) => h.rowNumber).join(', ')}</span></>
                ) : null}
                {' · '}Matched <span className="font-medium text-[var(--text)]">{layoutMatched ?? '—'}</span> of 23 master fields
              </p>
              {skippedNonEmployeeRows > 0 ? (
                <p className="break-words text-[var(--muted)]">
                  Skipped non-employee rows from your file (instructions, repeated headers or totals):{' '}
                  <span className="font-medium text-[var(--text)]">{skippedNonEmployeeRows} row(s)</span> ignored so they
                  never import.
                </p>
              ) : null}
              {autoRelaxedColumns.length > 0 ? (
                <div
                  role="note"
                  className="break-words rounded-lg border border-[var(--warning-border)] bg-[var(--warning-bg)] px-3 py-2 text-[var(--warning-text)]"
                >
                  Not in your file, so required check auto-relaxed: {autoRelaxedColumns.join(', ')}. Turn off Auto-fit
                  above to require them strictly.
                </div>
              ) : null}
              {defaultDojApplied > 0 ? (
                <p className="break-words text-[var(--muted)]">
                  Applied default joining date to {defaultDojApplied} row(s) with blank DOJ.
                </p>
              ) : null}
              {layoutUnmapped.length > 0 ? (
                <p className="break-words text-[var(--muted)]">
                  Extra columns in your file ignored safely: {layoutUnmapped.slice(0, 8).join(', ')}
                  {layoutUnmapped.length > 8 ? ` +${layoutUnmapped.length - 8} more` : ''}
                </p>
              ) : null}
            </div>
          </Card>

          {warnings.length > 0 ? (
            <Card className="min-w-0 max-w-full" title="Notes" subtitle="Rows that imported with non-blocking notes">
              <ul className="list-disc pl-5 text-xs text-[var(--muted)] space-y-1">
                {warnings.map((w, i) => <li key={i}>{w}</li>)}
              </ul>
            </Card>
          ) : null}

          {fieldSummary.length > 0 ? (
            <Card
              className="min-w-0 max-w-full"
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
                    const bad = fieldIsBad(f);
                    const detail =
                      !f.inFile && f.autoRelaxed
                        ? 'Not in file — auto-relaxed'
                        : !f.inFile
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
                          {f.autoRelaxed ? (
                            <span className="inline-flex flex-wrap items-center gap-1">
                              <Badge tone="info">auto-relaxed</Badge>
                              {f.required ? <Badge tone="warning">required</Badge> : null}
                            </span>
                          ) : f.required ? (
                            <Badge tone="warning">required</Badge>
                          ) : (
                            <Badge>optional</Badge>
                          )}
                        </TD>
                        <TD className="text-xs">{f.inFile ? 'Yes' : 'No'}</TD>
                        <TD className="mono text-xs">{f.provided}</TD>
                        <TD className={`mono text-xs ${f.required && f.missing > 0 ? 'font-semibold text-[var(--danger)]' : ''}`}>{f.missing}</TD>
                        <TD className={`mono text-xs ${f.invalid > 0 ? 'font-semibold text-[var(--danger)]' : ''}`}>{f.invalid}</TD>
                        <TD>
                          {bad ? (
                            <Badge tone="danger">{detail}</Badge>
                          ) : f.autoRelaxed && !f.inFile ? (
                            <Badge tone="info">{detail}</Badge>
                          ) : (
                            <Badge tone="success">{detail}</Badge>
                          )}
                        </TD>
                      </TR>
                    );
                  })}
                </TBody>
              </Table>
            </Card>
          ) : null}

          {(result.results ?? []).length > 0 ? (
            <Card className="min-w-0 max-w-full" title="Row-by-row verification" subtitle="Every row in your file and what the server did with it — cross-check with the Employees page">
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
            <Card className="min-w-0 max-w-full" title="Rejected rows" subtitle="Exact reason per rejected row — fix these cells in Excel and import again (already-imported codes are skipped safely)">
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
