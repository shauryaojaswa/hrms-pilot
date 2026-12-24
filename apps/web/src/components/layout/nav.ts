import type { NavIconName } from './nav-icons';

/**
 * The one navigation source.
 *
 * The sidebar and the mobile menu used to carry two copies of the same five
 * links, and eight built pages had no link at all - a page nobody can reach is
 * not a feature. Both now read this list.
 *
 * There are TWO shells and one list: an item declares which shell it belongs
 * to, and a shell renders only its own items. An employee signing in used to
 * see the full administrator sidebar - sixteen links to payroll, setup, admin
 * and audit - because in JWT mode the browser knew no roles and the nav showed
 * everything. Roles are a CONVENIENCE here, never the security boundary: the
 * API enforces every role and every scope in SQL. What changed is the failure
 * direction: when the roles are not known, the answer is the employee-safe
 * set, never "show every administrator link".
 */
export type NavShell = 'admin' | 'employee';

export interface NavItem {
  href: string;
  label: string;
  /** Shown only when the caller's known roles include one of these. */
  roles?: string[];
  /** A heading in the sidebar. The dashboard is the only ungrouped item. */
  group?: NavGroup;
  shell: NavShell;
  icon: NavIconName;
  /**
   * False until the route exists. An item that is not ready is never
   * rendered: a link to a 404 is worse than no link, and the 404 page used to
   * list a route that did not exist for exactly this reason.
   */
  ready?: boolean;
  /** One of the four phone tabs in the employee shell; the rest live under More. */
  tab?: boolean;
}

export type NavGroup = 'Run payroll' | 'People' | 'Me' | 'Settings';

/** The order the groups appear in, and the order inside each one. */
export const NAV_GROUPS: NavGroup[] = ['Run payroll', 'People', 'Me', 'Settings'];

export const NAV: NavItem[] = [
  // ---- Admin shell -------------------------------------------------------
  { href: '/', label: 'Dashboard', shell: 'admin', icon: 'dashboard' },
  { href: '/payroll', label: 'Payroll', roles: ['payroll.view', 'payroll.run'], group: 'Run payroll', shell: 'admin', icon: 'payroll' },
  { href: '/validation', label: 'Pre-flight validation', roles: ['payroll.view', 'payroll.run'], group: 'Run payroll', shell: 'admin', icon: 'validation' },
  { href: '/reconciliation', label: 'Reconciliation', roles: ['payroll.view'], group: 'Run payroll', shell: 'admin', icon: 'reconciliation' },
  { href: '/compliance', label: 'Compliance', roles: ['payroll.view', 'payroll.export'], group: 'Run payroll', shell: 'admin', icon: 'compliance' },
  { href: '/employees', label: 'Employees', roles: ['hr.view', 'hr.write'], group: 'People', shell: 'admin', icon: 'employees' },
  { href: '/attendance', label: 'Attendance', roles: ['hr.view', 'hr.write'], group: 'People', shell: 'admin', icon: 'attendance' },
  { href: '/leave', label: 'Leave', roles: ['hr.view', 'hr.write'], group: 'People', shell: 'admin', icon: 'leave' },
  { href: '/manager', label: 'My team', roles: ['hr.view', 'hr.write'], group: 'People', shell: 'admin', icon: 'team' },
  { href: '/employees/tds', label: 'TDS desk', roles: ['hr.view', 'hr.write'], group: 'People', shell: 'admin', icon: 'tax' },
  { href: '/employees/import-salary', label: 'Salary import', roles: ['hr.write'], group: 'People', shell: 'admin', icon: 'payroll' },
  { href: '/reports', label: 'Reports', roles: ['hr.view', 'hr.write'], group: 'People', shell: 'admin', icon: 'documents' },
  { href: '/reports/documents', label: 'Missing documents', roles: ['hr.view', 'hr.write'], group: 'People', shell: 'admin', icon: 'documents' },
  { href: '/setup', label: 'Setup', roles: ['hr.write'], group: 'Settings', shell: 'admin', icon: 'setup' },
  { href: '/setup/branding', label: 'Company logo', roles: ['hr.write'], group: 'Settings', shell: 'admin', icon: 'branding' },
  { href: '/setup/employee-fields', label: 'Employee fields', roles: ['hr.view', 'hr.write'], group: 'Settings', shell: 'admin', icon: 'setup' },
  { href: '/setup/employee-code', label: 'Employee code rule', roles: ['hr.view', 'hr.write'], group: 'Settings', shell: 'admin', icon: 'setup' },
  { href: '/setup/documents', label: 'Document checklist', roles: ['hr.view', 'hr.write'], group: 'Settings', shell: 'admin', icon: 'documents' },
  { href: '/setup/salary-components', label: 'Component catalogue', roles: ['hr.view', 'hr.write'], group: 'Settings', shell: 'admin', icon: 'setup' },
  { href: '/setup/payroll-cycle', label: 'Cycle & periods', roles: ['payroll.view', 'payroll.run'], group: 'Settings', shell: 'admin', icon: 'setup' },
  { href: '/admin', label: 'Admin', roles: ['hr.write'], group: 'Settings', shell: 'admin', icon: 'admin' },
  { href: '/privacy/console', label: 'Privacy console', roles: ['hr.write'], group: 'Settings', shell: 'admin', icon: 'privacy' },
  { href: '/audit', label: 'Audit trail', roles: ['payroll.view'], group: 'Settings', shell: 'admin', icon: 'audit' },
  { href: '/devices', label: 'Devices', roles: ['hr.write'], group: 'Settings', shell: 'admin', icon: 'devices' },

  // ---- Employee shell ----------------------------------------------------
  { href: '/self', label: 'Home', shell: 'employee', icon: 'home', tab: true },
  { href: '/self/payslips', label: 'Payslips', shell: 'employee', icon: 'payslips', tab: true },
  { href: '/self/leave', label: 'Leave', shell: 'employee', icon: 'leave', tab: true },
  { href: '/self/attendance', label: 'Attendance', shell: 'employee', icon: 'attendance', tab: true },
  { href: '/self/documents', label: 'Documents', shell: 'employee', icon: 'documents' },
  { href: '/self/onboarding', label: 'Onboarding', shell: 'employee', icon: 'validation' },
  { href: '/self/tax', label: 'Tax', shell: 'employee', icon: 'tax' },
  { href: '/self/letters', label: 'Letters', shell: 'employee', icon: 'letters' },
];

/**
 * The items a shell may draw for these roles.
 *
 * The employee shell needs no roles: its items are the employee's own
 * destinations. The admin shell draws only what the roles allow, and an
 * unknown role list draws NOTHING - a person whose roles could not be read
 * gets an explanation in the sidebar, not sixteen administrator links.
 */
export function visibleNav(roles: string[] | null | undefined, shell: NavShell): NavItem[] {
  const items = NAV.filter((item) => item.shell === shell && item.ready !== false);
  if (shell === 'employee') return items;
  if (!roles || roles.length === 0) return [];
  return items.filter((item) => !item.roles || item.roles.some((role) => roles.includes(role)));
}

/**
 * EVERY administrator item, unfiltered.
 *
 * The shell renders these and hides the ones the caller may not use, rather
 * than rendering only the permitted ones. The difference matters: the
 * session's roles arrive after the first paint, and a nav that MOUNTS its
 * links later replaces the node a keyboard user is standing on - their focus
 * lands on nothing. A link that is merely hidden keeps its place.
 */
export function adminNav(): { home: NavItem[]; groups: { name: NavGroup; items: NavItem[] }[] } {
  const items = NAV.filter((item) => item.shell === 'admin');
  return {
    home: items.filter((item) => !item.group),
    groups: NAV_GROUPS.map((name) => ({
      name,
      items: items.filter((item) => item.group === name),
    })).filter((group) => group.items.length > 0),
  };
}

/** The nav split into the dashboard and the named groups, empty groups dropped. */
export function groupedNav(roles: string[] | null | undefined): {
  home: NavItem[];
  groups: { name: NavGroup; items: NavItem[] }[];
} {
  const items = visibleNav(roles, 'admin');
  return {
    home: items.filter((item) => !item.group),
    groups: NAV_GROUPS.map((name) => ({
      name,
      items: items.filter((item) => item.group === name),
    })).filter((group) => group.items.length > 0),
  };
}

/** The employee destinations: the phone tabs, and everything else under More. */
export function employeeNav(): { tabs: NavItem[]; more: NavItem[] } {
  const items = visibleNav(null, 'employee');
  return { tabs: items.filter((item) => item.tab), more: items.filter((item) => !item.tab) };
}

/** The active link: exact for the pages that have their own sub-nav, prefix for the rest. */
export function isActive(href: string, pathname: string | null): boolean {
  // The dashboard and the employee home have children with their own links:
  // "Home" must not stay lit while the person is on their payslips.
  if (href === '/' || href === '/self') return pathname === href;
  return pathname === href || (pathname?.startsWith(href + '/') ?? false);
}

/**
 * A role, in words.
 *
 * `payroll.rules.publish` is an internal capability name. A person reading
 * their own account menu should see what they can DO, not the key the
 * guard checks - and an unknown role shows as itself rather than as nothing.
 */
const ROLE_LABELS: Record<string, string> = {
  'hr.view': 'HR (read)',
  'hr.write': 'HR (edit)',
  'payroll.view': 'Payroll (read)',
  'payroll.run': 'Payroll (run)',
  'payroll.approve': 'Payroll (approve)',
  'payroll.export': 'Payroll (export)',
  'payroll.bank': 'Payroll (bank payments)',
  'payroll.rules.publish': 'Payroll (rule changes)',
};

export function roleLabel(role: string): string {
  return ROLE_LABELS[role] ?? role;
}

/** Which shell a path belongs to. Everything under /self is the employee's. */
export function shellFor(pathname: string | null): NavShell {
  return pathname === '/self' || (pathname?.startsWith('/self/') ?? false) ? 'employee' : 'admin';
}
