import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

test('onboarding applies a template and shows counts and row-level errors', async ({ page, request }) => {
  const ctx = loadContext('onboarding');
  const headers = {
    'content-type': 'application/json',
    'x-tenant-id': ctx.tenantId,
    'x-user-id': ctx.userId,
    'x-roles': ctx.roles,
  };
  const template = {
    name: 'E2E Onboarding Template',
    legalEntities: [{ name: 'E2E Entity' }],
    workLocations: [{ name: 'E2E Loc', entityName: 'E2E Entity', stateCode: 'MH' }],
    leaveTypes: [{ code: 'CL', name: 'Casual Leave', isPaid: true, annualQuota: 12, carryForward: false }],
    statutoryRegistrations: [{ entityName: 'Missing Entity', type: 'PF', number: 'PF123' }],
  };
  await request.post('http://localhost:3000/v1/onboarding/templates', { headers, data: template });

  await login(page, ctx);
  await page.goto('/onboarding');
  await expect(page.getByRole('heading', { name: 'Onboarding' })).toBeVisible();

  await page.getByRole('button', { name: /Apply template/i }).click();
  await expect(page.getByText(/Reconciliation/i)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/Row-level errors/i)).toBeVisible({ timeout: 20_000 });
  // The error names the item that was refused. `first()` because the same
  // name legitimately appears in more than one place on the page.
  await expect(page.getByText(/Missing Entity/i).first()).toBeVisible({ timeout: 20_000 });
});