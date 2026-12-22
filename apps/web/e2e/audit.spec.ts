import { test, expect } from '@playwright/test';
import { loadContext, login, createEmployee, addSalaryVersion, fillAndCheck } from './helper';

/**
 * The audit trail must be searchable by a human, and the chain must verify.
 *
 * A payroll officer's first question about a change is "who changed this, and
 * when". Today the answer is a SQL query. The journey proves the page finds
 * the record - by the employee it concerns, not by a bare uuid - and that the
 * hash chain is intact.
 */
test('the audit trail finds a change and the chain verifies', async ({ page }) => {
  const ctx = loadContext('audit');
  // If this journey fails, the first thing to know is what the page actually
  // asked for and what it got back. Without this, a failure says only
  // "element not found" and the evidence is gone.
  page.on('request', (req) => {
    if (!req.url().includes('/v1/audit')) return;
    const h = req.headers();
    console.log(
      `[audit] REQ ${req.method()} ${req.url().replace(/^.*\/v1\/audit/, '/v1/audit')} tenant=${h['x-tenant-id'] ?? '-'} user=${h['x-user-id'] ?? '-'} run=${process.env.HRMS_E2E_RUN_ID ?? '-'}`,
    );
  });
  page.on('response', async (res) => {
    if (!res.url().includes('/v1/audit')) return;
    const body = await res.text().catch(() => '');
    console.log(`[audit] ${res.status()} ${res.url().replace(/^.*\/v1\/audit/, '/v1/audit')} -> ${body.slice(0, 240)}`);
  });
  await login(page, ctx);

  // A salary version is what writes the audit entry (salary.updated, with
  // the employee as the entity), so that is what the journey makes.
  const { code, id } = await createEmployee(page, 'AUD', 'Audit Journey Employee');
  await addSalaryVersion(page);

  await page.goto('/audit');
  await expect(page.getByRole('heading', { name: 'Audit trail' })).toBeVisible();

  // Filter to the employee that was just changed. `exact` matters: "Entity"
  // is a prefix of "Entity id", and a locator that matches both is a locator
  // that fails for reasons that have nothing to do with the product.
  await fillAndCheck(page, page.getByLabel('Entity', { exact: true }), 'employee', 'Entity');
  await fillAndCheck(page, page.getByLabel('Entity id', { exact: true }), id, 'Entity id');
  await page.getByRole('button', { name: 'Apply filters' }).click();

  // The action is shown in WORDS now - "salary.updated" reads "Salary
  // updated" - because an auditor reads the trail, not the code.
  await expect(page.getByText('Salary updated').first()).toBeVisible({ timeout: 20_000 });
  // The entry is about the employee the journey made, and it names the actor.
  await expect(page.getByText(`employee:${id.slice(0, 8)}`, { exact: false }).first()).toBeVisible();

  // A filter that matches nothing must say so rather than show everything.
  await fillAndCheck(
    page,
    page.getByLabel('Entity id', { exact: true }),
    '00000000-0000-0000-0000-000000000000',
    'Entity id',
  );
  await page.getByRole('button', { name: 'Apply filters' }).click();
  await expect(page.getByText('No audit entries').first()).toBeVisible({ timeout: 20_000 });

  // The chain is intact.
  await page.getByRole('button', { name: 'Verify chain' }).click();
  await expect(page.getByText(/Chain valid/i).first()).toBeVisible({ timeout: 20_000 });

  // And the employee the journey made is still there - the journey was about
  // reading the record, not about breaking the data.
  await page.goto(`/employees/${id}`);
  await expect(page.getByText(code).first()).toBeVisible({ timeout: 20_000 });
});
