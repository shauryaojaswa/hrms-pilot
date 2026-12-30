import { test, expect, type Page } from '@playwright/test';
import {
  API_BASE,
  employeeIdFromUrl,
  loadContext,
  login,
  type TestContext,
} from './helper';

/**
 * THE MANUAL ONBOARDING FORM, RENDERED FROM THE COMPANY'S FIELD SET.
 *
 * One tenant per spec (global setup), so the fields this journey defines are
 * its own. The field set is created through the REAL API - the same
 * endpoints the admin screen uses - not through database fixtures.
 *
 * WHAT IS COVERED
 *  1. the form shows a field the company defined,
 *  2. a name-only draft saves, and the record it creates has no invented
 *     date, gender or location,
 *  3. a payroll-required field blocks a full save but not a draft,
 *  4. a required-to-save field blocks a full save until it is filled,
 *  5. a duplicate employee code opens a dialog that leads to the existing
 *     employee,
 *  6. a retired field is hidden, can be shown, and its value can be cleared.
 *
 * ONE HONEST LIMIT: `requiredToSave` is enforced by the API on DRAFT saves
 * too (POST /v1/employees answers 400 "custom field ... is required" even
 * with status DRAFT - checked against the running API). So the "blocks a
 * full save but not a draft" journey is covered with a `requiredForPayroll`
 * field, which is the kind a draft may leave out. The required-to-save rule
 * is covered by its own full-save block.
 *
 * The tests share one tenant and run in file order (fullyParallel is off).
 */

function headers(ctx: TestContext): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-tenant-id': ctx.tenantId,
    'x-user-id': ctx.userId,
    'x-roles': ctx.roles,
  };
}

/** GET first: the system field set is seeded on the first read. */
async function ensureFieldSet(page: Page, ctx: TestContext) {
  const res = await page.request.get(`${API_BASE}/v1/employee-fields`, { headers: headers(ctx) });
  expect(res.ok(), await res.text()).toBeTruthy();
}

async function createField(page: Page, ctx: TestContext, body: Record<string, unknown>) {
  const res = await page.request.post(`${API_BASE}/v1/employee-fields`, {
    headers: headers(ctx),
    data: body,
  });
  expect(res.ok(), await res.text()).toBeTruthy();
}

async function definitions(page: Page, ctx: TestContext): Promise<any[]> {
  const res = await page.request.get(`${API_BASE}/v1/employee-fields`, { headers: headers(ctx) });
  const json: any = await res.json();
  return json.items ?? [];
}

/** A value for every active required-to-save field, so an API fixture saves. */
function requiredCustomValues(definitions: any[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const d of definitions) {
    if (!d.active || d.isSystem || !d.requiredToSave) continue;
    switch (d.dataType) {
      case 'MULTISELECT':
        out[d.fieldKey] = [d.options[0]];
        break;
      case 'BOOLEAN':
        out[d.fieldKey] = true;
        break;
      case 'NUMBER':
        out[d.fieldKey] = 1;
        break;
      case 'MONEY':
        out[d.fieldKey] = '100';
        break;
      case 'DATE':
        out[d.fieldKey] = '2026-01-01';
        break;
      case 'SELECT':
        out[d.fieldKey] = d.options[0];
        break;
      case 'EMAIL':
        out[d.fieldKey] = 'e2e@example.com';
        break;
      case 'PHONE':
        out[d.fieldKey] = '9999999999';
        break;
      case 'ADDRESS':
        out[d.fieldKey] = {
          permanent: { line1: '1 Test Street', city: 'Mumbai', state: 'MH', pincode: '400001' },
        };
        break;
      default:
        out[d.fieldKey] = 'E2E';
    }
  }
  return out;
}

test("the form shows the company's own field", async ({ page }) => {
  const ctx = loadContext('employee-fields-form');
  await login(page, ctx);
  await ensureFieldSet(page, ctx);
  await createField(page, ctx, {
    fieldKey: 'outlet_name',
    label: 'Outlet name',
    section: 'CUSTOM',
    dataType: 'TEXT',
    helpText: 'The branch this person works at.',
  });

  await page.goto('/employees/new');
  await expect(page.getByLabel('Outlet name')).toBeVisible({ timeout: 20_000 });
});

test('a name-only draft saves and appears with the empty optional fields', async ({ page }) => {
  const ctx = loadContext('employee-fields-form');
  await login(page, ctx);
  const code = `DRAFT-${Date.now()}`;

  await page.goto('/employees/new');
  await page.getByLabel('Employee code').fill(code);
  await page.getByLabel('Full name').fill('Draft Only');
  await page.getByRole('button', { name: 'Save as draft' }).click();

  await expect(page).toHaveURL(/\/employees\/[0-9a-f-]{36}/, { timeout: 30_000 });
  const id = employeeIdFromUrl(page);
  await expect(page.getByText('Draft', { exact: true }).first()).toBeVisible();

  // What was NOT filled was not invented: no today's date, no default gender,
  // no first location. The API record is the honest proof.
  const res = await page.request.get(`${API_BASE}/v1/employees/${id}`, { headers: headers(ctx) });
  const saved: any = await res.json();
  expect(saved.status).toBe('DRAFT');
  expect(saved.dateOfBirth).toBeNull();
  expect(saved.gender).toBeNull();
  expect(saved.dateOfJoining).toBeNull();
  expect(saved.locationId).toBeNull();

  // And the screen says so instead of printing an empty value.
  await expect(page.getByText('Not recorded').first()).toBeVisible();
});

test('a payroll-required field blocks a full save but not a draft', async ({ page }) => {
  const ctx = loadContext('employee-fields-form');
  await login(page, ctx);
  await ensureFieldSet(page, ctx);
  await createField(page, ctx, {
    fieldKey: 'badge_note',
    label: 'Badge note',
    section: 'CUSTOM',
    dataType: 'TEXT',
    requiredForPayroll: true,
  });
  const code = `PAY-${Date.now()}`;

  await page.goto('/employees/new');
  await page.getByLabel('Employee code').fill(code);
  await page.getByLabel('Full name').fill('Payroll Ready');
  await page.getByLabel('Date of birth').fill('1990-01-01');
  await page.getByLabel('Date of joining').fill('2026-04-01');
  await page.locator('select#locationId').waitFor({ timeout: 15_000 });
  await page.getByLabel('Work location').selectOption({ index: 1 });

  await page.getByRole('button', { name: 'Create employee' }).click();
  await expect(
    page.getByText('Badge note is needed for payroll - fill it or save as a draft.'),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/employees\/new/);

  // The same form, saved as a draft: allowed, and nothing was invented for
  // the payroll-only field.
  await page.getByRole('button', { name: 'Save as draft' }).click();
  await expect(page).toHaveURL(/\/employees\/[0-9a-f-]{36}/, { timeout: 30_000 });
  const id = employeeIdFromUrl(page);
  const res = await page.request.get(`${API_BASE}/v1/employees/${id}`, { headers: headers(ctx) });
  const saved: any = await res.json();
  expect(saved.status).toBe('DRAFT');
  expect(saved.customFields?.badge_note).toBeUndefined();
});

test('the duplicate dialog offers the existing employee', async ({ page }) => {
  const ctx = loadContext('employee-fields-form');
  await login(page, ctx);
  await ensureFieldSet(page, ctx);
  const code = `DUP-${Date.now()}`;
  const defs = await definitions(page, ctx);

  // The employee that already holds the code, created through the API with
  // whatever the company currently requires.
  const createRes = await page.request.post(`${API_BASE}/v1/employees`, {
    headers: headers(ctx),
    data: {
      employeeCode: code,
      fullName: 'Existing Employee',
      status: 'DRAFT',
      customFields: requiredCustomValues(defs),
    },
  });
  expect(createRes.ok(), await createRes.text()).toBeTruthy();
  const created: any = await createRes.json();

  await page.goto('/employees/new');
  await page.getByLabel('Employee code').fill(code);
  await page.getByLabel('Full name').fill('Second Employee');
  await page.getByRole('button', { name: 'Save as draft' }).click();

  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await expect(dialog.getByRole('heading', { name: 'Employee code already exists' })).toBeVisible();
  await expect(dialog.getByText(code)).toBeVisible();

  await dialog.getByRole('button', { name: 'Open existing employee' }).click();
  await expect(page).toHaveURL(new RegExp(`/employees/${created.id}`), { timeout: 20_000 });
  await expect(page.getByRole('heading', { name: 'Existing Employee', level: 1 })).toBeVisible();
});

test('a required-to-save field blocks a full save until it is filled', async ({ page }) => {
  const ctx = loadContext('employee-fields-form');
  await login(page, ctx);
  await ensureFieldSet(page, ctx);
  await createField(page, ctx, {
    fieldKey: 'cost_center',
    label: 'Cost center',
    section: 'CUSTOM',
    dataType: 'TEXT',
    requiredToSave: true,
  });

  await page.goto('/employees/new');
  await page.getByLabel('Employee code').fill(`REQ-${Date.now()}`);
  await page.getByLabel('Full name').fill('Required Field');
  await page.getByLabel('Date of birth').fill('1990-01-01');
  await page.getByLabel('Date of joining').fill('2026-04-01');
  await page.locator('select#locationId').waitFor({ timeout: 15_000 });
  await page.getByLabel('Work location').selectOption({ index: 1 });
  // The payroll-required field from the earlier journey is filled, so the
  // only thing missing is the required-to-save one.
  await page.getByLabel('Badge note').fill('B-1');

  await page.getByRole('button', { name: 'Create employee' }).click();
  await expect(page.getByText('Cost center is required.')).toBeVisible();
  await expect(page).toHaveURL(/\/employees\/new/);

  await page.getByLabel('Cost center').fill('CC-1');
  await page.getByRole('button', { name: 'Create employee' }).click();
  await expect(page).toHaveURL(/\/employees\/[0-9a-f-]{36}/, { timeout: 30_000 });
});

test('a retired field is hidden, can be shown, and its value can be cleared', async ({ page }) => {
  const ctx = loadContext('employee-fields-form');
  await login(page, ctx);
  await ensureFieldSet(page, ctx);
  const defs = await definitions(page, ctx);

  // An employee carrying a value under `outlet_name` (still active here).
  const createRes = await page.request.post(`${API_BASE}/v1/employees`, {
    headers: headers(ctx),
    data: {
      employeeCode: `RET-${Date.now()}`,
      fullName: 'Retired Field',
      status: 'DRAFT',
      customFields: { ...requiredCustomValues(defs), outlet_name: 'Main Road' },
    },
  });
  expect(createRes.ok(), await createRes.text()).toBeTruthy();
  const created: any = await createRes.json();

  // The company retires the field. The value stays.
  const patch = await page.request.patch(`${API_BASE}/v1/employee-fields/outlet_name`, {
    headers: headers(ctx),
    data: { active: false },
  });
  expect(patch.ok(), await patch.text()).toBeTruthy();

  await page.goto(`/employees/${created.id}`);
  await expect(page.getByRole('heading', { name: 'Additional company fields' })).toBeVisible();
  await expect(page.getByText('Outlet name')).toHaveCount(0);

  await page.getByRole('button', { name: 'Show retired fields' }).click();
  await expect(page.getByText('Outlet name')).toBeVisible();
  await expect(page.getByText('Main Road')).toBeVisible();

  await page.getByRole('button', { name: 'Clear Outlet name' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Clear value' }).click();
  await expect(page.getByText('Main Road')).toHaveCount(0);

  const res = await page.request.get(
    `${API_BASE}/v1/employees/${created.id}?includeInactiveFields=true`,
    { headers: headers(ctx) },
  );
  const saved: any = await res.json();
  expect(saved.customFields?.outlet_name).toBeUndefined();
});
