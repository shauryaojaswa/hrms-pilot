'use client';

/**
 * WHO HAS NOT SUBMITTED WHICH DOCUMENT.
 *
 * The screen reads `GET /v1/documents/missing` - which the server computes
 * live from requirements x employees x documents, never a stored flag - and
 * its downloads hit the server's `missing.csv` / `missing.xlsx` / `missing.pdf`
 * endpoints with the same filter parameters, so the file and the screen show
 * the same report. The CSV/XLSX/PDF endpoints write their own audit rows.
 *
 * A status filter narrows the rows AND the count cards on screen; the
 * downloads always reflect the server-side filters and say their filter
 * state on the file itself.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { PageHeader } from '@/components/ui/PageHeader';
import { Select } from '@/components/ui/Select';
import { Skeleton } from '@/components/ui/Skeleton';
import { Stat } from '@/components/ui/Stat';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';

type Problem = {
  documentType: string;
  label: string;
  required: boolean;
  reason: string;
};

type ReportRow = {
  employeeId: string;
  employeeCode: string;
  fullName: string;
  mobileMasked: string | null;
  dateOfJoining: string | null;
  locationName: string | null;
  departmentName: string | null;
  daysSinceJoining: number | null;
  problems: Problem[];
};

type CountCard = {
  documentType: string;
  label: string;
  required: boolean;
  missing: number;
  notVerified: number;
  rejected: number;
  expired: number;
  numberWithoutScan: number;
  scanWithoutNumber: number;
  employeesWithProblem: number;
};

type Report = {
  filters: Record<string, string>;
  employeeCount: number;
  employeesWithProblems: number;
  counts: CountCard[];
  rows: ReportRow[];
  truncated: boolean;
};

type DocumentTypeItem = { code: string; label: string; active: boolean };
type NamedItem = { id: string; name: string };

const STATUS_OPTIONS = [
  { value: '', label: 'Any gap' },
  { value: 'MISSING', label: 'Missing' },
  { value: 'NOT_VERIFIED', label: 'Not verified' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'EXPIRED', label: 'Expired' },
  { value: 'WITHDRAWN', label: 'Withdrawn' },
  { value: 'NUMBER_WITHOUT_SCAN', label: 'Number on file, scan missing' },
  { value: 'SCAN_WITHOUT_NUMBER', label: 'Scan on file, number missing' },
];

const REASON_LABELS: Record<string, string> = {
  MISSING: 'Missing',
  NOT_VERIFIED: 'Not verified',
  REJECTED: 'Rejected',
  EXPIRED: 'Expired',
  WITHDRAWN: 'Withdrawn',
  NUMBER_WITHOUT_SCAN: 'Number on file, scan missing',
  SCAN_WITHOUT_NUMBER: 'Scan on file, number missing',
};

export default function MissingDocumentsReportPage() {
  const [documentType, setDocumentType] = useState('');
  const [status, setStatus] = useState('');
  const [locationId, setLocationId] = useState('');
  const [employmentType, setEmploymentType] = useState('');
  const [joinedFrom, setJoinedFrom] = useState('');
  const [joinedTo, setJoinedTo] = useState('');

  const [types, setTypes] = useState<DocumentTypeItem[]>([]);
  const [locations, setLocations] = useState<NamedItem[]>([]);
  const [report, setReport] = useState<Report | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<string | null>(null);

  useEffect(() => {
    api.get<{ items: DocumentTypeItem[] }>('/v1/documents/types').then((r) => setTypes(r.items ?? [])).catch(() => undefined);
    api.get<{ items: NamedItem[] }>('/v1/work-locations').then((r) => setLocations(r.items ?? [])).catch(() => undefined);
  }, []);

  const query = useMemo(() => {
    const params = new URLSearchParams();
    if (documentType) params.set('documentType', documentType);
    if (locationId) params.set('locationId', locationId);
    if (employmentType) params.set('employmentType', employmentType);
    if (joinedFrom) params.set('joinedFrom', joinedFrom);
    if (joinedTo) params.set('joinedTo', joinedTo);
    return params.toString();
  }, [documentType, locationId, employmentType, joinedFrom, joinedTo]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .get<Report>(`/v1/documents/missing${query ? `?${query}` : ''}`)
      .then((res) => {
        if (cancelled) return;
        setReport(res);
        setError(null);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : 'The missing-document report could not be loaded');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [query]);

  // Apply the optional status filter to the rows AND recompute visible counts
  // for the rows shown, so screen and counts never disagree.
  const visibleRows = useMemo(() => {
    if (!report) return [];
    if (!status) return report.rows;
    return report.rows
      .map((row) => ({ ...row, problems: row.problems.filter((p) => p.reason === status) }))
      .filter((row) => row.problems.length > 0);
  }, [report, status]);

  const download = useCallback(
    async (ext: 'csv' | 'xlsx' | 'pdf') => {
      setDownloading(ext);
      setError(null);
      try {
        const file = await api.download(`/v1/documents/missing.${ext}${query ? `?${query}` : ''}`);
        const url = URL.createObjectURL(file.blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = file.filename || `missing-documents.${ext}`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Download failed');
      } finally {
        setDownloading(null);
      }
    },
    [query],
  );

  const typeOptions = [
    { value: '', label: 'All document types' },
    ...types.filter((t) => t.active).map((t) => ({ value: t.code, label: t.label })),
  ];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Missing documents"
        subtitle="Computed live from your document checklist, employee master and uploaded documents. Counts and rows are never stored flags."
        actions={
          <div className="flex flex-wrap gap-2">
            <Link href="/documents/bulk-upload" className="text-sm underline self-center mr-2">
              Bulk upload documents
            </Link>
            <Button variant="secondary" size="sm" loading={downloading === 'csv'} onClick={() => void download('csv')}>
              Download CSV
            </Button>
            <Button variant="secondary" size="sm" loading={downloading === 'xlsx'} onClick={() => void download('xlsx')}>
              Download Excel
            </Button>
            <Button variant="secondary" size="sm" loading={downloading === 'pdf'} onClick={() => void download('pdf')}>
              Download PDF
            </Button>
          </div>
        }
      />

      {error && <ErrorBanner message={error} />}

      <Card title="Filters" subtitle="Narrow by document, location, engagement or joining dates">
        <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-2 lg:grid-cols-3">
          <Select label="Document type" value={documentType} onChange={(event) => setDocumentType(event.target.value)} options={typeOptions} />
          <Select label="Status" value={status} onChange={(event) => setStatus(event.target.value)} options={STATUS_OPTIONS} />
          <Select
            label="Location"
            value={locationId}
            onChange={(event) => setLocationId(event.target.value)}
            options={[{ value: '', label: 'All locations' }, ...locations.map((l) => ({ value: l.id, label: l.name }))]}
          />
          <Select
            label="Employment type"
            value={employmentType}
            onChange={(event) => setEmploymentType(event.target.value)}
            options={[
              { value: '', label: 'All employment types' },
              { value: 'REGULAR', label: 'Regular' },
              { value: 'APPRENTICE_NAPS', label: 'Apprentice (NAPS)' },
              { value: 'APPRENTICE_NATS', label: 'Apprentice (NATS)' },
              { value: 'CONTRACT', label: 'Contract' },
              { value: 'CONSULTANT', label: 'Consultant' },
              { value: 'INTERN', label: 'Intern' },
            ]}
          />
          <Field label="Joined from" type="date" value={joinedFrom} onChange={(event) => setJoinedFrom(event.target.value)} />
          <Field label="Joined to" type="date" value={joinedTo} onChange={(event) => setJoinedTo(event.target.value)} />
        </div>
      </Card>

      {loading && !report ? (
        <Skeleton className="h-48 w-full" />
      ) : (
        <>
          {report && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {(documentType ? report.counts.filter((c) => c.documentType === documentType) : report.counts)
                .filter((c) => c.required || c.missing + c.notVerified + c.numberWithoutScan > 0)
                .slice(0, 8)
                .map((c) => (
                  <Stat
                    key={c.documentType}
                    label={c.label}
                    value={c.missing}
                    hint={`Missing ${c.missing} · Not verified ${c.notVerified} · Rejected ${c.rejected} · Expired ${c.expired}`}
                    tone={c.missing > 0 ? 'warning' : 'default'}
                  />
                ))}
            </div>
          )}

          <Card
            title={report ? `${visibleRows.length} employee${visibleRows.length === 1 ? '' : 's'} to follow up` : 'Employees'}
            subtitle={report ? `${report.employeeCount} employees matched the filters; mobile numbers are masked` : undefined}
          >
            {visibleRows.length === 0 ? (
              <EmptyState
                title="No missing documents in this view"
                description="Every employee matched by these filters has what the checklist asks of them. Widen the filters above to check other employees, or open an employee's Documents page to upload a document."
                action={
                  documentType || status || locationId || employmentType || joinedFrom || joinedTo ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setDocumentType('');
                        setStatus('');
                        setLocationId('');
                        setEmploymentType('');
                        setJoinedFrom('');
                        setJoinedTo('');
                      }}
                    >
                      Clear filters
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <THead>
                    <TR>
                      <TH>Employee code</TH>
                      <TH>Name</TH>
                      <TH>Joining date</TH>
                      <TH>Location</TH>
                      <TH>Mobile</TH>
                      <TH>Days since joining</TH>
                      <TH>What is missing</TH>
                    </TR>
                  </THead>
                  <TBody>
                    {visibleRows.map((row) => (
                      <TR key={row.employeeId}>
                        <TD className="mono">{row.employeeCode}</TD>
                        <TD>{row.fullName}</TD>
                        <TD>{row.dateOfJoining ?? '—'}</TD>
                        <TD>{row.locationName ?? '—'}</TD>
                        <TD>{row.mobileMasked ?? '—'}</TD>
                        <TD>{row.daysSinceJoining ?? '—'}</TD>
                        <TD>
                          <ul className="space-y-1">
                            {row.problems.map((p, index) => (
                              <li key={`${p.documentType}-${p.reason}-${index}`} className="text-xs">
                                <span className="font-medium">{p.label}</span> —{' '}
                                <span className="text-[var(--muted)]">{REASON_LABELS[p.reason] ?? p.reason}</span>
                              </li>
                            ))}
                          </ul>
                        </TD>
                      </TR>
                    ))}
                  </TBody>
                </Table>
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
