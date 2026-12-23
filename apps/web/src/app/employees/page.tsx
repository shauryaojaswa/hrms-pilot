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

  const [data, setData] = useState<ListResponse<Employee> | null>(null);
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

  const items = data?.items ?? [];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Employees"
        subtitle={data ? `${data.total} employee${data.total === 1 ? '' : 's'}` : 'Employee master'}
        actions={
          <div className="flex items-center gap-2">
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
    </div>
  );
}
