'use client';

/**
 * THE EMPLOYEE'S VALUES, GROUPED BY THE COMPANY'S OWN SECTIONS.
 *
 * The same definitions the form renders decide what this card shows and what
 * each value is called. A RETIRED field is hidden by default - its value is
 * kept, not shown - and the "show retired fields" switch brings it back with
 * a way to clear it (a PATCH of `null`, which the API treats as a removal).
 */

import { Button } from '@/components/ui/Button';
import { formatDate, rupees } from '@/lib/format';
import { groupBySection, sectionLabel } from './fields';
import { titleCase } from './options';
import type { Employee, FieldDefinition } from './types';

/** The employee property a SYSTEM field reads from. */
function systemValue(employee: Employee, fieldKey: string, locationName?: string): unknown {
  switch (fieldKey) {
    case 'full_name':
      return employee.fullName;
    case 'employee_code':
      return employee.employeeCode;
    case 'date_of_joining':
      return employee.dateOfJoining;
    case 'date_of_birth':
      return employee.dateOfBirth;
    case 'gender':
      return employee.gender ? titleCase(employee.gender) : '';
    case 'location_id':
      return locationName ?? employee.locationId;
    case 'father_name':
      return employee.fatherName;
    case 'mobile':
      return employee.mobile;
    case 'email':
      return employee.email;
    case 'employment_type':
      return employee.employmentType ? titleCase(employee.employmentType) : '';
    case 'address':
      return employee.address;
    case 'pan':
      return employee.pan;
    case 'uan':
      return employee.uan;
    case 'esic_ip_number':
      return employee.esicIpNumber;
    case 'aadhaar_ref':
      return employee.aadhaarRef;
    case 'pf_account_number':
      return employee.pfAccountNumberMasked;
    default:
      return undefined;
  }
}

function valueOf(
  definition: FieldDefinition,
  employee: Employee,
  locationName?: string,
): unknown {
  if (definition.isSystem) return systemValue(employee, definition.fieldKey, locationName);
  return employee.customFields?.[definition.fieldKey];
}

function displayValue(definition: FieldDefinition, value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  switch (definition.dataType) {
    case 'BOOLEAN':
      return value === true ? 'Yes' : value === false ? 'No' : '';
    case 'MULTISELECT':
      return Array.isArray(value) ? value.join(', ') : String(value);
    case 'DATE':
      return formatDate(String(value));
    case 'MONEY':
      return rupees(String(value));
    case 'ADDRESS': {
      if (typeof value !== 'object' || Array.isArray(value)) return '';
      const address = value as {
        permanent?: Record<string, string>;
        present?: Record<string, string>;
      };
      const part = address.present ?? address.permanent ?? {};
      return ['line1', 'line2', 'city', 'state', 'pincode']
        .map((key) => part[key])
        .filter((item): item is string => !!item && item.trim().length > 0)
        .join(', ');
    }
    default:
      return String(value);
  }
}

export interface EmployeeFieldsCardProps {
  employee: Employee;
  definitions: FieldDefinition[];
  showRetired: boolean;
  onToggleRetired: () => void;
  onClearRetired: (definition: FieldDefinition) => void;
  locationName?: string;
}

export function EmployeeFieldsCard({
  employee,
  definitions,
  showRetired,
  onToggleRetired,
  onClearRetired,
  locationName,
}: EmployeeFieldsCardProps) {
  const hasRetired = definitions.some((definition) => !definition.active);
  const visible = definitions.filter((definition) => definition.active || showRetired);
  const groups = groupBySection(visible)
    .map((group) => ({
      section: group.section,
      rows: group.definitions
        .map((definition) => ({
          definition,
          value: displayValue(definition, valueOf(definition, employee, locationName)),
        }))
        .filter((row) => row.value.length > 0),
    }))
    .filter((group) => group.rows.length > 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">Employee fields</h2>
          <p className="text-xs text-[var(--muted)]">
            The fields your company defined, grouped by section.
          </p>
        </div>
        {hasRetired && (
          <Button size="sm" variant="secondary" onClick={onToggleRetired} aria-pressed={showRetired}>
            {showRetired ? 'Hide retired fields' : 'Show retired fields'}
          </Button>
        )}
      </div>

      {groups.length === 0 ? (
        <p className="text-sm text-[var(--muted)]">No field values recorded yet.</p>
      ) : (
        groups.map((group) => (
          <section key={group.section} aria-labelledby={`detail-section-${group.section}`}>
            <h3 id={`detail-section-${group.section}`} className="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
              {sectionLabel(group.section)}
            </h3>
            <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {group.rows.map(({ definition, value }) => (
                <div key={definition.fieldKey} className="min-w-0">
                  <dt className="text-xs text-[var(--muted)]">
                    {definition.label}
                    {!definition.active && (
                      <span className="ml-2 rounded bg-[var(--warning-bg)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--warning-text)]">
                        Retired
                      </span>
                    )}
                  </dt>
                  <dd className="flex min-w-0 items-center gap-2 text-sm">
                    <span className="truncate" title={value}>
                      {value}
                    </span>
                    {!definition.active && !definition.isSystem && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => onClearRetired(definition)}
                        aria-label={`Clear ${definition.label}`}
                      >
                        Clear
                      </Button>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))
      )}
    </div>
  );
}
