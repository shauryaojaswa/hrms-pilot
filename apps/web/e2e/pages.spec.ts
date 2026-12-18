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
    // Give the client bundle a moment to render and, if it is going to
    // throw, to throw.
    await page.waitForTimeout(400);
    const crashed = await page
      .getByRole('heading', { name: /Application error|client-side exception/i })
      .count();
    if (crashed > 0) broken.push(route);
  }

  expect(broken, `these screens crash: ${broken.join(', ')}`).toEqual([]);
});
