'use client';

/**
 * The onboarding Excel import, in three steps: upload, preview, commit.
 *
 * The workbook is raw `.xlsx` bytes - not JSON - so the upload is a fetch of
 * its own. It carries the same auth headers, the same credentials rule and the
 * same error parsing as `lib/api.ts`: whatever the server says about a file it
 * refused (an attendance-only workbook, a missing work location) is what the
 * operator reads here.
 *
 * Nothing is written until Commit: the preview is the API's staged plan, and
 * the commit is idempotent - one key per preview, so a second click replays
 * the first answer instead of importing twice.
 */

import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from 'react';
import Link from 'next/link';
import { API_BASE, AUTH_MODE, api, authHeaders } from '@/lib/api';
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { PageHeader } from '@/components/ui/PageHeader';
import { Select } from '@/components/ui/Select';
import { Stat } from '@/components/ui/Stat';
import { EmptyTableRow, Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';

const XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const EMPLOYMENT_TYPES = ['REGULAR', 'APPRENTICE_NAPS', 'APPRENTICE_NATS', 'CONTRACT'] as const;

type Outcome = 'CREATE' | 'UPDATE' | 'UNCHANGED' | 'NEEDS_DECISION' | 'REJECT';

interface WorkLocation {
  id: string;
  name: string;
}

interface ImportSheet {
  name: string;
  kind: string;
  headerRow: number;
  rows: number;
}

interface ImportIssue {
  severity: string;
  code: string;
  sheet: string;
  row: number | null;
  column: number | null;
  field: string | null;
  message: string;
}

interface ImportRow {
  sheet: string;
  row: number;
  employeeCode: string | null;
  fullName: string | null;
  outcome: Outcome;
  reason: string | null;
  employeeId?: string | null;
  candidateEmployeeId?: string | null;
  candidateEmployeeCode?: string | null;
}

interface ImportCounts {
  create: number;
  update: number;
  unchanged: number;
  needsDecision: number;
  rejected: number;
}

interface ImportPreview {
  importId: string;
  status: string;
  sheets: ImportSheet[];
  counts: ImportCounts;
  issues: ImportIssue[];
  rows: ImportRow[];
}

interface ImportCommit {
  importId: string;
  status: string;
  alreadyCommitted?: boolean;
  create?: number;
  created?: number;
  update?: number;
  updated?: number;
  unchanged?: number;
  needsDecision?: number;
  rejected?: number;
  failed?: number;
  failures?: Array<{ sheet: string; row: number; reason: string }>;
}

interface ImportResolve {
  importId: string;
  counts: ImportCounts;
  resolvedCount: number;
  rows: ImportRow[];
}

const OUTCOME_TONE: Record<Outcome, BadgeTone> = {
  CREATE: 'success',
  UPDATE: 'info',
  UNCHANGED: 'neutral',
  NEEDS_DECISION: 'warning',
  REJECT: 'danger',
};

const OUTCOME_LABEL: Record<Outcome, string> = {
  CREATE: 'Create',
  UPDATE: 'Update',
  UNCHANGED: 'Unchanged',
  NEEDS_DECISION: 'Needs decision',
  REJECT: 'Reject',
};

const SHEET_TONE: Record<string, BadgeTone> = {
  EMPLOYEE: 'success',
  APPRENTICE: 'info',
  ATTENDANCE: 'warning',
  OTHER: 'neutral',
};

/**
 * A reason code in words. The machine code stays in parentheses: the wording
 * helps the operator, and the code is what support and the API docs use.
 */
const REASON_TEXT: Record<string, string> = {
  CODE_MISSING: 'Employee code is missing',
  CODE_MISSING_APPRENTICE: 'Apprentice row has no employee code',
  NAME_MISSING: 'Employee name is missing',
  DUPLICATE_CODE_IN_FILE: 'Employee code appears more than once in the file',
  DUPLICATE_UAN: 'UAN shared with another employee code in this file',
  DUPLICATE_PAN_IN_FILE: 'PAN shared with another employee code in this file',
  BANK_ACCOUNT_IFSC_SWAPPED: 'Bank account number and IFSC code are swapped — correct the two cells in Excel',
  DUPLICATE_PAN: 'PAN shared by rows with different names',
  DUPLICATE_ESIC: 'ESIC number shared by rows with different names',
  DUPLICATE_PF: 'PF account shared by rows with different names',
  MATCHES_EXISTING_BY_PAN: 'Matches an existing employee by PAN',
  MATCHES_EXISTING_BY_UAN: 'Matches an existing employee by UAN',
  NEAR_MATCH_NAME_DOB_FATHER: 'Near match on name, date of birth and father’s name',
  PAN_FORMAT_INVALID: 'PAN is not in the expected format',
  IFSC_INVALID: 'IFSC is not valid',
  EMAIL_INVALID: 'Email address is not valid',
};

const FIELD_TEXT: Record<string, string> = {
  fatherName: "father's name",
  mobile: 'mobile number',
  email: 'email address',
  dateOfBirth: 'date of birth',
  gender: 'gender',
  pan: 'PAN',
  uan: 'UAN',
  esicNumber: 'ESIC number',
  pfAccountNumber: 'PF account number',
  employmentType: 'employment type',
  locationId: 'work location',
};

function reasonText(reason: string | null): string {
  if (!reason) return '—';
  const separator = reason.indexOf(':');
  const code = separator === -1 ? reason : reason.slice(0, separator);
  const detail = separator === -1 ? '' : reason.slice(separator + 1);

  if (code === 'WOULD_OVERWRITE') {
    const fields = detail
      .split(',')
      .filter(Boolean)
      .map((field) => FIELD_TEXT[field] ?? field);
    if (fields.length === 1) return `Would overwrite an existing ${fields[0]} (${reason})`;
    if (fields.length > 1) return `Would overwrite existing values: ${fields.join(', ')} (${reason})`;
    return `Would overwrite existing values (${reason})`;
  }

  const text = REASON_TEXT[code];
  return text ? `${text} (${reason})` : reason;
}

/** The server's own sentence when it sent one, never a bare status code. */
function serverMessage(payload: unknown, fallback: string): string {
  if (payload && typeof payload === 'object') {
    const record = payload as { message?: unknown; error?: unknown };
    if (typeof record.message === 'string' && record.message.trim().length > 0) return record.message;
    if (Array.isArray(record.message) && record.message.length > 0) return record.message.map(String).join(' ');
    if (typeof record.error === 'string' && record.error.trim().length > 0) return record.error;
  }
  return fallback;
}

async function readPayload(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export default function EmployeeImportV2Page() {
  const [locations, setLocations] = useState<WorkLocation[]>([]);
  const [locationsError, setLocationsError] = useState<string | null>(null);

  const [file, setFile] = useState<File | null>(null);
  const [locationId, setLocationId] = useState('');
  const [employmentType, setEmploymentType] = useState('');
  const [uploadKey, setUploadKey] = useState(0);

  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState<string | null>(null);

  const [committing, setCommitting] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [result, setResult] = useState<ImportCommit | null>(null);

  const [downloading, setDownloading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .get<{ items: WorkLocation[] }>('/v1/work-locations')
      .then((response) => {
        if (!cancelled) setLocations(response.items ?? []);
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setLocationsError(
            reason instanceof Error ? reason.message : 'Could not load the work locations.',
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const locationOptions = useMemo(
    () => [
      { value: '', label: 'Select a work location' },
      ...locations.map((location) => ({ value: location.id, label: location.name })),
    ],
    [locations],
  );

  const employmentTypeOptions = useMemo(
    () => [
      { value: '', label: 'Use the workbook value' },
      ...EMPLOYMENT_TYPES.map((type) => ({ value: type, label: type })),
    ],
    [],
  );

  const onFileChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setFile(event.target.files?.[0] ?? null);
    setPreview(null);
    setResult(null);
    setIdempotencyKey(null);
    setError(null);
  }, []);

  /**
   * A mapping change invalidates an uncommitted preview - the plan was staged
   * with the old location. A COMMITTED result is history: changing the
   * selects afterwards must not wipe it (or the download buttons with it).
   */
  const onMappingChange = useCallback(() => {
    if (result) return;
    setPreview(null);
    setIdempotencyKey(null);
    setError(null);
  }, [result]);

  const previewWorkbook = useCallback(async () => {
    if (!file) {
      setError('Choose a workbook first.');
      return;
    }
    if (!locationId) {
      // Never invent a location: the API refuses employee rows without one,
      // and the person should know why before the request is even sent.
      setError('Choose the work location these employees belong to before previewing.');
      return;
    }

    setPreviewing(true);
    setError(null);
    setResult(null);
    try {
      const params = new URLSearchParams({ locationId });
      if (employmentType) params.set('employmentType', employmentType);

      const headers = new Headers();
      headers.set('content-type', XLSX_CONTENT_TYPE);
      authHeaders(headers);

      const response = await fetch(`${API_BASE}/v1/employee-imports?${params.toString()}`, {
        method: 'POST',
        headers,
        credentials: AUTH_MODE === 'dev' ? 'omit' : 'include',
        body: await file.arrayBuffer(),
      });
      const payload = await readPayload(response);
      if (!response.ok) {
        throw new Error(serverMessage(payload, `The workbook could not be previewed (${response.status}).`));
      }
      setPreview(payload as ImportPreview);
      // One key per preview: a second Commit click replays this preview's
      // first answer instead of importing the rows again.
      setIdempotencyKey(crypto.randomUUID());
    } catch (reason: unknown) {
      setPreview(null);
      setIdempotencyKey(null);
      setError(reason instanceof Error ? reason.message : 'The workbook could not be previewed.');
    } finally {
      setPreviewing(false);
    }
  }, [file, locationId, employmentType]);

  const commitImport = useCallback(async () => {
    if (!preview) return;
    setCommitting(true);
    setError(null);
    try {
      const key = idempotencyKey ?? crypto.randomUUID();
      if (!idempotencyKey) setIdempotencyKey(key);
      const response = await api.post<ImportCommit>(
        `/v1/employee-imports/${preview.importId}/commit`,
        undefined,
        { 'Idempotency-Key': key },
      );
      setResult(response);
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : 'The import could not be committed.');
    } finally {
      setCommitting(false);
    }
  }, [preview, idempotencyKey]);

  const resolveDecision = useCallback(
    async (action: 'CREATE_NEW' | 'LINK_TO_EXISTING' | 'SKIP', decisionRow: ImportRow) => {
      if (!preview) return;
      setResolving(true);
      setError(null);
      try {
        const employeeId =
          action === 'LINK_TO_EXISTING' ? decisionRow.candidateEmployeeId ?? undefined : undefined;
        const response = await api.post<ImportResolve>(`/v1/employee-imports/${preview.importId}/resolve`, {
          decisions: [
            {
              sheet: decisionRow.sheet,
              row: decisionRow.row,
              action,
              ...(employeeId ? { employeeId } : {}),
            },
          ],
        });
        setPreview((current) =>
          current
            ? {
                ...current,
                counts: response.counts,
                rows: response.rows,
              }
            : current,
        );
      } catch (reason: unknown) {
        setError(reason instanceof Error ? reason.message : 'The decision could not be saved.');
      } finally {
        setResolving(false);
      }
    },
    [preview],
  );

  const skipAllDecisions = useCallback(async () => {
    if (!preview) return;
    const targets = preview.rows.filter((r) => r.outcome === 'NEEDS_DECISION');
    if (targets.length === 0) return;
    setResolving(true);
    setError(null);
    try {
      let last: ImportResolve | null = null;
      for (let i = 0; i < targets.length; i += 500) {
        const batch = targets.slice(i, i + 500).map((r) => ({ sheet: r.sheet, row: r.row, action: 'SKIP' }));
        last = await api.post<ImportResolve>(`/v1/employee-imports/${preview.importId}/resolve`, { decisions: batch });
      }
      if (last) {
        const finalRes: ImportResolve = last;
        setPreview((current) => (current ? { ...current, counts: finalRes.counts, rows: finalRes.rows } : current));
      }
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : 'Could not skip decision rows.');
    } finally {
      setResolving(false);
    }
  }, [preview]);

  const download = useCallback(
    async (kind: 'rows' | 'rejected') => {
      if (!preview) return;
      setDownloading(kind);
      setError(null);
      try {
        const fileResponse = await api.download(`/v1/employee-imports/${preview.importId}/${kind}.xlsx`);
        const url = URL.createObjectURL(fileResponse.blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = fileResponse.filename || `employee-import-${kind}.xlsx`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      } catch (reason: unknown) {
        setError(reason instanceof Error ? reason.message : 'The workbook could not be downloaded.');
      } finally {
        setDownloading(null);
      }
    },
    [preview],
  );

  const startOver = useCallback(() => {
    setFile(null);
    setPreview(null);
    setResult(null);
    setIdempotencyKey(null);
    setError(null);
    // The file input is native and keeps its value; a new key remounts it.
    setUploadKey((current) => current + 1);
  }, []);

  const counts = preview?.counts ?? null;
  const commitNote =
    counts !== null
      ? `Creates ${counts.create} employee${counts.create === 1 ? '' : 's'} and fills ${counts.update} record${
          counts.update === 1 ? '' : 's'
        }. ${counts.unchanged} unchanged and ${counts.needsDecision + counts.rejected} rows need a person's decision or are rejected and are NOT written.`
      : '';

  return (
    <div className="space-y-4">
      <PageHeader
        title="Import employees from a workbook"
        subtitle="Upload the onboarding Excel file, review what it will do, then commit it. Nothing is written before Commit."
      />

      {error ? <ErrorBanner message={error} /> : null}
      {locationsError ? <ErrorBanner message={locationsError} /> : null}

      <Card title="1 · Upload" subtitle="The workbook and where these employees work">
        <Field
          key={uploadKey}
          label="Workbook (.xlsx)"
          type="file"
          accept=".xlsx"
          onChange={onFileChange}
        />

        <Select
          label="Work location"
          value={locationId}
          onChange={(event) => {
            setLocationId(event.target.value);
            onMappingChange();
          }}
          options={locationOptions}
        />

        <Select
          label="Default employment type"
          value={employmentType}
          onChange={(event) => {
            setEmploymentType(event.target.value);
            onMappingChange();
          }}
          options={employmentTypeOptions}
        />

        {file && !locationId ? (
          <p className="mb-3 text-xs text-[var(--muted)]">
            Choose a work location - the API will not stage employee rows without one.
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <Button
            onClick={() => void previewWorkbook()}
            loading={previewing}
            disabled={!file}
            disabledReason="Choose a workbook first."
          >
            Preview workbook
          </Button>
          {file ? (
            <span className="text-xs text-[var(--muted)]">{file.name}</span>
          ) : null}
        </div>
      </Card>

      {preview && !result ? (
        <Card
          title="2 · Preview"
          subtitle="Nothing has been written yet - this is what Commit would do"
          actions={
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void download('rows')}
              loading={downloading === 'rows'}
            >
              Download rows (Excel)
            </Button>
          }
        >
          <div className="space-y-4">
            <div>
              <p className="mb-2 text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                Sheets in the workbook
              </p>
              <Table label="Sheets in the workbook">
                <THead>
                  <TR>
                    <TH>Sheet</TH>
                    <TH>Kind</TH>
                    <TH align="right">Header row</TH>
                    <TH align="right">Rows</TH>
                  </TR>
                </THead>
                <TBody>
                  {preview.sheets.map((sheet) => (
                    <TR key={sheet.name}>
                      <TD className="text-xs">{sheet.name}</TD>
                      <TD>
                        <Badge tone={SHEET_TONE[sheet.kind] ?? 'neutral'}>{sheet.kind}</Badge>
                      </TD>
                      <TD align="right" className="mono text-xs">
                        {sheet.headerRow}
                      </TD>
                      <TD align="right" className="mono text-xs">
                        {sheet.rows}
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </div>

            <section aria-label="Preview counts" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <Stat label="To create" value={preview.counts.create} hint="New employees" tone="success" />
              <Stat label="To update" value={preview.counts.update} hint="Existing employees to fill" />
              <Stat label="Unchanged" value={preview.counts.unchanged} hint="Already complete" />
              <Stat
                label="Needs decision"
                value={preview.counts.needsDecision}
                hint="A person must decide"
                tone={preview.counts.needsDecision > 0 ? 'warning' : 'default'}
              />
              <Stat
                label="Rejected"
                value={preview.counts.rejected}
                hint="Will not be written"
                tone={preview.counts.rejected > 0 ? 'danger' : 'default'}
              />
            </section>

            <div>
              <p className="mb-2 text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                Rows
              </p>
              <Table label="Preview rows" maxHeight="28rem">
                <THead sticky>
                  <TR>
                    <TH>Sheet</TH>
                    <TH align="right">Row</TH>
                    <TH>Code</TH>
                    <TH>Name</TH>
                    <TH>Outcome</TH>
                    <TH>Reason</TH>
                  </TR>
                </THead>
                <TBody>
                  {preview.rows.length === 0 ? (
                    <EmptyTableRow colSpan={6}>No employee rows were read from the workbook.</EmptyTableRow>
                  ) : (
                    preview.rows.map((row) => (
                      <TR key={`${row.sheet}-${row.row}`}>
                        <TD className="text-xs">{row.sheet}</TD>
                        <TD align="right" className="mono text-xs">
                          {row.row}
                        </TD>
                        <TD className="mono text-xs">{row.employeeCode ?? '—'}</TD>
                        <TD className="text-xs">{row.fullName ?? '—'}</TD>
                        <TD>
                          <Badge tone={OUTCOME_TONE[row.outcome]}>{OUTCOME_LABEL[row.outcome]}</Badge>
                        </TD>
                        <TD className="text-xs">{reasonText(row.reason)}</TD>
                      </TR>
                    ))
                  )}
                </TBody>
              </Table>
              {preview.rows.length >= 2000 ? (
                <p className="mt-2 text-xs text-[var(--muted)]">
                  The table shows the first 2000 rows. Download the rows workbook for the whole file.
                </p>
              ) : null}
            </div>

            <details className="rounded-lg border border-[var(--border)] p-3">
              <summary className="cursor-pointer text-sm font-medium">
                Issues ({preview.issues.length})
              </summary>
              {preview.issues.length === 0 ? (
                <p className="mt-2 text-xs text-[var(--muted)]">No issues were reported.</p>
              ) : (
                <div className="mt-3">
                  <Table label="Import issues" maxHeight="20rem">
                    <THead sticky>
                      <TR>
                        <TH>Severity</TH>
                        <TH>Code</TH>
                        <TH>Sheet</TH>
                        <TH align="right">Row</TH>
                        <TH>Message</TH>
                      </TR>
                    </THead>
                    <TBody>
                      {preview.issues.map((issue, index) => (
                        <TR key={`${issue.code}-${issue.sheet}-${issue.row ?? 'sheet'}-${index}`}>
                          <TD>
                            <Badge tone={issue.severity === 'error' ? 'danger' : 'warning'}>
                              {issue.severity}
                            </Badge>
                          </TD>
                          <TD className="mono text-xs">{issue.code}</TD>
                          <TD className="text-xs">{issue.sheet}</TD>
                          <TD align="right" className="mono text-xs">
                            {issue.row ?? '—'}
                          </TD>
                          <TD className="text-xs">{issue.message}</TD>
                        </TR>
                      ))}
                    </TBody>
                  </Table>
                </div>
              )}
            </details>

            {preview.counts.needsDecision > 0 ? (
              <div className="rounded-lg border border-[var(--border)] p-3">
                <p className="mb-2 text-sm font-medium">Rows needing your decision</p>
                  <div className="mb-2">
                    <Button size="sm" variant="secondary" disabled={resolving} onClick={() => void skipAllDecisions()}>
                      Skip all remaining decision rows
                    </Button>
                  </div>
                <p className="mb-3 text-xs text-[var(--muted)]">
                  {preview.counts.needsDecision} row{preview.counts.needsDecision === 1 ? '' : 's'} need a decision.
                </p>
                <div className="space-y-3">
                  {preview.rows
                    .filter((r) => r.outcome === 'NEEDS_DECISION')
                    .map((decisionRow) => (
                      <div
                        key={`${decisionRow.sheet}-${decisionRow.row}`}
                        className="flex flex-wrap items-center gap-2 rounded border border-[var(--border)] p-2"
                      >
                        <span className="text-xs">
                          {decisionRow.sheet} row {decisionRow.row} · {decisionRow.employeeCode ?? '—'} ·{' '}
                          {reasonText(decisionRow.reason)}
                        </span>
                        <div className="flex flex-wrap items-center gap-2">
                          {decisionRow.reason === 'DUPLICATE_CODE_IN_FILE' ? (
                            <span className="text-xs text-[var(--muted)]">Fix codes in Excel or skip duplicate rows</span>
                          ) : (
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={resolving}
                              onClick={() => void resolveDecision('CREATE_NEW', decisionRow)}
                            >
                              Resolve row {decisionRow.row} as new
                            </Button>
                          )}
                          {decisionRow.candidateEmployeeId ? (
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={resolving}
                              onClick={() => void resolveDecision('LINK_TO_EXISTING', decisionRow)}
                            >
                              Link row {decisionRow.row} to{' '}
                              {decisionRow.candidateEmployeeCode ?? decisionRow.candidateEmployeeId}
                            </Button>
                          ) : null}
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={resolving}
                            onClick={() => void resolveDecision('SKIP', decisionRow)}
                          >
                            Skip row {decisionRow.row}
                          </Button>
                        </div>
                      </div>
                    ))}
                </div>
              </div>
            ) : preview.rows.some(
                (r) =>
                  r.reason === 'OPERATOR_SKIPPED' ||
                  r.reason === 'RESOLVED_CREATE_NEW_BY_OPERATOR' ||
                  r.reason === 'RESOLVED_LINK_BY_OPERATOR',
              ) ? (
              <p className="text-xs text-[var(--muted)]">All decision rows resolved</p>
            ) : null}
            <div className="border-t border-[var(--border)] pt-3">
              <p className="mb-3 text-xs text-[var(--muted)]">{commitNote}</p>
              <div className="flex flex-wrap items-center gap-2">
                <Button onClick={() => void commitImport()} loading={committing}>
                  Commit import
                </Button>
                <Button variant="secondary" onClick={startOver}>
                  Start over
                </Button>
              </div>
            </div>
          </div>
        </Card>
      ) : null}

      {result ? (
        <Card title="3 · Result" subtitle="The import was committed - these are the outcomes">
          <div className="space-y-4">
            {result.alreadyCommitted ? (
              <p className="text-xs text-[var(--muted)]">
                This import had already been committed, so the first commit&apos;s summary is shown
                and nothing was written twice.
              </p>
            ) : null}

            <section aria-label="Commit results" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <Stat label="Created" value={result.created ?? 0} hint="New employees written" tone="success" />
              <Stat label="Updated" value={result.updated ?? 0} hint="Existing employees filled" />
              <Stat label="Unchanged" value={result.unchanged ?? 0} hint="Nothing to write" />
              <Stat
                label="Needs decision"
                value={result.needsDecision ?? 0}
                hint="Not written - a person must decide"
                tone={(result.needsDecision ?? 0) > 0 ? 'warning' : 'default'}
              />
              <Stat
                label="Rejected"
                value={result.rejected ?? 0}
                hint="Not written"
                tone={(result.rejected ?? 0) > 0 ? 'danger' : 'default'}
              />
              <Stat
                label="Failed"
                value={result.failed ?? 0}
                hint="The API refused the write"
                tone={(result.failed ?? 0) > 0 ? 'danger' : 'default'}
              />
            </section>

            {result.failures && result.failures.length > 0 ? (
              <div>
                <p className="mb-2 text-sm font-medium">Rows the API refused</p>
                <Table label="Rows the API refused">
                  <THead>
                    <TR>
                      <TH>Sheet</TH>
                      <TH align="right">Row</TH>
                      <TH>Reason</TH>
                    </TR>
                  </THead>
                  <TBody>
                    {result.failures.map((failure, index) => (
                      <TR key={`${failure.sheet}-${failure.row}-${index}`}>
                        <TD className="text-xs">{failure.sheet}</TD>
                        <TD align="right" className="mono text-xs">
                          {failure.row}
                        </TD>
                        <TD className="text-xs">{failure.reason}</TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              </div>
            ) : null}

            <div className="border-t border-[var(--border)] pt-3">
              <p className="mb-2 text-xs font-medium uppercase tracking-wide text-[var(--muted)]">
                Next steps
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Link
                  href="/documents/bulk-upload"
                  className="inline-flex items-center rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-xs font-medium text-[var(--accent)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                >
                  Upload employee documents
                </Link>
                <Link
                  href="/employees"
                  className="inline-flex items-center rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-xs font-medium text-[var(--accent)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                >
                  Issue login invites on the Employees page
                </Link>
              </div>
              <p className="mt-2 text-xs text-[var(--muted)]">
                Upload scans by employee code (never auto-linked to Aadhaar number) or issue login
                invites for employees with email on file.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                onClick={() => void download('rows')}
                loading={downloading === 'rows'}
              >
                Download all rows (Excel)
              </Button>
              <Button
                variant="secondary"
                onClick={() => void download('rejected')}
                loading={downloading === 'rejected'}
              >
                Download rejected and needs-decision (Excel)
              </Button>
              <Button onClick={startOver}>Start a new import</Button>
            </div>
          </div>
        </Card>
      ) : null}

      {!preview && !result ? (
        <EmptyState
          title="No workbook previewed yet"
          description="Choose the onboarding .xlsx file and the work location above, then preview it. The preview writes nothing."
        />
      ) : null}
    </div>
  );
}
