import { test, expect } from '@playwright/test';
import { API_BASE, loadContext, login } from './helper';

test('bulk login invites accept newline/CRLF-separated codes and never split codes containing letter n', async ({ page }) => {
  const ctx = loadContext('employee-bulk-invite-newline');
  const ts = Date.now().toString().slice(-6);
  // Lowercase 'n' in both codes: regex [\\n,] would chop at 'n' and produce many fragments.
  const codeLowerN = `invn${ts}`;
  const codeSecond = `PLAIN2-${ts}`;
  const codeNoMail = `nomail${ts}`; // contains 'n' and has no email -> exactly 1 failure

  const headers = {
    'content-type': 'application/json',
    'x-tenant-id': ctx.tenantId,
    'x-user-id': ctx.userId,
    'x-roles': ctx.roles,
  };

  for (const [code, email] of [
    [codeLowerN, `n1-${ts}@example.test`],
    [codeSecond, `p2-${ts}@example.test`],
    [codeNoMail, undefined],
  ] as const) {
    const res = await page.request.post(`${API_BASE}/v1/employees`, {
      headers,
      data: {
        employeeCode: code,
        fullName: `Newline ${code}`,
        dateOfJoining: '2026-01-10',
        locationId: ctx.locationId,
        ...(email ? { email } : {}),
      },
    });
    expect(res.status()).toBe(201);
  }

  await login(page, ctx);
  await page.goto('/employees');

  // Mixed CRLF and LF newlines + a duplicate line to exercise dedupe (placeholder: "One employee code per line, or comma separated").
  await page.getByLabel('Employee codes for invites', { exact: true }).fill(`${codeLowerN}\r\n${codeSecond}\n${codeNoMail}\n${codeLowerN}`);
  await page.getByRole('button', { name: 'Issue login invites', exact: true }).click();

  const region = page.locator('section[aria-label="Issued login invites"]');
  await expect(region).toBeVisible({ timeout: 60_000 });
  await expect(region).toContainText(/Issued:\s*2/);
  await expect(region).toContainText(/Not issued:\s*1/);

  await expect(region.locator('tr', { hasText: codeLowerN })).toBeVisible();
  await expect(region.locator('tr', { hasText: codeSecond })).toBeVisible();
  await expect(region.getByText(new RegExp(`${codeNoMail}:`))).toBeVisible();
});
