import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';

export interface TestContext {
  tenantId: string;
  userId: string;
  roles: string;
  legalEntityId: string;
  locationId: string;
}

/** The API the web app talks to. */
export const API_BASE = process.env.E2E_API_BASE ?? 'http://localhost:3000';

/** The context of one journey: its own tenant, user, entity and location. */
export function loadContext(journey: string): TestContext {
  const raw = readFileSync(join(__dirname, '.test-context.json'), 'utf8');
  const all = JSON.parse(raw) as Record<string, TestContext>;
  const ctx = all[journey];
  if (!ctx) throw new Error(`no test context for journey "${journey}"`);
  return ctx;
}

export async function login(page: Page, ctx: TestContext) {
  await page.goto('/login');
  await page.getByLabel('Tenant UUID').fill(ctx.tenantId);
  await page.getByLabel('User UUID').fill(ctx.userId);
  await page.getByLabel('Roles (comma separated)').fill(ctx.roles);
  await page.getByRole('button', { name: 'Sign in' }).click();
  // A client-side route change never fires a new load event, so waitForURL's
  // default waitUntil ('load') can hang. The auto-retrying assertion is the
  // robust idiom for SPA navigations.
  await expect(page).toHaveURL('/');
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible({ timeout: 20_000 });
}

/** Click the Save button inside the open dialog, scoped to that dialog. */
export async function saveInDialog(page: Page, name: RegExp | string = /save/i) {
  await page.getByRole('dialog').getByRole('button', { name }).click();
}

/**
 * The employee id in the URL.
 *
 * The id is a uuid: `/employees/new` also matches a loose `/employees/.+`
 * pattern, and taking "new" for an id sends the next request to a person who
 * does not exist.
 */
export function employeeIdFromUrl(page: Page): string {
  const match =
    /\/employees\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(
      page.url(),
    );
  if (!match) throw new Error(`not on an employee page: ${page.url()}`);
  return match[1]!;
}

/** Creates an employee through the UI and returns its code and id. */
export async function createEmployee(
  page: Page,
  prefix: string,
  fullName: string,
  dateOfJoining = '2026-04-01',
): Promise<{ code: string; id: string }> {
  const code = `${prefix}-${Date.now()}`;
  await page.goto('/employees/new');
  await page.locator('select#locationId').waitFor({ timeout: 15_000 });
  await page.getByLabel('Employee code').fill(code);
  await page.getByLabel('Full name').fill(fullName);
  await page.getByLabel('Date of birth').fill('1990-01-01');
  await page.getByLabel('Date of joining').fill(dateOfJoining);
  await page.getByLabel('Work location').selectOption({ index: 1 });
  // A new employee starts as DRAFT - deliberately: nobody is paid until
  // somebody says they are on the payroll. These journeys need somebody on
  // the payroll.
  await page.getByLabel('Status').selectOption('ACTIVE');
  await page.getByRole('button', { name: 'Create employee' }).first().click();
  await expect(page).toHaveURL(/\/employees\/[0-9a-f]{8}-[0-9a-f]{4}-/);
  return { code, id: employeeIdFromUrl(page) };
}

/**
 * The period the shell is showing.
 *
 * Every screen follows the period in the top bar, so a journey that hard-codes
 * a month breaks the moment the calendar moves. This reads the period the
 * product itself is showing, and derives the rest of the run's fields from
 * it.
 */
export async function currentPeriod(page: Page): Promise<{
  period: string;
  start: string;
  end: string;
  financialYear: string;
}> {
  const period = await page.getByLabel('Period selector').inputValue();
  const [year, month] = period.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const mm = String(month).padStart(2, '0');
  // April to March: the financial year a calendar month belongs to.
  const startYear = month >= 4 ? year : year - 1;
  return {
    period,
    start: `${year}-${mm}-01`,
    end: `${year}-${mm}-${String(lastDay).padStart(2, '0')}`,
    financialYear: `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`,
  };
}

/**
 * Adds a salary version through the UI.
 *
 * Every fixed component needs a monthly amount - the form refuses a version
 * with an empty one, and the server refuses it too - and the monthly amounts
 * add up to the CTC. The version is effective from the start of the period
 * the payroll will run for.
 */
/**
 * Fills a field and checks the value took.
 *
 * A page that re-mounts under load (the browser is busy, the route
 * re-renders) silently discards what was typed - and the journey then fails
 * for a reason that has nothing to do with the product. So: fill, check, and
 * fill again if the value did not stick. If it never sticks, the journey
 * fails loudly.
 */
async function fillAndCheck(
  page: Page,
  locator: ReturnType<Page['getByLabel']>,
  value: string,
  what: string,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    await locator.fill(value);
    if ((await locator.inputValue()) === value) return;
  }
  throw new Error(`the "${what}" field did not keep the value "${value}"`);
}

export async function addSalaryVersion(page: Page, validFrom = '2026-04-01'): Promise<void> {
  await page.getByRole('button', { name: 'Salary' }).click();
  await expect(page).toHaveURL(/\/salary/);
  await fillAndCheck(page, page.getByLabel('Valid from'), validFrom, 'Valid from');
  await fillAndCheck(page, page.getByLabel(/^CTC/), '240000', 'CTC');
  const monthly = page.getByLabel(/^Monthly amount/);
  const count = await monthly.count();
  const amounts = ['120000', '40000', '80000'];
  for (let i = 0; i < count; i++) {
    await fillAndCheck(page, monthly.nth(i), amounts[i] ?? '10000', `Monthly amount ${i + 1}`);
  }
  await page.getByRole('button', { name: 'Save salary version' }).first().click();
  // The OUTCOME, not the toast: the toast disappears after four seconds and a
  // busy machine can miss it, while the recorded version stays on the page.
  await expect(page.getByText('2,40,000').first()).toBeVisible({ timeout: 20_000 });
}

/**
 * Records a month of attendance.
 *
 * The payroll engine refuses a sheet that does not cover every day the
 * employee was in service - "the sheet and the payroll period disagree" - so
 * the arrangement has to be complete before a run can be computed. This is
 * arrangement, not assertion: the journey under test is still asserted
 * through the UI.
 */
export async function seedAttendance(
  page: Page,
  ctx: TestContext,
  employeeId: string,
  month: string,
  days: number,
  status: 'PRESENT' | 'ABSENT' = 'PRESENT',
): Promise<void> {
  const list = [];
  for (let day = 1; day <= days; day++) {
    list.push({
      employeeId,
      date: `${month}-${String(day).padStart(2, '0')}`,
      status,
      workedMinutes: status === 'PRESENT' ? 480 : 0,
      otMinutes: 0,
    });
  }
  const res = await page.request.post(`${API_BASE}/v1/attendance/days`, {
    headers: {
      'content-type': 'application/json',
      'x-tenant-id': ctx.tenantId,
      'x-user-id': ctx.userId,
      'x-roles': ctx.roles,
    },
    data: { days: list },
  });
  if (!res.ok()) {
    throw new Error(`attendance seed failed: ${res.status()} ${await res.text()}`);
  }
}

/** Signs in as a different user, for the maker-checker journeys. */
export async function loginAs(page: Page, ctx: TestContext, userId: string): Promise<void> {
  await page.evaluate(() => localStorage.clear());
  await page.goto('/login');
  await page.getByLabel('Tenant UUID').fill(ctx.tenantId);
  await page.getByLabel('User UUID').fill(userId);
  await page.getByLabel('Roles (comma separated)').fill(ctx.roles);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL('/');
}

export async function logout(page: Page) {
  await page.evaluate(() => {
    localStorage.clear();
  });
  await page.goto('/login');
}
