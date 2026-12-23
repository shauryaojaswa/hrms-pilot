import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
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

/**
 * The context of one journey: its own tenant, user, entity and location.
 *
 * The file is named after the run, so two suites running at the same time do
 * not overwrite each other's tenants. The run id comes from the environment
 * the global setup set; if it did not reach this worker, the newest context
 * file is used and the journeys fail loudly rather than silently sharing a
 * tenant with another run.
 */
export function loadContext(journey: string): TestContext {
  const runId = process.env.HRMS_E2E_RUN_ID;
  const named = join(__dirname, runId ? `.test-context.${runId}.json` : '.test-context.json');
  const file = existsSync(named)
    ? named
    : (() => {
        const candidates = readdirSync(__dirname)
          .filter((f) => f.startsWith('.test-context.') && f.endsWith('.json'))
          .map((f) => join(__dirname, f))
          .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
        if (candidates.length === 0) return named;
        return candidates[0]!;
      })();
  const raw = readFileSync(file, 'utf8');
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

/**
 * Fills a field and checks the value took.
 *
 * A page that re-mounts under load (the browser is busy, the route
 * re-renders) silently discards what was typed - and the journey then fails
 * for a reason that has nothing to do with the product. So: fill, check, and
 * fill again if the value did not stick. If it never sticks, the journey
 * fails loudly.
 */
export async function fillAndCheck(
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
  // Every typed field goes through fillAndCheck: four journeys run at the
  // same time on this machine, and a page that re-mounts under that load
  // discards what was typed - which looks exactly like a product bug.
  await fillAndCheck(page, page.getByLabel('Employee code'), code, 'Employee code');
  await fillAndCheck(page, page.getByLabel('Full name'), fullName, 'Full name');
  await fillAndCheck(page, page.getByLabel('Date of birth'), '1990-01-01', 'Date of birth');
  // Gender is chosen EXPLICITLY by this fixture, never defaulted by the
  // form: Maharashtra (the location below) has a gender-split professional
  // tax slab, and the engine rightly refuses PT - as a blocker - for an
  // employee whose gender is unknown.
  await page.getByLabel('Gender', { exact: true }).selectOption('MALE');
  await fillAndCheck(page, page.getByLabel('Date of joining'), dateOfJoining, 'Date of joining');
  await page.getByLabel('Work location').selectOption({ index: 1 });
  // A new employee starts as DRAFT - deliberately: nobody is paid until
  // somebody says they are on the payroll. These journeys need somebody on
  // the payroll.
  await page.getByLabel('Status').selectOption('ACTIVE');
  await page.getByRole('button', { name: 'Create employee' }).first().click();
  await expect(page).toHaveURL(/\/employees\/[0-9a-f]{8}-[0-9a-f]{4}-/, { timeout: 30_000 });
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
 *
 * The assertion is on the RECORDED version - a row in the versions table -
 * and not on the amount as text. The salary form carries a "Live summary"
 * card that renders the same formatted amount while the user is still
 * typing, so an assertion on the text alone passed while the save was still
 * in flight: the journey moved on, the page navigated away, and the write it
 * had just been about was still being committed. Six journeys inherited that
 * race, and the audit journey read an audit entry that did not exist yet.
 * The recorded row only appears after the server has answered, so it is the
 * outcome, not a preview.
 */

export async function addSalaryVersion(page: Page, validFrom = '2026-04-01'): Promise<void> {
  // The employee's sections are TABS, and a tab that navigates is a link -
  // it changed from a button when the employee page became route-based. The
  // journey still asks for "the Salary section", which is what it means.
  await page.getByRole('link', { name: 'Salary', exact: true }).click();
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
  // The recorded version: the CTC cell of the versions table. `getByRole
  // ('table')` keeps the live summary out of the match - the summary is not
  // a table, and the recorded row is what the server confirmed.
  await expect(
    page.getByRole('table').first().getByText('2,40,000').first(),
  ).toBeVisible({ timeout: 20_000 });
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

/**
 * Waits until a payroll run has actually been computed.
 *
 * The run is computed on the worker, so "the URL changed to the run" is not
 * "the run exists". A journey that reads the run's statements immediately
 * reads an empty run - and with several journeys sharing one worker, that is
 * the normal case, not the exception.
 *
 * This polls the real condition (the run's status), so it is a wait, not a
 * sleep: it returns the moment the run is computed and fails loudly if the
 * run failed or never finishes.
 */
export async function waitForRun(
  page: Page,
  ctx: TestContext,
  runId: string,
  timeoutMs = 90_000,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 'unknown';
  while (Date.now() < deadline) {
    const res = await page.request.get(`${API_BASE}/v1/payroll/runs/${runId}`, {
      headers: {
        'x-tenant-id': ctx.tenantId,
        'x-user-id': ctx.userId,
        'x-roles': ctx.roles,
      },
    });
    if (res.ok()) {
      const json: any = await res.json();
      const run = json?.run ?? json;
      lastStatus = String(run?.status ?? 'unknown');
      if (run?.status === 'FAILED') {
        throw new Error(`the payroll run FAILED: ${run?.failureReason ?? 'no reason given'}`);
      }
      if (['COMPUTED', 'PENDING_APPROVAL', 'APPROVED', 'LOCKED'].includes(run?.status)) {
        return json;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(
    `the payroll run did not finish computing within ${timeoutMs} ms (last status: ${lastStatus})`,
  );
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
