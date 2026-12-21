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

export default function EmployeesPage() {
  const router = useRouter();
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search, 300);
  const [status, setStatus] = useState('');
  const [locationId, setLocationId] = useState('');
  const [page, setPage] = useState(1);
  const [reloadTick, setReloadTick] = useState(0);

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

  const locationName = (id: string) => locations.find((l) => l.id === id)?.name;
  const hasFilters = Boolean(search.trim() || status || locationId);

  const clearFilters = () => {
    setSearch('');
    setStatus('');
    setLocationId('');
  };

  const items = data?.items ?? [];

  return (
    <div className="space-y-4">
      <PageHeader
        title="Employees"
        subtitle={data ? `${data.total} employee${data.total === 1 ? '' : 's'}` : 'Employee master'}
        actions={
          <div className="flex items-center gap-2">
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

      <Card>
        <Table>
          <THead>
            <tr>
              <th>Code</th>
              <th>Name</th>
              <th className="hidden md:table-cell">Joining</th>
              <th className="hidden lg:table-cell">Location</th>
              <th>Status</th>
              <th className="text-right">Annual CTC</th>
            </tr>
          </THead>
          <TBody>
            {loading &&
              Array.from({ length: 5 }).map((_, index) => (
                <tr key={`skeleton-${index}`}>
                  <td><Skeleton className="h-3 w-16" /></td>
                  <td><Skeleton className="h-3 w-32" /></td>
                  <td className="hidden md:table-cell"><Skeleton className="h-3 w-20" /></td>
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
                    <td className="mono text-xs">
                      <Link
                        href={`/employees/${employee.id}`}
                        onClick={(event) => event.stopPropagation()}
                        className="font-medium text-[var(--accent)] hover:underline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                      >
                        {employee.employeeCode}
                      </Link>
                    </td>
                    <td className="font-medium">{employee.fullName}</td>
                    <td className="hidden md:table-cell">{formatDate(employee.dateOfJoining)}</td>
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
