import { test, expect } from '@playwright/test';
import { API_BASE, employeeIdFromUrl, fillAndCheck, loadContext, login } from './helper';

/**
 * THE MANUAL FORM USES THE COMPANY'S OWN FIELD SET.
 *
 * A company defines the fields its employees carry (O2); the manual form
 * renders them, and a draft is a draft - a name and a code, nothing invented.
 *
 * WHAT IS TRUE OF THE API, AND SO ASSERTED HERE:
 *   - `required_to_save` is enforced by the API on EVERY create, draft or not.
 *     A company that marked a field compulsory meant compulsory; "save as
 *     draft" does not bypass it.
 *   - `required_for_payroll` is metadata: the API does not block on it. The
 *     form uses it to hold back a FULL save and offer "Save as draft" instead.
 *   - A draft's omitted date of birth, gender and work location are stored as
 *     NULL, never as a default date or the first location.
 */

async function createDefinition(
  ctx: ReturnType<typeof loadContext>,
  body: Record<string, unknown>,
): Promise<void> {
  const response = await fetch(`${API_BASE}/v1/employee-fields`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': ctx.tenantId,
      'x-user-id': ctx.userId,
      'x-roles': 'hr.view,hr.write',
    },
    body: JSON.stringify(body),
  });
  if (response.status !== 201) {
    throw new Error(`could not seed a field definition (${response.status}): ${await response.text()}`);
  }
}

test('the form renders company fields, saves a draft with no invented facts, and offers the existing record on a duplicate code', async ({
  page,
}) => {
  const ctx = loadContext('employee-fields');
  await createDefinition(ctx, {
    fieldKey: 'blood_group',
    label: 'Blood group',
    section: 'PERSONAL',
    dataType: 'SELECT',
    options: ['A+', 'B+', 'O+'],
    sortOrder: 500,
  });
  await createDefinition(ctx, {
    fieldKey: 'medical_fitness',
    label: 'Medical fitness required for payroll',
    section: 'EMPLOYMENT',
    dataType: 'TEXT',
    requiredForPayroll: true,
    sortOrder: 501,
  });

  await login(page, ctx);
  await page.goto('/employees/new');

  // Both company-defined fields render with the labels the company chose.
  const blood = page.getByLabel('Blood group');
  await expect(blood).toBeVisible();
  await blood.selectOption('O+');

  const payrollOnly = page.getByLabel('Medical fitness required for payroll');
  await expect(payrollOnly).toBeVisible();

  // A full save asks for the required-for-payroll field; a draft does not.
  const code = `O3-${Date.now()}`;
  await fillAndCheck(page, page.getByLabel('Employee code'), code, 'Employee code');
  await fillAndCheck(page, page.getByLabel('Full name'), 'Draft Only Person', 'Full name');
  await page.getByRole('button', { name: 'Create employee' }).first().click();
  await expect(page.getByText(/Medical fitness required for payroll is needed for payroll/)).toBeVisible();
  await expect(page).toHaveURL('/employees/new');

  // Save as draft: it saves, and the omitted date of birth and location are
  // NULL on the API's own answer - never today's date or the first location.
  const created = page.waitForResponse(
    (response) => response.url().endsWith('/v1/employees') && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Save as draft' }).click();
  const savedBody = (await (await created).json()) as {
    id: string;
    status: string;
    dateOfBirth: string | null;
    gender: string | null;
    locationId: string | null;
    customFields: Record<string, unknown>;
  };
  expect(savedBody.status).toBe('DRAFT');
  expect(savedBody.dateOfBirth).toBeNull();
  expect(savedBody.gender).toBeNull();
  expect(savedBody.locationId).toBeNull();
  expect(savedBody.customFields.blood_group).toBe('O+');

  await expect(page).toHaveURL(new RegExp(`/employees/${savedBody.id}$`));
  // The detail page shows the company's field value under its label.
  await expect(page.getByText('Blood group', { exact: true })).toBeVisible();
  await expect(page.getByText('O+', { exact: true })).toBeVisible();

  // A second employee with the same code opens the duplicate dialog.
  await page.goto('/employees/new');
  await fillAndCheck(page, page.getByLabel('Employee code'), code, 'Employee code');
  await fillAndCheck(page, page.getByLabel('Full name'), 'Duplicate Person', 'Full name');
  await page.getByRole('button', { name: 'Save as draft' }).click();

  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Employee code already exists')).toBeVisible();
  await expect(dialog.getByText(code, { exact: true })).toBeVisible();

  await dialog.getByRole('button', { name: 'Open existing employee' }).click();
  await expect(page).toHaveURL(new RegExp(`/employees/${savedBody.id}$`));
  expect(employeeIdFromUrl(page)).toBe(savedBody.id);
});

test('a field the company marked required to save blocks even a draft', async ({ page }) => {
  const ctx = loadContext('employee-fields');
  await createDefinition(ctx, {
    fieldKey: 'statutory_card',
    label: 'Statutory card number',
    section: 'IDENTITY',
    dataType: 'TEXT',
    requiredToSave: true,
    sortOrder: 502,
  });

  await login(page, ctx);
  await page.goto('/employees/new');

  // Wait for the company's definitions to finish loading (the field itself
  // must be on screen) before pressing Save: clicking earlier validated
  // against an empty definition list and fell through to the API's 400,
  // which is a different message - a race, not a product bug.
  // Role + accessible name, not getByLabel exact: Field appends an aria-hidden
  // '*' to a required label, so label.textContent ends with '*' while the
  // accessible name is the label's words alone.
  await expect(
    page.getByRole('textbox', { name: 'Statutory card number', exact: true }),
  ).toBeVisible({ timeout: 15_000 });
  await fillAndCheck(page, page.getByLabel('Employee code'), `REQ-${Date.now()}`, 'Employee code');
  await fillAndCheck(page, page.getByLabel('Full name'), 'Needs Required Field', 'Full name');

  const writes: number[] = [];
  page.on('response', (response) => {
    if (response.url().endsWith('/v1/employees') && response.request().method() === 'POST') {
      writes.push(response.status());
    }
  });

  await page.getByRole('button', { name: 'Save as draft' }).click();
  await expect(
    page.getByText('Statutory card number is required.', { exact: true }),
  ).toBeVisible({ timeout: 15_000 });
  // The form stopped it locally: nothing was written.
  expect(writes).toEqual([]);
  expect(page.url()).toContain('/employees/new');
});
