import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

test('create department and designation through UI', async ({ page }) => {
  const ctx = loadContext();
  await login(page, ctx);

  const deptName = `E2E Dept ${Date.now()}`;
  await page.goto('/setup/departments');
  await page.getByRole('button', { name: 'New department' }).click();
  await page.getByLabel('Name').fill(deptName);
  await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Save');
    (btn as HTMLButtonElement)?.click();
  });
  await expect(page.getByRole('dialog')).toBeHidden({ timeout: 15000 });
  await expect(page.getByText(deptName)).toBeVisible();

  const desigName = `E2E Desig ${Date.now()}`;
  await page.goto('/setup/designations');
  await page.getByRole('button', { name: /New designation/i }).click();
  await page.getByLabel('Name').fill(desigName);
  await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Save');
    (btn as HTMLButtonElement)?.click();
  });
  await expect(page.getByRole('dialog')).toBeHidden({ timeout: 15000 });
  await expect(page.getByText(desigName)).toBeVisible();
});