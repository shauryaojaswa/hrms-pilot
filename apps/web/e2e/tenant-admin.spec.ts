import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

test('tenant admin binds, changes and deactivates users', async ({ page }) => {
  const ctx = loadContext('setup');
  await login(page, ctx);

  await page.goto('/admin');
  await expect(page.getByRole('heading', { name: 'Tenant administration' })).toBeVisible();

  const uid = crypto.randomUUID();

  // bind - roles are a checkbox list with a description, not a free-text string
  await page.getByRole('button', { name: /Bind user/i }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('User id (Cognito sub)').fill(uid);
  await dialog.getByLabel('Full name').fill('E2E Bound User');
  await dialog.getByLabel('Email').fill('bound@example.com');
  await dialog.getByRole('checkbox', { name: /HR view/ }).check();
  await page.getByRole('dialog').getByRole('button', { name: /^Bind$/i }).click();
  await expect(page.getByText('E2E Bound User').first()).toBeVisible({ timeout: 15_000 });

  // change role - a dialog with the same checkbox list instead of window.prompt
  const row = page.getByRole('row', { name: /E2E Bound User/ });
  await row.getByRole('button', { name: /Role/i }).click();
  const roleDialog = page.getByRole('dialog');
  await roleDialog.getByRole('checkbox', { name: /HR write/ }).check();
  await roleDialog.getByRole('button', { name: 'Save roles' }).click();
  // The roles are CHIPS now - one key per chip - so the journey asks for the
  // two keys it saved, on the row it changed, rather than for the comma-joined
  // string the old table printed.
  await expect(row.getByText('hr.view')).toBeVisible({ timeout: 15_000 });
  await expect(row.getByText('hr.write')).toBeVisible({ timeout: 15_000 });

  // deactivate - a destructive change asks first
  await row.getByRole('button', { name: /Deactivate/i }).click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Deactivate' }).click();
  await expect(page.getByText('Disabled').first()).toBeVisible({ timeout: 15_000 });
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
