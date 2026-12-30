import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

/**
 * Mobile / keyboard UX of the password-protected Delete company confirmation:
 * opening it from far down a phone list scrolls it into view, moves focus into
 * the password input, and Cancel / Escape close it with focus restored to the
 * trigger and zero network mutations.
 */
const CURRENT_ID = '11111111-1111-4111-8111-000000000001';
const SECOND_ID = '22222222-2222-4222-8222-000000000002';

const COMPANIES = [
  {
    tenantId: CURRENT_ID,
    tenantName: 'Sharma Textiles Pvt Ltd',
    roles: ['hr.view', 'hr.write'],
    userId: 'u-op-1',
    headcount: 42,
    lastRunStatus: null,
    lastRunAt: null,
    createdAt: '2026-12-01T06:00:00.000Z',
  },
  {
    tenantId: SECOND_ID,
    tenantName: 'Kaveri Precision Engineering',
    roles: ['hr.view', 'hr.write'],
    userId: 'u-op-2',
    headcount: 18,
    lastRunStatus: null,
    lastRunAt: null,
    createdAt: '2026-12-02T06:00:00.000Z',
  },
];

async function mount(page: Page): Promise<{ deleteCalls: number }> {
  const state = { deleteCalls: 0 };
  await page.addInitScript((id) => {
    window.localStorage.setItem('hrms.dev.tenantId', id);
    window.localStorage.setItem('hrms.dev.userId', '99999999-9999-4999-8999-000000000099');
    window.localStorage.setItem('hrms.dev.roles', 'hr.view,hr.write');
    window.localStorage.setItem('hrms.dev.operatorSub', 'op-delete-ux-sub');
  }, CURRENT_ID);

  page.on('dialog', (d) => d.dismiss().catch(() => undefined));

  await page.route('**/v1/**', async (route) => {
    if (route.request().method() !== 'GET' && route.request().url().includes('/delete')) {
      state.deleteCalls += 1;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [] }) });
  });
  await page.route('**/v1/auth/tenants', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ current: CURRENT_ID, operator: true, tenants: COMPANIES }),
    });
  });
  await page.route('**/v1/platform/tenants', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ items: COMPANIES }),
    });
  });

  return state;
}

test('mobile: Delete confirmation scrolls into view, focuses password and restores trigger on Cancel/Escape', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const state = await mount(page);
  await page.goto('/companies');
  await expect(page.getByRole('heading', { name: 'Your companies' })).toBeVisible();

  const trigger = page.locator(`button[data-tenant-id="${SECOND_ID}"][aria-label="Delete company"]:visible`);
  await trigger.scrollIntoViewIfNeeded();
  const triggerTopBefore = (await trigger.boundingBox())?.y ?? 0;
  await trigger.click();

  const dialog = page.getByRole('dialog', { name: /confirmation$/ });
  await expect(dialog).toBeVisible();
  const passwordInput = page.locator('#delete-company-password');
  await expect(passwordInput).toBeFocused();

  await expect
    .poll(async () => (await dialog.boundingBox())?.y ?? -9999)
    .toBeGreaterThanOrEqual(0);
  const pwBox = await passwordInput.boundingBox();
  expect(pwBox).not.toBeNull();
  expect(pwBox!.y).toBeGreaterThanOrEqual(0);
  expect(pwBox!.y + pwBox!.height).toBeLessThanOrEqual(844);
  // The dialog actually sits above the trigger and is reachable now.
  expect((await dialog.boundingBox())!.y).toBeLessThan(triggerTopBefore);

  const cancelBtn = dialog.getByRole('button', { name: 'Cancel', exact: true });
  const cancelBox = await cancelBtn.boundingBox();
  expect(cancelBox!.height).toBeGreaterThanOrEqual(44);
  await cancelBtn.click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  // Re-open and close with Escape; password never persists across closes.
  await trigger.click();
  await expect(passwordInput).toBeVisible();
  await passwordInput.fill('TemporaryPass1!');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(passwordInput).toHaveValue('');
  await cancelBtn.click();

  expect(state.deleteCalls).toBe(0);
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  await ctx.close();
});

test('desktop: Delete confirmation opens as accessible dialog and Cancel restores focus', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = await mount(page);
  await page.goto('/companies');
  await expect(page.getByRole('heading', { name: 'Your companies' })).toBeVisible();

  const trigger = page.locator(`button[data-tenant-id="${SECOND_ID}"][aria-label="Delete company"]:visible`);
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: /Kaveri Precision Engineering confirmation/ });
  await expect(dialog).toBeVisible();
  await expect(page.locator('#delete-company-password')).toBeFocused();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(state.deleteCalls).toBe(0);
});
