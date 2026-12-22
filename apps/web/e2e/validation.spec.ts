import { test, expect } from '@playwright/test';
import { loadContext, login, createEmployee } from './helper';

/**
 * Before the month is run, the tool must say what is wrong with the data.
 *
 * This is the journey a client actually uses when they are onboarding 200
 * people: "what will refuse my run, and what do I do about it?". The report
 * must name the employee, use the SAME severity the run would use (a BLOCKER
 * is something that refuses the run), and say what to do - not merely that
 * something is wrong.
 */
test('the pre-flight report says what is wrong, by name, before the month runs', async ({ page }) => {
  const ctx = loadContext('validation');
  await login(page, ctx);

  // An employee on the payroll with NO salary version: the run will refuse
  // it, so the report must say so before the run is attempted.
  const { code } = await createEmployee(page, 'VAL', 'Pre-flight Employee');

  await page.goto('/validation');
  await expect(page.getByRole('heading', { name: 'Pre-flight validation' })).toBeVisible();

  // `exact` matters: the shell's period selector is labelled "Period
  // selector", and a locator that matches both is a locator that fails for
  // reasons that have nothing to do with the product.
  await page.getByLabel('Period', { exact: true }).fill('2026-04');
  // The action names the month it will check - "Check April 2026" - so a
  // check can never be mistaken for another month's.
  await page.getByRole('button', { name: /^Check / }).click();

  // The report names the employee.
  await expect(page.getByText(code, { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  // The finding is the one that would refuse the run.
  await expect(page.getByText('NO_SALARY_VERSION').first()).toBeVisible({ timeout: 30_000 });
  // And it is a BLOCKER, the same severity the run itself would use.
  await expect(page.getByText('BLOCKER').first()).toBeVisible();
  // It says what to DO, not only what is wrong.
  await expect(page.getByText(/salary version/i).first()).toBeVisible();

  // The summary counts the employee as not ready.
  await expect(page.getByText(/Not ready:\s*[1-9]/).first()).toBeVisible({ timeout: 20_000 });

  // The report is kept: running it again shows the history.
  await page.getByRole('button', { name: 'History' }).click();
  await expect(page.getByText('2026-04').first()).toBeVisible({ timeout: 20_000 });
});
