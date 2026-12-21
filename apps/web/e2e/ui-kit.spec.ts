import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

/**
 * The shared dialog's keyboard contract, in a real browser.
 *
 * A focus trap is one of those behaviours that is easy to claim and hard to
 * prove: the markup looks right whether or not focus ever moves, and Escape
 * "works" in a story nobody ran. This journey proves all three claims:
 *
 *   1. opening the dialog moves focus INTO it,
 *   2. Escape closes it,
 *   3. focus RETURNS to the button that opened it.
 *
 * It also proves the toast is a live region, because a message a screen
 * reader never announces is a message only sighted users get.
 */
test('a dialog traps focus, closes on Escape and gives focus back', async ({ page }) => {
  const ctx = loadContext('ui-kit');
  await login(page, ctx);

  await page.goto('/setup/departments');
  const trigger = page.getByRole('button', { name: 'New department' }).first();
  await trigger.click();

  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();

  // Focus moved into the dialog: the first focusable control is its close
  // button. This is the claim, not the markup.
  await expect(dialog.getByRole('button', { name: 'Close dialog' })).toBeFocused();

  // Tab stays inside: from the last focusable back to the first.
  const focusable = dialog.locator(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  );
  const count = await focusable.count();
  for (let i = 0; i < count; i++) await page.keyboard.press('Tab');
  await expect(focusable.first()).toBeFocused();

  // Escape closes it and focus goes back to the trigger.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  // The toast is announced: it is a live region with the message in it.
  await trigger.click();
  await dialog.getByLabel('Name').fill(`E2E Live Region ${Date.now()}`);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Department created.' })).toBeVisible({
    timeout: 15_000,
  });
});
