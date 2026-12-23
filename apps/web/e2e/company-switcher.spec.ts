import { test, expect } from '@playwright/test';
import { loadContext, login } from './helper';

/**
 * THE COMPANY CONTROL - what one identity may see, and what it may not.
 *
 * The control in the top bar exists for ONE situation: a person who may be in
 * more than one company. An ordinary tenant user is in exactly one, so the
 * control must not appear for them at all - a dropdown with a single option
 * is a control that lies about being a control - and "Manage companies" is an
 * operator's power, not theirs.
 *
 * WHAT IS NOT COVERED HERE, AND WHY
 *
 * The operator-with-many-companies journey (switching the selected company,
 * and the select's own aria-label) is NOT driven end to end in this spec.
 * In dev auth mode an operator is only an operator when the API finds a
 * `platform_operators` row for the `x-operator-sub` header, and the switcher's
 * select is only rendered when that operator is bound to two or more
 * companies. Reaching that state needs backend fixtures (an operator row and
 * its company bindings) that the shared e2e helpers do not create: `login()`
 * fills the tenant, user and role fields, and has no way to set an operator
 * subject. Instead of faking that journey, this spec proves the parts the UI
 * alone can prove:
 *
 *   - a single-company user sees no switcher and no "Manage companies" link;
 *   - /companies explains company administration is an operator's power;
 *   - the sign-in page still asks for the identity and the roles, and now
 *     also offers the optional operator subject;
 *   - the operator subject travels to the dev context and into the
 *     x-operator-sub header - and a subject the API does not know still
 *     grants nothing, so the period selector keeps its own accessible name
 *     ("Period selector", which the payroll helpers read).
 */

test('a single-company user sees neither the company switcher nor "Manage companies"', async ({
  page,
}) => {
  const ctx = loadContext('company-switcher');

  // Registered BEFORE sign-in: the switcher asks for the companies as soon as
  // the dashboard mounts, and the answer is what explains the absence below.
  const tenantsAnswer = page.waitForResponse((response) =>
    response.url().includes('/v1/auth/tenants'),
  );
  await login(page, ctx);

  const body = (await (await tenantsAnswer).json()) as {
    operator: boolean;
    tenants: unknown[];
  };
  // The API's own answer: one company, no operator's powers. The absence is
  // therefore the correct absence, not a component that happened not to load.
  expect(body.operator).toBe(false);
  expect(body.tenants).toHaveLength(1);

  await expect(page.getByLabel('Company', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Manage companies' })).toHaveCount(0);

  // The period control is the only named control the switcher could have
  // renamed, and it is still its own.
  await expect(page.getByLabel('Period selector')).toBeVisible();
});

test('/companies explains that company administration is an operator power', async ({ page }) => {
  const ctx = loadContext('company-switcher');
  await login(page, ctx);
  await page.goto('/companies');

  await expect(
    page.getByRole('heading', { name: 'Company administration is for platform operators' }),
  ).toBeVisible();
  // No create form: the API would refuse the request, so the page must not
  // offer it in the first place.
  await expect(page.getByRole('button', { name: 'Create company' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Back to the dashboard' })).toBeVisible();
});

test('the sign-in page asks for the identity, the roles and an optional operator subject', async ({
  page,
}) => {
  await page.goto('/login');

  await expect(page.getByLabel('Tenant UUID')).toBeVisible();
  await expect(page.getByLabel('User UUID')).toBeVisible();
  await expect(page.getByLabel('Roles (comma separated)')).toBeVisible();
  await expect(page.getByLabel('Operator subject (dev)')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in (dev)' })).toBeVisible();
});

test('the operator subject reaches the dev context and the header, and still grants nothing by itself', async ({
  page,
}) => {
  const ctx = loadContext('company-switcher');
  // A subject no platform_operators row carries: the point is the plumbing,
  // not operator powers, which need backend fixtures (see the header).
  const subject = 'e2e-subject-with-no-operator-row';

  await page.goto('/login');
  await page.getByLabel('Tenant UUID').fill(ctx.tenantId);
  await page.getByLabel('User UUID').fill(ctx.userId);
  await page.getByLabel('Roles (comma separated)').fill(ctx.roles);
  await page.getByLabel('Operator subject (dev)').fill(subject);

  const tenantsRequest = page.waitForRequest((request) =>
    request.url().includes('/v1/auth/tenants'),
  );
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL('/');
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible({ timeout: 20_000 });

  // The dev header the API reads carries the subject...
  const request = await tenantsRequest;
  expect(request.headers()['x-operator-sub']).toBe(subject);
  // ...and the browser keeps it where the next request will find it.
  expect(await page.evaluate(() => localStorage.getItem('hrms.dev.operatorSub'))).toBe(subject);

  // A subject alone is not an operator - the API decides - so the control is
  // still absent and the period selector is untouched.
  await expect(page.getByLabel('Company', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Manage companies' })).toHaveCount(0);
  await expect(page.getByLabel('Period selector')).toBeVisible();
});
