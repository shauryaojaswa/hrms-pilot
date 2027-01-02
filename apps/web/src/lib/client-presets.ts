import type { ClientRolePreset } from './session.client';

/**
 * Plain, human names for the three company portal permission presets.
 *
 * One place so the dropdown on /companies, the credentials box and the
 * client's own "My Company" page never disagree on what a preset is called
 * or what it allows. The dropdown options stay short names; the longer
 * explanation sits beside/below the control as a description.
 */
export const CLIENT_PRESET_LABELS: Record<ClientRolePreset, string> = {
  HR_EDITOR: 'HR Editor',
  PAYROLL_PREPARER: 'Payroll Preparer',
  COMPANY_OPERATOR: 'Company Operator',
};

export const CLIENT_PRESET_DESCRIPTIONS: Record<ClientRolePreset, string> = {
  HR_EDITOR: 'Manage employees and import lists only. No access to payroll.',
  PAYROLL_PREPARER:
    'Prepare and compute payroll and download payroll exports. Cannot approve or lock payroll.',
  COMPANY_OPERATOR:
    'Full day-to-day HR and payroll operations in this company only, including payroll approval. No access to other companies or the master portal.',
};

export const CLIENT_PRESET_ROLE_SETS: Record<ClientRolePreset, readonly string[]> = {
  HR_EDITOR: ['hr.view', 'hr.write'],
  PAYROLL_PREPARER: ['hr.view', 'hr.write', 'payroll.view', 'payroll.run', 'payroll.export'],
  COMPANY_OPERATOR: [
    'hr.view',
    'hr.write',
    'payroll.view',
    'payroll.run',
    'payroll.approve',
    'payroll.export',
  ],
};

/** The preset a role list matches EXACTLY (order-independent), or null for a custom set. */
export function presetForRoles(roles: readonly string[]): ClientRolePreset | null {
  const have = new Set(roles);
  const order: ClientRolePreset[] = ['COMPANY_OPERATOR', 'PAYROLL_PREPARER', 'HR_EDITOR'];
  for (const preset of order) {
    const expected = CLIENT_PRESET_ROLE_SETS[preset];
    if (expected.length === have.size && expected.every((r) => have.has(r))) return preset;
  }
  return null;
}

export function presetLabelForRoles(roles: readonly string[]): string | null {
  const preset = presetForRoles(roles);
  return preset ? CLIENT_PRESET_LABELS[preset] : null;
}
