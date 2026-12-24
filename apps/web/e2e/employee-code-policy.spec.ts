import { test, expect } from '@playwright/test';
import { loadContext, login, API_BASE } from './helper';
import pg from 'pg';

test.describe.configure({ mode: 'serial' });

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

test('configures the per-company employee code rule via UI and proves isolation and default-off manual behaviour', async ({ page }) => {
  const ctx = loadContext('employee-code-policy');
  await login(page, ctx);

  await page.goto('/setup/employee-code');
  await expect(page.getByRole('heading', { name: 'Employee code rule' })).toBeVisible();
  await expect(page.getByLabel('Enable automatic employee codes')).not.toBeChecked();

  await page.getByLabel('Code pattern', { exact: true }).fill('EMP-{SEQ:4}');
  await page.getByLabel('Starting next sequence', { exact: true }).fill('7');
  await page.getByLabel('Apply to manual employee form', { exact: true }).check();
  await page.getByLabel('Apply to Excel employee import', { exact: true }).check();
  await page.getByLabel('Enable automatic employee codes', { exact: true }).check();

  await expect(page.getByText(/Example next code:/)).toContainText('EMP-0007');

  await page.getByRole('button', { name: 'Save employee code policy' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Employee code policy saved' })).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByText(/Example next code:/)).toContainText('EMP-0007');

  await page.goto('/setup/employee-code');
  await expect(page.getByLabel('Enable automatic employee codes')).toBeChecked();
  await expect(page.getByLabel('Code pattern', { exact: true })).toHaveValue('EMP-{SEQ:4}');
  await expect(page.getByLabel('Starting next sequence', { exact: true })).toHaveValue('7');

  await page.getByLabel('Code pattern', { exact: true }).fill('BAD-{SEQ:0}');
  await page.getByRole('button', { name: 'Save employee code policy' }).click();
  await expect(page.getByRole('alert').filter({ hasText: /pattern|SEQ|invalid/i })).toBeVisible({
    timeout: 20_000,
  });

  await page.getByLabel('Code pattern', { exact: true }).fill('EMP-{SEQ:4}');
  await page.getByRole('button', { name: 'Save employee code policy' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Employee code policy saved' })).toBeVisible({
    timeout: 20_000,
  });

  const getRes = await page.request.get(`${API_BASE}/v1/employee-code-policy`, {
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': ctx.tenantId,
      'x-user-id': ctx.userId,
      'x-roles': ctx.roles,
    },
  });
  expect(getRes.ok()).toBeTruthy();
  const policy = await getRes.json();
  expect(policy.enabled).toBe(true);
  expect(policy.pattern).toBe('EMP-{SEQ:4}');

  const owner = new pg.Client({ connectionString: OWNER_URL });
  await owner.connect();
  let secondTenantId: string | null = null;
  try {
    const { rows } = await owner.query(`SELECT provision_tenant($1) AS id`, [
      `it_ecp_ui_iso_${Date.now()}`,
    ]);
    secondTenantId = rows[0].id as string;
    const isoRes = await page.request.get(`${API_BASE}/v1/employee-code-policy`, {
      headers: {
        'content-type': 'application/json',
        'x-tenant-id': secondTenantId,
        'x-user-id': ctx.userId,
        'x-roles': ctx.roles,
      },
    });
    expect(isoRes.ok()).toBeTruthy();
    const isoPolicy = await isoRes.json();
    expect(isoPolicy.enabled).toBe(false);
  } finally {
    if (secondTenantId) {
      await owner.query('SELECT purge_tenant($1)', [secondTenantId]).catch(() => undefined);
    }
    await owner.end();
  }
});

test('auto-generates employee codes via the manual create API path and respects applyToManualCreate', async ({ page }) => {
  const ctx = loadContext('employee-code-policy');
  await login(page, ctx);

  await page.goto('/setup/employee-code');
  await page.getByLabel('Code pattern', { exact: true }).fill('API-{SEQ:4}');
  await page.getByLabel('Starting next sequence', { exact: true }).fill('20');
  await page.getByLabel('Apply to manual employee form', { exact: true }).check();
  await page.getByLabel('Enable automatic employee codes', { exact: true }).check();
  await page.getByRole('button', { name: 'Save employee code policy' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Employee code policy saved' })).toBeVisible({
    timeout: 20_000,
  });

  const headers = {
    'content-type': 'application/json',
    'x-tenant-id': ctx.tenantId,
    'x-user-id': ctx.userId,
    'x-roles': ctx.roles,
  };
  const baseBody = {
    fullName: 'Auto Code One',
    locationId: ctx.locationId,
  };

  const r1 = await page.request.post(`${API_BASE}/v1/employees`, { headers, data: baseBody });
  expect(r1.status()).toBe(201);
  const j1 = await r1.json();
  expect(j1.employeeCode).toBe('API-0020');

  const r2 = await page.request.post(`${API_BASE}/v1/employees`, {
    headers,
    data: { ...baseBody, fullName: 'Auto Code Two' },
  });
  expect(r2.status()).toBe(201);
  const j2 = await r2.json();
  expect(j2.employeeCode).toBe('API-0021');

  await page.goto('/setup/employee-code');
  await page.getByLabel('Apply to manual employee form', { exact: true }).uncheck();
  await page.getByRole('button', { name: 'Save employee code policy' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Employee code policy saved' })).toBeVisible({
    timeout: 20_000,
  });

  const r3 = await page.request.post(`${API_BASE}/v1/employees`, {
    headers,
    data: { ...baseBody, fullName: 'Auto Code Three' },
  });
  expect(r3.status()).toBe(400);
});
