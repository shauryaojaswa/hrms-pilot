import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

test('tenant admin binds, changes and deactivates users', async ({ page }) => {
  const ctx = loadContext('setup');
  await login(page, ctx);

  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: 'Tenant administration' })).toBeVisible();

  const uid = crypto.randomUUID();

  // bind
  await page.getByRole('button', { name: /Bind user/i }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('User id (Cognito sub)').fill(uid);
  await dialog.getByLabel('Full name').fill('E2E Bound User');
  await dialog.getByLabel('Email').fill('bound@example.com');
  await dialog.getByLabel('Roles (comma separated)').fill('hr.view');
  await page.getByRole('dialog').getByRole('button', { name: /Bind/i }).click();
  await expect(page.getByText('E2E Bound User').first()).toBeVisible({ timeout: 15_000 });

  // change role
  const row = page.getByRole('row', { name: /E2E Bound User/ });
  page.on('dialog', async (d) => { await d.accept('hr.view,hr.write'); });
  await row.getByRole('button', { name: /Role/i }).click();
  await expect(page.getByText('hr.view, hr.write').first()).toBeVisible({ timeout: 15_000 });

  // deactivate
  await row.getByRole('button', { name: /Deactivate/i }).click();
  await expect(page.getByText('DISABLED').first()).toBeVisible({ timeout: 15_000 });
});

test('a user without admin role is refused', async ({ page }) => {
  const ctx = loadContext('setup');
  await page.goto('/login');
  await page.getByLabel('Tenant UUID').fill(ctx.tenantId);
  await page.getByLabel('User UUID').fill(ctx.userId);
  await page.getByLabel('Roles (comma separated)').fill('hr.view');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL('/');
  await page.goto('/admin');
  await expect(page.getByText(/do not have permission/i)).toBeVisible({ timeout: 20_000 });
});
