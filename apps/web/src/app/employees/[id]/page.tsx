'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Skeleton } from '@/components/ui/Skeleton';
import { useApi } from '@/hooks/useApi';
import { useToast } from '@/hooks/useToast';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { BankAccounts } from '../_components/BankAccounts';
import { EmployeeFieldsCard } from '../_components/EmployeeFieldsCard';
import { EmployeeForm } from '../_components/EmployeeForm';
import { EmployeeTabs } from '../_components/EmployeeTabs';
import { useFieldDefinitions } from '../_components/fields';
import { errorMessage } from '../_components/errors';
import { useReferenceData } from '../_components/reference';
import type { Employee, FieldDefinition, StatutoryFlags } from '../_components/types';
import { KeyValue, PageHeader, StatusBadge } from '../_components/ui';
import { titleCase } from '../_components/options';

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0] + parts[parts.length - 1]![0]).toUpperCase();
}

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
  const id = params?.id ?? '';
  const toast = useToast();
  // Retired fields are hidden by default; the values stay and can be shown
  // again. The employee is re-read with them only when they are asked for -
  // the API hides a retired value otherwise.
  const [showRetired, setShowRetired] = useState(false);
  const fields = useFieldDefinitions(true);
  const employee = useApi<Employee>(
    id ? `/v1/employees/${id}${showRetired ? '?includeInactiveFields=true' : ''}` : null,
  );
  const references = useReferenceData();
  const [editing, setEditing] = useState(false);
  const [override, setOverride] = useState<Employee | null>(null);
  const [clearTarget, setClearTarget] = useState<FieldDefinition | null>(null);
  const [clearing, setClearing] = useState(false);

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
  // Manager/entity are shown only when the API provides them on the record.
  const managerName = (current as (Employee & { managerName?: string; manager?: { fullName?: string } }) | null)?.managerName
    ?? (current as (Employee & { manager?: { fullName?: string } }) | null)?.manager?.fullName;
  const entityLabel = (current as (Employee & { entityName?: string; legalEntityName?: string }) | null)?.entityName
    ?? (current as (Employee & { legalEntityName?: string }) | null)?.legalEntityName;

  const clearRetiredValue = async () => {
    if (!clearTarget || !id) return;
    setClearing(true);
    try {
      // `null` is a REMOVAL for a custom field, and a retired field may only
      // be cleared, never set.
      await api.patch(`/v1/employees/${id}`, {
        customFields: { [clearTarget.fieldKey]: null },
      });
      toast.push(`${clearTarget.label} cleared`, 'success');
      setClearTarget(null);
      setOverride(null);
      employee.refetch();
    } catch (error) {
      toast.push(errorMessage(error), 'error');
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title={current?.fullName ?? 'Employee'}
        subtitle={
          current
            ? `${current.employeeCode} · joined ${formatDate(current.dateOfJoining)}`
            : 'Employee details'
        }
        breadcrumbs={[
          { label: 'Employees', href: '/employees' },
          { label: current?.fullName ?? 'Employee' },
        ]}
        actions={
          current ? (
            <Button size="sm" variant="secondary" onClick={() => setEditing((value) => !value)}>
              {editing ? 'Close editor' : 'Edit'}
            </Button>
          ) : null
        }
      />

      {current && (
        <Card>
          <div className="flex flex-wrap items-start gap-4">
            <span
              aria-hidden="true"
              className="inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[var(--info-bg)] text-sm font-semibold text-[var(--info-text)]"
            >
              {initials(current.fullName)}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-semibold">{current.fullName}</h2>
                <StatusBadge status={current.status} />
              </div>
              <dl className="mt-2 grid grid-cols-1 gap-x-6 gap-y-1 text-sm sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <dt className="text-[var(--muted)]">Code</dt>
                  <dd className="mono">{current.employeeCode}</dd>
                </div>
                <div>
                  <dt className="text-[var(--muted)]">Manager</dt>
                  <dd>{managerName ?? 'Not recorded'}</dd>
                </div>
                <div>
                  <dt className="text-[var(--muted)]">Entity</dt>
                  <dd>{entityLabel ?? 'Not recorded'}</dd>
                </div>
                <div>
                  <dt className="text-[var(--muted)]">Location</dt>
                  <dd>{locationName ?? current.locationId ?? '—'}</dd>
                </div>
              </dl>
            </div>
          </div>
        </Card>
      )}

      {id ? <EmployeeTabs employeeId={id} /> : null}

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
              <KeyValue label="Gender">{current.gender ? titleCase(current.gender) : 'Not recorded'}</KeyValue>
              <KeyValue label="Date of birth">{formatDate(current.dateOfBirth)}</KeyValue>
              <KeyValue label="Date of joining">{formatDate(current.dateOfJoining)}</KeyValue>
              <KeyValue label="Date of exit">
                {current.dateOfExit ? formatDate(current.dateOfExit) : '-'}
              </KeyValue>
              <KeyValue label="Notice period">
                {current.noticePeriodDays === undefined || current.noticePeriodDays === null
                  ? '-'
                  : `${current.noticePeriodDays} days`}
              </KeyValue>
              <KeyValue label="Location">{locationName ?? current.locationId ?? 'Not recorded'}</KeyValue>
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

          <Card>
            <EmployeeFieldsCard
              employee={current}
              definitions={fields.definitions}
              showRetired={showRetired}
              onToggleRetired={() => {
                setOverride(null);
                setShowRetired((value) => !value);
              }}
              onClearRetired={setClearTarget}
              locationName={locationName}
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
              definitions={fields.definitions}
              definitionsError={fields.error}
              onRetryDefinitions={fields.reload}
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

      <ConfirmDialog
        open={clearTarget !== null}
        title="Clear this field?"
        message={
          clearTarget
            ? `"${clearTarget.label}" was retired by your company. Clearing removes this employee's stored value; the field itself stays retired and other employees are untouched.`
            : ''
        }
        confirmLabel="Clear value"
        loading={clearing}
        onConfirm={() => void clearRetiredValue()}
        onCancel={() => setClearTarget(null)}
      />
    </div>
  );
}

