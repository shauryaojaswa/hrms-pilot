import { test, expect } from '@playwright/test';
import { loadContext, login, createEmployee, addSalaryVersion, seedAttendance, waitForRun, API_BASE } from './helper';

const ROUTES = [
  '/',
  '/login',
  '/payroll',
  '/payroll/preview',
  '/attendance',
  '/attendance/import',
  '/employees',
  '/employees/new',
  '/leave',
  '/manager',
  '/self',
  '/self/payslips',
  '/self/leave',
  '/self/attendance',
  '/self/tax',
  '/self/documents',
  '/self/letters',
  '/self/onboarding',
  '/employees/tds',
  '/reports/documents',
  '/validation',
  '/reconciliation',
  '/compliance',
  '/audit',
  '/devices',
  '/setup',
  '/setup/branding',
  '/admin',
  '/privacy/console',
  '/onboarding',
  '/about',
  '/contact',
  '/privacy',
  '/this-route-does-not-exist',
];

const WIDTHS = [360, 390, 768, 1024, 1280, 1440];

let runId = '';
let employeeId = '';

test.beforeAll(async ({ browser }) => {
  const ctx = loadContext('ui-overflow');
  const page = await browser.newPage();
  await login(page, ctx);
  const { id } = await createEmployee(page, 'OVF', 'Overflow Employee');
  employeeId = id;
  await addSalaryVersion(page);
  await seedAttendance(page, ctx, id, '2026-04', 30);
  let runIdCreated: string | null = null;
  const res = await page.request.post(`${API_BASE}/v1/payroll/runs`, {
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': ctx.tenantId,
      'x-user-id': ctx.userId,
      'x-roles': ctx.roles,
    },
    data: { period: { periodStart: '2026-04-01', periodEnd: '2026-04-30', financialYear: '2026-27' } },
  });
  if (res.ok()) {
    const json: any = await res.json();
    runIdCreated = json?.runId ?? json?.id ?? json?.run?.runId ?? null;
  } else {
    const listRes = await page.request.get(`${API_BASE}/v1/payroll/runs`, {
      headers: { 'x-tenant-id': ctx.tenantId, 'x-user-id': ctx.userId, 'x-roles': ctx.roles },
    });
    const list: any = await listRes.json();
    const runs = Array.isArray(list?.items) ? list.items : Array.isArray(list) ? list : [];
    const existing = runs.find((r: any) => r.periodYear === 2026 && r.periodMonth === 4);
    runIdCreated = existing?.runId ?? existing?.id ?? null;
  }
  if (!runIdCreated) throw new Error('run creation returned no id');
  runId = runIdCreated;
  await waitForRun(page, ctx, runId);
  await page.close();
});

test('overflow: document width never exceeds viewport', async ({ page }) => {
  test.setTimeout(300_000);
  const ctx = loadContext('ui-overflow');
  await login(page, ctx);
  const allRoutes = [...ROUTES, '/payroll/runs/:id', '/employees/:id/onboarding'];
  const wide: string[] = [];
  const measurements: Record<string, Record<number, number>> = {};
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    for (const route of allRoutes) {
      const url =
        route === '/payroll/runs/:id'
          ? `/payroll/runs/${runId}`
          : route === '/employees/:id/onboarding'
            ? `/employees/${employeeId}/onboarding`
            : route;
      await page.goto(url);
      await page.waitForLoadState('networkidle').catch(() => {});
      const overflow = await page.evaluate(() => {
        const doc = document.documentElement;
        return doc.scrollWidth - doc.clientWidth;
      });
      measurements[url] = measurements[url] ?? {};
      measurements[url]![width] = overflow;
      if (overflow !== 0) {
        const culprit = await page.evaluate(() => {
          const limit = document.documentElement.clientWidth;
          let worst = '';
          let worstWidth = 0;
          for (const el of Array.from(document.querySelectorAll('body *'))) {
            const rect = (el as Element).getBoundingClientRect();
            if (rect.right > limit + 1 && rect.width > worstWidth) {
              worstWidth = rect.width;
              worst = `${el.tagName.toLowerCase()}${(el as Element).className ? `.${String((el as Element).className).split(' ')[0]}` : ''}`;
            }
          }
          return `${worst} (${Math.round(worstWidth)}px)`;
        });
        wide.push(`${url} @${width}px: ${overflow}px - ${culprit}`);
      }
    }
  }
  // eslint-disable-next-line no-console
  console.log('OVERFLOW_MEASUREMENTS=' + JSON.stringify(measurements));
  expect(wide, `horizontal overflow:\n${wide.join('\n')}`).toEqual([]);
});
