/**
 * Where a person lands after signing in — decided by WHO they are, so one
 * sign-in page serves platform operators, company portal logins and staff
 * alike without separate URLs or a wrong home screen.
 *
 * - Platform operator -> `/` (the multi-company master home; multi-company
 *   operators still pick their starting company on /auth/callback first).
 * - Company-scoped login with HR or payroll roles -> `/client` (My Company
 *   home: company name, their permission level in plain words, and only the
 *   sections their roles can open).
 * - Anyone else (e.g. pure employee self-service) keeps `/`.
 */
const CLIENT_WORKSPACE_ROLES = new Set([
  'hr.view',
  'hr.write',
  'payroll.view',
  'payroll.run',
  'payroll.approve',
  'payroll.export',
]);

export function usesClientWorkspace(roles: readonly string[]): boolean {
  return roles.some((r) => CLIENT_WORKSPACE_ROLES.has(r));
}

export function signInLandingPath(input: {
  operator: boolean;
  roles: readonly string[];
}): string {
  if (input.operator) return '/';
  return usesClientWorkspace(input.roles) ? '/client' : '/';
}

import { presetForRoles } from './client-presets';

/**
 * Local development sign-in form. Only an exact HR Editor preset without an
 * operator subject lands on `/client`; every other context (full-access
 * contexts, bare hr.view-only test roles, employees, operators) keeps its
 * existing `/` landing unchanged.
 */
export function devSignInLandingPath(input: {
  roles: readonly string[];
  operatorSub?: string | null;
}): string {
  if (input.operatorSub && input.operatorSub.trim() !== '') return '/';
  return presetForRoles(input.roles) === 'HR_EDITOR' ? '/client' : '/';
}
