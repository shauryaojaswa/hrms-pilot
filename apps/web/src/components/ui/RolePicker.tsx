'use client';

import { useId } from 'react';

export interface RoleDefinition {
  value: string;
  label: string;
  description: string;
}

/**
 * The roles this product knows, with what each one actually grants.
 *
 * A role typed as a comma-separated string is a permission change nobody can
 * review: `hr.vie` is a typo that silently removes access, `hr.view,hr.writ`
 * another. A checkbox with a sentence next to it is the same change, made
 * deliberately.
 */
export const ROLES: RoleDefinition[] = [
  { value: 'hr.view', label: 'HR view', description: 'Read employees, attendance and leave.' },
  { value: 'hr.write', label: 'HR write', description: 'Create and change employees, attendance and leave; administer the tenant.' },
  { value: 'payroll.view', label: 'Payroll view', description: 'Read payroll runs, compliance and the audit trail.' },
  { value: 'payroll.run', label: 'Payroll run', description: 'Create and compute payroll runs.' },
  { value: 'payroll.approve', label: 'Payroll approve', description: 'Approve and lock a computed run (a different person from the maker).' },
  { value: 'payroll.rules.publish', label: 'Payroll rules publish', description: 'Publish statutory rules and rates.' },
  { value: 'payroll.export', label: 'Payroll export', description: 'Download statutory files, bank files and the compliance calendar.' },
  { value: 'payroll.bank', label: 'Payroll bank', description: 'Send the bank payment file.' },
];

export interface RolePickerProps {
  /** The selected role values. */
  value: string[];
  onChange: (roles: string[]) => void;
  /** A legend above the list. */
  label?: string;
  disabled?: boolean;
  /** Roles to show even though they are not in ROLES (a role this build does not know). */
  extraRoles?: string[];
}

/** A checkbox list of roles, each with the sentence that says what it grants. */
export function RolePicker({ value, onChange, label = 'Roles', disabled, extraRoles = [] }: RolePickerProps) {
  const groupId = useId();
  const definitions = [
    ...ROLES,
    ...extraRoles
      .filter((role) => !ROLES.some((known) => known.value === role))
      .map((role) => ({ value: role, label: role, description: 'A role this build does not describe.' })),
    ...value
      .filter((role) => !ROLES.some((known) => known.value === role) && !extraRoles.includes(role))
      .map((role) => ({ value: role, label: role, description: 'A role this build does not describe.' })),
  ];

  const toggle = (role: string) => {
    onChange(value.includes(role) ? value.filter((item) => item !== role) : [...value, role]);
  };

  return (
    <fieldset disabled={disabled} aria-describedby={groupId} className="min-w-0">
      <legend className="label">{label}</legend>
      <p id={groupId} className="mb-2 text-xs text-[var(--muted)]">
        Every role is additive; the API checks it on every request.
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        {definitions.map((role) => (
          <label
            key={role.value}
            className="flex cursor-pointer items-start gap-2 rounded-lg border border-[var(--border)] p-2 text-sm hover:bg-[var(--background)]"
          >
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
              checked={value.includes(role.value)}
              onChange={() => toggle(role.value)}
            />
            <span>
              <span className="font-medium">{role.label}</span>
              <span className="block text-xs text-[var(--muted)]">{role.description}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
