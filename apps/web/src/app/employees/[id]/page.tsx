'use client';

import { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Skeleton } from '@/components/ui/Skeleton';
import { useApi } from '@/hooks/useApi';
import { formatDate } from '@/lib/format';
import { BankAccounts } from '../_components/BankAccounts';
import { EmployeeForm } from '../_components/EmployeeForm';
import { useReferenceData } from '../_components/reference';
import type { Employee, StatutoryFlags } from '../_components/types';
import { KeyValue, PageHeader, StatusBadge } from '../_components/ui';
import { titleCase } from '../_components/options';

function flagRows(flags: StatutoryFlags): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = [];
  const yesNo = (value: boolean | undefined) =>
    value === undefined ? null : value ? 'Yes' : 'No';

  const add = (label: string, value: string | null | undefined) => {
    if (value !== null && value !== undefined && value !== '') rows.push({ label, value });
  };

  add('PF', yesNo(flags.pf));
  add('PF EPS', yesNo(flags.pfEps));
  add('PF wage basis', flags.pfWageBasis ? titleCase(flags.pfWageBasis) : undefined);
  add('VPF rate', flags.pfVpfRate);
  add('ESI', yesNo(flags.esi));
  add('PT exempt', yesNo(flags.ptExempt));
  add('PT exemption reason', flags.ptExemptReason);
  add('LWF exempt', yesNo(flags.lwfExempt));
  add('LWF supervisory', yesNo(flags.lwfSupervisory));
  add('Gratuity eligible', yesNo(flags.gratuityEligible));
  add('Years of service', flags.yearsOfService);
  add('Bonus days worked', flags.bonusDaysWorkedInYear?.toString());
  return rows;
}

export default function EmployeeDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const id = params?.id ?? '';
  const employee = useApi<Employee>(id ? `/v1/employees/${id}` : null);
  const references = useReferenceData();
  const [editing, setEditing] = useState(false);
  const [override, setOverride] = useState<Employee | null>(null);

  // The dynamic route can reuse this component for another employee.
  useEffect(() => {
    setOverride(null);
    setEditing(false);
  }, [id]);

  const current = override ?? employee.data;
  const flags = flagRows(current?.statutoryFlags ?? {});
  const locationName = references.locations.find((l) => l.id === current?.locationId)?.name;
  const departmentName = references.departments.find((d) => d.id === current?.departmentId)?.name;
  const designationName = references.designations.find((d) => d.id === current?.designationId)?.name;

  return (
    <div className="space-y-4">
      <PageHeader
        title={current?.fullName ?? 'Employee'}
        subtitle={
          current
            ? `${current.employeeCode} · joined ${formatDate(current.dateOfJoining)}`
            : 'Employee details'
        }
        backHref="/employees"
        backLabel="Employees"
        actions={
          current ? (
            <>
              <Button size="sm" variant="secondary" onClick={() => setEditing((value) => !value)}>
                {editing ? 'Close editor' : 'Edit'}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => router.push(`/employees/${id}/salary`)}>
                Salary
              </Button>
              <Button size="sm" variant="secondary" onClick={() => router.push(`/employees/${id}/tds`)}>
                TDS
              </Button>
              <Button size="sm" variant="secondary" onClick={() => router.push(`/employees/${id}/documents`)}>
                Documents
              </Button>
            </>
          ) : null
        }
      />

      {employee.loading && !current && (
        <Card>
          <div className="space-y-3">
            <Skeleton className="h-5 w-1/3" />
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-24 w-full" />
          </div>
        </Card>
      )}

      {employee.error && (
        <ErrorBanner message={employee.error} onRetry={employee.refetch} />
      )}

      {current && (
        <>
          <Card title="Profile" subtitle="Employee master data">
            <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <KeyValue label="Employee code">
                <span className="mono">{current.employeeCode}</span>
              </KeyValue>
              <KeyValue label="Status">
                <StatusBadge status={current.status} />
              </KeyValue>
              <KeyValue label="Gender">{titleCase(current.gender)}</KeyValue>
              <KeyValue label="Date of birth">{formatDate(current.dateOfBirth)}</KeyValue>
              <KeyValue label="Date of joining">{formatDate(current.dateOfJoining)}</KeyValue>
              <KeyValue label="Date of exit">
                {current.dateOfExit ? formatDate(current.dateOfExit) : '—'}
              </KeyValue>
              <KeyValue label="Location">{locationName ?? current.locationId}</KeyValue>
              <KeyValue label="Department">{departmentName ?? current.departmentId ?? '—'}</KeyValue>
              <KeyValue label="Designation">{designationName ?? current.designationId ?? '—'}</KeyValue>
            </dl>
          </Card>

          <Card title="Statutory flags" subtitle="Used by PF, ESI, PT, LWF, gratuity and bonus">
            {flags.length === 0 ? (
              <p className="text-sm text-[var(--muted)]">No statutory flags recorded.</p>
            ) : (
              <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {flags.map((row) => (
                  <KeyValue key={row.label} label={row.label}>
                    {row.value}
                  </KeyValue>
                ))}
              </dl>
            )}
          </Card>

          <Card>
            <BankAccounts
              employeeId={current.id}
              accounts={current.bankAccounts ?? []}
              onChanged={() => {
                setOverride(null);
                employee.refetch();
              }}
            />
          </Card>

          {editing && (
            <EmployeeForm
              key={current.id}
              mode="edit"
              employeeId={current.id}
              initial={current}
              locations={references.locations}
              departments={references.departments}
              designations={references.designations}
              referenceError={references.error}
              onSaved={(saved) => {
                setOverride(saved);
                setEditing(false);
                employee.refetch();
              }}
              onCancel={() => setEditing(false)}
            />
          )}
        </>
      )}
    </div>
  );
}
