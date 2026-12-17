'use client';

/**
 * The employee bulk import.
 *
 * 200 employees arrive through this page: the client hands over a CSV and
 * the API creates the employees, their salary versions, their attendance, their
 * bank accounts and their TDS declarations. Nothing here is typed by hand.
 *
 * The file travels as text/csv (the API reads a 20 MB CSV body); a JSON body
 * would be capped far lower, and a 200-employee file does not fit in it.
 */
import { useCallback, useRef, useState } from 'react';
import Link from 'next/link';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Stat } from '@/components/ui/Stat';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { useToast } from '@/hooks/useToast';
import { API_BASE, AUTH_MODE, getDevContext } from '@/lib/api';

interface ColumnSpec {
  name: string;
  required: boolean;
  format: string;
  example: string;
  note: string;
}

const COLUMNS: ColumnSpec[] = [
  { name: 'employee_code', required: true, format: 'Text', example: 'EMP001', note: "The employee's code from HR." },
  { name: 'name', required: true, format: 'Text', example: 'Ananya Rao', note: 'The full name.' },
  { name: 'date_of_joining', required: true, format: 'YYYY-MM-DD', example: '2024-02-01', note: 'The date they joined.' },
  { name: 'date_of_birth', required: false, format: 'YYYY-MM-DD', example: '1992-04-11', note: 'Needed for the age-based rules.' },
  { name: 'gender', required: false, format: 'MALE | FEMALE | OTHER', example: 'FEMALE', note: 'Some rules differ by gender.' },
  { name: 'state_code', required: false, format: 'Two letters', example: 'MH', note: 'Decides the professional tax and the LWF.' },
  { name: 'ctc', required: false, format: 'Rupees', example: '180000', note: 'The annual CTC. Without it the employee cannot be paid.' },
  { name: 'account_number', required: false, format: 'Text', example: '1000123456', note: 'A bank account. It is never shown in full again.' },
  { name: 'ifsc', required: false, format: 'Text', example: 'HDFC0001234', note: 'A bank account without an IFSC is refused.' },
  { name: 'date', required: false, format: 'YYYY-MM-DD', example: '2026-11-02', note: 'Attendance: one row per employee per day.' },
  { name: 'status', required: false, format: 'PRESENT | ABSENT | HALF_DAY | WEEKLY_OFF | HOLIDAY', example: 'PRESENT', note: 'The attendance status for that day.' },
  { name: 'worked_minutes', required: false, format: 'Integer', example: '480', note: 'Minutes worked that day.' },
  { name: 'ot_minutes', required: false, format: 'Integer', example: '60', note: 'Overtime minutes.' },
  { name: 'Regime', required: false, format: 'OLD | NEW', example: 'OLD', note: 'The TDS regime, if the client sends declarations.' },
  { name: 'Declared Rent', required: false, format: 'Rupees', example: '50000', note: 'The monthly HRA rent, in rupees.' },
];

const REQUIRED = COLUMNS.filter((column) => column.required).map((column) => column.name);
const KNOWN = COLUMNS.map((column) => column.name);

interface ImportOutcome {
  imported?: Record<string, number>;
  skipped?: number;
  errors?: { row?: number; message?: string }[];
}

export default function EmployeeImportPage() {
  const toast = useToast();
  const inputRef = useRef<HTMLInputElement>(null);

  const [file, setFile] = useState<File | null>(null);
  const [headers, setHeaders] = useState<string[]>([]);
  const [missing, setMissing] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportOutcome | null>(null);

  const inspect = useCallback(async (selected: File) => {
    setResult(null);
    setUploadError(null);
    const text = await selected.slice(0, 4096).text();
    const firstLine = text.split(/\r?\n/)[0] ?? '';
    const names = firstLine.split(',').map((cell) => cell.trim().toLowerCase()).filter(Boolean);
    setFile(selected);
    setHeaders(names);
    setMissing(REQUIRED.filter((required) => !names.includes(required)));
  }, []);

  const onFiles = useCallback(
    (files: FileList | null) => {
      const selected = files?.[0];
      if (selected) void inspect(selected);
    },
    [inspect],
  );

  const downloadTemplate = useCallback(() => {
    const csv = `${COLUMNS.map((column) => column.name).join(',')}\n`;
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'employee-import-template.csv';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }, []);

  const upload = useCallback(async () => {
    if (!file || missing.length > 0) return;
    setUploading(true);
    setUploadError(null);
    try {
      const text = await file.text();
      // The file goes as text/csv: the API reads a CSV body of up to 20 MB, and
      // a JSON body would be capped far lower than a 200-employee file.
      const dev = AUTH_MODE === 'dev' ? getDevContext() : null;
      const response = await fetch(`${API_BASE}/v1/importers/excel`, {
        method: 'POST',
        headers: {
          'content-type': 'text/csv;charset=utf-8',
          ...(dev
            ? {
                'x-tenant-id': dev.tenantId,
                'x-user-id': dev.userId,
                'x-roles': dev.roles.join(','),
              }
            : { credentials: 'include' }),
        },
        body: text,
      });
      const payload = (await response.text()) || '{}';
      if (!response.ok) {
        const parsed = JSON.parse(payload) as { message?: string };
        throw new Error(parsed.message ?? `import failed (${response.status})`);
      }
      setResult(JSON.parse(payload) as ImportOutcome);
      setFile(null);
      setHeaders([]);
      toast.push('Employee file imported.', 'success');
    } catch (reason: unknown) {
      setUploadError(reason instanceof Error ? reason.message : 'The import failed.');
    } finally {
      setUploading(false);
    }
  }, [file, missing.length, toast]);

  const reset = useCallback(() => {
    setFile(null);
    setHeaders([]);
    setMissing([]);
    setResult(null);
    setUploadError(null);
  }, []);

  const imported = result?.imported ?? {};
  const errors = Array.isArray(result?.errors) ? result.errors : [];

  return (
    <div>
      <div className="mb-4">
        <h1 className="text-xl font-semibold tracking-tight">Import employees</h1>
        <p className="text-sm text-[var(--muted)]">
          Upload a CSV of employees: their salary, their attendance, their bank accounts and their
          tax declarations. Re-importing the same file is safe - what already exists is not created
          twice.
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="1 · File" subtitle="CSV, one row per employee (and one per attendance day)">
          <div
            role="button"
            tabIndex={0}
            onClick={() => inputRef.current?.click()}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') inputRef.current?.click();
            }}
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              onFiles(event.dataTransfer.files);
            }}
            className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed px-6 py-10 text-center transition focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
            style={{
              borderColor: dragging ? 'var(--accent)' : 'var(--border)',
              background: dragging ? '#eff8ff' : 'var(--background)',
            }}
          >
            <span className="text-sm font-medium">
              {file ? file.name : 'Drop a CSV here, or click to choose one'}
            </span>
            <span className="text-xs text-[var(--muted)]">
              {file
                ? `${Math.max(1, Math.round(file.size / 1024))} KB selected`
                : 'The header row decides which columns are read.'}
            </span>
            <input
              ref={inputRef}
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              onChange={(event) => onFiles(event.target.files)}
            />
          </div>

          {missing.length > 0 ? (
            <p className="mt-3 text-sm text-[var(--danger)]">
              Missing required column{missing.length > 1 ? 's' : ''}: <strong>{missing.join(', ')}</strong>.
              Fix the header row and choose the file again.
            </p>
          ) : null}
          {missing.length === 0 && headers.length > 0 ? (
            <p className="mt-3 text-xs text-[var(--muted)]">
              Ignored column{headers.filter((name) => !KNOWN.includes(name)).length > 1 ? 's' : ''}:{' '}
              {headers.filter((name) => !KNOWN.includes(name)).join(', ') || 'none'}.
            </p>
          ) : null}

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button onClick={upload} loading={uploading} disabled={!file || missing.length > 0}>
              Import file
            </Button>
            {(file || result) && (
              <Button variant="secondary" onClick={reset}>
                {result ? 'Import another file' : 'Clear'}
              </Button>
            )}
          </div>

          {uploadError ? (
            <div className="mt-3">
              <ErrorBanner message={uploadError} onRetry={() => void upload()} />
            </div>
          ) : null}
        </Card>

        <Card
          title="2 · Expected columns"
          subtitle="employee_code, name and date_of_joining are required; the rest is what the client has"
          actions={
            <Button variant="secondary" size="sm" onClick={downloadTemplate}>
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
                <TR key={column.name}>
                  <TD>
                    <div className="mono text-xs font-medium">{column.name}</div>
                    <div className="text-xs text-[var(--muted)]">{column.note}</div>
                  </TD>
                  <TD>
                    {column.required ? <Badge tone="warning">required</Badge> : <Badge>optional</Badge>}
                  </TD>
                  <TD className="text-xs">{column.format}</TD>
                  <TD className="mono text-xs">{column.example}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
          <p className="mt-3 text-xs text-[var(--muted)]">
            The template downloads with the header row only - fill in your rows before importing.
            Money columns are in rupees; the API converts them to paise exactly.
          </p>
        </Card>
      </div>

      {result ? (
        <div className="mt-4">
          <div className="mb-3 grid gap-3 sm:grid-cols-3">
            <Stat
              label="Employees"
              value={Number(imported.employees ?? 0)}
              hint="Employees created or updated"
              tone="success"
            />
            <Stat
              label="Salary versions"
              value={Number(imported.salaryVersions ?? 0)}
              hint="Without one, the employee cannot be paid"
            />
            <Stat
              label="Attendance days"
              value={Number(imported.attendanceDays ?? 0)}
              hint="The sheet the payroll reads"
            />
            <Stat
              label="Bank accounts"
              value={Number(imported.bankAccounts ?? 0)}
              hint={`${Number(imported.pendingBankAccounts ?? 0)} waiting for a second person to approve`}
            />
            <Stat
              label="Tax declarations"
              value={Number(imported.tdsDeclarations ?? 0)}
              hint="Without one, the payroll raises a warning"
            />
            <Stat
              label="Rejected"
              value={errors.length}
              hint={errors.length > 0 ? 'Fix these rows and import again' : 'Nothing was rejected'}
              tone={errors.length > 0 ? 'danger' : 'default'}
            />
          </div>

          <p className="mb-3 text-xs text-[var(--muted)]">
            A bank account arrives pending: it is paid only after a different person approves it.{' '}
            <Link href="/employees" className="underline">
              See the employees
            </Link>
            .
          </p>

          {errors.length > 0 ? (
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
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
