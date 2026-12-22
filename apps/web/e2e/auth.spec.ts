import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

test('unauthenticated visit to / redirects to /login', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/login/);
});

test('dev sign-in works', async ({ page }) => {
  const ctx = loadContext('auth');
  await login(page, ctx);
  await expect(page).toHaveURL('/');
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
});

test('sign-out returns to /login', async ({ page }) => {
  const ctx = loadContext('auth');
  await login(page, ctx);

  // The sign-out button clears the identity the browser holds. It lives in the
  // ACCOUNT menu now - the name, the roles and the way out are one control -
  // so the journey opens the menu before it can sign out.
  await page.getByRole('button', { name: 'Your account' }).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login/);

  // And the app is closed again: without an identity the API refuses the
  // request, so the app sends the user back to the sign-in page.
  await page.goto('/');
  await expect(page).toHaveURL(/\/login/);
});
