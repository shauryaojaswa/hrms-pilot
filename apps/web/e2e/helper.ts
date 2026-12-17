import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';

export interface TestContext {
  tenantId: string;
  userId: string;
  roles: string;
  legalEntityId: string;
  locationId: string;
}

export function loadContext(): TestContext {
  const raw = readFileSync(join(__dirname, '.test-context.json'), 'utf8');
  return JSON.parse(raw) as TestContext;
}

export async function login(page: Page, ctx: TestContext) {
  await page.goto('/login');
  await page.getByLabel('Tenant UUID').fill(ctx.tenantId);
  await page.getByLabel('User UUID').fill(ctx.userId);
  await page.getByLabel('Roles (comma separated)').fill(ctx.roles);
  await page.getByRole('button', { name: 'Sign in' }).click();
  // A client-side route change never fires a new load event, so waitForURL's
  // default waitUntil ('load') can hang. The auto-retrying assertion is the
  // robust idiom for SPA navigations.
  await expect(page).toHaveURL('/');
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible({ timeout: 20_000 });
}

/** Click the Save button inside the open dialog, scoped to that dialog. */
export async function saveInDialog(page: Page) {
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /^save$/i }).click();
}

export async function logout(page: Page) {
  await page.evaluate(() => {
    localStorage.clear();
  });
  await page.goto('/login');
}
