import { test, expect } from '@playwright/test';
import pg from 'pg';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadContext, login, createEmployee, addSalaryVersion, seedAttendance, waitForRun, API_BASE } from './helper';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

/**
 * The PIXEL diff runs only where the baseline was taken.
 *
 * A baseline is one machine's pixels: a Windows baseline can never match a
 * Linux CI runner, so comparing there fails for a reason that has nothing to
 * do with the design - and a gate that fails for the wrong reason is a gate
 * people learn to ignore. The marker says where the baseline came from;
 * elsewhere the BEHAVIOURAL assertion still runs, because the screenshot is
 * the evidence and the assertion is the gate.
 */
const PLATFORM_MARKER = join(__dirname, '__screenshots__', '.platform');
const baselinePlatform = existsSync(PLATFORM_MARKER) ? readFileSync(PLATFORM_MARKER, 'utf8').trim() : '';
const pixelsComparable = baselinePlatform.length > 0 && baselinePlatform === process.platform;

let runId = '';
let employeeId = '';
let boundUserId = '';

test.beforeAll(async ({ browser }) => {
  const ctx = loadContext('ui-visual');
  const page = await browser.newPage();
  await login(page, ctx);
  const { id } = await createEmployee(page, 'VIS', 'Visual Employee');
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

  // bind an employee user for self screens
  const owner = new pg.Client({ connectionString: OWNER_URL });
  await owner.connect();
  boundUserId = crypto.randomUUID();
  await owner.query('INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,$3,$4)', [
    ctx.tenantId,
    boundUserId,
    'Visual Employee',
    `visual-${boundUserId}@test.com`,
  ]);
  await owner.query('INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)', [
    ctx.tenantId,
    boundUserId,
    employeeId,
    [],
  ]);
  await owner.end();
  await page.close();
});

async function loginEmployee(page: any, ctx: any) {
  await page.goto('/login');
  await page.evaluate(() => localStorage.clear());
  await page.goto('/login');
  await page.getByLabel('Tenant UUID').fill(ctx.tenantId);
  await page.getByLabel('User UUID').fill(boundUserId);
  await page.getByLabel('Roles (comma separated)').fill('');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL('/');
}

async function loginOperator(page: any) {
  const ctx = loadContext('ui-visual');
  await login(page, ctx);
}

const maskSelectors = (page: any) => [
  page.locator('.mono'),
  page.locator('time'),
  page.getByText(/\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}/),
];

test.describe('visual baselines', () => {
  const ctx = loadContext('ui-visual');

  async function snap(page: any, name: string, width: number, assertFn: () => Promise<void>) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await assertFn();
    if (!pixelsComparable) {
      // The baseline belongs to another platform: the behaviour above is the
      // gate here, and the pixels are compared where they were taken.
      return;
    }
    await expect(page).toHaveScreenshot(`${name}-${width}.png`, {
      mask: maskSelectors(page),
      fullPage: true,
      animations: 'disabled',
      maxDiffPixelRatio: 0.05,
      threshold: 0.3,
    });
  }

  test('dashboard', async ({ page }) => {
    await loginOperator(page);
    for (const w of [1280, 390]) {
      await page.goto('/');
      await page.waitForLoadState('networkidle').catch(() => {});
      await snap(page, 'dashboard', w, async () => {
        await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
      });
    }
  });

  test('payroll list', async ({ page }) => {
    await loginOperator(page);
    for (const w of [1280, 390]) {
      await page.goto('/payroll');
      await page.waitForLoadState('networkidle').catch(() => {});
      await snap(page, 'payroll-list', w, async () => {
        await expect(page.getByRole('heading', { name: 'Payroll runs' })).toBeVisible();
      });
    }
  });

  test('payroll run detail', async ({ page }) => {
    await loginOperator(page);
    for (const w of [1280, 390]) {
      await page.goto(`/payroll/runs/${runId}`);
      await page.waitForLoadState('networkidle').catch(() => {});
      await snap(page, 'payroll-run-detail', w, async () => {
        await expect(page.getByRole('group', { name: 'Run status' })).toBeVisible();
      });
    }
  });

  test('attendance overview', async ({ page }) => {
    await loginOperator(page);
    for (const w of [1280, 390]) {
      await page.goto('/attendance');
      await page.waitForLoadState('networkidle').catch(() => {});
      await snap(page, 'attendance-overview', w, async () => {
        await expect(page.getByRole('heading', { name: /attendance/i }).first()).toBeVisible();
      });
    }
  });

  test('attendance import', async ({ page }) => {
    await loginOperator(page);
    for (const w of [1280, 390]) {
      await page.goto('/attendance/import');
      await page.waitForLoadState('networkidle').catch(() => {});
      await snap(page, 'attendance-import', w, async () => {
        await expect(page.getByRole('heading', { name: 'Import attendance' })).toBeVisible();
      });
    }
  });

  test('employees list', async ({ page }) => {
    await loginOperator(page);
    for (const w of [1280, 390]) {
      await page.goto('/employees');
      await page.waitForLoadState('networkidle').catch(() => {});
      await snap(page, 'employees-list', w, async () => {
        await expect(page.getByRole('heading', { name: /employees/i }).first()).toBeVisible();
      });
    }
  });

  test('employee detail', async ({ page }) => {
    await loginOperator(page);
    for (const w of [1280, 390]) {
      await page.goto(`/employees/${employeeId}`);
      await page.waitForLoadState('networkidle').catch(() => {});
      await snap(page, 'employee-detail', w, async () => {
        await expect(page.getByText('Visual Employee').first()).toBeVisible();
      });
    }
  });

  test('leave', async ({ page }) => {
    await loginOperator(page);
    for (const w of [1280, 390]) {
      await page.goto('/leave');
      await page.waitForLoadState('networkidle').catch(() => {});
      await snap(page, 'leave', w, async () => {
        await expect(page.getByRole('heading', { name: /leave/i }).first()).toBeVisible();
      });
    }
  });

  test('manager', async ({ page }) => {
    await loginOperator(page);
    for (const w of [1280, 390]) {
      await page.goto('/manager');
      await page.waitForLoadState('networkidle').catch(() => {});
      await snap(page, 'manager', w, async () => {
        await expect(page.getByRole('heading', { name: 'My team' })).toBeVisible();
      });
    }
  });

  test('self home', async ({ page }) => {
    await loginEmployee(page, ctx);
    for (const w of [1280, 390]) {
      await page.goto('/self');
      await page.waitForLoadState('networkidle').catch(() => {});
      await snap(page, 'self-home', w, async () => {
        await expect(page.getByRole('heading', { name: /hello/i })).toBeVisible();
      });
    }
  });

  test('self payslips', async ({ page }) => {
    await loginEmployee(page, ctx);
    for (const w of [1280, 390]) {
      await page.goto('/self/payslips');
      await page.waitForLoadState('networkidle').catch(() => {});
      await snap(page, 'self-payslips', w, async () => {
        await expect(page.getByRole('heading', { name: 'Payslips' }).first()).toBeVisible();
      });
    }
  });

  test('login', async ({ page }) => {
    await page.goto('/login');
    await page.evaluate(() => localStorage.clear());
    await page.goto('/login');
    for (const w of [1280, 390]) {
      await page.setViewportSize({ width: w, height: w === 390 ? 844 : 900 });
      await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
      await expect(page).toHaveScreenshot(`login-${w}.png`, {
        mask: maskSelectors(page),
        fullPage: true,
        animations: 'disabled',
        maxDiffPixelRatio: 0.05,
        threshold: 0.3,
      });
    }
  });
});
