import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseService } from '../db/database.service.js';
import { OnboardingPreflightService } from '../employee-onboarding/preflight.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

interface Finding {
  employeeId: string | null;
  employeeCode: string | null;
  severity: 'BLOCKER' | 'WARNING';
  code: string;
  message: string;
  action: string;
  /** The override that excused a DOCUMENTS_INCOMPLETE finding, when one did. */
  overrideId?: string | null;
  /** The document types missing, when the finding is about documents. */
  missing?: string[];
}

const PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

function calendarDays(start: string, end: string): string[] {
  const days: string[] = [];
  const cursor = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  while (cursor.getTime() <= last.getTime()) {
    days.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

function periodBounds(period: string): { start: string; end: string } {
  const parts = period.split('-').map(Number);
  const y = parts[0] as number;
  const m = parts[1] as number;
  const start = `${period}-01`;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const end = `${period}-${String(lastDay).padStart(2, '0')}`;
  return { start, end };
}

@Injectable()
export class ValidationService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(OnboardingPreflightService) private readonly onboarding: OnboardingPreflightService,
  ) {}

  async runReport(context: TenantContext, period: string): Promise<unknown> {
    const match = PERIOD_RE.exec(period ?? '');
    const year = match ? Number(match[1]) : NaN;
    if (!match || !Number.isInteger(year) || year < 1900 || year > 2100) {
      throw new BadRequestException('period must be a valid YYYY-MM (months 01-12, years 1900-2100)');
    }
    const { start, end } = periodBounds(period);

    // The documents gate is the onboarding module's to compute: it reads the
    // requirements, the documents on file and any audited override, and calls
    // the ONE gate function the checklist also uses. It opens its OWN tenant
    // transaction, and withTenant is not re-entrant - so it is called here,
    // before the report's transaction, and merged into the findings below.
    const documentFindings = (await this.onboarding.findings(context, period)).findings;

    return this.db.withTenant(context.tenantId, async (client) => {
      const findings: Finding[] = [];

      const employees = await client.query<{
        id: string;
        employee_code: string;
        status: string;
        date_of_joining: string | null;
        date_of_exit: string | null;
        location_id: string | null;
      }>(
        `SELECT id, employee_code, status, date_of_joining, date_of_exit, location_id
           FROM employees WHERE tenant_id = $1 ORDER BY employee_code`,
        [context.tenantId],
      );

      const empIds = employees.rows.map((e) => e.id);

      // salary versions effective in period
      const salaryVersions = empIds.length
        ? await client.query<{
            employee_id: string;
            ctc_paisa: string;
            components: { components?: any[]; monthly?: Record<string, string> };
            valid_from: string;
            valid_to: string | null;
          }>(
            `SELECT employee_id, ctc_paisa, components, valid_from, valid_to
               FROM employee_salary_versions
              WHERE employee_id = ANY($1::uuid[])
                AND valid_from <= $2::date
                AND (valid_to IS NULL OR valid_to >= $3::date)`,
            [empIds, end, start],
          )
        : { rows: [] as any[] };

      // attendance
      //
      // locked_at comes along because the report has to be able to say
      // whether the period's attendance is FINAL. A sheet that is still open
      // can still change, and a payroll over it is a payroll over a guess.
      const attendance = empIds.length
        ? await client.query<{ employee_id: string; day_date: string; locked_at: string | null }>(
            `SELECT employee_id, day_date, locked_at FROM attendance_days
              WHERE employee_id = ANY($1::uuid[]) AND day_date BETWEEN $2::date AND $3::date`,
            [empIds, start, end],
          )
        : { rows: [] as any[] };

      // bank accounts
      const bankAccounts = empIds.length
        ? await client.query<{ employee_id: string }>(
            `SELECT DISTINCT employee_id FROM employee_bank_accounts
              WHERE employee_id = ANY($1::uuid[]) AND status = 'ACTIVE' AND is_primary`,
            [empIds],
          )
        : { rows: [] as any[] };

      // tds declarations
      const tds = empIds.length
        ? await client.query<{ employee_id: string }>(
            `SELECT DISTINCT ON (employee_id) employee_id FROM tds_declarations
              WHERE employee_id = ANY($1::uuid[]) AND recorded_until IS NULL AND valid_from <= $2::date
              ORDER BY employee_id, valid_from DESC`,
            [empIds, end],
          )
        : { rows: [] as any[] };

      // shift rosters
      const locationIds = [...new Set(employees.rows.map((e) => e.location_id))];
      const rosters = await client.query<{
        employee_id: string | null;
        location_id: string | null;
        effective_from: string;
        effective_to: string | null;
        weekly_offs: number[];
      }>(
        `SELECT employee_id, location_id, effective_from, effective_to, weekly_offs
           FROM shift_rosters
          WHERE tenant_id = $1
            AND (employee_id = ANY($2::uuid[]) OR location_id = ANY($3::uuid[]))
            AND effective_from <= $4::date
            AND (effective_to IS NULL OR effective_to >= $5::date)`,
        [context.tenantId, empIds, locationIds, end, start],
      );

      // holidays
      const holidays = await client.query<{ location_id: string | null; holiday_date: string; kind: string }>(
        `SELECT location_id, holiday_date, kind FROM holidays
          WHERE tenant_id = $1 AND holiday_date BETWEEN $2::date AND $3::date`,
        [context.tenantId, start, end],
      );

      const versionsByEmp = new Map<string, any[]>();
      for (const v of salaryVersions.rows) {
        const list = versionsByEmp.get(v.employee_id) ?? [];
        list.push(v);
        versionsByEmp.set(v.employee_id, list);
      }
      const attendanceByEmp = new Map<string, Set<string>>();
      // The days of each employee whose sheet row says it is LOCKED. A day
      // that is not on the sheet at all is not locked either - there is
      // nothing there to lock.
      const lockedDaysByEmp = new Map<string, Set<string>>();
      for (const a of attendance.rows) {
        const set = attendanceByEmp.get(a.employee_id) ?? new Set<string>();
        set.add(String(a.day_date));
        attendanceByEmp.set(a.employee_id, set);
        if (a.locked_at !== null && a.locked_at !== undefined) {
          const locked = lockedDaysByEmp.get(a.employee_id) ?? new Set<string>();
          locked.add(String(a.day_date));
          lockedDaysByEmp.set(a.employee_id, locked);
        }
      }
      const bankSet = new Set(bankAccounts.rows.map((r) => r.employee_id));
      const tdsSet = new Set(tds.rows.map((r) => r.employee_id));

      const holidaysEverywhere = new Set<string>();
      const holidaysByLocation = new Map<string, Set<string>>();
      for (const h of holidays.rows) {
        if (h.kind === 'OPTIONAL') continue;
        const d = String(h.holiday_date);
        if (h.location_id === null) holidaysEverywhere.add(d);
        else {
          const s = holidaysByLocation.get(h.location_id) ?? new Set<string>();
          s.add(d);
          holidaysByLocation.set(h.location_id, s);
        }
      }

      let readyCount = 0;
      const blockersByEmp = new Map<string, number>();
      // The period's attendance, counted: every in-service day of every
      // in-service employee, and how many of them carry a lock. The period is
      // locked only when the two are the same.
      let inServiceDayTotal = 0;
      let lockedInServiceDayTotal = 0;

      for (const emp of employees.rows) {
        const versions = versionsByEmp.get(emp.id) ?? [];
        let hasBlocker = false;

        // salary version
        if (versions.length === 0) {
          findings.push({
            employeeId: emp.id,
            employeeCode: emp.employee_code,
            severity: 'BLOCKER',
            code: 'NO_SALARY_VERSION',
            message: `Employee ${emp.employee_code} has no salary version effective in ${start}..${end}.`,
            action: 'Add a salary version effective for the period before running payroll.',
          });
          hasBlocker = true;
        } else {
          // components mismatch
          for (const v of versions) {
            const monthly = v.components?.monthly ?? {};
            const sum = Object.values(monthly).reduce((acc: bigint, val: any) => acc + BigInt(String(val).trim() || '0'), 0n);
            const ctc = BigInt(v.ctc_paisa);
            if (sum !== ctc) {
              findings.push({
                employeeId: emp.id,
                employeeCode: emp.employee_code,
                severity: 'WARNING',
                code: 'COMPONENTS_MISMATCH',
                message: `Employee ${emp.employee_code}: monthly components sum to ${sum.toString()} paise but CTC is ${ctc.toString()} paise.`,
                action: 'Reconcile the salary version components so they add up to the CTC.',
              });
              break;
            }
          }
        }

        // attendance coverage
        //
        // A DRAFT may have no date of joining (0083): it is a BLOCKER and it
        // has no service days. `String(null)` is 'null', which is later than
        // every real date - the old code would have said the employee was in
        // service for the whole period.
        const join = emp.date_of_joining === null ? null : String(emp.date_of_joining);
        if (join === null) {
          findings.push({
            employeeId: emp.id,
            employeeCode: emp.employee_code,
            severity: 'BLOCKER',
            code: 'MISSING_JOINING_DATE',
            message: `Employee ${emp.employee_code}: no date of joining, so payroll days cannot be counted.`,
            action: 'Record the date of joining before running payroll.',
          });
        }
        const exit = emp.date_of_exit === null ? null : String(emp.date_of_exit);
        const serviceDays = (join === null ? [] : calendarDays(start, end)).filter((d) => {
          if (join !== null && d < join) return false;
          if (exit !== null && d > exit) return false;
          return true;
        });
        const carried = attendanceByEmp.get(emp.id) ?? new Set<string>();
        const inServiceCarried = [...carried].filter((d) => serviceDays.includes(d));
        // The lock state of the period, counted per employee.
        const lockedDays = lockedDaysByEmp.get(emp.id) ?? new Set<string>();
        inServiceDayTotal += serviceDays.length;
        lockedInServiceDayTotal += serviceDays.filter((d) => lockedDays.has(d)).length;
        if (serviceDays.length > 0 && inServiceCarried.length === 0) {
          findings.push({
            employeeId: emp.id,
            employeeCode: emp.employee_code,
            severity: 'BLOCKER',
            code: 'NO_ATTENDANCE',
            message: `Employee ${emp.employee_code} has no attendance rows in service for ${start}..${end}.`,
            action: 'Record attendance for the period before running payroll.',
          });
          hasBlocker = true;
        } else if (serviceDays.length > 0 && inServiceCarried.length !== serviceDays.length) {
          findings.push({
            employeeId: emp.id,
            employeeCode: emp.employee_code,
            severity: 'BLOCKER',
            code: 'ATTENDANCE_DAY_MISMATCH',
            message: `Attendance sheet covers ${inServiceCarried.length} of ${serviceDays.length} days in service for employee ${emp.employee_code}.`,
            action: 'Fix the attendance sheet so it covers every day in service.',
          });
          hasBlocker = true;
        }

        // bank account
        if (!bankSet.has(emp.id)) {
          findings.push({
            employeeId: emp.id,
            employeeCode: emp.employee_code,
            severity: 'BLOCKER',
            code: 'NO_PRIMARY_BANK_ACCOUNT',
            message: `Employee ${emp.employee_code} has no ACTIVE primary bank account and cannot be paid.`,
            action: 'Add an ACTIVE primary bank account for the employee.',
          });
          hasBlocker = true;
        }

        // tds declaration
        if (!tdsSet.has(emp.id)) {
          findings.push({
            employeeId: emp.id,
            employeeCode: emp.employee_code,
            severity: 'WARNING',
            code: 'TDS_INPUT_MISSING',
            message: `Employee ${emp.employee_code} has no TDS declaration; no tax will be deducted this period.`,
            action: 'Record a TDS declaration for the employee (or acknowledge the warning).',
          });
        }

        // inactive status with salary/attendance
        if (emp.status !== 'ACTIVE') {
          const hasSalary = versions.length > 0;
          const hasAttendance = (attendanceByEmp.get(emp.id)?.size ?? 0) > 0;
          if (hasSalary || hasAttendance) {
            findings.push({
              employeeId: emp.id,
              employeeCode: emp.employee_code,
              severity: 'WARNING',
              code: 'INACTIVE_WITH_PAYROLL_DATA',
              message: `Employee ${emp.employee_code} is ${emp.status} but has salary or attendance in the period (on the sheet, not on the payroll).`,
              action: 'Reconcile employee status or remove them from the period data.',
            });
          }
        }

        if (!hasBlocker) readyCount += 1;
        if (hasBlocker) blockersByEmp.set(emp.id, 1);
      }

      // roster mismatch + holiday sheet: recompute with status info
      // We need attendance statuses; fetch full rows.
      const attendanceFull = empIds.length
        ? await client.query<{ employee_id: string; day_date: string; status: string }>(
            `SELECT employee_id, day_date, status FROM attendance_days
              WHERE employee_id = ANY($1::uuid[]) AND day_date BETWEEN $2::date AND $3::date`,
            [empIds, start, end],
          )
        : { rows: [] as any[] };

      const statusByEmpDate = new Map<string, string>();
      for (const a of attendanceFull.rows) {
        statusByEmpDate.set(`${a.employee_id}|${a.day_date}`, a.status);
      }

      // roster mismatch findings (second pass, avoid duplicates)
      const rosterFindingKeys = new Set<string>();
      for (const emp of employees.rows) {
        // The missing date of joining was reported by the first pass; this
        // pass has no roster to compare against for that employee.
        if (emp.date_of_joining === null) continue;
        const join = String(emp.date_of_joining);
        const exit = emp.date_of_exit === null ? null : String(emp.date_of_exit);
        const serviceDays = calendarDays(start, end).filter((d) => {
          if (d < join) return false;
          if (exit !== null && d > exit) return false;
          return true;
        });
        const rosteredOff = new Set<string>();
        let hasRoster = false;
        for (const date of serviceDays) {
          const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
          const applicable = rosters.rows
            .filter((r) => r.employee_id === emp.id || (r.employee_id === null && r.location_id === emp.location_id))
            .filter((r) => String(r.effective_from) <= date && (r.effective_to === null || String(r.effective_to) >= date))
            .sort((a, b) => {
              const aEmp = a.employee_id === emp.id ? 1 : 0;
              const bEmp = b.employee_id === emp.id ? 1 : 0;
              if (aEmp !== bEmp) return bEmp - aEmp;
              return String(b.effective_from).localeCompare(String(a.effective_from));
            });
          const roster = applicable[0];
          if (!roster) continue;
          hasRoster = true;
          if ((roster.weekly_offs ?? []).includes(dow)) rosteredOff.add(date);
        }
        if (!hasRoster) continue;
        const disagreeing: string[] = [];
        for (const date of serviceDays) {
          const status = statusByEmpDate.get(`${emp.id}|${date}`);
          if (status === undefined) continue;
          const isRosteredOff = rosteredOff.has(date);
          if (status === 'WEEKLY_OFF' && !isRosteredOff) disagreeing.push(date);
          if (isRosteredOff && status !== 'WEEKLY_OFF') disagreeing.push(date);
        }
        if (disagreeing.length > 0) {
          const key = `ROSTER:${emp.id}`;
          if (!rosterFindingKeys.has(key)) {
            rosterFindingKeys.add(key);
            findings.push({
              employeeId: emp.id,
              employeeCode: emp.employee_code,
              severity: 'WARNING',
              code: 'ROSTER_WEEKLY_OFF_MISMATCH',
              message: `Attendance sheet and shift roster disagree on weekly off for: ${disagreeing.join(', ')}.`,
              action: 'Reconcile the attendance sheet with the shift roster.',
            });
          }
        }
      }

      // holiday with no sheet row
      const allHolidayDates = new Set<string>([...holidaysEverywhere]);
      for (const s of holidaysByLocation.values()) for (const d of s) allHolidayDates.add(d);
      // per location? For each employee location, holidays apply. Report global if any employee missing.
      for (const hDate of allHolidayDates) {
        // check employees in relevant locations? Simplify: if no attendance row with HOLIDAY status for that date across employees, finding per date (global)
        const hasHolidaySheetRow = attendanceFull.rows.some((a) => String(a.day_date) === hDate && a.status === 'HOLIDAY');
        if (!hasHolidaySheetRow) {
          findings.push({
            employeeId: null,
            employeeCode: null,
            severity: 'WARNING',
            code: 'HOLIDAY_NOT_ON_SHEET',
            message: `Holiday on ${hDate} has no sheet row; it reaches payroll but the sheet does not carry it.`,
            action: 'Add a HOLIDAY row to the attendance sheet for the holiday (or confirm it is handled).',
          });
        }
      }

      // The documents gate, merged into the stored report. An override never
      // resolves a finding: it stays, as a WARNING, and carries the override
      // id so the reader can see that payroll is allowed only because
      // somebody said so in writing.
      for (const f of documentFindings) {
        findings.push({
          employeeId: f.employeeId,
          employeeCode: f.employeeCode,
          severity: f.severity,
          code: f.code,
          message: f.message,
          action: f.action,
          ...(f.overrideId ? { overrideId: f.overrideId } : {}),
          ...(f.missing ? { missing: f.missing } : {}),
        });
      }

      // ready count recompute based on blockers
      const blockerEmpIds = new Set(
        findings.filter((f) => f.severity === 'BLOCKER' && f.employeeId).map((f) => f.employeeId!),
      );
      const ready = employees.rows.filter((e) => !blockerEmpIds.has(e.id)).length;

      const byFinding: Record<string, number> = {};
      for (const f of findings) {
        byFinding[f.code] = (byFinding[f.code] ?? 0) + 1;
      }

      // Is the period's attendance FINAL?
      //
      // True only when EVERY in-service day of EVERY in-service employee
      // carries a lock. A day that is missing from the sheet is not locked
      // either, so a tenant with an incomplete sheet is never "locked".
      const attendanceLocked =
        inServiceDayTotal > 0 && lockedInServiceDayTotal === inServiceDayTotal;

      // WHY there is NO finding for an unlocked period:
      //
      // the findings list is what stands between a tenant and its payroll, so
      // turning "the sheet is still open" into a finding would block every
      // run of every tenant whose attendance is not locked yet - a gate
      // nobody asked for, enforced over the whole payroll suite. The lock
      // state belongs in the SUMMARY, where the reader sees it next to the
      // numbers it belongs to; it becomes a gate in its own step, when there
      // is a way to say what "not locked" is worth.
      const summary = {
        period,
        employeeCount: employees.rows.length,
        readyCount: ready,
        notReadyCount: employees.rows.length - ready,
        byFinding,
        attendanceLocked,
      };

      // store report
      const reportId = randomUUID();
      await client.query(
        `INSERT INTO validation_reports (id, tenant_id, period, run_at, run_by, summary, findings)
         VALUES ($1, $2, $3, now(), $4, $5::jsonb, $6::jsonb)`,
        [reportId, context.tenantId, period, context.userId, JSON.stringify(summary), JSON.stringify(findings)],
      );

      return {
        reportId,
        period,
        runAt: new Date().toISOString(),
        summary,
        findings,
      };
    });
  }

  async listReports(context: TenantContext): Promise<unknown> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const res = await client.query<{
        id: string;
        period: string;
        run_at: Date;
        run_by: string | null;
        summary: any;
        findings: any;
      }>(
        `SELECT id, period, run_at, run_by, summary, findings
           FROM validation_reports
          WHERE tenant_id = $1
          ORDER BY run_at DESC
          LIMIT 100`,
        [context.tenantId],
      );
      return res.rows.map((r) => ({
        id: r.id,
        period: r.period,
        runAt: r.run_at,
        runBy: r.run_by,
        summary: r.summary,
        findings: r.findings,
      }));
    });
  }
}