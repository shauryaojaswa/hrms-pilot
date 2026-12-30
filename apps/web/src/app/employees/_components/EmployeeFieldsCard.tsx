'use client';

/**
 * THE EMPLOYEE'S COMPANY-DEFINED FIELDS, WITHOUT THE REPEATED STANDARD ONES.
 *
 * The standard columns (name, code, email, phone, dates, location, ...) are
 * rendered once by the unified "Employee details" card. This component shows
 * only the remaining genuine custom fields, grouped by the company's own
 * sections, and keeps the retired-field behaviour: a retired field's value is
 * hidden by default and can be revealed and cleared (a PATCH of `null`, which
 * the API treats as a removal).
 */

import { Button } from '@/components/ui/Button';
import { customFieldGroups } from './employee-details';
import { sectionLabel } from './fields';
import type { Employee, FieldDefinition } from './types';

export interface EmployeeFieldsCardProps {
  employee: Employee;
  definitions: FieldDefinition[];
  showRetired: boolean;
  onClearRetired: (definition: FieldDefinition) => void;
}

export function EmployeeFieldsCard({
  employee,
  definitions,
  showRetired,
  onClearRetired,
}: EmployeeFieldsCardProps) {
  const groups = customFieldGroups(employee, definitions, showRetired);

  if (groups.length === 0) {
    return (
      <p className="text-sm text-[var(--muted)]">
        No additional company fields recorded for this employee.
      </p>
    );
  }

  return (
    <div className="space-y-4">
      {groups.map((group) => (
        <section key={group.section} aria-labelledby={`detail-section-${group.section}`}>
          <h3
            id={`detail-section-${group.section}`}
            className="mb-2 text-xs font-semibold uppercase tracking-wide text-[var(--muted)]"
          >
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
                  <span className="min-w-0 break-words" title={value}>
                    {value}
                  </span>
                  {!definition.active && !definition.isSystem && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="min-h-[44px] shrink-0"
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
      ))}
    </div>
  );
}
