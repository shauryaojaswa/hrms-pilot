'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Skeleton } from '@/components/ui/Skeleton';
import { Table, TBody, THead } from '@/components/ui/Table';
import { useApi } from '@/hooks/useApi';
import { formatDate, rupees } from '@/lib/format';
import { EmployeeTabs } from '../../_components/EmployeeTabs';
import { SalaryVersionForm } from '../../_components/SalaryVersionForm';
import type { Employee, SalaryVersion } from '../../_components/types';
import { PageHeader } from '../../_components/ui';

export default function SalaryPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? '';
  const employee = useApi<Employee>(id ? `/v1/employees/${id}` : null);
  const versions = useApi<{ items: SalaryVersion[] }>(
    id ? `/v1/employees/${id}/salary-versions` : null,
  );
  const [items, setItems] = useState<SalaryVersion[]>([]);

  useEffect(() => {
    if (versions.data) setItems(versions.data.items ?? []);
  }, [versions.data]);

  useEffect(() => {
    setItems([]);
  }, [id]);

  const name = employee.data?.fullName ?? 'Employee';

  return (
    <div className="space-y-4">
      <PageHeader
        title="Salary versions"
        subtitle={
          employee.data
            ? `${employee.data.fullName} · ${employee.data.employeeCode}`
            : 'CTC, components and validity'
        }
        breadcrumbs={[
          { label: 'Employees', href: '/employees' },
          { label: name, href: `/employees/${id}` },
          { label: 'Salary' },
        ]}
      />
      {id ? <EmployeeTabs employeeId={id} /> : null}

      {employee.error && <ErrorBanner message={employee.error} onRetry={employee.refetch} />}

      <Card title="Recorded versions" subtitle="Newest first; only one version is open at a time">
        {versions.loading && items.length === 0 && (
          <div className="space-y-2">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-5/6" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        )}
        {versions.error && <ErrorBanner message={versions.error} onRetry={versions.refetch} />}
        {!versions.loading && !versions.error && items.length === 0 && (
          <EmptyState
            title="No salary versions"
            description="Add the first version below; payroll needs it to compute this employee."
          />
        )}
        {items.length > 0 && (
          <Table>
            <THead>
              <tr>
                <th>Valid from</th>
                <th>Valid to</th>
                <th className="text-right">CTC</th>
                <th className="hidden md:table-cell text-right">Components</th>
                <th className="hidden lg:table-cell">Recorded</th>
              </tr>
            </THead>
            <TBody>
              {items.map((version) => (
                <tr key={version.id}>
                  <td>{formatDate(version.validFrom)}</td>
                  <td>{version.validTo ? formatDate(version.validTo) : <span className="badge">Open</span>}</td>
                  <td className="text-right mono">{rupees(version.ctcPaise)}</td>
                  <td className="hidden md:table-cell text-right mono">
                    {version.components?.components?.length ?? '—'}
                  </td>
                  <td className="hidden lg:table-cell text-[var(--muted)]">
                    {version.recordedAt ? formatDate(version.recordedAt) : '—'}
                  </td>
                </tr>
              ))}
            </TBody>
          </Table>
        )}
      </Card>

      <SalaryVersionForm
        employeeId={id}
        onCreated={(created) => {
          setItems((prev) => [created, ...prev.filter((x) => x.id !== created.id)]);
          versions.refetch();
        }}
      />
    </div>
  );
}
