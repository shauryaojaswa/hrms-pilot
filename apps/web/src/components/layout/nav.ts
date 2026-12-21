/**
 * The one navigation source.
 *
 * The sidebar and the mobile menu used to carry two copies of the same five
 * links, and eight built pages had no link at all - a page nobody can reach is
 * not a feature. Both now read this list.
 *
 * Roles here are a CONVENIENCE, never the security boundary: the API enforces
 * every role and every scope in SQL. When the roles are not known (a signed-in
 * browser session carries no client-side role list) every link is shown and the
 * server decides - a forbidden page renders its forbidden state.
 */
export interface NavItem {
  href: string;
  label: string;
  /** Shown only when the caller's known roles include one of these. */
  roles?: string[];
}

export const NAV: NavItem[] = [
  { href: '/', label: 'Dashboard' },
  { href: '/employees', label: 'Employees', roles: ['hr.view', 'hr.write'] },
  { href: '/payroll', label: 'Payroll', roles: ['payroll.view', 'payroll.run'] },
  { href: '/attendance', label: 'Attendance', roles: ['hr.view', 'hr.write'] },
  { href: '/leave', label: 'Leave', roles: ['hr.view', 'hr.write'] },
  { href: '/manager', label: 'My team', roles: ['hr.view', 'hr.write'] },
  { href: '/validation', label: 'Pre-flight check', roles: ['payroll.view', 'payroll.run'] },
  { href: '/reconciliation', label: 'Reconciliation', roles: ['payroll.view'] },
  { href: '/compliance', label: 'Compliance', roles: ['payroll.view', 'payroll.export'] },
  { href: '/devices', label: 'Devices', roles: ['hr.write'] },
  { href: '/privacy/console', label: 'Privacy', roles: ['hr.write'] },
  { href: '/audit', label: 'Audit trail', roles: ['payroll.view'] },
  { href: '/self', label: 'My details' },
  { href: '/setup', label: 'Setup', roles: ['hr.write'] },
  { href: '/setup/branding', label: 'Company logo', roles: ['hr.write'] },
  { href: '/admin', label: 'Admin', roles: ['hr.write'] },
];

/**
 * Filter the nav for the roles we actually know. An empty/unknown role list
 * means "cannot tell" - show everything and let the server refuse.
 */
export function visibleNav(roles: string[] | null | undefined): NavItem[] {
  if (!roles || roles.length === 0) return NAV;
  return NAV.filter((item) => !item.roles || item.roles.some((r) => roles.includes(r)));
}

/** The active link: exact for the dashboard, prefix for everything else. */
export function isActive(href: string, pathname: string | null): boolean {
  if (href === '/') return pathname === '/';
  return pathname === href || (pathname?.startsWith(href + '/') ?? false);
}
