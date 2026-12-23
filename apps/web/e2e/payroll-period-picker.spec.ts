import { test, expect } from '@playwright/test';
import pg from 'pg';
import { loadContext, login, type TestContext } from './helper';

/**
 * O7: the OPTIONAL stored-period picker on the New run wizard.
 *
 * The dates step now offers the company's stored periods above the manual
 * inputs. Choosing one fills Period start/end with the stored row's exact
 * dates - the range `resolvePeriod` keys on - and derives the financial year
 * from the start date. The manual inputs stay editable afterwards: a period
 * that is not stored yet is still typed exactly as before.
 *
 * A transition period (21 Nov - 20 Dec) is seeded because it is the kind the
 * legacy (tenant_id, year, month) unique could not hold next to a calendar
 * month, and because its period_key is what the run is resolved by.
 */

const OWNER_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:hrms_dev_only@localhost:55432/hrms';

const PERIOD_KEY = '2026-11-21/2026-12-20';

let owner: pg.Client | undefined;
let ctx: TestContext;

test.beforeAll(async () => {
  ctx = loadContext('payroll-period-picker');
  owner = new pg.Client({ connectionString: OWNER_URL });
  await owner.connect();
  // A fresh provisioned tenant has no periods, so this insert collides with
  // nothing; ON CONFLICT keeps a re-run against the same tenant harmless.
  await owner.query(
    `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date, period_key, label)
     VALUES ($1, 2026, 11, '2026-11-21', '2026-12-20', $2, 'Transition Nov 21 to Dec 20')
     ON CONFLICT DO NOTHING`,
    [ctx.tenantId, PERIOD_KEY],
  );
});

test.afterAll(async () => {
  if (owner) await owner.end().catch(() => undefined);
});

test('the New run wizard fills the period from a stored period, and manual entry still works', async ({ page }) => {
  await login(page, ctx);
  await page.goto('/payroll');

  await page.getByRole('button', { name: 'New run' }).first().click();
  // The wizard opens on "Before you run"; the dates are the second step.
  await page.getByRole('button', { name: 'Continue' }).click();

  const picker = page.getByLabel('Stored period (optional)');
  await expect(picker).toBeVisible();
  // The first option is the empty one: an operator who just types dates
  // starts with no stored period selected.
  await expect(picker).toHaveValue('');

  await picker.selectOption(PERIOD_KEY);

  // The stored row's EXACT dates, not its month: resolvePeriod keys on
  // start/end, so a sibling period in the same month can never be paid.
  await expect(page.getByLabel('Period start')).toHaveValue('2026-11-21');
  await expect(page.getByLabel('Period end')).toHaveValue('2026-12-20');
  // November 2026 falls in FY 2026-27 (April-March).
  await expect(page.getByLabel('Financial year')).toHaveValue('2026-27');
  // The identity that will be sent is shown to the operator. Exact text, so
  // the assertion can only land on the line itself, not on an ancestor.
  await expect(
    page.getByText(`Selected period key: ${PERIOD_KEY}`, { exact: true }),
  ).toBeVisible();

  // Manual entry is still editable afterwards - the picker is a shortcut,
  // not a replacement.
  await page.getByLabel('Period start').fill('2026-11-01');
  await expect(page.getByLabel('Period start')).toHaveValue('2026-11-01');
});
