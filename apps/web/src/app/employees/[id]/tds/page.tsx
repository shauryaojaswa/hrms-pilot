'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Skeleton } from '@/components/ui/Skeleton';
import { useApi } from '@/hooks/useApi';
import { api, ApiError } from '@/lib/api';
import { EmployeeTabs } from '../../_components/EmployeeTabs';
import { errorMessage } from '../../_components/errors';
import { TdsForm } from '../../_components/TdsForm';
import type { Employee, TdsDeclaration } from '../../_components/types';
import { PageHeader } from '../../_components/ui';
import { EmployerForm16Card } from './_components/EmployerForm16Card';

/**
 * THE EMPLOYEE'S TDS PAGE - the employer's side.
 *
 * The declaration form the officer records or corrects, the certificate the
 * employer may issue and download, and a way to the company-wide desk where
 * the declaration window is opened and closed.
 */
export default function TdsPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';
  const employee = useApi<Employee>(id ? `/v1/employees/${id}` : null);

  const [declaration, setDeclaration] = useState<TdsDeclaration | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [tick, setTick] = useState(0);
  const financialYears = useMemo(() => financialYearOptions(), []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setMissing(false);

    api
      .get<TdsDeclaration>(`/v1/employees/${id}/tds-declaration`)
      .then((data) => {
        if (!cancelled) setDeclaration(data);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) {
          setDeclaration(null);
          setMissing(true);
        } else {
          setError(errorMessage(err, 'Could not load the TDS declaration.'));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [id, tick]);

  const name = employee.data?.fullName ?? 'Employee';

  return (
    <div className="space-y-4">
      <PageHeader
        title="TDS declaration"
        subtitle={
          employee.data
            ? `${employee.data.fullName} · ${employee.data.employeeCode}`
            : 'Tax regime, HRA and investment claims'
        }
        breadcrumbs={[
          { label: 'Employees', href: '/employees' },
          { label: name, href: `/employees/${id}` },
          { label: 'TDS' },
        ]}
      />
      {id ? <EmployeeTabs employeeId={id} /> : null}

      {employee.error && <ErrorBanner message={employee.error} onRetry={employee.refetch} />}

      {loading && (
        <div className="card space-y-3 p-5">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-2/3" />
        </div>
      )}

      {!loading && error && (
        <ErrorBanner message={error} onRetry={() => setTick((value) => value + 1)} />
      )}

      {!loading && !error && (
        <>
          {missing && (
            <p className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm text-[var(--muted)]">
              No declaration on file for this employee yet. The form starts blank.
            </p>
          )}
          <TdsForm
            key={`${id}-${tick}`}
            employeeId={id}
            initial={declaration}
            onSaved={(saved) => setDeclaration(saved)}
          />
          <EmployerForm16Card employeeId={id} financialYears={financialYears} />
          <p className="text-sm text-[var(--muted)]">
            The declaration window for the whole company - who has not declared, and which
            declarations are waiting for a decision - is on the{' '}
            <Link href="/employees/tds" className="font-medium text-[var(--text)] hover:underline">
              TDS desk
            </Link>
            .
          </p>
        </>
      )}
    </div>
  );
}

/**
 * The financial years the employer may act on: this one and the last.
 *
 * The Indian financial year runs from 1 April, so a year is chosen by its
 * April, never by its January.
 */
function financialYearOptions(): string[] {
  const now = new Date();
  const year = now.getMonth() + 1 >= 4 ? now.getFullYear() : now.getFullYear() - 1;
  const label = (start: number) => `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
  return [label(year), label(year - 1)];
}
