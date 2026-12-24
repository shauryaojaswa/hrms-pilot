import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

/**
 * Every screen the product has must OPEN.
 *
 * This spec exists because of a real defect: three built pages - the audit
 * trail, the compliance calendar and the reconciliation workspace - crashed
 * in the browser with "a client-side exception has occurred", because a
 * shared form component rendered its own `<input>` and spread any child
 * element onto it. Nothing caught it: no journey opened those pages, the
 * unit tests passed, the API tests passed, and the page was "done".
 *
 * A page that crashes is not a page. This spec visits every route and fails
 * if any of them renders the framework's error screen.
 */
const ROUTES = [
  '/',
  '/employees',
  '/employees/new',
  '/employees/import',
  '/attendance',
  '/attendance/import',
  '/attendance/lock',
  '/attendance/punches',
  '/leave',
  '/payroll',
  '/payroll/preview',
  '/compliance',
  '/companies',
  '/reports',
  '/reports/documents',
  '/reports/attendance',
  '/reports/employee-master',
  '/documents/bulk-upload',
  '/employees/import-v2',
  '/setup/employee-fields',
  '/setup/documents',
  '/setup/salary-components',
  '/setup/payroll-cycle',
  '/setup/employee-code',
  '/employees/import-salary',
  '/devices',
  '/privacy',
  '/reconciliation',
  '/self',
  '/audit',
  '/validation',
  '/setup',
  '/setup/departments',
  '/setup/designations',
  '/setup/entities',
  '/setup/locations',
  '/setup/shifts',
];

test('every screen opens without a client-side exception', async ({ page }) => {
  const ctx = loadContext('pages');
  await login(page, ctx);

  const broken: string[] = [];
  for (const route of ROUTES) {
    await page.goto(route);
    // Wait for the network to settle rather than sleeping: the page has
    // loaded whatever data it needs, and if the render is going to throw it
    // has thrown.
    await page.waitForLoadState('networkidle');
    // The product now has its own error boundary ("Something went wrong on
    // this screen"); Next's raw screen says "Application error". Either one
    // means the route crashed - the check must keep catching both.
    const crashed = await page
      .getByRole('heading', { name: /Application error|client-side exception|Something went wrong/i })
      .count();
    if (crashed > 0) broken.push(route);
  }

  expect(broken, `these screens crash: ${broken.join(', ')}`).toEqual([]);
});
