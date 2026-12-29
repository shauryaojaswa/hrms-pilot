'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { FilterBar, SearchInput } from '@/components/ui/FilterBar';
import { Select } from '@/components/ui/Select';
import { Skeleton } from '@/components/ui/Skeleton';
import { Table, TBody, THead } from '@/components/ui/Table';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { api } from '@/lib/api';
import { formatDate, rupeesWhole } from '@/lib/format';
import { errorMessage } from './_components/errors';
import { STATUS_OPTIONS } from './_components/options';
import type {
  Employee,
  ListResponse,
  SalaryVersion,
  WorkLocation,
} from './_components/types';
import { PageHeader } from '@/components/ui/PageHeader';
import { Pagination } from '@/components/ui/Pagination';
import { StatusBadge } from '@/components/ui/StatusBadge';

const PAGE_SIZE = 20;
const DENSITY_KEY = 'hrms:employees:density';

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0] + parts[parts.length - 1]![0]).toUpperCase();
}

function Avatar({ name }: { name: string }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--info-bg)] text-[11px] font-semibold text-[var(--info-text)]"
    >
      {initials(name)}
    </span>
  );
}

type Density = 'comfortable' | 'compact';

function readDensity(): Density {
  if (typeof window === 'undefined') return 'comfortable';
  return window.localStorage.getItem(DENSITY_KEY) === 'compact' ? 'compact' : 'comfortable';
}

export default function EmployeesPage() {
  const router = useRouter();
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search, 300);
  const [status, setStatus] = useState('');
  const [locationId, setLocationId] = useState('');
  const [page, setPage] = useState(1);
  const [reloadTick, setReloadTick] = useState(0);
  const [density, setDensity] = useState<Density>('comfortable');

  // Employee login invites (bulk mint one-time codes).
  const [inviteCodesText, setInviteCodesText] = useState('');
  const [inviteExpiry, setInviteExpiry] = useState(168);
  const [inviteSendEmail, setInviteSendEmail] = useState(false);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [issuedInvites, setIssuedInvites] = useState<
    Array<{ employeeCode: string; code: string; expiresAt: string; emailStatus: string }>
  >([]);
  const [inviteFailures, setInviteFailures] = useState<
    Array<{ employeeCode: string; message: string }>
  >([]);
  const [inviteFillCapped, setInviteFillCapped] = useState(false);

  const [data, setData] = useState<ListResponse<Employee> | null>(null);
  const [draftCount, setDraftCount] = useState<number | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [clearListBusy, setClearListBusy] = useState(false);
  const [bulkNote, setBulkNote] = useState<string | null>(null);
  const [bulkFailed, setBulkFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [locations, setLocations] = useState<WorkLocation[]>([]);

  // CTC is not on the Employee shape, so it comes from each row's latest
  // salary version. Cached per employee id to avoid refetching on re-render.
  const [ctcById, setCtcById] = useState<Record<string, string | null>>({});
  const requestedCtc = useRef<Set<string>>(new Set());
  const inflightCtc = useRef<Set<string>>(new Set());

  useEffect(() => {
    setDensity(readDensity());
  }, []);

  useEffect(() => {
    api
      .get<{ items: WorkLocation[] }>('/v1/work-locations')
      .then((res) => setLocations(res.items ?? []))
      .catch(() => setLocations([]));
  }, []);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, status, locationId]);

  useEffect(() => {
    let active = true;
    api
      .get<ListResponse<Employee>>('/v1/employees?status=DRAFT&page=1&pageSize=1')
      .then((res) => { if (active) setDraftCount(res.total ?? 0); })
      .catch(() => { if (active) setDraftCount(null); });
    return () => { active = false; };
  }, [reloadTick]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const params = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
    if (debouncedSearch.trim()) params.set('search', debouncedSearch.trim());
    if (status) params.set('status', status);
    if (locationId) params.set('locationId', locationId);

    api
      .get<ListResponse<Employee>>(`/v1/employees?${params.toString()}`)
      .then((res) => {
        if (cancelled) return;
        setData(res);
        // The list response carries the current CTC, so a page of employees is
        // one request — not one request per row.
        const seeded: Record<string, string | null> = {};
        for (const employee of res.items ?? []) {
          if (employee.ctcPaise !== undefined) seeded[employee.id] = employee.ctcPaise;
        }
        if (Object.keys(seeded).length > 0) {
          setCtcById((prev) => ({ ...seeded, ...prev }));
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err, 'Could not load employees.'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [debouncedSearch, status, locationId, page, reloadTick]);

  useEffect(() => {
    if (!data) return;
    // Only rows whose CTC the API did not supply need a lookup of their own.
    const ids = data.items
      .filter((employee) => employee.ctcPaise === undefined)
      .map((employee) => employee.id)
      .filter((id) => !requestedCtc.current.has(id) && !inflightCtc.current.has(id));
    if (ids.length === 0) return;
    for (const id of ids) inflightCtc.current.add(id);

    const queue = [...ids];
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        try {
          const res = await api.get<{ items: SalaryVersion[] }>(
            `/v1/employees/${id}/salary-versions`,
          );
          const latest = res.items?.[0];
          requestedCtc.current.add(id);
          setCtcById((prev) => ({ ...prev, [id]: latest?.ctcPaise ?? null }));
        } catch {
          requestedCtc.current.add(id);
          setCtcById((prev) => ({ ...prev, [id]: null }));
        } finally {
          inflightCtc.current.delete(id);
        }
      }
    };
    // Keep the extra lookups light: at most 4 in flight.
    void Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
  }, [data]);

  const locationName = (id: string | null | undefined) => locations.find((l) => l.id === id)?.name;
  const hasFilters = Boolean(search.trim() || status || locationId);

  const clearFilters = () => {
    setSearch('');
    setStatus('');
    setLocationId('');
  };

  const toggleDensity = () => {
    setDensity((current) => {
      const next = current === 'comfortable' ? 'compact' : 'comfortable';
      try {
        window.localStorage.setItem(DENSITY_KEY, next);
      } catch {
        // ignore storage failures
      }
      return next;
    });
  };

  const issueLoginInvites = async () => {
    const codes = Array.from(
      new Set(
        inviteCodesText
          // Newlines (LF or CRLF) and commas separate codes; never letters like 'n'.
          .split(/[\r\n,]+/)
          .map((part) => part.trim())
          .filter(Boolean),
      ),
    );
    // Deduplicate exact codes while preserving first-seen order.
    if (codes.length === 0) {
      setInviteError('Enter at least one employee code.');
      return;
    }
    if (codes.length > 200) {
      setInviteError('One batch is limited to 200 invites; issue the next batch after this one.');
      return;
    }
    setInviteBusy(true);
    setInviteError(null);
    setIssuedInvites([]);
    setInviteFailures([]);
    const issued: Array<{ employeeCode: string; code: string; expiresAt: string; emailStatus: string }> = [];
    const failures: Array<{ employeeCode: string; message: string }> = [];
    try {
      for (const code of codes) {
        let employee: { id: string; employeeCode: string } | undefined;
        try {
          const res = await api.get<{ items?: Array<{ id: string; employeeCode: string }> }>(
            `/v1/employees?search=${encodeURIComponent(code)}&pageSize=100`,
          );
          employee = (res.items ?? []).find((e) => e.employeeCode === code);
        } catch (e) {
          failures.push({ employeeCode: code, message: e instanceof Error ? e.message : 'Could not look up employee' });
          continue;
        }
        if (!employee) {
          failures.push({ employeeCode: code, message: 'No employee with this exact code in this company' });
          continue;
        }
        try {
          const res = await api.post<{
            invite?: { expiresAt?: string };
            code: string;
            emailDelivery?: { status?: string };
          }>(`/v1/employees/${employee.id}/invites`, {
            expiresInHours: inviteExpiry,
            ...(inviteSendEmail ? { sendEmail: true } : {}),
          });
          issued.push({
            employeeCode: code,
            code: res.code,
            expiresAt: res.invite?.expiresAt ?? '',
            emailStatus: res.emailDelivery?.status ?? 'NOT_REQUESTED',
          });
        } catch (e) {
          failures.push({
            employeeCode: code,
            message: e instanceof Error ? e.message : 'Invite could not be issued',
          });
        }
      }
    } finally {
      setIssuedInvites(issued);
      setInviteFailures(failures);
      setInviteBusy(false);
    }
  };

  const fillInviteCodesFromPage = () => {
    const list = (data?.items ?? []).slice(0, 200).map((e) => e.employeeCode);
    setInviteCodesText(list.join('\n'));
    setInviteFillCapped(items.length > 200);
  };

  const downloadInvitesCsv = () => {
    const escapeCell = (value: string): string => {
      let v = value;
      if (/^[=+\-@]/.test(v)) v = "'" + v;
      if (/[",\\n]/.test(v)) v = '"' + v.replace(/"/g, '""') + '"';
      return v;
    };
    const header = 'Employee code,Invite code,Expires at';
    const rows = issuedInvites.map((r) =>
      [r.employeeCode, r.code, r.expiresAt].map(escapeCell).join(','),
    );
    const csv = [header, ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'employee-login-invites.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const items = data?.items ?? [];

  const activateAllDrafts = async () => {
    if (draftCount === null || draftCount === 0 || bulkBusy) return;
    if (typeof window !== 'undefined' && !window.confirm(`Activate ${draftCount} DRAFT employees that have a joining date and work location? Rows missing either will stay DRAFT.`)) return;
    setBulkBusy(true);
    setBulkNote(null);
    setBulkFailed(false);
    try {
      const res = await api.post<{ activated: number; skippedCount: number }>('/v1/employees/bulk-status', { allDraft: true });
      setBulkNote(`Activated ${res.activated} employee(s). ${res.skippedCount} stayed DRAFT (missing joining date or work location).`);
      setReloadTick((t) => t + 1);
    } catch (err) {
      setBulkFailed(true);
      setBulkNote(errorMessage(err, 'Could not activate DRAFT employees.'));
    } finally {
      setBulkBusy(false);
    }
  };

  const clearAllEmployees = async () => {
    if (clearListBusy) return;
    if (!window.confirm('Delete the CURRENT employees list for this company? Employees not linked to payroll/other records are permanently deleted; protected ones are marked EXITED.')) return;
    if (window.prompt('Type DELETE (capitals) to confirm deleting all current employees in this company:') !== 'DELETE') return;
    setClearListBusy(true);
    setBulkNote(null);
    setBulkFailed(false);
    try {
      const out = await api.post<{
        requested: number;
        deleted: number;
        markedExited: number;
        alreadyGone: number;
        remainingNonExited: number;
      }>('/v1/employee-imports/master-xlsx/clear-list', { confirmText: 'DELETE' });
      setPage(1);
      setStatus('');
      setSearch('');
      setLocationId('');
      setBulkFailed(out.remainingNonExited > 0);
      setBulkNote(
        `Cleared current employee list: ${out.deleted} permanently deleted, ${out.markedExited} marked EXITED (protected by linked records). Remaining active/draft: ${out.remainingNonExited}. You can now import the correct client list.`,
      );
      setReloadTick((t) => t + 1);
    } catch (err) {
      setBulkFailed(true);
      setBulkNote(errorMessage(err, 'Could not delete current employees list.'));
    } finally {
      setClearListBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Employees"
        subtitle={data ? `${data.total} employee${data.total === 1 ? '' : 's'}` : 'Employee master'}
        actions={
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              onClick={() => void activateAllDrafts()}
              loading={bulkBusy}
              disabled={draftCount === null || draftCount === 0}
            >
              Activate DRAFT{draftCount !== null ? ` (${draftCount})` : ''}
            </Button>
            <Button
              variant="danger"
              onClick={() => void clearAllEmployees()}
              loading={clearListBusy}
            >
              Clear current list
            </Button>
            <Button
              variant="secondary"
              onClick={toggleDensity}
              aria-pressed={density === 'compact'}
              title={density === 'compact' ? 'Switch to comfortable density' : 'Switch to compact density'}
            >
              {density === 'compact' ? 'Comfortable view' : 'Compact view'}
            </Button>
            <Button variant="secondary" onClick={() => router.push('/employees/import')}>
              Import
            </Button>
            <Button onClick={() => router.push('/employees/new')}>Add employee</Button>
          </div>
        }
      />
      {bulkNote ? (
        <p role={bulkFailed ? 'alert' : 'status'} className={bulkFailed ? 'text-sm font-medium text-red-600' : 'text-sm text-[var(--muted)]'}>
          {bulkNote}
        </p>
      ) : null}

      <Card
        id="delete-current-employees-card"
        style={{ borderColor: 'var(--danger)' }}
      >
        <div className="mb-3">
          <p className="text-sm font-semibold text-[var(--text)]">Delete current employees list</p>
          <p className="mt-0.5 text-xs text-[var(--muted)]">
            Uploaded the wrong client list by mistake? Clear this company&apos;s employee master and import the right list.
          </p>
        </div>
        <div className="space-y-3">
          <p className="text-sm text-[var(--text)]">
            Employees not linked to payroll or other protected records are{' '}
            <strong>permanently deleted</strong> (along with their bank account rows). Employees
            protected by linked records (such as payroll statements) are{' '}
            <strong>marked EXITED</strong> with an exit date so they stay out of payroll. Only this
            company&apos;s employees are affected, and you must type{' '}
            <span className="mono font-semibold">DELETE</span> to confirm.
          </p>
          <div>
            <Button
              variant="danger"
              loading={clearListBusy}
              onClick={() => void clearAllEmployees()}
            >
              Delete all current employees
            </Button>
          </div>
        </div>
      </Card>

      <Card>
        <FilterBar
          columns={3}
          actions={
            <Button variant="secondary" onClick={clearFilters} disabled={!hasFilters}>
              Clear filters
            </Button>
          }
        >
          <SearchInput
            id="search"
            label="Search"
            value={search}
            onChange={setSearch}
            placeholder="Code or name"
          />
          <Select
            id="statusFilter"
            label="Status"
            options={[{ value: '', label: 'All statuses' }, ...STATUS_OPTIONS.map((o) => ({ ...o }))]}
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          />
          <Select
            id="locationFilter"
            label="Location"
            options={[
              { value: '', label: 'All locations' },
              ...locations.map((l) => ({ value: l.id, label: l.name })),
            ]}
            value={locationId}
            onChange={(e) => setLocationId(e.target.value)}
          />
        </FilterBar>
      </Card>

      {error && (
        <ErrorBanner message={error} onRetry={() => setReloadTick((tick) => tick + 1)} />
      )}

      <Card className="md:hidden">
        {loading ? (
          <div className="space-y-3">
            {Array.from({ length: 4 }).map((_, index) => (
              <div key={`mobile-skeleton-${index}`} className="rounded-lg border border-[var(--border)] p-3">
                <Skeleton className="h-4 w-40" />
                <Skeleton className="mt-2 h-3 w-24" />
              </div>
            ))}
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            title={hasFilters ? 'No employees match' : 'No employees yet'}
            description={
              hasFilters
                ? 'Try a different search or clear the filters.'
                : 'Add the first employee to start payroll.'
            }
            action={
              hasFilters ? (
                <Button variant="secondary" size="sm" onClick={clearFilters}>
                  Clear filters
                </Button>
              ) : (
                <Button size="sm" onClick={() => router.push('/employees/new')}>
                  Add employee
                </Button>
              )
            }
          />
        ) : (
          <ul className="space-y-3">
            {items.map((employee) => {
              const ctc = ctcById[employee.id];
              return (
                <li key={employee.id}>
                  <button
                    type="button"
                    className="w-full rounded-lg border border-[var(--border)] p-3 text-left hover:bg-[var(--background)] focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                    onClick={() => router.push(`/employees/${employee.id}`)}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <Avatar name={employee.fullName} />
                        <div className="min-w-0">
                          <div className="truncate font-medium">{employee.fullName}</div>
                          <div className="mono text-xs text-[var(--muted)]">{employee.employeeCode}</div>
                        </div>
                      </div>
                      <StatusBadge status={employee.status} />
                    </div>
                    <dl className="mt-3 grid grid-cols-2 gap-2 text-xs">
                      <div>
                        <dt className="text-[var(--muted)]">Joined</dt>
                        <dd>{formatDate(employee.dateOfJoining)}</dd>
                      </div>
                      <div>
                        <dt className="text-[var(--muted)]">Annual CTC</dt>
                        <dd className="mono">
                          {ctc === undefined ? 'Loading…' : ctc === null ? '—' : rupeesWhole(ctc)}
                        </dd>
                      </div>
                      <div className="col-span-2">
                        <dt className="text-[var(--muted)]">Location</dt>
                        <dd>{locationName(employee.locationId) ?? '—'}</dd>
                      </div>
                    </dl>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <Card className="hidden md:block">
        <Table density={density}>
          <THead>
            <tr>
              <th>Employee</th>
              <th>Code</th>
              <th className="hidden lg:table-cell">Joining</th>
              <th className="hidden lg:table-cell">Location</th>
              <th>Status</th>
              <th className="text-right">Annual CTC</th>
            </tr>
          </THead>
          <TBody>
            {loading &&
              Array.from({ length: 5 }).map((_, index) => (
                <tr key={`skeleton-${index}`}>
                  <td><Skeleton className="h-4 w-40" /></td>
                  <td><Skeleton className="h-3 w-16" /></td>
                  <td className="hidden lg:table-cell"><Skeleton className="h-3 w-20" /></td>
                  <td className="hidden lg:table-cell"><Skeleton className="h-3 w-24" /></td>
                  <td><Skeleton className="h-5 w-16" /></td>
                  <td><Skeleton className="ml-auto h-3 w-20" /></td>
                </tr>
              ))}

            {!loading && items.length === 0 && (
              <tr>
                <td colSpan={6}>
                  <EmptyState
                    title={hasFilters ? 'No employees match' : 'No employees yet'}
                    description={
                      hasFilters
                        ? 'Try a different search or clear the filters.'
                        : 'Add the first employee to start payroll.'
                    }
                    action={
                      hasFilters ? (
                        <Button variant="secondary" size="sm" onClick={clearFilters}>
                          Clear filters
                        </Button>
                      ) : (
                        <Button size="sm" onClick={() => router.push('/employees/new')}>
                          Add employee
                        </Button>
                      )
                    }
                  />
                </td>
              </tr>
            )}

            {!loading &&
              items.map((employee) => {
                const ctc = ctcById[employee.id];
                return (
                  <tr
                    key={employee.id}
                    className="cursor-pointer hover:bg-[var(--background)]"
                    onClick={() => router.push(`/employees/${employee.id}`)}
                  >
                    <td>
                      <div className="flex items-center gap-3">
                        <Avatar name={employee.fullName} />
                        <Link
                          href={`/employees/${employee.id}`}
                          onClick={(event) => event.stopPropagation()}
                          className="font-medium text-[var(--accent)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                        >
                          {employee.fullName}
                        </Link>
                      </div>
                    </td>
                    <td className="mono text-xs">{employee.employeeCode}</td>
                    <td className="hidden lg:table-cell">{formatDate(employee.dateOfJoining)}</td>
                    <td className="hidden lg:table-cell">{locationName(employee.locationId) ?? '—'}</td>
                    <td><StatusBadge status={employee.status} /></td>
                    <td className="text-right mono">
                      {ctc === undefined ? (
                        <Skeleton className="ml-auto h-3 w-20" />
                      ) : ctc === null ? (
                        <span className="text-[var(--muted)]">—</span>
                      ) : (
                        rupeesWhole(ctc)
                      )}
                    </td>
                  </tr>
                );
              })}
          </TBody>
        </Table>
      </Card>

      {data && (
        <Pagination
          page={data.page ?? page}
          pageSize={data.pageSize ?? PAGE_SIZE}
          total={data.total}
          onPage={setPage}
        />
      )}

      <Card title="Employee login invites">
        <p className="mb-3 text-sm text-[var(--muted)]">
          Operators can mint one-time login invite codes for a list of employee codes, and add more
          later at any time (incremental onboarding). Each employee needs an email address on file
          for a login invite.
        </p>
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <Link
            href="/documents/bulk-upload"
            className="inline-flex items-center rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2 text-sm font-medium text-[var(--accent)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
          >
            Upload employee documents (bulk)
          </Link>
          <p className="text-xs text-[var(--muted)]">
            Upload scans to each employee&apos;s document folder (here or from an employee&apos;s Documents
            tab). Uploads are not linked to Aadhaar numbers automatically and are never marked
            verified just because a scan was uploaded.
          </p>
        </div>

        <div className="mb-3">
          <label htmlFor="invite-codes" className="label">
            Employee codes for invites
          </label>
          <textarea
            id="invite-codes"
            aria-label="Employee codes for invites"
            className="input"
            rows={6}
            placeholder="One employee code per line, or comma separated"
            value={inviteCodesText}
            onChange={(e) => setInviteCodesText(e.target.value)}
          />
        </div>

        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" onClick={fillInviteCodesFromPage}>
            Fill codes from employees on page
          </Button>
          {inviteFillCapped && (
            <span className="text-xs text-[var(--muted)]">
              More than 200 employees on page; only the first 200 codes were filled.
            </span>
          )}
        </div>

        <div className="mb-3 flex flex-wrap items-end gap-4">
          <div>
            <label htmlFor="invite-expiry" className="label">
              Invite expiry hours
            </label>
            <input
              id="invite-expiry"
              aria-label="Invite expiry hours"
              type="number"
              min={1}
              max={720}
              className="input"
              value={inviteExpiry}
              onChange={(e) => setInviteExpiry(Number(e.target.value) || 168)}
            />
          </div>
          <label htmlFor="invite-send-email" className="flex cursor-pointer items-start gap-2 text-sm">
            <input
              id="invite-send-email"
              type="checkbox"
              className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
              checked={inviteSendEmail}
              onChange={(e) => setInviteSendEmail(e.target.checked)}
            />
            <span className="font-medium">Also email invite codes (only works if mail server is configured)</span>
          </label>
        </div>

        {inviteError && <ErrorBanner message={inviteError} />}

        <div className="mb-4">
          <Button loading={inviteBusy} onClick={() => void issueLoginInvites()} disabled={inviteBusy}>
            Issue login invites
          </Button>
        </div>

        {(issuedInvites.length > 0 || inviteFailures.length > 0) && (
          <section aria-label="Issued login invites" className="space-y-3">
            <p className="text-sm font-medium text-[var(--warning-text)]">
              Copy or download these codes now. They are shown once and cannot be retrieved later.
              Codes are never saved in browser storage.
            </p>
            <p>
              Issued: {issuedInvites.length} · Not issued: {inviteFailures.length}
            </p>
            {issuedInvites.length > 0 && (
              <Table>
                <THead>
                  <tr>
                    <th>Employee code</th>
                    <th>Invite code</th>
                    <th>Expires</th>
                    <th>Email status</th>
                  </tr>
                </THead>
                <TBody>
                  {issuedInvites.map((row) => (
                    <tr key={row.employeeCode + row.code}>
                      <td className="mono text-xs">{row.employeeCode}</td>
                      <td className="mono text-xs">{row.code}</td>
                      <td className="text-xs">{row.expiresAt}</td>
                      <td className="text-xs">
                        {row.emailStatus === 'NOT_REQUESTED' ? '—' : row.emailStatus}
                      </td>
                    </tr>
                  ))}
                </TBody>
              </Table>
            )}
            {inviteFailures.length > 0 && (
              <ul className="list-disc pl-5 text-sm">
                {inviteFailures.map((f, idx) => (
                  <li key={`${f.employeeCode}-${idx}`}>
                    {f.employeeCode}: {f.message}
                  </li>
                ))}
              </ul>
            )}
            <div>
              <Button
                variant="secondary"
                onClick={downloadInvitesCsv}
                disabled={issuedInvites.length === 0}
                disabledReason={
                  issuedInvites.length === 0 ? 'No issued invites to download.' : undefined
                }
              >
                Download invites CSV
              </Button>
            </div>
          </section>
        )}
      </Card>
    </div>
  );
}
