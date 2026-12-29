'use client';

/**
 * The employee bulk import in the owner's `Employee Master.xlsx` format.
 *
 * - Expected columns on screen are the exact 22 headers of `Employee Master.xlsx`.
 * - `Download template` downloads a real `.xlsx` in this format (with a Column
 *   Guide sheet reflecting the operator's current required/optional choices).
 * - Each non-key column can be switched between `required` (compulsory) and
 *   `optional` right here on this page. Both the template download and the
 *   server-side import enforce that exact selection.
 * - The upload sends `.xlsx` bytes to `/v1/employee-imports/master-xlsx`, which
 *   writes through EmployeesService so identifiers are encrypted and rules
 *   match the manual employee form.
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

interface ImportOutcome {
  imported?: { employees?: number; bankAccounts?: number; active?: number; draft?: number };
  skipped?: number;
  skippedExisting?: number;
  errors?: Array<{ row?: number; message?: string }>;
  warnings?: string[];
  unmappedColumns?: string[];
}

export default function EmployeeImportPage() {
  const toast = useToast();

  const [file, setFile] = useState<File | null>(null);
  const [requiredMap, setRequiredMap] = useState<Record<string, boolean>>({ ...DEFAULT_REQUIRED_MAP });
  const [locations, setLocations] = useState<WorkLocation[]>([]);
  const [locationId, setLocationId] = useState('');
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

  const onFile = useCallback((selected: File | null) => {
    setFile(selected);
    setResult(null);
    setUploadError(null);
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
      if (created > 0 && rejected === 0) toast.push(`Imported ${created} employees from file.`, 'success');
      else toast.push(`Imported ${created}, rejected ${rejected} rows — see details below.`, rejected > 0 ? 'error' : 'info');
    } catch (reason) {
      setUploadError(reason instanceof Error ? reason.message : 'The import failed.');
    } finally {
      setUploading(false);
    }
  }, [file, locationId, requiredKeys, toast]);

  const reset = useCallback(() => {
    setFile(null);
    setResult(null);
    setUploadError(null);
  }, []);

  const imported = result?.imported ?? {};
  const errors = Array.isArray(result?.errors) ? result.errors : [];
  const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
  const skippedExisting = Number(result?.skippedExisting ?? 0);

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
          <FileDropzone
            file={file}
            onFile={onFile}
            accept={`.xlsx,${XLSX_CT}`}
            prompt="Drop your Employee Master .xlsx here, or click to choose"
            hint="Headers on row 1 in the Employee Master 22-column format. Required choices below are enforced on upload."
          />

          {file ? (
            <div className="mt-3 rounded-md border border-[var(--border)] p-3 text-xs text-[var(--muted)]">
              <p>
                Selected: <strong className="text-[var(--text)]">{file.name}</strong> ({Math.ceil(file.size / 1024)} KB)
              </p>
              <p className="mt-1">
                Server will enforce <strong>{requiredKeys.length}</strong> required columns: {requiredLabels.join(', ')}.
                Rows missing a required value or with invalid formats are listed under Rejected rows and not written.
              </p>
            </div>
          ) : null}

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
            {(file || result) && (
              <Button variant="secondary" onClick={reset} disabled={uploading}>
                Clear
              </Button>
            )}
            <Link href="/employees/import-v2" className="ml-auto text-xs text-[var(--muted)] underline">
              Advanced preview &amp; mapping wizard
            </Link>
          </div>

          {uploadError ? (
            <div className="mt-3">
              <ErrorBanner message={uploadError} onRetry={() => void upload()} />
            </div>
          ) : null}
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
            Template downloads as <strong>employee-master-template.xlsx</strong> with the exact 22 headers, 2 example rows
            (replace or delete them) and a <strong>Column Guide</strong> sheet showing your current required/optional choices.
            Emp Code and Emp Name are fixed required by the database. Money is not entered on this sheet; add salaries after import.
          </p>
        </Card>
      </div>

      {result ? (
        <div className="mt-4">
          <div className="mb-3 grid gap-3 sm:grid-cols-4">
            <Stat
              label="Employees created"
              value={Number(imported.employees ?? 0)}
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

          <p className="mb-3 text-xs text-[var(--muted)]">
            A bank account arrives pending: it is paid only after a different person approves it.{' '}
            <Link href="/employees" className="underline">
              See the employees
            </Link>
            . Next: import salary structures so these employees can be paid.
          </p>

          {warnings.length > 0 ? (
            <Card title="Notes" subtitle="Rows that imported with non-blocking notes">
              <ul className="list-disc pl-5 text-xs text-[var(--muted)] space-y-1">
                {warnings.map((w, i) => <li key={i}>{w}</li>)}
              </ul>
            </Card>
          ) : null}

          {errors.length > 0 ? (
            <div className="mt-3">
              <Card title="Rejected rows" subtitle="Each row is rejected on its own; the rest of the file still imported">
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
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
