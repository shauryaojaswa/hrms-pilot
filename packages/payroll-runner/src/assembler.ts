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
} from '@hrms/payroll-engine';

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

interface EmployeeRow {
  id: string;
  employee_code: string;
  date_of_birth: string;
  gender: 'MALE' | 'FEMALE' | 'OTHER';
  date_of_joining: string;
  date_of_exit: string | null;
  statutory_flags: Record<string, unknown>;
  state_code: string;
  local_body: string | null;
}

interface SalaryVersionRow {
  employee_id: string;
  structure_id: string;
  ctc_paisa: string;
  components: { components?: ComponentDef[]; monthly?: Record<string, string> };
  valid_from: string;
}

interface AttendanceRow {
  employee_id: string;
  day_date: string;
  status: AttendanceDay['status'];
  worked_minutes: number;
  ot_minutes: number;
}

export function ageInYears(dateOfBirth: string, asOf: string): number {
  const birth = new Date(`${dateOfBirth}T00:00:00Z`);
  const end = new Date(`${asOf}T00:00:00Z`);
  let age = end.getUTCFullYear() - birth.getUTCFullYear();
  const monthDelta = end.getUTCMonth() - birth.getUTCMonth();
  if (monthDelta < 0 || (monthDelta === 0 && end.getUTCDate() < birth.getUTCDate())) {
    age -= 1;
  }
  return age;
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
export async function assembleSnapshots(
  client: pg.PoolClient,
  employeeIds: readonly string[],
  period: PeriodWindow,
): Promise<EmployeeSnapshot[]> {
  if (employeeIds.length === 0) return [];

  const employees = await client.query<EmployeeRow>(
    `SELECT e.id, e.employee_code, e.date_of_birth, e.gender, e.date_of_joining,
            e.date_of_exit, e.statutory_flags, l.state_code, l.local_body
       FROM employees e
       JOIN work_locations l
         ON l.tenant_id = e.tenant_id AND l.id = e.location_id
      WHERE e.id = ANY($1::uuid[])
      ORDER BY e.employee_code`,
    [employeeIds],
  );
  if (employees.rows.length === 0) return [];

  const ids = employees.rows.map((row) => row.id);
  const salaryVersions = await client.query<SalaryVersionRow>(
    `SELECT employee_id, structure_id, ctc_paisa, components, valid_from
       FROM employee_salary_versions
      WHERE employee_id = ANY($1::uuid[])
        AND valid_from <= $2
        AND (valid_to IS NULL OR valid_to >= $2)
      ORDER BY employee_id, valid_from DESC`,
    [ids, period.periodEnd],
  );
  const attendance = await client.query<AttendanceRow>(
    `SELECT employee_id, day_date, status, worked_minutes, ot_minutes
       FROM attendance_days
      WHERE employee_id = ANY($1::uuid[])
        AND day_date BETWEEN $2 AND $3
      ORDER BY employee_id, day_date`,
    [ids, period.periodStart, period.periodEnd],
  );

  const versionByEmployee = new Map<string, SalaryVersionRow>();
  for (const row of salaryVersions.rows) {
    if (!versionByEmployee.has(row.employee_id)) {
      versionByEmployee.set(row.employee_id, row);
    }
  }
  const daysByEmployee = new Map<string, AttendanceRow[]>();
  for (const row of attendance.rows) {
    const list = daysByEmployee.get(row.employee_id) ?? [];
    list.push(row);
    daysByEmployee.set(row.employee_id, list);
  }

  const assembled: EmployeeSnapshot[] = [];
  for (const employee of employees.rows) {
    const version = versionByEmployee.get(employee.id);
    if (!version) {
      // A missing salary version is the user's problem to fix, not a server
      // fault: say which employee and which date, as a 400.
      throw new PayrollInputError(
        `Employee ${employee.employee_code} has no salary version effective on ${period.periodEnd}. ` +
          'Add a salary version for the period before running payroll.',
      );
    }
    const flags = employee.statutory_flags ?? {};
    const days = daysByEmployee.get(employee.id) ?? [];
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

    assembled.push({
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
      attendance: summariseAttendance(days),
      days: dayRows.length > 0 ? dayRows : null,
      oneTime: [],
      loans: [],
      pf: {
        applicable: flags.pf !== false,
        wageBasis: flags.pfWageBasis === 'ACTUAL' ? 'ACTUAL' : 'CEILING',
        epsEligible: flags.pfEps !== false,
        vpfRate: typeof flags.pfVpfRate === 'string' ? flags.pfVpfRate : null,
      },
      esi: { applicable: flags.esi === true },
      pt: {
        exempt: flags.ptExempt === true,
        exemptReason:
          typeof flags.ptExemptReason === 'string' ? flags.ptExemptReason : undefined,
        gender: employee.gender,
        ageYears: ageInYears(String(employee.date_of_birth), period.periodEnd),
      },
      lwf: {
        exempt: flags.lwfExempt === true,
        supervisory: flags.lwfSupervisory === true,
      },
      gratuity: {
        eligible: flags.gratuityEligible !== false,
        yearsOfService: typeof flags.yearsOfService === 'string' ? flags.yearsOfService : '0',
      },
      bonus: {
        daysWorkedInYear:
          typeof flags.bonusDaysWorkedInYear === 'number' ? flags.bonusDaysWorkedInYear : null,
      },
      tds: null,
    });
  }
  return assembled;
}
