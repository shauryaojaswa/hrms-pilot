import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

test('unauthenticated visit to / redirects to /login', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/login/);
});

test('dev sign-in works', async ({ page }) => {
  const ctx = loadContext();
  await login(page, ctx);
  await expect(page).toHaveURL('/');
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
});

test('sign-out returns to /login', async ({ page }) => {
  const ctx = loadContext();
  await login(page, ctx);
  await page.evaluate(() => localStorage.clear());
  await page.goto('/');
  await expect(page).toHaveURL(/\/login/);
});
