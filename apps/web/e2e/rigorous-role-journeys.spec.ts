import { test, expect } from '@playwright/test';
import { API_BASE, loadContext, login } from './helper';

// Grounding notes (source citations for selectors/messages):
// - loadContext key must equal file stem 'rigorous-role-journeys' (apps/web/e2e/helper.ts:35-55).
// - global-setup provisions per-spec tenant and sets ctx.roles to
//   'hr.view,hr.write,payroll.view,payroll.run,payroll.approve,payroll.rules.publish,payroll.export,payroll.bank'
//   (apps/web/e2e/global-setup.ts:262-265).
// - Dev login form labels: 'Tenant UUID', 'User UUID', 'Roles (comma separated)'; submit button
//   text 'Sign in (dev)' (apps/web/src/app/login/page.tsx:195-218). Helper clicks /Sign in/ (helper.ts:60).
// - Employees invite card renders unconditionally (no role gate) with textarea label
//   'Employee codes for invites' (apps/web/src/app/employees/page.tsx:566-575), button
//   'Issue login invites' (page.tsx:615-617), and 'Fill codes from employees on page' (page.tsx:585-589).
// - Client-side guards: empty -> 'Enter at least one employee code.' (page.tsx:209);
//   >200 -> 'One batch is limited to 200 invites; issue the next batch after this one.' (page.tsx:213).
// - issueLoginInvites splits on /[\r\n,]+/, dedupes, then for each code looks up employee and POSTs
//   /v1/employees/{id}/invites; per-item failures are collected (not inviteError banner) and rendered as
//   '<code>: <message>' inside section aria-label="Issued login invites" (page.tsx:271-279, 629-676).
// - inviteError ErrorBanner (role="alert") is used only for client-side guards (page.tsx:612, 206-214).
// - TenantGuard.requireRoles throws ForbiddenException `Missing role(s): ${missing.join(', ')} `
//   (apps/api/src/tenancy/tenant.guard.ts:219-224); api.ts surfaces payload.message (apps/web/src/lib/api.ts:149-153).
// - Employee-code policy page: heading 'Employee code rule', labels 'Enable automatic employee codes',
//   'Code pattern', 'Starting next sequence', 'Apply to manual employee form', 'Apply to Excel employee import';
//   save button 'Save employee code policy', reload 'Reload policy', success status 'Employee code policy saved',
//   preview 'Example next code:' (apps/web/src/app/setup/employee-code/page.tsx:124-225). Existing reference spec:
//   apps/web/e2e/employee-code-policy.spec.ts.

test('hr.view role cannot mint login invites (POST /invites returns 403 Missing role(s): hr.write)', async ({ page }) => {
  const ctx = loadContext('rigorous-role-journeys');
  const code = `HRVIEW-${Date.now().toString().slice(-6)}`;

  // Seed an employee via API using the full-role context (ctx.roles includes hr.write per global-setup.ts:262-265)
  // so the invite flow finds the employee and then attempts the POST /invites (which must be forbidden for hr.view).
  const seedRes = await page.request.post(`${API_BASE}/v1/employees`, {
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': ctx.tenantId,
      'x-user-id': ctx.userId,
      'x-roles': ctx.roles,
    },
    data: {
      employeeCode: code,
      fullName: `HR View Only ${code}`,
      dateOfJoining: '2026-01-10',
      locationId: ctx.locationId,
    },
  });
  expect(seedRes.status(), 'seed employee should be created with hr.write context').toBe(201);

  // Sign in via dev form as hr.view only (login/page.tsx:195-218 labels/button).
  await page.goto('/login');
  await page.getByLabel('Tenant UUID').fill(ctx.tenantId);
  await page.getByLabel('User UUID').fill(ctx.userId);
  await page.getByLabel('Roles (comma separated)').fill('hr.view');
  await page.getByRole('button', { name: /Sign in/ }).click();
  await expect(page).toHaveURL('/');

  await page.goto('/employees');
  // Invite card is rendered (no role gate in employees/page.tsx:560-679); textarea is enabled.
  const inviteTextarea = page.getByLabel('Employee codes for invites', { exact: true });
  await expect(inviteTextarea).toBeVisible();
  await expect(inviteTextarea).toBeEnabled();
  await inviteTextarea.fill(code);

  // The POST /v1/employees/{id}/invites must be rejected with 403 for hr.view (tenant.guard.ts:219-224).
  const forbiddenRespPromise = page.waitForResponse(
    (r) => r.url().includes('/invites') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Issue login invites', exact: true }).click();
  const forbiddenResp = await forbiddenRespPromise;
  expect(forbiddenResp.status(), 'hr.view must not be allowed to POST /invites').toBe(403);

  // Per-item failure is rendered in "Issued login invites" section as "<code>: <message>"
  // (employees/page.tsx:271-279, 668-675). Message comes from API "Missing role(s): hr.write"
  // (tenant.guard.ts:221, api.ts:151).
  const region = page.locator('section[aria-label="Issued login invites"]');
  await expect(region).toBeVisible({ timeout: 60_000 });
  await expect(region).toContainText(/Not issued:\s*1/);
  await expect(region.getByText(`${code}: Missing role(s): hr.write`, { exact: true })).toBeVisible();
});

test('bulk invite client-side guards block empty/>200 batches and fill-from-page populates codes (no POST /invites)', async ({ page }) => {
  const ctx = loadContext('rigorous-role-journeys');
  const ts = Date.now().toString().slice(-6);
  const code = `BULK${ts}`;

  // Seed one employee so "Fill codes from employees on page" has deterministic content.
  const seedRes = await page.request.post(`${API_BASE}/v1/employees`, {
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': ctx.tenantId,
      'x-user-id': ctx.userId,
      'x-roles': ctx.roles,
    },
    data: {
      employeeCode: code,
      fullName: `Bulk Guard ${code}`,
      dateOfJoining: '2026-01-10',
      locationId: ctx.locationId,
    },
  });
  expect(seedRes.status()).toBe(201);

  await login(page, ctx); // default ctx.roles includes hr.write (global-setup.ts:262-265)
  await page.goto('/employees');

  const textarea = page.getByLabel('Employee codes for invites', { exact: true });
  await expect(textarea).toBeVisible();
  const issueButton = page.getByRole('button', { name: 'Issue login invites', exact: true });

  // Count POST /invites requests; client-side guards must prevent any network call.
  let invitePostCount = 0;
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/invites')) invitePostCount += 1;
  });

  // (c) Fill codes from employees on page populates textarea with codes from loaded list (page.tsx:285-289, 585-589).
  // Wait for the seeded employee row to appear so the list data is loaded.
  await expect(page.getByText(code, { exact: true }).filter({ visible: true }).first()).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Fill codes from employees on page', exact: true }).click();
  await expect(textarea).toHaveValue(new RegExp(`(^|\\n)${code}(\\n|$)`));
  // Fresh tenant has < 200 employees, so capped message must not appear (page.tsx:590-594).
  await expect(page.getByText('More than 200 employees on page; only the first 200 codes were filled.')).toHaveCount(0);

  // (a) Empty input -> client-side error, no POST (employees/page.tsx:208-211).
  await textarea.fill('');
  await issueButton.click();
  await expect(page.getByText('Enter at least one employee code.', { exact: true })).toBeVisible();
  expect(invitePostCount, 'empty input must not fire POST /invites').toBe(0);

  // (b) >200 codes -> client-side error, no POST (employees/page.tsx:212-215).
  const tooMany = Array.from({ length: 201 }, (_, i) => `B${i + 1}`).join('\n');
  await textarea.fill(tooMany);
  await issueButton.click();
  await expect(
    page.getByText('One batch is limited to 200 invites; issue the next batch after this one.', { exact: true }),
  ).toBeVisible();
  expect(invitePostCount, '>200 batch must not fire POST /invites').toBe(0);
});

test('employee code policy page validates pattern and persists saved policy (isolated tenant)', async ({ page }) => {
  const ctx = loadContext('rigorous-role-journeys');
  await login(page, ctx); // default roles include hr.write/hr.view (global-setup.ts:262-265)

  await page.goto('/setup/employee-code');
  await expect(page.getByRole('heading', { name: 'Employee code rule' })).toBeVisible(); // page.tsx:126
  // Defaults off for a fresh provisioned tenant (page.tsx:146-159, employee-code-policy.spec.ts:18-19).
  await expect(page.getByLabel('Enable automatic employee codes')).not.toBeChecked();

  // Fill a valid policy and save (selectors grounded in page.tsx:150-214 and employee-code-policy.spec.ts:21-38).
  await page.getByLabel('Code pattern', { exact: true }).fill('EMP-{SEQ:4}');
  await page.getByLabel('Starting next sequence', { exact: true }).fill('7');
  await page.getByLabel('Apply to manual employee form', { exact: true }).check();
  await page.getByLabel('Apply to Excel employee import', { exact: true }).check();
  await page.getByLabel('Enable automatic employee codes', { exact: true }).check();
  await expect(page.getByText(/Example next code:/)).toContainText('EMP-0007'); // page.tsx:178-180

  const saveRespPromise = page.waitForResponse(
    (r) => r.url().includes('/v1/employee-code-policy') && r.request().method() === 'PUT',
  );
  await page.getByRole('button', { name: 'Save employee code policy' }).click(); // page.tsx:216-218
  const saveResp = await saveRespPromise;
  expect(saveResp.status(), 'valid policy save should succeed').toBe(200);
  await expect(page.getByRole('status').filter({ hasText: 'Employee code policy saved' })).toBeVisible({ timeout: 20_000 }); // page.tsx:129

  // Reload/persist: values survive navigation (employee-code-policy.spec.ts:40-44).
  await page.goto('/setup/employee-code');
  await expect(page.getByLabel('Enable automatic employee codes')).toBeChecked();
  await expect(page.getByLabel('Code pattern', { exact: true })).toHaveValue('EMP-{SEQ:4}');
  await expect(page.getByLabel('Starting next sequence', { exact: true })).toHaveValue('7');

  // Invalid pattern validation: server rejects BAD-{SEQ:0} (SEQ width 0 invalid per PATTERN_RE/page.tsx:38-46);
  // existing spec asserts alert with /pattern|SEQ|invalid/i (employee-code-policy.spec.ts:46-50).
  await page.getByLabel('Code pattern', { exact: true }).fill('BAD-{SEQ:0}');
  const badRespPromise = page.waitForResponse(
    (r) => r.url().includes('/v1/employee-code-policy') && r.request().method() === 'PUT',
  );
  await page.getByRole('button', { name: 'Save employee code policy' }).click();
  const badResp = await badRespPromise;
  expect(badResp.status(), 'invalid pattern must be rejected').toBe(400);
  await expect(page.getByRole('alert').filter({ hasText: /pattern|SEQ|invalid/i })).toBeVisible({ timeout: 20_000 });

  // Restore valid pattern and confirm save works again (leaves tenant in clean valid state).
  await page.getByLabel('Code pattern', { exact: true }).fill('EMP-{SEQ:4}');
  const fixRespPromise = page.waitForResponse(
    (r) => r.url().includes('/v1/employee-code-policy') && r.request().method() === 'PUT',
  );
  await page.getByRole('button', { name: 'Save employee code policy' }).click();
  const fixResp = await fixRespPromise;
  expect(fixResp.status()).toBe(200);
  await expect(page.getByRole('status').filter({ hasText: 'Employee code policy saved' })).toBeVisible({ timeout: 20_000 });
});
