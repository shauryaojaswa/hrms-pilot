'use client';

import { useCallback, useRef, useState } from 'react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Stat } from '@/components/ui/Stat';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';
import { useToast } from '@/hooks/useToast';
import { api } from '@/lib/api';
import {
  DAY_STATUSES,
  errorMessage,
  type ImportError,
  type ImportResult,
} from '../_components/data';

interface ColumnSpec {
  name: string;
  required: boolean;
  format: string;
  example: string;
  note: string;
}

const COLUMNS: ColumnSpec[] = [
  { name: 'employee_code', required: true, format: 'Text', example: 'EMP001', note: 'The employee’s code from HR.' },
  { name: 'date', required: true, format: 'YYYY-MM-DD', example: '2026-12-01', note: 'One row per employee per day.' },
  { name: 'status', required: true, format: DAY_STATUSES.join(' | '), example: 'PRESENT', note: 'Exactly the payroll day vocabulary.' },
  { name: 'worked_minutes', required: false, format: 'Integer', example: '480', note: 'Minutes worked that day.' },
  { name: 'ot_minutes', required: false, format: 'Integer', example: '60', note: 'Overtime minutes.' },
  { name: 'first_in', required: false, format: 'HH:mm', example: '09:12', note: 'First punch in.' },
  { name: 'last_out', required: false, format: 'HH:mm', example: '18:30', note: 'Last punch out.' },
];

const REQUIRED = COLUMNS.filter((column) => column.required).map((column) => column.name);
const KNOWN = COLUMNS.map((column) => column.name);

/** A workbook is a ZIP of XML: the browser cannot read its header row. */
function isWorkbook(file: File): boolean {
  const name = file.name.toLowerCase();
  return name.endsWith('.xlsx') || name.endsWith('.xlsm');
}

interface HeaderCheck {
  headers: string[];
  missing: string[];
  unknown: string[];
}

export default function AttendanceImportPage() {
  const toast = useToast();
  const inputRef = useRef<HTMLInputElement>(null);

  const [file, setFile] = useState<File | null>(null);
  const [header, setHeader] = useState<HeaderCheck | null>(null);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);

  const inspect = useCallback(async (selected: File) => {
    setResult(null);
    setUploadError(null);
    setFile(selected);
    if (isWorkbook(selected)) {
      // A workbook's header cannot be read from the browser - it is a ZIP of
      // XML - so the column check is the API's job there.
      setHeader({ headers: [], missing: [], unknown: [] });
      return;
    }
    const text = await selected.slice(0, 4096).text();
    const firstLine = text.split(/\r?\n/)[0] ?? '';
    const headers = firstLine.split(',').map((cell) => cell.trim().toLowerCase()).filter(Boolean);
    setHeader({
      headers,
      missing: REQUIRED.filter((required) => !headers.includes(required)),
      unknown: headers.filter((name) => !KNOWN.includes(name)),
    });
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
    anchor.download = 'attendance-import-template.csv';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }, []);

  const upload = useCallback(async () => {
    if (!file || !header || header.missing.length > 0) return;
    setUploading(true);
    setUploadError(null);
    try {
      const form = new FormData();
      form.append('file', file);
      // A workbook is a workbook: the same rows, the same validation and the
      // same answer as the CSV, and it never creates an employee.
      const endpoint = isWorkbook(file) ? '/v1/attendance/import/xlsx' : '/v1/attendance/import';
      const response = await api.upload<ImportResult>(endpoint, form);
      setResult(response);
      setFile(null);
      setHeader(null);
      toast.push('Attendance file imported.', 'success');
    } catch (reason: unknown) {
      setUploadError(errorMessage(reason));
    } finally {
      setUploading(false);
    }
  }, [file, header, toast]);

  const reset = useCallback(() => {
    setFile(null);
    setHeader(null);
    setResult(null);
    setUploadError(null);
  }, []);

  const errors: ImportError[] = Array.isArray(result?.errors) ? result.errors : [];
  const inserted = Number(result?.inserted ?? 0);
  const updated = Number(result?.updated ?? 0);
  const duplicates = Number(result?.duplicates ?? 0);
  const rejected = Number(result?.rejected ?? errors.length);

  return (
    <div>
      <div className="mb-4">
        <h1 className="text-xl font-semibold tracking-tight">Import attendance</h1>
        <p className="text-sm text-[var(--muted)]">
          Upload a CSV or an Excel workbook of day rows. Re-importing the same file is safe: existing
          rows come back as duplicates, and a corrected cell is written over the old one.
        </p>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="1 · File" subtitle="CSV or .xlsx, one row per employee per day">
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
              accept=".csv,.xlsx,text/csv"
              className="hidden"
              onChange={(event) => onFiles(event.target.files)}
            />
          </div>

          {header && header.missing.length > 0 ? (
            <p className="mt-3 text-sm text-[var(--danger)]">
              Missing required column{header.missing.length > 1 ? 's' : ''}:{' '}
              <strong>{header.missing.join(', ')}</strong>. Fix the header row and choose the file again.
            </p>
          ) : null}
          {header && header.missing.length === 0 && header.unknown.length > 0 ? (
            <p className="mt-3 text-xs text-[var(--muted)]">
              Ignored column{header.unknown.length > 1 ? 's' : ''}: {header.unknown.join(', ')}.
            </p>
          ) : null}

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button onClick={upload} loading={uploading} disabled={!file || !header || header.missing.length > 0}>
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
          subtitle="Only employee_code, date and status are required"
          actions={<Button variant="secondary" size="sm" onClick={downloadTemplate}>Download template</Button>}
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
                  <TD>{column.required ? <Badge tone="warning">required</Badge> : <Badge>optional</Badge>}</TD>
                  <TD className="text-xs">{column.format}</TD>
                  <TD className="mono text-xs">{column.example}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
          <p className="mt-3 text-xs text-[var(--muted)]">
            The template downloads with the header row only — fill in your rows before importing.
          </p>
        </Card>
      </div>

      {result ? (
        <div className="mt-4">
          <div className="mb-3 grid gap-3 sm:grid-cols-4">
            <Stat label="Inserted" value={inserted} hint="New day rows written" tone="success" />
            <Stat label="Corrected" value={updated} hint="Day rows whose value changed" tone={updated > 0 ? 'warning' : 'default'} />
            <Stat label="Duplicates" value={duplicates} hint="Already existed — skipped, nothing changed" />
            <Stat label="Rejected" value={rejected} hint={rejected > 0 ? 'Fix these rows and import again' : 'Nothing was rejected'} tone={rejected > 0 ? 'danger' : 'default'} />
          </div>

          {updated > 0 ? (
            <p className="mb-3 text-xs text-[var(--muted)]">
              A corrected cell was written over the old value, and the change was audited. A day that is
              locked is never overwritten — it is refused, and the row says so.
            </p>
          ) : null}

          {duplicates > 0 ? (
            <p className="mb-3 text-xs text-[var(--muted)]">
              Duplicates are rows that already exist for the employee and date. A re-import is safe: it never
              overwrites or double-counts them.
            </p>
          ) : null}

          {errors.length > 0 ? (
            <Card title="Rejected rows" subtitle="Each row is rejected on its own; the rest of the file still imported">
              <Table>
                <THead>
                  <TR>
                    <TH>Row</TH>
                    <TH>Employee</TH>
                    <TH>Message</TH>
                  </TR>
                </THead>
                <TBody>
                  {errors.map((entry, index) => (
                    <TR key={index}>
                      <TD className="mono text-xs">{entry.row ?? entry.line ?? '—'}</TD>
                      <TD className="mono text-xs">{entry.employeeCode ?? entry.employee_code ?? '—'}</TD>
                      <TD className="text-xs text-[var(--danger)]">{entry.message ?? entry.error ?? JSON.stringify(entry)}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </Card>
          ) : rejected > 0 ? (
            <ErrorBanner message={`${rejected} row(s) were rejected but the API returned no error details.`} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
