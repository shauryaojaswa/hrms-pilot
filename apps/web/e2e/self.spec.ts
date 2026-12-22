import { test, expect } from '@playwright/test';
import pg from 'pg';
import { loadContext, login, createEmployee, employeeIdFromUrl } from './helper';

const OWNER_URL = process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

test('self-service shows the employee own details', async ({ page }) => {
  const ctx = loadContext('self');
  await login(page, ctx);

  const { code } = await createEmployee(page, 'SELF', 'Self Service Employee');

  const employeeId = employeeIdFromUrl(page);

  // Bind a dedicated user to this employee through the owner connection.
  const owner = new pg.Client({ connectionString: OWNER_URL });
  await owner.connect();
  const boundUserId = crypto.randomUUID();
  await owner.query(`INSERT INTO users (tenant_id, id, full_name, email) VALUES ($1,$2,$3,$4)`, [
    ctx.tenantId, boundUserId, 'Bound Employee', 'bound@test.com',
  ]);
  await owner.query(`INSERT INTO memberships (tenant_id, user_id, employee_id, roles) VALUES ($1,$2,$3,$4)`, [
    ctx.tenantId, boundUserId, employeeId, [],
  ]);
  await owner.end();

  // Sign in as the bound employee (no HR role).
  await page.evaluate(() => localStorage.clear());
  await page.goto('/login');
  await page.getByLabel('Tenant UUID').fill(ctx.tenantId);
  await page.getByLabel('User UUID').fill(boundUserId);
  await page.getByLabel('Roles (comma separated)').fill('');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL('/');

  await page.goto('/self');
  // The code appears in the card header AND in the record itself, so the
  // journey asks for the exact code - the record's own line - rather than for
  // any element that merely contains it.
  await expect(page.getByText(code, { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Self Service Employee')).toBeVisible({ timeout: 15_000 });
  // Not a JSON dump.
  await expect(page.locator('pre')).toHaveCount(0);
});