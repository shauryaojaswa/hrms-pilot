'use client';

import { useEffect, useState, type ReactNode } from 'react';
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
import { EmployeeFieldsCard } from '../_components/EmployeeFieldsCard';
import { EmployeeForm } from '../_components/EmployeeForm';
import { EmployeeTabs } from '../_components/EmployeeTabs';
import {
  coreDetailRows,
  extraSystemRows,
  type DetailRow,
} from '../_components/employee-details';
import { useFieldDefinitions } from '../_components/fields';
import { errorMessage } from '../_components/errors';
import { useReferenceData } from '../_components/reference';
import type { Employee, FieldDefinition, StatutoryFlags } from '../_components/types';
import { PageHeader, StatusBadge } from '../_components/ui';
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

/** One value in a detail grid: a label once, and the value beneath it. */
function DetailRowView({ row, children }: { row: DetailRow; children?: ReactNode }) {
  return (
    <div key={row.key} className="min-w-0">
      <dt className="text-xs text-[var(--muted)]">
        {row.label}
        {row.retired && (
          <span className="ml-2 rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--warning-text)]">
            Retired
          </span>
        )}
      </dt>
      <dd className={`min-w-0 break-words text-sm ${row.mono ? 'mono' : ''}`}>
        {children ?? row.value}
      </dd>
    </div>
  );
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
    setShowRetired(false);
  }, [id]);

  const current = override ?? employee.data;
  const flags = flagRows(current?.statutoryFlags ?? {});
  const locationName = references.locations.find((l) => l.id === current?.locationId)?.name;
  const departmentName = references.departments.find((d) => d.id === current?.departmentId)?.name;
  const designationName = references.designations.find((d) => d.id === current?.designationId)?.name;
  // Manager/entity are shown only when the API provides them on the record.
  const managerName =
    (current as (Employee & { managerName?: string; manager?: { fullName?: string } }) | null)?.managerName ??
    (current as (Employee & { manager?: { fullName?: string } }) | null)?.manager?.fullName;
  const entityLabel =
    (current as (Employee & { entityName?: string; legalEntityName?: string }) | null)?.entityName ??
    (current as (Employee & { legalEntityName?: string }) | null)?.legalEntityName;

  const detailRows = current
    ? coreDetailRows(current, {
        locationName,
        departmentName,
        designationName,
        managerName: managerName || undefined,
        entityLabel: entityLabel || undefined,
      })
    : [];
  const otherRows = current
    ? extraSystemRows(current, fields.definitions, { showRetired, locationName })
    : [];
  const hasRetired = fields.definitions.some((definition) => !definition.active);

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

      {employee.error && <ErrorBanner message={employee.error} onRetry={employee.refetch} />}

      {current && (
        <>
          <Card title="Employee details" subtitle="Master data for this employee">
            <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {detailRows.map((row) => (
                <DetailRowView key={row.key} row={row}>
                  {row.key === 'status' ? <StatusBadge status={current.status} /> : undefined}
                </DetailRowView>
              ))}
            </dl>

            {otherRows.length > 0 && (
              <section aria-labelledby="other-recorded-details" className="mt-5 border-t border-[var(--border)] pt-4">
                <h3
                  id="other-recorded-details"
                  className="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--muted)]"
                >
                  Other recorded details
                </h3>
                <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {otherRows.map((row) => (
                    <DetailRowView key={row.key} row={row} />
                  ))}
                </dl>
              </section>
            )}
          </Card>

          <Card title="Statutory flags" subtitle="Used by PF, ESI, PT, LWF, gratuity and bonus">
            {flags.length === 0 ? (
              <p className="text-sm text-[var(--muted)]">No statutory flags recorded.</p>
            ) : (
              <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {flags.map((row) => (
                  <div key={row.label} className="min-w-0">
                    <dt className="text-xs text-[var(--muted)]">{row.label}</dt>
                    <dd className="truncate text-sm">{row.value}</dd>
                  </div>
                ))}
              </dl>
            )}
          </Card>

          <Card
            title="Additional company fields"
            subtitle="Fields your company defined that are not part of the standard employee details above"
            actions={
              hasRetired ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setOverride(null);
                    setShowRetired((value) => !value);
                  }}
                  aria-pressed={showRetired}
                >
                  {showRetired ? 'Hide retired fields' : 'Show retired fields'}
                </Button>
              ) : null
            }
          >
            {fields.error && (
              <p className="text-sm text-[var(--muted)]" role="status">
                {fields.error}
              </p>
            )}
            <EmployeeFieldsCard
              employee={current}
              definitions={fields.definitions}
              showRetired={showRetired}
              onClearRetired={setClearTarget}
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
