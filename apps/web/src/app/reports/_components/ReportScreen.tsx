'use client';

/**
 * ONE REPORT, AS A SCREEN.
 *
 * The four people reports share this component: the wrapper page passes the
 * kind and everything else - filters, saved views, downloads, results - is the
 * same code. The JSON shapes differ per report (the employee master returns
 * columns + rows, the headcount returns grouped lists, the joiners/leavers and
 * leave balances return typed rows), so the result area switches on the
 * report's own `report` discriminator and renders each shape as what it is.
 *
 * FILTERS APPLY AUTOMATICALLY: every change re-runs the report (a useEffect on
 * the serialized query), and the download buttons use that same filter state -
 * the file is the report on screen, not a second query with other filters.
 *
 * The API's filter whitelist is mirrored here (reports.filters.ts on the
 * server): employee master takes status/location/employment/joining dates,
 * headcount and leave balances take a location, and joiners/leavers take a
 * period and a kind. The joiners/leavers period is REQUIRED by the API, so the
 * fields start on the current month and stay visible - a default that is
 * shown is a default, one that is hidden is a lie.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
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

export type ReportKind = 'employee-master' | 'headcount' | 'joiners-leavers' | 'leave-balances';

interface ReportMeta {
  title: string;
  subtitle: string;
}

const REPORT_META: Record<ReportKind, ReportMeta> = {
  'employee-master': {
    title: 'Employee master',
    subtitle: 'Every employee the filters match, with the company custom fields that are exported.',
  },
  headcount: {
    title: 'Headcount',
    subtitle: 'Employees whose status is not EXITED, grouped by status, location and employment type.',
  },
  'joiners-leavers': {
    title: 'Joiners and leavers',
    subtitle: 'Who joined and who left between two dates. The period is required, so it starts on this month.',
  },
  'leave-balances': {
    title: 'Leave balances',
    subtitle: 'The leave ledger summed per employee and leave type. A zero is a real balance, not a missing one.',
  },
};

/**
 * The filter keys each report accepts - the same whitelist as the API's
 * REPORT_FILTER_KEYS in reports.filters.ts. Nothing outside it is ever sent.
 */
const FILTER_KEYS: Record<ReportKind, readonly string[]> = {
  'employee-master': ['status', 'locationId', 'departmentId', 'employmentType', 'joinedFrom', 'joinedTo'],
  headcount: ['locationId'],
  'joiners-leavers': ['from', 'to', 'kind'],
  'leave-balances': ['locationId'],
};

interface FilterState {
  status: string;
  locationId: string;
  employmentType: string;
  joinedFrom: string;
  joinedTo: string;
  from: string;
  to: string;
  kind: string;
}

const EMPTY_FILTERS: FilterState = {
  status: '',
  locationId: '',
  employmentType: '',
  joinedFrom: '',
  joinedTo: '',
  from: '',
  to: '',
  kind: 'both',
};

type DownloadFormat = 'csv' | 'xlsx' | 'pdf';

// ── the JSON shapes of the four reports (mirrors reports.types.ts) ──────

type EmployeeMasterReport = {
  report: 'employee-master';
  filters: Record<string, string | undefined>;
  rowCount: number;
  limit: number;
  columns: Array<{ key: string; header: string }>;
  rows: Array<Record<string, unknown>>;
};

type HeadcountReport = {
  report: 'headcount';
  basis: string;
  filters: Record<string, string | undefined>;
  total: number;
  byStatus: Array<{ status: string; count: number }>;
  byLocation: Array<{ locationId: string | null; locationName: string | null; count: number }>;
  byEmploymentType: Array<{ employmentType: string | null; count: number }>;
};

type JoinersLeaversRow = {
  employeeCode: string;
  fullName: string;
  event: 'JOINER' | 'LEAVER';
  eventDate: string;
  locationName: string | null;
  employmentType: string | null;
};

type JoinersLeaversReport = {
  report: 'joiners-leavers';
  filters: Record<string, string | undefined>;
  from: string;
  to: string;
  kind: 'joiners' | 'leavers' | 'both';
  joiners: number;
  leavers: number;
  rowCount: number;
  limit: number;
  rows: JoinersLeaversRow[];
};

type LeaveBalancesReport = {
  report: 'leave-balances';
  basis: string;
  filters: Record<string, string | undefined>;
  rowCount: number;
  limit: number;
  rows: Array<{
    employeeCode: string;
    fullName: string;
    leaveTypeCode: string;
    leaveTypeName: string;
    balance: string;
  }>;
};

type ReportBody = EmployeeMasterReport | HeadcountReport | JoinersLeaversReport | LeaveBalancesReport;

interface SavedView {
  id: string;
  report: string;
  name: string;
  filters: Record<string, unknown>;
  updatedAt?: string;
}

interface NamedItem {
  id: string;
  name: string;
}

// ── small helpers ──────────────────────────────────────────────────────

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function isoDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** The first and last day of the month the browser is in, as YYYY-MM-DD. */
function currentMonthRange(): { from: string; to: string } {
  const now = new Date();
  return {
    from: isoDate(new Date(now.getFullYear(), now.getMonth(), 1)),
    to: isoDate(new Date(now.getFullYear(), now.getMonth() + 1, 0)),
  };
}

/** The filters of one report as a query bag: empty values are never sent. */
function filtersPayload(kind: ReportKind, filters: FilterState): Record<string, string> {
  const payload: Record<string, string> = {};
  for (const key of FILTER_KEYS[kind]) {
    const value = filters[key as keyof FilterState];
    if (value) payload[key] = value;
  }
  return payload;
}

/** A saved view's stored filters, restricted to the keys this screen knows. */
function viewFilterEntries(filters: Record<string, unknown>): Partial<FilterState> {
  const entries: Partial<FilterState> = {};
  for (const key of Object.keys(EMPTY_FILTERS) as Array<keyof FilterState>) {
    const value = filters[key];
    if (typeof value === 'string' && value !== '') entries[key] = value;
  }
  return entries;
}

/**
 * One cell, as text. Never "[object Object]": an object is shown as compact
 * JSON, an empty value as a dash, and numbers/booleans as themselves so a
 * count of 0 reads as 0.
 */
function formatCell(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) return value.map((item) => formatCell(item)).join(', ');
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return '(unreadable value)';
    }
  }
  return String(value);
}

function describeFilters(filters: Record<string, string | undefined>): string {
  const parts = Object.entries(filters ?? {})
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${String(value)}`);
  return parts.length === 0 ? 'Filters: (none)' : `Filters: ${parts.join('; ')}`;
}

function rowCountLabel(count: number): string {
  return `${count} row${count === 1 ? '' : 's'}`;
}

// ── result rendering ──────────────────────────────────────────────────

/** A table whose columns are named by the caller and whose cells are text. */
function DataTable<T>({
  columns,
  rows,
}: {
  columns: Array<{ key: string; header: string }>;
  rows: T[];
}) {
  return (
    <div className="overflow-x-auto">
      <Table>
        <THead>
          <TR>
            {columns.map((column) => (
              <TH key={column.key}>{column.header}</TH>
            ))}
          </TR>
        </THead>
        <TBody>
          {rows.map((row, index) => (
            <TR key={index}>
              {columns.map((column) => (
                <TD key={column.key}>{formatCell((row as Record<string, unknown>)[column.key])}</TD>
              ))}
            </TR>
          ))}
        </TBody>
      </Table>
    </div>
  );
}

/** Count rows for a headcount group: a name and its number. */
function GroupTable({
  nameHeader,
  rows,
}: {
  nameHeader: string;
  rows: Array<{ name: string; count: number }>;
}) {
  if (rows.length === 0) {
    return <p className="text-xs text-[var(--muted)]">Nothing to group.</p>;
  }
  return (
    <DataTable
      columns={[
        { key: 'name', header: nameHeader },
        { key: 'count', header: 'Headcount' },
      ]}
      rows={rows}
    />
  );
}

function ReportResult({ body }: { body: ReportBody }) {
  if (body.report === 'employee-master') {
    return (
      <Card
        title={`Employees (${rowCountLabel(body.rowCount)}, limit ${body.limit})`}
        footer={describeFilters(body.filters)}
      >
        {body.rows.length === 0 ? (
          <EmptyState
            title="No employees match these filters"
            description="Clear a filter or widen the joining dates to include more people."
          />
        ) : (
          <DataTable columns={body.columns} rows={body.rows} />
        )}
      </Card>
    );
  }

  if (body.report === 'headcount') {
    const empty =
      body.total === 0 &&
      body.byStatus.length === 0 &&
      body.byLocation.length === 0 &&
      body.byEmploymentType.length === 0;
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Total headcount" value={body.total} hint="Employees whose status is not EXITED" />
        </div>
        {empty ? (
          <EmptyState
            title="Nobody on the rolls"
            description="Add employees, or clear the location filter to count the whole company."
          />
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <Card title="By status">
              <GroupTable nameHeader="Status" rows={body.byStatus.map((row) => ({ name: row.status, count: row.count }))} />
            </Card>
            <Card title="By location">
              <GroupTable
                nameHeader="Location"
                rows={body.byLocation.map((row) => ({ name: row.locationName ?? '(not set)', count: row.count }))}
              />
            </Card>
            <Card title="By employment type">
              <GroupTable
                nameHeader="Employment type"
                rows={body.byEmploymentType.map((row) => ({
                  name: row.employmentType ?? '(not set)',
                  count: row.count,
                }))}
              />
            </Card>
          </div>
        )}
      </div>
    );
  }

  if (body.report === 'joiners-leavers') {
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Joiners" value={body.joiners} hint={`Period ${body.from} to ${body.to}`} />
          <Stat label="Leavers" value={body.leavers} hint={`Kind: ${body.kind}`} />
          <Stat label="Rows" value={body.rowCount} hint={`Limit ${body.limit}`} />
        </div>
        <Card title="Events" footer={describeFilters(body.filters)}>
          {body.rows.length === 0 ? (
            <EmptyState
              title="No joining or leaving events in this period"
              description="Widen the from and to dates to cover more of the year, or set kind to both."
            />
          ) : (
            <DataTable<JoinersLeaversRow>
              columns={[
                { key: 'employeeCode', header: 'Employee code' },
                { key: 'fullName', header: 'Employee name' },
                { key: 'event', header: 'Event' },
                { key: 'eventDate', header: 'Date' },
                { key: 'locationName', header: 'Location' },
                { key: 'employmentType', header: 'Employment type' },
              ]}
              rows={body.rows}
            />
          )}
        </Card>
      </div>
    );
  }

  return (
    <Card
      title={`Balances (${rowCountLabel(body.rowCount)}, limit ${body.limit})`}
      footer={describeFilters(body.filters)}
    >
      {body.rows.length === 0 ? (
        <EmptyState
          title="No leave balances"
          description="Nothing in the leave ledger matched these filters. Clear the location filter or add leave types in Setup."
        />
      ) : (
        <DataTable
          columns={[
            { key: 'employeeCode', header: 'Employee code' },
            { key: 'fullName', header: 'Employee name' },
            { key: 'leaveTypeCode', header: 'Leave type code' },
            { key: 'leaveTypeName', header: 'Leave type' },
            { key: 'balance', header: 'Balance (days)' },
          ]}
          rows={body.rows}
        />
      )}
    </Card>
  );
}

// ── the screen ───────────────────────────────────────────────────────

export function ReportScreen({ kind }: { kind: ReportKind }) {
  const meta = REPORT_META[kind];

  const [filters, setFilters] = useState<FilterState>(() => ({ ...EMPTY_FILTERS }));
  const [body, setBody] = useState<ReportBody | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState<DownloadFormat | null>(null);

  const [locations, setLocations] = useState<NamedItem[]>([]);

  const [views, setViews] = useState<SavedView[]>([]);
  const [selectedViewId, setSelectedViewId] = useState('');
  const [viewName, setViewName] = useState('');
  const [viewError, setViewError] = useState<string | null>(null);
  const [savingView, setSavingView] = useState(false);
  const [deletingView, setDeletingView] = useState(false);

  const setFilter = useCallback((key: keyof FilterState, value: string) => {
    setFilters((current) => ({ ...current, [key]: value }));
  }, []);

  // The joiners/leavers period is required by the API. The fields start on
  // the current month, and the values are shown in the form - never assumed.
  // It runs once: a period the user cleared on purpose stays cleared.
  useEffect(() => {
    if (kind !== 'joiners-leavers') return;
    setFilters((current) => {
      if (current.from && current.to) return current;
      const range = currentMonthRange();
      return { ...current, from: current.from || range.from, to: current.to || range.to };
    });
  }, [kind]);

  // Work locations, for the reports that filter by one.
  useEffect(() => {
    if (kind === 'joiners-leavers') return;
    let cancelled = false;
    api
      .get<{ items: NamedItem[] }>('/v1/work-locations')
      .then((response) => {
        if (!cancelled) setLocations(response.items ?? []);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [kind]);

  const query = useMemo(() => {
    const params = new URLSearchParams();
    for (const key of FILTER_KEYS[kind]) {
      const value = filters[key as keyof FilterState];
      if (value) params.set(key, value);
    }
    return params.toString();
  }, [kind, filters]);

  const periodMissing = kind === 'joiners-leavers' && (!filters.from || !filters.to);

  // Auto-fetch: the report on screen always matches the filters on screen.
  useEffect(() => {
    if (periodMissing) {
      setLoading(false);
      setBody(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .get<ReportBody>(`/v1/reports/${kind}${query ? `?${query}` : ''}`)
      .then((response) => {
        if (!cancelled) setBody(response);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setBody(null);
        setError(errorText(cause, 'The report could not be loaded'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [kind, query, periodMissing]);

  // ── saved views ────────────────────────────────────────────────────

  const loadViews = useCallback(async () => {
    try {
      const response = await api.get<{ items: SavedView[]; total: number }>(
        `/v1/reports/saved-views?report=${kind}`,
      );
      setViews(response.items ?? []);
    } catch (cause) {
      setViewError(errorText(cause, 'Saved views could not be loaded'));
    }
  }, [kind]);

  useEffect(() => {
    void loadViews();
  }, [loadViews]);

  const applyView = useCallback(
    (viewId: string) => {
      setSelectedViewId(viewId);
      const view = views.find((candidate) => candidate.id === viewId);
      if (!view) return;
      setFilters((current) => ({
        ...EMPTY_FILTERS,
        // A saved view may leave the required period out (the API stores saved
        // filters as partial); keep the period the fields are showing.
        from: current.from,
        to: current.to,
        ...viewFilterEntries(view.filters),
      }));
    },
    [views],
  );

  const saveView = useCallback(async () => {
    const name = viewName.trim();
    if (!name) return;
    setSavingView(true);
    setViewError(null);
    try {
      const created = await api.post<SavedView>('/v1/reports/saved-views', {
        report: kind,
        name,
        filters: filtersPayload(kind, filters),
      });
      setViewName('');
      await loadViews();
      setSelectedViewId(created.id);
    } catch (cause) {
      // A 403 here means the caller cannot write saved views: say so, never
      // pretend the view was saved.
      setViewError(errorText(cause, 'The saved view could not be saved'));
    } finally {
      setSavingView(false);
    }
  }, [kind, filters, viewName, loadViews]);

  const deleteView = useCallback(async () => {
    if (!selectedViewId) return;
    setDeletingView(true);
    setViewError(null);
    try {
      await api.del(`/v1/reports/saved-views/${selectedViewId}`);
      setSelectedViewId('');
      await loadViews();
    } catch (cause) {
      setViewError(errorText(cause, 'The saved view could not be deleted'));
    } finally {
      setDeletingView(false);
    }
  }, [selectedViewId, loadViews]);

  // ── downloads ─────────────────────────────────────────────────────

  const download = useCallback(
    async (format: DownloadFormat) => {
      if (periodMissing) {
        setError('Choose a from and to date before downloading this report.');
        return;
      }
      setDownloading(format);
      setError(null);
      try {
        const params = new URLSearchParams(filtersPayload(kind, filters));
        params.set('format', format);
        const file = await api.download(`/v1/reports/${kind}?${params.toString()}`);
        const url = URL.createObjectURL(file.blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = file.filename || `${kind}.${format}`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      } catch (cause) {
        setError(errorText(cause, 'The download failed'));
      } finally {
        setDownloading(null);
      }
    },
    [kind, filters, periodMissing],
  );

  // ── options ───────────────────────────────────────────────────────

  const locationOptions = [
    { value: '', label: 'All locations' },
    ...locations.map((location) => ({ value: location.id, label: location.name })),
  ];

  return (
    <div className="space-y-4">
      <PageHeader
        title={meta.title}
        subtitle={meta.subtitle}
        actions={
          <div className="flex flex-wrap gap-2">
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
      {viewError && <ErrorBanner message={viewError} />}

      <Card title="Filters" subtitle="The report refreshes as soon as a filter changes.">
        <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-2 lg:grid-cols-3">
          {kind === 'employee-master' && (
            <>
              <Select
                label="Status"
                value={filters.status}
                onChange={(event) => setFilter('status', event.target.value)}
                options={[
                  { value: '', label: 'All statuses' },
                  { value: 'DRAFT', label: 'Draft' },
                  { value: 'ACTIVE', label: 'Active' },
                  { value: 'NOTICE', label: 'Notice' },
                  { value: 'EXITED', label: 'Exited' },
                ]}
              />
              <Select
                label="Location"
                value={filters.locationId}
                onChange={(event) => setFilter('locationId', event.target.value)}
                options={locationOptions}
              />
              <Select
                label="Employment type"
                value={filters.employmentType}
                onChange={(event) => setFilter('employmentType', event.target.value)}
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
              <Field
                label="Joined from"
                type="date"
                value={filters.joinedFrom}
                onChange={(event) => setFilter('joinedFrom', event.target.value)}
              />
              <Field
                label="Joined to"
                type="date"
                value={filters.joinedTo}
                onChange={(event) => setFilter('joinedTo', event.target.value)}
              />
            </>
          )}

          {(kind === 'headcount' || kind === 'leave-balances') && (
            <Select
              label="Location"
              value={filters.locationId}
              onChange={(event) => setFilter('locationId', event.target.value)}
              options={locationOptions}
            />
          )}

          {kind === 'joiners-leavers' && (
            <>
              <Field
                label="From"
                type="date"
                value={filters.from}
                onChange={(event) => setFilter('from', event.target.value)}
              />
              <Field
                label="To"
                type="date"
                value={filters.to}
                onChange={(event) => setFilter('to', event.target.value)}
              />
              <Select
                label="Kind"
                value={filters.kind}
                onChange={(event) => setFilter('kind', event.target.value)}
                options={[
                  { value: 'both', label: 'Both joiners and leavers' },
                  { value: 'joiners', label: 'Joiners only' },
                  { value: 'leavers', label: 'Leavers only' },
                ]}
              />
            </>
          )}
        </div>
      </Card>

      <Card
        title="Saved views"
        subtitle="Store the filters on screen under a name, and apply them later. Views are shared by the company."
      >
        <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-2 lg:grid-cols-3">
          <Select
            label="Saved view"
            value={selectedViewId}
            onChange={(event) => applyView(event.target.value)}
            options={[
              { value: '', label: 'Choose a saved view' },
              ...views.map((view) => ({ value: view.id, label: view.name })),
            ]}
          />
          <Field
            label="Save current filters as"
            value={viewName}
            onChange={(event) => setViewName(event.target.value)}
            placeholder="e.g. Active regulars in Pune"
          />
          <div className="mb-3 flex flex-wrap items-start gap-2">
            <Button
              variant="secondary"
              size="sm"
              loading={savingView}
              disabled={viewName.trim() === ''}
              onClick={() => void saveView()}
            >
              Save view
            </Button>
            {selectedViewId && (
              <Button variant="danger" size="sm" loading={deletingView} onClick={() => void deleteView()}>
                Delete selected saved view
              </Button>
            )}
          </div>
        </div>
      </Card>

      {loading ? (
        <Skeleton className="h-48 w-full" />
      ) : body ? (
        <ReportResult body={body} />
      ) : periodMissing ? (
        <EmptyState
          title="Choose a period"
          description="Pick a from and to date: the joiners and leavers report always covers a period."
        />
      ) : null}
    </div>
  );
}
