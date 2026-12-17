import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';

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
  await page.waitForURL('/');
}

export async function logout(page: Page) {
  // clear storage
  await page.evaluate(() => {
    localStorage.clear();
  });
  await page.goto('/login');
}