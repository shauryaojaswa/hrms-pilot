import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { loadContext, login, createEmployee, addSalaryVersion, seedAttendance, waitForRun, API_BASE } from './helper';
import pg from 'pg';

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

let runId = '';
let employeeId = '';

test.beforeAll(async ({ browser }) => {
  const ctx = loadContext('ui-axe');
  const page = await browser.newPage();
  await login(page, ctx);
  // seed a real employee + salary + attendance + payroll run
  const { id } = await createEmployee(page, 'AXE', 'Axe Employee');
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
      headers: {
        'x-tenant-id': ctx.tenantId,
        'x-user-id': ctx.userId,
        'x-roles': ctx.roles,
      },
    });
    const list: any = await listRes.json();
    const runs = Array.isArray(list?.items) ? list.items : Array.isArray(list) ? list : [];
    const existing = runs.find((r: any) => r.periodYear === 2026 && r.periodMonth === 4);
    runIdCreated = existing?.runId ?? existing?.id ?? null;
  }
  if (!runIdCreated) throw new Error('run creation returned no id');
  runId = runIdCreated;
  await waitForRun(page, ctx, runId);
  await waitForRun(page, ctx, runId);
  await page.close();
});

function withRunId(path: string): string {
  if (path === '/payroll/runs/:id') return `/payroll/runs/${runId}`;
  if (path === '/employees/:id/onboarding') return `/employees/${employeeId}/onboarding`;
  return path;
}

test('axe: signed in, zero violations on every route', async ({ page }) => {
  const ctx = loadContext('ui-axe');
  await login(page, ctx);
  const allRoutes = [...ROUTES, '/payroll/runs/:id', '/employees/:id/onboarding'];
  const findings: string[] = [];
  for (const route of allRoutes) {
    const url = withRunId(route);
    await page.goto(url);
    await page.waitForLoadState('networkidle').catch(() => {});
    const results = await new AxeBuilder({ page }).analyze();
    for (const violation of results.violations) {
      for (const node of violation.nodes) {
        findings.push(
          `${url}: ${violation.id} [${violation.impact}] - ${violation.help} :: ${node.target.join(' ')} :: ${node.html}`,
        );
      }
    }
  }
  expect(findings, `axe violations (signed in):\n${findings.join('\n')}`).toEqual([]);
});

const PUBLIC_ROUTES = ['/', '/login', '/about', '/contact', '/privacy', '/onboarding', '/this-route-does-not-exist'];

test('axe: signed out, zero violations on public routes', async ({ page }) => {
  await page.goto('/login');
  await page.evaluate(() => localStorage.clear());
  await page.goto('/login');
  const findings: string[] = [];
  for (const route of PUBLIC_ROUTES) {
    await page.goto(route);
    await page.waitForLoadState('networkidle').catch(() => {});
    const results = await new AxeBuilder({ page }).analyze();
    for (const violation of results.violations) {
      for (const node of violation.nodes) {
        findings.push(
          `${route}: ${violation.id} [${violation.impact}] - ${violation.help} :: ${node.target.join(' ')} :: ${node.html}`,
        );
      }
    }
  }
  expect(findings, `axe violations (signed out):\n${findings.join('\n')}`).toEqual([]);
});
