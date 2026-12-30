import { test, expect, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { loadContext, login } from './helper';

/**
 * Redesigned /companies operator screen — end-to-end UI journeys with mocked
 * platform API payloads (pure synthetic names/numbers — zero real company data),
 * plus axe accessibility and desktop/mobile horizontal-overflow checks.
 */
const CURRENT_ID = '11111111-1111-4111-8111-000000000001';
const SECOND_ID = '22222222-2222-4222-8222-000000000002';
const THIRD_ID = '33333333-3333-4333-8333-000000000003';

const BASE_COMPANIES = [
  {
    tenantId: CURRENT_ID,
    tenantName: 'Sharma Textiles Pvt Ltd',
    roles: ['payroll.view'],
    userId: 'u-1',
    headcount: 184,
    lastRunStatus: 'LOCKED',
    lastRunAt: '2026-12-03T09:20:00.000Z',
    createdAt: '2026-01-15T06:00:00.000Z',
  },
  {
    tenantId: SECOND_ID,
    tenantName: 'Kaveri Precision Engineering',
    roles: ['payroll.view'],
    userId: 'u-2',
    headcount: 72,
    lastRunStatus: 'FAILED',
    lastRunAt: '2026-12-24T14:05:00.000Z',
    createdAt: '2026-03-02T06:00:00.000Z',
  },
  {
    tenantId: THIRD_ID,
    tenantName: 'A Very Long Synthetic Company Name For Layout Wrapping Private Limited India',
    roles: ['payroll.view'],
    userId: 'u-3',
    headcount: 0,
    lastRunStatus: null,
    lastRunAt: null,
    createdAt: '2026-12-20T08:00:00.000Z',
  },
];

interface MockState {
  operator: boolean;
  unauthenticated: boolean;
  items: typeof BASE_COMPANIES;
  createCalls: Array<Record<string, unknown>>;
  switchCalls: string[];
}

async function mountCompanies(page: Page, state: MockState) {
  await page.route('**/v1/auth/tenants', async (route) => {
    if (state.unauthenticated) {
      await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ statusCode: 401, error: 'Unauthorized', message: 'no_session' }) });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ current: CURRENT_ID, operator: state.operator, tenants: state.items }),
    });
  });

  await page.route('**/v1/platform/tenants', async (route) => {
    const req = route.request();
    if (req.method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: state.items }) });
      return;
    }
    if (req.method() === 'POST') {
      const body = req.postDataJSON() as Record<string, unknown>;
      state.createCalls.push(body);
      const id = '44444444-4444-4444-8444-000000000004';
      const newItem = {
        tenantId: id,
        tenantName: String(body.name),
        roles: ['payroll.view', 'payroll.run'],
        userId: 'u-new',
        headcount: 0,
        lastRunStatus: null,
        lastRunAt: null,
        createdAt: '2026-12-26T10:00:00.000Z',
      };
      state.items = [newItem, ...state.items];
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ tenantId: id, name: body.name, userId: 'u-new', roles: newItem.roles, reused: false, kit: { locations: 1 } }),
      });
      return;
    }
    await route.fallback();
  });

  await page.route('**/v1/auth/switch-tenant', async (route) => {
    const body = route.request().postDataJSON() as { tenantId: string };
    state.switchCalls.push(body.tenantId);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ tenantId: body.tenantId, userId: 'u-switched', roles: ['payroll.view', 'payroll.run'], switched: true }),
    });
  });
}

test.describe('Redesigned /companies operator screen', () => {
  test('portfolio KPIs, table rows, search, current-company state and clean switch flow', async ({ page, browser }) => {
    const ctx = loadContext('pages');
    await login(page, ctx);
    const state: MockState = { operator: true, unauthenticated: false, items: [...BASE_COMPANIES], createCalls: [], switchCalls: [] };
    await mountCompanies(page, state);

    await page.goto('/companies');
    await expect(page.getByRole('heading', { name: 'Companies', level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Your companies' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Add a company' })).toBeVisible();

    // KPI numbers: 3 companies, 184+72 = 256 headcount, 1 failed run
    await expect(page.getByText('Total headcount')).toBeVisible();
    await expect(page.getByText('256', { exact: true })).toBeVisible();
    await expect(page.getByText('Failed payroll runs')).toBeVisible();

    const table = page.getByRole('table');
    await expect(table.getByRole('row')).toHaveCount(4); // header + 3 companies
    await expect(table.getByText('Current company')).toBeVisible();
    await expect(table.getByRole('link', { name: 'Open dashboard' })).toHaveCount(1);
    await expect(table.getByRole('button', { name: 'Switch to', exact: true })).toHaveCount(2);

    // Search narrows rows and empty state has a working clear
    await page.getByLabel('Search companies').fill('Kaveri');
    await expect(table.getByRole('row')).toHaveCount(2);
    await page.getByLabel('Search companies').fill('zzzz-does-not-exist');
    await expect(page.getByRole('heading', { name: 'No matching companies' })).toBeVisible();
    await page.getByRole('button', { name: 'Clear search', exact: true }).click();
    await expect(table.getByRole('row')).toHaveCount(4);

    await page.screenshot({ path: 'test-results/companies-desktop.png', fullPage: true });

    // Switch flow calls switch-tenant with exact target id and navigates away from /companies
    await table.getByRole('row').filter({ hasText: 'Kaveri' }).getByRole('button', { name: 'Switch to', exact: true }).click();
    await page.waitForURL((url) => !url.pathname.startsWith('/companies'), { timeout: 15_000 });
    await expect.poll(() => state.switchCalls).toEqual([SECOND_ID]);

    // Mobile layout has no document-level horizontal overflow and renders cleanly
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await mobileCtx.addInitScript((ids: { t: string; u: string; r: string }) => {
      window.localStorage.setItem('hrms.dev.tenantId', ids.t);
      window.localStorage.setItem('hrms.dev.userId', ids.u);
      window.localStorage.setItem('hrms.dev.roles', ids.r);
    }, { t: ctx.tenantId, u: ctx.userId, r: ctx.roles });
    const mp = await mobileCtx.newPage();
    const mState: MockState = { operator: true, unauthenticated: false, items: [...BASE_COMPANIES], createCalls: [], switchCalls: [] };
    await mountCompanies(mp, mState);
    await mp.goto('/companies');
    await expect(mp.getByRole('heading', { name: 'Your companies' })).toBeVisible();
    const mobileCards = mp.getByRole('list', { name: 'Companies on mobile' });
    await expect(mobileCards.getByText('Sharma Textiles Pvt Ltd')).toBeVisible();
    // Every mobile card shows its action button without horizontal scrolling (44px tap target)
    const mobileSwitch = mobileCards.getByRole('button', { name: 'Switch to', exact: true }).first();
    await expect(mobileSwitch).toBeVisible();
    const btnBox = await mobileSwitch.boundingBox();
    expect(btnBox).not.toBeNull();
    expect(btnBox!.x + btnBox!.width).toBeLessThanOrEqual(390);
    expect(btnBox!.height).toBeGreaterThanOrEqual(44);
    const overflow = await mp.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await mp.screenshot({ path: 'test-results/companies-mobile.png', fullPage: true });
    const mobileAxe = await new AxeBuilder({ page: mp }).analyze();
    expect(mobileAxe.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
    await mobileCtx.close();
  });

  test('state chip picker, validation without POST, and structured create payload', async ({ page }) => {
    const ctx = loadContext('pages');
    await login(page, ctx);
    const state: MockState = { operator: true, unauthenticated: false, items: [...BASE_COMPANIES], createCalls: [], switchCalls: [] };
    await mountCompanies(page, state);

    await page.goto('/companies');
    await expect(page.getByRole('heading', { name: 'Add a company' })).toBeVisible();

    // Empty submit: inline errors, ZERO network POSTs
    await page.getByRole('button', { name: 'Create company' }).click();
    await expect(page.getByText('Company name is required.')).toBeVisible();
    await expect(page.getByText('Select at least one state or union territory.')).toBeVisible();
    expect(state.createCalls).toHaveLength(0);

    await page.locator('#field-company-name').fill('Acme Staging UI Test Pvt Ltd');

    // Pick Maharashtra by name via filter, add Karnataka, remove Maharashtra via chip
    const filterInput = page.getByLabel('Filter states by name or code');
    await filterInput.fill('maha');
    const mhBtn = page.locator('button[aria-pressed]').filter({ hasText: 'Maharashtra' });
    await mhBtn.click();
    await expect(mhBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('1 selected')).toBeVisible();

    await filterInput.fill('karna');
    await page.locator('button[aria-pressed]').filter({ hasText: 'Karnataka' }).click();
    await expect(page.getByText('2 selected')).toBeVisible();

    await page.getByRole('button', { name: 'Remove Maharashtra (MH)' }).click();
    await expect(page.getByText('1 selected')).toBeVisible();
    await filterInput.fill('');

    // Anchor-day validation then valid submit
    await page.getByLabel('Cycle kind').selectOption('ANCHOR_DAY');
    await page.getByRole('button', { name: 'Create company' }).click();
    await expect(page.getByText('Anchor day is required for an anchor-day cycle.')).toBeVisible();
    expect(state.createCalls).toHaveLength(0);

    await page.getByLabel('Anchor day').fill('5');
    await page.getByRole('button', { name: 'Create company' }).click();

    await expect(page.getByText('Acme Staging UI Test Pvt Ltd was created.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Enter company' })).toBeVisible();
    expect(state.createCalls).toHaveLength(1);
    const sent = state.createCalls[0] as { name: string; states: string[]; cycle: { kind: string; anchorDay?: number; payDay?: number } };
    expect(sent.name).toBe('Acme Staging UI Test Pvt Ltd');
    expect(sent.states).toEqual(['KA']);
    expect(sent.cycle.kind).toBe('ANCHOR_DAY');
    expect(sent.cycle.anchorDay).toBe(5);

    await page.screenshot({ path: 'test-results/companies-created.png', fullPage: true });
  });

  test('non-operator and 401 states are distinct, truthful and axe-clean', async ({ page }) => {
    const ctx = loadContext('pages');
    await login(page, ctx);
    const state: MockState = { operator: false, unauthenticated: false, items: [...BASE_COMPANIES], createCalls: [], switchCalls: [] };
    await mountCompanies(page, state);

    await page.goto('/companies');
    await expect(page.getByRole('heading', { name: 'Company administration is for platform operators' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Create company' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Back to the dashboard' })).toBeVisible();

    // 401 (signed-out visitor on client navigation): tells them to sign in, NEVER that they are a single-company admin
    state.unauthenticated = true;
    await page.goto('/companies');
    await expect(page.getByRole('heading', { name: 'Sign in to manage companies' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Go to sign in' })).toBeVisible();
    await expect(page.getByText('Your account administers one company')).toHaveCount(0);

    // Axe on operator view — zero violations
    state.unauthenticated = false;
    state.operator = true;
    await page.goto('/companies');
    await expect(page.getByRole('heading', { name: 'Your companies' })).toBeVisible();
    const results = await new AxeBuilder({ page }).analyze();
    expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  });
});
