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
  /** A heading in the sidebar. The dashboard is the only ungrouped item. */
  group?: NavGroup;
}

export type NavGroup = 'Run payroll' | 'People' | 'Me' | 'Settings';

/** The order the groups appear in, and the order inside each one. */
export const NAV_GROUPS: NavGroup[] = ['Run payroll', 'People', 'Me', 'Settings'];

export const NAV: NavItem[] = [
  { href: '/', label: 'Dashboard' },
  { href: '/payroll', label: 'Payroll', roles: ['payroll.view', 'payroll.run'], group: 'Run payroll' },
  { href: '/validation', label: 'Pre-flight validation', roles: ['payroll.view', 'payroll.run'], group: 'Run payroll' },
  { href: '/reconciliation', label: 'Reconciliation', roles: ['payroll.view'], group: 'Run payroll' },
  { href: '/compliance', label: 'Compliance', roles: ['payroll.view', 'payroll.export'], group: 'Run payroll' },
  { href: '/employees', label: 'Employees', roles: ['hr.view', 'hr.write'], group: 'People' },
  { href: '/attendance', label: 'Attendance', roles: ['hr.view', 'hr.write'], group: 'People' },
  { href: '/leave', label: 'Leave', roles: ['hr.view', 'hr.write'], group: 'People' },
  { href: '/manager', label: 'My team', roles: ['hr.view', 'hr.write'], group: 'People' },
  { href: '/self', label: 'My details', group: 'Me' },
  { href: '/setup', label: 'Setup', roles: ['hr.write'], group: 'Settings' },
  { href: '/setup/branding', label: 'Company logo', roles: ['hr.write'], group: 'Settings' },
  { href: '/admin', label: 'Admin', roles: ['hr.write'], group: 'Settings' },
  { href: '/privacy/console', label: 'Privacy', roles: ['hr.write'], group: 'Settings' },
  { href: '/audit', label: 'Audit trail', roles: ['payroll.view'], group: 'Settings' },
  { href: '/devices', label: 'Devices', roles: ['hr.write'], group: 'Settings' },
];

/**
 * Filter the nav for the roles we actually know. An empty/unknown role list
 * means "cannot tell" - show everything and let the server refuse.
 */
export function visibleNav(roles: string[] | null | undefined): NavItem[] {
  if (!roles || roles.length === 0) return NAV;
  return NAV.filter((item) => !item.roles || item.roles.some((r) => roles.includes(r)));
}

/** The nav split into the dashboard and the named groups, empty groups dropped. */
export function groupedNav(roles: string[] | null | undefined): {
  home: NavItem[];
  groups: { name: NavGroup; items: NavItem[] }[];
} {
  const items = visibleNav(roles);
  return {
    home: items.filter((item) => !item.group),
    groups: NAV_GROUPS.map((name) => ({
      name,
      items: items.filter((item) => item.group === name),
    })).filter((group) => group.items.length > 0),
  };
}

/** The active link: exact for the dashboard, prefix for everything else. */
export function isActive(href: string, pathname: string | null): boolean {
  if (href === '/') return pathname === '/';
  return pathname === href || (pathname?.startsWith(href + '/') ?? false);
}
