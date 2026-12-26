/**
 * Building engine snapshots from the database.
 *
 * This is the bridge between "rows" and "money": employee master + effective
 * salary version + attendance days → the pure input the engine consumes. The
 * assembler never computes anything; it only assembles, so every rule stays in
 * the engine and every number stays traceable.
 *
 * The caller owns the transaction and the tenant context.
 */
import type pg from 'pg';
import type { Paise } from '@hrms/money';
import type {
  AttendanceDay,
  AttendanceSummary,
  ComponentDef,
  EmployeeSnapshot,
  TdsDeductions,
  WageCharacter,
} from '@hrms/payroll-engine';
import { parsePerquisiteAndLtaItems } from '@hrms/payroll-engine';
import { financialYearOf, readPriorTdsYtd, type TdsYtd } from './tds-ledger.js';

/**
 * A payroll input is missing or unusable (no salary version, no dates).
 * The API turns this into a 400 with the message — it is the user's problem to
 * fix, not a server fault. Framework-neutral on purpose: this package must not
 * depend on Nest.
 */
export class PayrollInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayrollInputError';
  }
}

export interface PeriodWindow {
  periodStart: string;
  periodEnd: string;
}

/**
 * A per-employee decision for a full-and-final settlement run.
 *
 * `leaveEncashmentDays` is optional: when omitted (or null) the assembler
 * derives the encashable leave balance from the append-only leave ledger as
 * of the employee's exit date (or the period end). `noticePayDays` is a
 * DECISION, never derived from the contractual notice period: null/omitted
 * means "not recorded" and the engine warns; 0 means notice was served and
 * nothing is payable.
 */
export interface SettlementInput {
  employeeId: string;
  noticePayDays?: number | null;
  leaveEncashmentDays?: number | null;
  /** Separation reason for statutory gratuity waivers / routes (CoSS s.53) (F-39). */
  terminationReason?: EmployeeSnapshot['gratuity']['terminationReason'];
}

/** The same rule the engine uses: these run kinds carry terminal dues. */
export function isSettlementRunKind(runKind?: string | null): boolean {
  return /settle|final|fnf/i.test(runKind ?? '');
}

interface LeaveBalanceRow {
  employee_id: string;
  days: string;
}

interface EmployeeRow {
  id: string;
  employee_code: string;
  /** Null once the master allows a draft employee without a date of birth. */
  date_of_birth: string | null;
  gender: 'MALE' | 'FEMALE' | 'OTHER' | null;
  /** Null while the employee is a DRAFT: the assembler refuses such a run. */
  date_of_joining: string | null;
  date_of_exit: string | null;
  /** Coverage start dates (migration 0093); null = legacy boolean flags govern. */
  epf_member_from: string | null;
  eps_member_from: string | null;
  statutory_flags: Record<string, unknown>;
  state_code: string | null;
  local_body: string | null;
  location_id: string | null;
  tenant_id: string;
  employment_type: string | null;
}

interface SalaryVersionRow {
  employee_id: string;
  structure_id: string;
  ctc_paisa: string;
  components: { components?: ComponentDef[]; monthly?: Record<string, string> };
  valid_from: string;
  valid_to: string | null;
}

interface AttendanceRow {
  employee_id: string;
  day_date: string;
  status: AttendanceDay['status'];
  worked_minutes: number;
  ot_minutes: number;
}

interface RosterRow {
  employee_id: string | null;
  location_id: string | null;
  effective_from: string;
  effective_to: string | null;
  weekly_offs: number[];
}

interface HolidayRow {
  location_id: string | null;
  holiday_date: string;
  kind: 'PUBLIC' | 'OPTIONAL' | 'RESTRICTED';
}

interface TdsDeclarationRow {
  employee_id: string;
  regime: 'NEW' | 'OLD';
  hra_monthly_rent_paisa: string | null;
  hra_city: string | null;
  children_count: number;
  annual_claims: Record<string, string>;
  deductions: Record<string, string>;
  previous_employer_income_paisa: string;
  previous_employer_tds_paisa: string;
  annual_employer_nps_paisa: string;
  financial_year: string;
}

interface OneTimeRow {
  employee_id: string;
  code: string;
  label: string;
  kind: 'EARNING' | 'DEDUCTION';
  amount_paisa: string;
  wage_character: string | null;
}

interface ReimbursementRow {
  employee_id: string;
  id: string;
  purpose: string;
  amount_paisa: string;
  incurred_on: string;
}

interface FbpRow {
  employee_id: string;
  daily_paisa: string;
  effective_from: string;
  effective_to: string | null;
}

interface LoanInstalmentRow {
  employee_id: string;
  id?: string;
  due_date?: string;
  total_paisa: string;
}

export function ageInYears(dateOfBirth: string | null, asOf: string): number | null {
  // A missing date of birth must stay missing. Turning it into `NaN` (which is
  // what `new Date('nullT00:00:00Z')` used to produce) defeats every
  // `ageYears === null` guard in the engine, and a Karnataka employee of
  // unknown age would silently be charged the tax a senior citizen is exempt
  // from.
  if (dateOfBirth === null || dateOfBirth === undefined || dateOfBirth === '') return null;
  const birth = new Date(`${dateOfBirth}T00:00:00Z`);
  const end = new Date(`${asOf}T00:00:00Z`);
  if (Number.isNaN(birth.getTime()) || Number.isNaN(end.getTime())) return null;
  let age = end.getUTCFullYear() - birth.getUTCFullYear();
  const monthDelta = end.getUTCMonth() - birth.getUTCMonth();
  if (monthDelta < 0 || (monthDelta === 0 && end.getUTCDate() < birth.getUTCDate())) {
    age -= 1;
  }
  return age;
}

/**
 * The manual PT/LWF override fields of a statutory-flags object, or nothing.
 *
 * ONLY a digits-only paise string is carried (the API validates the pair on
 * write); an old row with anything else contributes no key, so no existing
 * snapshot or inputHash changes.
 */
function manualOverrideFields(
  flags: Record<string, unknown>,
  kind: 'pt' | 'lwf',
): { manualOverridePaise?: string; manualOverrideReason?: string } {
  const amount = flags[`${kind}ManualOverridePaise`];
  if (typeof amount !== 'string' || !/^\d+$/.test(amount)) return {};
  const reason = flags[`${kind}ManualOverrideReason`];
  return {
    manualOverridePaise: amount,
    ...(typeof reason === 'string' && reason.trim().length > 0
      ? { manualOverrideReason: reason }
      : {}),
  };
}

export function summariseAttendance(rows: readonly AttendanceRow[]): AttendanceSummary {
  const summary: AttendanceSummary = {
    presentDays: 0,
    halfDays: 0,
    absentDays: 0,
    lopLeaveDays: 0,
    paidLeaveDays: 0,
    weeklyOffDays: 0,
    holidayDays: 0,
    onDutyDays: 0,
    otMinutes: 0,
  };
  for (const row of rows) {
    summary.otMinutes += Number(row.ot_minutes ?? 0);
    switch (row.status) {
      case 'PRESENT':
      case 'WFH':
      case 'MATERNITY':
        summary.presentDays += 1;
        break;
      case 'HALF_DAY':
        summary.halfDays += 1;
        break;
      case 'ABSENT':
        summary.absentDays += 1;
        break;
      case 'LOP_LEAVE':
        summary.lopLeaveDays += 1;
        break;
      case 'PAID_LEAVE':
        summary.paidLeaveDays += 1;
        break;
      case 'WEEKLY_OFF':
        summary.weeklyOffDays += 1;
        break;
      case 'HOLIDAY':
        summary.holidayDays += 1;
        break;
      case 'ON_DUTY':
        summary.onDutyDays += 1;
        break;
    }
  }
  return summary;
}

/**
 * Assemble the snapshots of the given employees for a period.
 *
 * The salary version is the one in force ON THE PERIOD END — the same rule the
 * UI shows ("as of" the payroll month). A mid-month salary revision is handled
 * by the ChangeSet flow, which closes the old version with a valid_to date; for
 * periods that straddle a revision the caller should split the run.
 */
/**
 * The calendar days between two dates, inclusive.
 *
 * Date-only strings are walked in UTC: a local-time walk would drift a day
 * across a DST change and put the holiday on the wrong date.
 */
export function calendarDays(start: string, end: string): string[] {
  const days: string[] = [];
  const cursor = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  while (cursor.getTime() <= last.getTime()) {
    days.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

export async function assembleSnapshots(
  client: pg.PoolClient,
  employeeIds: readonly string[],
  period: PeriodWindow,
  options?: {
    runKind?: string;
    settlement?: boolean;
    settlementInputs?: readonly SettlementInput[];
  },
): Promise<EmployeeSnapshot[]> {
  if (employeeIds.length === 0) return [];
  const settlement = options?.settlement === true || isSettlementRunKind(options?.runKind);

  const employees = await client.query<EmployeeRow>(
    `SELECT e.id, e.employee_code, e.date_of_birth, e.gender, e.date_of_joining,
            e.date_of_exit, e.epf_member_from::text AS epf_member_from,
            e.eps_member_from::text AS eps_member_from,
            e.statutory_flags, e.employment_type, l.state_code, l.local_body,
            l.id AS location_id, e.tenant_id
       FROM employees e
       LEFT JOIN work_locations l
         ON l.tenant_id = e.tenant_id AND l.id = e.location_id
      WHERE e.id = ANY($1::uuid[])
      ORDER BY e.employee_code`,
    [employeeIds],
  );

  // An INNER JOIN used to drop an employee with no work location SILENTLY: no
  // snapshot, no line, no statement, no net pay and no error. A run that pays
  // fewer people than it was asked to is the worst kind of quiet, so the
  // assembler now refuses and names who is missing and why.
  const assembledIds = new Set(employees.rows.map((row) => row.id));
  const unknown = [...new Set(employeeIds)].filter((id) => !assembledIds.has(id));
  const withoutLocation = employees.rows.filter(
    (row) => row.location_id === null || row.state_code === null,
  );
  // A DRAFT may be saved with no date of joining (migration 0083); payroll
  // cannot count the days of a person whose employment never started. The
  // string 'null' used to flow into the date comparisons, where it compared
  // as a date later than every real one - so the run is refused here, by
  // name, instead.
  const withoutJoining = employees.rows.filter((row) => row.date_of_joining === null);
  if (unknown.length > 0 || withoutLocation.length > 0 || withoutJoining.length > 0) {
    const parts: string[] = [];
    if (unknown.length > 0) {
      parts.push(`${unknown.length} employee id(s) match no employee of this tenant`);
    }
    if (withoutLocation.length > 0) {
      parts.push(
        `these employees have no work location, so their statutory state is unknown: ${withoutLocation
          .map((row) => row.employee_code)
          .join(', ')}`,
      );
    }
    if (withoutJoining.length > 0) {
      parts.push(
        `these employees have no date of joining, so their payroll days cannot be counted: ${withoutJoining
          .map((row) => row.employee_code)
          .join(', ')}`,
      );
    }
    throw new PayrollInputError(
      `the run cannot be assembled: ${parts.join('; ')}. Give every employee a work location and a date of joining before running payroll.`,
    );
  }

  // Every row from here on has a work location and a joining date: the check
  // above refused the run otherwise, and the type says so.
  const rows = employees.rows as Array<
    EmployeeRow & { location_id: string; state_code: string; date_of_joining: string }
  >;

  const ids = rows.map((row) => row.id);
  const salaryVersions = await client.query<SalaryVersionRow>(
    `SELECT employee_id, structure_id, ctc_paisa, components, valid_from, valid_to
       FROM employee_salary_versions
      WHERE employee_id = ANY($1::uuid[])
        AND valid_from <= $2
        AND (valid_to IS NULL OR valid_to >= $3)
      ORDER BY employee_id, valid_from ASC`,
    [ids, period.periodEnd, period.periodStart],
  );
  const attendance = await client.query<AttendanceRow>(
    `SELECT employee_id, day_date, status, worked_minutes, ot_minutes
       FROM attendance_days
      WHERE employee_id = ANY($1::uuid[])
        AND day_date BETWEEN $2 AND $3
      ORDER BY employee_id, day_date`,
    [ids, period.periodStart, period.periodEnd],
  );

  const locationIds = [...new Set(rows.map((row) => row.location_id))];

  const rosters = await client.query<RosterRow>(
    `SELECT employee_id, location_id, effective_from, effective_to, weekly_offs
       FROM shift_rosters
      WHERE tenant_id = $1
        AND (employee_id = ANY($2::uuid[]) OR location_id = ANY($3::uuid[]))
        AND effective_from <= $4::date
        AND (effective_to IS NULL OR effective_to >= $5::date)`,
    [rows[0]!.tenant_id, ids, locationIds, period.periodEnd, period.periodStart],
  );

  // The tenant's holiday calendar. A public holiday the sheet does not carry
  // must not cost the employee a day's pay: the day is a HOLIDAY, not an
  // absence. A holiday for a location applies to that location only; a
  // holiday with no location applies to all of them. An OPTIONAL holiday is
  // left alone - the establishment decides, and a missing day stays missing so
  // the run says so.
  const holidays = await client.query<HolidayRow>(
    `SELECT location_id, holiday_date, kind
       FROM holidays
      WHERE tenant_id = $1
        AND holiday_date BETWEEN $2 AND $3`,
    [rows[0]!.tenant_id, period.periodStart, period.periodEnd],
  );

  const tdsDeclarations = await client.query<TdsDeclarationRow>(
    `SELECT DISTINCT ON (employee_id) employee_id, regime, hra_monthly_rent_paisa, hra_city,
            children_count, annual_claims, deductions, previous_employer_income_paisa,
            previous_employer_tds_paisa, annual_employer_nps_paisa, financial_year
       FROM tds_declarations
      WHERE employee_id = ANY($1::uuid[])
        AND recorded_until IS NULL
        AND valid_from <= $2::date
      ORDER BY employee_id, valid_from DESC`,
    [ids, period.periodEnd],
  );

  const oneTimeEntries = await client.query<OneTimeRow>(
    `SELECT o.employee_id, o.code, o.label, o.kind, o.amount_paisa, o.wage_character
       FROM one_time_entries o
       JOIN payroll_periods p ON p.tenant_id = o.tenant_id AND p.id = o.period_id
      WHERE o.employee_id = ANY($1::uuid[])
        AND p.start_date = $2::date AND p.end_date = $3::date`,
    [ids, period.periodStart, period.periodEnd],
  );

  const reimbursements = await client.query<ReimbursementRow>(
    `SELECT employee_id, id, purpose, amount_paisa, incurred_on
       FROM employee_reimbursements
      WHERE employee_id = ANY($1::uuid[])
        AND status = 'APPROVED'
        AND incurred_on BETWEEN $2::date AND $3::date`,
    [ids, period.periodStart, period.periodEnd],
  );

  const fbpRows = await client.query<FbpRow>(
    `SELECT employee_id, daily_paisa, effective_from, effective_to
       FROM employee_fbp
      WHERE employee_id = ANY($1::uuid[])
        AND effective_from <= $3::date
        AND (effective_to IS NULL OR effective_to >= $2::date)`,
    [ids, period.periodStart, period.periodEnd],
  );

  // Every unpaid instalment DUE ON OR BEFORE the period end is recovered —
  // not just instalments whose due month equals the pay month. The old
  // month-equality filter silently skipped overdue instalments from earlier
  // months, losing the recovery forever (F-42). The remaining unpaid balance
  // is selected so a partially recovered instalment is picked up again.
  const loanInstalments = await client.query<LoanInstalmentRow>(
    `SELECT l.employee_id,
            li.id,
            li.due_date::text AS due_date,
            (li.total_paisa - COALESCE(li.recovered_paisa, 0))::text AS total_paisa
       FROM employee_loan_instalments li
       JOIN employee_loans l
         ON l.tenant_id = li.tenant_id AND l.id = li.loan_id
      WHERE l.employee_id = ANY($1::uuid[])
        AND l.status = 'ACTIVE'
        AND li.deducted = false
        AND COALESCE(li.recovered_paisa, 0) < li.total_paisa
        AND li.due_date <= $2::date
      ORDER BY l.employee_id, li.due_date, li.id`,
    [ids, period.periodEnd],
  );

  // Leave encashment at settlement is derived from the append-only leave
  // ledger, not guessed: only encashable leave types count, and only rows up
  // to the earlier of the employee's exit date and the period end. A manual
  // ENCASHMENT row posted after the exit date (LeaveService.encash dates it
  // "today") is still counted up to the period end, because that leave was
  // already paid and must not be paid a second time by the settlement run.
  // Without this query the engine warned LEAVE_ENCASHMENT_DATA_MISSING on
  // every full-and-final run.
  const leaveBalances = settlement
    ? await client.query<LeaveBalanceRow>(
        `SELECT ll.employee_id, COALESCE(SUM(ll.qty), 0) AS days
           FROM leave_ledger ll
           JOIN leave_types lt
             ON lt.tenant_id = ll.tenant_id AND lt.id = ll.leave_type_id
           JOIN employees e
             ON e.tenant_id = ll.tenant_id AND e.id = ll.employee_id
          WHERE ll.tenant_id = $2
            AND ll.employee_id = ANY($1::uuid[])
            AND lt.encashable = true
            AND (
              ll.day_date <= LEAST($3::date, COALESCE(e.date_of_exit, $3::date))
              OR (ll.reference_type = 'ENCASHMENT' AND ll.day_date <= $3::date)
            )
          GROUP BY ll.employee_id`,
        [ids, rows[0]!.tenant_id, period.periodEnd],
      )
    : { rows: [] as LeaveBalanceRow[] };

  const versionsByEmployee = new Map<string, SalaryVersionRow[]>();
  for (const row of salaryVersions.rows) {
    const list = versionsByEmployee.get(row.employee_id) ?? [];
    list.push(row);
    versionsByEmployee.set(row.employee_id, list);
  }
  // The paid holidays: the ones that apply to every location, and the ones
  // that apply to a single location. An OPTIONAL holiday is left to the
  // establishment - a missing day stays missing, so the run says so.
  const holidaysEverywhere = new Set<string>();
  const holidaysByLocation = new Map<string, Set<string>>();
  for (const row of holidays.rows) {
    if (row.kind === 'OPTIONAL') continue;
    const date = String(row.holiday_date);
    if (row.location_id === null) {
      holidaysEverywhere.add(date);
      continue;
    }
    const set = holidaysByLocation.get(row.location_id) ?? new Set<string>();
    set.add(date);
    holidaysByLocation.set(row.location_id, set);
  }

  const daysByEmployee = new Map<string, AttendanceRow[]>();
  for (const row of attendance.rows) {
    const list = daysByEmployee.get(row.employee_id) ?? [];
    list.push(row);
    daysByEmployee.set(row.employee_id, list);
  }

  const tdsByEmployee = new Map<string, TdsDeclarationRow>();
  for (const row of tdsDeclarations.rows) {
    if (!tdsByEmployee.has(row.employee_id)) tdsByEmployee.set(row.employee_id, row);
  }

  // What earlier months of the SAME financial year already put in the TDS
  // ledger: the taxable salary (after exemptions), the TDS deducted and the
  // professional tax. Without this every month's projection started from
  // zero and deducted the annual tax afresh as `remaining` shrank.
  const priorTdsByEmployee: Map<string, TdsYtd> =
    tdsDeclarations.rows.length === 0
      ? new Map()
      : await readPriorTdsYtd(client, ids, financialYearOf(period.periodStart), period.periodStart);

  const oneTimeByEmployee = new Map<string, OneTimeRow[]>();
  for (const row of oneTimeEntries.rows) {
    const list = oneTimeByEmployee.get(row.employee_id) ?? [];
    list.push(row);
    oneTimeByEmployee.set(row.employee_id, list);
  }

  // Rule 15 perquisite & Rule 278 LTA evidence rows (table added in 0102).
  // Table-absent (42P01 on a pre-0102 DB or lightweight mock client) degrades to
  // empty cleanly; every other database error propagates loudly.
  const parsedPerquisiteRows = new Map<string, unknown>();
  try {
    const perqRows = await client.query<{ employee_id: string; items: unknown }>(
      `SELECT employee_id, items
         FROM employee_perquisite_inputs
        WHERE employee_id = ANY($1::uuid[])
          AND period_start = $2::date
          AND period_end = $3::date`,
      [ids, period.periodStart, period.periodEnd],
    );
    for (const r of perqRows.rows) {
      parsedPerquisiteRows.set(r.employee_id, r.items);
    }
  } catch (err) {
    if ((err as { code?: string })?.code !== '42P01') throw err;
  }

  const reimbursementsByEmployee = new Map<string, ReimbursementRow[]>();
  for (const row of reimbursements.rows) {
    const list = reimbursementsByEmployee.get(row.employee_id) ?? [];
    list.push(row);
    reimbursementsByEmployee.set(row.employee_id, list);
  }

  const fbpByEmployee = new Map<string, FbpRow[]>();
  for (const row of fbpRows.rows) {
    const list = fbpByEmployee.get(row.employee_id) ?? [];
    list.push(row);
    fbpByEmployee.set(row.employee_id, list);
  }

  const loanInstalmentsByEmployee = new Map<string, LoanInstalmentRow[]>();
  for (const row of loanInstalments.rows) {
    const list = loanInstalmentsByEmployee.get(row.employee_id) ?? [];
    list.push(row);
    loanInstalmentsByEmployee.set(row.employee_id, list);
  }

  const leaveBalanceByEmployee = new Map<string, number>();
  for (const row of leaveBalances.rows) {
    const days = Number(row.days);
    // A negative encashable balance cannot be encashed; treat it as zero.
    leaveBalanceByEmployee.set(row.employee_id, Number.isFinite(days) && days > 0 ? days : 0);
  }

  const settlementInputByEmployee = new Map<string, SettlementInput>();
  if (settlement) {
    for (const input of options?.settlementInputs ?? []) {
      if (input && typeof input.employeeId === 'string') {
        settlementInputByEmployee.set(input.employeeId, input);
      }
    }
  }

  const assembled: EmployeeSnapshot[] = [];
  for (const employee of rows) {
    const versions = versionsByEmployee.get(employee.id) ?? [];
    if (versions.length === 0) {
      throw new PayrollInputError(
        `Employee ${employee.employee_code} has no salary version effective in ${period.periodStart}..${period.periodEnd}. ` +
          'Add a salary version for the period before running payroll.',
      );
    }
    // Version effective at period end drives the top-level (single-version) path.
    const version = versions.reduce((latest, v) =>
      v.valid_from > latest.valid_from ? v : latest,
    );
    const flags = employee.statutory_flags ?? {};
    const allDays = daysByEmployee.get(employee.id) ?? [];
    // Only days inside the employee's service window count: a mid-month joiner
    // or leaver must not be charged LOP/absence for days before joining or
    // after leaving, even if the sheet carries rows for them.
    const days = allDays.filter((row) => {
      const date = String(row.day_date);
      if (date < String(employee.date_of_joining)) return false;
      if (employee.date_of_exit !== null && date > String(employee.date_of_exit)) return false;
      return true;
    });
    if (days.length === 0) {
      throw new PayrollInputError(
        `Employee ${employee.employee_code} has no attendance rows in service for ${period.periodStart}..${period.periodEnd}. ` +
          'Record attendance for the period before running payroll.',
      );
    }

    // A paid holiday the sheet does not carry is a HOLIDAY, not an absence:
    // the employee is paid for it. A day that is neither on the sheet nor a
    // holiday stays missing - the run says so rather than guessing.
    const paidHolidays = new Set<string>([
      ...holidaysEverywhere,
      ...(holidaysByLocation.get(employee.location_id) ?? []),
    ]);
    if (paidHolidays.size > 0) {
      const carried = new Set(days.map((row) => String(row.day_date)));
      for (const date of calendarDays(period.periodStart, period.periodEnd)) {
        if (date < String(employee.date_of_joining)) continue;
        if (employee.date_of_exit !== null && date > String(employee.date_of_exit)) continue;
        if (carried.has(date)) continue;
        if (!paidHolidays.has(date)) continue;
        days.push({
          employee_id: employee.id,
          day_date: date,
          status: 'HOLIDAY',
          worked_minutes: 0,
          ot_minutes: 0,
        });
      }
    }
    // Effective-dated roster: which days are this employee's rostered days off.
    // Employee-level roster wins over location-level; latest effective_from wins.
    const rosteredOffDates: string[] = [];
    let hasRoster = false;
    for (const date of calendarDays(period.periodStart, period.periodEnd)) {
      if (date < String(employee.date_of_joining)) continue;
      if (employee.date_of_exit !== null && date > String(employee.date_of_exit)) continue;
      const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
      const applicable = rosters.rows
        .filter((r) => r.employee_id === employee.id || (r.employee_id === null && r.location_id === employee.location_id))
        .filter((r) => String(r.effective_from) <= date && (r.effective_to === null || String(r.effective_to) >= date))
        .sort((a, b) => {
          const aEmp = a.employee_id === employee.id ? 1 : 0;
          const bEmp = b.employee_id === employee.id ? 1 : 0;
          if (aEmp !== bEmp) return bEmp - aEmp;
          return String(b.effective_from).localeCompare(String(a.effective_from));
        });
      const roster = applicable[0];
      if (!roster) continue;
      hasRoster = true;
      if ((roster.weekly_offs ?? []).includes(dow)) rosteredOffDates.push(date);
    }

    const dayRows: AttendanceDay[] = days.map((row) => ({
      date: String(row.day_date),
      status: row.status,
      workedMinutes: Number(row.worked_minutes ?? 0),
      otMinutes: Number(row.ot_minutes ?? 0),
    }));

    // Salary JSON contract: `monthly` values are PAISE as integer strings
    // (the engine's native unit). Never rupees, never floats — a ×100 mistake
    // here would be a payslip wrong by two orders of magnitude, so anything
    // that is not a plain integer is rejected.
    const monthly: Record<string, Paise> = {};
    for (const [code, amount] of Object.entries(version.components.monthly ?? {})) {
      const text = String(amount).trim();
      if (!/^-?\d+$/.test(text)) {
        throw new Error(
          `Employee ${employee.employee_code}: monthly amount for ${code} must be integer paise, got "${amount}".`,
        );
      }
      monthly[code] = BigInt(text) as Paise;
    }

    // Effective-dated slices for mid-period revisions.
    const salarySlices = versions.map((v) => {
      const m: Record<string, Paise> = {};
      for (const [code, amount] of Object.entries(v.components.monthly ?? {})) {
        const text = String(amount).trim();
        if (!/^-?\d+$/.test(text)) {
          throw new Error(
            `Employee ${employee.employee_code}: monthly amount for ${code} must be integer paise, got "${amount}".`,
          );
        }
        m[code] = BigInt(text) as Paise;
      }
      const from = v.valid_from > period.periodStart ? v.valid_from : period.periodStart;
      const to =
        v.valid_to === null || v.valid_to === undefined
          ? period.periodEnd
          : v.valid_to < period.periodEnd
            ? v.valid_to
            : period.periodEnd;
      return {
        from,
        to,
        validFrom: v.valid_from,
        validTo: v.valid_to,
        structure: {
          code: 'SALARY_VERSION',
          name: `Salary version ${v.valid_from}`,
          components: v.components.components ?? [],
        },
        monthly: m,
      };
    }).filter((s) => s.from <= s.to);

    const settlementInput = settlementInputByEmployee.get(employee.id);
    const leaveEncashmentDays = settlement
      ? settlementInput?.leaveEncashmentDays !== undefined &&
        settlementInput?.leaveEncashmentDays !== null
        ? settlementInput.leaveEncashmentDays
        : (leaveBalanceByEmployee.get(employee.id) ?? 0)
      : undefined;
    const noticePayDays = settlement
      ? (settlementInput?.noticePayDays ?? null)
      : undefined;

    const perqRaw = parsedPerquisiteRows.get(employee.id);
    const perqParsed = perqRaw !== undefined ? parsePerquisiteAndLtaItems(perqRaw) : { perquisites: [], ltaClaims: [], errors: [] };
    if (perqParsed.errors.length > 0) {
      throw new PayrollInputError(
        `Employee ${employee.employee_code}: stored perquisite/LTA inputs are invalid: ${perqParsed.errors.slice(0, 5).join('; ')}`,
      );
    }
    const disabledEsi = flags.personWithDisability === true || flags.esiDisabled === true;

    assembled.push({
      // Only apprentices carry `employmentType` in the snapshot, so no other
      // employee's inputHash changes for a field it never reads.
      ...(employee.employment_type === 'APPRENTICE_NAPS' || employee.employment_type === 'APPRENTICE_NATS'
        ? { employmentType: employee.employment_type }
        : {}),
      employeeId: employee.id,
      employeeCode: employee.employee_code,
      joinDate: String(employee.date_of_joining),
      exitDate: employee.date_of_exit === null ? null : String(employee.date_of_exit),
      state: employee.state_code,
      localBody: employee.local_body,
      structure: {
        code: 'SALARY_VERSION',
        name: `Salary version ${version.valid_from}`,
        components: version.components.components ?? [],
      },
      monthly,
      salarySlices,
      salaryVersions: salarySlices,
      slices: salarySlices,
      versions: salarySlices,
      revisions: salarySlices,
      attendance: summariseAttendance(days),
      days: dayRows.length > 0 ? dayRows : null,
      rosteredOffDates: hasRoster ? rosteredOffDates : undefined,
      oneTime: [
        ...(oneTimeByEmployee.get(employee.id) ?? []).map((row) => {
          const character = ((row.wage_character as WageCharacter | null) ?? 'SPECIAL_ALLOWANCE');
          // One-time bonus / arrears / incentive EARNING is taxable salary (F-30/F-12):
          // it was previously forced to tdsWage: false, letting bonuses escape TDS.
          // Only reimbursement character rows are non-taxable.
          const tdsWage = row.kind === 'EARNING' && character !== 'REIMBURSEMENT' && row.code !== 'REIMBURSEMENT';
          return {
            code: row.code,
            name: row.label,
            kind: row.kind,
            amountPaise: BigInt(row.amount_paisa) as Paise,
            character,
            tdsWage,
            ...(row.kind === 'DEDUCTION' && row.code.startsWith('ARREARS_') ? { statutoryDeduction: true } : {}),
          };
        }),
        ...(reimbursementsByEmployee.get(employee.id) ?? []).map((row) => ({
          code: 'REIMBURSEMENT',
          name: `Reimbursement: ${row.purpose}`,
          kind: 'EARNING' as const,
          amountPaise: BigInt(row.amount_paisa) as Paise,
          character: 'REIMBURSEMENT' as WageCharacter,
          tdsWage: false,
        })),
      ],
      fbp: (fbpByEmployee.get(employee.id) ?? []).map((row) => ({
        dailyPaise: BigInt(row.daily_paisa) as Paise,
        effectiveFrom: row.effective_from,
        effectiveTo: row.effective_to,
      })),
      loans: (loanInstalmentsByEmployee.get(employee.id) ?? []).map((row) => ({
        code: 'LOAN_EMI',
        name: 'Loan EMI',
        amountPaise: BigInt(row.total_paisa) as Paise,
      })),
      pf: {
        applicable: flags.pf !== false,
        wageBasis: flags.pfWageBasis === 'ACTUAL' ? 'ACTUAL' : 'CEILING',
        // EPS diversion of 8.33% is an explicit eligibility decision (wages at
        // joining/implementation <= ₹25,000). A missing flag must not default
        // every new employee into EPS (F-38).
        epsEligible: flags.pfEps === true,
        vpfRate: typeof flags.pfVpfRate === 'string' ? flags.pfVpfRate : null,
        // Coverage start dates (0093). Included ONLY when recorded, so every
        // existing snapshot keeps its exact inputHash.
        ...(employee.epf_member_from !== null ? { epfFrom: employee.epf_member_from } : {}),
        ...(employee.eps_member_from !== null ? { epsFrom: employee.eps_member_from } : {}),
      },
      esi: {
        applicable: flags.esi === true,
        ...(disabledEsi ? { disabled: true } : {}),
      },
      pt: {
        exempt: flags.ptExempt === true,
        exemptReason:
          typeof flags.ptExemptReason === 'string' ? flags.ptExemptReason : undefined,
        gender: employee.gender,
        ageYears: ageInYears(employee.date_of_birth, period.periodEnd),
        // Operator-entered PT/LWF (client convention, O9): carried ONLY when a
        // valid digits-only paise string is stored, so every existing
        // snapshot - and its inputHash - stays byte-identical.
        ...manualOverrideFields(flags, 'pt'),
      },
      lwf: {
        exempt: flags.lwfExempt === true,
        supervisory: flags.lwfSupervisory === true,
        ...manualOverrideFields(flags, 'lwf'),
      },
      gratuity: {
        eligible: flags.gratuityEligible !== false,
        yearsOfService: typeof flags.yearsOfService === 'string' ? flags.yearsOfService : '0',
        ...(settlement && settlementInput?.terminationReason ? { terminationReason: settlementInput.terminationReason } : {}),
      },
      bonus: {
        daysWorkedInYear:
          typeof flags.bonusDaysWorkedInYear === 'number' ? flags.bonusDaysWorkedInYear : null,
      },
      settlement,
      runKind: options?.runKind,
      ...(settlement ? { leaveEncashmentDays, noticePayDays } : {}),
      tds: (() => {
        const decl = tdsByEmployee.get(employee.id);
        if (!decl) return null;
        const month = Number(period.periodStart.slice(5, 7));
        const monthsElapsedBefore = month >= 4 ? month - 4 : month + 8;
        const annualClaims: Record<string, bigint> = {};
        for (const [k, v] of Object.entries(decl.annual_claims ?? {})) annualClaims[k] = BigInt(String(v));
        const deductions: Record<string, bigint> = {};
        for (const [k, v] of Object.entries(decl.deductions ?? {})) {
          deductions[k] = BigInt(String(v));
        }
        // Map declaration deduction keys (80C etc.) to TdsDeductions field names.
        // Only the Chapter VI-A sections belong in TdsDeductions; Form 122 keys
        // (housePropertyLossPaisa etc.) map to their own TdsInput fields (F-25).
        const sectionKeyMap: Record<string, keyof TdsDeductions> = {
          '80C': 'section80C',
          '80D': 'section80D',
          '80CCD1B': 'section80CCD1B',
          '80G': 'section80G',
          '80TTA': 'section80TTA',
          '80E': 'section80E',
          '80GG': 'section80GG',
        };
        const mappedDeductions: TdsDeductions = {};
        for (const [k, sectionKey] of Object.entries(sectionKeyMap)) {
          if (deductions[k] !== undefined) {
            (mappedDeductions as Record<string, bigint>)[sectionKey] = deductions[k]!;
          }
        }
        const paiseExtra = (key: string): Paise | undefined => {
          const raw = (decl.deductions ?? {})[key];
          return typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? (BigInt(raw.trim()) as Paise) : undefined;
        };
        const hpLoss = paiseExtra('housePropertyLossPaisa');
        const otherHeadInc = paiseExtra('otherHeadIncomePaisa');
        const otherCredits = paiseExtra('otherTdsTcsCreditPaisa');
        const prior = priorTdsByEmployee.get(employee.id);
        // Senior-citizen old-regime slabs (60–79 / 80+) depend on age at any
        // time during the tax year, i.e. age on 31 March of the FY end
        // (s.2(100)). Passed only when senior so the snapshot input of every
        // under-60 employee stays byte-identical (F-40).
        const fyStartYear = Number(financialYearOf(period.periodStart).slice(0, 4));
        const taxYearEnd = Number.isFinite(fyStartYear)
          ? `${fyStartYear + 1}-03-31`
          : period.periodEnd;
        const tdsAgeYears = ageInYears(employee.date_of_birth, taxYearEnd);
        return {
          regime: decl.regime,
          monthsElapsedBefore,
          ytdTaxablePaise: (prior?.taxable ?? 0n) as Paise,
          ytdTdsPaise: (prior?.tds ?? 0n) as Paise,
          ytdPtPaise: (prior?.pt ?? 0n) as Paise,
          previousEmployerIncomePaise: BigInt(decl.previous_employer_income_paisa) as Paise,
          previousEmployerTdsPaise: BigInt(decl.previous_employer_tds_paisa) as Paise,
          deductions: mappedDeductions,
          hra:
            decl.hra_monthly_rent_paisa === null
              ? null
              : { monthlyRentPaise: BigInt(decl.hra_monthly_rent_paisa) as Paise, city: decl.hra_city ?? '' },
          childrenCount: decl.children_count,
          annualClaims,
          annualEmployerNpsPaise: BigInt(decl.annual_employer_nps_paisa) as Paise,
          ...(tdsAgeYears !== null && tdsAgeYears >= 60 ? { ageYears: tdsAgeYears } : {}),
          ...(hpLoss !== undefined ? { housePropertyLossPaise: hpLoss } : {}),
          ...(otherHeadInc !== undefined ? { otherHeadIncomePaise: otherHeadInc } : {}),
          ...(otherCredits !== undefined ? { otherTdsTcsCreditPaise: otherCredits } : {}),
          ...(flags.panMissing === true ? { panPresentAndValid: false } : {}),
        };
      })(),
      // Conditional spread: employees without perquisite rows keep exact prior snapshot/inputHash.
      ...(perqParsed.perquisites && perqParsed.perquisites.length > 0 ? { perquisites: perqParsed.perquisites } : {}),
      ...(perqParsed.ltaClaims && perqParsed.ltaClaims.length > 0 ? { ltaClaims: perqParsed.ltaClaims } : {}),
    });
  }
  return assembled;
}
